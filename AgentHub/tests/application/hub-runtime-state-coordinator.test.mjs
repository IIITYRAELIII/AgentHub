import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createHubRuntimeSnapshot,
  HubRuntimeStateCoordinator,
  restoreHubRuntimeSnapshot,
} from "../../src/application/hub-runtime-state-coordinator.mjs";
import { TaskSelectionStore } from "../../src/application/task-selection-store.mjs";
import { CommandTraceService } from "../../src/application/command-trace-service.mjs";
import { CommandTraceWorkerStore } from "../../src/infrastructure/persistence/command-trace-worker-store.mjs";
import { RuntimeStateStore } from "../../src/infrastructure/persistence/runtime-state-store.mjs";
import { DeferredComposerTransferRegistry } from "../../src/application/deferred-composer-transfer-registry.mjs";
import { createRuntimeStateRestorationComposition } from "../../src/composition/runtime-state-restoration-composition.mjs";
import { MessageReceiptRegistry } from "../../src/infrastructure/persistence/message-receipts.mjs";

function restorationFixture() {
  const selectionStore = new TaskSelectionStore({
    activeProvider: "claude",
    activeProjectRoot: "D:/Default",
  });
  const restored = {};
  const context = {
    selectionStore,
    findProject: (root) => root === "D:/Work" ? { path: root } : null,
    taskMetadata: { restore: (value) => { restored.metadata = value; } },
    preferences: { restore: (value) => { restored.preferences = value; } },
    statusMediaFileIds: new Map(),
    runJournal: { restoreLastMessages: (value) => { restored.messages = value; } },
    lastSeenTaskTurnIds: new Map(),
    codexUsageTracker: { restore: (value) => { restored.usage = value; } },
    contextCompactions: { restore: (value) => { restored.compactions = value; } },
    codexTurnStarts: new Map(),
    codexTerminalAudit: { restore: (value) => { restored.audit = value; } },
    turnEndNotifications: { restore: () => ({ droppedLegacyPending: 0, droppedStalePending: 0 }) },
    dismissedExternalTasks: { restore: (value) => { restored.dismissed = value; } },
    cancelledManagedClaudeTasks: new Map(),
    pendingInputs: new Map(),
    queuedInputs: new Map(),
    composerTransfers: { restore: (value) => { restored.composerTransfers = value; } },
    restoreDeferredInput: (item) => ({ destination: item.destination, item }),
    deferredInputOptions: {},
    isRetryableDeferredLaunchError: () => false,
    desktopMessageReceipts: { restore: (value) => { restored.receipts = value; } },
    updateDeferredDesktopReceipt: () => {},
    forwardBundles: new Map(),
    restoreForwardBundle: (value) => value,
    forwardBundleAttachmentPaths: () => [],
    removeFiles: async () => {},
    deferredInputTtlMs: 60_000,
    maximumDeferredInputs: 10,
    taskRuns: { values: [], add(value) { this.values.push(value); } },
    restoreTaskRun: (value) => value.status === "running" ? value : null,
  };
  return { context, restored };
}

