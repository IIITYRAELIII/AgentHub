import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  MessageCommandLedgerStore,
  messageCommandLedgerPath,
} from "../../../src/infrastructure/persistence/message-command-ledger-store.mjs";
import { messageCommandFixture } from "../../fixtures/message-command-ledger.mjs";

function accept(store, sequence) {
  const command = messageCommandFixture({
    clientUserMessageId: `message-${sequence}`,
    itemId: `deferred-${sequence}`,
    fingerprint: `fingerprint-${sequence}`,
  });
  return { ...command, accepted: store.accept({ ...command, destination: "queued" }) };
}

test("addressed and batch receipts skip dispatch payloads and retain legacy item fallbacks", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-receipt-columns-"));
  const store = new MessageCommandLedgerStore({ dataDir });
  const writer = new DatabaseSync(messageCommandLedgerPath(dataDir));
  t.after(async () => { writer.close(); store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const { item, receipt } = accept(store, "legacy");
  const dispatch = JSON.stringify({ history: "x".repeat(512 * 1024) });
  writer.prepare(`UPDATE message_commands SET dispatch_run_json = ?, receipt_json = NULL,
    item_json = ? WHERE client_user_message_id = ?`).run(
    dispatch, JSON.stringify({ ...item, paused: true }), receipt.clientUserMessageId,
  );
  // Count decoded bytes for the large field on the receipt paths only.
  const parse = JSON.parse;
  let dispatchBytes = 0;
  t.mock.method(JSON, "parse", (value, ...args) => {
    if (value === dispatch) dispatchBytes += Buffer.byteLength(value);
    return parse(value, ...args);
  });
  const single = store.projectReceipt(receipt);
  assert.deepEqual(store.projectReceipts([receipt]), [single]);
  assert.equal(single.threadId, item.threadId);
  assert.equal(single.createdAt, item.createdAt);
  assert.equal(single.result.paused, true);
  assert.equal(dispatchBytes, 0);
  assert.deepEqual(store.get(receipt.clientUserMessageId).dispatchRun, parse(dispatch));
});

test("a repeated started snapshot preserves the revision and the receipt cache until actual changes", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-started-snapshot-"));
  let now = 100;
  const store = new MessageCommandLedgerStore({ dataDir, now: () => now });
  const reader = new MessageCommandLedgerStore({ dataDir, readOnly: true });
  t.after(async () => { reader.close(); store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const { item, receipt } = accept(store, "running");
  const id = item.clientUserMessageId;
  const run = { ...item, turnId: "turn", providerStart: { state: "observed", turnId: "turn" } };
  const snapshot = { activeRuns: [run] };
  assert.deepEqual(store.projectSnapshot(snapshot), { scanned: 1, changed: 1 });
  const started = reader.get(id);
  assert.equal(started.state, "started");
  const local = store.revision;
  const external = reader.revision;
  now++;
  assert.deepEqual(store.projectSnapshot(snapshot), { scanned: 1, changed: 0 });
  assert.equal(store.revision, local);
  assert.equal(reader.revision, external);
  assert.deepEqual(reader.get(id), started);

  const corrected = { ...receipt, result: { accepted: true, displayText: "corrected" } };
  snapshot.desktopMessageReceipts = [corrected];
  assert.equal(store.projectSnapshot(snapshot).changed, 1);
  assert.deepEqual(reader.get(id).receipt, corrected);
  assert.equal(reader.get(id).revision, started.revision + 1);
  assert.equal(store.projectSnapshot(snapshot).changed, 0);
  run.taskTitle = "new title";
  run.streamId = "other-stream";
  assert.equal(store.projectSnapshot(snapshot).changed, 0);
  delete run.streamId;
  assert.equal(store.projectSnapshot(snapshot).changed, 1);
  const updated = reader.get(id);
  assert.equal(updated.item.taskTitle, run.taskTitle);
  assert.equal(updated.updatedAtMs, now);
  assert.equal(store.projectSnapshot(snapshot).changed, 0);
  const reopened = new MessageCommandLedgerStore({ dataDir });
  try {
    assert.deepEqual(reopened.get(id), updated);
    assert.equal(reopened.projectSnapshot(snapshot).changed, 0);
    const cancelled = { ...corrected, result: { cancelled: true } };
    assert.equal(reopened.projectSnapshot({ desktopMessageReceipts: [cancelled] }).changed, 1);
    assert.equal(store.projectSnapshot(snapshot).scanned, 0);
    assert.equal(store.get(id).state, "cancelled");
  } finally { reopened.close(); }
});

test("unchanged projections reuse SQLite reads without retaining caller data or stale ownership", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-receipt-reuse-"));
  const store = new MessageCommandLedgerStore({ dataDir });
  const external = new MessageCommandLedgerStore({ dataDir });
  t.after(async () => { external.close(); store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const first = accept(store, "one");
  const other = messageCommandFixture({ clientUserMessageId: "message-two" }).receipt;
  const receipts = [first.receipt, other, first.receipt];
  const raw = { desktopMessageReceipts: receipts };
  const prepare = DatabaseSync.prototype.prepare;
  let reads = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    if (/FROM message_commands WHERE client_user_message_id|JOIN message_commands ON/u.test(sql)) reads++;
    return prepare.call(this, sql);
  });
  const initial = store.projectReceipts(receipts);
  initial[0].result.cancelled = true;
  assert.deepEqual(store.withoutOwnedProjections(raw).desktopMessageReceipts, [other]);
  const firstReads = reads;
  assert.ok(firstReads > 0);
  const fallback = { ...other, result: { fresh: true } };
  const next = store.projectReceipts([first.receipt, fallback, first.receipt]);
  assert.notEqual(next[0].result.cancelled, true);
  assert.notEqual(next[0].result, next[2].result);
  assert.equal(next[1], fallback);
  assert.deepEqual(store.withoutOwnedProjections(raw).desktopMessageReceipts, [other]);
  assert.equal(reads, firstReads);
  const second = accept(external, "two");
  assert.deepEqual(store.withoutOwnedProjections(raw).desktopMessageReceipts, []);
  assert.deepEqual(store.projectReceipts(receipts)[1], store.projectReceipt(second.receipt));
  store.cancelQueuedInput(first.item);
  assert.equal(store.projectReceipts(receipts)[0].result.cancelled, true);
  const reversed = [second.receipt, first.receipt, second.receipt];
  assert.deepEqual(store.projectReceipts(reversed), reversed.map(row => store.projectReceipt(row)));
});

test("rolled-back projections cannot survive as committed receipt or ownership batches", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-rollback-projection-"));
  const store = new MessageCommandLedgerStore({ dataDir });
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const { receipt } = accept(store, "transaction");
  const prepare = DatabaseSync.prototype.prepare;
  let connection;
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    connection = this;
    return prepare.call(this, sql);
  });
  const raw = { desktopMessageReceipts: [receipt] };
  const expected = store.projectReceipt(receipt);
  connection.exec("BEGIN IMMEDIATE");
  try {
    connection.prepare("DELETE FROM message_commands WHERE client_user_message_id = ?").run(receipt.clientUserMessageId);
    assert.equal(store.projectReceipts([receipt])[0], receipt);
    assert.equal(store.withoutOwnedProjections(raw), raw);
  } finally {
    connection.exec("ROLLBACK");
  }
  assert.deepEqual(store.projectReceipts([receipt]), [expected]);
  assert.deepEqual(store.withoutOwnedProjections(raw).desktopMessageReceipts, []);
});

