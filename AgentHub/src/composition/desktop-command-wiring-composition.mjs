import { createDesktopCommandComposition } from "./desktop-command-composition.mjs";
import { createStreamAgentSettingsService } from "../application/stream-agent-settings-service.mjs";

export function destinationStreamSettings(workspaceCatalog, streamId) {
  return workspaceCatalog?.stream?.(streamId)?.settings ?? null;
}

export function createWorkspaceActions(services) {
  const taskMutation = (operation) => Promise.resolve().then(operation);
  return {
    workspaceFolderCatalog: () => services.workspaceCatalogService.workspaceFolderCatalog(),
    previewWorkspaceFolderDeletion: (params) => services.workspaceCatalogService.previewWorkspaceFolderDeletion(params),
    workspaceFolderCommandResult: (params) => services.workspaceCatalogService.workspaceFolderCommandResult(params),
    workspaceFolderCommand: (params) => {
      const commandId = params?.action === "reorder" ? params.requestId : "";
      const onTiming = commandId && services.commandTrace?.recordBestEffort
        ? (timing) => services.commandTrace.recordBestEffort({
          commandId, stage: "workspace-folder-order-sqlite", transport: "runtime",
          outcome: timing.outcome === "ok" ? "succeeded" : "failed",
          monotonicDurationMs: timing.queueWaitMs + timing.executionMs,
          metadata: timing,
        }) : undefined;
      return services.workspaceMutation(
        () => services.workspaceCatalogService.workspaceFolderCommand(params, onTiming),
        { resultKey: "workspaceFolderOperation", commandId, stagePrefix: "workspace-folder-order" },
      );
    },
    renameWorkspace: (params) => services.workspaceMutation(
      () => services.workspaceCatalogService.renameWorkspace(params),
      { commandId: params?.clientTraceId, catalogReceipt: params?.catalogReceipt === true, stagePrefix: "workspace-rename", rename: true },
    ),
    updateWorkspaceSettings: (params) => services.workspaceMutation(
      () => services.workspaceCatalogService.updateWorkspaceSettings(params),
      { resultKey: "workspaceSettingsUpdate" },
    ),
    moveWorkspaceToFolder: (params) => services.workspaceMutation(
      () => services.workspaceCatalogService.moveWorkspaceToFolder(params),
      { resultKey: "workspaceFolderOperation" },
    ),
    renameWorkspaceFolder: (params) => services.workspaceMutation(
      () => services.workspaceCatalogService.renameWorkspaceFolder(params),
      { resultKey: "workspaceFolderOperation" },
    ),
    updateWorkspaceDeveloperRules: (params) => services.workspaceMutation(
      () => services.workspaceCatalogService.updateWorkspaceDeveloperRules(params),
    ),
    createWorkspace: (params) => services.workspaceMutation(
      () => services.workspaceCatalogService.createWorkspace(params),
      { resultKey: "createdWorkspace" },
    ),
    archiveWorkspace: (params) => services.workspaceMutation(
      () => {
        const workspaceId = String(params?.workspaceId ?? "").trim();
        const running = services.catalogEntries().find((entry) => (
          entry.workspaceId === workspaceId && services.runForTask(entry)
        ));
        if (running) throw new Error("Сначала завершите активные ходы в этом Workspace");
        const selectedWorkspaceId = services.workspaceCatalog
          .stream(services.selectionStore.streamId)?.workspaceId;
        const result = services.workspaceCatalogService.archiveWorkspace({ workspaceId });
        if (selectedWorkspaceId === workspaceId) {
          services.selectionStore.switchProject(services.selectionStore.activeProjectRoot);
        }
        return result;
      },
      { resultKey: "archivedWorkspace" },
    ),
    restoreWorkspace: (params) => services.workspaceMutation(
      () => services.workspaceCatalogService.restoreWorkspace(params),
      { resultKey: "restoredWorkspace" },
    ),
    deleteArchivedWorkspace: (params) => services.workspaceMutation(
      () => services.workspaceCatalogService.deleteArchivedWorkspace(params),
      { resultKey: "deletedWorkspace" },
    ),
    createWorkspaceFromStream: (params) => services.workspaceMutation(
      async () => {
        const sourceWorkspaceId = services.workspaceCatalog.stream(params?.streamId)?.workspaceId;
        const result = await services.workspaceCatalogService.createWorkspaceFromStream(params);
        if (sourceWorkspaceId && !services.workspaceCatalog.workspace(sourceWorkspaceId)) {
          await taskMutation(
            () => services.taskBoard.reassignWorkspace(sourceWorkspaceId, result.workspace.id),
          );
        }
        return result;
      },
    ),
    mergeWorkspaces: (params) => services.workspaceMutation(
      async () => {
        const result = await services.workspaceCatalogService.mergeWorkspaces(params);
        await taskMutation(() => services.taskBoard.reassignWorkspace(
          params?.sourceWorkspaceId, params?.targetWorkspaceId,
        ));
        return result;
      },
    ),
    createStream: (params) => services.workspaceMutation(
      () => services.workspaceCatalogService.createStream(params),
      { resultKey: "createdStream" },
    ),
    renameStream: (params) => services.workspaceMutation(
      () => services.workspaceCatalogService.renameStream(params),
      { commandId: params?.clientTraceId, catalogReceipt: params?.catalogReceipt === true, stagePrefix: "stream-rename", rename: true },
    ),
    archiveStream: (params) => services.workspaceMutation(
      () => {
        const streamId = String(params?.streamId ?? "").trim();
        const running = services.catalogEntries().find((entry) => (
          entry.streamId === streamId && services.runForTask(entry)
        ));
        if (running) throw new Error("Сначала завершите активный ход в этом Stream");
        return services.workspaceCatalogService.archiveStream({ streamId });
      },
    ),
    updateStreamSettings: (params) => services.workspaceMutation(
      () => services.workspaceCatalogService.updateStreamSettings(params),
    ),
    updateStreamDeveloperRules: (params) => services.workspaceMutation(
      () => services.workspaceCatalogService.updateStreamDeveloperRules(params),
    ),
    moveStream: (params) => services.workspaceMutation(
      async () => {
        const sourceWorkspaceId = services.workspaceCatalog.stream(params?.streamId)?.workspaceId;
        const result = await services.workspaceCatalogService.moveStream(params);
        if (sourceWorkspaceId && !services.workspaceCatalog.workspace(sourceWorkspaceId)) {
          await taskMutation(
            () => services.taskBoard.reassignWorkspace(sourceWorkspaceId, params?.workspaceId),
          );
        }
        return result;
      },
      { commandId: params?.clientTraceId, catalogReceipt: params?.catalogReceipt === true },
    ),
  };
}

