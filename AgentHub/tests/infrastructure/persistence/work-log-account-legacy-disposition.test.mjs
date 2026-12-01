import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, lstat, rm, link, symlink, open } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { WorkLogAccountLegacyDisposition } from "../../../src/infrastructure/persistence/work-log-account-backup-retention.mjs";
import { MaintenanceOperationStore } from "../../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { deleteVerifiedLegacySnapshot } from "../../../src/infrastructure/persistence/windows-delete-verified-entry.mjs";

const receipt = { requestId: "explicit-test-discard-original", textSha256: "a".repeat(64) };
const exists = p => lstat(p).then(() => true, e => { if (e.code === "ENOENT") return false; throw e; });
async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-legacy-disposition-"));
  t.after(async () => { assert.ok(path.basename(root).startsWith("hub-legacy-disposition-")); await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); });
  const data = path.join(root, "data"); await mkdir(path.join(data, "migrations"), { recursive: true });
  const databaseFile = path.join(data, "journal.sqlite");
  function sqlite(file, ledger = "9") {
    const db = new DatabaseSync(file);
    try {
      db.exec("CREATE TABLE journal_records(provider TEXT,thread_id TEXT,turn_id TEXT,completed_at_ms INTEGER,record_json TEXT,PRIMARY KEY(provider,thread_id,turn_id)); CREATE TABLE journal_store_meta(key TEXT PRIMARY KEY,value TEXT)");
      db.prepare("INSERT INTO journal_store_meta VALUES('ledger_version',?)").run(ledger);
      db.prepare("INSERT INTO journal_records VALUES('codex','thread','turn',1,?)").run(JSON.stringify({ accountKey: "synthetic", marker: path.basename(path.dirname(file)) }));
    } finally { db.close(); }
  }
  sqlite(databaseFile); const liveHash = createHash("sha256").update(await readFile(databaseFile)).digest("hex");
  await writeFile(path.join(root, "current.json"), JSON.stringify({ current: "owned-test-runtime" }));
  const files = [];
  for (let n = 0; n < 5; n++) {
    const directory = path.join(data, "migrations", `work-log-account-2026-10-14T10-00-0${n}-000Z`);
    await mkdir(directory); const file = path.join(directory, "journal.sqlite"); sqlite(file); files.push(file);
  }
  const store = new MaintenanceOperationStore({ dataDir: data });
  const readContext = async () => ({ ready: true, releaseId: "owned-test-runtime", isolated: false, busy: false });
  const owner = new WorkLogAccountLegacyDisposition({ runtimeRoot: root, databaseFile, store, readContext, ...options });
  const input = { decisionId: "test-loss-of-two-old-rollback-points", intent: "discard-older-rollback-points", targets: files.slice(0, 2), keep: files.slice(2) };
  return { root, data, databaseFile, store, owner, input, files, liveHash };
}

test("explicit native retirement keeps three SQLite anchors/current state, persists originals and repeats without another effect", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), preview = await f.owner.preview(f.input);
  const before = await Promise.all(f.input.keep.map(p => readFile(p)));
  const result = await f.owner.retire({ ...preview, decisionReceipt: receipt });
  assert.equal(result.status, "removed"); assert.equal(result.outcomes.length, 2);
  for (const p of f.input.targets) assert.equal(await exists(p), false);
  for (let n = 0; n < 3; n++) assert.deepEqual(await readFile(f.input.keep[n]), before[n]);
  assert.equal(createHash("sha256").update(await readFile(f.databaseFile)).digest("hex"), f.liveHash);
  const db = new DatabaseSync(f.databaseFile, { readOnly: true });
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='work_log_account_backup_receipts'").get().n, 0); } finally { db.close(); }
  for (const { operationId } of result.outcomes) {
    const o = f.store.get(operationId); assert.equal(o.status, "succeeded"); assert.equal(o.metadata.intent, null);
    assert.equal(o.metadata.intentionalOlderRollbackLoss, true); assert.equal(o.metadata.originalMigrationReceipts, "absent-not-adopted");
    assert.ok(o.metadata.timings.nativeAndJoinMs > 0);
  }
  const again = await f.owner.retire({ ...preview, decisionReceipt: receipt });
  assert.deepEqual(again.outcomes.map(x => x.status), ["already-removed", "already-removed"]);
});