test("batch receipt projection preserves order, runtime fallback and canonical updates", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-batch-receipts-"));
  const store = new MessageCommandLedgerStore({ dataDir });
  const external = new MessageCommandLedgerStore({ dataDir });
  t.after(async () => { external.close(); store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const first = accept(store, "one");
  const second = accept(store, "two");
  const runtimeOnly = messageCommandFixture({ clientUserMessageId: "runtime-only" }).receipt;
  const inputs = [second.receipt, runtimeOnly, first.receipt, second.receipt];

  assert.deepEqual(store.projectReceipts([]), []);
  const before = store.projectReceipts(inputs);
  assert.deepEqual(before, inputs.map(receipt => store.projectReceipt(receipt)));
  assert.equal(before[1], runtimeOnly);
  assert.notEqual(before[0].result, before[3].result);

  external.cancelQueuedInput(second.item);
  const after = store.projectReceipts(inputs);
  assert.deepEqual(after, inputs.map(receipt => store.projectReceipt(receipt)));
  assert.equal(after[0].result.cancelled, true);
  assert.equal(after[3].result.cancelled, true);
  assert.deepEqual(after.slice(1, 3), before.slice(1, 3));

  const exactInputs = [accept(store, "shared\0one").receipt, accept(store, "shared\0two").receipt];
  const exact = store.projectReceipts(exactInputs);
  assert.deepEqual(exact, exactInputs.map(receipt => store.projectReceipt(receipt)));
  assert.deepEqual(exact.map(receipt => receipt.fingerprint), exactInputs.map(receipt => receipt.fingerprint));
});

test("a reopened SQLite ledger reserves dispatch using the full stored occupancy key", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-occupancy-key-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const command = messageCommandFixture({ item: { streamId: "stream-Ю", threadId: "thread-🧪" } });
  const expectedKey = "stream\0stream-Ю\0codex\0thread-🧪";
  const { item } = command;
  const writer = new MessageCommandLedgerStore({ dataDir });
  try {
    writer.accept({ ...command, destination: "queued" });
  } finally { writer.close(); }

  const store = new MessageCommandLedgerStore({ dataDir });
  try {
    const dispatch = { ...item, dispatchingAt: item.createdAt };
    assert.throws(() => store.reserveDispatch({ ...dispatch, threadId: "foreign-thread" }), {
      code: "ERR_DEFERRED_DISPATCH_CONFLICT",
    });
    assert.equal(store.get(item.clientUserMessageId).state, "queued");
    assert.equal(store.reserveDispatch(dispatch), true);
    const [active] = store.activeRecords();
    assert.equal(active.occupancyKey, expectedKey);
    assert.equal(active.item.occupancyKey, expectedKey);
    assert.equal(active.state, "dispatching");

    const observer = new DatabaseSync(messageCommandLedgerPath(dataDir), { readOnly: true });
    try {
      const row = observer.prepare(`
        SELECT typeof(occupancy_key) AS storage, CAST(occupancy_key AS BLOB) AS bytes
        FROM message_commands WHERE client_user_message_id = ?
      `).get(item.clientUserMessageId);
      assert.equal(row.storage, "text");
      assert.deepEqual(Buffer.from(row.bytes), Buffer.from(expectedKey));
    } finally { observer.close(); }
  } finally { store.close(); }
});

