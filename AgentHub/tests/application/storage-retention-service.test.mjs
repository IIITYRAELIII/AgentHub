import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { StorageRetentionService, STORAGE_RETENTION_POLICY_VERSION } from "../../src/application/storage-retention-service.mjs";
import { MaintenanceOperationStore } from "../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { restartRequestProjection } from "../../src/domain/maintenance-operation.mjs";
import { runtimeDatabasePath } from "../../src/infrastructure/persistence/runtime-state-store.mjs";

async function setup(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-retention-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MaintenanceOperationStore({ dataDir: root });
  const lease = { assertOwned: async () => {} };
  const context = { ready: true, releaseId: "new-release", isolated: false };
  const calls = [];
  const owner = {
    id: "fixture-owner",
    list: async ({ after, limit }) => ({ items: ["a", "b", "c", "d"].filter(id => !after || id > after)
      .slice(0, limit).map(id => ({ id, cursor: id })), done: false }),
    preview: async ({ candidate }) => ({ status: "eligible", binding: { id: candidate.id } }),
    prune: async input => {
      const child = store.get(input.operationId);
      const parent = store.get("storage-retention:v1");
      assert.equal(child.metadata.admitted, true);
      assert.ok(parent.metadata.pending.some(p => p.operationId === input.operationId));
      assert.equal(restartRequestProjection(child), null);
      calls.push(input);
      return { status: "removed", logicalBytes: 17 };
    },
    reconcile: async () => ({ status: "already-removed" }),
  };
  const make = extra => new StorageRetentionService({ store, owners: [owner], readContext: async () => context,
    withLease: async fn => fn(lease), ...options, ...extra });
  return { root, store, context, owner, calls, make, lease };
}

test("after-ready work is bounded, durable before effect, and has no restart projection", async t => {
  const f = await setup(t);
  const service = f.make();
  const result = await service.runOnce();
  assert.equal(f.calls.length, 3);
  assert.equal(result.removed, 3);
  assert.equal(result.logicalBytes, 51);
  assert.equal(result.more, true);
  assert.deepEqual(f.store.get("storage-retention:v1").metadata.pending, []);
  assert.equal(service.status().removed, 3);
  assert.equal(f.store.activeFor({ kind: "restart", streamId: "agent-hub-runtime", threadId: "agent-hub-runtime" }), null);
});

test("stalled update backups keep their original intents until the ordinary cycle across restart", async t => {
  let time = Date.UTC(2026, 11, 28, 5, 58);
  const f = await setup(t, { now: () => new Date(time) });
  const calls = [];
  f.owner.id = "runtime-update-backup";
  f.owner.list = async () => ({ items: ["a", "b"].map(id => ({ id, cursor: id })), done: true });
  f.owner.prune = async ({ candidate, operationId }) => {
    calls.push(operationId);
    return candidate.id === "a"
      ? { status: "unknown", reason: "backup-retirement-no-longer-eligible" }
      : { status: "unknown", reason: "backup-delete-unconfirmed", observation: "entry-present" };
  };
  f.owner.reconcile = async ({ operationId }) => {
    calls.push(operationId);
    return { status: "unknown", reason: "backup-delete-unconfirmed", observation: "entry-changed" };
  };
  const initial = await f.make().runOnce();
  assert.equal(initial.sleepingBackups, 2);
  const original = [...calls];
  const service = f.make();
  for (let i = 0; i < 10; i++) {
    time += 60_000;
    await service.runOnce();
  }
  assert.deepEqual(calls, original);
  time = initial.nextBackupAt;
  await service.runOnce();
  await service.runOnce();
  assert.deepEqual(calls, [...original, ...original]);
});

test("eight admitted originals leave room for new work while the same originals keep reconciling", async t => {
  const f = await setup(t);
  const installed = ["runtime-update-backup", "native-merge-transport", "runtime-release"];
  const historical = ["release-generation-transport", "release-selected-repository", "task-git-artifact"];
  const kind = "storage-retention", streamId = "agent-hub-runtime";
  const rows = Array.from({ length: 16 }, (_, index) => {
    const owner = index < 8 ? installed[0] : historical[index % historical.length];
    const id = `held-${index}`, candidate = { id, cursor: id };
    const operationId = `existing-${index}`;
    const observation = index < 2 ? { status: "partial", logicalBytes: 11 } : { status: "unknown" };
    const threadId = owner + ":" + createHash("sha256").update(id).digest("hex");
    const created = f.store.create({ kind, streamId, threadId, operationId, status: "running",
      metadata: { version: 1, owner, candidate, admitted: true, binding: { id }, receipt: operationId } });
    const child = f.store.transition(operationId, { status: "reconciling", outcome: "unknown",
      phase: index < 2 ? "partial" : "reconciling", metadata: { lastObservation: observation } },
    { expectedRevision: created.revision }).operation;
    return { child, pending: { operationId, owner, candidate } };
  });
  const previous = f.store.create({ operationId: "storage-retention:v1", kind, streamId, threadId: "storage-retention",
    metadata: { version: 1, policyVersion: STORAGE_RETENTION_POLICY_VERSION, ownerIds: [...installed, ...historical],
      pending: rows.map(row => row.pending), retainedHistoricalPending: rows.slice(8).map(row => row.child.operationId),
      summary: { removed: 0, alreadyRemoved: 0, logicalBytes: 0, retained: 0, reasons: {} } } });
  const reconciled = [];
  const makeOwner = (id, item) => ({ ...f.owner, id,
    list: async ({ after }) => ({ items: item && !after ? [{ id: item, cursor: item }] : [], done: true }),
    reconcile: async input => {
      assert.equal(input.candidate.id, f.store.get(input.operationId).metadata.binding.id);
      reconciled.push(input.operationId);
      return f.store.get(input.operationId).metadata.lastObservation;
    } });
  const owners = [makeOwner(installed[0], "fresh-backup"), makeOwner(installed[1], "fresh-git"), makeOwner(installed[2])];
  const service = f.make({ owners });
  t.after(() => service.close());
  const first = await service.runOnce();
  assert.equal(first.removed, 2, JSON.stringify(first));
  assert.equal(first.pending, 16);
  const restarted = f.make({ owners });
  t.after(() => restarted.close());
  await restarted.runOnce();
  assert.deepEqual(reconciled, ["existing-0", "existing-1"]);
  assert.deepEqual(f.calls.map(record => record.candidate.id), ["fresh-backup", "fresh-git"]);
  const parent = f.store.get(previous.operationId);
  assert.deepEqual(parent.metadata.ownerIds, previous.metadata.ownerIds);
  assert.deepEqual(parent.metadata.retainedHistoricalPending, previous.metadata.retainedHistoricalPending);
  assert.deepEqual(parent.metadata.pending.map(row => row.operationId).sort(), rows.map(row => row.child.operationId).sort());
  for (const { child } of rows) {
    const current = f.store.get(child.operationId);
    assert.equal(current.status, "reconciling");
    assert.deepEqual(current.metadata.binding, child.metadata.binding);
    assert.equal(current.metadata.receipt, child.metadata.receipt);
  }
});

