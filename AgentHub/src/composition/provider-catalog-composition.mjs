import path from "node:path";

import { ManagedRunHistoryService } from "../application/managed-run-history-service.mjs";
import { ProviderTaskActivityService } from "../application/provider-task-activity-service.mjs";
import { TaskCatalogService } from "../application/task-catalog-service.mjs";
import { mergeActiveTaskHistory } from "../application/task-history.mjs";
import { taskRunIsActive } from "../domain/task-runs.mjs";
import { ClaudeCatalogProjectionService, CodexCatalogProjectionService } from "../providers/provider-catalog-services.mjs";
import { createAgentProviderRegistry } from "../providers/provider-adapters.mjs";
import { ProviderTaskCatalogBuilder } from "../providers/provider-task-catalog-builder.mjs";
import { unsupportedProviderSteer } from "../providers/provider-turn-services.mjs";
import {
  mergeTaskCatalog,
} from "../application/task-catalog-projection.mjs";
import {
  preferredCodexTaskTitle,
} from "../domain/task-catalog-titles.mjs";
import {
  catalogEntriesWithoutLiveActivity,
  codexCatalogEntry,
  readCodexAdmissionActivity,
  readCodexRolloutActivity,
  selectExactActiveCodexTurnId,
} from "../providers/codex/codex-rollout-activity.mjs";
import { catalogTaskKey } from "../domain/task-catalog-identity.mjs";
import { TASK_EXECUTION_OWNERS } from "../domain/task-execution-owner.mjs";
import { claudeCatalogEntry } from "../providers/claude/claude-task-activity.mjs";
import { listClaudeSessionSnapshots } from "../providers/claude/claude-session-reader.mjs";

export function currentStreamEntries(entries) {
  const byIdentity = new Map();
  for (const entry of entries) {
    const key = entry.streamId && entry.provider && entry.threadId
      ? `stream:${entry.streamId}:${entry.provider}:${entry.threadId}`
      : entry.streamId ? `stream:${entry.streamId}` : `${entry.provider}:${entry.threadId}`;
    const previous = byIdentity.get(key);
    if (!previous
      || (entry.running === true && previous.running !== true)
      || (entry.running === previous.running
        && (Number(entry.threadPosition) || 1) > (Number(previous.threadPosition) || 1))) {
      byIdentity.set(key, entry);
    }
  }
  return [...byIdentity.values()];
}

export function currentWorkspaceThreadEntries(workspaceCatalogStore) {
  const workspaces = workspaceCatalogStore?.hierarchy?.() ?? [];
  return workspaces.flatMap((workspace) => (workspace.streams ?? []).flatMap((stream) => {
    const thread = (stream.threads ?? []).at(-1);
    if (!thread) return [];
    return [{
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      workspaceKind: workspace.kind,
      streamId: stream.id,
      streamName: stream.name ?? null,
      streamDisplayName: stream.displayName ?? "",
      streamOrdinal: Number(stream.ordinal) || 1,
      threadPosition: Number(thread.position) || 1,
      provider: thread.provider,
      threadId: thread.threadId,
      projectRoot: thread.projectRoot ?? "",
      projectName: path.basename(thread.projectRoot ?? "") || "Проект",
      title: "",
      model: null,
      updatedAtMs: 0,
      running: false,
    }];
  }));
}