test("recovery CAS rejects a competing immutable receipt retained only in the terminal archive", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-archived-command-claim-"));
  const store = new MessageCommandLedgerStore({ dataDir, terminalHotLimit: 0 });
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const binding = { provider: "codex", threadId: "thread-1", turnId: "shared-turn" };
  const original = accept(store, "original");
  const originalId = original.item.clientUserMessageId;
  const competing = messageCommandFixture({ clientUserMessageId: "archived-claim", itemId: "different-item",
    receipt: { result: { ...binding, providerAccepted: true } } });
  const competingId = competing.item.clientUserMessageId;
  store.accept({ ...competing, destination: "queued" });
  store.transition({ clientUserMessageId: competingId, state: "started", result: { ...binding, providerAccepted: true } });
  store.transition({ clientUserMessageId: competingId, state: "cancelled", result: { cancelled: true } });
  assert.equal(store.get(competingId).receipt, null);
  assert.equal(store.get(competingId).result.providerAccepted, undefined);
  const disk = new DatabaseSync(messageCommandLedgerPath(dataDir), { readOnly: true });
  try {
    const row = disk.prepare("SELECT receipt_json FROM message_command_terminal_archive WHERE client_user_message_id = ?")
      .get(competingId);
    assert.deepEqual(JSON.parse(row.receipt_json), competing.receipt);
  } finally {
    disk.close();
  }
  const started = store.transition({ clientUserMessageId: originalId, state: "started", result: binding }).record;
  const transition = { clientUserMessageId: originalId, state: "completed", expectedStates: ["started"],
    expectedRevision: started.revision, requireUniqueProviderAcceptance: true };
  assert.equal(store.transition({ ...transition, result: { ...binding, terminalRevision: 1 } }).conflict, true);
  assert.deepEqual(store.get(originalId), started);
  assert.equal(store.transition({ ...transition, result: { ...binding, turnId: "other-turn", terminalRevision: 1 } }).changed, true);
});

test("steer reservation can refine a provisional lane only within the known binding", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-steer-provisional-"));
  const store = new MessageCommandLedgerStore({ dataDir });
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const { item, receipt } = messageCommandFixture({});
  item.streamId = "original-stream";
  item.projectRoot = dataDir;
  item.threadId = null;
  const original = store.accept({ item, receipt, destination: "queued" }).record;
  assert.equal(original.occupancyBinding, "provisional");
  const bound = { ...item, threadId: "bound-thread", manualAction: "steer" };
  for (const binding of [
    { streamId: "foreign-stream" },
    { streamId: null },
    { provider: "claude" },
    { projectRoot: path.join(dataDir, "foreign") },
  ]) {
    assert.throws(() => store.reserveSteer({ ...bound, ...binding }), { code: "ERR_DEFERRED_STEER_CONFLICT" });
    assert.deepEqual(store.get(item.clientUserMessageId), original);
  }
  assert.equal(store.reserveSteer(bound), true);
  const record = store.get(item.clientUserMessageId);
  assert.equal(record.occupancyBinding, "exact");
  assert.equal(record.item.streamId, "original-stream");
  assert.equal(record.item.threadId, "bound-thread");
  assert.equal(record.item.manualAction, "steer");
  assert.equal(record.revision, original.revision + 1);
});

for (const encoding of ["UTF-16le", "UTF-16be"]) {
  test(`multi-ID snapshot applies cancellation to the exact command in ${encoding}`, async t => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-command-encoding-"));
    const db = new DatabaseSync(messageCommandLedgerPath(dataDir));
    db.exec(`PRAGMA encoding='${encoding}'; CREATE TABLE seed (id INTEGER)`);
    db.close();
    const store = new MessageCommandLedgerStore({ dataDir });
    t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
    const { receipt } = accept(store, "отмена-🌍");
    const snapshot = {
      desktopMessageReceipts: [{ ...receipt, result: { cancelled: true } }],
      activeRuns: [{ clientUserMessageId: "retired" }],
    };
    assert.deepEqual(store.projectSnapshot(snapshot), { scanned: 1, changed: 1 });
    assert.equal(store.get(receipt.clientUserMessageId).state, "cancelled");
    assert.equal(store.projectSnapshot(snapshot).changed, 0);
  });
}

test("snapshot prefilter rechecks active IDs across connections and skips unrelated commands", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-active-ids-"));
  const store = new MessageCommandLedgerStore({ dataDir });
  const writer = new MessageCommandLedgerStore({ dataDir });
  t.after(async () => { writer.close(); store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const unrelated = accept(writer, "other");
  const latest = accept(writer, "точный-🌍");
  const activeRuns = Array.from({ length: 546 }, (_, i) => ({ clientUserMessageId: String(i) }));
  const snapshot = { activeRuns, queuedInputs: [{ ...latest.item, paused: true }] };
  const timing = {};
  assert.equal(store.projectSnapshot(snapshot, timing).scanned, 1);
  assert.equal(timing.evidenceIds, 547);
  assert.equal(store.get(latest.item.clientUserMessageId).item.paused, true);
  writer.cancelQueuedInput(latest.item);
  assert.equal(store.projectSnapshot(snapshot).scanned, 0);
  assert.equal(store.get(unrelated.item.clientUserMessageId).state, "queued");
});

test("snapshot writes project active commands and compact terminal tombstone references", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub583-ledger-snapshot-"));
  const store = new MessageCommandLedgerStore({ dataDir, terminalHotLimit: 0, terminalArchiveLimit: 0 });
  context.after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const terminal = accept(store, "terminal");
  store.cancelQueuedInput(terminal.item);
  const terminalRecord = store.get(terminal.item.clientUserMessageId);
  assert.equal(terminalRecord.item, null);
  const active = accept(store, "active");
  const legacy = messageCommandFixture({ clientUserMessageId: "legacy-without-ledger" });
  const raw = {
    pendingInputs: [legacy.item],
    queuedInputs: [terminal.item, active.item],
    desktopMessageReceipts: [terminal.receipt, active.receipt, legacy.receipt],
  };
  assert.deepEqual(store.projectSnapshot(raw), { scanned: 1, changed: 1 });
  assert.deepEqual(store.get(terminal.item.clientUserMessageId), terminalRecord);
  const compacted = store.withoutOwnedProjections(raw);
  assert.deepEqual(compacted.pendingInputs, [legacy.item]);
  assert.deepEqual(compacted.queuedInputs, []);
  assert.deepEqual(compacted.desktopMessageReceipts, [legacy.receipt]);
});

