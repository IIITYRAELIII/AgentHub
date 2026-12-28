import path from "node:path";
import { taskRunIsActive } from "../domain/task-runs.mjs";
import { OpenCodeServer } from "../providers/opencode/opencode-server.mjs";
import { readOpenCodeHostIntegrations } from "../providers/opencode/opencode-host-integrations.mjs";
import { createOpenCodeProvider } from "../providers/opencode/opencode-provider.mjs";
import { createOpenCodeWorktreeRecovery } from "../application/opencode-worktree-recovery.mjs";
import { resolveOpenCodeSystemInstructions } from "./hub-developer-instructions-composition.mjs";
import { createStoppedTurnRolloutReader } from "../providers/codex/codex-stopped-turn-rollout.mjs";
import { providerRunTerminalIdentity } from "../domain/provider-run-terminal.mjs";
import { TASK_EXECUTION_OWNERS } from "../domain/task-execution-owner.mjs";
import { retargetTelegramClientSelections } from "../application/client-task-selection-service.mjs";
import { StreamContextMaintenanceService } from "../application/stream-context-maintenance-service.mjs";
import { UsageSyncAutoService } from "../application/usage-sync-auto-service.mjs";
import { UsageSyncRemoteClient } from "../infrastructure/http/usage-sync-remote-client.mjs";
import { agentHubRuntimeHealth } from "../application/runtime-health.mjs";
import { createRuntimeInstallerCutover, installerAdmissionClosed, installerCutoverOperation } from "../application/installer-cutover.mjs";
import { MaintenanceOperationStore } from "../infrastructure/persistence/maintenance-operation-store.mjs";
import { ClaudeContextMaintenanceService } from "../providers/claude/claude-context-maintenance-service.mjs";
import { processIsAlive } from "../providers/claude/claude-run-io.mjs";
import { readClaudeSessionSnapshot } from "../providers/claude/claude-session-reader.mjs";
import { ClaudeRunAdmissionGate, ClaudeRuntimeOwner } from "../providers/claude/claude-runtime-owner.mjs";
import { readCodexTurnUsage } from "../providers/codex/codex-turn-usage.mjs";
import { prepareCodexVisualizationDirectory } from "../providers/codex/codex-visualization.mjs";
import {
  codexObservedRuntimeActive, resolveCodexObservedExecutionOwner, resolveCodexTaskActivity,
} from "../providers/codex/codex-runtime-owner.mjs";
import { readCodexThreadTitleHistories } from "../../send-message.mjs";
import { createBackgroundWorkComposition } from "./background-work-composition.mjs";
import { createClaudeTranscriptAuditComposition } from "./claude-transcript-audit-composition.mjs";
import { createCodexContextMaintenanceComposition } from "./codex-context-maintenance-composition.mjs";
import { createCodexObservabilityComposition } from "./codex-observability-composition.mjs";
import { createJournalBackfillComposition } from "./journal-backfill-composition.mjs";
import { createProviderCatalogComposition } from "./provider-catalog-composition.mjs";
import { unlink } from "node:fs/promises";
import { createProviderOperationComposition } from "./provider-operation-composition.mjs";
import { createHubThreadNamingService } from "../application/hub-thread-naming-service.mjs";
import { createClaudeExecutableUpdates } from "../providers/claude/claude-executable-updates.mjs";
import { createProviderExecutableUpdateComposition } from "./provider-executable-update-composition.mjs";
import { createProviderProcessComposition } from "./provider-process-composition.mjs";
import { createProviderSnapshotComposition } from "./provider-snapshot-composition.mjs";
import { createProviderStartupComposition } from "./provider-startup-composition.mjs";
import { createStorageRetentionComposition } from "./storage-retention-composition.mjs";
import { hasSavedClaudeLogin } from "../infrastructure/process/provider-saved-login.mjs";
import { recommendedProviderCli } from "../runtime/recommended-provider-cli-versions.mjs";

export function resumePostTurnWork({
  maintenance,
  restartPending,
  wakeDeferredInputs,
  scheduleDeferredRestartIfReady,
}) {
  wakeDeferredInputs();
  if (restartPending) {
    void Promise.resolve(maintenance).finally(scheduleDeferredRestartIfReady);
  }
  return "deferred-inputs";
}
import { createRunAccountingComposition } from "./run-accounting-composition.mjs";
import { createRunCompletionComposition } from "./run-completion-composition.mjs";
import { createRuntimeDataComposition } from "./runtime-data-composition.mjs";
import { RuntimeTimerCoordinator } from "../runtime/runtime-timer-coordinator.mjs";
import { createTaskCatalogFinalizationComposition } from "./task-catalog-finalization-composition.mjs";
import { delay } from "./runtime-timers-composition.mjs";

export function createClaudeRunAdmissionBoundary({
  resolveClaudeInvocation,
  agentHubPid = process.pid,
  runtimeOwner = null,
} = {}) {
  if (!runtimeOwner && typeof resolveClaudeInvocation !== "function") {
    throw new TypeError("resolveClaudeInvocation is required");
  }
  const claudeRuntimeOwner = runtimeOwner ?? new ClaudeRuntimeOwner({
    agentHubPid,
    resolveInvocation: resolveClaudeInvocation,
  });
  return {
    claudeRuntimeOwner,
    claudeRunAdmission: new ClaudeRunAdmissionGate({ runtimeOwner: claudeRuntimeOwner }),
  };
}

