import { appendRotatingLog, drainRotatingLogs } from "./rotating-log.mjs";
import { createTaskOperationTimingBatchRecorder } from "../process/task-operation-timing.mjs";
import { open } from "node:fs/promises";

const PROGRESS_STAGES = new Set(["workflow", "lock-local-acquire", "lock-native-acquire",
  "release:await-owned", "native:promotion-authority", "prepare-task", "prepare-dev",
  "sparse-worktree", "dependency-project", "dependency-inventory", "dependency-full-proof",
  "dependency-installed-lock-proof", "dependency-npm", "task-binding", "mcp:receipt"]);
const bufferedRecorders = new Set();

export async function flushRuntimeLogs() {
  do {
    for (const recorder of bufferedRecorders) recorder.flushPending();
    await drainRotatingLogs();
  } while (bufferedRecorders.size);
}

const timingLine = event => `${event.at} [task-operation-timing] ${JSON.stringify(event)}\n`;

export function createTaskOperationTimingLogRecorder({ logFile, maxBytes, maxFiles, mirror = false,
  maxEvents = 16, maxDelayMs = 250 }) {
  const progress = new Map();
  const fileCosts = new Map();
  const observe = (event, live) => {
    if (!PROGRESS_STAGES.has(event.stage) || !["start", "end"].includes(event.phase)) return;
    const key = JSON.stringify([event.operationId, event.taskId]);
    let state = progress.get(key);
    if (!state || state.traceId !== event.traceId) state = { traceId: event.traceId, active: new Map() };
    if (event.phase === "start") state.active.set(event.spanId, event.stage);
    else state.active.delete(event.spanId);
    state.value = { stage: [...state.active.values()].at(-1) ?? event.stage,
      phase: state.active.size ? "running" : event.phase, observedAt: event.at, live };
    progress.delete(key);
    progress.set(key, state);
    if (progress.size > 512) progress.delete(progress.keys().next().value);
  };
  const recordBatch = createTaskOperationTimingBatchRecorder((events) => {
    if (!recordBatch.hasPending()) bufferedRecorders.delete(recordBatch);
    const first = events[0];
    const key = first.traceId ?? first.operationId;
    const costs = fileCosts.get(key) ?? {
      totalBatchQueueMs: 0, maxBatchQueueMs: 0, totalBatchIoMs: 0, maxBatchIoMs: 0, batchWriteErrors: 0,
    };
    const footer = first.stage === "timing-sink-final";
    if (footer) fileCosts.delete(key);
    else {
      fileCosts.set(key, costs);
      if (fileCosts.size > 512) fileCosts.delete(fileCosts.keys().next().value);
    }
    const lines = events.map(timingLine).join("");
    // The legacy batchWriteMs fields still describe the synchronous recorder.
    // The queued footer joins the actual filesystem work under the same trace.
    const text = footer ? () => timingLine({ ...first, ...costs }) : lines;
    void appendRotatingLog(logFile, text, { maxBytes, maxFiles,
      onSettled: footer ? null : ({ queueMs, ioMs, outcome }) => {
        costs.totalBatchQueueMs += queueMs;
        costs.maxBatchQueueMs = Math.max(costs.maxBatchQueueMs, queueMs);
        costs.totalBatchIoMs += ioMs;
        costs.maxBatchIoMs = Math.max(costs.maxBatchIoMs, ioMs);
        costs.batchWriteErrors += Number(outcome === "error");
        costs.finalBatchQueueMs = queueMs;
        costs.finalBatchIoMs = ioMs;
      },
    }).catch(error => console.error("Cannot write task-operation timing log:", error.message));
    if (mirror) process.stdout.write(lines);
  }, { maxEvents, maxDelayMs, keepAlive: true });
  const record = event => {
    observe(event, true);
    bufferedRecorders.add(recordBatch);
    return recordBatch(event);
  };
  record.readProgress = ({ operationId, taskId }) => {
    const value = progress.get(JSON.stringify([operationId, taskId]))?.value;
    return value ? { ...value, source: "task-operation-timing", canonicalOutcome: null } : null;
  };
  record.restore = async () => {
    await drainRotatingLogs(logFile);
    let handle;
    try {
      handle = await open(logFile, "r");
      const info = await handle.stat();
      const start = Math.max(0, info.size - 256 * 1024);
      const buffer = Buffer.alloc(info.size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
      if (start) lines.shift();
      for (const line of lines) {
        const index = line.indexOf("[task-operation-timing] ");
        if (index < 0) continue;
        try {
          const event = JSON.parse(line.slice(index + 24));
          if (event.component === "task-operation-timing" && typeof event.operationId === "string"
              && typeof event.taskId === "string") observe(event, false);
        } catch {}
      }
    } catch {}
    finally { await handle?.close().catch(() => {}); }
  };
  return record;
}