test("addressed cancellation preserves foreign, accepted and unknown guards through terminal retention", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub422-cancel-retention-"));
  const store = new MessageCommandLedgerStore({ dataDir, terminalHotLimit: 0, terminalArchiveLimit: 0 });
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const original = accept(store, "original");
  assert.equal(store.deferredInputForCancellation({ id: original.item.id }).clientUserMessageId,
    original.item.clientUserMessageId);
  assert.equal(store.deferredInputForCancellation({ id: "foreign", clientUserMessageId: original.item.clientUserMessageId }), null);
  assert.equal(store.deferredInputForCancellation({ id: original.item.id, clientUserMessageId: "foreign" }), null);
  store.cancelQueuedInput(original.item);
  assert.equal(store.get(original.item.clientUserMessageId).item, null);
  const compacted = store.projectReceipt({ clientUserMessageId: original.item.clientUserMessageId });
  assert.equal(compacted.result.cancelled, true);
  assert.equal(compacted.result.queued, false);
  const exact = store.deferredInputForCancellation({ id: original.item.id, clientUserMessageId: original.item.clientUserMessageId });
  assert.equal(store.cancelQueuedInput(exact).duplicate, true);
  assert.equal(store.accept({ ...original, destination: "queued" }).retryResult.cancelled, true);
  const sameItemA = messageCommandFixture({ clientUserMessageId: "ambiguous-a", itemId: "shared-item-id" });
  const sameItemB = messageCommandFixture({ clientUserMessageId: "ambiguous-b", itemId: "shared-item-id" });
  store.accept({ ...sameItemA, destination: "queued" });
  store.accept({ ...sameItemB, destination: "queued" });
  assert.equal(store.deferredInputForCancellation({ id: "shared-item-id" }), null);
  assert.equal(store.deferredInputForCancellation({ id: "shared-item-id", clientUserMessageId: "ambiguous-a" })
    .clientUserMessageId, "ambiguous-a");
  for (const state of ["dispatching", "started", "unknown"]) {
    const command = accept(store, state);
    store.transition({ clientUserMessageId: command.item.clientUserMessageId, expectedStates: ["queued"], state });
    assert.throws(() => store.cancelQueuedInput(command.item), { code: "ERR_DEFERRED_CANCEL_UNCONFIRMED" });
    assert.equal(store.get(command.item.clientUserMessageId).state, state);
  }
  const accepted = messageCommandFixture({ clientUserMessageId: "provider-accepted", itemId: "provider-item",
    receipt: { result: { providerAccepted: true } } });
  store.accept({ ...accepted, destination: "queued" });
  assert.throws(() => store.cancelQueuedInput(accepted.item), { code: "ERR_DEFERRED_CANCEL_UNCONFIRMED" });
});

test("only a persisted undelivered same-Stream intent may move an exact occupancy binding", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-stream-rekey-"));
  const store = new MessageCommandLedgerStore({ dataDir });
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const destination = { streamId: "stream", provider: "codex", threadId: "thread-B" };
  const cases = ["queued", "dispatching", "legacy", "foreign-stream", "foreign-item", "foreign-client",
    "wrong-expected", "uncaptured", "paused", "unknown", "unconfirmed", "accepted", "terminal", "wrong-attempt"];
  for (const scenario of cases) {
    const command = messageCommandFixture({ clientUserMessageId: scenario, itemId: `item-${scenario}`,
      item: { streamId: "stream", threadId: "thread-A", followUpMode: "steer", deliveryTarget: destination,
        ...(["dispatching", "wrong-attempt"].includes(scenario) ? { dispatchingAt: "attempt-1" } : {}),
        ...(scenario === "legacy" ? { followUpMode: undefined } : {}),
        ...(scenario === "uncaptured" ? { deliveryTarget: undefined } : {}),
        ...(scenario === "paused" ? { manualPaused: true } : {}),
        ...(scenario === "unconfirmed" ? { lastErrorCode: "ERR_PROVIDER_STEER_UNCONFIRMED" } : {}),
      },
      ...(scenario === "accepted" ? { receipt: { result: { providerAccepted: true, turnId: "old-turn" } } } : {}),
    });
    const original = store.accept({ ...command, destination: "queued" }).record;
    let before = original;
    if (["dispatching", "wrong-attempt", "unknown", "terminal"].includes(scenario)) {
      const state = scenario === "terminal" ? "cancelled" : scenario === "unknown" ? "unknown" : "dispatching";
      before = store.transition({ clientUserMessageId: scenario, expectedStates: ["queued"], state }).record;
    }
    const target = { ...before.item, ...destination,
      ...(scenario === "foreign-stream" ? { streamId: "another" } : {}),
      ...(scenario === "foreign-item" ? { id: "another" } : {}),
      ...(scenario === "foreign-client" ? { clientUserMessageId: "another" } : {}),
      ...(scenario === "wrong-attempt" ? { dispatchingAt: "attempt-2" } : {}),
    };
    const result = store.rekeyOccupancy({ clientUserMessageId: scenario, target,
      expectedOccupancyKey: scenario === "wrong-expected" ? "another" : before.occupancyKey });
    const allowed = ["queued", "dispatching"].includes(scenario);
    assert.equal(result.changed, allowed, scenario); assert.equal(result.conflict, !allowed, scenario);
    assert.deepEqual(result.record.receipt, before.receipt, scenario);
    assert.equal(result.record.queueOrder, before.queueOrder, scenario);
    assert.equal(result.record.acceptedAtMs, before.acceptedAtMs, scenario);
    assert.equal(result.record.fingerprint, before.fingerprint, scenario);
    assert.equal(result.record.revision, before.revision + Number(allowed), scenario);
    assert.equal(result.record.item.threadId, allowed ? "thread-B" : "thread-A", scenario);
  }
});