test("cold boot retires expired and accepted composer grants before Desktop wiring", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub626-cold-"));
  const now = Date.now();
  let store = new RuntimeStateStore({ dataDir });
  t.after(async () => {
    await store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const receipts = new MessageReceiptRegistry();
  for (const [id, createdAt, accepted] of [
    ["expired", now - 60_000, false],
    ["accepted", now, true],
  ]) {
    const item = { id, clientUserMessageId: `original-${id}`, projectRoot: dataDir,
      provider: "codex", threadId: "thread", streamId: "stream", input: "synthetic draft",
      temporaryFiles: [path.join(dataDir, `${id}.txt`)], persistentFiles: true };
    const composerTransfer = { token: `token-${id}`, paused: false, ledgerOwned: true };
    await writeFile(item.temporaryFiles[0], "attachment");
    receipts.reserve(item, id, { id, accepted: true, queued: true, deferred: true });
    await store.saveDeferredIntake({ item, destination: "queued", receipt: receipts.get(item) });
    assert.equal(store.writeComposerReservation(item, null, composerTransfer), true);
    item.composerTransfer = composerTransfer;
    const registry = new DeferredComposerTransferRegistry({ now: () => createdAt, ttlMs: 30_000 });
    await registry.remember(item, composerTransfer.token, null, { ledgerOwned: true });
    const grant = registry.pendingLedgerGrant({ id, token: composerTransfer.token });
    assert.equal((await store.cancelDeferredInput(item, { composerToken: grant.token, composerGrant: grant })).owned, true);
    if (accepted) store.updateComposerGrant({ ...grant, claimedBy: "resend", effectAccepted: true });
  }
  for (let reopen = 0; reopen < 2; reopen++) {
    await store.close();
    store = new RuntimeStateStore({ dataDir });
    const { context } = restorationFixture();
    const registry = new DeferredComposerTransferRegistry({ limit: 1, now: () => now });
    const restored = await createRuntimeStateRestorationComposition({
      config: { dataDir, deferredInputTtlHours: 24 },
      projects: [], maximumDeferredInputs: 10, canonicalizeProjectRoots: value => value,
      runtimeStateStore: store, restoreContext: { ...context, composerTransfers: registry },
    });
    assert.equal(restored.stateLoadFailed, false);
    await assert.rejects(stat(path.join(dataDir, "expired.txt")), { code: "ENOENT" });
    await assert.rejects(stat(path.join(dataDir, "accepted.txt")), { code: "ENOENT" });
    const remaining = store.read().deferredComposerTransfers;
    assert.deepEqual(remaining.map(grant => grant.id), ["accepted"]);
    assert.equal(remaining[0].cleanupCompleted, true);
    assert.equal(remaining[0].claimedBy, "resend");
  }
});

test("old snapshot drafts migrate once and stale snapshots do not revive retired grants", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub626-import-"));
  let store = new RuntimeStateStore({ dataDir });
  t.after(async () => {
    await store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const item = { id: "original", clientUserMessageId: "original-message", projectRoot: dataDir,
    provider: "codex", threadId: "thread", streamId: "stream", input: "synthetic draft",
    temporaryFiles: [], composerTransfer: { paused: false, token: "original-token" } };
  const receipts = new MessageReceiptRegistry();
  receipts.reserve(item, "original", { id: item.id, accepted: true, deferred: true, queued: true });
  await store.saveDeferredIntake({ item, destination: "queued", receipt: receipts.get(item) });
  await store.cancelDeferredInput(item, { composerToken: item.composerTransfer.token });
  const legacy = { token: item.composerTransfer.token, id: item.id, item,
    identity: item, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    claimedBy: "same-resend", effectAccepted: true, cleanupCompleted: false };
  await store.save({ deferredComposerTransfers: [legacy] });
  const [migrated] = (await store.load()).value.deferredComposerTransfers;
  assert.equal(migrated.storage, "ledger");
  assert.equal(migrated.claimedBy, "same-resend");
  assert.equal(migrated.effectAccepted, true);
  assert.equal(migrated.item.input, item.input);
  assert.equal(migrated.item.composerTransfer.ledgerOwned, true);
  store.updateComposerGrant(migrated, { remove: true });
  await store.close();
  store = new RuntimeStateStore({ dataDir });
  assert.deepEqual((await store.load()).value.deferredComposerTransfers, []);
  assert.equal(store.messageCommand(item.clientUserMessageId).state, "cancelled");
  await store.save({ deferredComposerTransfers: [] });
  assert.deepEqual((await store.load()).value.deferredComposerTransfers, []);
});

test("runtime state restoration applies one canonical snapshot to all owners", async () => {
  const { context, restored } = restorationFixture();
  const result = await restoreHubRuntimeSnapshot({
    activeProvider: "codex",
    activeProjectRoot: "D:/Work",
    threadIds: { codex: "thread-1", claude: "session-1" },
    activeThreadTitle: "Task",
    chatId: 42,
    updateOffset: 17,
    restartRequest: {
      chatId: 42,
      messageId: 9,
      requestedAt: "2026-08-10T00:00:00.000Z",
      waitingForRuns: false,
      notifyTelegram: true,
      minimumUpdateOffset: 18,
    },
    codexModel: "sol",
    pendingInputs: [{ id: "pending-1", destination: "pending", createdAt: new Date().toISOString() }],
    queuedInputs: [{ id: "queued-1", destination: "queued", createdAt: new Date().toISOString() }],
    deferredComposerTransfers: [{
      id: "queued-returned", token: "transfer-1",
      identity: { provider: "codex", threadId: "thread-1", streamId: "stream-1" },
    }],
    activeRuns: [{ id: "run-1", status: "running" }],
    codexHookReceipts: { start: { id: 1 } },
    turnEndNotifications: {},
    contextCompactions: [["thread-1", { id: "compaction-1", status: "completed" }]],
  }, context);
  assert.equal(context.selectionStore.activeProvider, "codex");
  assert.equal(context.selectionStore.threadId, "thread-1");
  assert.equal(context.pendingInputs.has("pending-1"), true);
  assert.equal(context.queuedInputs.has("queued-1"), true);
  assert.deepEqual(restored.composerTransfers, [{
    id: "queued-returned", token: "transfer-1",
    identity: { provider: "codex", threadId: "thread-1", streamId: "stream-1" },
  }]);
  assert.equal(context.taskRuns.values.length, 1);
  assert.deepEqual(restored.compactions, [[
    "thread-1",
    { id: "compaction-1", status: "completed" },
  ]]);
  assert.deepEqual(result, {
    chatId: 42,
    updateOffset: 17,
    restartRequest: {
      chatId: 42,
      messageId: 9,
      requestedAt: "2026-08-10T00:00:00.000Z",
      waitingForRuns: false,
      notifyTelegram: true,
      minimumUpdateOffset: 18,
    },
    clientTaskSelections: [],
    codexHookReceipts: { start: { id: 1 }, stop: null },
    restoredTurnEndSnapshot: {},
  });
});

test("runtime state restoration preserves a modern restart operation identity", async () => {
  const { context } = restorationFixture();
  const result = await restoreHubRuntimeSnapshot({
    restartRequest: {
      operationId: "restart-operation-1",
      chatId: null,
      messageId: null,
      requestedAt: "2026-08-10T00:00:00.000Z",
      waitingForRuns: false,
      notifyTelegram: false,
      minimumUpdateOffset: 0,
    },
  }, context);

  assert.deepEqual(result.restartRequest, {
    operationId: "restart-operation-1",
    chatId: null,
    messageId: null,
    requestedAt: "2026-08-10T00:00:00.000Z",
    waitingForRuns: false,
    notifyTelegram: false,
    minimumUpdateOffset: 0,
  });
});

test("runtime state restoration preserves equal chat text with different client ids", async () => {
  const { context } = restorationFixture();
  const transitions = [];
  context.updateDeferredDesktopReceipt = (item, state) => transitions.push([item.id, state]);
  const createdAt = new Date().toISOString();
  const common = {
    destination: "queued",
    streamId: "stream-1",
    provider: "codex",
    threadId: "thread-1",
    input: "это был не субагент",
    temporaryFiles: [],
    conflictKind: "message-intake",
    createdAt,
  };

  await restoreHubRuntimeSnapshot({
    queuedInputs: [
      { ...common, id: "first", clientUserMessageId: "client-1" },
      { ...common, id: "duplicate", clientUserMessageId: "client-2" },
    ],
    desktopMessageReceipts: [],
  }, context);

  assert.deepEqual([...context.queuedInputs.keys()], ["first", "duplicate"]);
  assert.deepEqual(transitions, [["first", "queued"], ["duplicate", "queued"]]);
});

test("restoration retains old ledger-backed queue items until durable expiry after run recovery", async () => {
  const { context } = restorationFixture();
  const removed = [];
  context.removeFiles = async (files) => removed.push(...files);
  await restoreHubRuntimeSnapshot({
    queuedInputs: [{ id: "old-command", clientUserMessageId: "command-1", destination: "queued",
      createdAt: "2020-01-01T00:00:00Z", temporaryFiles: ["retained-attachment"] }],
    activeRuns: [{ id: "active", clientUserMessageId: "command-1", status: "running" }],
  }, context);
  assert.equal(context.queuedInputs.has("old-command"), true);
  assert.equal(context.taskRuns.values[0].id, "active");
  assert.deepEqual(removed, []);
});

test("state coordinator coalesces queued snapshots and isolates a missing initial state", async () => {
  const saved = [];
  let releaseFirst;
  const firstBlocked = new Promise((resolve) => { releaseFirst = resolve; });
  let markFirstStarted;
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  let revision = 0;
  const coordinator = new HubRuntimeStateCoordinator({
    store: {
      load: async () => ({ value: null }),
      save: async (value) => {
        saved.push(value);
        if (saved.length === 1) {
          markFirstStarted();
          await firstBlocked;
        }
      },
    },
    canonicalize: (value) => value,
    restoreSnapshot: async (value) => value,
    createSnapshot: () => ({ revision: ++revision }),
    log: { log() {}, warn() {}, error() {} },
  });
  assert.deepEqual(await coordinator.restore(), { failed: false, value: null });
  const first = coordinator.save();
  assert.equal(revision, 0);
  await firstStarted;
  assert.equal(revision, 1);
  const second = coordinator.save();
  const third = coordinator.save();
  releaseFirst();
  await Promise.all([first, second, third]);
  await coordinator.flush();
  assert.deepEqual(saved, [{ revision: 1 }, { revision: 2 }]);
});

test("state coordinator captures one snapshot for same-tick durability waiters", async () => {
  const saved = [];
  let revision = 0;
  const coordinator = new HubRuntimeStateCoordinator({
    store: {
      load: async () => ({ value: null }),
      save: async (value) => saved.push(value),
    },
    canonicalize: (value) => value,
    restoreSnapshot: async (value) => value,
    createSnapshot: () => ({ revision: ++revision }),
    log: { log() {}, warn() {}, error() {} },
  });

  const saves = [coordinator.save(), coordinator.save(), coordinator.save()];
  await coordinator.flush();
  await Promise.all(saves);

  assert.deepEqual(saved, [{ revision: 1 }]);
});

test("slow runtime save exposes its synchronous phases under the original IDs even after failure", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-runtime-save-trace-"));
  const store = new RuntimeStateStore({ dataDir });
  const traceStore = new CommandTraceWorkerStore({ databaseFile: path.join(dataDir, "trace.sqlite") });
  const trace = new CommandTraceService({ store: traceStore, metadata: { releaseId: "fixture-release" } });
  t.after(async () => {
    await traceStore.close();
    await store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await traceStore.initialize();
  let fail = false;
  const coordinator = new HubRuntimeStateCoordinator({
    store,
    commandTrace: trace,
    createSnapshot: () => ({
      desktopMessageReceipts: [{ clientUserMessageId: "retained", result: { text: "private" } }],
      toJSON() {
        if (fail) throw new Error("private diagnostic detail");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 110);
        return { revision: 1 };
      },
    }),
  });

  await Promise.all([coordinator.save({ commandId: "first" }), coordinator.save({ commandId: "second" })]);
  assert.deepEqual(store.read(), { revision: 1 });
  const traces = (await trace.readCommandTimeline("first")).concat(await trace.readCommandTimeline("second"));
  assert.deepEqual(traces.map((event) => event.commandId), ["first", "second"]);
  const [{ metadata }] = traces;
  assert.equal(metadata.releaseId, "fixture-release");
  assert.equal(metadata.operationSpanId, traces[1].metadata.operationSpanId);
  assert.equal(metadata.waiters, 2);
  assert.deepEqual(traces.map((event) => event.queueDepth), [0, 1]);
  assert.ok(metadata.queueWaitMs >= traces[1].metadata.queueWaitMs);
  assert.equal(metadata.batchQueueWaitMs, traces[1].metadata.batchQueueWaitMs);
  assert.equal(metadata.ledger.evidenceIds, 1);
  assert.equal(metadata.ledger.matchingRecords, 0);
  assert.equal(metadata.serializedCodeUnits, 14);
  assert.ok(metadata.phases.serialization.elapsedMs >= 100);
  assert.ok(metadata.phases.ledger.startOffsetMs < metadata.phases.serialization.startOffsetMs);
  assert.ok(metadata.writerReplyWaitMs >= 0);
  assert.ok(metadata.snapshotQueueWaitMs >= 0);
  assert.equal(metadata.writer.sqliteAttempts, 1);
  for (const phase of ["workerQueueMs", "sqliteQueueMs", "sqliteWorkMs", "sqliteContentionMs", "requestTransitMs", "replyTransitMs",
    "writerRoundTripMainActiveMs", "writerRoundTripMainIdleMs", "writerRoundTripMainCpuMs"]) {
    assert.ok(Number.isFinite(metadata.writer[phase]) && metadata.writer[phase] >= 0, phase);
  }

  fail = true;
  await assert.rejects(coordinator.save({ commandId: "third" }), /private diagnostic detail/u);
  await assert.rejects(coordinator.flush(), /private diagnostic detail/u);
  const [failed] = await trace.readCommandTimeline("third");
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.metadata.phases.serialization.outcome, "failed");
  assert.equal(failed.metadata.writerReplyWaitMs, undefined);
  assert.doesNotMatch(JSON.stringify([...traces, failed]), /private|retained/u);
});

test("state coordinator recovers after a failed persisted revision", async () => {
  const saved = [];
  let revision = 0;
  let fail = true;
  const coordinator = new HubRuntimeStateCoordinator({
    store: {
      load: async () => ({ value: null }),
      save: async (value) => {
        if (fail) {
          fail = false;
          throw new Error("writer failed");
        }
        saved.push(value);
      },
    },
    canonicalize: (value) => value,
    restoreSnapshot: async (value) => value,
    createSnapshot: () => ({ revision: ++revision }),
    log: { log() {}, warn() {}, error() {} },
  });

  await assert.rejects(coordinator.save(), /writer failed/u);
  await assert.rejects(coordinator.flush(), /writer failed/u);
  await coordinator.save();
  await coordinator.flush();

  assert.deepEqual(saved, [{ revision: 2 }]);
});

test("runtime snapshot keeps task identity and provider preferences separate", () => {
  const selectionStore = new TaskSelectionStore({
    activeProvider: "codex",
    activeProjectRoot: "D:/Work",
    threadId: "thread-1",
    activeThreadTitle: "Task",
  });
  const snapshot = createHubRuntimeSnapshot({
    chatId: 42,
    getClientTaskSelections: () => [["telegram:42", { provider: "codex", threadId: "thread-telegram" }]],
    selectionStore,
    taskMetadata: { snapshot: () => ({ pinnedTaskTitles: {} }) },
    preferences: { snapshot: () => ({ codexModel: "sol" }) },
    updateOffset: 3,
    taskRuns: { values: () => [] },
    serializableTaskRun: (value) => value,
    dismissedExternalTasks: { values: () => [] },
    cancelledManagedClaudeTasks: new Map(),
    pendingInputs: new Map(),
    queuedInputs: new Map(),
    composerTransfers: { snapshot: () => [{ id: "returned-1", token: "transfer-1" }] },
    desktopMessageReceipts: { snapshot: () => [] },
    forwardBundles: new Map(),
    runJournal: { lastMessageSnapshot: () => [] },
    lastSeenTaskTurnIds: new Map(),
    contextCompactions: { snapshot: () => [["thread-1", { id: "compaction-1" }]] },
    codexUsageTracker: { snapshot: () => ({ turnTokenUsage: [] }) },
    codexTurnStarts: new Map(),
    codexHookReceipts: {},
    codexTerminalAudit: { snapshot: () => ({}) },
    turnEndNotifications: { snapshot: () => ({}) },
    statusMediaFileIds: new Map(),
    restartRequest: null,
  });
  assert.equal(Object.keys(snapshot)[0], "turnEndNotifications");
  assert.equal(snapshot.activeProvider, "codex");
  assert.equal(snapshot.threadIds.codex, "thread-1");
  assert.equal(snapshot.codexModel, "sol");
  assert.deepEqual(snapshot.contextCompactions, [["thread-1", { id: "compaction-1" }]]);
  assert.deepEqual(snapshot.deferredComposerTransfers, [{ id: "returned-1", token: "transfer-1" }]);
  assert.deepEqual(snapshot.clientTaskSelections, [[
    "telegram:42",
    { provider: "codex", threadId: "thread-telegram" },
  ]]);
});
