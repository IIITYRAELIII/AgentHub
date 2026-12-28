import path from "node:path";
import {
  deferredEditableText,
  deferredResponseAnnotations,
} from "../domain/deferred-input.mjs";
import { fitTaskHistoryPayload } from "../domain/response-budget.mjs";
import { runInputPreview } from "../application/managed-run-lifecycle-service.mjs";
import {
  mergeActiveTaskHistory,
  mergeCompletedTaskHistory,
} from "../application/task-history.mjs";
import { createDesktopReadComposition } from "./desktop-read-composition.mjs";
import { createDesktopSystemComposition } from "./desktop-system-composition.mjs";

export function createDesktopReadSystemWiring({
  config,
  models,
  projects,
  maxSpeechJobs,
  state,
  services,
}) {
  const system = createDesktopSystemComposition({
    config,
    dependencies: {
      activeProvider: state.activeProvider,
      isCodex: state.isCodex,
      preferences: services.preferences,
      codexModelLabel: models.codexModelLabel,
      claudeModelLabels: models.claudeModelLabels,
      reasoningLabels: models.reasoningLabels,
      collaborationModeLabels: models.collaborationModeLabels,
      formattedRateLimits: services.formattedRateLimits,
      activeRunCount: services.activeRunCount,
      backgroundJobCount: services.backgroundJobCount,
      readRateLimitHistory: services.readRateLimitHistory,
      readUsageHistory: services.readUsageHistory,
      refreshCatalog: services.refreshCatalog,
      searchTurns: services.searchTurns,
      searchMessages: services.searchMessages,
      messageSearchStatus: services.messageSearchStatus,
      markMessageSearchThread: services.markMessageSearchThread,
      refreshHistory: services.refreshHistory,
      workspaceHierarchy: services.workspaceHierarchy,
      projectRoots: () => projects.map((project) => project.path),
      samePath: services.samePath,
      miniAppPublisher: services.miniAppPublisher,
      trustedDeviceStore: services.trustedDeviceStore,
      resolveTask: services.resolveTask,
      lastTaskMessage: services.lastTaskMessage,
      enqueueSpeech: services.enqueueSpeech,
      maxSpeechJobs,
    },
  });

  const read = createDesktopReadComposition({
    snapshot: {
      backgroundVisibility: services.backgroundVisibility,
      clock: {
        nowMs: () => Date.now(),
        nowIso: () => new Date().toISOString(),
      },
      revision: services.desktopSnapshotRevision,
      hasHistoryAnnotationCommand: services.hasHistoryAnnotationCommand,
      context: {
        latestUsage: services.latestContextUsage,
        isCompacting: services.isCompacting,
        compactionFor: services.compactionFor,
      },
      maintenance: {
        entryFor: services.maintenanceFor,
      },
      telemetry: {
        recent: services.readProviderTurnTelemetry,
      },
      board: {
        get snapshotRevision() { return services.taskBoardSnapshotRevision?.(); },
        get catalogRevision() { return services.workspaceCatalogRevision?.(); },
        snapshot: services.taskBoardSnapshot,
        readBoard: services.readDesktopTaskBoard,
        workspaces: services.taskBoardWorkspaces,
        workspaceFolderCatalog: services.workspaceFolderCatalog,
        archivedWorkspaces: services.archivedWorkspaces,
        layout: services.taskBoardLayout,
      },
      runs: {
        forTask: services.runForTask,
        titleFor: services.runTitle,
      },
      tasks: {
        savedLastMessage: services.lastTaskMessage,
        chatResultRevision: services.chatResultRevision,
        projectNameFor: (projectRoot) => (
          services.findProject(projectRoot)?.name ?? path.basename(projectRoot)
        ),
        entryIsSelected: services.catalogEntryIsSelected,
        executionRuntimeLabel: services.executionRuntimeLabel,
        orderingActivityAtMs: services.orderingActivityAtMs,
        samePath: services.samePath,
      },
      catalog: {
        entries: services.catalogEntries,
        currentThread: services.currentThread,
        streamDetails: services.streamDetails,
        hierarchy: services.workspaceHierarchy,
        stale: services.catalogStale,
        refresh: services.refreshCatalog,
        merge: services.mergeCatalog,
      },
      selection: {
        selectedTask: state.selectedTask,
        hasThread: state.hasThread,
        selectedTurnTarget: state.selectedTurnTarget,
        activeProject: state.activeProject,
        activeThreadTitle: state.activeThreadTitle,
      },
      settings: {
        current: () => ({
          activeProvider: state.activeProvider(),
          openCodeEnabled: Boolean(config.openCode),
          activeProjectRoot: state.activeProjectRoot(),
          ...services.preferencesSnapshot(),
          interfaceLanguage: config.interfaceLanguageSetting?.snapshot(),
          providerModelDefaults: services.providerModelDefaults?.(),
          codexStreamModelFallback: services.codexStreamModelFallback?.(),
          autoApprove: state.autoApprove(),
          codexModels: models.codexModels,
          codexModelLabel: models.codexModelLabel,
          claudeModels: models.claudeModels,
          claudeModelLabels: models.claudeModelLabels,
          claudeModelLabel: models.claudeModelLabel,
          reasoningEfforts: models.reasoningEfforts,
          reasoningLabels: models.reasoningLabels,
          claudeReasoningEfforts: models.claudeReasoningEfforts,
          claudeReasoningLabels: models.claudeReasoningLabels,
          collaborationModes: models.collaborationModes,
          collaborationModeLabels: models.collaborationModeLabels,
          projects,
        }),
      },
      deferred: {
        pendingValues: services.pendingValues,
        queuedValues: services.queuedValues,
        queuedBehindPending: services.queuedBehindPending,
        hasDurableSteerInbox: services.hasDurableSteerInbox,
        inputPreview: runInputPreview,
        editableText: deferredEditableText,
        responseAnnotations: (input) => deferredResponseAnnotations(input)?.annotations ?? [],
        describeAttachments: services.describeAttachments,
      },
      receipts: {
        forMessage: services.receiptForMessage,
        forCommand: services.receiptForCommand,
        forTurn: services.receiptsForTurn,
        recent: services.recentReceipts,
      },
      pins: {
        snapshot: services.messagePinsSnapshot,
      },
      approvals: {
        snapshot: services.approvalSnapshot,
        readAnswers: services.readQuestionAnswers,
      },
      restart: {
        request: state.restartRequest,
        admissionClosed: state.restartAdmissionClosed,
        blockingRuns: services.restartBlockingRuns,
        failure: services.recentRestartFailure,
        compactionCount: services.compactionCount,
        mediaJobCount: services.mediaJobCount,
        speechJobCount: services.speechJobCount,
      },
      exchangeRates: services.exchangeRates,
      server: {
        snapshot: services.serverSnapshot,
        refreshSettings: services.refreshServerSnapshotSettings,
      },
      commandTrace: services.commandTrace,
      warn: services.warn,
    },
    readModel: {
      readStateStore: services.readStateStore,
      commandTrace: services.commandTrace,
      trustedDeviceUserId: system.trustedDeviceUserId,
      hasAllowedUsers: services.hasAllowedUsers,
      androidEnabled: services.androidEnabled,
      lastTaskMessage: services.lastTaskMessage,
    },
    history: {
      readQuestionAnswers: services.readQuestionAnswers,
      backgroundVisibility: services.backgroundVisibility,
      recoverCompactionEstimate: services.recoverCompactionEstimate,
      readLocalInterruptions: services.readLocalInterruptions,
      selection: {
        activeProvider: state.activeProvider,
        threadId: state.threadId,
        chatId: state.chatId,
      },
      catalog: {
        entries: services.catalogEntries,
        refresh: services.refreshCatalog,
        threadsForStream: services.threadsForStream,
        streamDetails: services.streamDetails,
      },
      historyReader: {
        read: services.readCachedHistory,
        readTurn: services.readExactHistoryTurn,
        indexedResultSource: services.readIndexedResultSource,
        readResults: services.readChatResultPage,
        waitForRecovery: services.waitForHistoryRecovery,
        readCodexAnnotationSource: services.readCodexAnnotationSource,
        committedAnswer: services.committedAnswer,
        readCommittedCitation: services.readCommittedCitation,
        supersededAnswer: services.supersededAnswer,
        readVisualization: services.readVisualization,
        readPage: services.readHistoryPage,
        refresh: services.refreshHistory,
        readAnnotationBatch: services.readHistoryAnnotationBatch,
        hasAnnotationCommand: services.hasHistoryAnnotationCommand,
      },
      runs: {
        forTask: services.runForTask,
      },
      latestMessage: services.lastTaskMessage,
      forgetLastMessage: services.forgetLastTaskMessage,
      historyMerger: {
        mergeActive: mergeActiveTaskHistory,
        mergeCompleted: mergeCompletedTaskHistory,
      },
      receipts: {
        forMessage: services.receiptForMessage,
        forCommand: services.receiptForCommand,
        forTurn: services.receiptsForTurn,
      },
      interstreamOriginForClientMessage: services.interstreamOriginForClientMessage,
      attachmentImporter: services.attachmentImporter,
      commandTrace: services.commandTrace,
      responseBudget: {
        fit: fitTaskHistoryPayload,
      },
      warn: services.warn,
    },
  });

  return { ...system, ...read };
}