test("A10 crash boundary restores durable queue over an older runtime snapshot", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-message-ledger-a10-"));
  let store = new MessageCommandLedgerStore({ dataDir });
  context.after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const command = messageCommandFixture({
    clientUserMessageId: "a10-after-ledger-before-snapshot",
    itemId: "a10-queued-item",
    fingerprint: "a10-fingerprint",
  });
  store.accept({ ...command, destination: "queued" });
  store.close();

  store = new MessageCommandLedgerStore({ dataDir });
  const restored = store.overlay({ queuedInputs: [], desktopMessageReceipts: [] });
  assert.deepEqual(restored.queuedInputs.map((item) => item.id), ["a10-queued-item"]);
  assert.equal(restored.desktopMessageReceipts.length, 1);
  assert.equal(store.get(command.item.clientUserMessageId).state, "queued");
});

test("message command projection scans only bounded active rows", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-message-ledger-active-"));
  const store = new MessageCommandLedgerStore({ dataDir, maxActiveCommands: 2 });
  context.after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const first = accept(store, 1);
  const second = accept(store, 2);

  store.transition({
    clientUserMessageId: first.item.clientUserMessageId,
    expectedStates: ["queued"],
    state: "completed",
    result: { accepted: true, completed: true },
  });
  const projection = store.projectSnapshot({
    queuedInputs: [second.item],
    desktopMessageReceipts: [second.receipt],
  });

  assert.deepEqual(projection, { scanned: 1, changed: 1 });
  assert.equal(store.retentionStats().active, 1);
  assert.throws(() => {
    accept(store, 3);
    accept(store, 4);
  }, (error) => error.code === "MESSAGE_COMMAND_CAPACITY_EXHAUSTED");
});

test("message command projection preserves intent and exposes queue-forcing states", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-message-ledger-projection-intent-"));
  const store = new MessageCommandLedgerStore({ dataDir });
  context.after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const command = messageCommandFixture({
    clientUserMessageId: "message-projection-intent",
    fingerprint: "fingerprint-projection-intent",
    item: { clientProjectionIntent: "conversation" },
    receipt: { result: { accepted: false, pending: true, clientProjectionIntent: "conversation" } },
  });
  store.accept({ ...command, destination: "queued" });

  store.projectSnapshot({
    pendingInputs: [command.item],
    desktopMessageReceipts: [command.receipt],
  });
  let overlay = store.overlay({});
  assert.equal(overlay.pendingInputs[0].clientProjectionIntent, "conversation");
  assert.equal(overlay.desktopMessageReceipts[0].result.clientProjectionIntent, "conversation");
  assert.equal(overlay.desktopMessageReceipts[0].result.attentionRequired, true);

  store.projectSnapshot({
    queuedInputs: [{ ...command.item, paused: true }],
    desktopMessageReceipts: [command.receipt],
  });
  overlay = store.overlay({});
  assert.equal(overlay.queuedInputs[0].clientProjectionIntent, "conversation");
  assert.equal(overlay.desktopMessageReceipts[0].result.paused, true);
});

test("receipt-only legacy commands migrate to terminal tombstones", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-message-ledger-legacy-receipt-"));
  const store = new MessageCommandLedgerStore({ dataDir, maxActiveCommands: 1 });
  context.after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const command = messageCommandFixture({
    clientUserMessageId: "legacy-dispatching",
    fingerprint: "legacy-dispatching-fingerprint",
    receipt: {
      result: {
        accepted: true,
        deferred: true,
        queued: true,
        dispatching: true,
        runId: "legacy-run",
        turnId: "legacy-turn",
      },
    },
  });

  assert.equal(store.migrateLegacy({ desktopMessageReceipts: [command.receipt] }), 1);
  assert.equal(store.activeCount(), 0);
  assert.equal(store.get(command.item.clientUserMessageId).state, "completed");
  const retry = store.accept({ ...command, destination: "queued" });
  assert.equal(retry.duplicate, true);
  assert.equal(retry.retryResult.completed, true);
  assert.equal(store.activeCount(), 0);
});

