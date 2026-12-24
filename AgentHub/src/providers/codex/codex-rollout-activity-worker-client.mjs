import { observeRuntimeWorkerMemory } from "../../application/runtime-worker-memory.mjs";
import { Worker } from "node:worker_threads";

const workerUrl = new URL("./codex-rollout-activity-worker.mjs", import.meta.url);
const plainStreamReads = new Map(["activity", "history", "admission", "subagentRecovery"].map(kind => [
  kind, { replies: 0, failures: 0, streamBytes: 0 },
]));

export function codexRolloutReadDiagnostics() {
  return Object.fromEntries([...plainStreamReads].map(([kind, totals]) => [kind, { ...totals }]));
}

const activityScans = new Map();
const activityCallers = new Set(["catalog", "taskSnapshot", "terminalAttachment", "terminalAudit", "lifecycle"]);

export function codexRolloutActivityScanDiagnostics() {
  return Object.fromEntries([...activityScans].map(([key, totals]) => [key, { ...totals }]));
}

function createRolloutWorkerClient(admission = false) {
  const pending = new Map();
  let nextRequestId = 0;
  let worker = null;

  function settlePending(requestId, callback, value) {
    const request = pending.get(requestId);
    if (!request) return;
    pending.delete(requestId);
    callback(request, value);
    if (!pending.size) worker?.unref();
  }

  function failWorker(activeWorker, error) {
    if (worker !== activeWorker) return;
    worker = null;
    const requests = [...pending.values()];
    pending.clear();
    for (const request of requests) {
      request.reportTiming?.(null, "failed");
      request.reject(error);
    }
  }

  function ensureWorker() {
    if (worker) return worker;
    const activeWorker = new Worker(workerUrl, { workerData: { admission } });
    observeRuntimeWorkerMemory("rollout", activeWorker);
    activeWorker.on("message", (message) => {
      const requestId = Number(message?.requestId);
      const timing = message?.timing;
      const reads = plainStreamReads.get(message?.readMetrics?.kind);
      if (reads) {
        reads.replies++;
        if (!message.ok) reads.failures++;
        reads.streamBytes += message.readMetrics.streamBytes;
        if (message.readMetrics.kind === "activity") {
          const { caller, scan, forced, streamBytes, proofBytes } = message.readMetrics;
          // A coalesced read belongs to the request that opened the worker stream.
          const key = (activityCallers.has(caller) ? caller : "other") + "." + scan;
          const totals = activityScans.get(key) ?? { replies: 0, failures: 0, forcedReplies: 0, streamBytes: 0 };
          totals.replies++;
          if (!message.ok) totals.failures++;
          if (forced) totals.forcedReplies++;
          totals.streamBytes += streamBytes;
          if (proofBytes) totals.proofBytes = (totals.proofBytes ?? 0) + proofBytes;
          activityScans.set(key, totals);
        }
      }
      if (Number.isFinite(timing?.finishedAt)) {
        timing.returnMs = Math.max(0, performance.timeOrigin + performance.now() - timing.finishedAt);
      }
      if (message?.ok) {
        settlePending(requestId, (request, result) => {
          request.reportTiming?.(message.timing, "succeeded");
          request.resolve(result);
        },
            admission ? { activity: message.result, timing: message.timing } : message.result);
      } else {
        settlePending(
          requestId,
          (request, error) => {
            request.reportTiming?.(message.timing, "failed");
            request.reject(error);
          },
          Object.assign(new Error(message?.error?.message || "Codex rollout activity worker failed"), {
            ...(message?.timing ? { timing: message.timing } : {}),
            ...(message?.error?.code ? { code: message.error.code } : {}),
          }),
        );
      }
    });
    activeWorker.once("error", (error) => failWorker(activeWorker, error));
    activeWorker.once("exit", (code) => {
      if (code !== 0 || pending.size) {
        failWorker(activeWorker, new Error(`Codex rollout activity worker exited with code ${code}`));
      } else if (worker === activeWorker) {
        worker = null;
      }
    });
    worker = activeWorker;
    activeWorker.unref();
    return activeWorker;
  }

  function requestWorker(operation, payload, timing) {
    const queueDepth = pending.size;
    const timed = typeof timing === "function";
    const requestedAt = timed ? performance.now() : 0;
    const reportTiming = timed ? (result, outcome) => {
      try {
        timing(result ? { ...result, queueDepth } : {
          queueDepth,
          elapsedMs: Math.max(0, performance.now() - requestedAt),
        }, outcome);
      } catch { /* Diagnostics only. */ }
    } : null;
    let activeWorker;
    try {
      activeWorker = ensureWorker();
      activeWorker.ref();
    } catch (error) {
      reportTiming?.(null, "failed");
      throw error;
    }
    const requestId = ++nextRequestId;
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject, reportTiming });
      try {
        activeWorker.postMessage({
          requestId, operation, ...payload,
          ...(admission || timed ? { sentAt: performance.timeOrigin + performance.now() } : {}),
        });
      } catch (error) {
        settlePending(requestId, (request, reason) => {
          request.reportTiming?.(null, "failed");
          request.reject(reason);
        }, error);
      }
    });
  }
  return { request: requestWorker, prepare: ensureWorker, busy: () => pending.size > 0 };
}

