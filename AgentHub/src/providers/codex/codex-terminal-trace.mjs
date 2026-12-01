import { normalizeInterstreamClientUserMessageId } from "../../domain/interstream-message.mjs";

export function codexTerminalTraceInput(run, turnId, stage) {
  const commandId = normalizeInterstreamClientUserMessageId(run?.clientUserMessageId);
  if (!commandId || !run.threadId || !turnId || run.turnId !== turnId) return null;
  const transport = String(run.clientSource ?? "").trim().toLowerCase() || "server-runtime";
  return { commandId, stage, transport,
    metadata: { provider: "codex", threadId: run.threadId, turnId } };
}

export function measureCodexTerminalPhase(trace, run, turnId, stage, operation) {
  const input = trace && codexTerminalTraceInput(run, turnId, stage);
  return input ? trace.measureBestEffort(input, operation) : operation();
}

export async function measureCodexTerminalQueue(trace, input, stage, operation) {
  if (!input) return operation();
  const span = trace.startBestEffortSpan({ ...input, stage, recordStarted: true });
  let timing;
  let outcome = "failed";
  try {
    const result = await operation((sample) => { timing = sample; });
    outcome = "succeeded";
    return result;
  } finally {
    span.finish({
      outcome,
      queueDepth: timing?.queueDepth,
      sqliteBusyWaitMs: timing?.contentionWaitMs,
      metadata: timing && { queueWaitMs: timing.queueWaitMs, executionMs: timing.executionMs },
    });
  }
}
