import { ManagedRunLifecycleService } from "../application/managed-run-lifecycle-service.mjs";
import { TerminalTurnCommitService } from "../application/terminal-turn-commit-service.mjs";
import { MAX_HISTORY_REPLAY_PAYLOAD_BYTES, TurnEndDeliveryService } from "../application/turn-end-delivery-service.mjs";
import { CodexRunFinalizer } from "../providers/codex/codex-run-finalizer.mjs";
import { ProviderTurnTerminalStore } from "../infrastructure/persistence/provider-turn-terminal-store.mjs";
import { ProviderRunTerminalStore } from "../infrastructure/persistence/provider-run-terminal-store.mjs";
import { taskRunKey } from "../domain/task-runs.mjs";
import { providerThreadKey } from "../domain/workspace-stream-identity.mjs";
import { readTrustedSystemBootIdentity } from "../infrastructure/process/system-boot-identity.mjs";

function setBoundedMapValue(map, key, value, limit) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
}

export function createRunCompletionComposition({
  config,
  isBackgroundThread,
  lookupInterstreamOrigin,
  onTerminalCommitted,
  journalDatabaseFile,
  taskRuns,
  currentTarget,
  findProject,
  taskMetadata,
  agentPreferences,
  normalizeCodexModel,
  codexModelLabel,
  claudeModelLabels,
  reasoningLabels,
  cancelledManagedClaudeTasks,
  persistTaskDiff,
  syncTaskRun,
  invalidateTaskCatalog,
  saveState,
  scheduleProgressStart,
  clearSelectedDiff,
  clearApprovals,
  pauseObservation,
  pauseClaude,
  stopTyping,
  beforeCompletion,
  completionAborted,
  afterCompletion,
  prepareRunAdmission,
  revokeRunAdmission,
  turnEndNotifications,
  runJournal,
  providerTurnTelemetryStore,
  lastSeenTaskTurnIds,
  codexTurnStarts,
  discardContextCompactionRun,
  finalizeRunDelivery,
  refreshTaskDiff,
  runTaskTitle,
  currentChatId,
  defaultNotificationChatId,
  changedFilesForRun,
  persistManagedRunHistory,
  readHistoryProjection,
  resolveCodexTerminalAttachments,
  readCodexGeneratedImages,
  runtimeStateStore,
  commandTrace = null,
  wakeDeferredInputs = () => {},
  readSystemBootIdentity = readTrustedSystemBootIdentity,
}) {
  const runLifecycleTerminals = new ProviderRunTerminalStore({ dataDir: config.dataDir });
  const managedRunLifecycle = new ManagedRunLifecycleService({
    taskRuns,
    currentTarget,
    findProject,
    findJournalProject: (directory, identity) => runJournal.projectForWorkingDirectory(directory, identity),
    codexSettings: (target) => taskMetadata.codexSettings(target),
    currentPreferences: (provider) => ({
      ...agentPreferences.current(provider),
      defaultModel: provider === "codex"
        ? agentPreferences.defaultCodexModel
        : agentPreferences.claudeModel,
      defaultReasoningEffort: provider === "codex"
        ? agentPreferences.defaultCodexReasoningEffort
        : agentPreferences.claudeReasoningEffort,
    }),
    normalizeCodexModel,
    modelLabel: codexModelLabel,
    claudeModelLabels,
    reasoningLabels,
    clearClaudeCancellation: (task) => cancelledManagedClaudeTasks.delete(providerThreadKey(task)),
    persistTaskDiff,
    syncRun: syncTaskRun,
    invalidateCatalog: invalidateTaskCatalog,
    saveState,
    checkpointDeferredRun: (run, item) => runtimeStateStore?.checkpointDeferredRun?.(run, item),
    revokeUnrequestedDeferredRun: (run) => runtimeStateStore?.revokeUnrequestedDeferredRun?.(run),
    scheduleProgressStart,
    clearSelectedDiff,
    clearApprovals,
    pauseObservation,
    pauseClaude,
    stopTyping,
    beforeCompletion,
    completionAborted,
    afterCompletion,
    prepareAdmission: prepareRunAdmission,
    revokeAdmission: revokeRunAdmission,
    commandTrace,
    recordProviderTerminal: (terminal) => runLifecycleTerminals.record(terminal),
    readProviderTerminal: (identity) => terminalStore.get(identity),
    confirmSettledLocalExecutions: (candidates) => terminalStore.confirmSettledLocalExecutions(candidates),
    localRetirementStore: runLifecycleTerminals,
    readSystemBootIdentity,
    afterLocalRetirement: () => wakeDeferredInputs(),
  });

  const terminalStore = new ProviderTurnTerminalStore({ dataDir: config.dataDir, lookupInterstreamOrigin,
    catalogDatabaseFile: journalDatabaseFile });
  const terminalCommits = new TerminalTurnCommitService({
    store: terminalStore,
    messageCommands: runtimeStateStore,
    onTerminalCommitted,
    readTerminalTelemetry: (identity) => providerTurnTelemetryStore?.terminalEvidence(identity),
    commandTrace,
    isBackgroundThread,
  });

  const turnEndDelivery = new TurnEndDeliveryService({
    notifications: turnEndNotifications,
    terminalCommits,
    runLifecycleTerminals,
    taskRuns,
    attachmentRecoveryStore: terminalStore,
    resolveCodexTerminalAttachments,
    persistHistory: persistManagedRunHistory,
    readHistoryProjection,
    readHistoryTerminal: identity => terminalStore.get(identity, { maximumPayloadBytes: MAX_HISTORY_REPLAY_PAYLOAD_BYTES }),
    projectTurn: (...args) => runJournal.projectTurn(...args),
    flushTurnProjections: (...args) => runJournal.flushTurnProjections(...args),
    ensureTurnUsageFact: (...args) => runJournal.ensureTurnUsageFact(...args),
    readTurnProjection: (...args) => runJournal.turnProjectionStatus(...args),
    recoverTurnCompletion: (...args) => runJournal.recoverTurnCompletion(...args),
    finalizeRunDelivery,
    releaseSettledPreviousRun: (runId, delivery) => managedRunLifecycle.releaseSettledPreviousRun(runId, delivery),
    rememberLastMessage: (...args) => runJournal.rememberLastMessage(...args),
    rememberSeenTurn: (task, turnId) => {
      setBoundedMapValue(lastSeenTaskTurnIds, taskRunKey(task), turnId, 500);
    },
    saveState,
    commandTrace,
    isBackgroundThread,
  });

  const codexRunFinalizer = new CodexRunFinalizer({
    turnStarts: codexTurnStarts,
    notifications: turnEndNotifications,
    discardContextCompaction: discardContextCompactionRun,
    finalizeRunDelivery,
    refreshTaskDiff,
    runTitle: runTaskTitle,
    currentChatId,
    defaultNotificationChatId,
    changedFiles: changedFilesForRun,
    saveState,
    commandTrace,
    commitTerminal: (...args) => turnEndDelivery.commit(...args),
    deliverTerminal: (...args) => turnEndDelivery.deliverOutbox(...args),
    markRunCompleted: (run) => managedRunLifecycle.markCompleted(run),
    completeRun: (run) => managedRunLifecycle.complete(run),
    resolveTerminalAttachments: resolveCodexTerminalAttachments,
    readGeneratedImages: readCodexGeneratedImages,
    holdAttachmentRecovery: (identity) => turnEndDelivery.holdAttachmentRecovery(identity),
  });

  return {
    managedRunLifecycle,
    runLifecycleTerminals,
    terminalStore,
    terminalCommits,
    turnEndDelivery,
    codexRunFinalizer,
  };
}