test("changed kept SQLite bytes, context, duplicate targets and foreign paths refuse before native effect", async t => {
  let calls = 0; const f = await fixture(t, { deleteEntry: async () => { calls++; } });
  const preview = await f.owner.preview(f.input);
  await writeFile(path.join(f.root, "current.json"), JSON.stringify({ current: "another-runtime" }));
  await assert.rejects(f.owner.retire({ ...preview, decisionReceipt: receipt }), /context-mismatch/);
  await writeFile(path.join(f.root, "current.json"), JSON.stringify({ current: "owned-test-runtime" }));
  const anchorDb = new DatabaseSync(f.input.keep[0]); anchorDb.exec("INSERT INTO journal_store_meta VALUES('changed','yes')"); anchorDb.close();
  await assert.rejects(f.owner.retire({ ...preview, decisionReceipt: receipt }), /kept-anchor-changed/);
  assert.equal(calls, 0); assert.equal(await exists(f.input.targets[0]), true);
  await assert.rejects(f.owner.preview({ ...f.input, targets: [f.input.keep[0]] }), /duplicate-or-kept-target/);
  await assert.rejects(f.owner.preview({ ...f.input, targets: [f.databaseFile] }), /exact-snapshot-path/);
});

test("missing/corrupt anchor, hardlinks and redirected snapshot refuse preview", async t => {
  const f = await fixture(t);
  await writeFile(f.input.keep[0], "not a sqlite snapshot");
  await assert.rejects(f.owner.preview(f.input), /standalone-sqlite/);
  const g = await fixture(t); const alias = path.join(g.root, "alias.sqlite"); await link(g.input.targets[0], alias);
  await assert.rejects(g.owner.preview(g.input), /file-unproven/);
  const h = await fixture(t); const target = h.input.targets[0], moved = path.join(h.root, "outside");
  await mkdir(moved); await writeFile(path.join(moved, "journal.sqlite"), await readFile(target));
  await rm(path.dirname(target), { recursive: true }); await symlink(moved, path.dirname(target), "junction");
  await assert.rejects(h.owner.preview(h.input), /directory-redirected/);
});

test("a legacy snapshot acquired by the canonical receipt owner is not disposed", async t => {
  let calls = 0; const f = await fixture(t, { deleteEntry: async () => { calls++; } });
  const preview = await f.owner.preview(f.input), db = new DatabaseSync(f.databaseFile);
  try {
    db.exec("CREATE TABLE work_log_account_backup_receipts(directory_name TEXT)");
    db.prepare("INSERT INTO work_log_account_backup_receipts VALUES(?)").run(path.basename(path.dirname(f.input.targets[0])));
  } finally { db.close(); }
  await assert.rejects(f.owner.retire({ ...preview, decisionReceipt: receipt }), /now-has-receipt-owner/);
  await assert.rejects(f.owner.preview(f.input), /now-has-receipt-owner/);
  assert.equal(calls, 0); assert.equal(await exists(f.input.targets[0]), true);
});

