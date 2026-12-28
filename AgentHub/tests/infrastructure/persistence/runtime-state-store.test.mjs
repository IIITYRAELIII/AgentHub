import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { markProviderTurnRequested } from "../../../src/domain/task-runs.mjs";

import {
  configureRuntimeDatabase,
  migrateRuntimeStateForFullWrite,
  readRuntimeState,
  runtimeDatabasePath,
  RuntimeStateStore,
} from "../../../src/infrastructure/persistence/runtime-state-store.mjs";
import {
  holdRuntimeWriteLock,
  messageCommandFixture,
} from "../../fixtures/message-command-ledger.mjs";

function readRawRuntimeState(dataDir) {
  const database = new DatabaseSync(runtimeDatabasePath(dataDir), { readOnly: true });
  try {
    const row = database.prepare("SELECT value_json FROM runtime_state WHERE key = 'main'").get();
    return row?.value_json ? JSON.parse(row.value_json) : null;
  } finally {
    database.close();
  }
}

test("runtime state migrates from JSON to SQLite and archives both legacy copies", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-runtime-state-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const stateFile = path.join(dataDir, "state.json");
  const backupFile = `${stateFile}.bak`;
  const expected = { activeRuns: [], updateOffset: 42, threadIds: { codex: "thread-1" } };
  await writeFile(stateFile, JSON.stringify(expected), "utf8");
  await writeFile(backupFile, JSON.stringify({ stale: true }), "utf8");

  const store = new RuntimeStateStore({ dataDir, legacyFile: stateFile, legacyBackupFile: backupFile });
  const loaded = await store.load();
  assert.deepEqual(loaded.value, expected);
  assert.equal(loaded.migrated, true);
  assert.deepEqual(store.read(), expected);
  await store.close();

  assert.equal(await stat(runtimeDatabasePath(dataDir)).then(() => true), true);
  await assert.rejects(readFile(stateFile, "utf8"), /ENOENT/u);
  await assert.rejects(readFile(backupFile, "utf8"), /ENOENT/u);
  assert.deepEqual(await readRuntimeState(dataDir), expected);
});