test("full parent journal keeps the candidate cursor and creates no orphan intent", async t => {
  const f = await setup(t);
  const kind = "storage-retention", streamId = "agent-hub-runtime";
  const candidate = { id: "fresh-candidate", cursor: "fresh-candidate" };
  const scope = id => f.owner.id + ":" + createHash("sha256").update(id).digest("hex");
  const pending = Array.from({ length: 14 }, (_, index) => {
    const id = `original-${index}`, held = { id, cursor: id, evidence: "x".repeat(4000) };
    const original = f.store.create({ kind, streamId, threadId: scope(id), operationId: id, status: "running",
      metadata: { version: 1, owner: f.owner.id, candidate: held, admitted: true, binding: { id } } });
    return { operationId: original.operationId, owner: f.owner.id, candidate: held };
  });
  const parent = f.store.create({ operationId: "storage-retention:v1", kind, streamId, threadId: "storage-retention",
    metadata: { version: 1, policyVersion: STORAGE_RETENTION_POLICY_VERSION, ownerIds: [f.owner.id], pending,
      summary: { removed: 0, alreadyRemoved: 0, logicalBytes: 0, retained: 0, reasons: {} } } });
  let proven = false;
  f.owner.list = async ({ after }) => ({ items: after ? [] : [candidate], done: true });
  f.owner.reconcile = async () => ({ status: proven ? "already-removed" : "unknown" });
  const service = f.make();
  t.after(() => service.close());
  const blocked = await service.runOnce();
  assert.equal(blocked.reasons["pending-owner-budget"], 1);
  assert.equal(f.store.get(parent.operationId).metadata.cursor, null);
  assert.equal(f.store.activeFor({ kind, streamId, threadId: scope(candidate.id) }), null);
  assert.deepEqual(f.calls, []);
  proven = true;
  await service.runOnce();
  assert.deepEqual(f.calls.map(call => call.candidate), [candidate]);
  assert.equal(f.store.get("original-1").status, "succeeded");
  assert.equal(f.store.get("original-0").status, "reconciling");
});

test("SQLite contention waits for SAME retention intent without repeating artifact work", async t => {
  const f = await setup(t, { maxUnits: 1 });
  const writer = new DatabaseSync(runtimeDatabasePath(f.root));
  let held = false, timer;
  const attempts = [];
  const create = f.store.create.bind(f.store);
  f.store.create = input => {
    if (input.operationId !== "storage-retention:v1") attempts.push(input.operationId);
    return create(input);
  };
  const preview = f.owner.preview;
  f.owner.preview = async input => {
    const result = await preview(input);
    writer.exec("BEGIN IMMEDIATE"); held = true;
    timer = setTimeout(() => { writer.exec("COMMIT"); held = false; }, 50);
    return result;
  };
  const service = f.make();
  try {
    const result = await service.runApproved([{ ownerId: f.owner.id,
      candidate: { id: "a", cursor: "a" }, binding: { id: "a" } }]);
    assert.equal(result.removed, 1);
    assert.equal(f.calls.length, 1);
    assert.ok(attempts.length > 1);
    assert.ok(attempts.every(id => id === f.calls[0].operationId));
    const original = f.store.get(f.calls[0].operationId);
    assert.equal(original.status, "succeeded");
    assert.equal(original.metadata.result.status, "removed");
    assert.deepEqual(f.store.get("storage-retention:v1").metadata.pending, []);
  } finally {
    await service.close(); clearTimeout(timer);
    if (held) writer.exec("ROLLBACK");
    writer.close();
  }
});

test("SQLite settlement waits never replay effects and delayed admission rechecks release and lease", async t => {
  for (const mode of ["settlement", "release", "lease"]) {
    const f = await setup(t, { maxUnits: 1 });
    const writer = new DatabaseSync(runtimeDatabasePath(f.root));
    let held = false, timer, fenced = false, settlementAttempts = 0;
    const hold = () => {
      writer.exec("BEGIN IMMEDIATE"); held = true;
      timer = setTimeout(() => {
        writer.exec("COMMIT"); held = false;
        if (mode === "release") f.context.releaseId = "replacement";
        if (mode === "lease") fenced = true;
      }, 50);
    };
    const preview = f.owner.preview, prune = f.owner.prune;
    f.owner.preview = async input => {
      const result = await preview(input);
      if (mode !== "settlement") hold();
      return result;
    };
    f.owner.prune = async input => {
      const result = await prune(input);
      if (mode === "settlement") hold();
      return result;
    };
    const settle = f.store.settle.bind(f.store);
    f.store.settle = (...args) => { settlementAttempts++; return settle(...args); };
    f.lease.assertOwned = async () => { if (fenced) throw new Error("lost lease after SQL wait"); };
    const service = f.make();
    try {
      const attempt = service.runApproved([{ ownerId: f.owner.id,
        candidate: { id: "a", cursor: "a" }, binding: { id: "a" } }]);
      if (mode === "lease") {
        await assert.rejects(attempt, /lost lease after SQL wait/u);
        assert.equal(f.calls.length, 0);
      } else {
        const result = await attempt;
        assert.equal(f.calls.length, mode === "settlement" ? 1 : 0);
        if (mode === "settlement") {
          assert.equal(result.removed, 1);
          assert.ok(settlementAttempts > 1);
          assert.equal(f.store.get(f.calls[0].operationId).status, "succeeded");
        } else {
          assert.equal(result.removed, 0);
          const pending = f.store.get("storage-retention:v1").metadata.pending;
          assert.equal(pending.length, 1);
          const original = f.store.get(pending[0].operationId);
          assert.equal(original.metadata.admitted, true);
          assert.notEqual(original.status, "succeeded");
        }
      }
    } finally {
      await service.close().catch(() => {}); clearTimeout(timer);
      if (held) writer.exec("ROLLBACK");
      writer.close();
    }
  }
});

test("approved owner previews preserve discovery cursor and unrelated pending originals", async t => {
  const f = await setup(t, { maxUnits: 1 });
  f.owner.prune = async () => ({ status: "unknown", reason: "original-unknown" });
  await f.make().runOnce();
  const before = f.store.get("storage-retention:v1");
  const pending = before.metadata.pending[0].operationId;
  const original = f.store.get(pending);
  f.owner.list = async () => { throw new Error("approved cleanup must not discover more artifacts"); };
  f.owner.reconcile = async () => { throw new Error("unrelated original must remain untouched"); };
  f.owner.prune = async input => {
    assert.equal(input.candidate.id, "chosen");
    assert.ok(f.store.get("storage-retention:v1").metadata.pending.some(p => p.operationId === input.operationId));
    assert.equal(f.store.get(input.operationId).metadata.admitted, true);
    f.calls.push(input);
    return { status: "removed", logicalBytes: 23 };
  };
  await f.make().runApproved([{ ownerId: f.owner.id, candidate: { id: "chosen", cursor: "chosen" }, binding: { id: "chosen" } }]);
  assert.equal(f.calls.length, 1);
  const after = f.store.get("storage-retention:v1");
  assert.equal(after.metadata.cursor, before.metadata.cursor);
  assert.equal(after.metadata.ownerIndex, before.metadata.ownerIndex);
  assert.equal(after.metadata.cycle, before.metadata.cycle);
  assert.deepEqual(after.metadata.pending, before.metadata.pending);
  assert.deepEqual(f.store.get(pending), original);
});

