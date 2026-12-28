import path from "node:path";
import { createDesktopHistoryProjection } from "../interfaces/desktop/desktop-task-history.mjs";
import { readHistoryLocalInterruptions } from "../infrastructure/persistence/provider-run-terminal-store.mjs";
import { createDesktopReadSystemWiring } from "./desktop-read-system-wiring-composition.mjs";
import { createDesktopCommandWiring } from "./desktop-command-wiring-composition.mjs";
import { createDesktopRunRouterWiring } from "./desktop-run-router-wiring-composition.mjs";
import { createDesktopTaskCreationPreparation } from "./desktop-task-creation-composition.mjs";
import { WorkspaceCatalogService } from "../application/workspace-catalog-service.mjs";
import { ClientTaskSelectionService } from "../application/client-task-selection-service.mjs";
import { createRecentRestartFailure } from "../application/restart-failure-notice.mjs";
import { createDesktopSnapshotRevision } from "./desktop-snapshot-revision.mjs";
import { agentHubRuntimeHealth } from "../application/runtime-health.mjs";
import { retryAgentHubStartup } from "../application/agent-hub-startup-coordinator.mjs";
import { StreamMessagePinService } from "../application/stream-message-pin-service.mjs";
import { DesktopDirectoryPickerService } from "../interfaces/desktop/desktop-directory-picker-service.mjs";
import { runRuntimeMaintenanceCheckpoint } from "../infrastructure/persistence/runtime-maintenance-checkpoint.mjs";
import { runApprovedInstallerStorageCleanup } from "./storage-retention-composition.mjs";
import { claimInstallerWaitCutover,
  installerCutoverSnapshot, settlePreApplyInstallerRecovery, wakeRefusedInstallerWait } from "../application/installer-cutover.mjs";
import { findCodexRolloutPath } from "../providers/codex/codex-turn-usage.mjs";
import { readArchivedCodexInputInWorker, readCodexAnnotationSourceInWorker, readCodexVisualizationInWorker } from "../providers/codex/codex-rollout-activity-worker-client.mjs";
import { validClaudeModel } from "../domain/agent-runtime-settings.mjs";
import { previewHubDeveloperInstructions } from "./hub-developer-instructions-composition.mjs";
import { steeredDeferredResult } from "../interfaces/desktop/deferred-input-presentation-service.mjs";

