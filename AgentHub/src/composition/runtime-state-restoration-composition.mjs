import { unlink } from "node:fs/promises";
import {
  forwardBundleAttachmentPaths,
  restoreForwardBundle,
} from "../interfaces/telegram/telegram-forward-bundle.mjs";
import { restoreDeferredInput } from "../domain/deferred-input.mjs";
import { serializableTaskRun, persistedLocalExecutionIdentity, validLocalExecutionRetirement } from "../domain/task-runs.mjs";
import { ProviderRunTerminalStore } from "../infrastructure/persistence/provider-run-terminal-store.mjs";
import { ProviderTurnTerminalStore } from "../infrastructure/persistence/provider-turn-terminal-store.mjs";
import {
  normalizeTaskExecutionOwner,
  TASK_EXECUTION_OWNERS,
  taskExecutionRuntimeLabel,
} from "../domain/task-execution-owner.mjs";
import { isRetryableDeferredLaunchError } from "../application/deferred-input-controller.mjs";
import {
  createHubRuntimeSnapshot,
  HubRuntimeStateCoordinator,
  restoreHubRuntimeSnapshot,
} from "../application/hub-runtime-state-coordinator.mjs";

export function restorePersistedTaskRun(savedRun, restoredChatId, lifecycleStore = null) {
  if (!savedRun || typeof savedRun !== "object"
    || !["running", "finishing"].includes(savedRun.status)) return null;
  const observer = savedRun.observer === true;
  const executionOwner = normalizeTaskExecutionOwner(savedRun.executionOwner)
    ?? (savedRun.provider === "codex"
      ? observer
        ? TASK_EXECUTION_OWNERS.EXTERNAL
        : TASK_EXECUTION_OWNERS.HUB
      : null);
  const run = {
    ...savedRun,
    observer,
    executionOwner,
    appServer: savedRun.provider === "codex"
      ? taskExecutionRuntimeLabel(executionOwner)
      : savedRun.appServer,
    status: "running",
    chatId: Number.isSafeInteger(savedRun.chatId) ? savedRun.chatId : restoredChatId,
    responseText: String(savedRun.responseText ?? ""),
    observedInitialResponseText: typeof savedRun.observedInitialResponseText === "string"
      ? savedRun.observedInitialResponseText
      : String(savedRun.responseText ?? ""),
    observedResponseChanged: savedRun.observedResponseChanged === true,
    progressStage: String(savedRun.progressStage ?? "Проверка завершения сохранённого хода…"),
    progressReasoning: String(savedRun.progressReasoning ?? ""),
    lastMeaningfulProgressAt: String(
      savedRun.lastMeaningfulProgressAt
        ?? savedRun.progressHeartbeatAt
        ?? savedRun.startedAt
        ?? new Date().toISOString(),
    ),
    lastProgressText: String(savedRun.lastProgressText ?? ""),
    progressMessageIds: Array.isArray(savedRun.progressMessageIds)
      ? savedRun.progressMessageIds.filter(Number.isSafeInteger)
      : Number.isSafeInteger(savedRun.progressMessageId)
        ? [savedRun.progressMessageId]
        : [],
    progressStartTimer: null,
    progressTimer: null,
    progressUpdateInFlight: false,
    progressUpdatePending: false,
    process: null,
    localAdmissionReleased: false,
    completionPreparing: null,
    admissionReleasing: null,
  };
  const identity = persistedLocalExecutionIdentity(savedRun);
  const retirement = identity && lifecycleStore?.getLocalExecutionRetirement(identity);
  if (retirement) {
    run.localExecutionRetirement = retirement;
    run.localAdmissionReleased = true;
  }
  return run;
}

async function settledSavedRuns(runs, terminalStore, commandTrace) {
  const candidates = runs.filter(run => run?.localExecutionRetirement?.proof?.kind === "previous-hub-local-execution"
    && validLocalExecutionRetirement(run.localExecutionRetirement));
  const settled = new Set();
  if (!candidates.length) return settled;
  const pageSize = 128;
  const pages = [];
  for (let offset = 0; offset < candidates.length; offset += pageSize) {
    pages.push(candidates.slice(offset, offset + pageSize)
      .map(run => ({ identity: run.localExecutionRetirement.identity })));
  }
  const span = commandTrace?.startBestEffortSpan?.({
    commandId: candidates[0].clientUserMessageId ?? candidates[0].id,
    stage: "startup-settled-local-executions",
    transport: "lifecycle",
    metadata: { candidates: candidates.length, pages: pages.length },
  });
  try {
    const results = await terminalStore.confirmSettledLocalExecutionPages(pages);
    const errors = new Set();
    for (const [pageIndex, { confirmed, errorCode }] of results.entries()) {
      if (errorCode) errors.add(errorCode);
      for (const index of confirmed ?? []) settled.add(candidates[pageIndex * pageSize + index]);
    }
    span?.finish({ outcome: errors.size ? "failed" : "succeeded",
      metadata: { settled: settled.size, errorCodes: [...errors] } });
  } catch (error) {
    span?.finish({ outcome: "failed", metadata: { errorCode: error?.code ?? "LOCAL_SETTLEMENT_READ_FAILED" } });
  }
  return settled;
}