test("legacy runtime layout migrates atomically on full save and remains readable by the previous writer", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-runtime-layout-"));
  const db = new DatabaseSync(runtimeDatabasePath(dataDir));
  let store;
  t.after(async () => { await store?.close(); db.close(); await rm(dataDir, { recursive: true, force: true }); });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE runtime_state (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID;
  `);
  const previous = db.prepare(`INSERT INTO runtime_state (key, value_json, updated_at)
    VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`);
  const layout = () => db.prepare("SELECT wr FROM pragma_table_list WHERE name = 'runtime_state'").get().wr;
  const rows = () => db.prepare("SELECT * FROM runtime_state ORDER BY key").all();
  previous.run("main", '{"sequence":1}', "2026-01-01");
  previous.run("provider-model-default:codex", '{"model":"original","revision":4}', "2026-01-02");
  const before = rows();
  db.exec("BEGIN IMMEDIATE");
  migrateRuntimeStateForFullWrite(db);
  assert.equal(layout(), 0);
  assert.deepEqual(rows(), before);
  db.exec("ROLLBACK");
  assert.equal(layout(), 1);
  assert.deepEqual(rows(), before);

  store = new RuntimeStateStore({ dataDir });
  await store.saveTaskSelection({ streamId: "pending" });
  assert.equal(layout(), 1);
  assert.equal(store.read().streamId, "pending");
  await store.save({ sequence: 2 });
  assert.equal(layout(), 0);
  assert.deepEqual(rows().slice(1), before.slice(1));
  assert.deepEqual(store.read(), { sequence: 2 });
  previous.run("main", '{"sequence":3}', "2026-01-03");
  assert.equal(store.read().sequence, 3);
  await store.close();
  store = new RuntimeStateStore({ dataDir });
  const version = db.prepare("PRAGMA schema_version").get().schema_version;
  await store.save({ sequence: 4 });
  assert.equal(db.prepare("PRAGMA schema_version").get().schema_version, version);
  assert.equal(store.read().sequence, 4);
});

test("legacy runtime tables with a trigger retain its write semantics", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-runtime-custom-"));
  const db = new DatabaseSync(runtimeDatabasePath(dataDir));
  db.exec(`
    CREATE TABLE runtime_state ( key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL ) WITHOUT ROWID;
    CREATE TRIGGER reject_snapshot BEFORE INSERT ON runtime_state
      BEGIN SELECT RAISE(FAIL, 'test rejection'); END;
  `);
  const store = new RuntimeStateStore({ dataDir });
  t.after(async () => { await store.close(); db.close(); await rm(dataDir, { recursive: true, force: true }); });
  await assert.rejects(store.save({ sequence: 2 }), /test rejection/u);
  assert.equal(db.prepare("SELECT wr FROM pragma_table_list WHERE name = 'runtime_state'").get().wr, 1);
});

test("runtime state updates one durable SQLite row", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-runtime-save-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new RuntimeStateStore({ dataDir });
  assert.equal((await store.load()).value, null);
  await store.save({ sequence: 1, activeRuns: [{ turnId: "one" }] });
  await store.save({ sequence: 2, activeRuns: [] });
  assert.deepEqual(await readRuntimeState(dataDir), { sequence: 2, activeRuns: [] });
  await store.close();
});

test("scoped selection leaves the full checkpoint intact and survives reopen, refusal and later full saves", async context => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-task-selection-"));
  const store = new RuntimeStateStore({ dataDir });
  const reader = new DatabaseSync(runtimeDatabasePath(dataDir));
  const selectRow = reader.prepare("SELECT value_json, updated_at FROM runtime_state WHERE key = 'main'");
  let reopened;
  context.after(async () => {
    reader.close();
    await (reopened ?? store).close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const initial = { streamId: "initial", activeRuns: [{ responseText: "z".repeat(1_100_000) }],
    threadIds: { codex: "old" }, codexModel: "original" };
  await store.save(initial);
  const oldBytes = selectRow.get();

  const first = store.saveTaskSelection({ streamId: "one", threadIds: { codex: "thread-1" } });
  const last = { streamId: "two", threadIds: { codex: "thread-2" }, codexModel: "preferred" };
  await Promise.all([first, store.saveTaskSelection(last)]);
  assert.deepEqual(selectRow.get(), oldBytes);
  assert.deepEqual(await readRuntimeState(dataDir), { ...initial, ...last });

  reader.exec("CREATE TRIGGER reject_selection BEFORE UPDATE ON runtime_state WHEN old.key = 'task-selection' "
    + "BEGIN SELECT RAISE(FAIL, 'test rejected selection'); END");
  await assert.rejects(store.saveTaskSelection({ streamId: "rejected" }), /test rejected selection/u);
  assert.deepEqual(store.read(), { ...initial, ...last });
  reader.exec("DROP TRIGGER reject_selection");
  await store.close();

  reopened = new RuntimeStateStore({ dataDir });
  assert.deepEqual((await reopened.load()).value, { ...initial, ...last });
  await reopened.save({ ...initial, streamId: "full-save" });
  assert.equal(readRawRuntimeState(dataDir).streamId, "full-save");
  assert.equal(reopened.read().streamId, "full-save");

  await reopened.saveTaskSelection({ streamId: "pending-on-downgrade" });
  // The released reader knows only main; a later checkpoint from it must win on re-upgrade.
  reader.prepare("UPDATE runtime_state SET value_json = ?, updated_at = ? WHERE key = 'main'")
    .run(JSON.stringify({ ...initial, streamId: "older-runtime" }), "2099-01-01T00:00:00.000Z");
  assert.equal(reopened.read().streamId, "older-runtime");
});

test("runtime state skips an identical commit and honors another writer", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-runtime-repeat-"));
  const store = new RuntimeStateStore({ dataDir });
  const other = new RuntimeStateStore({ dataDir });
  const database = new DatabaseSync(runtimeDatabasePath(dataDir));
  context.after(async () => {
    await Promise.all([store.close(), other.close()]);
    database.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const snapshot = {
    sequence: 1,
    turnEndNotifications: { completions: [{ turnId: "one", finalAnswer: "Привет 🦊" }] },
  };
  const otherSnapshot = { ...snapshot, sequence: 2 };
  await store.save(snapshot);
  await other.save(otherSnapshot);
  assert.deepEqual(readRawRuntimeState(dataDir), otherSnapshot);
  await store.save(snapshot);
  assert.deepEqual(readRawRuntimeState(dataDir), snapshot);

  database.exec(`
    CREATE TRIGGER reject_snapshot_update BEFORE UPDATE ON runtime_state
    BEGIN SELECT RAISE(FAIL, 'test snapshot update'); END;
  `);
  await assert.rejects(store.save(otherSnapshot), /test snapshot update/u);
  assert.deepEqual(readRawRuntimeState(dataDir), snapshot);
  database.exec("DROP TRIGGER reject_snapshot_update");
  await store.save(otherSnapshot);
  assert.deepEqual(readRawRuntimeState(dataDir), otherSnapshot);
  await store.save(snapshot);
  let writtenCodeUnits;
  const timing = {
    sync: (_name, operation) => operation(),
    writerPosted: () => value => { writtenCodeUnits = value.writtenCodeUnits; },
  };
  await store.save(structuredClone(snapshot), timing);
  assert.equal(writtenCodeUnits, 0);
  assert.deepEqual(await readRuntimeState(dataDir), snapshot);
});

test("large runtime snapshots retain completion pages when other fields change size", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-runtime-pages-"));
  const databaseFile = runtimeDatabasePath(dataDir);
  const store = new RuntimeStateStore({ dataDir });
  const database = new DatabaseSync(databaseFile);
  context.after(async () => {
    await store.close();
    database.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const history = { completions: [{ turnId: "one", finalAnswer: "я🦊".repeat(400_000) }] };
  const first = { turnEndNotifications: history, draft: "short" };
  await store.save(first);
  const raw = database.prepare("SELECT value_json FROM runtime_state WHERE key = 'main'");
  const firstBytes = Buffer.byteLength(raw.get().value_json);
  assert.deepEqual(JSON.parse(raw.get().value_json), first);
  assert.equal(database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy, 0);

  const second = { ...first, draft: "изменён 🦊" };
  await store.save(second);
  assert.notEqual(Buffer.byteLength(JSON.stringify(first)), Buffer.byteLength(JSON.stringify(second)));
  assert.equal(Buffer.byteLength(raw.get().value_json), firstBytes);
  assert.ok((await stat(`${databaseFile}-wal`)).size < firstBytes / 8);
  assert.deepEqual(JSON.parse(raw.get().value_json), second);

  const third = {
    turnEndNotifications: { completions: [{ turnId: "two", finalAnswer: "я🦊".repeat(430_000) }] },
    draft: second.draft,
  };
  await store.save(third);
  assert.ok(Buffer.byteLength(raw.get().value_json) > firstBytes);
  assert.deepEqual(await readRuntimeState(dataDir), third);
  assert.deepEqual(JSON.parse(raw.get().value_json), third);
});

test("corrupt runtime SQLite is preserved and replaced with a writable store", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-runtime-corrupt-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const databaseFile = runtimeDatabasePath(dataDir);
  await writeFile(databaseFile, "not a sqlite database", "utf8");

  const store = new RuntimeStateStore({ dataDir });
  const loaded = await store.load();
  assert.equal(loaded.value, null);
  assert.equal(loaded.recovered, true);
  await store.save({ sequence: 1 });
  assert.deepEqual(store.read(), { sequence: 1 });
  await store.close();

  assert.ok((await readdir(dataDir)).some((name) => name.startsWith("runtime.sqlite.corrupt-")));
  assert.deepEqual(await readRuntimeState(dataDir), { sequence: 1 });
});

test("runtime state writer retries SQLite contention without blocking the main event loop", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-runtime-contention-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new RuntimeStateStore({ dataDir });
  await store.save({ sequence: 0 });
  const blocker = new DatabaseSync(runtimeDatabasePath(dataDir));
  blocker.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;");
  let timerFired = false;
  const releaseLock = new Promise((resolve) => setTimeout(() => {
    timerFired = true;
    blocker.exec("COMMIT;");
    blocker.close();
    resolve();
  }, 150));

  let writerTiming;
  const timing = {
    ledger: {},
    sync: (_phase, operation) => operation(),
    writerPosted: () => (value) => { writerTiming = value; },
  };

  await Promise.all([
    store.save({ sequence: 1, payload: "x".repeat(1_000_000) }, timing),
    releaseLock,
  ]);

  assert.equal(timerFired, true);
  assert.equal(store.read().sequence, 1);
  assert.ok(writerTiming.sqliteAttempts > 1);
  assert.ok(writerTiming.sqliteContentionMs > 0);
  assert.ok(writerTiming.replyAt >= writerTiming.receivedAt);
  await store.close();
});

test("runtime state worker preserves JSON semantics for non-cloneable transient values", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-runtime-json-semantics-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new RuntimeStateStore({ dataDir });

  await store.save({ sequence: 1, transient: Promise.resolve("completed") });

  assert.deepEqual(store.read(), { sequence: 1, transient: {} });
  await store.close();
});

test("runtime state omits only exact ledger-owned message projections", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-runtime-ledger-projection-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const queued = messageCommandFixture({
    clientUserMessageId: "ledger-queued",
    itemId: "queued-item",
  });
  const pending = messageCommandFixture({
    clientUserMessageId: "ledger-pending",
    itemId: "pending-item",
  });
  const externalQueued = { id: "external-queued", clientUserMessageId: "external-queued" };
  const externalPending = { id: "external-pending", clientUserMessageId: "external-pending" };
  const externalReceipt = {
    clientUserMessageId: "external-receipt",
    fingerprint: "external-fingerprint",
    result: { accepted: true },
  };
  const store = new RuntimeStateStore({ dataDir });
  await store.saveDeferredIntake({ ...queued, destination: "queued" });
  await store.saveDeferredIntake({ ...pending, destination: "pending" });

  await store.save({
    marker: "preserved",
    pendingInputs: [pending.item, externalPending],
    queuedInputs: [queued.item, externalQueued],
    desktopMessageReceipts: [queued.receipt, pending.receipt, externalReceipt],
  });

  assert.deepEqual(readRawRuntimeState(dataDir), {
    marker: "preserved",
    pendingInputs: [externalPending],
    queuedInputs: [externalQueued],
    desktopMessageReceipts: [externalReceipt],
  });
  const restored = await readRuntimeState(dataDir);
  assert.deepEqual(new Set(restored.pendingInputs.map((item) => item.clientUserMessageId)), new Set([
    "external-pending",
    "ledger-pending",
  ]));
  assert.deepEqual(new Set(restored.queuedInputs.map((item) => item.clientUserMessageId)), new Set([
    "external-queued",
    "ledger-queued",
  ]));
  assert.deepEqual(new Set(restored.desktopMessageReceipts.map((receipt) => receipt.clientUserMessageId)), new Set([
    "external-receipt",
    "ledger-pending",
    "ledger-queued",
  ]));
  await store.close();
});

test("durable message intake survives full snapshots and same-id retries", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-runtime-intake-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const { item, receipt } = messageCommandFixture();
  const store = new RuntimeStateStore({ dataDir });
  await store.save({ pendingInputs: [], queuedInputs: [], desktopMessageReceipts: [] });
  const first = await store.saveDeferredIntake({ item, destination: "queued", receipt });
  const retry = await store.saveDeferredIntake({ item, destination: "queued", receipt });
  assert.equal(first.duplicate, false);
  assert.equal(retry.duplicate, true);
  assert.equal(store.messageCommands().length, 1);
  assert.throws(() => store.saveDeferredIntake({
    item,
    destination: "queued",
    receipt: { ...receipt, fingerprint: "changed-fingerprint" },
  }), (error) => error.code === "MESSAGE_RECEIPT_FINGERPRINT_MISMATCH");
  await store.save({ pendingInputs: [], queuedInputs: [], desktopMessageReceipts: [] });
  await store.close();

  const restored = new RuntimeStateStore({ dataDir });
  const loaded = await restored.load();
  const [restoredQueuedItem] = loaded.value.queuedInputs;
  const {
    occupancyKey: restoredOccupancyKey,
    occupancyBinding: restoredOccupancyBinding,
    queueOrder: restoredQueueOrder,
    ...restoredLegacyFields
  } = restoredQueuedItem;
  assert.deepEqual(restoredLegacyFields, item);
  assert.equal(restoredOccupancyBinding, "exact");
  assert.match(restoredOccupancyKey, /\0thread-1$/u);
  assert.equal(Number.isFinite(restoredQueueOrder), true);
  assert.equal(loaded.value.desktopMessageReceipts[0].clientUserMessageId, item.clientUserMessageId);
  assert.equal(loaded.value.desktopMessageReceipts[0].result.queued, true);
  await restored.save({
    activeRuns: [],
    pendingInputs: [],
    queuedInputs: [{ ...item, dispatchingAt: "2026-08-24T06:00:01.000Z" }],
    desktopMessageReceipts: [receipt],
  });
  assert.equal(restored.messageCommands()[0].state, "dispatching");
  await restored.save({
    activeRuns: [{
      id: "run-1",
      turnId: "turn-1",
      clientUserMessageId: item.clientUserMessageId,
      providerStart: {
        state: "accepted-awaiting-first-event",
        turnId: "turn-1",
      },
    }],
    pendingInputs: [],
    queuedInputs: [],
    desktopMessageReceipts: [{
      ...receipt,
      result: { accepted: true, runId: "run-1", turnId: "turn-1" },
    }],
  });
  assert.equal(restored.messageCommands()[0].state, "started");
  await restored.save({
    activeRuns: [],
    pendingInputs: [],
    queuedInputs: [],
    desktopMessageReceipts: [{
      ...receipt,
      result: { accepted: false, cancelled: true },
    }],
  });
  assert.deepEqual(readRawRuntimeState(dataDir), {
    activeRuns: [],
    pendingInputs: [],
    queuedInputs: [],
    desktopMessageReceipts: [],
  });
  await restored.close();

  const terminal = await readRuntimeState(dataDir);
  assert.deepEqual(terminal.pendingInputs, []);
  assert.deepEqual(terminal.queuedInputs, []);
  assert.equal(terminal.desktopMessageReceipts[0].result.cancelled, true);
});

test("message intake commits while a full runtime snapshot is blocked", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-runtime-intake-load-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new RuntimeStateStore({ dataDir });
  const releaseRuntimeLock = holdRuntimeWriteLock(dataDir);
  const fullSave = store.save({ sequence: 1, payload: "x".repeat(1_000_000) });
  const { item, receipt } = messageCommandFixture({ clientUserMessageId: "load-message" });

  let intakeOutcome;
  try {
    intakeOutcome = await Promise.race([
      store.saveDeferredIntake({ item, destination: "queued", receipt }).then(() => "committed"),
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 250)),
    ]);
  } finally {
    releaseRuntimeLock();
  }

  assert.equal(intakeOutcome, "committed");
  await fullSave;
  await store.close();
});

test("legacy deferred intake is dual-read and migrated into the command ledger", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-runtime-intake-legacy-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const { item, receipt } = messageCommandFixture({ clientUserMessageId: "legacy-message" });
  const database = new DatabaseSync(runtimeDatabasePath(dataDir));
  configureRuntimeDatabase(database);
  database.prepare(`
    INSERT INTO runtime_deferred_intake (
      id, destination, item_json, receipt_json, created_at, updated_at
    ) VALUES (?, 'queued', ?, ?, ?, ?)
  `).run(item.id, JSON.stringify(item), JSON.stringify(receipt), item.createdAt, item.createdAt);
  database.close();

  const store = new RuntimeStateStore({ dataDir });
  const loaded = await store.load();
  const [migratedItem] = loaded.value.queuedInputs;
  const { occupancyKey, occupancyBinding, queueOrder, ...legacyFields } = migratedItem;
  assert.deepEqual(legacyFields, item);
  assert.equal(occupancyBinding, "exact");
  assert.match(occupancyKey, /\0thread-1$/u);
  assert.equal(queueOrder, Date.parse(item.createdAt));
  assert.equal(store.messageCommands()[0].clientUserMessageId, "legacy-message");
  await store.save({ pendingInputs: [], queuedInputs: [], desktopMessageReceipts: [] });
  await store.close();

  const [restoredItem] = (await readRuntimeState(dataDir)).queuedInputs;
  assert.deepEqual(restoredItem, migratedItem);
});

test("exact dispatch is durable independently of the global snapshot and refuses a conflicting writer", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-dispatch-"));
  const { messageCommandLedgerPath } = await import("../../../src/infrastructure/persistence/message-command-ledger-store.mjs");
  const command = messageCommandFixture({ item: { temporaryFiles: ["original-attachment"] } });
  const other = messageCommandFixture({
    clientUserMessageId: "independent-command",
    itemId: "other-item",
    item: { threadId: "other-thread" },
  });
  const store = new RuntimeStateStore({ dataDir });
  let reopened;
  context.after(async () => {
    await store.close();
    await reopened?.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await store.save({ marker: "prior snapshot" });
  for (const input of [command, other]) await store.saveDeferredIntake({ ...input, destination: "queued" });
  const otherBefore = store.messageCommand(other.item.clientUserMessageId);
  const item = {
    ...command.item,
    dispatchingAt: "2026-08-24T06:00:04.000Z",
    deliveryTarget: { provider: "codex", threadId: "next-thread", streamId: "next-stream" },
  };
  const conflict = { code: "ERR_DEFERRED_DISPATCH_CONFLICT" };
  assert.throws(() => store.reserveDeferredDispatch({ ...item, threadId: "foreign-thread" }, command.receipt), conflict);
  assert.throws(() => store.reserveDeferredDispatch(item, {
    ...command.receipt, result: { ...command.receipt.result, providerAccepted: true },
  }), conflict);
  assert.throws(() => store.reserveDeferredDispatch({ ...item, manualPaused: true }, command.receipt), conflict);
  assert.equal(store.reserveDeferredDispatch({ ...item, clientUserMessageId: "legacy" }, null), false);

  const blocker = new DatabaseSync(messageCommandLedgerPath(dataDir));
  try {
    blocker.exec("BEGIN IMMEDIATE");
    assert.throws(() => store.reserveDeferredDispatch(item, command.receipt), /database is locked/u);
    assert.equal(store.messageCommand(item.clientUserMessageId).state, "queued");
  } finally {
    blocker.close();
  }

  const run = {
    id: "exact-run", provider: "codex", threadId: item.threadId, status: "running",
    clientUserMessageId: item.clientUserMessageId,
  };
  const releaseSnapshot = holdRuntimeWriteLock(dataDir);
  const snapshot = store.save({ marker: "next snapshot", payload: "x".repeat(1_000_000) });
  try {
    assert.equal(store.reserveDeferredDispatch(item, command.receipt), true);
    assert.equal(readRawRuntimeState(dataDir).marker, "prior snapshot");
    assert.deepEqual(store.messageCommand(other.item.clientUserMessageId), otherBefore);
    assert.throws(() => store.reserveDeferredDispatch(item, command.receipt), conflict);
    assert.equal(store.checkpointDeferredRun({ ...run }), false, "direct provider launch uses its existing fence");
    item.dispatchingRunId = run.id;
    assert.throws(() => store.checkpointDeferredRun({ ...run, threadId: "another-thread" }, item), conflict);
    assert.equal(store.checkpointDeferredRun(run, item), true);
    assert.equal(store.read().activeRuns[0].id, run.id);
    markProviderTurnRequested(run);
    assert.equal(store.checkpointDeferredRun(run), true);
    assert.equal(store.read().activeRuns[0].providerStart.state, "requesting");
  } finally {
    releaseSnapshot();
    await snapshot;
  }
  await store.close();

  reopened = new RuntimeStateStore({ dataDir });
  const restored = await reopened.load();
  const row = reopened.messageCommand(item.clientUserMessageId);
  const restoredItem = restored.value.queuedInputs.find(entry => entry.id === item.id);
  assert.equal(row.state, "dispatching");
  assert.equal(restoredItem.dispatchingAt, item.dispatchingAt);
  assert.deepEqual(restoredItem.deliveryTarget, item.deliveryTarget);
  assert.deepEqual(restoredItem.temporaryFiles, item.temporaryFiles);
  assert.equal(restoredItem.clientUserMessageId, item.clientUserMessageId);
  assert.equal(restoredItem.dispatchingRunId, run.id);
  assert.deepEqual(restored.value.activeRuns, [run]);
  const acceptedRun = {
    ...run, turnId: "provider-turn",
    providerStart: { ...run.providerStart, state: "accepted-awaiting-first-event", turnId: "provider-turn" },
  };
  await reopened.save({ activeRuns: [acceptedRun] });
  assert.deepEqual(reopened.read().activeRuns, [acceptedRun]);
  assert.equal(reopened.messageCommand(item.clientUserMessageId).state, "started");
  const final = {
    ...command.receipt, result: { accepted: true, steered: true, turnId: "provider-turn" },
  };
  await reopened.save({ activeRuns: [], desktopMessageReceipts: [final] });
  assert.deepEqual(reopened.read().activeRuns, []);
});

test("runtime snapshot retries an actual command-ledger writer lock and persists the next snapshot", async t => {
  const { messageCommandLedgerPath } = await import("../../../src/infrastructure/persistence/message-command-ledger-store.mjs");
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-state-ledger-lock-"));
  const store = new RuntimeStateStore({ dataDir });
  const server = createServer((_request, response) => response.end("ready"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const input = messageCommandFixture();
  await store.saveDeferredIntake({ ...input, destination: "queued" });
  const blocker = new DatabaseSync(messageCommandLedgerPath(dataDir));
  blocker.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;");
  let locked = true;
  t.after(async () => {
    if (locked) blocker.exec("ROLLBACK");
    blocker.close();
    await new Promise(resolve => server.close(resolve));
    await store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const first = store.save({ sequence: 1, queuedInputs: [input.item] });
  const next = store.save({ sequence: 2, queuedInputs: [input.item] });
  let firstSettled = false;
  void first.then(() => { firstSettled = true; }, () => { firstSettled = true; });
  const live = await fetch("http://127.0.0.1:" + server.address().port);
  assert.equal(await live.text(), "ready");
  assert.equal(firstSettled, false);
  blocker.exec("COMMIT");
  locked = false;
  await Promise.all([first, next]);
  assert.equal(store.read().sequence, 2);
  assert.equal(store.messageCommand(input.item.clientUserMessageId).state, "queued");
});