const { request: requestWorker, busy: rolloutWorkerBusy } = createRolloutWorkerClient();
// Reuse the shared cache if idle. Live terminal reads must not queue behind
// background history and accounting reads on that worker.
const { request: requestTerminalWorker, busy: terminalWorkerBusy } = createRolloutWorkerClient();
const { request: requestAdmissionWorker, prepare: prepareAdmissionWorker } = createRolloutWorkerClient(true);
// Interactive exact reads cannot wait behind background rollout scans or page browsing.
const { request: requestExactTraceWorker } = createRolloutWorkerClient();
const { request: requestVisualizationWorker } = createRolloutWorkerClient();
const { request: requestAttachmentRecoveryWorker } = createRolloutWorkerClient();

const MAX_ADMISSION_READS = 8;
const admissionReads = new Map();

export function warmCodexAdmissionWorker() {
  // Startup prepares only the worker. Every admission still reads live activity.
  try { prepareAdmissionWorker(); } catch { /* The first real read can still start the worker. */ }
}

export function readCodexAdmissionActivityInWorker(rolloutPath, pathKey, threadId, deadlineAt) {
  const active = admissionReads.get(pathKey);
  if (active) return active;
  if (admissionReads.size >= MAX_ADMISSION_READS) {
    return Promise.reject(Object.assign(new Error("Codex activity readers are busy"), {
      code: "ERR_DEFERRED_ACTIVITY_BACKPRESSURE",
    }));
  }
  const pending = requestAdmissionWorker("read", { rolloutPath, threadId, deadlineAt });
  admissionReads.set(pathKey, pending);
  const clear = () => {
    if (admissionReads.get(pathKey) === pending) admissionReads.delete(pathKey);
  };
  pending.then(clear, clear);
  return pending;
}

export function readCodexRolloutActivityInWorker(rolloutPath, options = {}) {
  return requestWorker("read", { rolloutPath, options });
}

export function readCodexTerminalRolloutInWorker(rolloutPath, options, timing) {
  const request = rolloutWorkerBusy() || terminalWorkerBusy() ? requestTerminalWorker : requestWorker;
  return request("read", { rolloutPath, options }, timing);
}

export function readCodexAttachmentRecoveryInWorker(rolloutPath, options) {
  return requestAttachmentRecoveryWorker("read", { rolloutPath, options });
}

export function readArchivedCodexInputInWorker(rolloutPath, options) {
  return requestAttachmentRecoveryWorker("archived-input", { rolloutPath, options });
}

export function pinCodexRolloutActivityCacheInWorker(rolloutPath) {
  return requestWorker("pin-cache", { rolloutPath });
}

export function recoverCodexRolloutSubagents(rolloutPath, candidates) {
  return requestWorker("recover-subagents", { rolloutPath, candidates });
}

export function readCodexAnnotationSourceInWorker(rolloutPath, options) {
  return requestExactTraceWorker("annotation-source", { rolloutPath, options });
}

export function readCodexTracePageInWorker(rolloutPath, options, timing) {
  const request = options?.groupId || options?.activityId ? requestExactTraceWorker : requestWorker;
  return request("trace-page", { rolloutPath, options }, timing);
}

export function readCodexVisualizationInWorker(rolloutPath, options, timing) {
  return requestVisualizationWorker("visualization", { rolloutPath, options }, timing);
}
