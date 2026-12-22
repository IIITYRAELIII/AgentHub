import path from "node:path";

import { turnEndKey } from "../application/turn-end-notifications.mjs";
import { fallbackTurnEndMessage } from "../application/turn-end-delivery-service.mjs";
import { taskRunKey } from "../domain/task-runs.mjs";
import { DASHBOT_THREAD_SOURCE } from "../domain/task-board-task.mjs";
import { taskGitDiff } from "../infrastructure/filesystem/task-git-diff.mjs";
import {
  backupCodexHistoricalReconciliation,
} from "../infrastructure/persistence/codex-historical-reconciliation-backup.mjs";
import { CodexAccountingResolver } from "../providers/codex/codex-accounting-resolver.mjs";
import {
  scanCodexHistoricalRolloutInWorker,
  scanCodexLiveRolloutInWorker,
} from "../providers/codex/codex-historical-backfill.mjs";
import { resolveCodexJournalProject } from "../providers/codex/codex-journal-project.mjs";
import { CODEX_AUDIT_SOURCE_KINDS } from "../providers/codex/codex-subagent-accounting.mjs";
import { CodexTerminalAudit } from "../providers/codex/codex-terminal-audit.mjs";
import {
  createCodexGeneratedImageCapture, createCodexTerminalAttachmentResolver,
} from "../providers/codex/codex-terminal-attachments.mjs";
import { CodexTerminalReconciliationService } from "../providers/codex/codex-terminal-reconciliation-service.mjs";
import {
  discoverCodexRollouts,
  discoverCodexSubagentRollouts,
  findCodexRolloutPath,
  readCodexRolloutSession,
  readCodexSubagentSpawn,
  readCodexTurnUsage,
} from "../providers/codex/codex-turn-usage.mjs";
import { CodexUsageTracker } from "../providers/codex/codex-usage-tracker.mjs";
import { ContextCompactionTracker } from "../providers/codex/context-compaction-tracker.mjs";
import {
  readCodexRolloutActivity,
  readCodexAttachmentRecoveryActivity,
  readCodexTerminalAttachmentActivity,
} from "../providers/codex/codex-rollout-activity.mjs";
import {
  normalizeTaskExecutionOwner,
  TASK_EXECUTION_OWNERS,
} from "../domain/task-execution-owner.mjs";

function setBounded(map, key, value, limit) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
}

export function createCodexAccountingResolutionPorts(accounting) {
  return {
    accountingThread: (...args) => accounting.accountingThread(...args),
    subagentParentTurnId: (...args) => accounting.subagentParentTurnId(...args),
  };
}

