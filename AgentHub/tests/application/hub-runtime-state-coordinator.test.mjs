import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  createHubRuntimeSnapshot,
  HubRuntimeStateCoordinator,
  restoreHubRuntimeSnapshot,
} from "../../src/application/hub-runtime-state-coordinator.mjs";
import { TaskSelectionStore } from "../../src/application/task-selection-store.mjs";
import { CommandTraceService } from "../../src/application/command-trace-service.mjs";
import { CommandTraceWorkerStore } from "../../src/infrastructure/persistence/command-trace-worker-store.mjs";
import { RuntimeStateStore, runtimeDatabasePath } from "../../src/infrastructure/persistence/runtime-state-store.mjs";
import { DeferredComposerTransferRegistry } from "../../src/application/deferred-composer-transfer-registry.mjs";
import { createRuntimeStateRestorationComposition } from "../../src/composition/runtime-state-restoration-composition.mjs";
import { MessageReceiptRegistry } from "../../src/infrastructure/persistence/message-receipts.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { createWorkspaceCatalogMutationOwner } from "../../src/application/sqlite-mutation-owner.mjs";
import { ContextCompactionTracker } from "../../src/providers/codex/context-compaction-tracker.mjs";
import { DeferredInputController } from "../../src/application/deferred-input-controller.mjs";
import { RunCoordinator } from "../../src/application/run-coordinator.mjs";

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

