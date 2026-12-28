import { randomUUID } from "node:crypto";
import { rapidDeferredInputDuplicate } from "../domain/deferred-input.mjs";
import { AGENT_PROVIDER_IDS } from "../domain/workspace-stream-identity.mjs";
import { retargetDeferredInputAfterRotation } from "./deferred-input-store.mjs";

const SLOW_SYNC_SAVE_MS = 100;
const SLOW_SAVE_MS = 1_000;

function observeRuntimeSave(trace, waiters) {
  const startedAtMs = Date.now();
  const started = performance.now();
  const phases = {};
  const ledger = {};
  let writerReplyWaitMs;
  let writer;
  return {
    ledger,
    sync(phase, operation) {
      const before = performance.now();
      const cpu = process.threadCpuUsage?.();
      let outcome = "failed";
      try {
        const result = operation();
        outcome = "succeeded";
        return result;
      } finally {
        const elapsedMs = performance.now() - before;
        const consumed = cpu && process.threadCpuUsage(cpu);
        phases[phase] = { startOffsetMs: before - started, elapsedMs, outcome,
          ...(consumed ? { threadCpuMs: (consumed.user + consumed.system) / 1_000 } : {}) };
      }
    },
    writerPosted() {
      const before = performance.now();
      const cpu = process.threadCpuUsage?.();
      const loop = performance.eventLoopUtilization();
      return (timing) => {
        const received = performance.now();
        writerReplyWaitMs = received - before;
        const consumed = cpu && process.threadCpuUsage(cpu);
        const { active, idle } = performance.eventLoopUtilization(loop);
        writer = {
          writerRoundTripMainActiveMs: active,
          writerRoundTripMainIdleMs: idle,
          ...(consumed ? { writerRoundTripMainCpuMs: (consumed.user + consumed.system) / 1_000 } : {}),
        };
        if (!timing) return;
        const { receivedAt, replyAt, ...work } = timing;
        Object.assign(writer, work, {
          requestTransitMs: Math.max(0, receivedAt - before),
          replyTransitMs: Math.max(0, received - replyAt),
        });
      };
    },
    finish(outcome) {
      const elapsedMs = performance.now() - started;
      const batchQueueWaitMs = started - waiters[0].enqueuedAt;
      const syncMs = Object.values(phases).reduce((total, phase) => total + phase.elapsedMs, 0);
      if (outcome === "succeeded" && syncMs < SLOW_SYNC_SAVE_MS && batchQueueWaitMs + elapsedMs < SLOW_SAVE_MS) return;
      try {
        const operationSpanId = randomUUID();
        const byCommandId = new Map();
        for (const waiter of waiters) {
          if (waiter.commandId && !byCommandId.has(waiter.commandId)) byCommandId.set(waiter.commandId, waiter);
          if (byCommandId.size === 8) break;
        }
        if (!byCommandId.size) byCommandId.set(`runtime-save:${operationSpanId}`, waiters[0]);
        for (const [commandId, waiter] of byCommandId) {
          trace.recordBestEffort({ commandId, stage: "runtime-state-save", transport: "runtime", outcome,
            queueDepth: waiter.queueDepth, monotonicDurationMs: elapsedMs,
            metadata: { operationSpanId, startedAtMs, queueWaitMs: started - waiter.enqueuedAt, batchQueueWaitMs,
              waiters: waiters.length, phases, ledger, writerReplyWaitMs, writer,
              serializedCodeUnits: this.serializedCodeUnits,
              snapshotQueueWaitMs: this.snapshotQueueWaitMs,
              writerAdmissionWaitMs: this.writerAdmissionWaitMs, writerAdmissionDepth: this.writerAdmissionDepth } });
        }
      } catch { /* Diagnostics cannot change the persistence result. */ }
    },
  };
}

function setBoundedMapValue(map, key, value, limit) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
}

export class HubRuntimeStateCoordinator {
  constructor({ store, canonicalize, restoreSnapshot, createSnapshot, commandTrace = null, log = console }) {
    this.store = store;
    this.canonicalize = canonicalize;
    this.restoreSnapshot = restoreSnapshot;
    this.createSnapshot = createSnapshot;
    this.commandTrace = commandTrace;
    this.log = log;
    this.writeQueue = Promise.resolve();
    this.pendingSave = false;
    this.pendingSaveWaiters = [];
    this.draining = false;
  }

