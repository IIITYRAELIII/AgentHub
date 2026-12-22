import path from "node:path";
import process from "node:process";
import { RestartNotificationService } from "../interfaces/telegram/restart-notification-service.mjs";
import { RuntimeResourceRegistry } from "../runtime/runtime-resource-registry.mjs";
import { RuntimeRestartController } from "../runtime/runtime-restart-controller.mjs";
import {
  botReplacementInvocation,
  launchReplacementAndWait,
} from "../runtime/runtime-restart.mjs";
import {
  finalizeSuccessfulReplacement,
  restorePreviousBotAfterFailedReplacement,
} from "../runtime/restart-recovery.mjs";
import { readFile } from "node:fs/promises";
import { sentryDiagnostics } from "../infrastructure/diagnostics/sentry-diagnostics.mjs";
import { armPackageRestart, packageCheckpoint, preflightPackageRestart } from "../runtime/runtime-package-handoff.mjs";
import { agentHubRuntimeHealth } from "../application/runtime-health.mjs";

const unmeasured = (_stage, action) => action();

export function createRuntimeRestartComposition({
  getRestartRequest,
  setRestartRequest,
  completeRestartOperation = () => {},
  checkpointRestartOperation = async () => {},
  failRestartOperation = () => {},
  isStopping,
  setStopping,
  beginStopping,
  sendMessage,
  telegram,
  saveState,
  formatRestartCompleteMessage,
  completeMessageState,
  botMenu,
  journalStartupReady,
  runtimeStateCoordinator,
  storageRetention = null,
  telegramDeliveryService,
  mediaController,
  taskSyncStore,
  taskDiffs,
  messagePins,
  workspaceCatalogStore,
  deliveryOutbox,
  backgroundJobStore,
  failedUpdateStore,
  stopCodexAppServerTree,
  providerLogin = null,
  githubAccount = null,
  miniAppLifecycle,
  desktopAttachments,
  desktopControlServer,
  runtimeCommandServer,
  hubMcpServer,
  instanceGuard,
  workLogUsageStore,
  rateLimitHistoryStore,
  providerTurnTelemetryStore,
  fileTransferService,
  taskReadStateStore,
  closeDesktopBoardReader,
  runtimeStateStore,
  commandTrace,
  updateOffset,
  hasBlockingWork,
  setWaiting,
  stopRuntimeTimers,
  agentHubRoot,
  instanceLockFile,
  isCodex,
  taskRuns,
  startCodexAppServer,
  initializeCodex,
  updateRestartMessage,
  startRuntimeTimers,
  delay,
  maintenanceOperations = null,
}) {
  // Infrastructure owns the composition (including shutdown); measurement is
  // provided by its service. Direct service callers retain the same interface.
  const traceService = commandTrace?.service ?? commandTrace;
  const restartNotifications = new RestartNotificationService({
    getRequest: getRestartRequest,
    setRequest: setRestartRequest,
    isStopping,
    sendMessage,
    telegram,
    saveState,
    formatCompleteMessage: formatRestartCompleteMessage,
    completeMessageState,
    menu: botMenu,
    finalizeReplacement: finalizeSuccessfulReplacement,
    completeOperation: completeRestartOperation,
  });

  const runtimeResources = new RuntimeResourceRegistry({
    captureException: (error, context) => sentryDiagnostics.captureException(error, context),
    quiesce: [
      { name: "GitHub account", run: () => githubAccount?.pause?.() },
      { name: "file transfer", run: () => fileTransferService?.quiesce() },
    ],
    drain: [
      { name: "GitHub account", run: () => githubAccount?.drain?.() },
      { name: "storage retention", run: () => storageRetention?.close?.() },
      { name: "journal startup", run: () => journalStartupReady },
      { name: "state writes", run: (_measure, { retry } = {}) =>
        runtimeStateCoordinator.flush({ retryFailed: retry }) },
      { name: "message binding writes", run: () => telegramDeliveryService.waitForBindingWrites() },
      { name: "media writes", run: () => mediaController.waitForWrites() },
      { name: "task sync", run: () => taskSyncStore.save() },
      ...(taskDiffs ? [{ name: "task diffs", run: () => taskDiffs.flush() }] : []),
      { name: "delivery outbox", run: () => deliveryOutbox.waitForIdle({ flush: true }) },
      { name: "background jobs", run: () => backgroundJobStore.waitForWrites() },
      { name: "failed updates", run: () => failedUpdateStore.waitForWrites() },
    ],
    close: [
      { name: "Codex App Server", run: async (measure) => {
        await (measure ?? unmeasured)("provider-sign-in-close", () => providerLogin?.close?.());
        return stopCodexAppServerTree(measure ? { measure } : undefined);
      } },
      { name: "Shared Dashboard bot", run: () => miniAppLifecycle.closeSharedDashboardBot?.() },
      { name: "Mini App publisher", run: () => miniAppLifecycle.closePublisher() },
      {
        name: "direct gateway",
        run: () => miniAppLifecycle.closeDirectGateway(),
        preserveOnRestart: true,
      },
      { name: "quick tunnel", run: () => miniAppLifecycle.closeQuickTunnel() },
      { name: "public Mini App", run: () => miniAppLifecycle.closePublicServer() },
      { name: "local Mini App", run: () => miniAppLifecycle.closeLocalServer() },
      { name: "Desktop control", run: () => desktopControlServer()?.close() },
      { name: "Desktop attachments", run: () => desktopAttachments?.close() },
      { name: "runtime command", run: () => runtimeCommandServer.close() },
      { name: "Agent Hub MCP", run: () => hubMcpServer.close() },
    ],
    releaseLock: [
      { name: "instance lock", run: () => instanceGuard.release() },
    ],
    recover: [
      { name: "GitHub account", run: () => githubAccount?.resume?.() },
      { name: "file transfer", run: () => fileTransferService?.resume() },
    ],
    finalize: [
      { name: "GitHub account", requiresInstanceLock: true, run: () => githubAccount?.dispose?.() },
      { name: "provider sign-in", requiresInstanceLock: true, run: () => providerLogin?.dispose?.() },
      { name: "work log usage", requiresInstanceLock: true, run: () => workLogUsageStore.close() },
      { name: "rate limit history", requiresInstanceLock: true, run: () => rateLimitHistoryStore.close() },
      { name: "provider turn telemetry", requiresInstanceLock: true, run: () => providerTurnTelemetryStore?.close?.() },
      { name: "file transfer", requiresInstanceLock: true, run: () => fileTransferService?.close?.() },
      { name: "task sync store", requiresInstanceLock: true, run: () => taskSyncStore.close() },
      { name: "message pin store", requiresInstanceLock: true, run: () => messagePins?.close?.() },
      { name: "workspace catalog store", requiresInstanceLock: true, run: () => workspaceCatalogStore.close() },
      { name: "task read-state store", requiresInstanceLock: true, run: () => taskReadStateStore.close() },
      { name: "Desktop Task Board reader", requiresInstanceLock: true, run: () => closeDesktopBoardReader?.() },
      { name: "command trace", requiresInstanceLock: true, run: () => commandTrace?.close?.() },
      { name: "runtime state store", requiresInstanceLock: true, run: () => runtimeStateStore.close() },
    ],
  });

  const runtimeRestart = new RuntimeRestartController({
    captureException: (error, context) => sentryDiagnostics.captureException(error, context),
    measure: (id, stage, action) => traceService?.measureBestEffort
      ? traceService.measureBestEffort({ commandId: id, stage: `restart-${stage}`, transport: "runtime" }, action)
      : action(),
    getRequest: getRestartRequest,
    updateOffset,
    hasBlockingWork,
    setWaiting,
    updateMessage: updateRestartMessage,
    saveState,
    resources: runtimeResources,
    isStopping,
    beginStopping,
    stopTimers: stopRuntimeTimers,
    stopMedia: () => mediaController.stop(),
    resumeAfterAbort: () => startRuntimeTimers(),
    checkManualCutover: (operationId) => {
      const activity = storageRetention?.restartActivity?.();
      if (!activity) return;
      const { elapsedMs, ...metadata } = activity;
      try {
        traceService?.recordBestEffort?.({
          commandId: operationId, stage: "restart-storage-retention", transport: "runtime",
          outcome: "blocked", monotonicDurationMs: elapsedMs, metadata,
        });
      } catch { /* Diagnostics cannot change restart admission. */ }
      throw new Error("Фоновая уборка ещё не завершилась. Отправка доступна.");
    },
    packageHandoff: maintenanceOperations ? {
      preflight: preflightPackageRestart,
      arm: (request) => armPackageRestart({ request, store: maintenanceOperations }),
      writersClosed: (request) => packageCheckpoint(maintenanceOperations,
        request.operationId, "package-writers-closed"),
    } : null,
    launchReplacement: async () => {
      const operationId = getRestartRequest()?.operationId;
      const pointer = JSON.parse(await readFile(path.join(agentHubRoot, "..", "..", "current.json"), "utf8").catch(() => "{}"));
      const expectedReleaseId = pointer.current ?? process.env.AGENT_HUB_RELEASE_ID ?? "";
      if (process.env.AGENT_HUB_LAUNCHER && !pointer.current) throw new Error("Restart has no exact current release");
      await checkpointRestartOperation(operationId, "launching", { expectedReleaseId, oldPid: process.pid });
      const invocation = botReplacementInvocation({
        botFile: path.join(agentHubRoot, "agent-hub-main.mjs"),
        agentHubRoot,
        environment: { ...process.env, AGENT_HUB_RESTART_OPERATION_ID: operationId ?? "" },
      });
      return launchReplacementAndWait({ invocation, lockFile: instanceLockFile,
        expectedReleaseId, expectedOperationId: operationId ?? "",
        measure: (stage, action) => traceService?.measureBestEffort
          ? traceService.measureBestEffort({ commandId: operationId, stage: `restart-${stage}`,
            transport: "runtime", metadata: { expectedReleaseId, oldPid: process.pid } }, action)
          : action(),
      });
    },
    recoverPrevious: (error, { lockReleased, request = getRestartRequest() }) => restorePreviousBotAfterFailedReplacement({
      replacementError: error,
      acquireLock: () => (lockReleased ? instanceGuard.acquire() : undefined),
      startCommandServer: async () => {
        await runtimeCommandServer.start();
        await hubMcpServer.start();
        await desktopControlServer()?.start();
        await miniAppLifecycle.start();
      },
      setStopping,
      restoreProvider: async () => {
        if (isCodex() || taskRuns.values().some((run) => run.provider === "codex")) {
          await startCodexAppServer();
          await initializeCodex({ attachSelectedThread: false });
        }
      },
      updateMessage: (message) => updateRestartMessage(message, {}, request).catch(() => {}),
      failRestartOperation: (cause) => failRestartOperation(cause, undefined, request?.operationId),
      clearRestartRequest: () => {
        if (getRestartRequest()?.operationId === request?.operationId) setRestartRequest(null);
      },
      saveState,
      startTimers: startRuntimeTimers,
      markReady: () => instanceGuard.markReady(),
    }),
    abortRestart: async (error, evidence, request) => {
      setStopping(false);
      await failRestartOperation(error, evidence, request.operationId);
      void restartNotifications.update(
        `⚠️ Перезапуск отменён: ${error.message}\n\nAgent Hub продолжает работу.`,
        {},
        request,
      ).catch(() => {});
    },
    failUnjoinedClose: async (request, error) => {
      const cause = error.failures.find(failure => failure.error?.name === "LifecycleOperationTimeoutError")?.error ?? error;
      agentHubRuntimeHealth.setCapability("runtime-restart", { critical: true, state: "failed", error: cause.message });
      const hideReady = Promise.resolve().then(() => instanceGuard.markNotReady()).catch(lockError => {
        console.error("Cannot update Ready evidence after failed restart close:", lockError.message);
      });
      await failRestartOperation(cause, { restartCloseFailure: true }, request.operationId);
      await hideReady;
      void restartNotifications.update(
        `⚠️ Перезапуск остановлен: ${cause.message}\n\nДля восстановления открой независимую панель Agent Hub.`,
        {},
        request,
      ).catch(() => {});
    },
    finishSuccessfulReplacement: async () => {
      await delay(500);
      process.exit(0);
    },
  });

  return { restartNotifications, runtimeResources, runtimeRestart };
}