test("lost native reply retains SAME intent/unknown, stops following file and never retries deletion", { skip: process.platform !== "win32" }, async t => {
  let calls = 0;
  const f = await fixture(t, { deleteEntry: async (...args) => { calls++; await deleteVerifiedLegacySnapshot(...args); throw Error("lost native reply"); } });
  const preview = await f.owner.preview(f.input), result = await f.owner.retire({ ...preview, decisionReceipt: receipt });
  assert.equal(result.status, "unknown"); assert.equal(calls, 1);
  assert.equal(await exists(f.input.targets[0]), false); assert.equal(await exists(f.input.targets[1]), true);
  const original = f.store.get(result.operationId); assert.equal(original.status, "reconciling"); assert.ok(original.metadata.intent);
  const again = await f.owner.retire({ ...preview, decisionReceipt: receipt });
  assert.equal(again.status, "unknown"); assert.equal(again.operationId, result.operationId); assert.equal(calls, 1);
  await assert.rejects(f.owner.retire({ ...preview, decisionReceipt: { ...receipt, requestId: "changed-original" } }), /original-binding-changed/);
  const changed = { ...preview.plan, decisionId: "another-decision-after-unknown" };
  await assert.rejects(f.owner.retire({ plan: changed, sha256: createHash("sha256").update(JSON.stringify(changed)).digest("hex"), decisionReceipt: receipt }), /original-still-unresolved/);
  assert.equal(calls, 1);
});

test("durable intent persistence refusal never enters native deletion", async t => {
  let calls = 0; const f = await fixture(t, { deleteEntry: async () => { calls++; } });
  const preview = await f.owner.preview(f.input), transition = f.store.transition.bind(f.store);
  f.store.transition = (...args) => { if (args[1].metadata?.intent) throw Error("synthetic persistence unavailable"); return transition(...args); };
  await assert.rejects(f.owner.retire({ ...preview, decisionReceipt: receipt }), /persistence unavailable/);
  assert.equal(calls, 0); for (const p of f.input.targets) assert.equal(await exists(p), true);
});

test("native failure plus classification persistence failure preserve both errors and the admitted original", async t => {
  const f = await fixture(t, { deleteEntry: async () => { throw Error("native original failure"); } });
  const preview = await f.owner.preview(f.input), transition = f.store.transition.bind(f.store);
  f.store.transition = (...args) => { if (args[1].status === "reconciling") throw Error("settlement persistence failure"); return transition(...args); };
  await assert.rejects(f.owner.retire({ ...preview, decisionReceipt: receipt }), e => e instanceof AggregateError
    && e.errors[0].message === "native original failure" && e.errors[1].message === "settlement persistence failure");
  const active = f.store.activeFor({ kind: "storage-retention", streamId: "agent-hub-runtime",
    threadId: "work-log-account-legacy-disposition:" + createHash("sha256").update(JSON.stringify(path.resolve(f.input.targets[0]).toLowerCase())).digest("hex") });
  assert.ok(active.metadata.intent); assert.equal(active.status, "running");
  const again = await f.owner.retire({ ...preview, decisionReceipt: receipt }); assert.equal(again.status, "unknown");
});

test("native fullhash/ADS/changed retained anchor controls preserve the exact target", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), { plan } = await f.owner.preview(f.input), target = plan.files[0];
  await assert.rejects(deleteVerifiedLegacySnapshot(target.path, { ...target, sha256: "0".repeat(64) }, plan.anchors), /Legacy full hash changed/);
  assert.equal(await exists(target.path), true);
  await writeFile(target.path + ":unowned", "synthetic ADS");
  await assert.rejects(deleteVerifiedLegacySnapshot(target.path, target, plan.anchors), /named streams refused/);
  assert.equal(await exists(target.path), true);
  const g = await fixture(t), next = await g.owner.preview(g.input);
  await writeFile(g.input.keep[0], "changed");
  await assert.rejects(deleteVerifiedLegacySnapshot(next.plan.files[0].path, next.plan.files[0], next.plan.anchors), /identity changed|full hash changed/);
  assert.equal(await exists(g.input.targets[0]), true);
});

test("an existing writer on either target or retained anchor prevents native retirement", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), { plan } = await f.owner.preview(f.input), target = plan.files[0];
  for (const file of [target.path, plan.anchors[0].path]) {
    const writer = await open(file, "r+");
    try { await assert.rejects(deleteVerifiedLegacySnapshot(target.path, target, plan.anchors), /exclusive file open refused/); }
    finally { await writer.close(); }
    assert.equal(await exists(target.path), true);
  }
});
