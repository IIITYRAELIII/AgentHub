import process from "node:process";
import { DesktopControlServer } from "../../desktop-control.mjs";
import { createRuntimeLifecycleComposition } from "./runtime-lifecycle-composition.mjs";
import { sentryDiagnostics } from "../infrastructure/diagnostics/sentry-diagnostics.mjs";
import { retireLegacyCodexUpdater } from "../runtime/legacy-codex-updater-migration.mjs";

export function createAgentHubBootstrapComposition({
  config,
  runtimeCommandRoot,
  handleDesktopControl,
  forgetDesktopControl,
  pruneDesktopControlReceipts = async () => {},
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
  reconcileProviderExecutables,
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
  markNotReady,
  readyMessage,
  pollTelegram,
  warnUser,
  beginStopping,
  sqliteRecovery,
  acknowledgeSqliteRecovery,
  commandTrace = null,
  startupTraceId,
  createDesktopControlServer = (options) => new DesktopControlServer(options),
  installedRuntimeRoot = process.env.AGENT_HUB_RELEASE_ID ? process.env.AGENT_HUB_RUNTIME_ROOT : undefined,
  retireLegacyUpdater = retireLegacyCodexUpdater,
}) {
  let desktopControlServer = null;
  let desktopReceiptsReady;
  const prepareDesktopReceipts = () => desktopReceiptsReady ??= Promise.resolve()
    .then(pruneDesktopControlReceipts)
    .catch(error => {
      console.warn("Cannot remove interrupted Desktop command receipts:", error.message);
    });
  const migrationLifetime = new AbortController();
  const lifecycle = createRuntimeLifecycleComposition({
    telegramEnabled: config.telegramEnabled,
    beginStopping: () => {
      const began = beginStopping();
      migrationLifetime.abort();
      return began;
    },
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
      await prepareDesktopReceipts();
      desktopControlServer = createDesktopControlServer({
        runtimeRoot: runtimeCommandRoot,
        handler: handleDesktopControl,
        commandTrace,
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
    startMiniApp: async () => {
      await prepareDesktopReceipts();
      return miniAppLifecycle.startLocal();
    },
    startMiniAppTransports: () => miniAppLifecycle.startTransports(),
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
    startTimers: startRuntimeTimers,
    registerTelegramCommands,
    hasPendingRestart,
    finalizeRestart,
    markReady,
    markNotReady,
    readyMessage,
    pollTelegram,
    warnUser,
    sqliteRecovery,
    acknowledgeSqliteRecovery,
    commandTrace,
    startupTraceId,
  });

  let installedStartup;
  return {
    ...lifecycle,
    startAgentHub() {
      if (!installedRuntimeRoot) return lifecycle.startAgentHub();
      // An older local management window may have applied these files with its
      // own runtime-manager. Complete the same migration before starting providers.
      installedStartup ??= (async () => {
        const { signal } = migrationLifetime;
        if (signal.aborted) return;
        try {
          await retireLegacyUpdater(installedRuntimeRoot, { signal });
        } catch (error) {
          if (!signal.aborted) throw error;
        }
        if (!signal.aborted) return lifecycle.startAgentHub();
      })();
      return installedStartup;
    },
    desktopControlServer: () => desktopControlServer,
  };
}
