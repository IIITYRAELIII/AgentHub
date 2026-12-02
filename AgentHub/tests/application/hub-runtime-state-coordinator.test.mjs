import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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
  assert.equal(metadata.writer.sqliteAttempts, 1);
  for (const phase of ["workerQueueMs", "sqliteQueueMs", "sqliteWorkMs", "sqliteContentionMs", "requestTransitMs", "replyTransitMs"]) {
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