test("foreground owner subset preserves full registry and unrelated pending originals", async t => {
  const f = await setup(t, { maxUnits: 1 });
  f.owner.prune = async () => ({ status: "unknown", reason: "original-unknown" });
  const other = { ...f.owner, id: "other-owner", list: async () => ({ items: [], done: true }) };
  await f.make({ owners: [f.owner, other] }).runOnce();
  const before = f.store.getReadonly("storage-retention:v1");
  f.owner.prune = async () => ({ status: "removed", logicalBytes: 3 });
  const service = f.make({ owners: [f.owner] });
  await service.runApproved([{ ownerId: f.owner.id, candidate: { id: "chosen", cursor: "chosen" }, binding: { id: "chosen" } }]);
  const after = f.store.getReadonly(before.operationId);
  assert.deepEqual(after.metadata.ownerIds, before.metadata.ownerIds);
  assert.deepEqual(after.metadata.pending, before.metadata.pending);
  assert.equal(after.metadata.cursor, before.metadata.cursor);
  assert.equal(after.metadata.ownerIndex, before.metadata.ownerIndex);
});

test("terminal creator retry hint resets discovery through the same parent without changing cadence or pending identity", async t => {
  const f = await setup(t); let live = true;
  f.owner.list = async () => live ? { items: [], done: true, retry: true }
    : { items: [{ id: "a", cursor: "a" }], done: true };
  const service = f.make();
  const deferred = await service.runOnce(); assert.equal(deferred.retry, true); assert.equal(deferred.more, false);
  live = false; const result = await service.runOnce(); assert.equal(result.removed, 1);
  assert.equal(f.calls.length, 1);
});

test("busy passes reconcile a backup child behind other pending work without advancing that owner's cursor", async t => {
  const f = await setup(t);
  const backup = { ...f.owner, id: "fixture-backup", backgroundWhileBusy: true,
    list: async () => ({ items: [{ id: "backup", cursor: "backup" }], done: true }),
    prune: async () => ({ status: "partial" }) };
  const git = { ...f.owner, id: "fixture-transport",
    list: async () => ({ items: [{ id: "transport", cursor: "transport" }], done: false }),
    prune: async () => ({ status: "unknown" }) };
  const admit = (owner, id) => ({ ownerId: owner.id, candidate: { id, cursor: id }, binding: { id } });
  await f.make({ owners: [backup, git] }).runApproved([admit(git, "transport"), admit(backup, "backup")]);
  const parentBefore = f.store.getReadonly("storage-retention:v1");
  const [gitPending, backupPending] = parentBefore.metadata.pending;
  const gitBefore = f.store.getReadonly(gitPending.operationId);
  let gitCalls = 0;
  git.list = async () => { gitCalls++; return { items: [], done: true }; };
  git.reconcile = async () => { gitCalls++; return { status: "already-removed" }; };
  backup.list = async () => ({ items: [], done: true });
  backup.reconcile = async ({ operationId }) => {
    assert.equal(operationId, backupPending.operationId);
    return { status: "already-removed" };
  };
  f.context.busy = true;
  const service = f.make({ owners: [backup, git] });
  await service.runOnce();
  const after = f.store.getReadonly(parentBefore.operationId);
  assert.equal(f.store.getReadonly(backupPending.operationId).status, "succeeded");
  assert.deepEqual(f.store.getReadonly(gitPending.operationId), gitBefore);
  assert.deepEqual(after.metadata.pending, [gitPending]);
  assert.equal(after.metadata.ownerIndex, 1, "discovery advances only past the allowed backup owner");
  assert.equal(after.metadata.cursor, null);
  await service.runOnce();
  assert.equal(f.store.getReadonly(after.operationId).revision, after.revision);
  assert.equal(gitCalls, 0);
  assert.equal(service.status().reason, "active-turns");
});

test("productive backups resume promptly even while another owner is blocked by a turn", async t => {
  for (const [result, nextDelay] of [
    [{ status: "partial", logicalBytes: 16 }, 1000],
    [{ status: "unknown", reason: "unresolved-effect" }, 60_000],
  ]) {
    await t.test(result.status, async t => {
      const f = await setup(t);
      const timers = [], spans = [];
      const backup = { ...f.owner, id: "runtime-update-backup", backgroundWhileBusy: true,
        list: async () => ({ items: [{ id: "one", cursor: "one" }], done: true }),
        prune: async () => result };
      const other = { ...f.owner, id: "fixture-other",
        list: async () => assert.fail("busy owner must not run") };
      f.context.busy = true;
      const service = f.make({ owners: [backup, other], timers: { schedule: (id, run, delay) => timers.push({ run, delay }) },
        trace: { recordBestEffort: span => spans.push(span) } });
      service.scheduleInitial();
      timers[0].run();
      await service.runOnce();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(service.status().reason, "active-turns");
      assert.deepEqual(timers.map(timer => timer.delay), [5000, nextDelay]);
      const parent = f.store.getReadonly("storage-retention:v1");
      assert.equal(parent.metadata.ownerIndex, 1);
      const [child] = parent.metadata.pending;
      assert.equal(f.store.getReadonly(child.operationId).status, "reconciling");
      assert.equal(spans.length, 1);
      assert.equal(spans[0].commandId, parent.operationId);
      assert.equal(spans[0].stage, "storage-retention-pass");
      assert.equal(spans[0].metadata.timerDelayMs, 5000);
      assert.equal(spans[0].metadata.backupProgress, result.status === "partial");
      assert.ok(spans[0].metadata.checkpointMs > 0);
      await service.close();
      t.diagnostic(JSON.stringify({ result: result.status, nextDelay: timers.at(-1).delay, child: child.operationId }));
    });
  }
});

test("busy discovery checkpoints a later owner and resumes the blocked cursor after restart", async t => {
  const f = await setup(t);
  const gitCursors = [], runtimeCursors = [];
  const git = { ...f.owner, id: "native-merge-transport", list: async ({ after }) => {
    gitCursors.push(after);
    return after ? { items: [], done: true } : { items: [{ id: "git", cursor: "git" }], done: false };
  } };
  const runtime = { ...f.owner, id: "runtime-release", backgroundWhileBusy: true, list: async ({ after }) => {
    runtimeCursors.push(after);
    const id = after ? "runtime-b" : "runtime-a";
    return { items: [{ id, cursor: id }], done: Boolean(after) };
  } };
  const make = () => f.make({ owners: [git, runtime], maxUnits: 1 });
  let service = make();
  await service.runOnce();
  f.context.busy = true;
  assert.equal((await service.runOnce()).removed, 2);
  await service.close();
  service = make();
  assert.equal((await service.runOnce()).removed, 3);
  assert.equal((await service.runOnce()).reason, "active-turns");
  assert.deepEqual(runtimeCursors, [null, "runtime-a"]);
  assert.deepEqual(gitCursors, [null]);
  const parent = f.store.get("storage-retention:v1");
  assert.equal(parent.metadata.ownerIndex, 0);
  assert.equal(parent.metadata.cursor, "git");
  f.context.busy = false;
  assert.equal((await service.runOnce()).more, false);
  assert.deepEqual(gitCursors, [null, "git"]);
  assert.deepEqual(runtimeCursors, [null, "runtime-a"]);
});