export function createDesktopCommandWiring({
  models,
  projects,
  state,
  services,
}) {
  let commands;
  const switchProvider = (...args) => commands.taskNavigationService.switchProvider(...args);
  const switchProject = (...args) => commands.taskNavigationService.switchProject(...args);
  const activateBinding = (...args) => commands.taskNavigationService.activate(...args);
  const streamAgentSettings = createStreamAgentSettingsService({
    workspaceCatalog: services.workspaceCatalog,
    selectionStore: services.selectionStore,
    agentPreferences: services.agentPreferences,
  });
  const resolveDesktopApproval = (params) => services.approvalController.resolveFromDesktop(
    String(params.key ?? ""),
    String(params.decision ?? ""),
    params,
  );

  commands = createDesktopCommandComposition({
    commandTrace: services.commandTrace,
    taskService: {
      catalog: services.catalogEntries,
      refreshCatalog: services.refreshCatalog,
      activateBinding,
      snapshot: services.snapshot,
      taskHistory: services.taskHistory,
      readTurn: services.readTurn,
      committedAnswer: services.committedAnswer,
      supersededAnswer: services.supersededAnswer,
      searchMessage: services.searchMessage,
      threadsForStream: services.threadsForStream,
      retainedManagedThread: ({ provider, threadId, streamId }) => {
        const thread = services.workspaceCatalog.thread?.({ provider, threadId });
        if (!thread?.projectRoot || (streamId && streamId !== thread.streamId)
          || !services.taskGitWorkspaces?.worktreeTaskScope(thread.projectRoot)) return null;
        const stream = services.streamDetails(thread.streamId);
        return stream ? { ...stream, ...thread } : null;
      },
      currentThread: services.currentThread,
      streamSettings: (streamId) => destinationStreamSettings(services.workspaceCatalog, streamId),
      streamDetails: services.streamDetails,
      samePath: services.samePath,
      chatId: state.chatId,
      warn: services.warn,
    },
    taskCommands: {
      pinTitle: services.pinTitle,
      renameCodexTask: (targetThreadId, title) => services.sendRpc("thread/name/set", {
        threadId: targetThreadId,
        name: title,
      }),
      expectTitleConfirmation: services.expectTitleConfirmation,
      invalidateCatalog: services.invalidateCatalog,
      runForTask: services.runForTask,
      updateRunTitle: services.updateRunTitle,
      catalogEntries: services.catalogEntries,
      catalogEntryIsSelected: services.catalogEntryIsSelected,
      selection: services.selection,
      saveTitles: services.saveTitles,
      saveState: services.saveState,
      snapshot: services.snapshot,
      readCodexTask: async (targetThreadId) => (await services.sendRpc("thread/read", {
        threadId: targetThreadId,
        includeTurns: false,
      })).thread,
      archiveCodexTask: (targetThreadId) => services.sendRpc("thread/archive", {
        threadId: targetThreadId,
      }),
      deleteCodexSettings: services.deleteCodexSettings,
      listCodexTasks: services.listCodexTasks,
      codexTaskTitle: services.codexTaskTitle,
      restoreCodexSettings: services.restoreCodexSettings,
      diffs: services.diffs,
      providerCancel: services.providerCancel,
      commandTrace: services.commandTrace,
      cancelContextMaintenance: (target, options) => services.streamContextMaintenance.cancelPreparing(target, options),
      progress: services.progress,
      dismissedExternalTasks: services.dismissedExternalTasks,
      completeRun: services.completeRun,
      createTask: services.createTask,
      rotateStream: (target) => services.streamContextMaintenance.rotate(target),
      workspaceCatalog: services.workspaceCatalog,
      streamHandoff: services.streamHandoff,
      selectionStore: services.selectionStore,
      activeProvider: state.activeProvider,
      switchProvider,
      prepareTaskCreation: services.prepareTaskCreation,
      providerAvailable: services.providerAvailable,
    },
    restart: {
      operationStore: services.maintenanceOperations,
      currentTarget: state.telegramSelectedTask ?? state.selectedTask,
      desktopTarget: state.selectedTask,
      getRequest: state.restartRequest,
      setRequest: state.setRestartRequest,
      blockingWorkCount: services.blockingWorkCount,
      currentChatId: state.chatId,
      updateOffset: state.updateOffset,
      processingUpdateId: state.processingUpdateId,
      saveState: services.saveState,
      announceDesktop: services.announceDesktopRestart,
      sendTelegram: services.sendTelegram,
      performRestart: services.performRestart,
      isStopping: state.isStopping,
    },
    navigation: {
      projects,
      samePath: services.samePath,
      findProject: services.findProject,
      resolveProjectRoot: services.resolveSelectionProjectRoot,
      selectionStore: services.selectionStore,
      activeProjectRoot: state.activeProjectRoot,
      activeProvider: state.activeProvider,
      threadId: state.threadId,
      activeTaskTitle: state.activeTaskTitle,
      isCodex: state.isCodex,
      rememberCodexSettings: services.rememberCodexSettings,
      captureCodexPreferences: services.captureCodexPreferences,
      restoreCodexPreferences: services.restoreCodexPreferences,
      restoreCodexThreadSettings: services.restoreCodexSettings,
      storedCodexThreadTitle: services.storedCodexThreadTitle,
      selectedTask: state.selectedTask,
      taskRunKey: services.taskRunKey,
      storedTaskDiff: services.storedTaskDiff,
      latestDiff: state.latestDiff,
      setLatestDiff: state.setLatestDiff,
      createThread: services.createTask,
      codexTransportRunning: services.codexTransportRunning,
      startCodex: services.startCodex,
      initializeCodex: services.initializeCodex,
      attachCodexThread: services.attachCodexThread,
      saveState: services.saveState,
      saveTaskSelection: services.saveTaskSelection,
      applyStreamAgentSettings: (streamId) => streamAgentSettings.apply(streamId),
      rememberStreamAgentSettings: (streamId) => streamAgentSettings.remember(streamId),
    },
    settings: {
      isSelected: services.catalogEntryIsSelected,
      selectedTask: state.selectedTask,
      switchProvider,
      isCodex: state.isCodex,
      threadId: state.threadId,
      isCompacting: services.isCompacting,
      switchCodexModel: services.switchCodexModel,
      switchClaudeModel: services.switchClaudeModel,
      rememberStreamAgentSettings: () => streamAgentSettings.remember(),
      updateCodexThreadSettings: services.updateCodexThreadSettings,
      createCodexThread: services.createTask,
      saveState: services.saveState,
      getCodexReasoning: services.getCodexReasoning,
      setCodexReasoning: services.setCodexReasoning,
      getClaudeReasoning: services.getClaudeReasoning,
      setClaudeReasoning: services.setClaudeReasoning,
      getCodexMode: services.getCodexMode,
      setCodexMode: services.setCodexMode,
      getClaudeMode: services.getClaudeMode,
      setClaudeMode: services.setClaudeMode,
      getAutoApprove: state.autoApprove,
      setAutoApprove: state.setAutoApprove,
      getIncludeClaudeUsage: services.getIncludeClaudeUsage,
      setIncludeClaudeUsage: services.setIncludeClaudeUsage,
      interfaceLanguageSetting: services.interfaceLanguageSetting,
      getActivityRecentMinutes: services.getActivityRecentMinutes,
      setActivityRecentMinutes: services.setActivityRecentMinutes,
      getStreamOrderMode: services.getStreamOrderMode,
      setStreamOrderMode: services.setStreamOrderMode,
      getStreamCardWidthMode: services.getStreamCardWidthMode,
      setStreamCardWidthMode: services.setStreamCardWidthMode,
      getStreamCardFixedWidth: services.getStreamCardFixedWidth,
      setStreamCardFixedWidth: services.setStreamCardFixedWidth,
      getStreamCardGapEnabled: services.getStreamCardGapEnabled,
      setStreamCardGapEnabled: services.setStreamCardGapEnabled,
      getPinnedWorkspaceStreams: services.getPinnedWorkspaceStreams,
      setPinnedWorkspaceStreams: services.setPinnedWorkspaceStreams,
      getQuickMessages: services.getQuickMessages,
      setQuickMessages: services.setQuickMessages,
      getQuickMessageActionMode: services.getQuickMessageActionMode,
      setQuickMessageActionMode: services.setQuickMessageActionMode,
      preferences: services.agentPreferences,
      projectUsage: services.projectUsage,
      findProjectIndex: (value) => projects.findIndex((project) => (
        services.samePath(project.path, value)
      )),
      switchProject,
      snapshot: services.snapshot,
      reasoningEfforts: models.reasoningEfforts,
      claudeReasoningEfforts: models.claudeReasoningEfforts,
      collaborationModes: models.collaborationModes,
    },
    application: {
      selectedTask: state.selectedTask,
      resolveApproval: (payload) => payload.callback
        ? services.approvalController.handleCallback(payload.callback)
        : resolveDesktopApproval(payload),
    },
    workspaceActions: createWorkspaceActions(services),
    telegramActions: {
      selectedTask: state.telegramSelectedTask ?? state.selectedTask,
      activeProvider: () => (state.telegramSelectedTask ?? state.selectedTask)().provider,
      activeProjectRoot: () => (state.telegramSelectedTask ?? state.selectedTask)().projectRoot,
      activeTaskTitle: services.telegramTaskTitle ?? state.activeTaskTitle,
      currentThreadId: () => (state.telegramSelectedTask ?? state.selectedTask)().threadId,
      selectedTurnTarget: services.telegramSelectedTurnTarget,
      currentUiContextToken: services.telegramCurrentUiContextToken,
      uiCallback: services.telegramUiCallback,
      selectTaskFromBinding: services.selectTelegramTaskFromBinding,
      clearTaskSelection: services.clearTelegramTaskSelection,
      preferencesSnapshot: services.preferencesSnapshot,
      selectedRun: () => services.runForTask((state.telegramSelectedTask ?? state.selectedTask)()),
      sendTaskSwitchNotification: services.sendTaskSwitchNotification,
      sendTaskAlreadySelectedNotification: services.sendTaskAlreadySelectedNotification,
      isCodex: () => (state.telegramSelectedTask ?? state.selectedTask)().provider === "codex",
      threadTitle: services.codexTaskTitle,
      formatArchiveMessage: services.formatArchiveMessage,
      sendMessage: services.sendMessage,
      showLastMessageReplyMarkup: services.showLastMessageReplyMarkup,
      bindRunMessage: services.bindRunMessage,
      telegram: services.telegram,
    },
  });

  return {
    ...commands,
    switchProvider,
    switchProject,
    activateBinding,
  };
}