  async restore() {
    try {
      const loaded = await this.store.load();
      if (!loaded.value) throw Object.assign(new Error("state file is missing"), { code: "ENOENT" });
      if (loaded.recovered) this.log.warn(`Recovered runtime state from ${loaded.source}`);
      if (loaded.migrated) this.log.log(`Runtime state migrated to runtime.sqlite from ${loaded.source}`);
      return {
        failed: false,
        value: await this.restoreSnapshot(this.canonicalize(loaded.value)),
      };
    } catch (error) {
      if (["ERR_LOCAL_EXECUTION_RETIREMENT", "ERR_ROTATION_QUEUE_RECOVERY"].includes(error?.code)) throw error;
      if (error?.code === "ENOENT") return { failed: false, value: null };
      this.log.error("Cannot read state:", error.message);
      return { failed: true, value: null, error };
    }
  }

  save({ commandId = null, snapshotMutation } = {}) {
    const saved = new Promise((resolve, reject) => {
      this.pendingSave = true;
      this.pendingSaveWaiters.push({ resolve, reject, commandId, snapshotMutation, enqueuedAt: performance.now(),
        queueDepth: this.pendingSaveWaiters.length });
    });
    if (!this.draining) this.#startDrain();
    return saved;
  }

  flush({ retryFailed = false } = {}) {
    const pending = this.writeQueue;
    if (!retryFailed) return pending;
    return pending.catch(() => {
      if (pending !== this.writeQueue) return this.writeQueue;
      // Save current committed in-memory state. Failed command-specific
      // snapshot mutations must not be replayed after their callers saw failure.
      return this.save().then(() => this.flush());
    });
  }

  #startDrain() {
    this.draining = true;
    this.writeQueue = this.writeQueue
      .catch(() => {})
      .then(() => new Promise((resolve) => setImmediate(resolve)))
      .then(() => this.#drain())
      .finally(() => {
        this.draining = false;
        if (this.pendingSave) this.#startDrain();
      });
    // The drain can fail before any restart/flush observer attaches. Each save
    // and the flush fence still reject with the actual persistence failure.
    void this.writeQueue.catch(() => {});
  }

  async #drain() {
    let failure = null;
    while (this.pendingSave) {
      const waiters = this.pendingSaveWaiters;
      this.pendingSave = false;
      this.pendingSaveWaiters = [];
      const timing = this.commandTrace ? observeRuntimeSave(this.commandTrace, waiters) : null;
      let outcome = "failed";
      try {
        const snapshot = timing ? timing.sync("snapshot", () => this.createSnapshot()) : this.createSnapshot();
        for (const waiter of waiters) waiter.snapshotMutation?.write(snapshot);
        await this.store.save(snapshot, timing);
        // Publish the committed values before a following batch captures its snapshot.
        for (const waiter of waiters) waiter.snapshotMutation?.publish();
        outcome = "succeeded";
        for (const waiter of waiters) waiter.resolve();
      } catch (error) {
        failure ??= error;
        for (const waiter of waiters) waiter.reject(error);
      } finally {
        timing?.finish(outcome);
      }
    }
    if (failure) throw failure;
  }
}