export function createDesktopShellComposition({
  config, server = {}, diagnostics, limits, models, state, catalog,
  runtime, provider, clients, presentation, repositories,
  serverControlController, desktopCommandsPort,
}) {
  const desktopDirectoryPicker = new DesktopDirectoryPickerService({ projectRoot: config.projectRoot });
  const { projects, maxSpeechJobs, maxDeferredInputs, taskExecutionOwners,
    globalWorkLogProjectRoots } = limits;
  const {
    hostState,
    selectionStore,
    agentPreferences,
    selectedProvider,
    selectedProjectRoot,
    selectedTaskTitle,
    selectedThreadId,
    isCodex,
    selectedTask,
    selectedTurnTarget,
    activeProject,
    selectedRun,
    saveState,
    savePinnedTaskTitles,
  } = state;
  const {
    getTaskCatalog,
    refreshTaskCatalog,
    taskCatalogService,
    invalidateTaskCatalog,
    mergeTaskCatalog,
    findProject,
    resolveSelectionProjectRoot,
    pinTaskTitle,
    storedCodexThreadTitle,
    dismissedExternalTasks,
  } = catalog;
  const {
    taskRuns,
    instanceGuard,
    taskSyncStore,
    messagePins,
    taskRunIsActive,
    backgroundJobs,
    rateLimitTelemetry,
    currentOpenCodeLimit,
    providerExecutableUpdates,
    rateLimitHistoryStore,
    providerTurnTelemetryStore,
    workLogUsageStore,
    workLogUsageRemoteConfigStore,
    workspaceCatalogStore,
    taskReleasePlanner,
    streamHandoff,
    runtimeStateStore,
    commandTraceService,
    taskReadStateStore,
    usdRubRateStore,
    pendingInputs,
    queuedInputs,
    contextCompactions,
    maintenanceOperations,
    installerCutover,
    isRuntimeStopping,
    approvalController,
    taskDiffs,
    managedRunLifecycle,
    turnEndDelivery,
    deferredInputs, composerTransfers,
    taskProgress,
    taskExternalActivity,
    scheduleQueuedInput,
    isDeferredInputProcessing,
    withDeferredInputAction,
    cancelDeferredInputSchedule,
    cleanupDeferredFiles,
    updateDeferredDesktopReceipt,
    updateDeferredMessage,
    scheduleNextDeferredInput,
    wakeDeferredInputs,
    queuedBehindPending,
    hasDurableSteerInbox,
    startTurn,
    launchTurn,
    runTaskTitle,
    streamContextMaintenance,
    streamMaintenance,
    taskBoard,
    taskLifecycle,
    hubMcpService,
    taskGitWorkspaces,
    taskVoiceTranscriber,
    attachmentDirectory,
    codexContextMaintenance,
    usageSyncAuto,
    usageSyncRemoteConfigStore,
  } = runtime;
  const {
    agentProviders,
    codexTransport,
    startCodexAppServer,
    initializeCodex,
    attachCodexThread,
    listThreads,
    threadTitle,
    restoreCodexTaskSettings,
    switchCodexModel,
    switchModel,
    updateActiveCodexThreadSettings,
    rememberCodexTaskSettings,
    createThread,
    sendRpc,
    latestThreadContextUsage,
    importCodexDesktopAttachments,
  } = provider;
  const {
    miniAppLifecycle,
    desktopMessageReceipts,
    desktopAttachmentDescriptors,
    desktopAttachmentPaths,
    desktopOpenAttachment,
    desktopUploadAttachment,
    desktopSubmitBugReport,
    readCachedHistory,
    refreshHistory,
    sendMessage,
    sendMessageTo,
    telegram,
    announceDesktopRestart,
    performRestart,
    sendTaskSwitchNotification,
    sendTaskAlreadySelectedNotification,
    bindRunMessage,
  } = clients;
  const {
    formatArchiveMessage,
    showLastMessageReplyMarkup,
    taskExecutionRuntimeLabel,
    catalogEntryIsSelected,
    taskOrderingActivityAtMs,
    updateTaskRunTitle,
    taskRunKey,
    samePath,
  } = presentation;
  const { resolveTaskGitRepoRoots, findRepositoryWriteConflict } = repositories;

  const streamMessagePins = new StreamMessagePinService({
    store: messagePins,
    workspaceCatalog: workspaceCatalogStore,
    resolveMessage: (identity) => taskSyncStore.durableMessageCandidate(identity),
  });

  const streamDetails = (streamId) => {
    const stream = workspaceCatalogStore.stream(streamId);
    const workspace = stream && workspaceCatalogStore.workspace(stream.workspaceId);
    if (!workspace || workspace.archivedAtMs != null || stream.archivedAtMs != null) return null;
    return { workspaceId: workspace.id, workspaceName: workspace.name, streamName: stream.displayName || stream.name,
      streamOrdinal: stream.ordinal };
  };
  const currentThread = (streamId) => workspaceCatalogStore.activeThread(streamId);

  const recentRestartFailure = createRecentRestartFailure({
    operations: maintenanceOperations,
    isStopping: () => hostState.stopping,
  });

  const visibleThreadsForStream = (streamId) => {
    const background = workspaceCatalogStore.backgroundVisibility?.();
    return workspaceCatalogStore.threadsForStream(streamId)
      .filter(thread => !background?.thread(thread) || background.stream(streamId));
  };
  const providerModelDefaults = () => runtimeStateStore.providerModelDefaults();
  const codexModelIds = () => models.codexModels.map(option => option.value);
  const codexStreamModelFallback = () => {
    const catalog = codexModelIds();
    return catalog.length && !catalog.includes("gpt-5.6-terra") ? catalog[0] : "gpt-5.6-terra";
  };
  const defaultCodexStreamModel = () => {
    const model = providerModelDefaults().codex?.model;
    return codexModelIds().includes(model) ? model : codexStreamModelFallback();
  };
  const desktopReadSystem = createDesktopReadSystemWiring({
    config,
    models,
    projects,
    maxSpeechJobs,
    state: {
      activeProvider: selectedProvider,
      activeProjectRoot: selectedProjectRoot,
      activeThreadTitle: selectedTaskTitle,
      autoApprove: () => hostState.autoApprove,
      chatId: () => hostState.chatId,
      threadId: selectedThreadId,
      isCodex,
      hasThread: () => Boolean(selectedThreadId()),
      selectedTask,
      selectedTurnTarget,
      activeProject,
      restartRequest: () => hostState.restartRequest,
      restartAdmissionClosed: isRuntimeStopping,
    },
    services: {
      preferences: (targetProvider) => agentPreferences.current(targetProvider),
      preferencesSnapshot: () => agentPreferences.snapshot(),
      providerModelDefaults,
      codexStreamModelFallback,
      formattedRateLimits: (targetProvider) => rateLimitTelemetry.formatted(targetProvider),
      activeRunCount: () => {
        const background = workspaceCatalogStore.backgroundVisibility?.().thread;
        return taskRuns.values().filter(run => taskRunIsActive(run) && !background?.(run)).length;
      },
      backgroundVisibility: () => workspaceCatalogStore.backgroundVisibility?.(),
      backgroundJobCount: () => backgroundJobs.size,
      readRateLimitHistory: (params, onTiming) => rateLimitTelemetry.history(params, onTiming),
      readProviderTurnTelemetry: (params) => providerTurnTelemetryStore?.recent?.(params) ?? [],
      readUsageHistory: (params, commandId) => workLogUsageStore.usageHistory(params, commandId),
      refreshCatalog: refreshTaskCatalog,
      threadsForStream: visibleThreadsForStream,
      currentThread,
      streamDetails,
      searchTurns: (...args) => workLogUsageStore.searchTurns(...args),
      searchMessages: (...args) => taskSyncStore.searchMessages(...args),
      messageSearchStatus: (...args) => taskSyncStore.messageSearchStatus(...args),
      markMessageSearchThread: (...args) => taskSyncStore.markMessageSearchThread(...args),
      refreshHistory,
      projectRoots: () => projects.map((project) => project.path),
      samePath,
      miniAppPublisher: () => miniAppLifecycle.publisher,
      trustedDeviceStore: runtime.trustedDeviceStore,
      resolveTask: desktopCommandsPort.api.messageTarget,
      lastTaskMessage: runtime.savedLastTaskMessageRecord,
      forgetLastTaskMessage: async (identity) => {
        const removed = runtime.rememberLastTaskMessage(identity, "", { removeTurnId: true });
        if (removed) await saveState();
        return removed;
      },
      enqueueSpeech: (target, text) => backgroundJobs.enqueue(
        "speech",
        { chatId: hostState.chatId, text },
        hostState.chatId,
        { dedupeKey: `desktop:${target.provider}:${target.threadId}:speech` },
      ),
      latestContextUsage: latestThreadContextUsage,
      isCompacting: (contextThreadId) => contextCompactions.isRunning(contextThreadId),
      compactionFor: (contextThreadId) => contextCompactions.get(contextThreadId),
      recoverCompactionEstimate: (threadId, turnId) => (
        codexContextMaintenance?.recoverCompactionEstimate(threadId, turnId)
      ),
      maintenanceFor: (target) => streamMaintenance.entry(target),
      desktopSnapshotRevision: createDesktopSnapshotRevision({
        pendingInputs,
        queuedInputs,
        approvalController,
        hostState,
        contextCompactions,
        taskCatalogService,
        streamMaintenance,
        taskRuns,
        selectionStore,
        agentPreferences,
        interfaceLanguageSetting: config.interfaceLanguageSetting,
        providerModelDefaults,
        modelCatalogRevision: models.modelCatalogRevision,
        taskBoard,
        lastTaskMessageRevision: () => runtime.lastTaskMessageRevision(),
        taskReadStateStore,
        desktopMessageReceipts,
        messagePins,
        messageCommandRevision: () => runtimeStateStore.messageCommandRevision ?? 0,
        taskSyncStore,
        usdRubRateStore,
        serverControlController,
        recentRestartFailure,
      }),
      runForTask: (task) => taskRuns.forTask(task),
      runTitle: runTaskTitle,
      findProject,
      catalogEntryIsSelected,
      executionRuntimeLabel: taskExecutionRuntimeLabel,
      orderingActivityAtMs: taskOrderingActivityAtMs,
      catalogEntries: getTaskCatalog,
      workspaceHierarchy: () => workspaceCatalogStore.hierarchy(),
      workspaceFolderCatalog: () => workspaceCatalogStore.workspaceFolderCatalog(),
      archivedWorkspaces: () => workspaceCatalogStore.archivedWorkspaces(),
      taskBoardSnapshot: (options) => taskBoard.snapshot({ ...options, compactPresentation: true }),
      readDesktopTaskBoard: taskBoard?.readDesktopBoard ? () => taskBoard.readDesktopBoard() : undefined,
      taskBoardSnapshotRevision: () => taskBoard.snapshotRevision,
      workspaceCatalogRevision: () => workspaceCatalogStore.snapshotRevision,
      taskBoardWorkspaces: () => taskBoard.workspaces(),
      taskBoardLayout: () => taskBoard.layout(),
      catalogStale: () => taskCatalogService.stale,
      mergeCatalog: mergeTaskCatalog,
      pendingValues: () => [...pendingInputs.values()],
      queuedValues: () => [...queuedInputs.values()],
      queuedBehindPending,
      hasDurableSteerInbox,
      describeAttachments: desktopAttachmentDescriptors,
      receiptForMessage: (identity) => runtimeStateStore.projectMessageReceipt(desktopMessageReceipts.get(identity)),
      receiptForCommand: (clientUserMessageId) => {
        const identity = { clientUserMessageId };
        // The ledger wins when it owns a command. A retained runtime receipt
        // still represents a real result when no ledger row owns that ID.
        const receipt = runtimeStateStore.projectMessageReceipt(desktopMessageReceipts.get(identity) ?? identity);
        return receipt?.result ? receipt : null;
      },
      recentReceipts: () => runtimeStateStore.projectMessageReceipts(desktopMessageReceipts.recent(100)),
      messagePinsSnapshot: () => streamMessagePins.snapshot(),
      receiptsForTurn: (identity) => desktopMessageReceipts.findAllByTurn(identity),
      interstreamOriginForClientMessage: (clientUserMessageId) => (
        workspaceCatalogStore.interstreamOriginForClientMessage(clientUserMessageId)
      ),
      approvalSnapshot: () => approvalController.snapshot(),
      readQuestionAnswers: params => approvalController.asyncQuestions.readAnswers(params),
      restartBlockingRuns: runtime.restartBlockingRuns,
      recentRestartFailure,
      compactionCount: () => contextCompactions.runningCount(),
      mediaJobCount: () => backgroundJobs.mediaSize,
      speechJobCount: () => backgroundJobs.speechSize,
      exchangeRates: usdRubRateStore,
      serverSnapshot: (...args) => serverControlController.projectSnapshot(...args),
      refreshServerSnapshotSettings: (...args) => serverControlController.refreshSnapshotSettings(...args),
      readStateStore: taskReadStateStore,
      commandTrace: commandTraceService,
      hasAllowedUsers: () => Boolean(config.allowedUserIds.size),
      androidEnabled: () => Boolean(config.components.androidApp),
      readCodexAnnotationSource: async (identity, startedAt) => {
        const file = await findCodexRolloutPath(identity.threadId, startedAt, { requireUnique: identity.includeCompactReferences === true });
        return file ? readCodexAnnotationSourceInWorker(file, identity) : null;
      },
      readCachedHistory,
      chatResultRevision: (identity) => taskSyncStore.chatResultRevision(identity),
      committedAnswer: (identity) => taskReadStateStore.committedAnswer(identity),
      supersededAnswer: (identity) => taskReadStateStore.supersedes(identity),
      readHistoryAnnotationBatch: (identity) => taskSyncStore.historyAnnotationBatch(identity),
      hasHistoryAnnotationCommand: (identity) => taskSyncStore.hasHistoryAnnotationCommand(identity),
      readLocalInterruptions: candidates => readHistoryLocalInterruptions(config.dataDir, candidates),
      ...createDesktopHistoryProjection({
        taskSyncStore, turnEndDelivery, readStateStore: taskReadStateStore, warn: (...args) => console.warn(...args),
        readArchivedInputAttachments: async (identity) => {
          const file = await findCodexRolloutPath(identity.threadId, "", { compressed: true, requireUnique: true });
          if (!file) return [];
          const users = await readArchivedCodexInputInWorker(file, identity);
          return Promise.all(users.map(async ({ clientUserMessageId, attachmentSources }) => ({
            role: "user", clientUserMessageId,
            attachments: await importCodexDesktopAttachments(attachmentSources),
          })));
        },
      }),
      readVisualization: async (identity, startedAt, traceTiming) => {
        const lookupStarted = performance.now();
        let file;
        try {
          file = await findCodexRolloutPath(identity.threadId, startedAt);
        } finally {
          traceTiming?.("visualization-rollout-lookup", file ? "succeeded" : "failed",
            performance.now() - lookupStarted);
        }
        if (!file) return null;
        const submitted = performance.now();
        let workerSample;
        const timing = traceTiming && ((sample) => { workerSample = sample; });
        let html;
        try {
          html = await readCodexVisualizationInWorker(file, { ...identity, attachmentDirectory }, timing);
          return html;
        } finally {
          if (traceTiming) {
            const { queueWaitMs, readMs, returnMs, scanBytes, seekBytes, decodedRecords, offsetSource } = workerSample ?? {};
            traceTiming("visualization-rollout-worker", html ? "succeeded" : "failed",
              performance.now() - submitted, { queueWaitMs, readMs, returnMs, scanBytes, seekBytes, decodedRecords, offsetSource });
          }
        }
      },
      refreshHistory,
      attachmentImporter: importCodexDesktopAttachments,
      warn: (...args) => console.warn(...args),
    },
  });

  hubMcpService.setHistoryReader(taskSyncStore, desktopReadSystem.scheduleWorkspaceMessageIndex);

  let desktopRunCoordinator = null;
  const blockingRunForWorkspace = (workspaceId) => {
    const activeRun = taskRuns.values().find((run) => (
      taskRunIsActive(run)
      && workspaceCatalogStore.stream(run.streamId)?.workspaceId === workspaceId
    ));
    if (activeRun) return activeRun;
    return desktopRunCoordinator?.hasPendingAdmission((target) => (
      workspaceCatalogStore.stream(target.streamId)?.workspaceId === workspaceId
    )) ? { status: "admitting" } : null;
  };
  const workspaceCatalog = new WorkspaceCatalogService({
    store: workspaceCatalogStore,
    taskBoard,
    blockingRunForWorkspace,
    defaultCodexStreamModel,
  });
  const workspaceMutation = async (run, {
    resultKey = "", commandId = "", catalogReceipt = false, stagePrefix = "workspace-move", rename = false,
  } = {}) => {
    const measure = (stage, operation) => commandId && commandTraceService?.measureBestEffort
      ? commandTraceService.measureBestEffort({ commandId, stage, transport: "runtime" }, operation)
      : operation();
    const result = await measure(`${stagePrefix}-catalog-write`, run);
    invalidateTaskCatalog();
    // These catalog commands are durable before this point. Only legacy callers need
    // the separate runtime-state flush and a new full snapshot in the response.
    if (catalogReceipt) return {
      catalogCommitted: true,
      catalogRevision: workspaceCatalogStore.snapshotRevision,
      ...(rename ? { catalogName: { id: result.id, name: result.name, displayName: result.displayName } } : {}),
    };
    await measure(`${stagePrefix}-state-save`, () => saveState());
    const snapshot = await measure(`${stagePrefix}-snapshot`, () => desktopReadSystem.desktopSnapshot({ refresh: true }));
    return resultKey ? { ...snapshot, [resultKey]: result } : snapshot;
  };

  const prepareTaskCreation = createDesktopTaskCreationPreparation({
    selectedProjectRoot,
    findProject,
    taskGitWorkspaces,
    selectionStore,
    agentPreferences,
    hostState,
    saveState,
  });

  const telegramSelection = new ClientTaskSelectionService({
    sessionState: hostState,
    fallbackSelection: selectedTask,
    fallbackTitle: selectedTaskTitle,
    findProject,
    resolveProjectRoot: resolveSelectionProjectRoot,
    isManagedCodexThread: binding => binding.provider === "codex"
      && Boolean(taskGitWorkspaces.worktreeTaskScope(binding.projectRoot)),
    catalogEntries: getTaskCatalog,
    catalogEntryIsSelected,
    preferences: agentPreferences,
    samePath,
    save: saveState,
  });
  const telegramSelectedTask = (...args) => telegramSelection.selectedTask(...args);
  const telegramTaskTitle = (...args) => telegramSelection.title(...args);
  const telegramSelectedTurnTarget = (...args) => telegramSelection.turnTarget(...args);
  const telegramCurrentUiContextToken = (...args) => telegramSelection.currentUiContextToken(...args);
  const telegramUiCallback = (...args) => telegramSelection.uiCallback(...args);
  const selectTelegramTaskFromBinding = (binding, ...args) => telegramSelection.select(binding, ...args);
  const clearTelegramTaskSelection = (...args) => telegramSelection.clear(...args);
  const telegramSelectionNotificationOptions = (options = {}) => ({
    ...options,
    selectedTask: telegramSelectedTask(options.targetChatId),
    taskTitle: telegramTaskTitle(options.targetChatId),
    projectName: findProject(telegramSelectedTask(options.targetChatId).projectRoot)?.name ?? "",
  });

  const desktopCommands = createDesktopCommandWiring({
    models: {
      reasoningEfforts: models.reasoningEfforts,
      claudeReasoningEfforts: models.claudeReasoningEfforts,
      collaborationModes: models.collaborationModes,
    },
    projects,
    state: {
      activeProvider: selectedProvider,
      activeProjectRoot: selectedProjectRoot,
      activeTaskTitle: selectedTaskTitle,
      autoApprove: () => hostState.autoApprove,
      setAutoApprove: (value) => hostState.setAutoApprove(value),
      chatId: () => hostState.chatId,
      threadId: selectedThreadId,
      updateOffset: () => hostState.updateOffset,
      processingUpdateId: () => hostState.processingUpdateId,
      restartRequest: () => hostState.restartRequest,
      setRestartRequest: (value) => hostState.setRestartRequest(value),
      isStopping: () => hostState.stopping,
      latestDiff: () => hostState.latestDiff,
      setLatestDiff: (value) => hostState.setLatestDiff(value),
      isCodex,
      selectedTask,
      telegramSelectedTask,
    },
    services: {
      catalogEntries: getTaskCatalog,
      refreshCatalog: refreshTaskCatalog,
      snapshot: desktopReadSystem.desktopSnapshot,
      taskHistory: desktopReadSystem.desktopTaskHistory,
      readTurn: (identity, options) => workLogUsageStore.readNavigationTurn(identity, options),
      committedAnswer: (identity) => taskReadStateStore.committedAnswer(identity),
      supersededAnswer: (identity) => taskReadStateStore.supersedes(identity),
      searchMessage: (identity) => taskSyncStore.searchMessage(identity),
      threadsForStream: visibleThreadsForStream,
      currentThread,
      streamDetails,
      taskGitWorkspaces,
      samePath,
      warn: (...args) => console.warn(...args),
      pinTitle: pinTaskTitle,
      sendRpc,
      expectTitleConfirmation: runtime.expectTaskTitleConfirmation,
      invalidateCatalog: invalidateTaskCatalog,
      runForTask: (target) => taskRuns.forTask(target),
      taskBoard,
      workspaceCatalog: workspaceCatalogStore,
      streamMessagePins,
      updateRunTitle: updateTaskRunTitle,
      catalogEntryIsSelected,
      selection: {
        current: selectedTask,
        setTitle: (title) => selectionStore.setTitle(title),
        clearCodex: () => selectionStore.setThread(null, { provider: "codex", title: "" }),
        selectCodex: (id, title) => selectionStore.setThread(id, { provider: "codex", title }),
      },
      saveTitles: savePinnedTaskTitles,
      saveState,
      saveTaskSelection: options => {
        const { activeProjectRoot, streamId, activeThreadTitle, activeProvider, threadIds } = selectionStore.serialize();
        const { codexModel, codexReasoningEffort, codexCollaborationMode,
          claudeModel, claudeReasoningEffort, claudeCollaborationMode } = agentPreferences.snapshot();
        const { codexTaskSettings } = runtime.taskMetadata.snapshot();
        return runtimeStateStore.saveTaskSelection({
          activeProjectRoot, streamId, activeThreadTitle, activeProvider, threadIds,
          codexModel, codexReasoningEffort, codexCollaborationMode,
          claudeModel, claudeReasoningEffort, claudeCollaborationMode, codexTaskSettings,
        }, options);
      },
      deleteCodexSettings: (targetThreadId) => runtime.taskMetadata.deleteCodexSettings(targetThreadId),
      listCodexTasks: listThreads,
      codexTaskTitle: threadTitle,
      restoreCodexSettings: restoreCodexTaskSettings,
      diffs: {
        setLatest: (value) => hostState.setLatestDiff(value),
        forTask: (target) => taskDiffs.get(taskRunKey(target)) ?? "",
        refresh: runtime.refreshTaskDiff,
      },
      providerCancel: (run) => agentProviders.call(run.provider, "cancelRun", run),
      commandTrace: commandTraceService,
      progress: {
        setStage: (...args) => taskProgress.setStage(...args),
        finish: (...args) => taskProgress.finish(...args),
      },
      dismissedExternalTasks,
      completeRun: (run) => managedRunLifecycle.complete(run),
      createTask: createThread,
      prepareTaskCreation,
      providerAvailable: id => agentProviders.has(id),
      streamContextMaintenance,
      streamHandoff,
      workspaceCatalog: workspaceCatalogStore,
      workspaceCatalogService: workspaceCatalog,
        workspaceMutation,
      blockingWorkCount: runtime.restartBlockingWorkCount,
      maintenanceOperations,
      announceDesktopRestart,
      sendTelegram: sendMessage,
      performRestart,
      findProject,
      resolveSelectionProjectRoot,
      selectionStore,
      rememberCodexSettings: rememberCodexTaskSettings,
      captureCodexPreferences: () => agentPreferences.captureCodex(),
      restoreCodexPreferences: (value) => agentPreferences.restoreCodex(value),
      agentPreferences,
      storedCodexThreadTitle,
      taskRunKey,
      storedTaskDiff: (key) => taskDiffs.get(key),
      codexTransportRunning: () => codexTransport.running,
      startCodex: startCodexAppServer,
      initializeCodex,
      attachCodexThread,
      isCompacting: (value) => contextCompactions.isRunning(value),
      switchCodexModel,
      switchClaudeModel: switchModel,
      updateCodexThreadSettings: updateActiveCodexThreadSettings,
      getCodexReasoning: () => agentPreferences.codexReasoningEffort,
      setCodexReasoning: (value) => agentPreferences.setCodexReasoning(value),
      getClaudeReasoning: () => agentPreferences.claudeReasoningEffort,
      setClaudeReasoning: (value) => agentPreferences.setClaudeReasoning(value),
      getCodexMode: () => agentPreferences.codexCollaborationMode,
      setCodexMode: (value) => agentPreferences.setCodexMode(value),
      getClaudeMode: () => agentPreferences.claudeCollaborationMode,
      setClaudeMode: (value) => agentPreferences.setClaudeMode(value),
      getIncludeClaudeUsage: () => agentPreferences.includeClaudeUsage,
      setIncludeClaudeUsage: (value) => {
        agentPreferences.setIncludeClaudeUsage(value);
        workLogUsageStore.setIncludeClaudeUsage(value);
      },
      interfaceLanguageSetting: config.interfaceLanguageSetting,
      getActivityRecentMinutes: () => agentPreferences.activityRecentMinutes,
      setActivityRecentMinutes: (value) => agentPreferences.setActivityRecentMinutes(value),
      getStreamOrderMode: () => agentPreferences.streamOrderMode,
      setStreamOrderMode: (value) => agentPreferences.setStreamOrderMode(value),
      getStreamCardWidthMode: () => agentPreferences.streamCardWidthMode,
      setStreamCardWidthMode: (value) => agentPreferences.setStreamCardWidthMode(value),
      getStreamCardFixedWidth: () => agentPreferences.streamCardFixedWidth,
      setStreamCardFixedWidth: (value) => agentPreferences.setStreamCardFixedWidth(value),
      getStreamCardGapEnabled: () => agentPreferences.streamCardGapEnabled,
      setStreamCardGapEnabled: (value) => agentPreferences.setStreamCardGapEnabled(value),
      getPinnedWorkspaceStreams: () => agentPreferences.pinnedWorkspaceStreams,
      setPinnedWorkspaceStreams: (value) => agentPreferences.setPinnedWorkspaceStreams(value),
      getQuickMessages: () => agentPreferences.quickMessages,
      setQuickMessages: (value) => agentPreferences.setQuickMessages(value),
      getQuickMessageActionMode: () => agentPreferences.quickMessageActionMode,
      setQuickMessageActionMode: (value) => agentPreferences.setQuickMessageActionMode(value),
      projectUsage: (includeClaudeUsage) => workLogUsageStore.project(null, {
        includeClaudeUsage,
        projectRoot: config.projectRoot,
        projectionProjectRoots: globalWorkLogProjectRoots,
      }),
      approvalController,
      preferencesSnapshot: () => agentPreferences.snapshot(),
      selectedRun,
      sendTaskSwitchNotification: (options) => sendTaskSwitchNotification(
        telegramSelectionNotificationOptions(options),
      ),
      sendTaskAlreadySelectedNotification: (options) => sendTaskAlreadySelectedNotification(
        telegramSelectionNotificationOptions(options),
      ),
      formatArchiveMessage,
      sendMessage: sendMessageTo,
      showLastMessageReplyMarkup,
      bindRunMessage,
      telegram,
      telegramTaskTitle,
      telegramSelectedTurnTarget,
      telegramCurrentUiContextToken,
      telegramUiCallback,
      selectTelegramTaskFromBinding,
      clearTelegramTaskSelection,
    },
  });

  const desktopActions = desktopCommands.desktopSnapshotActions;
  const runtimeHealth = ({ includeInstallerWaitScope } = {}) => {
    const health = agentHubRuntimeHealth.snapshot();
    return {
      ...health,
      installerCutover: installerCutoverSnapshot({
        operation: installerCutover.operation(),
        runtimeReady: health.ready && !hostState.stopping,
        runs: taskRuns.values().filter(taskRunIsActive),
        pendingAdmission: desktopRunCoordinator?.hasPendingAdmission(() => true),
        maintenanceCount: streamMaintenance.activeCount(),
        maintenanceAdmissionProtected: streamMaintenance.installerAdmissionProtected,
      }),
      ...(includeInstallerWaitScope ? { localBranchWaitDataDir: config.dataDir } : {}),
      ...(process.env.AGENT_HUB_PACKAGE_HANDOFF_PROTOCOL === "1" && typeof desktopActions.restartPackage === "function"
        ? { packageHandoff: { protocol: 1 } } : {}),
      process: {
        pid: process.pid,
        instanceId: String(server.instanceId ?? ""),
        releaseId: String(server.releaseId ?? ""),
      },
    };
  };
  const desktopRunRouter = createDesktopRunRouterWiring({
    config,
    constants: { maxDeferredInputs, taskExecutionOwners },
    state: {
      chatId: () => hostState.chatId,
      selectedTask,
      telegramSelectedTask,
      activeTaskTitle: selectedTaskTitle,
    },
    services: {
      getVoiceInputLanguage: () => agentPreferences.voiceInputLanguage,
      startManualCompaction: (target) => streamContextMaintenance.compact(target),
      reconcileTerminalCommands: () => turnEndDelivery.reconcileConflictedCommands(
        () => agentHubRuntimeHealth.snapshot().ready && !hostState.stopping,
      ),
      deferredInputs, composerTransfers,
      saveState,
      persistDeferredIntake: (item, destination, fallbackReceipt = null) => runtimeStateStore.saveDeferredIntake({
        item,
        destination,
        receipt: desktopMessageReceipts.get({
          provider: item.provider,
          threadId: item.threadId,
          clientUserMessageId: item.clientUserMessageId,
        }) ?? fallbackReceipt,
      }),
      commandTrace: commandTraceService,
        usageSyncAuto,
      usageSyncRemoteConfigStore: workLogUsageRemoteConfigStore,
      executionRuntimeLabel: taskExecutionRuntimeLabel,
      sendMessageTo,
      resolveRepoRoots: resolveTaskGitRepoRoots,
      refreshCatalog: refreshTaskCatalog,
      activeRuns: () => taskRuns.values().filter(taskRunIsActive),
      findConflict: findRepositoryWriteConflict,
      taskRuns,
      providers: agentProviders,
      externalActivity: taskExternalActivity,
      beginRun: (input, target) => {
        const targetStreamId = String(target?.streamId ?? "").trim();
        const targetStream = targetStreamId ? workspaceCatalogStore.stream(targetStreamId) : null;
        if (targetStreamId && (
          !targetStream || workspaceCatalog.permanentDeletionPending(targetStream.workspaceId)
        )) {
          const error = new Error("Run target Workspace or Stream no longer exists");
          error.code = "RUN_TARGET_NOT_FOUND";
          throw error;
        }
        return managedRunLifecycle.begin(input, target);
      },
      rollbackAdmission: (run) => managedRunLifecycle.releaseAdmission(run),
      launchTurn,
      describeAttachments: desktopAttachmentDescriptors,
      hasDeferredBacklog: (target) => deferredInputs.hasBacklog(target),
      isMaintenanceActive: (target) => streamContextMaintenance.isActive(target),
      isManagedMaintenanceActive: (target) => streamContextMaintenance.isManagedActive(target),
      isRuntimeStopping,
      scheduleDeferred: scheduleQueuedInput,
      setProgressStage: (...args) => taskProgress.setStage(...args),
      noteRunActivity: (...args) => taskProgress.noteActivity(...args),
      scheduleProgressUpdate: (...args) => taskProgress.schedule(...args),
      rekeyDeferredOccupancy: (binding) => runtimeStateStore.rekeyMessageCommandOccupancy(binding),
      persistDeferredCancellation: (item, options) => runtimeStateStore.cancelDeferredInput(item, options),
      writeComposerReservation: (...args) => runtimeStateStore.writeComposerReservation(...args),
      reserveDeferredSteer: (item) => runtimeStateStore.reserveDeferredSteer(item),
      completeCodexSteer: (item, result, commandId) => runtimeStateStore.completeCodexSteer(
        item, steeredDeferredResult(item, result, desktopAttachmentDescriptors), commandId,
      ),
      findCompletedCodexSteer: (clientUserMessageId, itemId) => {
        const record = runtimeStateStore.messageCommand(clientUserMessageId);
        if (record?.state !== "completed" || record.result?.provider !== "codex"
          || record.result.steered !== true || record.result.id !== itemId) return null;
        return { ...record.result, clientUserMessageId: record.clientUserMessageId };
      },
      readCodexSteer: async (target, clientUserMessageId) => {
        const turn = await agentProviders.call("codex", "findTurnByClientMessage", target, clientUserMessageId);
        const turnId = String(turn?.id ?? turn?.turnId ?? "");
        const run = taskRuns.forTask(target);
        return turnId ? { accepted: true, steered: true, turnId, threadId: target.threadId,
          runId: run?.turnId === turnId ? run.id : null,
          clientUserMessageId } : null;
      },
      findDurableDeferredInput: (identity) => runtimeStateStore.deferredInputForCancellation(identity),
      telegram,
      attachmentPaths: desktopAttachmentPaths,
      receipts: desktopMessageReceipts,
      pendingInputs,
      queuedInputs,
      findReceiptByResultId: (id) => desktopMessageReceipts.findByResultId(id),
      isDeferredInputProcessing,
      withDeferredInputAction,
      cancelDeferredInputSchedule,
      updateDeferredReceipt: updateDeferredDesktopReceipt,
      cleanupDeferredFiles,
      updateDeferredMessage,
      scheduleNextDeferredInput,
      scheduleQueuedInput,
      startTurn,
      runForTask: (target) => taskRuns.forTask(target),
      setAutostart: (params) => serverControlController.setAutostart(params),
      updateServerConfiguration: (params) => serverControlController.updateConfiguration(params),
      startProviderLogin: (params, options) => serverControlController.startProviderLogin(params, options),
      providerCliUpdateStatus: ({ provider }) => providerExecutableUpdates?.status(provider),
      providerCliUpdate: ({ provider, operation, version }) => providerExecutableUpdates?.start(provider, operation, version),
      connectGitHub: (params) => serverControlController.connectGitHub(params),
      pollGitHubLogin: (params) => serverControlController.pollGitHubLogin(params),
      cancelGitHubLogin: (params) => serverControlController.cancelGitHubLogin(params),
      githubBrowserSession: (params) => serverControlController.githubBrowserSession(params),
      disconnectGitHub: () => serverControlController.disconnectGitHub(),
      openCodeCredentials: serverControlController.openCodeCredentials,
      startOpenCodeInstallation: (restart) => serverControlController.startOpenCodeInstallation(restart),
      submitProviderLoginCode: (params) => serverControlController.submitProviderLoginCode(params),
      cancelProviderLogin: (params) => serverControlController.cancelProviderLogin(params),
      readPreTurnInstructions: () => serverControlController.readPreTurnInstructions(),
      setHubGuideSection: (params) => serverControlController.setHubGuideSection(params),
      githubAccount: serverControlController.githubAccount,
      readQuestionAnswers: params => approvalController.asyncQuestions.readAnswers(params),
      readContextRules: (params) => {
        if (params.ruleId != null) return workspaceCatalogStore.contextSharedRule(params.ruleId);
        if (params.scopeType != null) return workspaceCatalogStore.contextRuleTarget(params);
        return workspaceCatalogStore.contextRulesCatalog();
      },
      previewContextRules: ({ streamId }) => previewHubDeveloperInstructions({
        streamId, workspaceCatalogStore, preTurnInstructions: serverControlController.preTurnInstructions,
      }),
      saveContextRules: (params) => {
        if (params.kind === "shared") return workspaceCatalogStore.saveContextSharedRule(params);
        if (params.kind === "link") return workspaceCatalogStore.setContextRuleLink(params);
        if (params.kind === "own") return workspaceCatalogStore.updateContextOwnRules(params);
        throw new Error("Неизвестное действие с правилами контекста.");
      },
      updateGlobalPreTurnInstructions: (params) => serverControlController.updateGlobalPreTurnInstructions(params),
      readRootAgents: () => serverControlController.readRootAgents(),
      updateRootAgents: (params) => serverControlController.updateRootAgents(params),
      taskBoard,
      taskVoiceTranscriber,
      taskLifecycle,
      taskGitWorkspaces,
      hubMcpService,
      streamMaintenance,
      attachmentDirectory,
      usageSyncAuto,
      usageSyncRemoteConfigStore,
      workspaceCatalog: workspaceCatalogStore,
      streamMessagePins,
    },
    desktop: {
      snapshot: desktopReadSystem.desktopSnapshot,
      saveProviderModelDefault: async ({ provider, model, clientTraceId }, context) => {
        const notApplied = message => ({ provider, model, operationId: clientTraceId, outcome: "not-applied", message });
        const valid = provider === "opencode" && config.openCode
          ? typeof model === "string" && model.length <= 256 && /^[^/\s]+\/[^\s]+$/u.test(model)
          : provider === "claude" ? typeof model === "string" && model === model.trim() && validClaudeModel(model)
          : provider === "codex" && codexModelIds().includes(model);
        if (!valid) return notApplied("Модель агента больше недоступна");
        try {
          const saved = await runtimeStateStore.saveProviderModelDefault(provider, model, {
            requestId: clientTraceId,
            onTiming: ({ queueDepth, queueWaitMs, persistenceMs, contentionWaitMs, attempts, outcome }) => {
              commandTraceService?.recordBestEffort?.({
                commandId: clientTraceId, stage: "provider-model-default-save", transport: context?.source ?? "runtime",
                outcome: outcome === "ok" ? "succeeded" : "failed",
                monotonicDurationMs: persistenceMs,
                metadata: { queueDepth, queueWaitMs, contentionWaitMs, attempts },
              });
            },
          });
          return { provider, ...saved };
        } catch (error) {
          if (!error?.providerModelDefaultNotApplied) throw error;
          return notApplied(error.message);
        }
      },
      providerModelDefaultOutcome: ({ provider, operationId }) =>
        runtimeStateStore.providerModelDefaultOutcome(operationId, provider),
      refreshModelCatalog: async () => ({
        refreshed: await models.refreshCodexModels(),
        snapshot: await desktopReadSystem.desktopSnapshot(),
      }),
      runtimeHealth,
      runtimeMaintenanceCheckpoint: params => runRuntimeMaintenanceCheckpoint(maintenanceOperations, {
        dataDir: config.dataDir, instanceId: instanceGuard.instanceToken,
        cleanupInstallerStorage: approved => runApprovedInstallerStorageCleanup({
          runtimeRoot: path.dirname(config.dataDir), store: maintenanceOperations, approved, readHealth: runtimeHealth,
          isStopping: () => hostState.stopping,
        }),
      }, params),
      claimInstallerWaitCutover: params => claimInstallerWaitCutover({
        store: maintenanceOperations, dataDir: config.dataDir, observe: runtimeHealth,
        readOperation: installerCutover.operation,
        isStopping: () => hostState.stopping || !desktopRunCoordinator,
      }, params),
      wakeRefusedInstallerWait: async ({ operationId }) => {
        const owner = { store: maintenanceOperations, dataDir: config.dataDir };
        await settlePreApplyInstallerRecovery({
          ...owner, health: runtimeHealth(), observe: runtimeHealth, operationId,
        });
        return wakeRefusedInstallerWait({ ...owner, wake: wakeDeferredInputs,
          admissionClosed: isRuntimeStopping }, operationId);
      },
      retryStartup: retryAgentHubStartup,
      taskHistory: desktopReadSystem.desktopTaskHistory,
      rateLimitHistory: async (params, _context, trace) => {
        const { commandId, transport } = trace ?? {};
        const historySpan = commandId ? commandTraceService?.startBestEffortSpan?.({
          commandId, transport, stage: "rate-limit-history-store",
        }) : null;
        let storeTiming;
        const history = (async () => {
          let outcome = "failed";
          try {
            const result = await desktopReadSystem.desktopRateLimitHistory(
              params, historySpan ? details => { storeTiming = details; } : undefined,
            );
            outcome = "succeeded";
            return result;
          } finally {
            historySpan?.finish({
              outcome, sqliteBusyWaitMs: storeTiming?.sqliteBusyWaitMs, metadata: storeTiming,
            });
          }
        })();
        if (params?.includeOpenCodeLimit !== true || !currentOpenCodeLimit) return history;
        const openCode = commandId && commandTraceService?.measureBestEffort
          ? commandTraceService.measureBestEffort({
            commandId, transport, stage: "rate-limit-opencode",
          }, currentOpenCodeLimit)
          : currentOpenCodeLimit();
        const [result, openCodeLimit] = await Promise.all([history, openCode.catch(() => null)]);
        return { ...result, openCodeLimit };
      },
      usageHistory: (params, _context, trace) => desktopReadSystem.desktopUsageHistory(params, {
        commandId: trace?.commandId,
        onTiming: trace?.commandId ? timing => commandTraceService?.recordBestEffort?.({
          commandId: trace.commandId, transport: trace.transport, stage: "usage-history-limit-read",
          outcome: timing.outcome, monotonicDurationMs: timing.durationMs,
          sqliteBusyWaitMs: timing.sqliteBusyWaitMs, metadata: timing,
        }) : undefined,
      }),
      search: desktopReadSystem.desktopSearch,
      workspaceMessageSearch: desktopReadSystem.desktopWorkspaceMessageSearch,
      markTaskRead: desktopReadSystem.markDesktopTaskRead,
      openTask: desktopActions.openTask,
      openTurn: desktopActions.openTurn,
      taskDiff: desktopActions.taskDiff,
      statusDetails: desktopReadSystem.desktopStatusDetails,
      speakLastAnswer: desktopReadSystem.desktopSpeakLastAnswer,
      restartServer: desktopActions.restartServer,
      restartPackage: desktopActions.restartPackage,
      resumePackage: desktopActions.resumePackage,
      openAttachment: desktopOpenAttachment,
      uploadAttachment: desktopUploadAttachment,
      browseDirectory: (params, context) => desktopDirectoryPicker.browse(params, context),
      submitBugReport: desktopSubmitBugReport,
      reportDiagnostic: diagnostics.reportClientError,
      trustedDevices: desktopReadSystem.desktopTrustedDevices,
      createDevicePairing: desktopReadSystem.desktopCreateDevicePairing,
      revokeDevice: desktopReadSystem.desktopRevokeDevice,
      messageTarget: desktopActions.messageTarget,
      selectTaskFromBinding: desktopCommands.selectTaskFromBinding,
      dispatchApplicationCommand: desktopCommands.dispatchApplicationCommand,
      settingCommandTarget: desktopCommands.settingCommandTarget,
      applicationCommands: desktopCommands.applicationCommands,
    },
  });
  desktopRunCoordinator = desktopRunRouter.runCoordinator;
  approvalController.asyncQuestions?.setSender(async (params) => {
    const current = await desktopActions.messageTarget({ streamId: params.streamId });
    if (current.provider !== params.provider || current.threadId !== params.threadId) {
      throw new Error("После отправки вопроса сменился Thread. Автоматический перенос ответа запрещён; уточните исход отправки в истории.");
    }
    // Resolve an exact provider Thread rather than a moving Stream head. The
    // frozen destination cannot silently change the message-ledger identity.
    const { streamId: _streamId, ...exact } = params;
    return desktopRunRouter.desktopMessageController.sendMessage(exact, {
      source: "desktop-control", clientId: "agent-question-form",
      commandId: params.clientUserMessageId,
    });
  }, async (streamId) => {
    const target = await desktopActions.messageTarget({ streamId });
    return { streamId: target.streamId, provider: target.provider, threadId: target.threadId };
  });

  desktopCommandsPort.bind({
    messageTarget: desktopActions.messageTarget,
    snapshot: desktopReadSystem.desktopSnapshot,
    trustedDeviceUserId: desktopReadSystem.trustedDeviceUserId,
    handleDesktopControl: desktopRunRouter.handleDesktopControl,
    reconcileRemoteDesktopControl: desktopRunRouter.reconcileRemoteDesktopControl,
    forgetDesktopControl: desktopRunRouter.forgetDesktopControl,
  });

  return { ...desktopCommands, ...desktopRunRouter };
}