export function createCodexObservabilityComposition({
  config,
  backgroundVisibility = () => null,
  sendRpc,
  scheduleDeferredRestartIfReady,
  taskRuns,
  turnEndNotifications,
  workLogUsageStore,
  changedFilesForRun,
  projectTurnUsageToWorkLog,
  runtimeCommandTaskTitle,
  rememberLastTaskMessage,
  lastSeenTaskTurnIds,
  saveState,
  deliverTurnEndNotification,
  repairTurnEndAttachments,
  correctCommittedTerminal,
  defaultNotificationChatId,
  findProject,
  resolveTaskByProviderRef,
  globalWorkLogProjectRoots,
  isHistoricalBackfillIdle,
  operationStore,
  streamIdForThread,
  confirmedRotationBinding,
  importCodexAssistantAttachments,
  commandTrace,
}) {
  const rolloutPathsByProviderTaskId = new Map();
  const compactions = new ContextCompactionTracker({
    cleanupTimeoutMs: Math.max(
      2 * 60_000,
      (config.codexRolloutContext.scanIntervalSeconds + 60) * 1_000,
    ),
    onSettled: scheduleDeferredRestartIfReady,
    onChanged: () => {
      try {
        Promise.resolve(saveState()).catch((error) => (
          console.warn(`Cannot persist context compaction state: ${error.message}`)
        ));
      } catch (error) {
        console.warn(`Cannot persist context compaction state: ${error.message}`);
      }
    },
    operationStore,
    streamIdForThread,
    confirmedRotationBinding,
  });
  const usageTracker = new CodexUsageTracker({
    onContext: (context) => {
      if (context.provider !== "claude") compactions.observeContext(context);
    },
  });
  const turnStarts = new Map();
  const accounting = new CodexAccountingResolver({
    readThread: (providerTaskId) => sendRpc("thread/read", {
      threadId: providerTaskId,
      includeTurns: false,
    }),
    findRollout: (providerTaskId) => findCodexRolloutPath(providerTaskId, ""),
    readRolloutSession: readCodexRolloutSession,
    readSubagentSpawn: readCodexSubagentSpawn,
    scanHistoricalRollout: (transcriptPath) => scanCodexHistoricalRolloutInWorker({
      id: path.basename(transcriptPath),
      path: transcriptPath,
    }),
  });
  const hookReceipts = { start: null, stop: null };

  function capturedExecutionOwner(providerTaskId, turnId) {
    const normalizedTurnId = String(turnId ?? "").trim();
    if (!normalizedTurnId) return null;
    const record = turnStarts.get(turnEndKey({
      provider: "codex",
      threadId: String(providerTaskId ?? "").trim(),
      turnId: normalizedTurnId,
    }));
    const owner = normalizeTaskExecutionOwner(record?.executionOwner);
    return Object.values(TASK_EXECUTION_OWNERS).includes(owner)
        && owner !== TASK_EXECUTION_OWNERS.EXTERNAL
      ? owner
      : null;
  }

  async function knownRolloutPath(providerTaskId, startedAt = "", { allowColdDiscovery = false } = {}) {
    const key = String(providerTaskId ?? "").trim();
    const known = String(rolloutPathsByProviderTaskId.get(key) ?? "").trim();
    if (known) return known;
    // Explicit trace reads can address a resumed Thread whose rollout predates this process.
    // The worker still has to verify this candidate, so do not remember it as a runtime hint.
    if (allowColdDiscovery) return findCodexRolloutPath(key, "", { requireUnique: true });
    if (!String(startedAt ?? "").trim()) return "";
    const discovered = await findCodexRolloutPath(key, startedAt);
    if (discovered) setBounded(rolloutPathsByProviderTaskId, key, discovered, 5_000);
    return discovered;
  }

  function rememberRolloutPath(providerTaskId, rolloutPath) {
    setBounded(rolloutPathsByProviderTaskId, providerTaskId, rolloutPath, 5_000);
  }

  const resolveTerminalAttachments = createCodexTerminalAttachmentResolver({
    knownRolloutPath,
    readRolloutActivity: (rolloutPath, options) => readCodexRolloutActivity(rolloutPath, {
      ...options, readCaller: "terminalAttachment",
    }),
    readTerminalRolloutActivity: readCodexTerminalAttachmentActivity,
    readAttachmentRecoveryActivity: readCodexAttachmentRecoveryActivity,
    importAttachments: importCodexAssistantAttachments,
  });
  const generatedImages = createCodexGeneratedImageCapture({
    importAttachments: importCodexAssistantAttachments,
    commandTrace,
  });
  const accountingPorts = createCodexAccountingResolutionPorts(accounting);

  async function rememberAuditedTurnStart(thread, project, turn) {
    const identity = {
      provider: "codex",
      threadId: String(thread?.id ?? "").trim(),
      turnId: String(turn?.turnId ?? "").trim(),
    };
    if (!identity.threadId || !identity.turnId) return;
    const key = turnEndKey(identity);
    const existing = turnStarts.get(key);
    if (existing) return;
    const run = taskRuns.forEvent(identity);
    const record = {
      ...existing,
      ...identity,
      projectRoot: project.path,
      startedAt: existing?.startedAt || String(turn?.startedAt ?? ""),
      prompt: existing?.prompt || "",
      gitBaseline: null,
    };
    setBounded(turnStarts, key, record, 500);
    if (!run || run.provider !== identity.provider || run.threadId !== identity.threadId
      || run.turnId !== identity.turnId) return;
    run.startedAt = record.startedAt || run.startedAt;
    run.gitBaseline = record.gitBaseline ?? run.gitBaseline;
    taskRuns.reindex(run);
  }

  const terminalReconciliation = new CodexTerminalReconciliationService({
    notifications: turnEndNotifications,
    turnStarts,
    workLogStore: workLogUsageStore,
    operationStore,
    accountingThread: accountingPorts.accountingThread,
    subagentParentTurnId: accountingPorts.subagentParentTurnId,
    readTurnUsage: (file, turnId) => readCodexTurnUsage(file, turnId, { readCaller: "reconciliation" }),
    taskGitDiff,
    dataDir: config.dataDir,
    changedFilesForRun,
    projectTurn: projectTurnUsageToWorkLog,
    taskTitle: runtimeCommandTaskTitle,
    defaultChatId: defaultNotificationChatId,
    fallbackMessage: fallbackTurnEndMessage,
    rememberLastMessage: rememberLastTaskMessage,
    rememberSeenTurn: (task, turnId) => {
      setBounded(lastSeenTaskTurnIds, taskRunKey(task), turnId, 500);
    },
    saveState,
    deliverNotification: deliverTurnEndNotification,
    repairTerminalAttachments: repairTurnEndAttachments,
    correctCommittedTerminal,
    resolveTerminalAttachments,
  });
  const terminalAudit = new CodexTerminalAudit({
    listPage: (cursor, limit) => sendRpc("thread/list", {
      cursor,
      limit,
      sortKey: "updated_at",
      sortDirection: "desc",
      sourceKinds: CODEX_AUDIT_SOURCE_KINDS,
    }),
    readThread: (providerTaskId) => sendRpc("thread/read", {
      threadId: providerTaskId,
      includeTurns: true,
    }),
    isTurnActive: async (thread, turnId) => {
      const activity = await readCodexRolloutActivity(thread?.path, {
        includeHistoricalImages: false, readCaller: "terminalAudit",
      });
      return activity.activeTurnIds.includes(String(turnId));
    },
    onTurnStarted: rememberAuditedTurnStart,
    onTurnActive: async (thread, project, turnId) => {
      const identity = {
        provider: "codex",
        threadId: String(thread?.id ?? ""),
        turnId: String(turnId),
      };
      const result = await workLogUsageStore.retractProvisionalAndProject({
        ...identity,
        projectRoot: project.path,
        projectionProjectRoots: globalWorkLogProjectRoots,
      });
      if (!result.retracted) return;
      turnEndNotifications.retract(identity);
      await saveState();
      console.log(`Retracted premature Codex terminal turn ${identity.turnId}`);
    },
    resolveProject: async (thread) => {
      const { id, path: file, source } = thread;
      const threadSource = thread.threadSource ?? thread.thread_source;
      if (threadSource === DASHBOT_THREAD_SOURCE || backgroundVisibility()?.thread({
        provider: "codex", threadId: id, taskThreadId: thread.parentThreadId,
      })) return null;
      const session = !threadSource && file && (source === "exec" || !source)
        ? await readCodexRolloutSession(file) : null;
      if (session?.threadId === id && session.threadSource === DASHBOT_THREAD_SOURCE) return null;
      return resolveCodexJournalProject(thread, {
        findProject,
        readSession: session ? () => session : readCodexRolloutSession,
        resolveParentProject: (providerTaskId) => {
          const parent = resolveTaskByProviderRef({ provider: "codex", providerTaskId });
          return parent ? findProject(parent.projectRoot) : null;
        },
      });
    },
    reconcile: (...args) => terminalReconciliation.reconcile(...args),
    discoverHistoricalThreads: () => discoverCodexRollouts(),
    discoverSupplementalThreads: () => discoverCodexSubagentRollouts(),
    scanHistoricalFile: scanCodexHistoricalRolloutInWorker,
    scanFile: scanCodexLiveRolloutInWorker,
    incrementalUsageScan: true,
    liveScanBytes: 4 * 1024 * 1024,
    auditBytesPerRun: 8 * 1024 * 1024,
    shouldRunHistoricalBackfill: isHistoricalBackfillIdle,
    persistProgress: saveState,
    commandTrace,
    prepareHistoricalBackfill: async () => {
      const result = await backupCodexHistoricalReconciliation({
        databaseFile: path.join(config.dataDir, "journal.sqlite"),
      });
      if (result.applied) {
        console.log(`Backed up journal before Codex rollout reconciliation: ${result.backupFile}`);
      }
      return result;
    },
    hasPendingHistoricalProjection: () => workLogUsageStore.hasPendingProjection(),
    flushHistoricalProjection: ({ commandId } = {}) => workLogUsageStore.project(null, {
      projectRoot: config.projectRoot,
      projectionProjectRoots: globalWorkLogProjectRoots,
      traceCommandId: commandId,
    }),
  });

  return {
    usageTracker,
    turnTokenUsage: usageTracker.turns,
    compactions,
    turnStarts,
    hookReceipts,
    replaceHookReceipts(value) {
      hookReceipts.start = value?.start ?? null;
      hookReceipts.stop = value?.stop ?? null;
    },
    capturedExecutionOwner,
    knownRolloutPath,
    rememberRolloutPath,
    resolveTerminalAttachments,
    generatedImages,
    async rememberSeenTurn(task, turnId) {
      setBounded(lastSeenTaskTurnIds, taskRunKey(task), turnId, 500);
      await saveState();
    },
    terminalAudit,
  };
}