test("startup repairs active legacy rows without payload and preserves real queue items", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-message-ledger-orphan-repair-"));
  let store = new MessageCommandLedgerStore({ dataDir, maxActiveCommands: 2 });
  context.after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const live = accept(store, "live");
  store.close();

  const database = new DatabaseSync(messageCommandLedgerPath(dataDir));
  database.prepare(`
    INSERT INTO message_commands (
      client_user_message_id, fingerprint, state, destination,
      item_json, receipt_json, result_json, accepted_at_ms, updated_at_ms, revision
    ) VALUES (?, ?, 'dispatching', 'queued', NULL, ?, ?, ?, ?, 1)
  `).run(
    "legacy-orphan",
    "legacy-orphan-fingerprint",
    JSON.stringify({
      clientUserMessageId: "legacy-orphan",
      fingerprint: "legacy-orphan-fingerprint",
      result: { accepted: true, dispatching: true, runId: "old-run", turnId: "old-turn" },
    }),
    JSON.stringify({ accepted: true, dispatching: true, runId: "old-run", turnId: "old-turn" }),
    Date.parse("2026-08-08T12:00:00.000Z"),
    Date.parse("2026-08-08T12:00:00.000Z"),
  );
  database.close();

  store = new MessageCommandLedgerStore({ dataDir, maxActiveCommands: 2 });
  assert.equal(store.get("legacy-orphan").state, "completed");
  assert.equal(store.get("legacy-orphan").result.completed, true);
  assert.equal(store.get(live.item.clientUserMessageId).state, "queued");
  assert.equal(store.activeCount(), 1);
  assert.doesNotThrow(() => accept(store, "after-repair"));
});

test("terminal time repair on an existing database preserves oldest-first batches", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-message-ledger-terminal-time-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const options = { dataDir, now: () => 100, terminalArchiveBatch: 2 };
  const initial = new MessageCommandLedgerStore(options);
  const active = accept(initial, "unrelated-active").item.clientUserMessageId;
  initial.close();
  const database = new DatabaseSync(messageCommandLedgerPath(dataDir));
  try {
    database.exec("DROP INDEX IF EXISTS message_commands_missing_terminal_time_idx");
    const insert = database.prepare(`
      INSERT INTO message_commands (client_user_message_id, state, accepted_at_ms, updated_at_ms)
      VALUES (?, ?, 1, ?)
    `);
    insert.run("older-z", "cancelled", 4);
    insert.run("same-time-b", "failed", 5);
    insert.run("same-time-a", "completed", 5);

    new MessageCommandLedgerStore(options).close();
    const read = database.prepare("SELECT terminal_at_ms FROM message_commands WHERE client_user_message_id = ?");
    assert.equal(read.get("older-z").terminal_at_ms, 4);
    assert.equal(read.get("same-time-a").terminal_at_ms, 5);
    assert.equal(read.get("same-time-b").terminal_at_ms, null);
    assert.equal(read.get(active).terminal_at_ms, null);

    new MessageCommandLedgerStore(options).close();
    assert.equal(read.get("same-time-b").terminal_at_ms, 5);
    assert.equal(read.get(active).terminal_at_ms, null);
  } finally {
    database.close();
  }
});

test("terminal archive chooses by age or hot limit in terminal time and ID order", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-payload-order-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let now = 1050;
  const options = { dataDir, now: () => now, terminalHotRetentionMs: 100, terminalHotLimit: 10,
    terminalArchiveBatch: 1 };
  const reopen = (overrides = {}) => new MessageCommandLedgerStore({ ...options, ...overrides }).close();
  reopen();
  const database = new DatabaseSync(messageCommandLedgerPath(dataDir));
  try {
    const insert = database.prepare(`
      INSERT INTO message_commands (client_user_message_id, state, accepted_at_ms, updated_at_ms, terminal_at_ms)
      VALUES (?, ?, 1, ?, ?)
    `);
    for (const [id, state, time] of [
      ["older-z", "failed", 990],
      ["older-b", "completed", 1000],
      ["older-a", "cancelled", 1000],
      ["fresh-z", "failed", 1001],
      ["fresh-a", "completed", 1001],
    ]) insert.run(id, state, time, time);
    const archived = () => database.prepare(`
      SELECT client_user_message_id AS id FROM message_command_terminal_archive
      ORDER BY terminal_at_ms, client_user_message_id
    `).all().map(row => row.id);
    reopen();
    assert.deepEqual(archived(), []);
    now = 1100;
    reopen();
    assert.deepEqual(archived(), ["older-z"]);
    reopen();
    assert.deepEqual(archived(), ["older-z", "older-a"]);
    reopen();
    assert.deepEqual(archived(), ["older-z", "older-a", "older-b"]);
    reopen({ terminalHotLimit: 1 });
    assert.deepEqual(archived(), ["older-z", "older-a", "older-b", "fresh-a"]);
    reopen({ terminalHotLimit: 1 });
    assert.deepEqual(archived(), ["older-z", "older-a", "older-b", "fresh-a"]);
  } finally {
    database.close();
  }
});