test("runtime continuation finishes the same productive package without blocking another owner", async t => {
  const f = await setup(t);
  const expected = [];
  let packageBatches = 0, backupBatches = 0, laterDiscovery = 0;
  const backup = { ...f.owner, id: "runtime-update-backup", backgroundWhileBusy: true,
    list: () => ({ items: [], done: true }), prune: () => ({ status: "unknown" }),
    reconcile: () => { backupBatches++; return { status: "unknown" }; } };
  const git = { ...f.owner, id: "native-merge-transport", list: () => assert.fail("busy Git discovery") };
  const runtime = { ...f.owner, id: "runtime-release", backgroundWhileBusy: true,
    list: () => assert.fail("discovery cannot start another package while a partial one is progressing"),
    prune: () => ({ status: "partial", files: 64, logicalBytes: 64 }),
    reconcile: ({ operationId }) => {
      expected.push(operationId);
      return ++packageBatches === 2 ? { status: "removed", logicalBytes: 10 }
        : { status: "partial", files: 8, logicalBytes: 8 };
    } };
  const later = { ...f.owner, id: "later", backgroundWhileBusy: true,
    list: () => { laterDiscovery++; return { items: [], done: true }; } };
  const make = () => f.make({ owners: [backup, git, runtime, later] });
  const approve = (owner, id) => ({ ownerId: owner.id, candidate: { id, cursor: id }, binding: { id } });
  await make().runApproved([approve(backup, "backup"), approve(runtime, "a"), approve(runtime, "b")]);
  const originals = f.store.get("storage-retention:v1").metadata.pending;
  const a = originals.find(record => record.candidate.id === "a").operationId;
  const b = originals.find(record => record.candidate.id === "b").operationId;
  f.context.busy = true;
  assert.equal((await make().runOnce()).runtimeReleaseProgress, true);
  assert.equal(f.store.get("storage-retention:v1").metadata.runtimeReleaseContinuation, a);
  assert.equal((await make().runOnce()).removed, 1);
  assert.deepEqual(expected, [a, a]);
  assert.equal(backupBatches, 2);
  assert.equal(laterDiscovery, 1);
  assert.equal(f.store.get(a).status, "succeeded");
  assert.equal(f.store.get(b).status, "reconciling");
  await make().runOnce();
  assert.deepEqual(expected, [a, a, b]);
});

test("a stalled runtime package yields durable priority without losing its original", async t => {
  for (const stall of [{ status: "unknown" }, { status: "partial", files: 0, logicalBytes: 0 }]) {
    await t.test(stall.status, async t => {
      const f = await setup(t);
      const runtimeCalls = [];
      let backupCalls = 0;
      const productive = { status: "partial", files: 1, logicalBytes: 0 };
      const backup = { ...f.owner, id: "runtime-update-backup", backgroundWhileBusy: true,
        list: () => ({ items: [], done: true }), prune: () => ({ status: "unknown" }),
        reconcile: () => { backupCalls++; return { status: "unknown" }; } };
      const git = { ...f.owner, id: "native-merge-transport", list: () => assert.fail("busy Git discovery") };
      const runtime = { ...f.owner, id: "runtime-release", backgroundWhileBusy: true,
        list: () => ({ items: [], done: true }), prune: () => productive,
        reconcile: ({ operationId }) => {
          runtimeCalls.push(operationId);
          return runtimeCalls.length === 2 ? stall : productive;
        } };
      const make = store => f.make({ store, owners: [backup, git, runtime] });
      const approve = (owner, id) => ({ ownerId: owner.id, candidate: { id, cursor: id }, binding: { id } });
      await make(f.store).runApproved([approve(backup, "backup"), approve(runtime, "a"), approve(runtime, "b")]);
      const parentId = "storage-retention:v1";
      const pending = f.store.get(parentId).metadata.pending;
      const a = pending.find(record => record.candidate.id === "a").operationId;
      const b = pending.find(record => record.candidate.id === "b").operationId;
      f.context.busy = true;
      const service = make(f.store);
      assert.equal((await service.runOnce()).runtimeReleaseProgress, true);
      assert.equal(f.store.get(parentId).metadata.runtimeReleaseContinuation, a);
      assert.equal((await service.runOnce()).runtimeReleaseProgress, false);
      await service.close();

      const reopened = new MaintenanceOperationStore({ dataDir: f.root });
      assert.equal(reopened.get(parentId).metadata.runtimeReleaseContinuation, null);
      assert.deepEqual(reopened.get(a).metadata.lastObservation, stall);
      assert.equal(reopened.get(a).status, "reconciling");
      assert.equal(reopened.get(b).phase, "partial");
      await make(reopened).runOnce();
      assert.deepEqual(runtimeCalls, [a, a, b]);
      assert.equal(backupCalls, 3);
      assert.equal(reopened.get(parentId).metadata.runtimeReleaseContinuation, b);
      assert.ok(reopened.get(parentId).metadata.pending.some(record => record.operationId === a));
    });
  }
});

test("approved cleanup refuses stale previews and preserves readiness and budget checks", async t => {
  const f = await setup(t, { maxUnits: 1 });
  f.owner.backgroundWhileBusy = true;
  const approval = { ownerId: f.owner.id, candidate: { id: "a", cursor: "a" }, binding: { id: "stale" } };
  const service = f.make();
  assert.throws(() => service.runApproved([]), /bounded nonempty/u);
  assert.throws(() => service.runApproved([approval, approval]), /bounded nonempty/u);
  assert.throws(() => service.runApproved([{ ...approval, ownerId: "foreign-owner" }]), /Invalid approved/u);
  await service.runApproved([approval]);
  assert.equal(f.calls.length, 0);
  assert.equal(service.status().reasons["approved-preview-changed"], 1);
  for (const blocked of [{ busy: true }, { isolated: true }, { ready: false }]) {
    const result = await f.make({ readContext: async () => ({ ...f.context, ...blocked }) }).runApproved([
      { ...approval, binding: { id: "a" } },
    ]);
    assert.equal(result.state, "deferred");
  }
  assert.equal(f.calls.length, 0);
});

test("approved lost reply reconciles SAME exact original and refuses a replacement binding", async t => {
  const f = await setup(t, { maxUnits: 1 });
  let effects = 0, reconciles = 0;
  f.owner.prune = async () => { effects++; return { status: "unknown", reason: "lost-reply" }; };
  const approval = { ownerId: f.owner.id, candidate: { id: "a", cursor: "a" }, binding: { id: "a" } };
  await f.make().runApproved([approval]);
  const original = f.store.get("storage-retention:v1").metadata.pending[0].operationId;
  f.owner.reconcile = async input => { reconciles++; assert.equal(input.operationId, original); return { status: "already-removed" }; };
  await f.make().runApproved([{ ...approval, binding: { id: "replacement" } }]);
  assert.equal(reconciles, 0);
  assert.equal(f.store.get(original).status, "reconciling");
  await f.make().runApproved([approval]);
  assert.equal(effects, 1);
  assert.equal(reconciles, 1);
  assert.equal(f.store.get(original).status, "succeeded");
  assert.equal(f.store.get(original).metadata.result.status, "already-removed");
  assert.deepEqual(f.store.get("storage-retention:v1").metadata.pending, []);
});

