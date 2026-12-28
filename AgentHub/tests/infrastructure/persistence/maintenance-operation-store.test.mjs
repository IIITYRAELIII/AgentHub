import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { MaintenanceOperationStore } from "../../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { restartFailureProjection } from "../../../src/domain/maintenance-operation.mjs";

test("cold legacy archive lookup observes absent optional maintenance schema without initializing it", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub385-cold-archive-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "runtime.sqlite"), database = new DatabaseSync(file);
  database.exec("CREATE TABLE retained_fixture (value TEXT)");
  database.close();
  const before = await readFile(file), store = new MaintenanceOperationStore({ dataDir: directory });
  assert.equal(store.latestStorageArtifactReadonly("native-merge-transport", "legacy:repository"), null);
  assert.equal(store.isLatestUpdateBackupRetiredReadonly("legacy:backup", "digest"), false);
  assert.deepEqual(await readFile(file), before);
  const verify = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(verify.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='maintenance_operations'").get().n, 0); }
  finally { verify.close(); }
});

async function legacyMaintenance(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-legacy-maintenance-"));
  const file = path.join(dataDir, "runtime.sqlite");
  const database = new DatabaseSync(file);
  t.after(async () => { database.close(); await rm(dataDir, { recursive: true, force: true }); });
  database.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE maintenance_operations (
      operation_id TEXT PRIMARY KEY, kind TEXT NOT NULL, stream_id TEXT NOT NULL,
      thread_id TEXT NOT NULL, provider_turn_id TEXT, status TEXT NOT NULL,
      revision INTEGER NOT NULL, operation_json TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX maintenance_operations_provider_turn_idx
      ON maintenance_operations(kind, thread_id, provider_turn_id, updated_at DESC);
  `);
  const store = new MaintenanceOperationStore({ dataDir });
  const scope = { streamId: "agent-hub-runtime", threadId: "thread" };
  store.create({ ...scope, operationId: "a", kind: "restart", metadata: { packageBackup: {} } });
  store.create({ ...scope, operationId: "b", kind: "storage-retention", metadata: { installerStorageEvidence: {} } });
  store.create({ ...scope, operationId: "c", kind: "restart" });
  database.exec("UPDATE maintenance_operations SET operation_json='{', revision=77 WHERE operation_id='c'");
  const rows = () => database.prepare("SELECT * FROM maintenance_operations ORDER BY operation_id").all();
  const layout = () => database.prepare("SELECT wr FROM pragma_table_list WHERE name='maintenance_operations'").get().wr;
  return { database, dataDir, store, rows, layout };
}

test("maintenance storage keeps original bytes, invalid evidence, indexes and concurrent WAL readers", async t => {
  const { database, dataDir, store, rows, layout } = await legacyMaintenance(t);
  const pages = owner => [
    owner.listPackageBackupOriginsReadonly({ limit: 1 }),
    owner.listPackageBackupOriginsReadonly({ after: "a" }),
    owner.listInstallerStorageEvidenceReadonly(),
  ];
  const indexes = () => database.prepare(`
    SELECT name, sql FROM sqlite_schema WHERE tbl_name='maintenance_operations' AND type='index'
      AND sql IS NOT NULL ORDER BY name
  `).all();
  const prior = pages(store), originals = rows(), definitions = indexes();
  database.exec("BEGIN");
  assert.equal(layout(), 1);
  assert.equal(store.migrateOperationStorage(), true);
  assert.equal(layout(), 1);
  assert.deepEqual(rows(), originals);
  database.exec("COMMIT");
  assert.equal(layout(), 0);
  assert.deepEqual(rows(), originals);
  assert.deepEqual(indexes().map(row => row.name), definitions.map(row => row.name));
  const reopened = new MaintenanceOperationStore({ dataDir });
  assert.equal(reopened.migrateOperationStorage(), false);
  assert.deepEqual(pages(reopened), prior);
  assert.equal(database.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  assert.throws(() => database.exec("UPDATE maintenance_operations SET operation_id=NULL WHERE operation_id='a'"), /NOT NULL/u);
});

test("maintenance layout leaves dependent schemas alone and retries after a failed migration", async t => {
  const { store, database, rows, layout } = await legacyMaintenance(t);
  const originals = rows();
  database.exec("CREATE VIEW custom_operations AS SELECT * FROM maintenance_operations");
  assert.equal(store.migrateOperationStorage(), false);
  database.exec("DROP VIEW custom_operations; CREATE INDEX custom_idx ON maintenance_operations(thread_id)");
  assert.equal(store.migrateOperationStorage(), false);
  database.exec("DROP INDEX custom_idx; BEGIN IMMEDIATE");
  assert.throws(() => store.migrateOperationStorage(), /locked/u);
  database.exec("ROLLBACK");
  // An unrelated broken view prevents SQLite from renaming the replacement
  // after the old table has been dropped inside the transaction.
  database.exec("CREATE VIEW unrelated AS SELECT * FROM missing_source");
  assert.throws(() => store.migrateOperationStorage(), /missing_source/u);
  assert.equal(layout(), 1);
  assert.deepEqual(rows(), originals);
  database.exec("DROP VIEW unrelated");
  assert.equal(store.migrateOperationStorage(), true);
  assert.equal(layout(), 0);
  assert.deepEqual(rows(), originals);
});

test("skipping a custom provider turn index preserves its tie order for compaction", async t => {
  const { store, database } = await legacyMaintenance(t);
  database.exec(`
    DROP INDEX maintenance_operations_provider_turn_idx;
    CREATE INDEX maintenance_operations_provider_turn_idx
      ON maintenance_operations(kind, thread_id, provider_turn_id, updated_at DESC, operation_id DESC);
  `);
  const target = { threadId: "thread", kind: "context-compaction", providerTurnId: "same" };
  for (const operationId of ["tie-z", "tie-b"]) {
    store.create({
      ...target, operationId, streamId: "stream", createdAt: "2026-01-02T03:04:05Z",
      metadata: { dedicatedProviderTurn: operationId === "tie-z" },
    });
  }
  assert.equal(store.migrateOperationStorage(), false);
  assert.equal(store.forProviderTurn(target).operationId, "tie-z");
  assert.equal(store.forProviderTurn(target).metadata.dedicatedProviderTurn, true);
});

test("provider turn ties keep the legacy operation ID order after migration", async t => {
  const { store, database } = await legacyMaintenance(t);
  const target = { threadId: "thread", kind: "context-compaction", providerTurnId: "same" };
  const add = operationId => store.create({
    ...target, operationId, streamId: "stream", createdAt: "2026-01-02T03:04:05Z",
  });
  add("tie-z");
  add("tie-b");
  assert.equal(store.forProviderTurn(target).operationId, "tie-b");
  assert.equal(store.migrateOperationStorage(), true);
  add("tie-a");
  assert.equal(store.forProviderTurn(target).operationId, "tie-a");
  const legacyQuery = database.prepare(`
    SELECT operation_json FROM maintenance_operations
    WHERE kind = ? AND thread_id = ? AND provider_turn_id = ?
    ORDER BY updated_at DESC LIMIT 1
  `);
  assert.equal(JSON.parse(legacyQuery.get(target.kind, target.threadId, target.providerTurnId).operation_json).operationId, "tie-a");
});

test("receipt metadata filtering only examines the newest exact child", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub471-receipt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new MaintenanceOperationStore({ dataDir: directory });
  const owner = "runtime-update-backup", candidateId = "backup";
  const scope = { kind: "storage-retention", streamId: "agent-hub-runtime",
    threadId: `${owner}:${createHash("sha256").update(candidateId).digest("hex")}`,
    createdAt: "2026-11-30T10:00:00.000Z" };
  const completed = { updateBackupPrune: { complete: true } };
  store.create({ ...scope, operationId: "older", metadata: completed });
  store.create({ ...scope, operationId: "receipt-a", metadata: completed });
  const latest = store.create({ ...scope, operationId: "receipt-b",
    metadata: { updateBackupPrune: { complete: false } } });
  store.create({ ...scope, operationId: "receipt-z", streamId: "foreign", metadata: completed });
  const options = { matchesMetadata: metadata => metadata?.updateBackupPrune?.complete === true };
  assert.deepEqual(store.latestStorageArtifactReadonly(owner, candidateId), latest);
  assert.equal(store.latestStorageArtifactReadonly(owner, candidateId, options), null);
  const writer = new DatabaseSync(path.join(directory, "runtime.sqlite"));
  try {
    writer.exec("BEGIN IMMEDIATE");
    const write = writer.prepare("UPDATE maintenance_operations SET operation_json=? WHERE operation_id=?");
    const finished = { ...latest, metadata: completed };
    write.run(JSON.stringify(finished), latest.operationId);
    assert.equal(store.latestStorageArtifactReadonly(owner, candidateId, options), null);
    writer.exec("COMMIT");
    assert.deepEqual(store.latestStorageArtifactReadonly(owner, candidateId, options), finished);
    write.run(JSON.stringify({ ...finished, revision: 0 }), latest.operationId);
    assert.equal(store.latestStorageArtifactReadonly(owner, candidateId, options), null);
    write.run("{", latest.operationId);
    assert.equal(store.latestStorageArtifactReadonly(owner, candidateId, options), null);
  } finally { writer.close(); }
});

test("backup census rejects nonmatching inline receipts before decoding and preserves exact retirement", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-backup-receipt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "runtime.sqlite");
  const store = new MaintenanceOperationStore({ dataDir: directory });
  const owner = "runtime-update-backup", candidateId = "backup", snapshotDigest = "d".repeat(64);
  const scope = { kind: "storage-retention", streamId: "agent-hub-runtime",
    threadId: `${owner}:${createHash("sha256").update(candidateId).digest("hex")}`,
    createdAt: "2026-12-01T10:00:00.000Z" };
  const binding = { snapshotDigest };
  const complete = { binding, updateBackupPrune: { complete: true } };
  store.create({ ...scope, operationId: "receipt-a", metadata: complete });
  const latest = store.create({ ...scope, operationId: "receipt-b", status: "reconciling", outcome: "unknown",
    metadata: { binding, updateBackupPrune: { complete: false, proof: { entries: ["x".repeat(256 * 1024)] } },
      result: { status: "unknown" } } });
  store.create({ ...scope, operationId: "receipt-z", streamId: "foreign", metadata: complete });
  const read = () => store.isLatestUpdateBackupRetiredReadonly(candidateId, snapshotDigest);
  const parse = JSON.parse, decoded = [];
  JSON.parse = (...args) => { decoded.push(Buffer.byteLength(args[0])); return parse(...args); };
  try { assert.equal(read(), false); } finally { JSON.parse = parse; }
  assert.deepEqual(decoded, []);
  assert.deepEqual(store.getReadonly(latest.operationId), latest);

  const writer = new DatabaseSync(file);
  try {
    const write = writer.prepare("UPDATE maintenance_operations SET operation_json=? WHERE operation_id=?");
    const put = (metadata, changes = {}) => write.run(JSON.stringify({ ...latest, metadata, ...changes }), latest.operationId);
    writer.exec("BEGIN IMMEDIATE");
    put(complete);
    assert.equal(read(), false);
    writer.exec("COMMIT");
    assert.equal(read(), true);
    JSON.parse = (...args) => { decoded.push(Buffer.byteLength(args[0])); return parse(...args); };
    try { assert.equal(store.isLatestUpdateBackupRetiredReadonly(candidateId, "f".repeat(64)), false); }
    finally { JSON.parse = parse; }
    assert.deepEqual(decoded, []);
    for (const status of ["removed", "already-removed", "unknown", "retained"]) {
      put({ binding, result: { status } });
      assert.equal(read(), status === "removed" || status === "already-removed", status);
    }
    put({ binding, updateBackupPrune: { complete: 1 } });
    assert.equal(read(), false);
    put(complete, { revision: 0 });
    assert.equal(read(), false);
    write.run("{", latest.operationId);
    assert.equal(read(), false);
    write.run(JSON.stringify({ ...latest, metadata: { binding } }).replace(/}$/, `,"metadata":${JSON.stringify(complete)}}`),
      latest.operationId);
    assert.equal(read(), true, "legacy JSON uses the last occurrence of a duplicate field");
    write.run(JSON.stringify({ ...latest, metadata: complete }, null, 2).replace('"complete"', '"compl\\u0065te"'),
      latest.operationId);
    assert.equal(read(), true, "escaped keys are decoded by the existing reader");
    write.run(JSON.stringify({ ...latest, metadata: { binding, result: { status: "removed" } } })
      .replace('"removed"', '"remov\\u0065d"'), latest.operationId);
    assert.equal(read(), true, "escaped status is decoded by the existing reader");
  } finally { writer.close(); }
});

test("backup original discovery pages are read-only under a live SQLite writer reservation", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub383-originals-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new MaintenanceOperationStore({ dataDir: directory });
  for (let i = 0; i < 35; i++) store.create({ operationId: `backup-${String(i).padStart(2, "0")}`,
    kind: "restart", streamId: "agent-hub-runtime", threadId: "agent-hub-runtime",
    metadata: { packageBackup: { directory: `unexamined-${i}` } } });
  store.create({ operationId: "ordinary", kind: "restart", streamId: "s", threadId: "t" });
  const writer = new DatabaseSync(path.join(directory, "runtime.sqlite"));
  try {
    writer.exec("BEGIN IMMEDIATE");
    writer.prepare("DELETE FROM maintenance_operations WHERE operation_id='backup-00'").run();
    const first = store.listPackageBackupOriginsReadonly({ limit: 1000 });
    assert.equal(first.items.length, 32); assert.equal(first.done, false);
    assert.equal(first.items[0].operationId, "backup-00");
    const cooperative = store.listPackageBackupOriginsReadonly({ cooperative: true });
    assert.deepEqual(cooperative.items, first.items.slice(0, 4));
    assert.equal(cooperative.cursor, "backup-03");
    assert.equal(cooperative.done, false);
    const last = store.listPackageBackupOriginsReadonly({ after: first.cursor });
    assert.equal(last.items.length, 3); assert.equal(last.done, true);
    const options = { cooperative: true, after: "backup-30" };
    const exact = store.listPackageBackupOriginsReadonly(options);
    const draining = store.listPackageBackupOriginsReadonly({ ...options, lookahead: false });
    assert.equal(exact.done, true);
    assert.deepEqual(draining, { ...exact, done: false });
    assert.deepEqual(store.listPackageBackupOriginsReadonly({ cooperative: true, lookahead: false, after: draining.cursor }),
      { items: [], cursor: "backup-34", done: true });
    assert.equal(store.latestStorageArtifactReadonly("runtime-update-backup", "backup-00"), null);
  } finally { writer.exec("ROLLBACK"); writer.close(); }
  const legacy = new DatabaseSync(path.join(directory, "runtime.sqlite"));
  try { legacy.exec("DROP INDEX maintenance_operations_backup_origin_idx"); }
  finally { legacy.close(); }
  assert.deepEqual(store.listPackageBackupOriginsReadonly({ cooperative: true }),
    store.listPackageBackupOriginsReadonly());
});

test("indexed backup discovery preserves legacy cursor, invalid rows and installer evidence", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub471-indexed-discovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "runtime.sqlite");
  const store = new MaintenanceOperationStore({ dataDir: directory });
  const runtime = { streamId: "agent-hub-runtime", threadId: "agent-hub-runtime" };
  for (const [operationId, kind, metadata] of [
    ["backup-a", "restart", { packageBackup: {} }],
    ["backup-b", "restart", { autonomousInstaller: {} }],
    ["backup-invalid", "restart", {}],
    ["backup-excluded", "restart", {}],
    ["evidence-a", "storage-retention", { installerStorageEvidence: { result: "sample" } }],
    ["evidence-invalid", "storage-retention", {}],
  ]) {
    store.create({ ...runtime, operationId, kind, metadata });
  }
  store.create({ operationId: "evidence-foreign", kind: "storage-retention",
    streamId: "other", threadId: "other", metadata: { installerStorageEvidence: {} } });
  const indexes = ["maintenance_operations_backup_origin_idx", "maintenance_operations_installer_evidence_idx"];
  const schemaIndexes = () => {
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      const names = reader.prepare("SELECT name FROM sqlite_schema WHERE type='index'").all();
      return names.map(({ name }) => name).filter((name) => indexes.includes(name)).sort();
    } finally { reader.close(); }
  };
  const writer = new DatabaseSync(file);
  try {
    writer.exec(`DROP INDEX ${indexes[0]}; DROP INDEX ${indexes[1]};`);
    writer.prepare("UPDATE maintenance_operations SET operation_json = ? WHERE operation_id LIKE '%-invalid'").run("{");
  } finally { writer.close(); }
  const reopened = new MaintenanceOperationStore({ dataDir: directory });
  const read = () => ({
    first: reopened.listPackageBackupOriginsReadonly({ limit: 2 }),
    last: reopened.listPackageBackupOriginsReadonly({ after: "backup-b", limit: 2 }),
    evidence: reopened.listInstallerStorageEvidenceReadonly(),
  });
  const legacy = read();
  assert.deepEqual(schemaIndexes(), [], "read-only discovery never migrates the legacy database");
  assert.deepEqual(legacy.first.items.map(({ operationId }) => operationId), ["backup-a", "backup-b"]);
  assert.equal(legacy.first.cursor, "backup-b");
  assert.equal(legacy.first.done, false);
  assert.deepEqual(legacy.last.items, [{ operationId: "backup-invalid", invalid: true }]);
  assert.equal(legacy.last.cursor, "backup-invalid");
  assert.equal(legacy.last.done, true);
  assert.deepEqual(legacy.evidence.items.map(({ operationId }) => operationId), ["evidence-a"]);
  reopened.create({ ...runtime, operationId: "backup-excluded", kind: "restart" });
  assert.deepEqual(schemaIndexes(), indexes);
  assert.deepEqual(read(), legacy);
});

test("exact provider-turn reads retain dedicated identity across restart and concurrent WAL writes", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-maintenance-turn-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const original = new MaintenanceOperationStore({ dataDir: directory });
  const operation = original.create({
    kind: "context-compaction", streamId: "stream-1", threadId: "thread-1",
    providerTurnId: "dedicated-turn", metadata: { dedicatedProviderTurn: true },
    status: "succeeded", phase: "completed",
  });
  const restored = new MaintenanceOperationStore({ dataDir: directory });
  assert.equal(restored.get(operation.operationId).status, "succeeded");
  const writer = new DatabaseSync(path.join(directory, "runtime.sqlite"));
  try {
    writer.exec("BEGIN IMMEDIATE");
    writer.prepare("UPDATE maintenance_operations SET status = 'failed' WHERE operation_id = ?")
      .run(operation.operationId);
    const identity = { kind: "context-compaction", threadId: "thread-1", providerTurnId: "dedicated-turn" };
    const exact = restored.forProviderTurn(identity);
    assert.equal(exact.operationId, operation.operationId);
    assert.equal(exact.metadata.dedicatedProviderTurn, true);
    assert.equal(exact.status, "succeeded");
    assert.equal(restored.get(operation.operationId).status, "succeeded");
    assert.equal(restored.forProviderTurn({ ...identity, threadId: "thread-2" }), null);
    assert.equal(restored.forProviderTurn({ ...identity, providerTurnId: "inline-turn" }), null);
    assert.equal(restored.forProviderTurn({ ...identity, kind: "restart" }), null);
    assert.equal(restored.forProviderTurn({ ...identity, providerTurnId: "" }), null);
    assert.throws(() => restored.create({
      operationId: "blocked-write", kind: "context-compaction", streamId: "stream-1",
      threadId: "thread-1", providerTurnId: "next-turn",
    }), /database is locked|SQLITE_BUSY/u);
    assert.equal(restored.get("blocked-write"), null);
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
  assert.equal(restored.create({
    operationId: "blocked-write", kind: "context-compaction", streamId: "stream-1",
    threadId: "thread-1", providerTurnId: "next-turn",
  }).revision, 1, "retry after writer release keeps the original operation identity");
});

test("process death recovers running work as unknown, never as running fact", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-maintenance-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const times = [
    "2026-08-25T10:00:00.000Z",
    "2026-08-25T10:01:00.000Z",
  ];
  const store = new MaintenanceOperationStore({
    dataDir: directory,
    idFactory: () => "operation-crash",
    now: () => times.shift() ?? "2026-08-25T10:02:00.000Z",
  });
  const started = store.create({
    kind: "context-compaction",
    streamId: "stream-1",
    threadId: "thread-1",
    status: "running",
    phase: "compacting",
  });

  const recovered = store.recoverInterrupted({ operationIds: [started.operationId] });

  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].status, "reconciling");
  assert.equal(recovered[0].outcome, "unknown");
  assert.equal(recovered[0].revision, 2);
  assert.deepEqual(recovered[0].blockers, ["authoritative-state-unknown"]);
  assert.equal(store.activeFor({
    kind: "context-compaction",
    streamId: "stream-1",
    threadId: "thread-1",
  })?.status, "reconciling");
});

test("scoped active lookup preserves original order and committed visibility before and after indexing", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-maintenance-active-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "runtime.sqlite");
  const scope = { kind: "restart", streamId: "agent-hub-installer", threadId: "runtime-root" };
  const at = "2026-11-30T03:00:00.000Z";
  const store = new MaintenanceOperationStore({ dataDir: directory, now: () => at });
  const first = store.create({ ...scope, operationId: "a-active", status: "blocked" });
  const last = store.create({ ...scope, threadId: "legacy-fixture", operationId: "z-active", status: "requested" });
  store.create({ ...scope, operationId: "later-terminal", status: "succeeded", updatedAt: "2026-11-30T04:00:00.000Z" });
  store.create({ ...scope, operationId: "later-other", threadId: "other-root", status: "running",
    updatedAt: "2026-11-30T05:00:00.000Z" });
  const writer = new DatabaseSync(file);
  try {
    // Historical stores could persist multiple active originals in one scope.
    writer.prepare(`UPDATE maintenance_operations SET thread_id = ?, operation_json = ?
      WHERE operation_id = ?`).run(scope.threadId, JSON.stringify({ ...last, threadId: scope.threadId }), last.operationId);
    writer.exec("DROP INDEX IF EXISTS maintenance_operations_active_scope_idx");
    const reopened = new MaintenanceOperationStore({ dataDir: directory, now: () => at });
    writer.exec("BEGIN IMMEDIATE");
    try {
      writer.prepare("UPDATE maintenance_operations SET status = 'failed' WHERE operation_id = ?").run(first.operationId);
      assert.equal(reopened.activeForReadonly(scope).operationId, first.operationId);
    } finally {
      writer.exec("ROLLBACK");
    }
    assert.equal(reopened.activeFor(scope).operationId, first.operationId);
    assert.equal(reopened.latestRestart(scope).operationId, first.operationId);
    const changed = reopened.transition(last.operationId, { status: "running" }, { expectedRevision: last.revision });
    assert.equal(changed.applied, true);
    assert.equal(reopened.activeForReadonly(scope).operationId, last.operationId);
    reopened.settle(last.operationId, { succeeded: true });
    reopened.settle(first.operationId, { succeeded: false });
    assert.equal(reopened.activeForReadonly(scope), null);
  } finally {
    writer.close();
  }
});

test("a second new installer original cannot reserve a scope with active work", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-installer-admission-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const scope = { kind: "restart", streamId: "agent-hub-installer", threadId: "runtime-root" };
  const store = new MaintenanceOperationStore({ dataDir });
  const other = new MaintenanceOperationStore({ dataDir });
  const input = { ...scope, operationId: "original-wait", status: "running" };
  const waiting = store.create(input);
  assert.deepEqual(other.create(input), waiting);
  assert.throws(() => other.create({ ...input, operationId: "other-installer" }), /Another installer operation/u);
  assert.equal(other.getReadonly("other-installer"), null);
  store.settle(waiting.operationId, { succeeded: false });
  assert.equal(other.create({ ...input, operationId: "other-installer" }).status, "running");
});

test("a reordered stale transition cannot overwrite a newer revision", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-maintenance-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new MaintenanceOperationStore({
    dataDir: directory,
    idFactory: () => "operation-reorder",
  });
  const started = store.create({
    kind: "restart",
    streamId: "stream-1",
    threadId: "thread-1",
    status: "running",
    phase: "cutover",
  });
  const unknown = store.transition(started.operationId, {
    status: "reconciling",
    phase: "reconciling",
    blockers: ["authoritative-state-unknown"],
    outcome: "unknown",
  }, { expectedRevision: 1 });
  const stale = store.transition(started.operationId, {
    status: "succeeded",
    phase: "completed",
  }, { expectedRevision: 1 });

  assert.equal(unknown.applied, true);
  assert.equal(stale.applied, false);
  assert.equal(stale.reason, "stale-revision");
  assert.equal(store.get(started.operationId).status, "reconciling");
});

test("legacy restart migration is guarded and keeps exact scope", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-maintenance-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let nextId = 0;
  const store = new MaintenanceOperationStore({
    dataDir: directory,
    idFactory: () => "legacy-" + (++nextId),
  });
  const legacy = {
    requestedAt: "2026-08-25T09:00:00.000Z",
    waitingForRuns: true,
    chatId: 10,
    messageId: 20,
  };

  const migrated = store.migrateLegacyRestart(legacy, {
    streamId: "stream-exact",
    threadId: "thread-exact",
  });
  const repeated = store.migrateLegacyRestart(legacy, {
    streamId: "stream-other",
    threadId: "thread-other",
  });

  assert.equal(migrated.streamId, "stream-exact");
  assert.equal(migrated.threadId, "thread-exact");
  assert.equal(migrated.status, "blocked");
  assert.equal(repeated, null);
  assert.equal(nextId, 1);
});

test("restart recovery lookup never crosses Stream or Thread scope", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-maintenance-scope-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new MaintenanceOperationStore({ dataDir: directory });
  store.create({
    operationId: "restart-scope-a",
    kind: "restart",
    streamId: "stream-a",
    threadId: "thread-a",
  });

  assert.equal(store.latestRestart({ streamId: "stream-b", threadId: "thread-a" }), null);
  assert.equal(store.latestRestart({ streamId: "stream-a", threadId: "thread-b" }), null);
  assert.equal(
    store.latestRestart({ streamId: "stream-a", threadId: "thread-a" })?.operationId,
    "restart-scope-a",
  );
});

test("a recent failed restart explains itself until a later restart succeeds", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-maintenance-restart-failure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let clock = Date.parse("2026-09-13T19:30:00.000Z");
  const store = new MaintenanceOperationStore({ dataDir: directory, now: () => new Date(clock).toISOString() });
  const since = "2026-09-13T19:00:00.000Z";

  const failed = store.create({ kind: "restart", streamId: "stream-a", threadId: "thread-a", status: "requested", phase: "requested" });
  clock += 1_000;
  store.settle(failed.operationId, {
    succeeded: false,
    phase: "failed",
    metadata: { error: "replacement bot 84 exited before becoming ready" },
  });
  const failure = restartFailureProjection(store.latestSettledRestart({ since }));
  assert.equal(failure.operationId, failed.operationId);
  assert.equal(failure.error, "replacement bot 84 exited before becoming ready");
  assert.ok(failure.failedAt);
  assert.equal(store.latestSettledRestart({ since: "2026-09-13T20:00:00.000Z" }), null);

  const database = new DatabaseSync(path.join(directory, "runtime.sqlite"));
  try {
    database.exec("DROP INDEX IF EXISTS maintenance_operations_settled_restart_idx");
  } finally { database.close(); }
  const upgraded = new MaintenanceOperationStore({ dataDir: directory, now: () => new Date(clock).toISOString() });
  clock += 60_000;
  const succeeded = upgraded.create({ kind: "restart", streamId: "stream-a", threadId: "thread-a", status: "requested", phase: "requested" });
  upgraded.create({ kind: "context-compaction", streamId: "stream-a", threadId: "thread-a", status: "succeeded" });
  assert.equal(upgraded.latestSettledRestart({ since }).operationId, failed.operationId);
  clock += 1_000;
  upgraded.settle(succeeded.operationId, { succeeded: true, phase: "completed" });
  const competing = upgraded.create({ kind: "restart", streamId: "stream-b", threadId: "thread-b", status: "failed" });
  assert.ok(upgraded.latestSettledRestart().revision > competing.revision);
  assert.equal(upgraded.latestSettledRestart({ since }).operationId, succeeded.operationId);
  assert.equal(restartFailureProjection(upgraded.latestSettledRestart({ since })), null);
});

test("a failed restart remains visible on a complete timestamp and revision tie", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-maintenance-restart-tie-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const at = "2026-09-13T19:30:00.000Z";
  const store = new MaintenanceOperationStore({ dataDir: directory, now: () => at });
  const restart = { kind: "restart", streamId: "stream-a", threadId: "thread-a" };
  const succeeded = store.settle(store.create({ ...restart, operationId: "a-success" }).operationId,
    { succeeded: true });
  const failed = store.settle(store.create({ ...restart, operationId: "z-failure" }).operationId,
    { succeeded: false, metadata: { error: "replacement failed" } });
  assert.equal(succeeded.updatedAt, failed.updatedAt);
  assert.equal(succeeded.revision, failed.revision);
  assert.equal(restartFailureProjection(store.latestSettledRestart({ since: at }))?.operationId, failed.operationId);
});
