import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { CommandTraceService } from "../application/command-trace-service.mjs";
import { CommandTraceWorkerStore } from "../infrastructure/persistence/command-trace-worker-store.mjs";
import { createRuntimePerformanceSampler } from "../application/runtime-performance-sampler.mjs";

// Configuration and infrastructure precede the trace worker. Capture their real
// duration now, then submit to that same worker once infrastructure is available.
// A failure before the worker exists still belongs to the ordinary startup log.
export async function measureStartupBeforeTrace(stage, operation, {
  clock = Date.now, monotonicClock = () => performance.now(), logger = console,
  providePhaseRecorder = false, startupTraceId = null, failureCodeOnly = false,
} = {}) {
  const operationSpanId = randomUUID();
  const startedAtMs = clock();
  const startedMonotonicMs = monotonicClock();
  const checkpoint = (outcome, error = null) => {
    try {
      const failure = error && (failureCodeOnly
        ? { errorCode: /^[A-Z0-9_]{1,64}$/u.test(error.code ?? "") ? error.code : "FAILED" }
        : { error: String(error.message ?? error) });
      const logged = logger.info("[startup]", JSON.stringify({
        pid: process.pid, releaseId: process.env.AGENT_HUB_RELEASE_ID ?? "",
        operationSpanId, stage, outcome, ...(startupTraceId ? { startupTraceId } : {}),
        durationMs: Math.max(0, monotonicClock() - startedMonotonicMs),
        ...failure,
      }));
      logged?.catch?.(() => {});
    } catch {}
  };
  const phaseMarkers = [];
  const recordPhase = ({ phase, outcome, durationMs, ...details } = {}) => {
    try {
      const recovery = stage === "sqlite-recovery"
        && ["database-lock", "recovery-lock-acquire", "marker-read", "resume",
          "intent-read", "intent-rollback", "database-stat", "database-check",
          "quarantine", "recovery-lock-release", "inspection-directory",
          "copy-database", "copy-wal", "inspection-query", "inspection-cleanup"].includes(phase);
      const catalog = stage === "workspace-catalog-load" && phase === "catalog-sqlite-mutation";
      if ((!recovery && !catalog) || !["started", "succeeded", "failed"].includes(outcome)
        || !Number.isFinite(durationMs) || durationMs < 0) return;
      const marker = { phase, outcome, durationMs, observedAtMs: clock() };
      const numericFields = catalog ? ["persistenceMs", "queueWaitMs", "contentionWaitMs", "attempts"]
        : ["bytes", "openMs", "checkMs", "closeMs", "workerThreadId"];
      for (const field of numericFields) {
        if (Number.isFinite(details[field]) && details[field] >= 0) marker[field] = details[field];
      }
      if (/^[A-Z0-9_]{1,64}$/u.test(details.errorCode ?? "")) marker.errorCode = details.errorCode;
      phaseMarkers.push(marker);
      const logged = logger.info("[startup]", JSON.stringify({
        pid: process.pid, releaseId: process.env.AGENT_HUB_RELEASE_ID ?? "",
        operationSpanId, stage, ...(startupTraceId ? { startupTraceId } : {}), ...marker,
      }));
      logged?.catch?.(() => {});
    } catch {}
  };
  checkpoint("started");
  let value;
  try {
    value = providePhaseRecorder ? await operation(recordPhase) : await operation();
  } catch (error) {
    checkpoint("failed", error);
    throw error;
  }
  checkpoint("succeeded");
  const observedAtMs = clock();
  const monotonicDurationMs = Math.max(0, monotonicClock() - startedMonotonicMs);
  const common = { commandId: `startup:${startupTraceId ?? operationSpanId}`, stage: `startup-${stage}`, transport: "server-runtime",
    metadata: { operationSpanId, startedAtMs, operationId: stage, bufferedUntilTraceReady: true,
      ...(startupTraceId ? { startupTraceId } : {}),
      ...(phaseMarkers.length ? { phaseMarkers } : {}) } };
  let recorded = false;
  return { value, record(trace) {
    if (recorded) return;
    recorded = true;
    trace.recordBestEffort({ ...common, outcome: "started", observedAtMs: startedAtMs });
    trace.recordBestEffort({ ...common, spanId: operationSpanId, outcome: "succeeded", observedAtMs, monotonicDurationMs });
  } };
}