test("terminal payload retention is bounded while exact retry tombstones remain", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-message-ledger-retention-"));
  let now = Date.parse("2026-08-25T10:00:00.000Z");
  const store = new MessageCommandLedgerStore({
    dataDir,
    now: () => ++now,
    maxActiveCommands: 10,
    terminalHotLimit: 2,
    terminalHotRetentionMs: 24 * 60 * 60 * 1_000,
    terminalArchiveLimit: 2,
    terminalArchiveBatch: 10,
  });
  context.after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const commands = [];
  for (let sequence = 1; sequence <= 5; sequence += 1) {
    const command = accept(store, sequence);
    commands.push(command);
    const transitioned = store.transition({
      clientUserMessageId: command.item.clientUserMessageId,
      expectedStates: ["queued"],
      state: "completed",
      result: {
        accepted: true,
        completed: true,
        provider: "codex",
        threadId: "thread-1",
        turnId: `turn-${sequence}`,
      },
    });
    assert.equal(transitioned.changed, true);
  }

  const stats = store.retentionStats();
  assert.equal(stats.active, 0);
  assert.ok(stats.hotTerminal <= 2);
  assert.ok(stats.archivedPayloads <= 2);
  assert.equal(stats.terminal, 5);
  assert.ok(stats.terminalTombstones >= 1);
  assert.equal(store.projectSnapshot({}).scanned, 0);
  for (const command of commands) {
    assert.equal(store.get(command.item.clientUserMessageId).state, "completed");
  }
  const oldest = store.get(commands[0].item.clientUserMessageId);
  assert.equal(oldest.item, null);
  const retry = store.accept({
    item: commands[0].item,
    destination: "queued",
    receipt: commands[0].receipt,
  });
  assert.equal(retry.duplicate, true);
  assert.equal(retry.retryResult.completed, true);
  const idempotent = store.transition({
    clientUserMessageId: commands[0].item.clientUserMessageId,
    expectedStates: ["started"],
    state: "completed",
  });
  assert.equal(idempotent.idempotent, true);
  const stale = store.transition({
    clientUserMessageId: commands[0].item.clientUserMessageId,
    expectedStates: ["started"],
    state: "failed",
  });
  assert.equal(stale.conflict, true);
  assert.equal(stale.record.state, "completed");
});

test("provisional occupancy rekeys once and survives stale save plus restart", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-message-ledger-occupancy-"));
  let now = Date.parse("2026-08-25T12:00:00.000Z");
  let store = new MessageCommandLedgerStore({ dataDir, now: () => ++now });
  context.after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const command = messageCommandFixture({
    clientUserMessageId: "message-provisional",
    fingerprint: "fingerprint-provisional",
    item: { streamId: "stream-1", provider: "codex", threadId: null },
  });
  const accepted = store.accept({ ...command, destination: "queued" });
  assert.equal(accepted.record.occupancyBinding, "provisional");
  assert.equal(accepted.record.item.queueOrder, accepted.record.acceptedAtMs);

  const bound = store.rekeyOccupancy({
    clientUserMessageId: command.item.clientUserMessageId,
    expectedOccupancyKey: accepted.record.occupancyKey,
    target: { ...command.item, threadId: "thread-1" },
  });
  assert.equal(bound.changed, true);
  assert.equal(bound.record.occupancyBinding, "exact");
  const repeated = store.rekeyOccupancy({
    clientUserMessageId: command.item.clientUserMessageId,
    expectedOccupancyKey: accepted.record.occupancyKey,
    target: { ...command.item, threadId: "thread-1" },
  });
  assert.equal(repeated.idempotent, true);
  const conflicting = store.rekeyOccupancy({
    clientUserMessageId: command.item.clientUserMessageId,
    target: { ...command.item, threadId: "thread-2" },
  });
  assert.equal(conflicting.conflict, true);

  store.projectSnapshot({
    queuedInputs: [command.item],
    desktopMessageReceipts: [command.receipt],
  });
  assert.equal(store.get(command.item.clientUserMessageId).item.threadId, "thread-1");
  store.close();
  store = new MessageCommandLedgerStore({ dataDir, now: () => ++now });

  const restored = store.get(command.item.clientUserMessageId);
  assert.equal(restored.occupancyBinding, "exact");
  assert.equal(restored.item.threadId, "thread-1");
  assert.equal(restored.item.queueOrder, accepted.record.acceptedAtMs);
});

test("snapshot promotes provisional occupancy when the run obtains its exact thread", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-message-ledger-run-binding-"));
  const store = new MessageCommandLedgerStore({ dataDir });
  context.after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const command = messageCommandFixture({
    clientUserMessageId: "message-late-thread",
    fingerprint: "fingerprint-late-thread",
    item: { streamId: "stream-1", provider: "claude", threadId: null },
  });
  const accepted = store.accept({ ...command, destination: "queued" });

  store.projectSnapshot({
    activeRuns: [{
      clientUserMessageId: command.item.clientUserMessageId,
      streamId: "stream-1",
      provider: "claude",
      threadId: "thread-late",
      turnId: "turn-late",
      status: "running",
      providerStart: {
        state: "accepted-awaiting-first-event",
        turnId: "turn-late",
      },
    }],
  });

  const bound = store.get(command.item.clientUserMessageId);
  assert.equal(bound.state, "started");
  assert.equal(bound.occupancyBinding, "exact");
  assert.notEqual(bound.occupancyKey, accepted.record.occupancyKey);
  assert.equal(bound.item.threadId, "thread-late");
  assert.equal(bound.item.queueOrder, accepted.record.acceptedAtMs);
});