test("cold recovery between rotation bind and runtime save rekeys the original queue before dispatch", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-rotation-restart-"));
  const databaseFile = path.join(dataDir, "journal.sqlite");
  let rawCatalog = new WorkspaceCatalogStore({ databaseFile });
  let runtime = new RuntimeStateStore({ dataDir });
  t.after(async () => {
    rawCatalog.close();
    await runtime.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await rawCatalog.load();
  let catalog = createWorkspaceCatalogMutationOwner(rawCatalog);
  const workspace = await catalog.createWorkspace({ name: "Isolated workspace" });
  const stream = await catalog.createStream({ workspaceId: workspace.id, name: "Rotating Stream" });
  const otherStream = await catalog.createStream({ workspaceId: workspace.id, name: "Other Stream" });
  const source = { provider: "codex", threadId: "source", streamId: stream.id, projectRoot: dataDir };
  await catalog.bindThread({ ...source, source: "created" });
  await catalog.bindThread({ ...source, streamId: otherStream.id, threadId: "other", source: "created" });
  const now = Date.now();
  const item = (id, queueOrder) => ({
    ...source, id, queueOrder, createdAt: new Date(now - 5_000).toISOString(),
    clientUserMessageId: `original-${id}`, input: "synthetic input", followUpMode: "queue", conflictKind: "message-intake",
  });
  const waiting = [item("first", 1), item("second", 2)];
  const stopped = { ...item("paused", 3), paused: true, manualPaused: true };
  const submitted = { ...item("dispatched", 4), deliveryTarget: source };
  const other = { ...item("other", 5), streamId: otherStream.id, threadId: "other" };
  const receipts = new MessageReceiptRegistry();
  for (const input of [...waiting, stopped, submitted, other]) {
    receipts.reserve(input, `fingerprint-${input.id}`, { id: input.id, accepted: true, queued: true, deferred: true });
    await runtime.saveDeferredIntake({ item: input, destination: "queued", receipt: receipts.get(input) });
  }
  submitted.dispatchingAt = new Date(now).toISOString();
  assert.equal(runtime.reserveDeferredDispatch(submitted, receipts.get(submitted)), true);
  const legacy = { ...item("legacy", 6), clientUserMessageId: undefined };
  const later = { ...item("explicit-history", 7), clientUserMessageId: undefined,
    createdAt: new Date(now + 60_000).toISOString() };
  await runtime.save({
    contextCompactions: [["source", { id: "exact-compaction", streamId: stream.id,
      status: "completed", origin: "automatic", rotationStatus: "starting", turnId: "compaction-turn" }]],
    queuedInputs: [legacy, later],
  });
  const initial = runtime.messageCommand(waiting[0].clientUserMessageId);
  const target = { ...source, threadId: "replacement" };
  await catalog.bindThread({ ...target, source: "rebirth",
    rotationSourceThreadId: source.threadId, rotationCompactionId: "exact-compaction" });
  // The catalog commit survives. No live queue projection or runtime save
  // follows it before both owners close and a fresh runtime starts.
  rawCatalog.close();
  await runtime.close();
  rawCatalog = new WorkspaceCatalogStore({ databaseFile });
  await rawCatalog.load();
  catalog = createWorkspaceCatalogMutationOwner(rawCatalog);
  runtime = new RuntimeStateStore({ dataDir });
  const { context } = restorationFixture();
  const tracker = new ContextCompactionTracker({ confirmedRotationBinding: catalog.confirmedCodexRotation });
  t.after(() => tracker.dispose());
  const restored = await createRuntimeStateRestorationComposition({
    config: { dataDir, deferredInputTtlHours: 24 },
    projects: [], maximumDeferredInputs: 10, canonicalizeProjectRoots: value => value,
    runtimeStateStore: runtime, restoreContext: { ...context, contextCompactions: tracker,
      deferredRotationTarget: catalog.codexRotationTarget },
  });
  assert.equal(restored.stateLoadFailed, false);
  assert.equal(tracker.get(source.threadId).rotationThreadId, target.threadId);
  for (const input of [...waiting, stopped, legacy]) {
    const recovered = context.queuedInputs.get(input.id);
    assert.equal(recovered.threadId, target.threadId);
    assert.equal(recovered.clientUserMessageId, input.clientUserMessageId);
    assert.equal(recovered.queueOrder, input.queueOrder);
  }
  assert.equal(context.queuedInputs.get(stopped.id).paused, true);
  assert.equal(context.queuedInputs.get(submitted.id).threadId, source.threadId);
  assert.deepEqual(context.queuedInputs.get(submitted.id).deliveryTarget, source);
  assert.equal(context.queuedInputs.get(later.id).threadId, source.threadId);
  assert.equal(context.queuedInputs.get(other.id).threadId, other.threadId);
  const current = runtime.messageCommand(waiting[0].clientUserMessageId);
  assert.equal(current.item.threadId, target.threadId);
  assert.notEqual(current.occupancyKey, initial.occupancyKey);
  assert.deepEqual(current.receipt, initial.receipt);
  assert.equal(current.acceptedAtMs, initial.acceptedAtMs);
  assert.equal(runtime.messageCommand(submitted.clientUserMessageId).state, "dispatching");
  // A save captured before the rekey may finish later. It cannot move the
  // durable queue back to the source or replace its receipt.
  await runtime.save({ queuedInputs: waiting });
  assert.deepEqual(runtime.messageCommand(current.clientUserMessageId), current);

  const launches = [];
  const noop = async () => {};
  const coordinator = new RunCoordinator({
    taskRuns: { forTask: () => null }, providers: { call: noop },
    externalActivity: async () => ({ state: "inactive" }), repositoryConflict: noop, deferInput: noop,
    beginRun: async (_input, binding) => ({ ...binding, id: `run-${binding.clientUserMessageId}` }),
    rollbackAdmission: noop,
    launchTurn: async run => launches.push([run.clientUserMessageId, run.threadId]),
    rekeyDeferredOccupancy: binding => runtime.rekeyMessageCommandOccupancy(binding),
  });
  const controller = new DeferredInputController({
    pendingInputs: context.pendingInputs, queuedInputs: new Map(waiting.map(input => [
      input.id, context.queuedInputs.get(input.id),
    ])),
    start: input => coordinator.startDeferred(input),
    persistDispatch: input => assert.equal(runtime.reserveDeferredDispatch(input, null), true),
    isBlocked: async () => false, persist: noop, updateMessage: noop, notifyReturned: noop, pendingKeyboard: () => ({}),
    // Drive the queue explicitly in this fixture, without starting its timers.
    setTimeoutImpl: () => 1, clearTimeoutImpl: () => {},
  });
  await controller.process(waiting[1].id);
  assert.deepEqual(launches, []);
  for (const input of waiting) await controller.process(input.id);
  assert.deepEqual(launches, waiting.map(input => [input.clientUserMessageId, target.threadId]));
});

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

test("retrying the shutdown write fence saves current state without replaying a failed command mutation", async () => {
  const attempted = [];
  let current = "before";
  const coordinator = new HubRuntimeStateCoordinator({
    createSnapshot: () => ({ value: current }),
    store: { save: async snapshot => {
      attempted.push(snapshot);
      if (attempted.length === 1) throw new Error("writer failed");
    } },
  });
  const mutation = { write: snapshot => { snapshot.value = "uncommitted"; }, publish: () => assert.fail() };
  await assert.rejects(coordinator.save({ snapshotMutation: mutation }), /writer failed/u);
  await assert.rejects(coordinator.flush(), /writer failed/u);
  current = "latest";
  await coordinator.flush({ retryFailed: true });
  assert.deepEqual(attempted, [{ value: "uncommitted" }, { value: "latest" }]);
  await coordinator.flush();
});

function runtimeSnapshotContext() {
  const selectionStore = new TaskSelectionStore({
    activeProvider: "codex",
    activeProjectRoot: "D:/Work",
    threadId: "thread-1",
    activeThreadTitle: "Task",
  });
  return {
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
  };
}

test("runtime snapshot keeps task identity and provider preferences separate", () => {
  const snapshot = createHubRuntimeSnapshot(runtimeSnapshotContext());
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

test("live progress retains the SQLite pages of previous messages and preserves every saved run", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-progress-pages-"));
  const file = runtimeDatabasePath(dataDir);
  const store = new RuntimeStateStore({ dataDir });
  const reader = new DatabaseSync(file);
  t.after(async () => {
    reader.close();
    await store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const history = [["thread-1", { text: "previous message 🦊".repeat(90_000) }]];
  const runs = [{ id: "retained", localAdmissionReleased: true }, { id: "live", progressStage: "one" }];
  const context = runtimeSnapshotContext();
  context.runJournal.lastMessageSnapshot = () => history;
  context.taskRuns.retainedValues = () => runs;
  const snapshot = () => createHubRuntimeSnapshot(context);
  await store.save(snapshot());
  reader.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  runs[1].progressStage = "longer progress";
  const updated = snapshot();
  await store.save(updated);
  const walBytes = (await stat(`${file}-wal`)).size;
  assert.ok(walBytes < Buffer.byteLength(history[0][1].text) / 8, `rewrote ${walBytes} bytes`);
  const raw = JSON.parse(reader.prepare("SELECT value_json FROM runtime_state WHERE key = 'main'").get().value_json);
  assert.deepEqual(raw.activeRuns, runs);
  assert.deepEqual(raw.lastTaskMessages, history);
  assert.deepEqual(raw.turnTokenUsage, updated.turnTokenUsage);
  assert.deepEqual(raw.codexTerminalAudit, updated.codexTerminalAudit);
});