// The package label "Dev" is shared by refs/heads/dev and refs/heads/Dev.
// LocalWindowControl keys the launch receipt by the original action and
// branch object, in the field order returned by listLocalBranches.
function takeDevHeapRequest(dataDir, releaseId, operationId) {
  if (!dataDir || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(operationId)) return false;
  const commit = /^local-branch-([a-f0-9]{40}|[a-f0-9]{64})-[a-f0-9]{16}$/u.exec(releaseId)?.[1];
  if (!commit) return false;
  try {
    const marker = path.join(dataDir, "dev-heap-sample.once");
    const repository = readFileSync(marker, "utf8");
    const receipt = JSON.parse(readFileSync(path.join(dataDir, "local-window", operationId + ".json"), "utf8"));
    if (receipt.id !== operationId || receipt.release !== releaseId || receipt.commit !== commit
      || !["launch-branch", "launch-branch-after-turns"].includes(receipt.action)) return false;
    const branch = { repository, ref: "refs/heads/dev", commit };
    const key = createHash("sha256").update(JSON.stringify([receipt.action, branch])).digest("hex");
    if (key !== receipt.key) return false;
    unlinkSync(marker);
    return true;
  } catch { return false; }
}

export function createCommandTraceComposition({
  dataDir,
  instanceId,
  releaseId,
  localStartOperationId = process.env.AGENT_HUB_LOCAL_START_OPERATION_ID,
  readHealth,
  databaseFile = dataDir ? path.join(dataDir, "command-traces.sqlite") : null,
  retentionMs,
  maxSpans,
  clock = Date.now,
  monotonicClock,
  createSpanId,
  maxPendingWrites,
  maxPendingRequests,
  restartDelayMs,
  closeTimeoutMs,
  workerUrl,
  workerData,
  logger = console,
} = {}) {
  if (!databaseFile) throw new TypeError("dataDir or databaseFile is required");
  const store = new CommandTraceWorkerStore({
    databaseFile,
    retentionMs,
    maxSpans,
    ...(clock === Date.now ? {} : { fixedClockMs: clock() }),
    ...(maxPendingWrites ? { maxPendingWrites } : {}),
    ...(maxPendingRequests ? { maxPendingRequests } : {}),
    ...(restartDelayMs ? { restartDelayMs } : {}),
    ...(closeTimeoutMs ? { closeTimeoutMs } : {}),
    ...(workerUrl ? { workerUrl } : {}),
    ...(workerData ? { workerData } : {}),
    logger,
  });
  const service = new CommandTraceService({
    store,
    metadata: { instanceId, releaseId },
    clock,
    ...(monotonicClock ? { monotonicClock } : {}),
    ...(createSpanId ? { createSpanId } : {}),
    logger,
  });
  const sampler = readHealth && instanceId
    ? createRuntimePerformanceSampler({ trace: service, readHealth, instanceId,
      takeHeapRequest: () => takeDevHeapRequest(dataDir, releaseId, localStartOperationId) }) : null;
  return Object.freeze({
    store,
    service,
    initialize: async () => {
      sampler?.start();
      try {
        return await store.initialize();
      } catch (error) {
        try {
          logger?.warn?.(`Command trace worker initialization deferred: ${error?.message ?? error}`);
        } catch {}
        return { ready: false, deferred: true };
      }
    },
    close: async () => {
      try { await sampler?.stop(); } catch { /* Diagnostic failure cannot skip trace-worker shutdown. */ }
      return store.close();
    },
  });
}