test("first approved pass on an unclassified v4 registry leaves its fresh child recoverable", async t => {
  const f = await setup(t);
  const kind = "storage-retention", streamId = "agent-hub-runtime";
  const ownerId = "runtime-update-backup";
  const installed = [ownerId, "native-merge-transport", "runtime-release"];
  const ownerIds = [...installed, "release-generation-transport"];
  const historical = Array.from({ length: 8 }, (_, index) => {
    const id = `historical-${index}`, candidate = { id, cursor: id };
    const operationId = `original-${index}`;
    const threadId = ownerId + ":" + createHash("sha256").update(id).digest("hex");
    const child = f.store.create({ kind, streamId, threadId, operationId,
      status: "reconciling", phase: "reconciling", outcome: "unknown",
      metadata: { version: 1, owner: ownerId, candidate, admitted: true, binding: { id } } });
    return { child, pending: { operationId, owner: ownerId, candidate } };
  });
  const oldIds = historical.map(({ child }) => child.operationId);
  const oldPending = historical.map(({ pending }) => pending);
  const parent = f.store.create({ kind, streamId, operationId: "storage-retention:v1", threadId: "storage-retention",
    metadata: { version: 1, policyVersion: STORAGE_RETENTION_POLICY_VERSION, ownerIds, ownerIndex: 1,
      cursor: "previous-candidate", pending: oldPending,
      summary: { removed: 0, alreadyRemoved: 0, logicalBytes: 0, retained: 0, reasons: {} } } });
  const candidate = { id: "fresh", cursor: "fresh" }, binding = { id: candidate.id };
  const effects = [], reconciled = [];
  let retainedBeforeEffect;
  const owner = { ...f.owner, id: ownerId, list: async () => ({ items: [], done: true }),
    prune: async ({ operationId }) => {
      effects.push(operationId);
      retainedBeforeEffect = f.store.get(parent.operationId).metadata.retainedHistoricalPending;
      throw new Error("owner reply lost");
    },
    reconcile: async ({ operationId, candidate, binding }) => {
      reconciled.push({ operationId, candidate, binding });
      return { status: "already-removed" };
    } };
  const approved = f.make({ owners: [owner] });
  await approved.runApproved([{ ownerId, candidate, binding }]);
  await approved.close();
  const afterApproved = f.store.get(parent.operationId).metadata;
  const [original] = effects;
  assert.ok(original);
  assert.equal(afterApproved.cursor, "previous-candidate");
  assert.equal(afterApproved.ownerIndex, 1);
  assert.equal(f.store.get(original).status, "reconciling");

  const reopened = new MaintenanceOperationStore({ dataDir: f.root });
  const background = f.make({ store: reopened,
    owners: [owner, ...installed.slice(1).map(id => ({ ...owner, id }))] });
  await background.runOnce();
  await background.runOnce();
  await background.close();
  assert.deepEqual(reconciled, [{ operationId: original, candidate, binding }]);
  assert.deepEqual(effects, [original]);
  assert.equal(reopened.get(original).status, "succeeded");
  assert.deepEqual(retainedBeforeEffect, oldIds);
  const after = reopened.get(parent.operationId).metadata;
  assert.deepEqual(after.retainedHistoricalPending, oldIds);
  assert.deepEqual(after.pending, oldPending);
  assert.deepEqual(historical.map(({ child }) => reopened.get(child.operationId)), historical.map(({ child }) => child));
});

test("known partial batches continue SAME admitted child and keep observations distinct from completion", async t => {
  const f = await setup(t, { maxUnits: 1 });
  let original, effects = 0;
  f.owner.prune = async input => { original = input.operationId; effects++; return { status: "partial", files: 64, logicalBytes: 100 }; };
  f.owner.reconcile = async input => {
    assert.equal(input.operationId, original);
    return { status: "removed", logicalBytes: 3 };
  };
  const service = f.make();
  const partial = await service.runOnce();
  assert.equal(partial.partialBatches, 1);
  assert.equal(partial.removed, 0);
  assert.equal(partial.pending, 1);
  assert.equal(f.store.get(original).phase, "partial");
  assert.equal(f.store.get(original).metadata.lastObservation.files, 64);
  const complete = await service.runOnce();
  assert.equal(complete.removed, 1);
  assert.equal(complete.logicalBytes, 103);
  assert.equal(effects, 1);
  assert.equal(f.store.get(original).status, "succeeded");
});

test("only explicit v1/v2 registry upgrades to v3 preserve pending original intents", async t => {
  const f = await setup(t);
  f.owner.id = "native-merge-transport";
  f.owner.list = async () => ({ items: [{ id: "a", cursor: "a" }], done: true });
  f.owner.prune = async () => ({ status: "unknown", reason: "pending-original" });
  f.owner.reconcile = async () => ({ status: "unknown", reason: "pending-original" });
  await f.make().runOnce();
  const before = f.store.get("storage-retention:v1");
  const original = before.metadata.pending[0].operationId;
  f.owner.list = async () => ({ items: [], done: true });
  const other = { ...f.owner, id: "runtime-release",
    list: async () => ({ items: [{ id: "runtime", cursor: "runtime" }], done: true }),
    prune: async () => ({ status: "removed" }) };
  const release = { ...other, id: "release-generation-transport", list: async () => ({ items: [], done: true }) };
  const upgraded = f.make({ owners: [f.owner, other, release] });
  assert.equal((await upgraded.runOnce()).removed, 1);
  const after = f.store.get("storage-retention:v1");
  assert.deepEqual(after.metadata.ownerIds, ["native-merge-transport", "runtime-release", "release-generation-transport"]);
  assert.equal(after.metadata.policyVersion, STORAGE_RETENTION_POLICY_VERSION);
  assert.equal(after.metadata.pending[0].operationId, original);
  assert.equal(f.store.get(original).status, "reconciling");
  const rollback = await f.make().runOnce();
  assert.equal(rollback.reason, "retention-policy-incompatible");
  assert.equal(f.store.get("storage-retention:v1").revision, after.revision);
  f.store.transition(after.operationId, { metadata: { policyVersion: 99 } }, { expectedRevision: after.revision });
  assert.equal((await upgraded.runOnce()).reason, "retention-policy-incompatible");
});

test("a v2 runtime retirement in flight keeps its exact original child after the v3 append", async t => {
  const f = await setup(t);
  f.owner.id = "runtime-release";
  f.owner.prune = async () => ({ status: "unknown", reason: "still-original" });
  f.owner.reconcile = async () => ({ status: "unknown", reason: "still-original" });
  const native = { ...f.owner, id: "native-merge-transport", list: async () => ({ items: [], done: true }) };
  await f.make({ owners: [native, f.owner] }).runOnce();
  const parent = f.store.get("storage-retention:v1");
  f.store.transition(parent.operationId, { metadata: { policyVersion: 2 } }, { expectedRevision: parent.revision });
  const original = parent.metadata.pending[0].operationId;
  const release = { ...native, id: "release-generation-transport" };
  await f.make({ owners: [native, f.owner, release] }).runOnce();
  assert.equal(f.store.get("storage-retention:v1").metadata.policyVersion, STORAGE_RETENTION_POLICY_VERSION);
  assert.ok(f.store.get("storage-retention:v1").metadata.pending.some(item => item.operationId === original));
  assert.equal(f.store.get(original).status, "reconciling");
});

test("unready, isolated and stopping contexts never initialize retention state", async t => {
  const f = await setup(t);
  for (const context of [{ ready: false }, { isolated: true }, { releaseId: null }]) {
    await f.make({ readContext: async () => ({ ...f.context, ...context }) }).runOnce();
    assert.equal(f.store.get("storage-retention:v1"), null);
  }
  await f.make({ isStopping: () => true }).runOnce();
  assert.equal(f.store.get("storage-retention:v1"), null);
  assert.equal(f.calls.length, 0);
});

