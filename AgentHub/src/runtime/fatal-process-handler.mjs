import { sentryDiagnostics } from "../infrastructure/diagnostics/sentry-diagnostics.mjs";
import { flushRuntimeLogs, withBestEffortLogDrain } from "../infrastructure/persistence/task-operation-timing-log.mjs";

const FATAL_LOG_DRAIN_TIMEOUT_MS = 2_000;

export function createFatalProcessHandler({
  shutdown,
  captureException = (error, context) => sentryDiagnostics.captureException(error, context),
  flushDiagnostics = (timeoutMs) => sentryDiagnostics.flush(timeoutMs),
  logger = console,
  processRef = process,
  exitAfterShutdown = false,
} = {}) {
  if (typeof shutdown !== "function") throw new TypeError("shutdown must be a function");
  let handling = false;

  return async function handleFatalProcessError(kind, error) {
    if (handling) return;
    handling = true;
    processRef.exitCode = 1;
    logger.error(`Agent Hub ${kind}:`, error);
    try {
      captureException?.(error, { surface: "server", kind: "fatal", component: "process" });
      await flushDiagnostics?.(2_000);
    } catch (diagnosticsError) {
      logger.error("Agent Hub fatal diagnostics failed:", diagnosticsError);
    }
    await withBestEffortLogDrain(FATAL_LOG_DRAIN_TIMEOUT_MS, async () => {
      let exit = exitAfterShutdown;
      try {
        await shutdown(kind);
      } catch (shutdownError) {
        logger.error("Agent Hub fatal shutdown failed:", shutdownError);
        exit = true;
      }
      const drained = await flushRuntimeLogs().catch(() => false);
      // A failed startup or stuck diagnostic writer may leave referenced
      // handles open, including the instance pipe.
      if (exit || !drained) processRef.exit?.(1);
    });
  };
}
