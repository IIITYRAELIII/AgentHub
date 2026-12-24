import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";

const ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u;
const ROUTES = new Set(["snapshot", "health", "static", "task-history", "control", "attachment-preview", "statistics-account-panel"]);

// Opt-in, content-free request timing through the existing trace worker. The
// original client ID is diagnostic only and never becomes mutation authority.
export function createHttpReadTiming({ commandId, route, response, record,
  receivedAtMs = Date.now(), receivedAtMonotonicMs, requestMetrics = {},
  now = () => performance.now(), clock = Date.now,
  cpu = () => process.threadCpuUsage?.(), loop = () => performance.eventLoopUtilization() } = {}) {
  if (!ID.test(String(commandId ?? "")) || !ROUTES.has(route) || typeof record !== "function") return null;
  const started = receivedAtMonotonicMs ?? now(), operationSpanId = randomUUID();
  const boundaryStage = route === "control" ? "http-control" : "http-read";
  let ended = false;
  let write = null;
  const emit = (stage, outcome, start, metadata, duration = 0, observedAtMs = clock()) => {
    try { record({ commandId, stage, outcome, transport: "http", observedAtMs,
      monotonicDurationMs: duration, metadata: { route, operationSpanId, startedAtMs: start, ...metadata } })?.catch?.(() => {}); }
    catch { /* Diagnostics cannot reject an HTTP request. */ }
  };
  const readCounters = () => {
    try { return { at: now(), cpu: cpu(), loop: loop() }; } catch { return { at: now() }; }
  };
  const cost = before => {
    const after = readCounters();
    return { elapsedMs: Math.max(0, after.at - before.at),
      ...(before.cpu && after.cpu ? { threadCpuWindowMs: Math.max(0,
        after.cpu.user + after.cpu.system - before.cpu.user - before.cpu.system) / 1000 } : {}),
      ...(before.loop && after.loop ? { loopActiveWindowMs: Math.max(0, after.loop.active - before.loop.active),
        loopIdleWindowMs: Math.max(0, after.loop.idle - before.loop.idle) } : {}) };
  };
  emit(boundaryStage, "started", receivedAtMs, requestMetrics, 0,
    receivedAtMonotonicMs === undefined ? clock() : receivedAtMs);
  const finish = (observedAfterClose = false) => {
    if (ended) return;
    ended = true;
    const completed = response.writableFinished;
    const outcome = completed && response.statusCode < 400 ? "succeeded" : "failed";
    const details = { ...requestMetrics, ...write?.metadata, statusCode: response.statusCode,
      ...(!completed ? { failureKind: "aborted", ...(observedAfterClose ? { observedAfterClose: true } : {}) } : {}) };
    if (write) {
      emit("http-response-write", outcome, write.at, details, Math.max(0, now() - write.started));
    }
    emit(boundaryStage, outcome, receivedAtMs, details, Math.max(0, now() - started));
  };
  if (response.destroyed || response.writableFinished) {
    finish(true);
  } else {
    response.once("finish", finish);
    response.once("close", finish);
    response.setHeader("X-Agent-Hub-Trace-Id", commandId);
  }
  return {
    commandId,
    responseBody(metadata) {
      if (ended || (route !== "task-history" && route !== "control" && route !== "snapshot"
        && route !== "attachment-preview" && route !== "statistics-account-panel")) return;
      write = { metadata, started: now(), at: clock() };
      emit("http-response-write", "started", write.at, metadata);
    },
    sqliteMutation(stage) {
      const at = clock();
      return ({ queueDepth, queueWaitMs, executionMs, persistenceMs, contentionWaitMs, attempts, outcome,
        mutationPriority, overtook, timesOvertaken, captureMs, workerRoundTripMs, workerExecutionMs, transactionMs }) => {
        emit(stage, outcome === "ok" ? "succeeded" : "failed", at,
          { ...(Number.isInteger(queueDepth) ? { queueDepth } : {}),
            queueWaitMs, executionMs, persistenceMs, contentionWaitMs, attempts,
            ...(Number.isFinite(captureMs) ? { captureMs } : {}),
            ...(Number.isFinite(workerRoundTripMs) ? { workerRoundTripMs } : {}),
            ...(Number.isFinite(workerExecutionMs) ? { workerExecutionMs } : {}),
            ...(Number.isFinite(transactionMs) ? { transactionMs } : {}),
            ...(mutationPriority ? { mutationPriority, overtook, timesOvertaken } : {}) }, queueWaitMs + executionMs);
      };
    },
    worker(stage) {
      const queuedAtMs = clock();
      return ({ startedAtMs, finishedAtMs, outcome }) => {
        const queueWaitMs = Math.max(0, startedAtMs - queuedAtMs);
        const executionMs = Math.max(0, finishedAtMs - startedAtMs);
        emit(stage, outcome, queuedAtMs, { queueWaitMs, executionMs }, queueWaitMs + executionMs);
      };
    },
    start(stage, { synchronous = false } = {}) {
      const before = readCounters(), at = clock();
      emit(stage, "started", at, {});
      let finished = false;
      return outcome => {
        if (finished) return;
        finished = true;
        const metrics = cost(before);
        emit(stage, outcome, at, { ...metrics, synchronous }, metrics.elapsedMs);
      };
    },
    sync(stage, operation) {
      const before = readCounters(), at = clock();
      emit(stage, "started", at, {});
      let outcome = "succeeded";
      try { return operation(); } catch (error) { outcome = "failed"; throw error; }
      finally { const metrics = cost(before); emit(stage, outcome, at, { ...metrics, synchronous: true }, metrics.elapsedMs); }
    },
    async measure(stage, operation) {
      const before = readCounters(), at = clock();
      emit(stage, "started", at, {});
      let outcome = "succeeded";
      try { return await operation(); } catch (error) { outcome = "failed"; throw error; }
      finally { const metrics = cost(before); emit(stage, outcome, at, { ...metrics, synchronous: false }, metrics.elapsedMs); }
    },
  };
}
