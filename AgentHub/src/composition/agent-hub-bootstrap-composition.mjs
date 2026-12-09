import process from "node:process";
import { DesktopControlServer } from "../../desktop-control.mjs";
import { createRuntimeLifecycleComposition } from "./runtime-lifecycle-composition.mjs";
import { sentryDiagnostics } from "../infrastructure/diagnostics/sentry-diagnostics.mjs";

export function createAgentHubBootstrapComposition({
  config,
  runtimeCommandRoot,
  handleDesktopControl,
  forgetDesktopControl,
  runtimeCommandServer,
  hubMcpServer,
  stopRuntimeTimers,
  taskRuns,
  agentProviders,
  mediaController,
  runtimeResources,
  miniAppLifecycle,
  sanitizeRollouts,
  initializeProvider,
  providerIsRunning,
  warmOpenCodeCatalog,
  backfillProviderMetadata,
  prepareStartupCommandAdmission,
  retryTerminalProjections,
  retryNotifications,
  restoreBackgroundJobs,
  startRuntimeTimers,
  registerTelegramCommands,
  hasPendingRestart,
  finalizeRestart,
  markReady,
  readyMessage,
  pollTelegram,
  warnUser,
  beginStopping,
  sqliteRecovery,
  acknowledgeSqliteRecovery,
  commandTrace = null,
  startupTraceId,
  createDesktopControlServer = (options) => new DesktopControlServer(options),
}) {
  let desktopControlServer = null;
  const lifecycle = createRuntimeLifecycleComposition({
    telegramEnabled: config.telegramEnabled,
    beginStopping,
    stopRuntimeTimers,
    stopManagedRuns: () => {
      for (const run of taskRuns.values()) {
        agentProviders.call(run.provider, "stopManagedRunForShutdown", run);
      }
    },
    stopMedia: () => mediaController.stop(),
    runtimeResources,
    // Control endpoints are intentionally available before provider recovery,
    // so clients can show cached state while providers are still reconnecting.
    startDesktopControl: async (measurePhase) => {
      desktopControlServer = createDesktopControlServer({
        runtimeRoot: runtimeCommandRoot,
        handler: handleDesktopControl,
        onResultDelivered: ({ id }) => forgetDesktopControl(id),
        protectSecret: process.env.AGENT_HUB_DISABLE_SECRET_ACL === "1"
          ? async () => {}
          : undefined,
        reportUnexpectedError: (error, context) => sentryDiagnostics.captureUnexpectedException(error, context),
      });
      await desktopControlServer.start(measurePhase);
    },
    startRuntimeCommand: () => runtimeCommandServer.start(),
    startHubMcp: () => hubMcpServer.start(),
    startMiniApp: () => miniAppLifecycle.startLocal(),
    startMiniAppTransports: () => miniAppLifecycle.startTransports(),
    sanitizeRollouts,
    initializeProvider,
    providerIsRunning,
    warmOpenCodeCatalog,
    backfillProviderMetadata,
    prepareStartupCommandAdmission,
    retryTerminalProjections,
    retryNotifications,
    restoreBackgroundJobs,
    startTimers: startRuntimeTimers,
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

  return {
    ...lifecycle,
    desktopControlServer: () => desktopControlServer,
  };
}
