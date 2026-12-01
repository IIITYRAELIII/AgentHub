import { codexTerminalTraceInput } from "./codex-terminal-trace.mjs";
import { readCodexTerminalRolloutInWorker } from "./codex-rollout-activity-worker-client.mjs";

export function createStoppedTurnRolloutReader(trace) {
  return async (run, turnId, rolloutPath) => {
    const input = codexTerminalTraceInput(run, turnId, "codex-stop-answer-read");
    const span = input && trace?.startBestEffortSpan({ ...input, recordStarted: true });
    let timing;
    let outcome = "failed";
    try {
      const activity = await readCodexTerminalRolloutInWorker(rolloutPath, {}, (sample) => { timing = sample; });
      outcome = "succeeded";
      return activity;
    } finally {
      span?.finish({
        outcome, queueDepth: timing?.queueDepth,
        metadata: timing && { queueWaitMs: timing.queueWaitMs, readMs: timing.readMs, returnMs: timing.returnMs },
      });
    }
  };
}
