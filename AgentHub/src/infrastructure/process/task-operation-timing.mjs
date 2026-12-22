import { AsyncLocalStorage } from "node:async_hooks";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";

const context = new AsyncLocalStorage();
export function withoutTaskOperationTiming(operation) {
  return context.exit(operation);
}
const MAX_DETAIL_SPANS = 512;
// Fixed diagnostic classes only; no argv, paths or caller-provided stage labels.
const AGGREGATE_AWAITS = new Set(["lock-owner-readdir-await", "lock-owner-read-await", "native:object-alias-owner",
  "git-native-executable-await", "git-native-binary-await"]);
const AGGREGATE_STAGES = new Set([...AGGREGATE_AWAITS, "git-child", "owned-command", "lease-assert", "process-guard",
  "release:planner:canonical-read", "release:planner:selected-authority", "release:planner:git-evidence", "release:planner:projection",
  "dependency-project", "dependency-inventory", "dependency-full-proof", "dependency-npm",
  "dependency-installed-lock-proof", "lock-local-acquire", "task-binding", "mcp:receipt",
  "native-retire:owned-setup", "native-retire:current", "native-retire:source-pins", "native-retire:archive-read",
  "native-retire:archive-lease-wait", "native-retire:archive-intake", "native-retire:archive-verification", "native-retire:native-call",
  "native:object-pool", "native:object-import", "native:object-inventory", "native:object-pack-indexes", "native:object-aliases",
  "native:object-closure", "native:object-pool-projection", "native:object-connectivity", "native:object-link-readback",
  "native:release-inputs", "native:merge", "native:prefix-recheck", "native:merge-journal-proof",
  "native:await-retained-evidence", "native:await-retained-paths", "native:await-retained-full", "native:await-retained-index",
  "native:await-retained-delta",
  "native:reuse-lookup", "native:reuse-directory", "native:reuse-journal", "native:reuse-legacy-binding",
  "native:accepted-prefix",
  "release:primary-root", "release:primary-revisions", "release:primary-worktrees", "release:primary-dirty",
  "test-dev-inputs", "test-detached-stage", "test-dev-owned",
  "repository-guards", "release:git-command", "release:git-input", "release:base-evidence",
  "release:integration-evidence", "native:history-authority", "native:task-histories",
  "native:cutover", "native:promotion-authority", "release:local-source-validate", "lock-native-bootstrap", "lock-native-publish",
  "release:planner", "release:publication", "release:main-validation", "release:primary-validation", "release:validate-prepared", "release:prepared-source", "release:promotion-validate", "release:promotion-checkout", "release:freeze-admission", "release:freeze-owned", "release:freeze-candidate", "release:freeze-base", "release:freeze-installed-baseline", "release:freeze-callback", "release:freeze-callback-baseline"]);
const AGGREGATE_COMMANDS = new Set(["rev-parse", "status", "log", "show", "diff", "merge-base", "merge",
  "worktree", "sparse-checkout", "config", "symbolic-ref", "update-ref", "for-each-ref", "cat-file",
  "rev-list", "add", "commit", "reset", "read-tree", "checkout", "ls-files", "merge-abort", "external",
  "ls-remote", "fetch", "clone", "bundle", "ls-tree", "write-tree", "merge-tree", "diff-files",
  "init", "fsck", "pack-objects", "index-pack", "show-index", "verify-pack", "hash-object"]);

// Classify only the command position after known Git global options. Never scan
// operands for command-looking words or retain arguments, paths, refs or URLs.
export function taskOperationGitCommandClass(args) {
  if (!Array.isArray(args)) return "other";
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (typeof value !== "string") return "other";
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(value)) {
      if (typeof args[++index] !== "string") return "other";
      continue;
    }
    if ((value.startsWith("-c") && value.length > 2)
        || /^--(?:git-dir|work-tree|namespace|config-env)=/u.test(value)) continue;
    if (["--no-optional-locks", "--no-replace-objects", "--no-lazy-fetch", "--literal-pathspecs",
      "--no-pager", "--bare"].includes(value)) continue;
    if (!AGGREGATE_COMMANDS.has(value) || value === "external") return "other";
    return value === "merge" && args[index + 1] === "--abort" ? "merge-abort" : value;
  }
  return "other";
}