test("provider admission stays dispatching until the provider accepts an exact turn", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-message-ledger-pre-acceptance-"));
  const store = new MessageCommandLedgerStore({ dataDir });
  context.after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const command = messageCommandFixture({
    clientUserMessageId: "message-provider-rejected",
    fingerprint: "fingerprint-provider-rejected",
    item: {
      streamId: "stream-1",
      provider: "codex",
      threadId: "thread-1",
      dispatchingAt: "2026-09-02T06:47:03.395Z",
      dispatchingRunId: "run-rejected",
    },
  });
  store.accept({ ...command, destination: "queued" });

  store.projectSnapshot({
    queuedInputs: [command.item],
    desktopMessageReceipts: [command.receipt],
    activeRuns: [{
      id: "run-rejected",
      clientUserMessageId: command.item.clientUserMessageId,
      streamId: "stream-1",
      provider: "codex",
      threadId: "thread-1",
      status: "running",
      providerStart: { state: "requesting", turnId: null },
    }],
  });

  assert.equal(store.get(command.item.clientUserMessageId).state, "dispatching");
});

for (const [label, result] of [
  ["started without provider identities", {
    accepted: true,
    started: true,
    runId: null,
    turnId: null,
  }],
  ["accepted with runId but without turnId", {
    accepted: true,
    started: false,
    runId: "receipt-run-only",
    turnId: null,
  }],
  ["accepted with turnId but without a matching run", {
    accepted: true,
    started: true,
    runId: null,
    turnId: "receipt-turn-only",
  }],
]) {
  test(`receipt-only ${label} cannot promote a queued command to started`, async (context) => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-message-ledger-receipt-only-"));
    const store = new MessageCommandLedgerStore({ dataDir });
    context.after(async () => {
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    });
    const command = messageCommandFixture({
      clientUserMessageId: `message-${label.replaceAll(" ", "-")}`,
      fingerprint: `fingerprint-${label.replaceAll(" ", "-")}`,
      receipt: { result },
    });
    store.accept({ ...command, destination: "queued" });

    const projected = store.projectSnapshot({ desktopMessageReceipts: [command.receipt] });

    assert.deepEqual(projected, { scanned: 1, changed: 0 });
    assert.equal(store.get(command.item.clientUserMessageId).state, "queued");
  });
}

test("an exact accepted provider turn promotes its matching queued command to started", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-message-ledger-exact-acceptance-"));
  const store = new MessageCommandLedgerStore({ dataDir });
  context.after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const command = messageCommandFixture({
    clientUserMessageId: "message-exact-provider-acceptance",
    fingerprint: "fingerprint-exact-provider-acceptance",
    receipt: {
      result: {
        accepted: true,
        started: true,
        runId: "run-exact",
        turnId: "turn-exact",
      },
    },
  });
  store.accept({ ...command, destination: "queued" });

  store.projectSnapshot({
    desktopMessageReceipts: [command.receipt],
    activeRuns: [{
      id: "run-exact",
      clientUserMessageId: command.item.clientUserMessageId,
      streamId: "stream-1",
      provider: "codex",
      threadId: "thread-1",
      turnId: "turn-exact",
      status: "running",
      providerStart: {
        state: "accepted-awaiting-first-event",
        turnId: "turn-exact",
      },
    }],
  });

  assert.equal(store.get(command.item.clientUserMessageId).state, "started");
});

test("startup returns a legacy pre-acceptance phantom start to explicit attention", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-message-ledger-phantom-start-"));
  let store = new MessageCommandLedgerStore({ dataDir });
  context.after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const command = messageCommandFixture({
    clientUserMessageId: "message-phantom-start",
    fingerprint: "fingerprint-phantom-start",
    item: {
      streamId: "stream-1",
      provider: "codex",
      threadId: "thread-1",
      dispatchingAt: "2026-09-02T06:47:03.395Z",
      dispatchingRunId: "run-without-provider-turn",
    },
    receipt: {
      result: {
        accepted: true,
        deferred: false,
        queued: false,
        dispatching: false,
        started: true,
        runId: null,
        turnId: null,
      },
    },
  });
  store.accept({ ...command, destination: "queued" });
  store.transition({
    clientUserMessageId: command.item.clientUserMessageId,
    expectedStates: ["queued"],
    state: "started",
    result: command.receipt.result,
  });
  store.close();

  store = new MessageCommandLedgerStore({ dataDir });
  const repaired = store.get(command.item.clientUserMessageId);
  assert.equal(repaired.state, "attention-required");
  assert.equal(repaired.destination, "pending");
  assert.equal(repaired.item.dispatchingAt, undefined);
  assert.equal(repaired.item.dispatchingRunId, undefined);
  assert.equal(repaired.item.waitReason, "provider-start-unconfirmed");
  assert.equal(repaired.result.started, false);
  assert.equal(repaired.result.reason, "provider-start-unconfirmed");
});

test("a steered receipt closes the durable command and preserves retry identity", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-message-ledger-steer-"));
  const store = new MessageCommandLedgerStore({ dataDir });
  context.after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const command = messageCommandFixture({
    clientUserMessageId: "message-steer",
    fingerprint: "fingerprint-steer",
    item: { provider: "codex", threadId: "thread-1", conflictKind: "message-steer" },
  });
  store.accept({ ...command, destination: "queued" });

  store.projectSnapshot({
    desktopMessageReceipts: [{
      ...command.receipt,
      result: {
        accepted: true,
        steered: true,
        turnId: "turn-1",
        clientUserMessageId: command.item.clientUserMessageId,
      },
    }],
  });

  assert.equal(store.get(command.item.clientUserMessageId).state, "completed");
  const retry = store.accept({ ...command, destination: "queued" });
  assert.equal(retry.duplicate, true);
  assert.equal(retry.retryResult.steered, true);
  assert.equal(retry.retryResult.completed, true);
});