export async function restoreHubRuntimeSnapshot(saved, context) {
  const {
    selectionStore,
    findProject,
    taskMetadata,
    preferences,
    statusMediaFileIds,
    runJournal,
    lastSeenTaskTurnIds,
    codexUsageTracker,
    contextCompactions,
    codexTurnStarts,
    codexTerminalAudit,
    turnEndNotifications,
    dismissedExternalTasks,
    cancelledManagedClaudeTasks,
    pendingInputs,
    queuedInputs,
    composerTransfers,
    restoreDeferredInput,
    deferredRotationTarget,
    rekeyDeferredOccupancy,
    deferredInputOptions,
    isRetryableDeferredLaunchError,
    desktopMessageReceipts,
    updateDeferredDesktopReceipt,
    forwardBundles,
    restoreForwardBundle,
    forwardBundleAttachmentPaths,
    removeFiles,
    deferredInputTtlMs,
    maximumDeferredInputs,
    taskRuns,
    restoreTaskRun,
    warn = console.warn,
  } = context;

  if (Array.isArray(saved.statusMediaFileIds)) {
    for (const [name, fileId] of saved.statusMediaFileIds.slice(-50)) {
      if (typeof name === "string" && typeof fileId === "string" && fileId) {
        statusMediaFileIds.set(name, fileId);
      }
    }
  }

  const restoredSelection = selectionStore.snapshot();
  if (typeof saved.activeProjectRoot === "string") {
    const savedProject = findProject(saved.activeProjectRoot);
    if (savedProject) restoredSelection.activeProjectRoot = savedProject.path;
  }
  const savedProvider = saved.activeProvider ?? saved.provider;
  if (AGENT_PROVIDER_IDS.includes(savedProvider)) restoredSelection.activeProvider = savedProvider;
  if (saved.threadIds && typeof saved.threadIds === "object") {
    for (const provider of AGENT_PROVIDER_IDS) {
      if (typeof saved.threadIds[provider] === "string") restoredSelection.threadIds[provider] = saved.threadIds[provider];
    }
  } else if (typeof saved.threadId === "string" && AGENT_PROVIDER_IDS.includes(saved.provider)) {
    restoredSelection.threadIds[saved.provider] = saved.threadId;
  }
  restoredSelection.threadId = restoredSelection.threadIds[restoredSelection.activeProvider] ?? null;
  restoredSelection.streamId = typeof saved.streamId === "string" ? saved.streamId : null;
  if (typeof saved.activeThreadTitle === "string") restoredSelection.activeThreadTitle = saved.activeThreadTitle;
  selectionStore.restore(restoredSelection);
  taskMetadata.restore(saved);
  preferences.restore(saved);

  const chatId = Number.isSafeInteger(saved.chatId) ? saved.chatId : null;
  const updateOffset = Number.isSafeInteger(saved.updateOffset) && saved.updateOffset >= 0
    ? saved.updateOffset
    : 0;
  runJournal.restoreLastMessages(saved.lastTaskMessages);
  if (Array.isArray(saved.lastSeenTaskTurnIds)) {
    for (const entry of saved.lastSeenTaskTurnIds.slice(-500)) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") {
        lastSeenTaskTurnIds.set(entry[0], entry[1]);
      }
    }
  }
  contextCompactions.restore(saved.contextCompactions);
  codexUsageTracker.restore(saved);
  if (Array.isArray(saved.codexTurnStarts)) {
    for (const entry of saved.codexTurnStarts.slice(-500)) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && entry[1]) {
        codexTurnStarts.set(entry[0], entry[1]);
      }
    }
  }
  const codexHookReceipts = saved.codexHookReceipts && typeof saved.codexHookReceipts === "object"
    ? { start: saved.codexHookReceipts.start ?? null, stop: saved.codexHookReceipts.stop ?? null }
    : { start: null, stop: null };
  codexTerminalAudit.restore(saved.codexTerminalAudit);
  const restoredTurnEndSnapshot = saved.turnEndNotifications ?? {};
  const notificationStats = turnEndNotifications.restore(restoredTurnEndSnapshot);
  if (notificationStats.droppedLegacyPending || notificationStats.droppedStalePending) {
    warn(`Discarded deferred turn-end messages: legacy=${notificationStats.droppedLegacyPending}, stale=${notificationStats.droppedStalePending}`);
  }
  if (Array.isArray(saved.dismissedExternalTasks)) dismissedExternalTasks.restore(saved.dismissedExternalTasks);
  for (const [key, cancelledAtMs] of Array.isArray(saved.cancelledManagedClaudeTasks)
    ? saved.cancelledManagedClaudeTasks
    : []) {
    if (typeof key === "string" && Number.isFinite(Number(cancelledAtMs))) {
      setBoundedMapValue(cancelledManagedClaudeTasks, key, Number(cancelledAtMs), 200);
    }
  }

  const restoredDuplicateInputs = [];
  for (const item of Array.isArray(saved.pendingInputs) ? saved.pendingInputs : []) {
    const restored = restoreDeferredInput(item, deferredInputOptions);
    if (!restored) continue;
    const destination = restored.destination === "pending"
      && restored.item.lastError
      && isRetryableDeferredLaunchError(new Error(restored.item.lastError))
      ? "queued"
      : restored.destination;
    (destination === "queued" ? queuedInputs : pendingInputs).set(restored.item.id, restored.item);
  }
  for (const item of Array.isArray(saved.queuedInputs) ? saved.queuedInputs : []) {
    const restored = restoreDeferredInput(item, deferredInputOptions);
    if (!restored) continue;
    const duplicate = [...queuedInputs.values()].find((candidate) => (
      rapidDeferredInputDuplicate(candidate, restored.item)
    ));
    if (duplicate) restoredDuplicateInputs.push(restored.item);
    else queuedInputs.set(restored.item.id, restored.item);
  }
  desktopMessageReceipts.restore(saved.desktopMessageReceipts);
  if (deferredRotationTarget) {
    const dispatchedCommands = new Set([
      ...(Array.isArray(saved.activeRuns) ? saved.activeRuns : [saved.activeRun]).map(run => run?.clientUserMessageId),
      ...(Array.isArray(saved.desktopMessageReceipts) ? saved.desktopMessageReceipts : [])
        .filter(({ result }) => result?.providerAccepted || result?.steered || result?.dispatching || result?.turnId)
        .map(receipt => receipt.clientUserMessageId),
    ].filter(Boolean));
    const interruptedActions = new Set((Array.isArray(saved.pendingInputs) ? saved.pendingInputs : [])
      .filter(item => item?.manualAction).map(item => item.id));
    for (const item of [...pendingInputs.values(), ...queuedInputs.values()]) {
      if (dispatchedCommands.has(item.clientUserMessageId) || interruptedActions.has(item.id)) continue;
      try {
        const rotation = deferredRotationTarget(item);
        if (rotation) await retargetDeferredInputAfterRotation(item, rotation, rekeyDeferredOccupancy);
      } catch (error) {
        throw Object.assign(new Error("Cannot recover the deferred queue after Thread rotation", { cause: error }),
          { code: "ERR_ROTATION_QUEUE_RECOVERY" });
      }
    }
  }
  await composerTransfers?.restore?.(saved.deferredComposerTransfers, {
    cleanup: (item) => removeFiles(item?.temporaryFiles ?? []),
  });
  for (const item of restoredDuplicateInputs) updateDeferredDesktopReceipt(item, "cancelled");
  if (restoredDuplicateInputs.length) {
    warn(`Discarded ${restoredDuplicateInputs.length} rapid duplicate queued input(s)`);
  }
  for (const item of pendingInputs.values()) updateDeferredDesktopReceipt(item, "pending");
  for (const item of queuedInputs.values()) {
    updateDeferredDesktopReceipt(item, item.dispatchingAt ? "dispatching" : "queued");
  }

  for (const value of Array.isArray(saved.forwardBundles) ? saved.forwardBundles : []) {
    const restored = restoreForwardBundle(value, { maxAgeMs: deferredInputTtlMs });
    if (restored) forwardBundles.set(String(restored.chatId), restored);
    else await removeFiles(forwardBundleAttachmentPaths(value));
  }

  const restoredDeferred = [
    ...[...pendingInputs.values()].map((item) => ({ collection: pendingInputs, item })),
    ...[...queuedInputs.values()].map((item) => ({ collection: queuedInputs, item })),
  ].sort((left, right) => (
    (Date.parse(left.item.createdAt ?? "") || 0) - (Date.parse(right.item.createdAt ?? "") || 0)
  ));
  const deferredCutoff = Date.now() - deferredInputTtlMs;
  for (let index = restoredDeferred.length - 1; index >= 0; index -= 1) {
    const entry = restoredDeferred[index];
    // Command age belongs to the durable ledger, after active-run recovery.
    if (entry.item.clientUserMessageId) continue;
    const createdAt = Date.parse(String(entry.item.createdAt ?? ""));
    if (!Number.isFinite(createdAt) || createdAt >= deferredCutoff) continue;
    entry.collection.delete(entry.item.id);
    restoredDeferred.splice(index, 1);
    await removeFiles(entry.item.temporaryFiles ?? []);
  }
  while (restoredDeferred.length > maximumDeferredInputs) {
    const oldest = restoredDeferred.shift();
    oldest.collection.delete(oldest.item.id);
    await removeFiles(oldest.item.temporaryFiles ?? []);
  }

  const restartRequest = saved.restartRequest && typeof saved.restartRequest === "object"
    && (String(saved.restartRequest.operationId ?? "").trim()
      || Number.isSafeInteger(saved.restartRequest.chatId))
    && (saved.restartRequest.messageId == null || Number.isSafeInteger(saved.restartRequest.messageId))
    ? {
        ...(String(saved.restartRequest.operationId ?? "").trim()
          ? { operationId: String(saved.restartRequest.operationId).trim() }
          : {}),
        chatId: Number.isSafeInteger(saved.restartRequest.chatId)
          ? saved.restartRequest.chatId
          : null,
        messageId: Number.isSafeInteger(saved.restartRequest.messageId)
          ? saved.restartRequest.messageId
          : null,
        requestedAt: String(saved.restartRequest.requestedAt ?? ""),
        waitingForRuns: saved.restartRequest.waitingForRuns === true,
        notifyTelegram: saved.restartRequest.notifyTelegram === true,
        minimumUpdateOffset: Number.isSafeInteger(saved.restartRequest.minimumUpdateOffset)
          ? saved.restartRequest.minimumUpdateOffset
          : 0,
      }
    : null;

  const savedRuns = Array.isArray(saved.activeRuns)
    ? saved.activeRuns
    : saved.activeRun && typeof saved.activeRun === "object"
      ? [saved.activeRun]
      : [];
  for (const savedRun of savedRuns) {
    const run = await restoreTaskRun(savedRun, chatId);
    if (run) {
      if (taskRuns.addRestored) taskRuns.addRestored(run, savedRun);
      else taskRuns.add(run);
    }
  }

  return {
    chatId,
    updateOffset,
    restartRequest,
    clientTaskSelections: Array.isArray(saved.clientTaskSelections) ? saved.clientTaskSelections : [],
    codexHookReceipts,
    restoredTurnEndSnapshot,
  };
}

