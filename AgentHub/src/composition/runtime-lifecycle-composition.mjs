import { AgentHubStartupCoordinator } from "../application/agent-hub-startup-coordinator.mjs";
import { RuntimeLifecycleController } from "../runtime/runtime-lifecycle-controller.mjs";
import { sentryDiagnostics } from "../infrastructure/diagnostics/sentry-diagnostics.mjs";
import { flushRuntimeLogs } from "../infrastructure/persistence/task-operation-timing-log.mjs";

export function createRuntimeLifecycleComposition({
  telegramEnabled,
  beginStopping,
  stopRuntimeTimers,
  stopManagedRuns,
  stopMedia,
  runtimeResources,
  startDesktopControl,
  startRuntimeCommand,
  startHubMcp,
  startMiniApp,
  startMiniAppTransports,
  sanitizeRollouts,
  initializeProvider,
  providerIsRunning,
  warmOpenCodeCatalog,
  reconcileProviderExecutables,
  backfillProviderMetadata,
  prepareStartupCommandAdmission,
  retryTerminalProjections,
  retryNotifications,
  restoreBackgroundJobs,
  startTimers,
  registerTelegramCommands,
  hasPendingRestart,
  finalizeRestart,
  markReady,
  readyMessage,
  pollTelegram,
  warnUser,
  sqliteRecovery,
  acknowledgeSqliteRecovery,
  commandTrace = null,
  startupTraceId,
}) {
  if (telegramEnabled) {
    runtimeResources.register("quiesce", {
      name: "Telegram polling",
      run: () => pollTelegram.quiesce?.(),
      timeoutMs: 60_000,
    });
    runtimeResources.register("recover", {
      name: "Telegram polling",
      run: () => pollTelegram.resume?.(),
    });
  }
  const runtimeLifecycle = new RuntimeLifecycleController({
    captureException: (error, context) => sentryDiagnostics.captureException(error, context),
    beginStopping,
    stopTimers: stopRuntimeTimers,
    stopManagedRuns,
    stopMedia,
    resources: runtimeResources,
  });
  const startupCoordinator = new AgentHubStartupCoordinator({
    captureException: (error, context) => sentryDiagnostics.captureException(error, context),
    telegramEnabled,
    startDesktopControl,
    startRuntimeCommand,
    startHubMcp,
    startMiniApp,
    startMiniAppTransports,
    sanitizeRollouts,
    initializeProvider,
    providerIsRunning,
    warmOpenCodeCatalog,
    reconcileProviderExecutables,
    backfillProviderMetadata,
    prepareStartupCommandAdmission,
    retryTerminalProjections,
    retryNotifications,
    restoreBackgroundJobs,
    startTimers,
    registerTelegramCommands,
    hasPendingRestart,
    finalizeRestart,
    markReady,
    readyMessage,
    pollTelegram,
    warnUser,
    sqliteRecovery,
    acknowledgeSqliteRecovery,
    commandTrace,
    startupTraceId,
  });
  runtimeResources.register("quiesce", {
    name: "optional provider metadata backfill",
    run: () => startupCoordinator.stopBackgroundWork(),
  });
  runtimeResources.register("drain", {
    name: "optional provider metadata backfill",
    run: () => startupCoordinator.waitForBackgroundWork(),
  });
  runtimeResources.register("recover", {
    name: "ready answer titles",
    run: () => startupCoordinator.resumeTitleRecovery(),
  });
  let startPromise = null;
  return {
    startAgentHub() {
      startPromise ??= startupCoordinator.start();
      return startPromise;
    },
    async shutdownAgentHub(signal = "shutdown") {
      try { return await runtimeLifecycle.shutdown(signal); }
      finally { await flushRuntimeLogs(); }
    },
  };
}
