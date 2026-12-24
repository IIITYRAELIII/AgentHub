import path from "node:path";
import { unlink } from "node:fs/promises";
import {
  pendingInputKeyboard,
} from "../domain/deferred-input.mjs";
import { runInputPreview } from "../application/managed-run-lifecycle-service.mjs";
import { commandClientContext } from "../application/application-command-service.mjs";
import { createDesktopRunInputComposition } from "./desktop-run-input-composition.mjs";
import { createDesktopRouterComposition } from "./desktop-router-composition.mjs";
import { DesktopTaskBoardController } from "../interfaces/desktop/desktop-task-board-controller.mjs";
import { hasHubOwnerAccess } from "../interfaces/desktop/desktop-control-router.mjs";
import { isRuleMaintainer, ruleChangesTask } from "../application/context-rule-changes.mjs";
import { publicUsageSyncStatus } from "../interfaces/web/mini-app-journal-data.mjs";
import { TaskBoardLaunchService } from "../application/task-board-launch-service.mjs";
import { taskReferenceDescriptor } from "../domain/task-board-task.mjs";
import { manualLockInventory } from "../application/manual-lock-inventory.mjs";
import { inspectOperationalGitLocks, isRepositoryGitGuardSelection } from "../infrastructure/filesystem/operational-git-lock-inventory.mjs";
import { createVoiceDictationService } from "../application/voice-dictation-service.mjs";
import {
  chromiumDictationPackageAvailable, createChromiumDictationEngine,
} from "../infrastructure/process/chromium-dictation.mjs";