export function createHubRuntimeSnapshot(context) {
  const selection = context.selectionStore.serialize();
  return {
    // Keep the large completion history ahead of the fields that change on
    // routine saves so those fields do not shift its bytes to other pages.
    turnEndNotifications: context.turnEndNotifications.snapshot({ forRuntimeStore: true }),
    chatId: context.chatId,
    clientTaskSelections: typeof context.getClientTaskSelections === "function"
      ? context.getClientTaskSelections()
      : [],
    activeProjectRoot: selection.activeProjectRoot,
    streamId: selection.streamId,
    activeThreadTitle: selection.activeThreadTitle,
    activeProvider: selection.activeProvider,
    threadIds: selection.threadIds,
    ...context.taskMetadata.snapshot(),
    ...context.preferences.snapshot(),
    updateOffset: context.updateOffset,
    dismissedExternalTasks: context.dismissedExternalTasks.values(),
    cancelledManagedClaudeTasks: [...context.cancelledManagedClaudeTasks.entries()],
    pendingInputs: [...context.pendingInputs.values()],
    queuedInputs: [...context.queuedInputs.values()],
    deferredComposerTransfers: context.composerTransfers?.snapshot?.() ?? [],
    desktopMessageReceipts: context.desktopMessageReceipts.snapshot(),
    forwardBundles: [...context.forwardBundles.values()].map((bundle) => ({
      ...bundle,
      submitting: false,
    })),
    lastTaskMessages: context.runJournal.lastMessageSnapshot(),
    lastSeenTaskTurnIds: [...context.lastSeenTaskTurnIds.entries()].slice(-500),
    contextCompactions: context.contextCompactions.snapshot(),
    // A live progress string can change length on every save. Keep previous
    // messages and compaction history ahead of it so their pages stay stable.
    activeRuns: (context.taskRuns.retainedValues?.() ?? context.taskRuns.values())
      .map(context.serializableTaskRun),
    ...context.codexUsageTracker.snapshot(),
    codexTurnStarts: [...context.codexTurnStarts.entries()].slice(-500),
    codexHookReceipts: context.codexHookReceipts,
    codexTerminalAudit: context.codexTerminalAudit.snapshot({ forRuntimeStore: true }),
    statusMediaFileIds: [...context.statusMediaFileIds.entries()].slice(-50),
    restartRequest: context.restartRequest,
  };
}