function aggregate(state, stage, metadata, durationMs, outcome, suppressed) {
  try {
    if (state.closed) return;
    const group = AGGREGATE_STAGES.has(stage) ? stage : "other";
    const command = ["git-child", "owned-command", "release:git-command"].includes(group)
      ? (AGGREGATE_COMMANDS.has(metadata.command) ? metadata.command : "other") : null;
    const key = `${group}:${command ?? ""}`;
    const prior = state.aggregates.get(key) ?? { stage: group, ...(command ? { command } : {}),
      count: 0, errorCount: 0, suppressedCount: 0, inclusiveMs: 0, maxMs: 0 };
    prior.count += 1;
    prior.errorCount += Number(outcome === "error");
    prior.suppressedCount += Number(suppressed);
    prior.inclusiveMs += durationMs;
    prior.maxMs = Math.max(prior.maxMs, durationMs);
    state.aggregates.set(key, prior);
  } catch { /* Diagnostic aggregation cannot change an operation outcome. */ }
}
let nextTraceId = 0;

function emit(state, event) {
  if (!state || state.closed) return;
  const started = performance.now();
  try {
    const result = state.record({ component: "task-operation-timing", operationId: state.operationId,
      ...(state.releaseOperationId ? { releaseOperationId: state.releaseOperationId, processId: process.pid,
        ...(state.ownerEpoch === undefined ? {} : { ownerEpoch: state.ownerEpoch }) } : {}),
      traceId: state.traceId,
      ...(state.generation === undefined ? {} : { generation: state.generation }),
      taskId: state.taskId, at: new Date().toISOString(), ...event });
    result?.catch?.(() => {});
  } catch { /* Diagnostics never change the operation outcome. */ }
  finally {
    const durationMs = Math.max(0, performance.now() - started);
    state.synchronousRecordMs += durationMs;
    state.maxSynchronousRecordMs = Math.max(state.maxSynchronousRecordMs, durationMs);
  }
}

export function createTaskOperationTimingBatchRecorder(writeBatch, {
  maxEvents = 16, maxDelayMs = 250, keepAlive = false,
} = {}) {
  if (typeof writeBatch !== "function" || !Number.isSafeInteger(maxEvents) || maxEvents < 1
    || !Number.isSafeInteger(maxDelayMs) || maxDelayMs < 1) {
    throw new TypeError("Task timing batch recorder requires a writer and positive bounds");
  }
  const pending = new Map();
  const sinkCosts = new Map();
  const flush = (key) => {
    const batch = pending.get(key);
    if (!batch) return null;
    pending.delete(key);
    clearTimeout(batch.timer);
    const started = performance.now();
    let elapsedMs = 0;
    try { writeBatch(batch.events); }
    finally {
      elapsedMs = Math.max(0, performance.now() - started);
      const cost = sinkCosts.get(key) ?? { totalMs: 0, maxMs: 0, writes: 0 };
      cost.totalMs += elapsedMs;
      cost.maxMs = Math.max(cost.maxMs, elapsedMs);
      cost.writes += 1;
      if (batch.events.some(event => event.stage === "trace-summary")) sinkCosts.delete(key);
      else {
        sinkCosts.set(key, cost);
        if (sinkCosts.size > 512) sinkCosts.delete(sinkCosts.keys().next().value);
      }
    }
    return elapsedMs;
  };
  const record = (event) => {
    const key = event.traceId ?? event.operationId;
    let batch = pending.get(key);
    if (!batch) {
      const timer = setTimeout(() => {
        try { flush(key); } catch { /* Diagnostics never change the operation outcome. */ }
      }, maxDelayMs);
      if (!keepAlive) timer.unref?.();
      batch = { events: [], timer };
      pending.set(key, batch);
    }
    if (event.stage === "trace-summary") {
      const cost = sinkCosts.get(key) ?? { totalMs: 0, maxMs: 0, writes: 0 };
      event.batchWriteMs = cost.totalMs;
      event.maxBatchWriteMs = cost.maxMs;
      event.batchWrites = cost.writes;
    }
    batch.events.push(event);
    if (batch.events.length >= maxEvents || event.stage === "trace-summary"
      || (event.stage === "workflow" && event.phase === "start")) {
      const priorTotalMs = sinkCosts.get(key)?.totalMs ?? 0;
      const priorWrites = sinkCosts.get(key)?.writes ?? 0;
      const finalBatch = event.stage === "trace-summary";
      const finalBatchWriteMs = flush(key);
      if (finalBatch && finalBatchWriteMs != null) {
        // This second, bounded diagnostic write reports the cost of the final
        // summary batch. Its own latency is the one explicitly unmeasured tail.
        writeBatch([{ component: event.component, operationId: event.operationId,
          ...(event.releaseOperationId ? { releaseOperationId: event.releaseOperationId, processId: event.processId,
            ...(event.ownerEpoch === undefined ? {} : { ownerEpoch: event.ownerEpoch }) } : {}),
          traceId: event.traceId, taskId: event.taskId,
          ...(event.generation === undefined ? {} : { generation: event.generation }), at: new Date().toISOString(),
          stage: "timing-sink-final", phase: "checkpoint", finalBatchWriteMs,
          totalBatchWriteMs: priorTotalMs + finalBatchWriteMs,
          batchWrites: priorWrites + 1, unmeasuredTailWrites: 1 }]);
      }
    }
  };
  record.hasPending = () => pending.size > 0;
  record.flushPending = () => {
    for (const key of pending.keys()) {
      try { flush(key); } catch { /* Flush other diagnostic batches after a failure. */ }
    }
  };
  return record;
}