export async function createProviderApplicationComposition({
  config,
  measureStartup = (_stage, operation) => operation(),
  startStartupSpan,
  constants,
  state,
  infrastructure,
  taskServices,
  api,
  late,
  ports,
}) {
  const {
    projects,
    taskDiffsFile,
    taskSyncFile,
    backgroundJobsDirectory,
    failedUpdatesDirectory,
    maximumMediaJobs,
    maximumSpeechJobs,
    maximumInteractiveJobs,
    taskCatalogCacheMs,
    taskTitleReconcileIntervalMs,
    threadListLimit,
    claudeModelLabels,
    normalizeCodexModel,
    codexReasoningLabels,
    globalWorkLogProjectRoots,
    journalDatabaseFile,
    providerModelCatalog,
  } = constants;
  const {
    hostState,
    selectionStore,
    taskMetadata,
    agentPreferences,
    selectedProvider,
    selectedProjectRoot,
    selectedThreadId,
    selectedTaskTitle,
    isCodex,
  } = state;
  const {
    runJournal,
    turnEndNotifications,
    workLogUsageStore,
    workLogUsageIdentityStore,
    suggestUsageSyncDeviceLabel,
    workLogUsageRemoteConfigStore,
    workspaceCatalogStore,
    preTurnInstructions,
    hubMcpService,
    hubMcpServer,
    mcpAdmissionCoordinator,
    codexRolloutContextSanitizer,
    providerTurnTelemetryStore,
    runtimeStateStore,
    commandTraceService,
  } = infrastructure;
  const {
    findProject,
    canonicalizeProjectRoots,
    runTaskTitle,
    isSelectedRun,
    persistTaskDiff,
    syncTaskRun,
    invalidateTaskCatalog,
    selectedTask,
    pinnedTaskTitle,
    pendingTaskTitle,
  } = taskServices;
  const runtimeTimers = new RuntimeTimerCoordinator();
  const usageSyncAuto = new UsageSyncAutoService({
    timers: runtimeTimers,
    backgroundSyncEnabled: config.journalSyncEnabled,
    remoteConfigStore: workLogUsageRemoteConfigStore,
    identityStore: workLogUsageIdentityStore,
    workLogUsageStore,
    clientFactory: (options) => new UsageSyncRemoteClient(options),
    projectRoot: config.projectRoot,
    projectionProjectRoots: globalWorkLogProjectRoots,
    suggestedDeviceLabel: suggestUsageSyncDeviceLabel,
    trace: commandTraceService,
    isStopping: () => hostState.stopping,
  });

  function defaultNotificationChatId() {
    return config.telegramEnabled ? late.resolveNotificationChatId(config, null) : null;
  }

  const claudeUpdates = createClaudeExecutableUpdates({ config });
  await claudeUpdates?.restore();
  if (claudeUpdates) agentHubRuntimeHealth.setDiagnosticSource("claudeExecutableUpdate", claudeUpdates.diagnostics);
  const providerProcess = createProviderProcessComposition({
    config,
    claudeUpdates,
    getProjectRoot: selectedProjectRoot,
    stopProcessTree: late.stopProcessTree,
  });
  const { claudeRuntimeOwner, claudeRunAdmission } = createClaudeRunAdmissionBoundary({
    resolveClaudeInvocation: providerProcess.resolveClaudeOwnerInvocation ?? providerProcess.resolveClaudeInvocation,
  });
  const accounting = createRunAccountingComposition({
    runJournal,
    refreshTaskDiff: api.refreshTaskDiff,
    runTaskTitle,
  });
  const maintenanceOperations = new MaintenanceOperationStore({ dataDir: config.dataDir });
  try {
    await measureStartup("pre-web-maintenance-layout", () => maintenanceOperations.migrateOperationStorage());
  } catch {
    // The old layout remains usable. A failed migration is recorded by the startup span.
  }
  const installerCutover = createRuntimeInstallerCutover({ store: maintenanceOperations, dataDir: config.dataDir,
    runtimeReady: () => agentHubRuntimeHealth.snapshot().ready && !hostState.stopping });
  const isRuntimeStopping = () => hostState.stopping || installerCutover.admissionClosed();
  const runtimeData = await createRuntimeDataComposition({
    terminalProjectionReader: infrastructure.terminalProjectionReader,
    installerAdmissionClosed: isRuntimeStopping,
    config,
    measureStartup,
    startStartupSpan,
    projects,
    taskDiffsFile,
    taskSyncFile,
    findProject,
    canonicalizeProjectRoots,
  });
  const storageRetention = createStorageRetentionComposition({ config, store: maintenanceOperations,
    taskBoard: infrastructure.taskBoard, taskGitWorkspaces: infrastructure.taskGitWorkspaces,
    releaseGitWorkspaces: infrastructure.releaseGitWorkspaces,
    timers: runtimeTimers, readReady: () => agentHubRuntimeHealth.snapshot().ready,
    readBusy: () => runtimeData.taskRuns.size > 0, isStopping: () => hostState.stopping,
    isCutoverBlocked: () => installerAdmissionClosed(
      installerCutoverOperation(maintenanceOperations, config.dataDir), agentHubRuntimeHealth.snapshot().ready),
    health: agentHubRuntimeHealth, trace: commandTraceService });
  agentHubRuntimeHealth.setDiagnosticSource("restart", () => {
    const stoppingId = hostState.stopping && hostState.restartRequest?.operationId;
    const installer = stoppingId ? null : installerCutover.operation();
    const retiring = stoppingId ? maintenanceOperations.getReadonly(stoppingId)
      : installer?.phase === "installer-retiring" && installerAdmissionClosed(installer, true) ? installer : null;
    if (retiring && ["requested", "running"].includes(retiring.status)) {
      return { operationId: retiring.operationId, startedAtMs: Date.parse(retiring.createdAt),
        status: "running", phase: "retiring" };
    }
    const settled = maintenanceOperations.latestSettledRestart();
    return settled ? { operationId: settled.operationId, status: settled.status,
      completedAt: settled.completedAt } : null;
  });
  hubMcpService.setActiveRuns(() => runtimeData.taskRuns.values());
  hubMcpService.setDeferredInputs(() => runtimeData.deferredInputs.diagnostics());

  let correctCommittedTerminal = async () => ({ corrected: false });
  const readStoppedTurnRollout = createStoppedTurnRolloutReader(commandTraceService);
  const codexObservability = createCodexObservabilityComposition({
    config,
    backgroundVisibility: () => workspaceCatalogStore.backgroundVisibility?.(),
    sendRpc: api.sendRpc,
    scheduleDeferredRestartIfReady: api.scheduleDeferredRestartIfReady,
    taskRuns: runtimeData.taskRuns,
    turnEndNotifications,
    workLogUsageStore,
    changedFilesForRun: accounting.changedFilesForRun,
    projectTurnUsageToWorkLog: accounting.projectTurnUsageToWorkLog,
    runtimeCommandTaskTitle: api.runtimeCommandTaskTitle,
    rememberLastTaskMessage: api.rememberLastTaskMessage,
    lastSeenTaskTurnIds: runtimeData.lastSeenTaskTurnIds,
    saveState: api.saveState,
    deliverTurnEndNotification: api.deliverTurnEndNotification,
    repairTurnEndAttachments: api.repairTurnEndAttachments,
    correctCommittedTerminal: (...args) => correctCommittedTerminal(...args),
    defaultNotificationChatId,
    findProject,
    resolveTaskByProviderRef: ({ provider, providerTaskId }) => providerCatalog.taskCatalog.find((entry) => (
      entry.provider === provider && String(entry.threadId) === String(providerTaskId)
    )),
    globalWorkLogProjectRoots,
    isHistoricalBackfillIdle: () => !runtimeData.taskRuns.values().some(taskRunIsActive)
      && runtimeData.deferredInputs.size === 0,
    operationStore: maintenanceOperations,
    confirmedRotationBinding: (threadId, compactionId) =>
      workspaceCatalogStore.confirmedCodexRotation(threadId, compactionId),
    streamIdForThread: (threadId) => workspaceCatalogStore.thread({
      provider: "codex",
      threadId,
    })?.streamId ?? null,
    importCodexAssistantAttachments: api.importCodexAssistantAttachments,
    commandTrace: commandTraceService,
  });

  let taskCatalogService;
  const completion = createRunCompletionComposition({
    onTerminalCommitted: terminal => taskCatalogService?.applyCommittedTerminal(terminal),
    config, journalDatabaseFile,
    isBackgroundThread: identity => workspaceCatalogStore.backgroundVisibility?.().thread(identity) === true,
    lookupInterstreamOrigin: id => workspaceCatalogStore.interstreamOriginForClientMessage(id),
    taskRuns: runtimeData.taskRuns,
    currentTarget: () => ({
      provider: selectedProvider(),
      projectRoot: selectedProjectRoot(),
      threadId: selectedThreadId(),
      taskTitle: selectedTaskTitle(),
      chatId: hostState.chatId,
    }),
    findProject,
    taskMetadata,
    agentPreferences,
    normalizeCodexModel,
    codexModelLabel: late.codexModelLabel,
    claudeModelLabels,
    reasoningLabels: codexReasoningLabels,
    cancelledManagedClaudeTasks: runtimeData.cancelledManagedClaudeTasks,
    persistTaskDiff,
    syncTaskRun,
    invalidateTaskCatalog,
    saveState: api.saveState,
    scheduleProgressStart: (run) => late.taskProgress().scheduleStart(run, config.progressStartDelayMs),
    clearSelectedDiff: (run) => { if (isSelectedRun(run)) hostState.setLatestDiff(""); },
    clearApprovals: (run) => {
      for (const [key, approval] of late.approvalController().pending) {
        if (approval.runId === run.id) late.approvalController().pending.delete(key);
      }
    },
    pauseObservation: (run) => late.taskObserver().pause(run),
    pauseClaude: (run) => late.claudeRunController().pause(run),
    stopTyping: () => late.stopTyping(),
    beforeCompletion: async (run) => {
      streamContextMaintenance.reserveAfterTurn(run);
    },
    completionAborted: async (run) => {
      streamContextMaintenance.cancelAfterTurn(run);
    },
    afterCompletion: async (run) => {
      const maintenance = streamContextMaintenance.maintainAfterTurn(run);
      const terminalIdentity = providerRunTerminalIdentity(run);
      if (run.provider === "codex" && run.executionOwner === TASK_EXECUTION_OWNERS.HUB && terminalIdentity) {
        const transport = late.codexTransport();
        const generation = transport.generation;
        const { threadId, turnId } = terminalIdentity;
        const { clientUserMessageId } = run;
        const canUnsubscribe = () => transport.running && transport.generation === generation
          && !hostState.stopping && !hostState.restartRequest
          && !streamContextMaintenance.isActive(run)
          && !runtimeData.taskRuns.values().some((active) => (
            taskRunIsActive(active) && String(active.provider ?? "").trim().toLowerCase() === terminalIdentity.provider
            && String(active.threadId ?? "").trim() === threadId
          ))
          && !late.runCoordinator().hasPendingAdmission((target) => (
            target.provider === "codex" && target.threadId === threadId
          ));
        void maintenance.then(async () => {
          if (!canUnsubscribe()) return;
          const span = commandTraceService?.startBestEffortSpan?.({
            commandId: clientUserMessageId, stage: "codex-thread-unsubscribe",
            transport: "codex-app-server", metadata: { threadId, turnId, generation },
          });
          try {
            const result = await api.sendRpc("thread/unsubscribe", { threadId }, { canUnsubscribe });
            span?.finish({ outcome: result?.status === "skipped" ? "skipped" : "succeeded",
              metadata: { status: result?.status } });
          } catch (error) {
            span?.finish({ outcome: error?.uncertain ? "unknown" : "failed" });
            console.warn("Cannot release Codex Thread subscription:", error.message);
          }
        }).catch((error) => console.warn("Cannot schedule Codex Thread release:", error.message));
      }
      resumePostTurnWork({
        maintenance,
        restartPending: Boolean(hostState.restartRequest && !hostState.stopping),
        wakeDeferredInputs: api.wakeDeferredInputs,
        scheduleDeferredRestartIfReady: api.scheduleDeferredRestartIfReady,
      });
    },
    prepareRunAdmission: (target) => claudeRunAdmission.prepare(target),
    wakeDeferredInputs: (...args) => api.wakeDeferredInputs(...args),
    revokeRunAdmission: (run) => claudeRunAdmission.revoke(run),
    turnEndNotifications,
    runJournal,
    providerTurnTelemetryStore,
    lastSeenTaskTurnIds: runtimeData.lastSeenTaskTurnIds,
    codexTurnStarts: codexObservability.turnStarts,
    discardContextCompactionRun: api.discardContextCompactionRun,
    finalizeRunDelivery: api.finalizeRunDelivery,
    refreshTaskDiff: api.refreshTaskDiff,
    runTaskTitle,
    currentChatId: () => hostState.chatId,
    defaultNotificationChatId,
    changedFilesForRun: accounting.changedFilesForRun,
    persistManagedRunHistory: api.persistManagedRunHistory,
    readHistoryProjection: identity => runtimeData.taskSyncStore.historyTurn(identity),
    resolveCodexTerminalAttachments: codexObservability.resolveTerminalAttachments,
    readCodexGeneratedImages: codexObservability.generatedImages.read,
    runtimeStateStore,
    commandTrace: commandTraceService,
  });
  correctCommittedTerminal = (...args) => completion.turnEndDelivery.correctFromExactProviderTerminal(...args);

  const hubThreadNaming = createHubThreadNamingService({
    workspaceCatalog: workspaceCatalogStore, taskMetadata, sendRpc: api.sendRpc,
    saveTitles: api.savePinnedTaskTitles, saveState: api.saveState,
  });
  const codexContextMaintenance = createCodexContextMaintenanceComposition({
    config, runtimeTimers,
    contextCompactions: codexObservability.compactions,
    sanitizer: codexRolloutContextSanitizer,
    isStopping: () => hostState.stopping,
    transportRunning: () => late.codexTransport().running,
    activeRuns: () => runtimeData.taskRuns.values(),
    runIsActive: taskRunIsActive,
    refreshTaskCatalog: api.refreshTaskCatalog,
    knownRolloutPath: codexObservability.knownRolloutPath,
    readThread: api.readCodexThread,
    rememberRolloutPath: codexObservability.rememberRolloutPath,
    stopTransport: api.stopCodexAppServerTree,
    startTransport: api.startCodexAppServer,
    initializeTransport: api.initializeCodex,
    providerIsSelected: isCodex,
    setTransportRestarting: (value) => late.codexRuntime().setRestarting(value),
    invalidateTaskCatalog,
    restartTransportAfterCrash: api.restartCodexAfterCrash,
    runForTask: (target) => runtimeData.taskRuns.forTask(target),
    sendRpc: api.sendRpc,
    normalizeCodexModel,
  });
  const claudeContextMaintenance = new ClaudeContextMaintenanceService({
    compactions: codexObservability.compactions,
    beginRun: (input, target) => completion.managedRunLifecycle.begin(input, target),
    launchTurn: (run, input, temporaryFiles) => api.launchTurn(run, input, temporaryFiles),
    activeRun: (target) => {
      const run = runtimeData.taskRuns.forTask(target);
      return taskRunIsActive(run) ? run : null;
    },
    completeRun: (run) => completion.managedRunLifecycle.complete(run),
    saveState: api.saveState,
  });
  const streamContextMaintenance = new StreamContextMaintenanceService({
    registry: runtimeData.streamMaintenance,
    provider: codexContextMaintenance,
    providers: {
      claude: claudeContextMaintenance,
      ...(config.openCode && { opencode: {
        compactions: codexObservability.compactions,
        measuresContextItself: true,
        startManual: (target, options) => openCodeProvider.contextMaintenance.startManual(target, options),
      } }),
    },
    latestContextUsage: (threadId, provider = "codex") => {
      const usage = codexObservability.usageTracker.latestExactContext(threadId);
      if (!usage) return null;
      const usageProvider = String(usage.provider ?? "codex").trim().toLowerCase();
      return usageProvider === String(provider ?? "codex").trim().toLowerCase() ? usage : null;
    },
    waitForContextUpdate: (threadId, options) => (
      codexObservability.usageTracker.waitForContextUpdate(threadId, options)
    ),
    workspaceCatalog: workspaceCatalogStore,
    selectionStore,
    nameCreatedThread: hubThreadNaming.nameCreatedThread,
    deferredInputs: runtimeData.deferredInputs,
    rekeyDeferredOccupancy: (binding) => runtimeStateStore.rekeyMessageCommandOccupancy(binding),
    invalidateCatalog: invalidateTaskCatalog,
    retargetClientSelections: (binding) => retargetTelegramClientSelections(hostState, binding),
    saveState: api.saveState,
    scheduleDeferred: (item, delayMs) => late.runCoordinator().scheduleDeferred(item, delayMs),
    autoCompactEnabled: () => config.contextAutomation.autoCompactAfterTurn && !installerCutover.operation(),
    autoCompactThreshold: () => config.contextAutomation.autoCompactThresholdPercent,
    autoRotateEnabled: () => config.contextAutomation.autoRotateAfterCompaction && !installerCutover.operation(),
    autoRotateThreshold: () => config.contextAutomation.autoRotateThresholdPercent,
    commandTrace: commandTraceService,
  });

  const backgroundWork = createBackgroundWorkComposition({
    backgroundDirectory: backgroundJobsDirectory,
    failedUpdatesDirectory,
    maxMediaJobs: maximumMediaJobs,
    maxSpeechJobs: maximumSpeechJobs,
    maxInteractiveJobs: maximumInteractiveJobs,
    isStopping: () => hostState.stopping,
    onIdle: api.scheduleDeferredRestartIfReady,
    sendMessage: (...args) => late.sendMessageTo(...args),
    media: {
      captureImage: (...args) => late.mediaController().captureImage(...args),
      analyzeImage: (...args) => late.mediaController().analyzeImage(...args),
      transcribeVoice: (...args) => late.mediaController().transcribeVoice(...args),
      processSpeechRequest: (...args) => late.mediaController().processSpeechRequest(...args),
    },
    forwardBundles: {
      imageDescriptor: (...args) => late.forwardBundleController().imageDescriptor(...args),
      completeImage: (...args) => late.forwardBundleController().completeImage(...args),
      failImage: (...args) => late.forwardBundleController().failImage(...args),
      pendingImageJobs: () => late.forwardBundleController().pendingImageJobs(),
    },
  });
  const journalBackfill = createJournalBackfillComposition({
    commandTrace: commandTraceService,
    projects,
    workLogUsageStore,
    projectionProjectRoots: globalWorkLogProjectRoots,
  });
  const claudeTranscriptAudit = createClaudeTranscriptAuditComposition({
    projectRoot: config.projectRoot,
    projectionProjectRoots: globalWorkLogProjectRoots,
    findProject,
    workLogUsageStore,
  });
  const taskCatalogFinalization = createTaskCatalogFinalizationComposition({
    projects,
    commandTrace: commandTraceService,
    titleReconcileIntervalMs: taskTitleReconcileIntervalMs,
    journalDatabaseFile,
    projectionProjectRoots: globalWorkLogProjectRoots,
    workLogUsageStore,
    taskRuns: runtimeData.taskRuns,
    savedLastTaskMessageRecord: api.savedLastTaskMessageRecord,
    deferredTaskMessageAtMs: api.deferredTaskMessageAtMs,
    selectedTask,
    getActiveThreadTitle: selectedTaskTitle,
    selectionStore,
    taskSyncStore: runtimeData.taskSyncStore,
    saveState: api.saveState,
  });
  const providerSnapshots = createProviderSnapshotComposition({
    commandTrace: commandTraceService,
    readStoppedTurnRollout,
    readClaudeSessionSnapshot,
    findProject,
    saveState: api.saveState,
    cancelledManagedClaudeTasks: runtimeData.cancelledManagedClaudeTasks,
    isSelectedRun,
    taskRuns: runtimeData.taskRuns,
    hostState,
    selectionStore,
    workspaceCatalogStore,
    runTaskTitle,
    bindRunMessage: api.bindRunMessage,
    taskProgress: late.taskProgress,
    knownCodexRolloutPath: codexObservability.knownRolloutPath,
    capturedCodexExecutionOwner: codexObservability.capturedExecutionOwner,
    readCodexThread: api.readCodexThread,
    codexTransportPid: () => late.codexTransport().pid,
    codexModelLabel: late.codexModelLabel,
    reasoningLabels: codexReasoningLabels,
    trackClaudeContextUsage: (run, usage) => codexObservability.usageTracker.rememberContext({
      provider: "claude",
      threadId: run.threadId,
      turnId: run.turnId,
      tokenUsage: {
        modelContextWindow: usage.modelContextWindow,
        last: { totalTokens: usage.usedTokens },
      },
    }),
    observeClaudeCompaction: (run, event) => claudeContextMaintenance.observe(run, event),
    invalidateTaskCatalog,
    delay,
  });
  const providerOperations = createProviderOperationComposition({
    resolveCodexLaunchDirectory: infrastructure.resolveCodexLaunchDirectory,
    removeRuntimeFile: (file) => unlink(file).catch(() => {}),
    nameCreatedThread: hubThreadNaming.nameCreatedThread,
    claudeContextMaintenance,
    taskRuns: runtimeData.taskRuns,
    selectionStore,
    workspaceCatalogStore,
    preTurnInstructions,
    hubMcpService,
    mcpAdmissionCoordinator,
    saveState: api.saveState,
    runtimeStateStore,
    taskProgress: late.taskProgress,
    taskObserver: late.taskObserver,
    managedRunLifecycle: completion.managedRunLifecycle,
    runCoordinator: late.runCoordinator,
    turnTemporaryFiles: runtimeData.turnTemporaryFiles,
    commandTrace: commandTraceService,
    observeCodexGeneratedImage: codexObservability.generatedImages.observe,
    confirmCodexGeneratedImages: codexObservability.generatedImages.confirm,
    turnSpeechButtons: runtimeData.turnSpeechButtons,
    turnTokenUsage: codexObservability.turnTokenUsage,
    cancelledManagedClaudeTasks: runtimeData.cancelledManagedClaudeTasks,
    taskDiffs: runtimeData.taskDiffs,
    isSelectedRun,
    codexTransportRunning: () => late.codexTransport().running,
    startCodexTransport: api.startCodexAppServer,
    initializeCodex: api.initializeCodex,
    sendRpc: api.sendRpc,
    activeProjectRoot: selectedProjectRoot,
    codexSandboxMode: () => config.codexSandboxMode,
    prepareVisualizationDirectory: (threadId) => prepareCodexVisualizationDirectory(infrastructure.attachmentDirectory, threadId),
    codexModel: () => agentPreferences.codexModel,
    invalidateTaskCatalog,
    restoreCodexTaskSettings: api.restoreCodexTaskSettings,
    updateActiveCodexThreadSettings: api.updateActiveCodexThreadSettings,
    clearLatestDiff: () => hostState.setLatestDiff(""),
    consumeTurnTokenTracker: api.consumeTurnTokenTracker,
    waitForTurnEndCompletion: api.waitForTurnEndCompletion,
    rememberCodexSeenTurn: codexObservability.rememberSeenTurn,
    rememberLastTaskMessage: api.rememberLastTaskMessage,
    readCodexThread: api.readCodexThread,
    readCodexTurnUsage,
    applyCodexRolloutContext: accounting.applyCodexRolloutContext,
    finalizeCodexRunDelivery: api.finalizeCodexRunDelivery,
    completedCodexAnswer: api.completedCodexAnswer,
    persistClaudeRunHistory: api.persistClaudeRunHistory,
    projectClaudeRunToWorkLog: accounting.projectClaudeRunToWorkLog,
    finalizeRunDelivery: api.finalizeRunDelivery,
    readCodexTaskSnapshot: api.readCodexTaskSnapshot,
    isCodex,
    autoApprove: () => hostState.autoApprove,
    restartRequested: () => Boolean(hostState.restartRequest),
    launchTurn: api.launchTurn,
    startTyping: () => late.startTyping(),
    telegram: (...args) => late.telegram(...args),
    codexContextMaintenance,
    streamContextMaintenance,
    contextCompactions: codexObservability.compactions,
    resolvedExplicitSkillNames: api.resolvedExplicitSkillNames,
    taskExternalActivity: api.taskExternalActivity,
    stopClaudeRunProcess: api.stopClaudeRunProcess,
    processIsAlive,
    invalidateCodexThreadRead: api.invalidateCodexThreadRead,
    applyCodexThreadSettings: api.applyCodexThreadSettings,
    trackTurnTokenUsage: api.trackTurnTokenUsage,
    latestContextUsage: (threadId) => codexObservability.usageTracker.latestExactContext(threadId),
    setLatestDiff: (value) => hostState.setLatestDiff(value),
    requestApproval: api.requestApproval,
    formatCommandApproval: api.formatCommandApproval,
    formatFileApproval: api.formatFileApproval,
    formatPermissionsApproval: late.formatPermissionsApproval,
    requestMcpElicitation: api.requestMcpElicitation,
    requestUserInput: api.requestUserInput,
    discardContextCompactionRun: api.discardContextCompactionRun,
    wakeDeferredInputs: api.wakeDeferredInputs,
  });
  const openCodeServer = config.openCode && new OpenCodeServer({
    config: config.openCode,
    profileDirectory: path.join(config.dataDir, "opencode"),
    credential: () => process.env.AGENT_HUB_OPENCODE_API_KEY,
    hostIntegrations: readOpenCodeHostIntegrations,
    recoverMissing: () => providerExecutableUpdates.updateRecommended("opencode", recommendedProviderCli.opencode, { missingOnly: true }),
  });
  const openCodeTerminalProgress = new WeakMap();
  const openCodeWorktreeRecovery = openCodeServer && createOpenCodeWorktreeRecovery({
    dataDir: config.dataDir, workspaceCatalog: workspaceCatalogStore, taskBoard: infrastructure.taskBoard,
    taskGitWorkspaces: infrastructure.taskGitWorkspaces,
  });
  const openCodeTaskStartOwner = run => {
    const { taskId, requestId, threadId } = run.openCodeTaskStart;
    const task = infrastructure.taskBoard.task(taskId);
    const binding = workspaceCatalogStore.activeThread(run.streamId);
    if (task.status === "done" || task.startRequestId !== requestId
        || task.startDestinationStreamId !== run.streamId
        || (task.startEffectState === "completed" && task.streamId !== run.streamId)
        || !["admitted", "completed"].includes(task.startEffectState)
        || threadId !== run.threadId || binding?.provider !== "opencode" || binding.threadId !== threadId
        || path.relative(run.projectRoot, binding.projectRoot) !== "") {
      throw new Error("Назначение OpenCode для запуска задачи изменилось");
    }
    infrastructure.taskBoard.assertTaskWorkOpen(task.id);
    return task;
  };
  const openCodeProvider = openCodeServer && createOpenCodeProvider({
    server: openCodeServer,
    worktreeRecovery: openCodeWorktreeRecovery,
    compactions: codexObservability.compactions,
    resolveSystemInstructions: ({ threadId, streamId }) => resolveOpenCodeSystemInstructions({
      threadId, streamId, workspaceCatalogStore, preTurnInstructions,
    }),
    resolveModel: (connection, run) => {
      const settings = workspaceCatalogStore.stream(run.streamId)?.settings;
      return openCodeServer.modelFor(connection, settings?.model, settings);
    },
    listHubTools: () => hubMcpService.tools(),
    readClaimedProjectRoot: run => hubMcpService.openCodeClaimedProjectRoot(run),
    assertTaskStartOwner: openCodeTaskStartOwner,
    async readTaskStartProjectRoot(run) {
      const task = openCodeTaskStartOwner(run);
      const { projectRoot } = run.openCodeTaskStart;
      const source = await infrastructure.taskGitWorkspaces.managedSourceWorkingDirectory(projectRoot, {
        taskId: task.id, taskNumber: task.taskNumber,
      });
      if (!source || path.relative(run.projectRoot, source) !== "") {
        throw new Error("Рабочая копия задачи OpenCode больше недоступна");
      }
      openCodeTaskStartOwner(run);
      return projectRoot;
    },
    callHubTool: (run, tool, args, callID) => {
      const owner = workspaceCatalogStore.resolveThread({ provider: "opencode", threadId: run.threadId });
      if (!run.streamId || owner?.streamId !== run.streamId) return null;
      const context_token = hubMcpService.contextToken({ provider: "opencode", threadId: run.threadId, streamId: run.streamId });
      return hubMcpServer.callBoundTool(tool, { ...args, context_token }, callID);
    },
    resolveSpendScope: ({ threadId, streamId }) => {
      const owner = workspaceCatalogStore.resolveThread({ provider: "opencode", threadId });
      if (owner && (!streamId || owner.streamId === streamId)) {
        return { workspaceId: owner.workspaceId, streamId: owner.streamId };
      }
    },
    creationTarget: () => ({ projectRoot: selectedProjectRoot(), title: selectedTaskTitle() }),
    saveState: api.saveState,
    reindexRun: (run, previous) => runtimeData.taskRuns.reindex(run, previous),
    progress: (run) => runtimeData.taskRuns.touch(run),
    commandTrace: commandTraceService,
    pendingManualSteers: (run) => [
      ...runtimeData.pendingInputs.values(), ...runtimeData.queuedInputs.values(),
    ].filter(item => item.manualOpenCodeSteer && item.provider === run.provider && item.threadId === run.threadId
      && item.steerTargetTurnId === run.turnId && item.steerTargetRunId === run.id && item.clientUserMessageId),
    wakeManualSteer: item => late.runCoordinator().scheduleDeferred(item, 0),
    runForSteer: (target) => runtimeData.taskRuns.forTask(target),
    traceSteer: ({ clientUserMessageId, ...identity }, outcome, stage = "opencode-steer-native") => commandTraceService?.recordBestEffort({
      commandId: clientUserMessageId, stage,
      transport: "opencode-server", outcome, metadata: identity,
    }),
    observeTerminal: (run, { status, nativeCompletedAtMs }) => commandTraceService?.recordBestEffort({
      commandId: run.clientUserMessageId ?? run.id, stage: "opencode-terminal-observed",
      transport: "opencode-server", outcome: "succeeded",
      metadata: { provider: "opencode", threadId: run.threadId, turnId: run.turnId, runId: run.id,
        status, nativeCompletedAtMs },
    }),
    measure: (run, stage, operation) => commandTraceService?.measureBestEffort({
      commandId: run.clientUserMessageId ?? run.id, stage, transport: "opencode-server",
      metadata: { provider: "opencode", threadId: run.threadId,
        ...(stage === "opencode-accept" ? { turnId: run.turnId, providerAcceptedAt: run.providerStart?.acceptedAt } : {}) },
    }, operation) ?? operation(),
    measureAccount: ({ commandId, section, requestTraceId }, stage, operation) => commandTraceService?.measureBestEffort({
      commandId, stage, transport: "opencode-server",
      metadata: { provider: "opencode", section, ...(requestTraceId ? { requestTraceId } : {}) },
    }, operation) ?? operation(),
    warn: message => console.warn(message),
    complete: async (run, { status, answer, responseItemId, terminalFailureCode, terminalFailureDetail }) => {
      let checkpoint = openCodeTerminalProgress.get(run);
      if (!checkpoint) {
        if (runtimeData.taskRuns.forTask(run) !== run || !taskRunIsActive(run)) return;
        checkpoint = { completedAt: new Date().toISOString(), committed: null };
        openCodeTerminalProgress.set(run, checkpoint);
      }
      if (!checkpoint.committed) {
        if (runtimeData.taskRuns.forTask(run) !== run || !taskRunIsActive(run)) return;
        run.responseText = answer;
        run.responseItemId = responseItemId;
        checkpoint.committed = await completion.turnEndDelivery.commit({
          provider: run.provider, threadId: run.threadId, turnId: run.turnId, streamId: run.streamId,
          status, projectRoot: run.projectRoot, taskTitle: runTaskTitle(run), startedAt: run.startedAt,
          completedAt: checkpoint.completedAt, operationKind: "user-turn", model: run.modelId,
          prompt: run.promptPreview, rawPrompt: run.rawPrompt, clientUserMessageId: run.clientUserMessageId,
          userMessages: run.userMessages, messageOrigin: run.messageOrigin, finalAnswer: answer,
          responseAnnotationReferences: run.responseAnnotationReferences, terminalFailureCode, terminalFailureDetail,
        }, { run });
        run.providerTerminalStatus = status;
        run.terminalRevision = checkpoint.committed.terminal?.terminalRevision;
      }
      await completion.managedRunLifecycle.markCompleted(run);
      await completion.managedRunLifecycle.complete(run);
      await completion.turnEndDelivery.deliverOutbox(checkpoint.committed.outbox, { projectionOnly: true });
      openCodeTerminalProgress.delete(run);
    },
  });
  const providerCatalog = createProviderCatalogComposition({
    openCodeProvider,
    receiptForMessage: (identity) => runtimeData.desktopMessageReceipts.get(identity),
    taskSyncStore: runtimeData.taskSyncStore,
    workspaceCatalogStore,
    taskRuns: runtimeData.taskRuns,
    taskCatalogCacheMs,
    runProject: taskServices.runProject,
    finalizeTaskCatalog: api.finalizeTaskCatalog,
    reconcileTaskCatalogTitles: taskCatalogFinalization.reconcileTitles,
    findProject,
    saveState: api.saveState,
    ...providerOperations,
    readCodexTaskSnapshot: api.readCodexTaskSnapshot,
    readCodexThread: api.readCodexThread,
    applyCodexObservedSnapshot: api.applyCodexObservedSnapshot,
    applyCodexActiveSnapshot: api.applyCodexActiveSnapshot,
    startClaudeTurn: async (...args) => {
      if (claudeUpdates) {
        await providerExecutableUpdates.updateRecommended("claude", recommendedProviderCli.claude, { missingOnly: true });
      }
      return api.startClaudeTurn(...args);
    },
    steerClaudeTurn: api.steerClaudeTurn,
    claudeTaskSnapshots: providerSnapshots.claudeTaskSnapshots,
    claudeRuntimeOwner,
    claudeRunAdmission,
    backfillWorkLogPricingMetadata: api.backfillWorkLogPricingMetadata,
    readCodexThreadTitleHistories,
    rememberCodexRolloutPath: codexObservability.rememberRolloutPath,
    resolveCodexTerminalAttachments: codexObservability.resolveTerminalAttachments,
    capturedCodexExecutionOwner: codexObservability.capturedExecutionOwner,
    codexObservedRuntimeActive,
    codexTransportPid: () => late.codexTransport().pid,
    resolveCodexObservedExecutionOwner,
    codexModelLabel: late.codexModelLabel,
    codexThreadResponseTitle: api.codexThreadResponseTitle,
    pendingTaskTitle,
    clearExpectedTitle: (key) => taskMetadata.clearExpectedTitle(key),
    pinnedTaskTitle,
    reconcilePinnedTitle: (provider, providerTaskId, title) => (
      taskMetadata.reconcilePinnedTitle({ provider, threadId: providerTaskId }, title)
    ),
    savePinnedTaskTitles: api.savePinnedTaskTitles,
    sendRpc: api.sendRpc,
    auditClaudeTranscriptSnapshots: api.auditClaudeTranscriptSnapshots,
    knownCodexRolloutPath: codexObservability.knownRolloutPath,
    codexTransportRunning: () => late.codexTransport().running,
    ensureCodex: async () => {
      await api.startCodexAppServer();
      await api.initializeCodex({ attachSelectedThread: false });
    },
    resolveCodexTaskActivity,
    providerTurnTelemetryStore,
    terminalCommits: completion.terminalCommits,
    readTerminalRevisions: identities => completion.terminalStore.catalogTerminalRevisions(identities),
    readCodexTerminalStatuses: (identity) => completion.terminalStore.readStatuses(identity),
    commandTrace: commandTraceService,
  });
  taskCatalogService = providerCatalog.taskCatalogService;
  const providerStartup = ports.providerStartup.bind(createProviderStartupComposition({
    config,
    threadListLimit,
    selectionStore,
    taskRuns: runtimeData.taskRuns,
    agentProviders: providerCatalog.agentProviders,
    codexProviderTasks: providerOperations.codexProviderTasks,
    getProvider: selectedProvider,
    getProjectRoot: selectedProjectRoot,
    getThreadId: selectedThreadId,
    isCodex,
    startCodex: api.startCodexAppServer,
    initializeCodex: api.initializeCodex,
    sendRpc: api.sendRpc,
    refreshCodexModels: ({ source = "startup" } = {}) => providerModelCatalog.refreshCodex(
      api.sendRpc, api.saveState, { source },
    ),
    refreshClaudeModels: () => providerModelCatalog.refreshClaude(),
    resolveResumedCodexThreadTitle: api.resolveResumedCodexThreadTitle,
    applyCodexThreadSettings: api.applyCodexThreadSettings,
    saveState: api.saveState,
  }));

  if (openCodeProvider) hubMcpService.setOpenCodeSupportsActiveClaim(openCodeProvider.supportsActiveClaim);
  if (openCodeServer) agentHubRuntimeHealth.setDiagnosticSource("openCodeExecutableUpdate", () => openCodeServer.updateDiagnostics);
  const providerExecutableUpdates = createProviderExecutableUpdateComposition({
    isReady: () => agentHubRuntimeHealth.snapshot().ready,
    isStopping: () => hostState.stopping,
    canApplyRecommendations: () => !installerAdmissionClosed(installerCutoverOperation(maintenanceOperations, config.dataDir)),
    activeRuns: () => runtimeData.taskRuns.values().filter(taskRunIsActive),
    owners: {
      codex: Object.fromEntries(["supported", "status", "check", "prepare", "apply",
        "recommendedStatus", "hasSavedLogin", "exactRelease"].map(method =>
        [method, (...args) => ports.codexLifecycle.api.operateExecutableUpdate(method, ...args)])),
      claude: claudeUpdates && {
        supported: () => claudeUpdates.supportsManualUpdates,
        status: () => claudeUpdates.supportsManualUpdates ? claudeUpdates.manualStatus(providerProcess.resolveClaudeInvocation()) : {},
        recommendedStatus: ({ signal, missingOnly }) => claudeUpdates.recommendedStatus(
          providerProcess.resolveClaudeInvocation(), signal, { missingOnly }),
        hasSavedLogin: () => hasSavedClaudeLogin(),
        exactRelease: claudeUpdates.exactRelease,
        restoreLocal: options => claudeUpdates.restoreLocal({ ...options, installed: providerProcess.resolveClaudeInvocation() }),
        recoverMissing: (release, options) => claudeUpdates.recoverMissing(release, {
          ...options, installed: providerProcess.resolveClaudeInvocation(),
        }),
        check: ({ signal }) => claudeUpdates.checkManual(providerProcess.resolveClaudeInvocation(), signal),
        prepare: (release, options) => claudeUpdates.prepareManual(release, {
          ...options, installed: providerProcess.resolveClaudeInvocation(),
        }),
        apply: claudeUpdates.applyManual,
      },
      opencode: openCodeProvider?.executableUpdates,
    },
  });

  return {
    providerExecutableUpdates,
    openCodeServer,
    warmOpenCodeCatalog: openCodeProvider?.warmCatalog,
    openCodeWorktreeRecovery,
    openCodeCredentials: openCodeProvider?.credentials,
    currentOpenCodeLimit: openCodeProvider?.currentOpenCodeLimit,
    runtimeTimers,
    commandTraceService,
    usageSyncAuto,
    storageRetention,
    defaultNotificationChatId,
    ...providerProcess,
    ...accounting,
    ...runtimeData,
    workspaceCatalogStore,
    codexObservability,
    codexUsageTracker: codexObservability.usageTracker,
    turnTokenUsage: codexObservability.turnTokenUsage,
    contextCompactions: codexObservability.compactions,
    maintenanceOperations,
    installerCutover,
    isRuntimeStopping,
    claudeRunAdmission,
    codexTurnStarts: codexObservability.turnStarts,
    codexHookReceipts: codexObservability.hookReceipts,
    replaceCodexHookReceipts: codexObservability.replaceHookReceipts,
    capturedCodexExecutionOwner: codexObservability.capturedExecutionOwner,
    knownCodexRolloutPath: codexObservability.knownRolloutPath,
    rememberCodexRolloutPath: codexObservability.rememberRolloutPath,
    codexTerminalAudit: codexObservability.terminalAudit,
    ...completion,
    codexContextMaintenance,
    streamContextMaintenance,
    ...backgroundWork,
    journalBackfill,
    claudeTranscriptAudit,
    taskCatalogFinalization,
    ...providerSnapshots,
    ...providerOperations,
    ...providerCatalog,
    providerStartup,
    hubThreadNaming,
  };
}