export function createProviderCatalogComposition({
  taskSyncStore,
  workspaceCatalogStore,
  taskRuns,
  taskCatalogCacheMs,
  runProject,
  finalizeTaskCatalog,
  reconcileTaskCatalogTitles,
  findProject,
  saveState,
  codexProviderTasks,
  claudeProviderTasks,
  codexCompletionService,
  claudeCompletionService,
  codexTurnService,
  providerCancellationService,
  openCodeProvider = null,
  readCodexTaskSnapshot,
  readCodexThread,
  applyCodexObservedSnapshot,
  applyCodexActiveSnapshot,
  startClaudeTurn,
  steerClaudeTurn = null,
  claudeTaskSnapshots,
  claudeRuntimeOwner,
  claudeRunAdmission,
  readCodexThreadTitleHistories,
  rememberCodexRolloutPath,
  capturedCodexExecutionOwner,
  codexObservedRuntimeActive,
  codexTransportPid,
  resolveCodexObservedExecutionOwner,
  codexModelLabel,
  codexThreadResponseTitle,
  pendingTaskTitle,
  clearExpectedTitle,
  pinnedTaskTitle,
  reconcilePinnedTitle,
  savePinnedTaskTitles,
  sendRpc,
  auditClaudeTranscriptSnapshots,
  knownCodexRolloutPath,
  codexTransportRunning,
  ensureCodex,
  resolveCodexTaskActivity,
  providerTurnTelemetryStore = null,
  terminalCommits = null,
  readTerminalRevisions,
  readCodexTerminalStatuses,
  commandTrace = null,
  receiptForMessage = () => null,
  persistNow = () => new Date().toISOString(),
  clock = () => Date.now(),
}) {
  const codexCatalogProjection = new CodexCatalogProjectionService({
    readTitleHistories: readCodexThreadTitleHistories,
    findProject,
    rememberRolloutPath: rememberCodexRolloutPath,
    readActivity: rolloutPath => readCodexRolloutActivity(rolloutPath, {
      readCaller: "catalog", includeHistoricalImages: false,
    }),
    runForTask: (reference) => taskRuns.forTask(reference),
    readTerminalStatuses: readCodexTerminalStatuses,
    selectActiveTurnId: selectExactActiveCodexTurnId,
    capturedOwner: capturedCodexExecutionOwner,
    runtimeActive: codexObservedRuntimeActive,
    agentHubPid: codexTransportPid,
    resolveOwner: resolveCodexObservedExecutionOwner,
    hubOwner: TASK_EXECUTION_OWNERS.HUB,
    catalogEntry: codexCatalogEntry,
    modelLabel: codexModelLabel,
    threadResponseTitle: codexThreadResponseTitle,
    confirmationKey: catalogTaskKey,
    expectedTitle: pendingTaskTitle,
    clearExpectedTitle,
    preferredTitle: preferredCodexTaskTitle,
    pinnedTitle: pinnedTaskTitle,
    setThreadName: (providerTaskId, name) => sendRpc("thread/name/set", {
      threadId: providerTaskId,
      name,
    }),
    reconcilePinnedTitle,
    savePinnedTitles: savePinnedTaskTitles,
    saveState,
  });
  const claudeCatalogProjection = new ClaudeCatalogProjectionService({
    audit: auditClaudeTranscriptSnapshots,
    findProject,
    applyManagedCancellation: (snapshot) => claudeTaskSnapshots.applyManagedCancellation(snapshot),
    catalogEntry: claudeCatalogEntry,
    logError: (...args) => console.error(...args),
  });
  const managedRunHistory = new ManagedRunHistoryService({
    taskSyncStore,
    mergeActiveHistory: mergeActiveTaskHistory,
    hubExecutionOwner: TASK_EXECUTION_OWNERS.HUB,
    nowIso: persistNow,
    nowMs: clock,
    telemetryStore: providerTurnTelemetryStore,
    terminalCommits,
    commandTrace,
    receiptForMessage,
  });
  if (typeof claudeRuntimeOwner?.state !== "function") {
    throw new TypeError("claudeRuntimeOwner is required");
  }
  if (typeof claudeRunAdmission?.consumeLaunch !== "function") {
    throw new TypeError("claudeRunAdmission is required");
  }
  const providerTaskActivity = new ProviderTaskActivityService({
    knownCodexRolloutPath,
    codexRunning: codexTransportRunning,
    codexPid: codexTransportPid,
    ensureCodex,
    readCodexThread,
    capturedCodexExecutionOwner,
    isRetiredCodexTurn: (threadId, turnId) => {
      const run = taskRuns.forEvent({ provider: "codex", threadId, turnId });
      return run?.localAdmissionReleased === true && run.provider === "codex"
        && run.threadId === threadId && run.turnId === turnId;
    },
    claudeTaskSnapshots,
    claudeRuntimeState: (snapshot, options) => claudeRuntimeOwner.state(snapshot, options),
    readRolloutActivity: readCodexRolloutActivity,
    readAdmissionRolloutActivity: readCodexAdmissionActivity,
    selectActiveTurnId: selectExactActiveCodexTurnId,
    resolveActivity: resolveCodexTaskActivity,
  });
  const agentProviders = createAgentProviderRegistry({
    taskRunIsActive,
    codex: {
      listAllCodexThreads: () => codexProviderTasks.discoverTasks(),
      buildCodexTaskCatalogEntries: (threads) => codexCatalogProjection.project(threads),
      createCodexTask: () => codexProviderTasks.createTask(),
      launchCodexTurn: (...args) => codexTurnService.launch(...args),
      steerCodexTurn: (...args) => codexTurnService.steer(...args),
      findCodexTurnByClientMessage: (...args) => codexTurnService.findByClientMessage(...args),
      cancelCodexProviderRun: (...args) => providerCancellationService.cancelCodex(...args),
      readCodexTaskActivity: (...args) => providerTaskActivity.readCodex(...args),
      readCodexTaskSnapshot,
      completeObservedCodexRun: (...args) => codexCompletionService.completeObserved(...args),
      completeManagedCodexRun: (...args) => codexCompletionService.completeManaged(...args),
      applyCodexObservedSnapshot,
      applyCodexActiveSnapshot,
    },
    claude: {
      listClaudeSessionSnapshots,
      buildClaudeTaskCatalogEntries: (snapshots) => claudeCatalogProjection.project(snapshots),
      createClaudeTask: () => claudeProviderTasks.createTask(),
      launchClaudeTurn: (run, input, temporaryFiles, options = {}) => {
        const { launchAdmission, ...providerOptions } = options;
        claudeRunAdmission.consumeLaunch(run, "claude", launchAdmission);
        return startClaudeTurn(run, input, temporaryFiles, providerOptions);
      },
      steerClaudeTurn: (...args) => (steerClaudeTurn ?? unsupportedProviderSteer)(...args),
      cancelClaudeProviderRun: (...args) => providerCancellationService.cancelClaude(...args),
      readClaudeTaskActivity: (target, options) => providerTaskActivity.readClaude(target, options),
      readClaudeTaskSnapshot: (...args) => claudeTaskSnapshots.read(...args),
      completeObservedClaudeRun: (...args) => claudeCompletionService.completeObserved(...args),
      completeManagedClaudeRun: (...args) => claudeCompletionService.completeManaged(...args),
    },
  });
  if (openCodeProvider) agentProviders.register(openCodeProvider);
  const currentWorkspaceEntries = currentWorkspaceThreadEntries(workspaceCatalogStore);
  const visibleStreamIds = new Set(currentWorkspaceEntries.map((entry) => entry.streamId));
  const background = workspaceCatalogStore.backgroundVisibility?.().thread;
  const initialEntries = catalogEntriesWithoutLiveActivity(taskSyncStore.catalog()).flatMap((entry) => {
    const binding = workspaceCatalogStore.resolveThread(entry);
    return binding && visibleStreamIds.has(binding.streamId) && !background?.(binding)
      ? [{ ...entry, ...binding }] : [];
  });
  function measureCatalog(context, stage, operation) {
    return commandTrace?.measureBestEffort
      ? commandTrace.measureBestEffort({ commandId: context.traceCommandId, stage, transport: "server-runtime" }, operation)
      : operation();
  }
  const providerTaskCatalogBuilder = new ProviderTaskCatalogBuilder({
    durableEntries: (context) => measureCatalog(context, "task-catalog-durable-bindings", async () =>
      currentStreamEntries(await workspaceCatalogStore.assignCatalogEntries([
        ...catalogEntriesWithoutLiveActivity(taskSyncStore.catalog()),
        ...currentWorkspaceThreadEntries(workspaceCatalogStore),
      ]))),
    sources: agentProviders.catalogSources(),
    managedRuns: () => {
      const background = workspaceCatalogStore.backgroundVisibility?.().thread;
      return taskRuns.values().filter(run => !background?.(run)).map(run => ({
        ...run,
        projectName: runProject(run).name,
      }));
    },
    merge: mergeTaskCatalog,
    finalize: async (entries, context) => finalizeTaskCatalog(
      await measureCatalog(context, "task-catalog-merged-bindings", async () =>
        currentStreamEntries(await workspaceCatalogStore.assignCatalogEntries(entries))),
      context,
    ),
    onSourceError: ({ name, reason }) => {
      console.error(`Cannot discover ${name} tasks:`, reason?.message ?? reason);
    },
  });
  const taskCatalogService = new TaskCatalogService({
    initialEntries: currentStreamEntries([...initialEntries, ...currentWorkspaceEntries]),
    cacheMs: taskCatalogCacheMs,
    build: (context) => measureCatalog(context, "task-catalog-build", () => providerTaskCatalogBuilder.build(context)),
    onPublished: reconcileTaskCatalogTitles,
    readTerminalRevisions,
    commandTrace,
  });
  return {
    managedRunHistory,
    agentProviders,
    taskCatalogService,
    taskCatalog: taskCatalogService.entries,
  };
}