export function createDesktopRunRouterWiring({
  config,
  constants,
  state,
  services,
  desktop,
}) {
  const removeRuntimeFile = (file) => unlink(file).catch(() => {});
  const dictationEngine = createChromiumDictationEngine(config.dataDir);
  const voiceDictation = createVoiceDictationService({
    getLanguage: services.getVoiceInputLanguage,
    commandTrace: services.commandTrace,
    packageAvailable: language => chromiumDictationPackageAvailable({ dataDir: config.dataDir, language }),
    warmRecognizer: dictationEngine.warm,
    preparePackage: dictationEngine.preparePackage,
    recognize: dictationEngine.recognize,
    recognizeLive: dictationEngine.recognizeLive,
  });
  const compactContext = async (params) => (
    services.startManualCompaction(await desktop.messageTarget(params))
  );
  function usageSyncService() {
    if (!services.usageSyncAuto) throw new Error("Синхронизация расхода недоступна");
    return services.usageSyncAuto;
  }

  async function usageSyncStatus() {
    const remoteConfig = await services.usageSyncRemoteConfigStore?.load?.().catch(() => null);
    const labelStatus = await services.usageSyncAuto?.deviceLabelStatus?.().catch(() => null);
    return publicUsageSyncStatus({ ...(remoteConfig ?? {}), ...(labelStatus ?? {}) });
  }

  async function usageSyncResponse(result) {
    return {
      ok: true,
      result,
      usageSync: await usageSyncStatus(),
      journal: null,
    };
  }

  async function usageSyncNow() {
    return usageSyncResponse(await usageSyncService().sync());
  }

  async function usageSyncInvite() {
    return usageSyncResponse(await usageSyncService().createEnrollmentCode({ ttlSeconds: 10_800 }));
  }

  async function usageSyncEnroll(params = {}) {
    return usageSyncResponse(await usageSyncService().enroll({
      serverUrl: params.serverUrl,
      code: params.code,
    }));
  }

  async function usageSyncDeviceLabel(params = {}) {
    return usageSyncResponse(await usageSyncService().setDeviceLabel(params.deviceLabel));
  }

  const runInputs = createDesktopRunInputComposition({
    composerTransfers: services.composerTransfers,
    deferredInput: {
      store: services.deferredInputs,
      maxItems: constants.maxDeferredInputs,
      persist: services.saveState,
      persistIntake: services.persistDeferredIntake,
      commandTrace: services.commandTrace,
      removeFiles: (files) => Promise.all(files.map((file) => removeRuntimeFile(file))),
      notify: async (item, { executionOwner, conflictTask }) => {
        const preview = runInputPreview(item.input);
        const runtime = item.provider === "codex"
          ? services.executionRuntimeLabel(executionOwner)
          : executionOwner === constants.taskExecutionOwners.HUB
            ? services.executionRuntimeLabel(constants.taskExecutionOwners.HUB)
            : "Внешний Claude CLI";
        const conflictText = item.conflictKind === "repository"
          ? `Поток «${conflictTask?.taskTitle ?? "Без названия"}» уже работает с тем же Git-репозиторием через ${runtime}. Параллельная запись может смешать изменения.`
          : item.conflictKind === "activity-unknown"
            ? "Claude оставил незавершённый транскрипт, но давно не записывал новые события. Нельзя надёжно определить, продолжает ли работать внешний процесс."
            : `Выбранный поток уже выполняется через ${runtime}.`;
        return services.sendMessageTo(
          item.chatId,
          `${conflictText} Новое сообщение сохранено и не потеряно.`
            + `${preview ? `\n\n${preview.slice(0, 700)}` : ""}\n\nЧто сделать?`,
          { reply_markup: pendingInputKeyboard(item.id, { allowForce: item.allowForce }) },
        );
      },
    },
    conflictPolicy: {
      enabled: () => config.guardConcurrentRepositoryWrites,
      resolveRepoRoots: services.resolveRepoRoots,
      taskCatalog: services.refreshCatalog,
      activeRuns: services.activeRuns,
      findConflict: services.findConflict,
    },
    coordinator: {
      taskRuns: services.taskRuns,
      providers: services.providers,
      externalActivity: services.externalActivity,
      beginRun: services.beginRun,
      rollbackAdmission: services.rollbackAdmission,
      launchTurn: services.launchTurn,
      describeAttachments: services.describeAttachments,
      hasDeferredBacklog: services.hasDeferredBacklog,
      isMaintenanceActive: services.isMaintenanceActive,
      isManagedMaintenanceActive: services.isManagedMaintenanceActive,
      isRuntimeStopping: services.isRuntimeStopping,
      scheduleDeferred: services.scheduleDeferred,
      setProgressStage: services.setProgressStage,
      noteRunActivity: services.noteRunActivity,
      scheduleProgressUpdate: services.scheduleProgressUpdate,
      bindDashboardTask: ({ run, taskId }) => {
        const stream = services.workspaceCatalog.stream(run.streamId);
        if (!stream) throw new Error("Task-started run has no Workspace Stream");
        return services.taskBoard.claim({
          id: taskId,
          workspaceId: stream.workspaceId,
          streamId: stream.id,
          provider: run.provider,
          threadId: run.threadId,
          turnId: run.turnId,
          operationId: run.id ?? run.turnId,
          operationKind: "claim",
          gitBaseline: run.gitBaseline ?? null,
        });
      },
      notifyInputStart: (target) => {
        if (target?.telegramDeliveryRequested === false) return;
        void services.telegram("sendChatAction", {
          chat_id: target.chatId ?? state.chatId(),
          action: "typing",
        }).catch(() => {});
      },
    },
    messageController: {
      attachmentPaths: services.attachmentPaths,
      describeAttachments: services.describeAttachments,
      resolveTaskReferences: async (values, target) => {
        if (values == null) return [];
        if (!Array.isArray(values) || values.length > 8) {
          throw new Error("Можно приложить не более восьми Dashboard Task");
        }
        if (!services.workspaceCatalog.stream(target.streamId)) {
          throw new Error("Stream для Task-вложения не найден");
        }
        const result = [];
        const seen = new Set();
        for (const value of values) {
          const taskId = String(value?.taskId ?? "").trim();
          if (!taskId || seen.has(taskId)) continue;
          const task = services.taskBoard.task(taskId);
          seen.add(taskId);
          result.push(taskReferenceDescriptor(task, { intent: value?.intent }));
        }
        return result;
      },
      resolveTarget: desktop.messageTarget,
      receipts: services.receipts,
      persistReceipts: services.saveState,
      durableIntake: true,
      commandTrace: services.commandTrace,
    },
    desktopDeferredInput: {
      commandTrace: services.commandTrace,
      pendingInputs: services.pendingInputs,
      queuedInputs: services.queuedInputs,
      findReceiptByResultId: services.findReceiptByResultId,
      isProcessing: services.isDeferredInputProcessing,
      withManualAction: services.withDeferredInputAction,
      cancelSchedule: services.cancelDeferredInputSchedule,
      saveState: services.saveState,
      updateReceipt: services.updateDeferredReceipt,
      persistCancellation: services.persistDeferredCancellation,
      writeComposerReservation: services.writeComposerReservation,
      reserveSteer: services.reserveDeferredSteer,
      completeCodexSteer: services.completeCodexSteer,
      findCompletedCodexSteer: services.findCompletedCodexSteer,
      readCodexSteer: services.readCodexSteer,
      findDurableInput: services.findDurableDeferredInput,
      cleanupFiles: services.cleanupDeferredFiles,
      updateMessage: services.updateDeferredMessage,
      scheduleNext: services.scheduleNextDeferredInput,
      scheduleQueued: services.scheduleQueuedInput,
      selectTask: desktop.selectTaskFromBinding,
      clientContext: commandClientContext,
      startTurn: services.startTurn,
      runForTask: services.runForTask,
      describeAttachments: services.describeAttachments,
      selectedTask: state.selectedTask,
      dispatchCommand: desktop.dispatchApplicationCommand,
      activeTitle: state.activeTaskTitle,
      snapshot: desktop.snapshot,
    },
  });

  function telegramMessageCommandContext(message) {
    return {
      source: "telegram",
      userId: message?.from?.id,
      clientId: `telegram:${message?.chat?.id ?? "unknown"}`,
      commandId: Number.isSafeInteger(message?.message_id)
        ? `message:${message.chat.id}:${message.message_id}`
        : null,
    };
  }

  function telegramCallbackCommandContext(callback) {
    return {
      source: "telegram",
      userId: callback?.from?.id,
      clientId: `telegram:${callback?.message?.chat?.id ?? "unknown"}`,
      commandId: callback?.id ? `callback:${callback.id}` : null,
    };
  }

  function dispatchTelegramSetting(callback, name, value) {
    const params = { ...state.selectedTask(), name, value };
    return desktop.dispatchApplicationCommand(
      "settings.update",
      params,
      telegramCallbackCommandContext(callback),
      { target: desktop.settingCommandTarget(params) },
    );
  }

  const taskBoardLauncher = new TaskBoardLaunchService({
    taskBoard: services.taskBoard,
    workspaceCatalog: services.workspaceCatalog,
    taskGitWorkspaces: services.taskGitWorkspaces,
    dispatchCommand: desktop.dispatchApplicationCommand,
    sendMessage: runInputs.desktopMessageController.sendMessage,
    activeRuns: services.activeRuns,
    deferredInputs: () => services.deferredInputs.values(),
    recordEvent: typeof services.workspaceCatalog.recordWorkspaceEvent === "function"
      ? (event) => services.workspaceCatalog.recordWorkspaceEvent(event)
      : null,
  });
  const taskBoardController = new DesktopTaskBoardController({
    taskBoard: services.taskBoard,
    taskGitWorkspaces: services.taskGitWorkspaces,
    voiceTranscriber: services.taskVoiceTranscriber,
    workspaceCatalog: services.workspaceCatalog,
    taskLauncher: taskBoardLauncher,
    taskLifecycle: services.taskLifecycle,
    hubMcpService: services.hubMcpService,
    attachmentDirectory: services.attachmentDirectory,
    snapshot: desktop.snapshot,
  });
  const inventorySpan = (context, stage) => services.commandTrace?.startBestEffortSpan?.({
    commandId: context?.commandId, transport: context?.source ?? "desktop-control", stage,
  });
  const repositoryGitGuards = async (_params, context) => {
    const span = inventorySpan(context, "manual-lock-git-inventory");
    try {
      const locks = (await inspectOperationalGitLocks(config.dataDir, { repositoryOnly: true }))
        .filter(isRepositoryGitGuardSelection)
        .map(row => ({ ...row, actions: ["recover-git-guard"] }));
      span?.finish({ outcome: "succeeded", metadata: { lockCount: locks.length } });
      return { locks };
    } catch (error) {
      span?.finish({ outcome: "failed" });
      throw error;
    }
  };
  function taskLocks(context) {
    const span = inventorySpan(context, "manual-lock-task-inventory");
    let timings;
    try {
      const { locks } = manualLockInventory({
        taskBoard: services.taskBoard, catalog: services.workspaceCatalog,
        includeTaskExecutions: Boolean(services.hubMcpService?.taskOperationInterruption),
        activeRuns: services.activeRuns, deferredInputs: services.deferredInputs,
        streamMaintenance: services.streamMaintenance,
        onRead: span ? value => { timings = value; } : undefined,
      });
      span?.finish({ outcome: "succeeded", metadata: { ...timings, lockCount: locks.length } });
      return locks;
    } catch (error) {
      span?.finish({ outcome: "failed" });
      throw error;
    }
  }
  const router = createDesktopRouterComposition({
    handlers: {
      snapshot: desktop.snapshot,
      refreshModelCatalog: desktop.refreshModelCatalog,
      saveProviderModelDefault: desktop.saveProviderModelDefault,
      providerModelDefaultOutcome: desktop.providerModelDefaultOutcome,
      runtimeHealth: desktop.runtimeHealth,
      claimInstallerWaitCutover: desktop.claimInstallerWaitCutover,
      runtimeMaintenanceCheckpoint: desktop.runtimeMaintenanceCheckpoint,
      wakeRefusedInstallerWait: desktop.wakeRefusedInstallerWait,
      retryStartup: desktop.retryStartup,
      reconcileTerminalCommands: services.reconcileTerminalCommands,
      taskHistory: desktop.taskHistory,
      rateLimitHistory: desktop.rateLimitHistory,
      usageHistory: desktop.usageHistory,
      search: desktop.search,
      workspaceMessageSearch: desktop.workspaceMessageSearch,
      markTaskRead: desktop.markTaskRead,
      openTask: desktop.openTask,
      openTurn: desktop.openTurn,
      workspaceMessageOpen: desktop.openTurn,
      sendMessage: runInputs.desktopMessageController.sendMessage,
      taskDiff: desktop.taskDiff,
      deferredInput: runInputs.desktopDeferredInput,
      statusDetails: desktop.statusDetails,
      speakLastAnswer: desktop.speakLastAnswer,
      restartServer: () => desktop.restartServer(),
      restartPackage: desktop.restartPackage,
      resumePackage: desktop.resumePackage,
      setAutostart: services.setAutostart,
      updateServerConfiguration: services.updateServerConfiguration,
      startProviderLogin: services.startProviderLogin,
      providerCliUpdateStatus: services.providerCliUpdateStatus,
      providerCliUpdate: services.providerCliUpdate,
      connectGitHub: services.connectGitHub,
      pollGitHubLogin: services.pollGitHubLogin,
      cancelGitHubLogin: services.cancelGitHubLogin,
      githubBrowserSession: services.githubBrowserSession,
      disconnectGitHub: services.disconnectGitHub,
      openCodeCredentials: services.openCodeCredentials,
      startOpenCodeInstallation: () => services.startOpenCodeInstallation(
        () => desktop.restartServer({ manualCutover: false }),
      ),
      submitProviderLoginCode: services.submitProviderLoginCode,
      cancelProviderLogin: services.cancelProviderLogin,
      readPreTurnInstructions: services.readPreTurnInstructions,
      setHubGuideSection: services.setHubGuideSection,
      readQuestionAnswers: services.readQuestionAnswers,
      readContextRules: async params => {
        const result = await services.readContextRules(params);
        if (params.ruleId != null || params.scopeType != null) return result;
        const canCreateRuleTask = await isRuleMaintainer(services.githubAccount).catch(() => false);
        return { ...result, canCreateRuleTask, ruleChangeCard: canCreateRuleTask ? services.taskBoard.ruleChangeCard() : null };
      },
      previewContextRules: services.previewContextRules,
      saveContextRules: services.saveContextRules,
      updateGlobalPreTurnInstructions: services.updateGlobalPreTurnInstructions,
      readRootAgents: services.readRootAgents,
      updateRootAgents: services.updateRootAgents,
      compactContext,
      openAttachment: desktop.openAttachment,
      uploadAttachment: desktop.uploadAttachment,
      voiceDictationStart: voiceDictation.start,
      voiceDictationChunk: voiceDictation.chunk,
      voiceDictationFinish: voiceDictation.finish,
      voiceDictationPackage: voiceDictation.languagePackage,
      browseDirectory: desktop.browseDirectory,
      submitBugReport: desktop.submitBugReport,
      reportDiagnostic: desktop.reportDiagnostic,
      trustedDevices: desktop.trustedDevices,
      createDevicePairing: desktop.createDevicePairing,
      revokeDevice: desktop.revokeDevice,
      messagePinSet: (params) => services.streamMessagePins.set(params),
      messagePinsClear: (params) => services.streamMessagePins.clear(params),
      boardTaskCreate: async (params, context) => {
        if (params.contextRuleChanges === true) {
          if (!hasHubOwnerAccess(context) || !await isRuleMaintainer(services.githubAccount)) {
            throw new Error("Задача с изменениями правил доступна владельцу репозитория AgentHub.");
          }
          return taskBoardController.saveRuleChanges(ruleChangesTask(services.workspaceCatalog), params.operationId ?? context.commandId);
        }
        return taskBoardController.create(params, { ...context, taskOperationReceipt: true });
      },
      boardTaskIngest: (params, context) => taskBoardController.ingest(params, context),
      boardTaskUpdate: (params, context) => taskBoardController.update(params, { ...context, taskOperationReceipt: true }),
      boardTaskRead: (params, context) => taskBoardController.read(params, context),
      boardTaskOperationCancel: (params) => taskBoardController.cancelOperation(params),
      boardTaskRebase: (params, context) => taskBoardController.rebase(params, context),
      cancelDesktopPreparedStart: params => services.hubMcpService.cancelDesktopPreparedStart(params),
      cancelDesktopDependencyWait: params => services.taskLifecycle.cancelDependencyWait(params),
      repositoryGitGuards,
      recoverGitGuard: async ({ original }) => {
        if (!isRepositoryGitGuardSelection(original)) throw new TypeError("Выбери точную Git-блокировку репозитория");
        try {
          return await services.taskGitWorkspaces.recoverSelectedRepositoryGitGuard(original, { idleOnly: true });
        } catch (error) {
          if (error.code !== "INTERPROCESS_LOCK_ADMISSION_TIMEOUT" && error.code !== "TASK_GIT_WINDOWS_JOB_ACTIVE"
            && error.name !== "TimeoutError") throw error;
          return { state: "git-guard-recovery-refused", guardId: original.guardId, error: error.message };
        }
      },
      manualLockInventory: async (params, context) => {
        const locks = taskLocks(context);
        const repository = await repositoryGitGuards(params, context).catch(() => ({ locks: [] }));
        return { locks: [...locks, ...repository.locks] };
      },
      boardTaskDiff: (params) => taskBoardController.diff(params),
      boardTaskChecklist: (params) => taskBoardController.checklist(params),
      boardTaskChecklistLinkedAction: (params) => taskBoardController.checklistLinkedTaskAction(params),
      boardTaskAttachmentAdd: (params) => taskBoardController.addAttachments(params),
      boardTaskStatus: (params, context) => taskBoardController.status(params, { ...context, taskOperationReceipt: true }),
      boardTaskMove: (params, context) => taskBoardController.move(params, context),
      boardTaskComplete: (params, context) => taskBoardController.complete(params, { ...context, taskOperationReceipt: true }),
      boardTaskRemove: (params, context) => taskBoardController.remove(params, { ...context, taskOperationReceipt: true }),
      boardTaskStart: (params, context) => taskBoardController.start(params, context),
      boardColumnMove: (params) => taskBoardController.moveColumn(params),
      boardColumnComment: (params) => taskBoardController.updateColumnComment(params),
      boardWorkspaceMove: (params) => taskBoardController.moveWorkspace(params),
      usageSync: usageSyncNow,
      usageSyncInvite,
      usageSyncEnroll,
      usageSyncDeviceLabel,
      usageSyncStatus,
      usageSyncNow,
      commandTraceTimeline: (params) => services.commandTrace.readCommandTimeline(
        params?.commandId,
        { limit: params?.limit },
      ),
      commandTracePercentiles: (params) => services.commandTrace.readStagePercentiles(params),
      commandTraceStats: () => services.commandTrace.backpressureStats(),
    },
    commands: desktop.applicationCommands,
    receiptFile: path.join(config.dataDir, "desktop-control-receipts.sqlite"),
    receiptOptions: {
      legacyFile: path.join(config.dataDir, "desktop-control-receipts.json"),
    },
    readGitGuardRecovery: (original) => isRepositoryGitGuardSelection(original)
      ? services.taskGitWorkspaces.recoverSelectedRepositoryGitGuard(original, { readbackOnly: true })
      : null,
    commandTrace: services.commandTrace,
  });

  return {
    ...runInputs,
    ...router,
    telegramMessageCommandContext,
    telegramCallbackCommandContext,
    dispatchTelegramSetting,
    taskBoardLauncher,
  };
}