test("v4 backup priority upgrade preserves the exact admitted v3 pending original", async t => {
  const f = await setup(t);
  f.owner.id = "native-merge-transport";
  f.owner.prune = async () => ({ status: "unknown", reason: "original-pending" });
  f.owner.reconcile = async () => ({ status: "unknown", reason: "original-pending" });
  const empty = id => ({ ...f.owner, id, list: async () => ({ items: [], done: true }) });
  const old = [f.owner, empty("runtime-release"), empty("release-generation-transport")];
  await f.make({ owners: old, maxUnits: 1 }).runOnce();
  let parent = f.store.get("storage-retention:v1");
  f.store.transition(parent.operationId, { metadata: { policyVersion: 3 } }, { expectedRevision: parent.revision });
  parent = f.store.get(parent.operationId);
  const pending = parent.metadata.pending[0];
  f.owner.list = async () => ({ items: [], done: true });
  let effects = 0;
  const backup = { ...empty("runtime-update-backup"),
    list: async () => ({ items: [{ id: "backup", cursor: "backup" }], done: true }),
    prune: async () => { effects++; return { status: "removed" }; } };
  const upgraded = f.make({ owners: [backup, ...old] });
  await upgraded.runOnce();
  const after = f.store.get(parent.operationId);
  assert.equal(after.metadata.policyVersion, 4);
  assert.deepEqual(after.metadata.pending, [pending]);
  assert.equal(f.store.get(pending.operationId).status, "reconciling");
  assert.equal(effects, 1);
  assert.equal((await f.make({ owners: old }).runOnce()).reason, "retention-policy-incompatible");
});

test("selected owner appends to the exact v4 registry and preserves unrelated UNKNOWN", async t => {
  const f = await setup(t, { maxUnits: 1 });
  f.owner.id = "native-merge-transport";
  f.owner.prune = async () => ({ status: "unknown", reason: "original-pending" });
  f.owner.reconcile = async () => { throw Error("unrelated original must not run"); };
  const empty = id => ({ ...f.owner, id, list: async () => ({ items: [], done: true }) });
  const old = [empty("runtime-update-backup"), f.owner, empty("runtime-release"), empty("release-generation-transport")];
  await f.make({ owners: old }).runOnce();
  const before = f.store.get("storage-retention:v1"), pending = before.metadata.pending[0];
  const original = f.store.get(pending.operationId);
  let previews = 0, effects = 0;
  const selected = { ...empty("release-selected-repository"), reconcileInBackground: false,
    preview: async ({ candidate }) => { previews++; return { status: "eligible", binding: { id: candidate.id } }; },
    prune: async input => { effects++; assert.equal(f.store.get(input.operationId).metadata.admitted, true); return { status: "removed" }; } };
  const approval = { ownerId: selected.id, candidate: { id: "selected", cursor: "selected" }, binding: { id: "selected" } };
  const upgraded = await f.make({ owners: [...old, selected] }).runApproved([approval]);
  assert.equal(upgraded.removed, 1, upgraded.reason);
  assert.equal(previews, 1); assert.equal(effects, 1);
  const after = f.store.get(before.operationId);
  assert.deepEqual(after.metadata.ownerIds, [...old.map(owner => owner.id), selected.id]);
  assert.deepEqual(after.metadata.pending, before.metadata.pending);
  assert.deepEqual(f.store.get(pending.operationId), original);
  assert.equal(after.metadata.cycle, before.metadata.cycle);
  assert.equal(after.metadata.policyVersion, before.metadata.policyVersion);
  assert.equal(after.metadata.cursor, before.metadata.cursor);
  assert.equal(after.metadata.ownerIndex, before.metadata.ownerIndex);
  assert.equal((await f.make({ owners: old }).runOnce()).reason, "retention-policy-incompatible");
  const stable = f.store.get(before.operationId);
  const foreign = [selected, ...old];
  assert.equal((await f.make({ owners: foreign }).runApproved([approval])).reason, "retention-policy-incompatible");
  assert.deepEqual(f.store.get(before.operationId), stable);
  f.store.transition(stable.operationId, { metadata: { policyVersion: 99 } }, { expectedRevision: stable.revision });
  assert.equal((await f.make({ owners: [...old, selected] }).runApproved([approval])).reason, "retention-policy-incompatible");
  assert.equal(previews, 1); assert.equal(effects, 1);
});

test("Task Git artifact appends to three/four/five canonical owners without replaying old UNKNOWN", async t => {
  for (const prefix of [3, 4, 5]) {
    const f = await setup(t, { maxUnits: 1 });
    f.owner.id = "native-merge-transport";
    f.owner.prune = async () => ({ status: "unknown", reason: "old-pending" });
    f.owner.reconcile = async () => { throw Error("old original must not run"); };
    const empty = id => ({ ...f.owner, id, list: async () => ({ items: [], done: true }) });
    const base = [empty("runtime-update-backup"), f.owner, empty("runtime-release"), empty("release-generation-transport"), empty("release-selected-repository")];
    await f.make({ owners: base.slice(0, prefix) }).runOnce();
    const before = f.store.getReadonly("storage-retention:v1");
    const original = f.store.getReadonly(before.metadata.pending[0].operationId);
    let effects = 0;
    const artifact = { ...empty("task-git-artifact"), reconcileInBackground: false,
      prune: async () => { effects++; return { status: "removed" }; } };
    const owners = [...base, artifact];
    const approval = { ownerId: artifact.id, candidate: { id: "artifact", cursor: "artifact" }, binding: { id: "artifact" } };
    const result = await f.make({ owners }).runApproved([approval]);
    assert.equal(result.removed, 1, result.reason); assert.equal(effects, 1);
    const after = f.store.getReadonly(before.operationId);
    assert.deepEqual(after.metadata.ownerIds, owners.map(owner => owner.id));
    assert.deepEqual(after.metadata.pending, before.metadata.pending);
    assert.equal(after.metadata.ownerIndex, before.metadata.ownerIndex); assert.equal(after.metadata.cursor, before.metadata.cursor);
    assert.equal(after.metadata.cycle, before.metadata.cycle); assert.deepEqual(f.store.getReadonly(original.operationId), original);
    const stable = f.store.getReadonly(before.operationId);
    assert.equal((await f.make({ owners: base }).runOnce()).reason, "retention-policy-incompatible");
    assert.equal((await f.make({ owners: [artifact, ...base] }).runApproved([approval])).reason, "retention-policy-incompatible");
    assert.deepEqual(f.store.getReadonly(before.operationId), stable); assert.equal(effects, 1);
  }
});

test("explicit-only pending owner waits for runApproved while background owners progress", async t => {
  const f = await setup(t, { maxUnits: 1 });
  let reconciles = 0;
  const selected = { ...f.owner, id: "release-selected-repository", reconcileInBackground: false,
    list: async () => ({ items: [], done: true }),
    prune: async () => ({ status: "unknown", reason: "original-unknown" }),
    reconcile: async () => { reconciles++; return { status: "removed" }; } };
  const approval = { ownerId: selected.id, candidate: { id: "selected", cursor: "selected" }, binding: { id: "selected" } };
  await f.make({ owners: [f.owner, selected] }).runApproved([approval]);
  const before = f.store.get("storage-retention:v1"), pending = before.metadata.pending[0];
  const original = f.store.get(pending.operationId);
  await f.make({ owners: [f.owner, selected] }).runOnce();
  assert.equal(reconciles, 0);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.store.get(pending.operationId), original);
  assert.deepEqual(f.store.get(before.operationId).metadata.pending, [pending]);
  await f.make({ owners: [f.owner, selected] }).runApproved([approval]);
  assert.equal(reconciles, 1);
  assert.equal(f.store.get(pending.operationId).status, "succeeded");
});