export async function createRuntimeStateRestorationComposition({
  config,
  projects,
  maximumDeferredInputs,
  runtimeStateStore,
  commandTrace = null,
  canonicalizeProjectRoots,
  restoreContext,
  snapshotContext,
}) {
  const removeRuntimeFile = (file) => unlink(file).catch(() => {});
  if (typeof runtimeStateStore.updateComposerGrant === "function") {
    restoreContext.composerTransfers?.configure?.({
      persistGrant: (...args) => runtimeStateStore.updateComposerGrant(...args),
    });
  }
  const deferredInputTtlMs = config.deferredInputTtlHours * 60 * 60 * 1000;
  const lifecycleStore = new ProviderRunTerminalStore({ dataDir: config.dataDir });
  const terminalStore = new ProviderTurnTerminalStore({ dataDir: config.dataDir });
  const restoreTaskRun = async (saved, chatId, settled) => {
    try {
      const identity = persistedLocalExecutionIdentity(saved);
      if (!identity || settled.has(saved)) return null;
      // The single-instance owner has acquired the data root. A local
      // disposition does not decide the provider's execution or outcome.
      const revisedStart = saved.localExecutionRetirement?.proof?.kind === "previous-hub-local-execution"
        && (saved.startedAt ?? null) !== identity.startedAt;
      const record = () => {
        if (revisedStart) {
          const existing = lifecycleStore.getLocalExecutionRetirement(identity);
          if (!existing) throw new Error("Prior local execution retirement record is missing");
          return existing;
        }
        return lifecycleStore.recordLocalExecutionRetirement({ identity, proof: {
          kind: "previous-hub-local-execution", source: "canonical-runtime-snapshot",
          restoredAt: new Date().toISOString(),
        } });
      };
      if (commandTrace?.measureBestEffort) await commandTrace.measureBestEffort({
        commandId: identity.commandId ?? identity.runId,
        stage: "startup-local-execution-retirement", transport: "lifecycle",
        metadata: { runId: identity.runId, threadId: identity.threadId, turnId: identity.turnId },
      }, record);
      else await record();
      return restorePersistedTaskRun(saved, chatId, lifecycleStore);
    } catch (error) {
      throw Object.assign(new Error("Cannot persist previous Hub local execution disposition", { cause: error }),
        { code: "ERR_LOCAL_EXECUTION_RETIREMENT" });
    }
  };
  const runtimeStateCoordinator = new HubRuntimeStateCoordinator({
    store: runtimeStateStore,
    commandTrace,
    canonicalize: (value) => canonicalizeProjectRoots(value, projects),
    restoreSnapshot: async (saved) => {
      const runs = Array.isArray(saved.activeRuns) ? saved.activeRuns : [saved.activeRun];
      const settled = await settledSavedRuns(runs, terminalStore, commandTrace);
      const newlyRetired = [];
      const restored = await restoreHubRuntimeSnapshot(saved, {
        ...restoreContext,
        restoreDeferredInput,
        rekeyDeferredOccupancy: (binding) => runtimeStateStore.rekeyMessageCommandOccupancy(binding),
        deferredInputOptions: {
          guardConcurrentRepositoryWrites: config.guardConcurrentRepositoryWrites,
          persistentFile: restoreContext.isLegacyDesktopAttachmentFile,
        },
        isRetryableDeferredLaunchError,
        restoreForwardBundle,
        forwardBundleAttachmentPaths,
        removeFiles: (files) => Promise.all(files.map((file) => removeRuntimeFile(file))),
        deferredInputTtlMs,
        maximumDeferredInputs,
        restoreTaskRun: async (saved, chatId) => {
          const run = await restoreTaskRun(saved, chatId, settled);
          if (run?.clientUserMessageId && run.threadId && run.streamId
            && saved.localExecutionRetirement?.proof?.kind !== "previous-hub-local-execution") {
            newlyRetired.push(run);
          }
          return run;
        },
      });
      const restoredCompletions = await restoreContext.turnEndNotifications.recoverCompletionReferences?.(
        (references, signal) => terminalStore.readLegacyCompletionReferences(references, signal), commandTrace);
      if (restoredCompletions?.length) {
        const snapshot = restored.restoredTurnEndSnapshot;
        restored.restoredTurnEndSnapshot = { ...snapshot,
          completions: [...(Array.isArray(snapshot.completions) ? snapshot.completions : []), ...restoredCompletions] };
      }
      for (const run of await settledSavedRuns(newlyRetired, terminalStore, commandTrace)) {
        restoreContext.taskRuns.remove(run);
      }
      // Only startup after acquiring the data-root lock can make an
      // interrupted manual steer eligible for an explicit retry.
      for (const savedItem of Array.isArray(saved.pendingInputs) ? saved.pendingInputs : []) {
        if (savedItem?.manualAction !== "steer" || savedItem.provider === "opencode" || savedItem.codexSteerReadback
          || !savedItem.clientUserMessageId) continue;
        const item = restoreContext.pendingInputs.get(savedItem.id)
          ?? restoreContext.queuedInputs.get(savedItem.id);
        if (item?.clientUserMessageId === savedItem.clientUserMessageId) {
          runtimeStateStore.restoreDeferredSteerRetry(item);
        }
      }
      return restored;
    },
    createSnapshot: () => createHubRuntimeSnapshot({
      ...snapshotContext,
      chatId: snapshotContext.getChatId(),
      updateOffset: snapshotContext.getUpdateOffset(),
      restartRequest: snapshotContext.getRestartRequest(),
      codexHookReceipts: snapshotContext.getCodexHookReceipts(),
      serializableTaskRun,
    }),
  });
  const restoredRuntimeState = await runtimeStateCoordinator.restore();
  return {
    runtimeStateCoordinator,
    stateLoadFailed: restoredRuntimeState.failed,
    restoredState: restoredRuntimeState.value,
  };
}