export async function measureTaskOperationAwait(stage, operation, { reportAtMs = 50 } = {}) {
  const state = context.getStore();
  if (!state || state.closed) return operation();
  const started = performance.now();
  let outcome = "ok";
  try { return await operation(); }
  catch (error) { outcome = "error"; throw error; }
  finally {
    const durationMs = Math.max(0, performance.now() - started);
    if (AGGREGATE_AWAITS.has(stage)) aggregate(state, stage, {}, durationMs, outcome, false);
    if (durationMs >= reportAtMs) recordTaskOperationTiming(stage, { durationMs, outcome });
  }
}

export async function measureTaskOperation(stage, operation, { detail = false, ...metadata } = {}) {
  const state = context.getStore();
  if (!state) return operation();
  const suppressed = detail && state.details++ >= MAX_DETAIL_SPANS;
  if (suppressed) state.suppressed += 1;
  const spanId = suppressed ? null : ++state.sequence;
  const started = performance.now();
  if (!suppressed) emit(state, { stage, spanId, phase: "start", ...metadata });
  let outcome = "ok";
  try { return await operation(); }
  catch (error) { outcome = "error"; throw error; }
  finally {
    const durationMs = Math.max(0, performance.now() - started);
    aggregate(state, stage, metadata, durationMs, outcome, suppressed);
    if (!suppressed) emit(state, { stage, spanId, phase: "end", outcome, durationMs, ...metadata });
  }
}

export function recordTaskOperationTiming(stage, metadata = {}, { detail = false, critical = false } = {}) {
  const state = context.getStore();
  if (state && critical && state.criticalCheckpoints++ >= 16) {
    state.suppressed += 1;
    return;
  }
  if (state && detail && state.details++ >= MAX_DETAIL_SPANS) {
    state.suppressed += 1;
    return;
  }
  emit(state, { stage, phase: "checkpoint", ...metadata });
}

export function taskOperationTimingIdentity() {
  const state = context.getStore();
  return state ? { operationId: state.operationId, taskId: state.taskId, traceId: state.traceId } : null;
}

export function withTaskOperationTiming({ operationId, taskId, generation, releaseOperationId, ownerEpoch, record }, operation) {
  if (!operationId || typeof record !== "function") return operation();
  const state = { operationId: String(operationId).slice(0, 512), taskId: String(taskId ?? "").slice(0, 160),
    ...(releaseOperationId ? { releaseOperationId: String(releaseOperationId).slice(0, 200),
      ...(Number.isSafeInteger(ownerEpoch) ? { ownerEpoch } : {}) } : {}),
    ...(Number.isSafeInteger(generation) && generation > 0 ? { generation } : {}),
    traceId: ++nextTraceId,
    record, sequence: 0, details: 0, criticalCheckpoints: 0, suppressed: 0, closed: false, aggregates: new Map(),
    synchronousRecordMs: 0, maxSynchronousRecordMs: 0 };
  return context.run(state, async () => {
    const loopDelay = monitorEventLoopDelay({ resolution: 20 });
    loopDelay.enable();
    try { return await measureTaskOperation("workflow", operation); }
    finally {
      loopDelay.disable();
      emit(state, { stage: "trace-summary", phase: "end", suppressedDetailSpans: state.suppressed,
        synchronousRecordMs: state.synchronousRecordMs,
        maxSynchronousRecordMs: state.maxSynchronousRecordMs,
        eventLoopDelayMaxMs: loopDelay.max / 1_000_000,
        eventLoopDelayP99Ms: loopDelay.percentile(99) / 1_000_000,
        aggregateSemantics: "inclusive-nested-not-additive",
        stageAggregates: [...state.aggregates.values()].map(group => ({ ...group })) });
      state.closed = true;
    }
  });
}