test("historical v1 v2 v3 registries can reach the exact selected append without changing old originals", async t => {
  for (const length of [1, 2, 3]) {
    const f = await setup(t, { maxUnits: 1 });
    f.owner.id = "native-merge-transport";
    f.owner.prune = async () => ({ status: "unknown", reason: "historical-original" });
    const empty = id => ({ ...f.owner, id, list: async () => ({ items: [], done: true }) });
    const historical = [f.owner, empty("runtime-release"), empty("release-generation-transport")];
    await f.make({ owners: historical.slice(0, length) }).runOnce();
    let before = f.store.get("storage-retention:v1");
    f.store.transition(before.operationId, { metadata: { policyVersion: length } }, { expectedRevision: before.revision });
    before = f.store.get(before.operationId);
    const original = f.store.get(before.metadata.pending[0].operationId);
    const selected = { ...empty("release-selected-repository"), reconcileInBackground: false,
      prune: async () => ({ status: "removed" }) };
    const owners = [empty("runtime-update-backup"), ...historical, selected];
    const result = await f.make({ owners }).runApproved([{ ownerId: selected.id,
      candidate: { id: "selected", cursor: "selected" }, binding: { id: "selected" } }]);
    assert.equal(result.removed, 1, result.reason);
    assert.deepEqual(f.store.get(original.operationId), original);
    assert.deepEqual(f.store.get(before.operationId).metadata.pending, before.metadata.pending);
    assert.deepEqual(f.store.get(before.operationId).metadata.ownerIds, owners.map(owner => owner.id));
  }
});

test("crash after artifact effect reconciles SAME operation while other owners progress", async t => {
  const f = await setup(t, { maxUnits: 2 });
  let original;
  f.owner.prune = async input => {
    if (input.candidate.id === "a") { original = input.operationId; throw new Error("lost after effect"); }
    f.calls.push(input); return { status: "retained", reason: "active-artifact" };
  };
  await f.make().runOnce();
  assert.equal(f.store.get(original).status, "reconciling");
  const reconcile = [];
  f.owner.reconcile = async input => { reconcile.push(input.operationId); return { status: "already-removed" }; };
  const restored = new MaintenanceOperationStore({ dataDir: f.root });
  await f.make({ store: restored }).runOnce();
  assert.deepEqual(reconcile, [original]);
  assert.equal(restored.get(original).status, "succeeded");
  assert.deepEqual(f.calls.map(c => c.candidate.id), ["b", "c"]);
  assert.deepEqual(restored.get("storage-retention:v1").metadata.pending, []);
});

test("one unknown result cannot starve another artifact owner", async t => {
  const f = await setup(t, { maxUnits: 2 });
  f.owner.list = async () => ({ items: [{ id: "a", cursor: "a" }], done: true });
  f.owner.prune = async () => ({ status: "unknown", reason: "lost-receipt" });
  f.owner.reconcile = async () => { throw new Error("still unknown"); };
  const other = { ...f.owner, id: "other", prune: async input => { f.calls.push(input); return { status: "removed" }; } };
  const service = f.make({ owners: [f.owner, other] });
  await service.runOnce();
  assert.equal(f.calls.length, 1);
  await service.runOnce();
  assert.equal(f.calls.length, 1, "an admitted unknown is reconciled, never replayed");
  assert.equal(service.status().pending, 1);
});

test("update and periodic cycles repeat preview but do not repeat a removed artifact effect", async t => {
  const f = await setup(t);
  let time = Date.parse("2026-10-21T00:00:00Z");
  const removed = new Set();
  f.owner.list = async () => ({ items: [{ id: "a", cursor: "a" }], done: true });
  const prune = f.owner.prune;
  f.owner.prune = async input => { removed.add(input.candidate.id); return prune(input); };
  f.owner.preview = async ({ candidate }) => removed.has(candidate.id)
    ? { status: "retained", reason: "absent" } : { status: "eligible", binding: { id: candidate.id } };
  const make = () => f.make({ now: () => new Date(time) });
  await make().runOnce();
  await make().runOnce();
  f.context.releaseId = "updated-release";
  await make().runOnce();
  time += 7 * 60 * 60_000;
  await make().runOnce();
  assert.equal(f.calls.length, 1);
});

test("release drift during preview, elapsed budget and lost lease prevent artifact effect", async t => {
  for (const mode of ["release", "budget", "lease"]) {
    const f = await setup(t);
    let clock = 0, fenced = false;
    f.owner.preview = async () => {
      if (mode === "release") f.context.releaseId = "replacement";
      if (mode === "budget") clock = 30_000;
      if (mode === "lease") fenced = true;
      return { status: "eligible", binding: { exact: true } };
    };
    f.lease.assertOwned = async () => { if (fenced) throw new Error("lost lease"); };
    await f.make({ clock: () => clock }).runOnce().catch(error => assert.match(error.message, /lost lease/u));
    assert.equal(f.calls.length, 0);
  }
});

test("coalesced run and shutdown wait for in-flight owner; stop admits no next artifact", async t => {
  const f = await setup(t);
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.owner.prune = async input => { f.calls.push(input); entered(); await gate; return { status: "removed" }; };
  const service = f.make();
  const first = service.runOnce();
  assert.equal(service.runOnce(), first);
  await ready;
  let closed = false;
  const close = service.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  release(); await close; await first;
  assert.equal(f.calls.length, 1);
});

test("restart observes a delayed preview before any artifact is admitted", async t => {
  const f = await setup(t, { maxUnits: 1 });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.owner.preview = async () => {
    entered.resolve();
    await release.promise;
    return { status: "retained", reason: "fixture-retained" };
  };
  const service = f.make();
  const flight = service.runOnce();
  try {
    await entered.promise;
    const activity = service.restartActivity();
    assert.equal(activity.phase, "preview");
    assert.equal(activity.owner, f.owner.id);
    assert.equal(activity.retentionOperationId, undefined);
    assert.ok(activity.elapsedMs >= 0);
    assert.deepEqual(f.store.get("storage-retention:v1").metadata.pending, []);
  } finally {
    release.resolve();
    await flight;
  }
  assert.equal(service.restartActivity(), null);
  assert.deepEqual(f.calls, []);
});

test("slow approved preview keeps a SAME durable unadmitted intent for the next bounded pass", async t => {
  let clock = 0, previews = 0;
  const f = await setup(t, { clock: () => clock, maxUnits: 1 });
  f.owner.preview = async ({ candidate }) => { previews++; clock += 20_001; return { status: "eligible", binding: { id: candidate.id } }; };
  const input = [{ ownerId: f.owner.id, candidate: { id: "slow", cursor: "slow" }, binding: { id: "slow" } }];
  const first = f.make(); await first.runApproved(input); await first.close();
  assert.equal(f.calls.length, 0, "elapsed admission budget still forbids an effect in the first pass");
  const pending = f.store.get("storage-retention:v1").metadata.pending;
  assert.equal(pending.length, 1, "completed preview must survive its spent budget instead of restarting forever");
  const original = f.store.get(pending[0].operationId);
  assert.equal(original.metadata.admitted, false); assert.equal(original.metadata.previewCompleted, true);
  const restarted = new MaintenanceOperationStore({ dataDir: f.root });
  const second = f.make({ store: restarted }); await second.runApproved(input); await second.close();
  assert.equal(previews, 1, "only the owning prune performs its fresh final validation after durable preview");
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].operationId, original.operationId);
  assert.equal(f.store.get(original.operationId).status, "succeeded");
});

test("prepared retention intent still refuses lost readiness, changed approval and fresh owner drift", async t => {
  for (const mode of ["unready", "approval", "owner"]) {
    let clock = 0;
    const f = await setup(t, { clock: () => clock, maxUnits: 1 });
    f.owner.preview = async ({ candidate }) => { clock += 20_001; return { status: "eligible", binding: { id: candidate.id } }; };
    const input = [{ ownerId: f.owner.id, candidate: { id: "slow", cursor: "slow" }, binding: { id: "slow" } }];
    await f.make().runApproved(input);
    const originalId = f.store.get("storage-retention:v1").metadata.pending[0].operationId;
    if (mode === "unready") f.context.ready = false;
    if (mode === "approval") input[0].binding = { id: "foreign" };
    if (mode === "owner") f.owner.prune = async () => ({ status: "retained", reason: "fresh-owner-source-changed" });
    await f.make().runApproved(input);
    assert.equal(f.calls.length, 0);
    assert.equal(f.store.latestStorageArtifactReadonly(f.owner.id, "slow").operationId, originalId);
  }
});

test("preview intake recovers child-before-parent reply loss and re-previews release drift on SAME identity", async t => {
  for (const mode of ["reply", "release", "background"]) {
    let clock = 0, previews = 0, creates = 0;
    const f = await setup(t, { clock: () => clock, maxUnits: 1 });
    f.owner.preview = async ({ candidate }) => {
      previews++; clock += 20_001;
      return { status: "eligible", binding: { id: candidate.id } };
    };
    const input = [{ ownerId: f.owner.id, candidate: { id: "a", cursor: "a" }, binding: { id: "a" } }];
    const create = f.store.create.bind(f.store);
    f.store.create = value => { if (value.operationId !== "storage-retention:v1") creates++; return create(value); };
    const transition = f.store.transition.bind(f.store);
    let lost = false;
    f.store.transition = (id, patch, options) => {
      if (mode === "reply" && !lost && id === "storage-retention:v1" && patch.metadata?.pending?.length) {
        lost = true; throw Error("lost before parent checkpoint");
      }
      return transition(id, patch, options);
    };
    const first = f.make();
    const run = service => mode === "background" ? service.runOnce() : service.runApproved(input);
    if (mode === "reply") await assert.rejects(run(first), /lost before parent/u);
    else await run(first);
    await first.close();
    assert.equal(f.calls.length, 0);
    const original = f.store.latestStorageArtifactReadonly(f.owner.id, "a");
    assert.equal(original.metadata.admitted, false);
    if (mode === "release") f.context.releaseId = "replacement";
    const restored = new MaintenanceOperationStore({ dataDir: f.root });
    const second = f.make({ store: restored });
    await run(second); await second.close();
    if (mode === "release") {
      assert.equal(f.calls.length, 0, "fresh preview spent the new release's pass budget");
      const third = f.make({ store: restored }); await run(third); await third.close();
    }
    assert.equal(previews, mode === "release" ? 2 : 1);
    assert.equal(creates, 1);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].operationId, original.operationId);
    assert.equal(restored.get(original.operationId).status, "succeeded");
  }
});

test("published retention resumes its known owners while keeping historical pending originals", async t => {
  for (const installed of [true, false]) {
    await t.test(installed ? "installed three-owner registry" : "full operational registry", async t => {
      const f = await setup(t);
      const noCandidates = async () => ({ items: [], done: true });
      const candidate = id => ({ id, cursor: id });
      const empty = id => ({ ...f.owner, id, list: noCandidates });
      const backup = empty("runtime-update-backup");
      const runtime = empty("runtime-release");
      const native = { ...f.owner, id: "native-merge-transport" };
      const archive = empty("release-generation-transport");
      const selected = empty("release-selected-repository");
      const artifact = empty("task-git-artifact");
      const active = [backup, native, runtime];
      const retainedRegistry = [...active, archive, selected, artifact];
      let oldCalls = 0, activeBatches = [];
      native.list = async () => ({ items: ["old", "new"].map(candidate), done: true });
      native.prune = async input => {
        assert.equal(input.candidate.id, "new");
        activeBatches.push(input.operationId);
        return { status: "partial", logicalBytes: 17 };
      };
      native.reconcile = async input => {
        if (input.candidate.id === "old") oldCalls++;
        else activeBatches.push(input.operationId);
        return { status: "removed" };
      };
      const hash = id => createHash("sha256").update(id).digest("hex");
      const historical = ["old", "selected-1", "selected-2", "selected-3", "selected-4", "selected-5", "selected-6", "selected-7"]
        .map((id, index) => {
          const owner = index === 0 ? native.id : selected.id;
          const target = candidate(id);
          const row = f.store.create({ operationId: "original-" + id, kind: "storage-retention",
            threadId: owner + ":" + hash(id), streamId: "agent-hub-runtime", status: "reconciling",
            phase: "partial", metadata: { version: 1, owner, candidate: target, binding: { id },
              admitted: true, previewReleaseId: "older-runtime" } });
          return { row, pending: { owner, operationId: row.operationId, candidate: target } };
        });
      const registry = retainedRegistry.map(owner => owner.id);
      f.store.create({ operationId: "storage-retention:v1", kind: "storage-retention",
        threadId: "storage-retention", streamId: "agent-hub-runtime", status: "running", metadata: {
          version: 1, policyVersion: 4, ownerIds: registry, cycle: "older-runtime:1", ownerIndex: 5, cursor: null,
          pending: historical.map(({ pending }) => pending), summary: { removed: 0, alreadyRemoved: 0, logicalBytes: 0, retained: 0, reasons: {} },
        } });
      const service = f.make({ owners: installed ? active : retainedRegistry });
      assert.equal((await service.runOnce()).state, "idle");
      assert.equal(activeBatches.length, 1);
      assert.equal((await service.runOnce()).removed, 1);
      assert.equal(activeBatches.length, 2);
      assert.equal(activeBatches[0], activeBatches[1]);
      assert.equal(oldCalls, 0);
      const after = f.store.get("storage-retention:v1");
      assert.deepEqual(after.metadata.ownerIds, registry);
      assert.deepEqual(after.metadata.pending, historical.map(({ pending }) => pending));
      for (const { row } of historical) assert.deepEqual(f.store.get(row.operationId), row);
      const foreign = f.make({ owners: [native, backup, runtime] });
      assert.equal((await foreign.runOnce()).reason, "retention-policy-incompatible");
      assert.deepEqual(f.store.get("storage-retention:v1"), after);
      const approved = await service.runApproved([{ ownerId: native.id,
        candidate: historical[0].pending.candidate, binding: historical[0].row.metadata.binding }]);
      assert.equal(approved.approved, true);
      assert.equal(oldCalls, 1);
      assert.equal(f.store.get(historical[0].row.operationId).status, "succeeded");
      assert.deepEqual(f.store.get("storage-retention:v1").metadata.pending, historical.slice(1).map(({ pending }) => pending));
      for (const { row } of historical.slice(1)) assert.deepEqual(f.store.get(row.operationId), row);
      await service.close();
    });
  }
});
