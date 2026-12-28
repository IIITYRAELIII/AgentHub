import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, rmdir, symlink, writeFile, lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { MaintenanceOperationStore } from "../../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { runtimeDatabasePath } from "../../../src/infrastructure/persistence/runtime-state-store.mjs";
import { StorageRetentionService } from "../../../src/application/storage-retention-service.mjs";
import { TaskRunRegistry } from "../../../src/domain/task-runs.mjs";
import { createStorageRetentionComposition, withStorageRetentionLease } from "../../../src/composition/storage-retention-composition.mjs";
import { backupStoppedRuntime } from "../../../src/infrastructure/persistence/runtime-maintenance-backup.mjs";
import { readInterprocessLockStatus } from "../../../src/infrastructure/process/interprocess-lock.mjs";
import { deleteVerifiedWindowsEntry } from "../../../src/infrastructure/persistence/windows-delete-verified-entry.mjs";
import { trustedWindowsPowerShellPath } from "../../../src/infrastructure/process/system-boot-identity.mjs";
import { acknowledgeScopedBackupDeletionFault, executeScopedBackupDeletion, withSealedRuntimeExecutor } from "../../../src/infrastructure/filesystem/sealed-runtime-executor.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const quiet = { log() {}, warn() {}, error() {} };

async function fixture(t, { states = [], copies = 6 } = {}) {
  const base = await mkdtemp(path.join(os.tmpdir(), "hb383-"));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = path.join(base, "AgentHub"), data = path.join(root, "data");
  await mkdir(data, { recursive: true }); await mkdir(path.join(root, "releases"));
  await writeFile(path.join(root, "current.json"), '{"current":"fixture-release","previous":null}');
  await writeFile(path.join(root, "config.json"), '{"cursor":17,"auth":"private-fixture"}');
  const store = new MaintenanceOperationStore({ dataDir: data }), backups = [];
  for (let i = 0; i < copies; i++) {
    const operationId = `update-${i}`, scratchRoot = path.join(base, `transport-${i}`);
    await mkdir(scratchRoot);
    const binding = { operationId, runtimeRoot: root, scratchRoot, target: { releaseId: `new-${i}` } };
    let original = store.create({ operationId, kind: "restart", streamId: "agent-hub-runtime", threadId: "agent-hub-runtime",
      status: "running", createdAt: `2026-01-0${i + 1}T00:00:00.000Z`, metadata: { packageHandoff: { schema: 1, binding, sha256: digest(binding) } } });
    const { sealRuntimeUpdateBackup } = await import("../../../src/infrastructure/persistence/runtime-update-backup-retention.mjs");
    const snapshot = await sealRuntimeUpdateBackup(await backupStoppedRuntime({ runtimeRoot: root,
      destination: path.join(scratchRoot, "backup"), assertStopped: async () => {} }));
    original = store.transition(operationId, { metadata: { packageBackup: snapshot } }, { expectedRevision: original.revision }).operation;
    if (states[i] === "unknown") store.transition(operationId, { status: "reconciling", outcome: "unknown" }, { expectedRevision: original.revision });
    else if (states[i] === "active") { /* retained running original */ }
    else store.settle(operationId, { succeeded: true });
    backups.push(snapshot.directory);
  }
  const lease = { assertOwned: async () => {} };
  const emptyOwner = id => ({ id, list: async () => ({ items: [], done: true }), preview: async () => ({}),
    prune: () => assert.fail("unrelated retention"), reconcile: () => assert.fail("unrelated reconciliation") });
  const composition = (overrides = {}) => createStorageRetentionComposition({ config: { dataDir: data }, store,
    taskGitWorkspaces: {
      storageRetentionOwner: () => emptyOwner("native-merge-transport"),
      artifactRetentionOwner: () => emptyOwner("task-git-artifact"),
    },
    releaseGitWorkspaces: {
      storageRetentionOwner: () => emptyOwner("release-generation-transport"),
      selectedRepositoryRetentionOwner: () => emptyOwner("release-selected-repository"),
    },
    releaseOperations: {}, taskBoard: {}, timers: { schedule() {}, clear() {} },
    readReady: () => true, readBusy: () => false, isStopping: () => false,
    health: { setDiagnosticSource() {} },
    environment: { LOCALAPPDATA: base, AGENT_HUB_RUNTIME_ROOT: root, AGENT_HUB_RELEASE_ID: "fixture-release" }, ...overrides });
  const make = async (options, now) => {
    const { RuntimeUpdateBackupRetention } = await import("../../../src/infrastructure/persistence/runtime-update-backup-retention.mjs");
    const owner = new RuntimeUpdateBackupRetention({ runtimeRoot: root, store, ...options });
    const service = new StorageRetentionService({ store, owners: [owner], logger: quiet, now,
      readContext: () => ({ ready: true, busy: false, isolated: false, releaseId: "fixture-release" }),
      withLease: fn => fn(lease) });
    return { owner, service };
  };
  const count = async () => (await Promise.all(backups.map(p => lstat(p).then(() => 1, e => { if (e.code === "ENOENT") return 0; throw e; })))).reduce((a, b) => a + b, 0);
  return { base, root, data, store, backups, make, composition, count };
}

test("backup manifest preserves exact payload spelling and rejects aliased retention entries", async t => {
  const f = await fixture(t, { copies: 1 });
  const original = f.store.getReadonly("update-0");
  const snapshot = original.metadata.packageBackup;
  const file = { ...snapshot.files[0], path: "nested/File" };
  const other = { ...file, path: "nested/other" };
  const { owner } = await f.make();
  const readPage = f.store.listPackageBackupOriginsReadonly.bind(f.store);
  let backup;
  f.store.listPackageBackupOriginsReadonly = options => {
    const page = readPage(options);
    for (const row of page.items) row.metadata.packageBackup = backup;
    return page;
  };
  const check = async (files, retentionFiles, expected) => {
    backup = { ...snapshot, files, retentionFiles };
    await owner.list({ after: "", limit: 1 });
    assert.equal(owner.status().knownBackups, expected);
    assert.equal(owner.status().unverified, 1 - expected);
  };
  await check([file, other], [other, file], 1);
  await check([file], undefined, 1);
  await check([file], [file, { ...file }], 0);
  await check([file], [{ ...file, bytes: file.bytes + 1 }], 0);
  await check([file], [{ ...file, path: "nested/../nested/File" }], 0);
  const alias = { ...file, path: "NESTED\\file" };
  await check([file], [alias], 0);
  await check([file, alias], [file, alias], process.platform === "win32" ? 0 : 1);
});

test("backup inventory lets a foreground callback run between indexed pages", async (t) => {
  const f = await fixture(t);
  const events = [];
  const store = {
    listPackageBackupOriginsReadonly(options) {
      const page = f.store.listPackageBackupOriginsReadonly(options);
      events.push(page.items.length);
      if (!options.after) setImmediate(() => events.push("foreground"));
      return page;
    },
    listInstallerStorageEvidenceReadonly: f.store.listInstallerStorageEvidenceReadonly.bind(f.store),
    isLatestUpdateBackupRetiredReadonly: f.store.isLatestUpdateBackupRetiredReadonly.bind(f.store),
  };
  const { owner } = await f.make({ store });
  const page = await owner.list({ limit: 8 });
  assert.deepEqual(events, [4, "foreground", 2]);
  assert.deepEqual(page.items.map(item => item.id), ["update-0"]);
  assert.equal(await f.count(), 6);
});

test("background backup discovery matches direct reads on indexed and legacy databases", async t => {
  const f = await fixture(t, { copies: 7 });
  const spans = [];
  const service = f.composition({ trace: { recordBestEffort: span => spans.push(span) } });
  t.after(() => service.close());
  const background = service.owners.find(owner => owner.id === "runtime-update-backup");
  const { owner: direct } = await f.make();
  const options = { after: "", limit: 8 };
  const expected = await direct.list(options);
  assert.deepEqual(expected.items.map(item => item.id), ["update-0", "update-1"]);
  assert.deepEqual(await background.list(options), expected);
  assert.deepEqual(background.status(), direct.status());
  assert.equal(spans[0].stage, "storage-update-backup-discovery");
  assert.equal(spans[0].outcome, "succeeded");
  assert.equal(spans[0].metadata.pages, 3);

  const database = new DatabaseSync(runtimeDatabasePath(f.data));
  try {
    database.exec("DROP INDEX maintenance_operations_backup_origin_idx; DROP INDEX maintenance_operations_installer_evidence_idx");
    assert.deepEqual(await background.list(options), await direct.list(options));
    assert.deepEqual(background.status(), direct.status());
    assert.equal(spans[1].metadata.pages, 2);

    database.exec("ALTER TABLE maintenance_operations RENAME TO unavailable_operations");
    const isMissingTable = { code: "ERR_SQLITE_ERROR", message: /no such table: maintenance_operations/u };
    await assert.rejects(() => direct.list(options), isMissingTable);
    await assert.rejects(() => background.list(options), isMissingTable);
    assert.equal(spans[2].outcome, "failed");
    assert.equal(spans[2].metadata.pages, 1);
    assert.deepEqual(background.status(), direct.status());
  } finally { database.close(); }
});

test("backup inventory protects each original that names the same directory", async (t) => {
  const f = await fixture(t);
  const original = f.store.getReadonly("update-0");
  const operationId = "update-0-alias";
  const binding = { ...original.metadata.packageHandoff.binding, operationId };
  const alias = f.store.create({ operationId, kind: "restart", streamId: original.streamId, threadId: original.threadId,
    status: "running", createdAt: original.createdAt, metadata: {
      packageHandoff: { ...original.metadata.packageHandoff, binding, sha256: digest(binding) },
      packageBackup: original.metadata.packageBackup
    } });
  f.store.settle(alias.operationId, { succeeded: true });
  const { owner } = await f.make();
  const page = await owner.list({ limit: 8 });
  assert.equal(owner.status().knownBackups, 7);
  assert.equal(owner.status().protected, 2);
  assert.deepEqual(page.items.map(item => item.id), ["update-1", "update-2"]);
  assert.equal(await f.count(), 6);
});

test("ordinary after-ready storage owner automatically retires six confirmed update backups to five across scratch roots", async t => {
  const f = await fixture(t), originals = Array.from({ length: 6 }, (_, i) => f.store.getReadonly(`update-${i}`));
  const service = f.composition();
  await service.runOnce();
  assert.equal(await f.count(), 5, JSON.stringify({ status: service.status(),
    child: f.store.latestStorageArtifactReadonly("runtime-update-backup", "update-0") }));
  await assert.rejects(lstat(f.backups[0]), { code: "ENOENT" });
  assert.equal(service.status().owners["runtime-update-backup"].limitMet, true);
  assert.equal(service.status().owners["runtime-update-backup"].knownBackups, 5);
  assert.deepEqual(Array.from({ length: 6 }, (_, i) => f.store.getReadonly(`update-${i}`)), originals);
  const child = f.store.latestStorageArtifactReadonly("runtime-update-backup", "update-0");
  assert.equal(child.status, "succeeded");
  await service.runOnce();
  assert.equal(await f.count(), 5);
  assert.equal(f.store.getReadonly(child.operationId).revision, child.revision);
  assert.equal(JSON.parse(await readFile(path.join(f.root, "config.json"), "utf8")).cursor, 17);
});

test("automatic backup retirement commits real deletion while an ordinary turn stays active", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t, { states: [null, "active", "unknown"] });
  const taskRuns = new TaskRunRegistry();
  const turn = taskRuns.add({ id: "ordinary-run", provider: "codex", threadId: "ordinary-thread", turnId: "ordinary-turn" });
  const spans = [];
  const service = f.composition({
    readBusy: () => taskRuns.size > 0,
    trace: { recordBestEffort: span => spans.push(span) },
  });
  const originals = f.backups.map((_, i) => f.store.getReadonly(`update-${i}`));
  const readRetainedFiles = () => Promise.all(originals.slice(1).map(original => {
    const backup = original.metadata.packageBackup;
    return Promise.all(backup.files.map(file => readFile(path.join(backup.directory, file.path))));
  }));
  const retainedBefore = await readRetainedFiles();
  const result = await service.runOnce();
  const child = f.store.latestStorageArtifactReadonly("runtime-update-backup", "update-0");
  t.diagnostic(JSON.stringify({ turnId: turn.turnId, activeRuns: taskRuns.size,
    state: result.state, reason: result.reason, childId: child?.operationId, outcome: child?.status,
    spans: spans.filter(span => span.commandId === child?.operationId).map(span => span.stage) }));
  assert.equal(child?.status, "succeeded");
  assert.equal(await f.count(), 5);
  await assert.rejects(lstat(f.backups[0]), { code: "ENOENT" });
  assert.deepEqual(await readRetainedFiles(), retainedBefore);
  assert.deepEqual(f.backups.map((_, i) => f.store.getReadonly(`update-${i}`)), originals);
  assert.equal(taskRuns.forEvent({ provider: "codex", threadId: turn.threadId, turnId: turn.turnId }), turn);
  const span = spans.find(span => span.commandId === child.operationId && span.stage === "storage-update-artifact-prune");
  for (const field of ["inventoryMs", "validationMs", "checkpointMs", "nativeDeleteMs"]) {
    assert.ok(span.metadata[field] > 0, field);
  }
  t.diagnostic(JSON.stringify({ operationId: child.operationId, ms: span.monotonicDurationMs, ...span.metadata }));
  await service.runOnce();
  assert.equal(f.store.getReadonly(child.operationId).revision, child.revision);
});

test("late UNKNOWN cancels the fast continuation earned by the same backup", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  const runs = new TaskRunRegistry();
  const timers = [];
  const service = f.composition({ readBusy: () => runs.size > 0,
    timers: { schedule: (_id, run, delay) => timers.push({ run, delay }), clear() {} } });
  t.after(() => service.close());
  const owner = service.owners.find(candidate => candidate.id === "runtime-update-backup");
  const { items: [candidate] } = await owner.list({ limit: 1 });
  const { status, binding } = await owner.preview({ candidate });
  assert.equal(status, "eligible");

  owner.maxEntries = 1;
  let nativeEffects = 0, faults = 0;
  owner.deleteEntry = async (...args) => {
    if (nativeEffects === 2) {
      faults++;
      throw Error("unconfirmed native effect");
    }
    await deleteVerifiedWindowsEntry(...args);
    nativeEffects++;
  };
  await service.runApproved([{ ownerId: owner.id, candidate, binding }]);
  const original = f.store.latestStorageArtifactReadonly(owner.id, candidate.id);
  assert.equal(original.metadata.updateBackupPrune.next, 1);

  runs.add({ id: "busy-run", provider: "codex", threadId: "busy-thread", turnId: "busy-turn" });
  service.scheduleInitial();
  timers[0].run();
  await service.runOnce();
  await new Promise(resolve => setImmediate(resolve));

  const child = f.store.getReadonly(original.operationId);
  assert.equal(nativeEffects, 2);
  assert.equal(faults, 1);
  assert.equal(child.status, "reconciling");
  assert.equal(child.metadata.lastObservation.status, "unknown");
  assert.equal(child.metadata.updateBackupPrune.next, 2);
  assert.deepEqual(child.metadata.updateBackupPrune.intent, { next: 2 });
  const root = f.store.getReadonly("storage-retention:v1");
  assert.deepEqual(root.metadata.pending.map(item => item.operationId), [child.operationId]);
  assert.equal(service.status().reason, "active-turns");
  t.diagnostic(JSON.stringify({ operationId: child.operationId, nativeEffects, faults,
    observation: child.metadata.lastObservation.status, delays: timers.map(timer => timer.delay) }));
  assert.deepEqual(timers.map(timer => timer.delay), [5000, 60_000]);
});

test("approved cleanup pauses between native entries when a turn starts and resumes the same child", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  const taskRuns = new TaskRunRegistry();
  const config = { readBusy: () => taskRuns.size > 0 };
  const service = f.composition(config);
  const owner = service.owners.find(candidate => candidate.id === "runtime-update-backup");
  const { items: [candidate] } = await owner.list({ limit: 1 });
  const preview = await owner.preview({ candidate });
  assert.equal(preview.status, "eligible");
  const selected = [{ ownerId: owner.id, candidate, binding: preview.binding }];
  const effects = [];
  let turn;
  const observeDelete = async (...args) => {
    await deleteVerifiedWindowsEntry(...args);
    effects.push(args[0]);
    if (effects.length === 1) {
      turn = taskRuns.add({ id: "ordinary-run", provider: "codex", threadId: "ordinary-thread", turnId: "ordinary-turn" });
    }
  };
  owner.deleteEntry = observeDelete;

  await service.runApproved(selected);
  const child = f.store.latestStorageArtifactReadonly(owner.id, candidate.id);
  t.diagnostic(JSON.stringify({ operationId: child?.operationId, status: child?.status,
    cursor: child?.metadata.updateBackupPrune?.next, effects: effects.length, activeRuns: taskRuns.size }));
  assert.equal(effects.length, 1);
  assert.equal(await f.count(), 6);
  assert.equal(child.status, "reconciling");
  assert.equal(child.metadata.updateBackupPrune.next, 1);
  assert.equal(child.metadata.updateBackupPrune.intent, null);
  const remaining = child.metadata.updateBackupPrune.proof.entries.length - 1;
  assert.equal((await service.runApproved(selected)).state, "deferred");
  assert.equal(f.store.getReadonly(child.operationId).revision, child.revision);

  taskRuns.remove(turn);
  const resumed = f.composition(config);
  resumed.owners.find(candidate => candidate.id === owner.id).deleteEntry = observeDelete;
  await resumed.runApproved(selected);
  const completed = f.store.latestStorageArtifactReadonly(owner.id, candidate.id);
  assert.equal(completed.operationId, child.operationId);
  assert.equal(completed.status, "succeeded");
  assert.equal(await f.count(), 5);
  assert.equal(effects.length, remaining + 1);
  assert.equal(new Set(effects).size, effects.length);
});

test("approved cleanup stops at the last guard when a turn starts before native dispatch", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  const taskRuns = new TaskRunRegistry();
  const service = f.composition({ readBusy: () => taskRuns.size > 0 });
  const owner = service.owners.find(candidate => candidate.id === "runtime-update-backup");
  const { items: [candidate] } = await owner.list({ limit: 1 });
  const { binding, status } = await owner.preview({ candidate });
  assert.equal(status, "eligible");
  owner.beforeDelete = async () => {
    taskRuns.add({ id: "ordinary-run", provider: "codex", threadId: "ordinary-thread", turnId: "ordinary-turn" });
  };
  let deleteCalls = 0;
  owner.deleteEntry = (...args) => {
    deleteCalls++;
    return deleteVerifiedWindowsEntry(...args);
  };
  await service.runApproved([{ ownerId: owner.id, candidate, binding }]);
  const child = f.store.latestStorageArtifactReadonly(owner.id, candidate.id);
  assert.equal(deleteCalls, 0);
  assert.equal(taskRuns.size, 1);
  assert.equal(await f.count(), 6);
  assert.equal(child.status, "reconciling");
  assert.equal(child.metadata.updateBackupPrune.next, 0);
  assert.equal(child.metadata.updateBackupPrune.intent, null);
});

test("stop during automatic backup retirement joins native work and later resumes the same child", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  const taskRuns = new TaskRunRegistry([{ id: "ordinary-run", provider: "codex", threadId: "ordinary-thread", turnId: "ordinary-turn" }]);
  let stopping = false;
  const config = { readBusy: () => taskRuns.size > 0, isStopping: () => stopping };
  const service = f.composition(config);
  const owner = service.owners.find(candidate => candidate.id === "runtime-update-backup");
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let effectCount = 0;
  owner.deleteEntry = async (...args) => {
    effectCount++;
    await deleteVerifiedWindowsEntry(...args);
    entered.resolve(args[0]);
    await release.promise;
  };
  const flight = service.runOnce();
  let closed;
  try {
    const deleted = await Promise.race([entered.promise, flight.then(result => assert.fail(JSON.stringify(result)))]);
    await assert.rejects(lstat(deleted), { code: "ENOENT" });
    const original = service.restartActivity();
    assert.equal(original.phase, "prune");
    assert.equal((await readInterprocessLockStatus(path.join(f.data, "storage-retention"))).status, "held");
    assert.equal(service.restartActivity().retentionOperationId, original.retentionOperationId);
    stopping = true;
    let joined = false;
    closed = service.close().then(() => { joined = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(joined, false);
    assert.equal(effectCount, 1);
  } finally {
    release.resolve();
    await (closed ?? flight);
  }
  assert.equal((await readInterprocessLockStatus(path.join(f.data, "storage-retention"))).status, "available");
  assert.equal(effectCount, 1, "stop joins the admitted delete and prevents the next entry");
  const child = f.store.latestStorageArtifactReadonly("runtime-update-backup", "update-0");
  assert.equal(child.status, "reconciling");
  assert.equal(child.metadata.updateBackupPrune.next, 1);
  assert.equal((await service.runOnce()).state, "deferred");
  stopping = false;
  await f.composition(config).runOnce();
  const completed = f.store.latestStorageArtifactReadonly("runtime-update-backup", "update-0");
  assert.equal(completed.operationId, child.operationId);
  assert.equal(completed.status, "succeeded");
  assert.equal(await f.count(), 5);
  assert.equal(taskRuns.size, 1);
});

test("active and UNKNOWN recovery backups consume protected slots and are never deleted or rewritten", async t => {
  const f = await fixture(t, { states: ["active", ...Array(5).fill("unknown")] });
  const { owner, service } = await f.make();
  const before = f.store.getReadonly("update-0");
  await service.runOnce();
  assert.equal(await f.count(), 6);
  assert.equal(owner.status().limitMet, false); assert.equal(owner.status().protected, 6);
  assert.deepEqual(f.store.getReadonly("update-0"), before);
});

test("a recreated path after confirmed backup retirement is foreign evidence, never a newly adopted copy", async t => {
  const f = await fixture(t);
  const { service } = await f.make(); await service.runOnce();
  assert.equal(await f.count(), 5);
  await mkdir(f.backups[0]); await writeFile(path.join(f.backups[0], "foreign"), "new physical directory");
  const { owner } = await f.make();
  const proposed = await owner.list({ after: null, limit: 3 });
  assert.ok(!proposed.items.some(item => item.id === "update-0"));
  assert.equal(owner.status().unverified, 1);
  assert.equal(owner.status().limitMet, false);
  assert.equal(await readFile(path.join(f.backups[0], "foreign"), "utf8"), "new physical directory");
});

test("more than three excess backups converge in bounded pages without a false cached five", async t => {
  const f = await fixture(t, { copies: 9 });
  const { owner, service } = await f.make();
  await service.runOnce();
  const remaining = await f.count();
  assert.ok(remaining > 5 && remaining >= 6, "one scheduler pass has at most three candidate effects");
  assert.equal(owner.status().knownBackups, remaining);
  assert.equal(owner.status().limitMet, false);
  for (let i = 0; i < 6 && await f.count() > 5; i++) await service.runOnce();
  assert.equal(await f.count(), 5);
  assert.equal(owner.status().limitMet, true);
});

test("extra files or empty directories and reparse backups are retained without traversal or false cap success", async t => {
  const f = await fixture(t, { states: ["unknown", "unknown", "unknown", "unknown", "unknown"] });
  // Only the newest is eligible by status, but every old root is protected.
  const foreign = path.join(f.backups[5], "extra-empty-directory"); await mkdir(foreign);
  const { owner, service } = await f.make();
  await service.runOnce();
  assert.equal(await f.count(), 6); assert.equal(owner.status().limitMet, false);
  assert.ok((await lstat(foreign)).isDirectory());
  await rm(foreign, { recursive: true });
  const outside = path.join(f.base, "foreign"); await mkdir(outside); await writeFile(path.join(outside, "keep"), "foreign");
  await rename(f.backups[5], f.backups[5] + "-saved");
  await symlink(outside, f.backups[5], process.platform === "win32" ? "junction" : "dir");
  const again = await f.make(); await again.service.runOnce();
  assert.equal(await readFile(path.join(outside, "keep"), "utf8"), "foreign");
  assert.equal(again.owner.status().limitMet, false);
});

test("lost native deletion reply reconciles absence under SAME child and never reissues the admitted entry", async t => {
  const f = await fixture(t); let once = true, first, calls = 0;
  const { owner, service } = await f.make({ deleteEntry: async (...args) => {
    calls++; if (!first) first = args[0];
    await deleteVerifiedWindowsEntry(...args);
    if (once) { once = false; throw new Error("lost native reply after effect"); }
  } });
  const firstPass = await service.runOnce();
  const child = f.store.latestStorageArtifactReadonly(owner.id, "update-0");
  assert.equal(child.status, "reconciling"); assert.equal(calls, 1);
  assert.equal(firstPass.partialBatches, 1);
  assert.equal(child.metadata.updateBackupPrune.next, 1);
  assert.equal(child.metadata.updateBackupPrune.intent, null);
  await assert.rejects(lstat(first), { code: "ENOENT" });
  const reopened = await f.make({ store: new MaintenanceOperationStore({ dataDir: f.data }) });
  await reopened.service.runOnce();
  const settled = f.store.getReadonly(child.operationId);
  assert.equal(settled.status, "succeeded");
  assert.equal(await f.count(), 5);
  assert.equal(settled.operationId, child.operationId);
});

test("a joined native reply fault cannot turn the next undispatched file into UNKNOWN", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  let nativeRequests = 0;
  const { owner, service } = await f.make({ deleteEntry: async (target, identity, { operationId }) => {
    nativeRequests++;
    const source = fileURLToPath(new URL("../../../src/infrastructure/persistence/windows-delete-verified-entry.cs", import.meta.url));
    const { SystemRoot, TEMP, TMP, PATH } = process.env;
    await executeScopedBackupDeletion(source, trustedWindowsPowerShellPath(process.env), { SystemRoot, TEMP, TMP, PATH },
      operationId, { ...identity, path: target }, () => { throw Error("fixture lost successful delete reply"); });
  } });
  const [candidate] = (await owner.list({ after: null, limit: 1 })).items;
  const { binding } = await owner.preview({ candidate });
  await withSealedRuntimeExecutor(async () => {
    await service.runApproved([{ ownerId: owner.id, candidate, binding }]);
    const original = f.store.latestStorageArtifactReadonly(owner.id, candidate.id);
    // Discovery can see the same pending original while its faulted producer is
    // still fenced in the enclosing pass. No intent may be written for a new file.
    await owner.reconcile({ candidate, binding, operationId: original.operationId });
    const progress = f.store.getReadonly(original.operationId).metadata.updateBackupPrune;
    assert.equal(nativeRequests, 1);
    assert.equal(progress.next, 1);
    assert.equal(progress.intent, null);
    assert.ok((await lstat(progress.proof.entries[1].file)).isFile());
  });
  const original = f.store.latestStorageArtifactReadonly(owner.id, candidate.id);
  const reopened = await f.make({ store: new MaintenanceOperationStore({ dataDir: f.data }) });
  await withSealedRuntimeExecutor(() => reopened.service.runOnce());
  assert.equal(f.store.getReadonly(original.operationId).status, "succeeded");
  assert.equal(await f.count(), 5);
});

test("SQLite contention at the deletion checkpoint never repeats the native effect", async t => {
  const f = await fixture(t);
  const writer = new DatabaseSync(runtimeDatabasePath(f.data));
  const deletions = new Set();
  let held = false, release, checked = false;
  try {
    const { owner, service } = await f.make({ deleteEntry: async (target, ...args) => {
      assert.equal(deletions.has(target), false);
      deletions.add(target);
      await deleteVerifiedWindowsEntry(target, ...args);
      if (checked) return;
      checked = true;
      writer.exec("BEGIN IMMEDIATE");
      held = true;
      release = setTimeout(() => { writer.exec("ROLLBACK"); held = false; }, 90);
    } });
    await withSealedRuntimeExecutor(() => service.runOnce());
    const receipt = f.store.latestStorageArtifactReadonly(owner.id, "update-0");
    assert.equal(receipt.status, "succeeded");
    assert.equal(receipt.metadata.updateBackupPrune.receipt.entries, deletions.size);
    assert.equal(await f.count(), 5);
  } finally {
    clearTimeout(release);
    if (held) writer.exec("ROLLBACK");
    writer.close();
  }
});

test("reopen confirms a persisted delete intent after an interrupted checkpoint", async t => {
  const f = await fixture(t);
  const journal = new MaintenanceOperationStore({ dataDir: f.data });
  const transition = journal.transition.bind(journal);
  let first, interrupted = false;
  journal.transition = (id, patch, options) => {
    if (!interrupted && patch.metadata?.updateBackupPrune?.next === 1) {
      interrupted = true;
      throw Error("fixture stopped after native deletion and before saving evidence");
    }
    return transition(id, patch, options);
  };
  const started = await f.make({ store: journal, deleteEntry: async (target, ...args) => {
    first ??= target;
    await deleteVerifiedWindowsEntry(target, ...args);
  } });
  await withSealedRuntimeExecutor(() => started.service.runOnce());
  const original = f.store.latestStorageArtifactReadonly(started.owner.id, "update-0");
  assert.ok(interrupted);
  assert.deepEqual(original.metadata.updateBackupPrune.intent, { next: 0 });
  assert.equal(original.status, "reconciling");
  await assert.rejects(lstat(first), { code: "ENOENT" });

  const reopened = await f.make({ store: new MaintenanceOperationStore({ dataDir: f.data }),
    deleteEntry: async (target, ...args) => {
      assert.notEqual(target, first);
      await deleteVerifiedWindowsEntry(target, ...args);
    } });
  await withSealedRuntimeExecutor(() => reopened.service.runOnce());
  assert.equal(f.store.getReadonly(original.operationId).status, "succeeded");
  assert.equal(await f.count(), 5);
});

test("the completed receipt stays terminal if refreshing the backup census fails after deletion", async t => {
  const f = await fixture(t);
  const journal = new MaintenanceOperationStore({ dataDir: f.data });
  const inventory = journal.listPackageBackupOriginsReadonly.bind(journal);
  let rootRemoved = false;
  journal.listPackageBackupOriginsReadonly = options => {
    if (rootRemoved) throw Error("fixture census unavailable");
    return inventory(options);
  };
  const { owner, service } = await f.make({ store: journal, deleteEntry: async (target, ...args) => {
    await deleteVerifiedWindowsEntry(target, ...args);
    if (target === f.backups[0]) rootRemoved = true;
  } });
  const [candidate] = (await owner.list({ after: null, limit: 1 })).items;
  const { binding } = await owner.preview({ candidate });
  await withSealedRuntimeExecutor(() => service.runApproved([{ ownerId: owner.id, candidate, binding }]));
  assert.ok(rootRemoved);
  assert.equal(await f.count(), 5);
  const child = f.store.latestStorageArtifactReadonly(owner.id, candidate.id);
  assert.equal(child.status, "succeeded");
  assert.equal(child.metadata.result.status, "removed");
  assert.equal(owner.status().limitMet, false);
});

for (const loseNativeReply of [false, true]) test(
  `the final cursor and receipt survive a failed checkpoint (${loseNativeReply ? "absence readback" : "native reply"})`, async t => {
    const f = await fixture(t);
    const journal = new MaintenanceOperationStore({ dataDir: f.data });
    const transition = journal.transition.bind(journal);
    journal.transition = (id, patch, options) => {
      if (patch.metadata?.updateBackupPrune?.complete) throw Error("fixture lost final checkpoint");
      return transition(id, patch, options);
    };
    const first = await f.make({ store: journal, deleteEntry: async (target, ...args) => {
      await deleteVerifiedWindowsEntry(target, ...args);
      if (loseNativeReply && target === f.backups[0]) throw Error("fixture lost root deletion reply");
    } });
    await withSealedRuntimeExecutor(() => first.service.runOnce());
    const original = f.store.latestStorageArtifactReadonly(first.owner.id, "update-0");
    const progress = original.metadata.updateBackupPrune;
    assert.equal(await f.count(), 5);
    assert.equal(progress.next, progress.proof.entries.length - 1);
    assert.deepEqual(progress.intent, { next: progress.next });
    assert.equal(progress.proof.entries[progress.next].file, f.backups[0]);
    const reopened = await f.make({ deleteEntry: () => assert.fail("repeat root delete") });
    await withSealedRuntimeExecutor(() => reopened.service.runOnce());
    const settled = f.store.getReadonly(original.operationId);
    assert.equal(settled.status, "succeeded");
    assert.equal(settled.metadata.updateBackupPrune.receipt.entries, progress.proof.entries.length);
    assert.equal(settled.metadata.updateBackupPrune.receipt.logicalBytes, progress.logicalBytes);
    assert.equal(await f.count(), 5);
  },
);

test("reopen compacts a legacy final cursor only under its exact absent root and ancestry", async t => {
  const f = await fixture(t);
  const journal = new MaintenanceOperationStore({ dataDir: f.data });
  const transition = journal.transition.bind(journal);
  journal.transition = (id, patch, options) => {
    const completed = patch.metadata?.updateBackupPrune;
    if (!completed?.complete) return transition(id, patch, options);
    const prior = journal.getReadonly(id).metadata.updateBackupPrune;
    const legacy = { ...completed, proof: prior.proof, complete: false };
    delete legacy.receipt;
    assert.equal(transition(id, { metadata: { updateBackupPrune: legacy } }, options).applied, true);
    throw Error("fixture stopped after legacy final cursor");
  };
  const first = await f.make({ store: journal });
  await withSealedRuntimeExecutor(() => first.service.runOnce());
  const original = f.store.latestStorageArtifactReadonly(first.owner.id, "update-0");
  const saved = original.metadata.updateBackupPrune;
  assert.equal(saved.next, saved.proof.entries.length);
  assert.equal(saved.intent, null);
  assert.equal(await f.count(), 5);

  const reopened = await f.make({ deleteEntry: () => assert.fail("legacy cursor admitted a delete") });
  const replay = () => reopened.owner.reconcile({
    candidate: original.metadata.candidate, binding: original.metadata.binding, operationId: original.operationId,
  });
  const drift = { ...saved, proof: { ...saved.proof, parents: saved.proof.parents.slice(1) } };
  assert.equal(f.store.transition(original.operationId, { metadata: { updateBackupPrune: drift } },
    { expectedRevision: original.revision }).applied, true);
  assert.equal((await replay()).status, "unknown");
  const drifted = f.store.getReadonly(original.operationId);
  assert.equal(f.store.transition(original.operationId, { metadata: { updateBackupPrune: saved } },
    { expectedRevision: drifted.revision }).applied, true);
  const parent = path.dirname(f.backups[0]), aside = parent + "-saved";
  await rename(parent, aside);
  await mkdir(parent);
  assert.equal((await replay()).status, "unknown");
  await rmdir(parent);
  await rename(aside, parent);
  await mkdir(f.backups[0]);
  const foreign = path.join(f.backups[0], "foreign");
  await writeFile(foreign, "preserve foreign root");
  assert.equal((await replay()).status, "unknown");
  assert.equal(await readFile(foreign, "utf8"), "preserve foreign root");
  await rm(foreign);
  await rmdir(f.backups[0]);
  await reopened.service.runOnce();
  const settled = f.store.getReadonly(original.operationId);
  assert.equal(settled.status, "succeeded");
  assert.equal(settled.metadata.result.status, "already-removed");
  assert.equal(settled.metadata.updateBackupPrune.receipt.logicalBytes, saved.logicalBytes);
  assert.equal(await f.count(), 5);
});

test("failed delete with existing entry stays UNKNOWN and is not blindly retried", async t => {
  const f = await fixture(t); let calls = 0;
  let time = Date.UTC(2026, 11, 28, 5, 58);
  const { owner, service } = await f.make({
    deleteEntry: async () => { calls++; throw new Error("failure before native receipt"); },
  }, () => new Date(time));
  await service.runOnce(); await service.runOnce();
  assert.equal(calls, 1); assert.equal(await f.count(), 6);
  assert.equal(owner.status().limitMet, false);
  const original = f.store.latestStorageArtifactReadonly(owner.id, "update-0");
  assert.equal(original.status, "reconciling");
  assert.equal(original.metadata.lastObservation.observation, "entry-present");
  const entry = original.metadata.updateBackupPrune.proof.entries[0];
  await rename(entry.file, entry.file + "-kept");
  await writeFile(entry.file, "replacement");
  time += 6 * 60 * 60_000 - 1;
  await service.runOnce();
  assert.deepEqual(f.store.getReadonly(original.operationId).metadata.lastObservation, original.metadata.lastObservation);
  time++;
  const result = await service.runOnce();
  assert.equal(result.sleepingBackups, 1);
  assert.equal(calls, 1);
  assert.equal(f.store.getReadonly(original.operationId).metadata.lastObservation.observation, "entry-changed");
  assert.equal(await readFile(entry.file, "utf8"), "replacement");
});

test("one scoped native producer retires exact entries of the same backup child", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  const originals = [];
  const { owner, service } = await f.make({ deleteEntry: async (target, identity, options) => {
    originals.push(options.operationId);
    return deleteVerifiedWindowsEntry(target, identity, options);
  } });
  await withSealedRuntimeExecutor(() => service.runOnce());
  const result = f.store.latestStorageArtifactReadonly(owner.id, "update-0");
  assert.equal(result.status, "succeeded");
  assert.ok(originals.length > 1);
  assert.deepEqual([...new Set(originals)], [result.operationId]);
  assert.equal(await f.count(), 5);
  assert.equal(owner.status().limitMet, true);
});

test("a scoped backup fault blocks relaunch and is only acknowledged for its own operation", { skip: process.platform !== "win32" }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "verified-backup-native-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, "file");
  await writeFile(target, "original remains");
  const info = await lstat(target, { bigint: true });
  const identity = { dev: info.dev, ino: info.ino, size: info.size, directory: false };
  const options = { operationId: "same-original" };
  const run = operationId => withSealedRuntimeExecutor(async () => {
    let nativeFault;
    await assert.rejects(deleteVerifiedWindowsEntry(target, { ...identity, size: 0 }, options), error => {
      nativeFault = error;
      return /identity mismatch: size/u.test(error.message);
    });
    acknowledgeScopedBackupDeletionFault(operationId, nativeFault);
    await assert.rejects(deleteVerifiedWindowsEntry(target, identity, options), error => error === nativeFault);
  });
  await run(options.operationId);
  await assert.rejects(run("different-original"), /identity mismatch: size/u);
  assert.equal(await readFile(target, "utf8"), "original remains");
});

test("the last backup producer's handled native fault preserves the retention pass result", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  let calls = 0;
  const { owner, service } = await f.make({ deleteEntry: async (target, identity, options) => {
    calls++;
    return deleteVerifiedWindowsEntry(target, { ...identity, size: BigInt(identity.size) + 1n }, options);
  } });
  service.withLease = operation => withStorageRetentionLease(f.data, operation);

  const result = await service.runOnce();
  const child = f.store.latestStorageArtifactReadonly(owner.id, "update-0");
  assert.equal(result.state, "idle");
  assert.equal(result.pending, 1);
  assert.equal(result.removed, 0);
  assert.equal(child.status, "reconciling");
  assert.equal(child.outcome, "unknown");
  assert.equal(await f.count(), 6);

  await service.runOnce();
  assert.equal(calls, 1);
  assert.equal(f.store.latestStorageArtifactReadonly(owner.id, "update-0").operationId, child.operationId);
});

test("ancestor replacement with a junction preserves foreign bytes before the native deletion port", async t => {
  const f = await fixture(t); let switched = false, calls = 0;
  const outside = path.join(f.base, "outside"); await mkdir(outside);
  await writeFile(path.join(outside, "runtime.sqlite"), "foreign bytes");
  const { owner, service } = await f.make({
    beforeDelete: async target => {
      if (!switched && target.relative.startsWith(`data${path.sep}`)) {
        switched = true;
        const parent = path.dirname(target.file);
        await rename(parent, parent + "-saved");
        await symlink(outside, parent, process.platform === "win32" ? "junction" : "dir");
      }
    }, deleteEntry: async (...args) => { calls++; await deleteVerifiedWindowsEntry(...args); } });
  await service.runOnce();
  assert.equal(switched, true);
  assert.equal(await readFile(path.join(outside, "runtime.sqlite"), "utf8"), "foreign bytes");
  assert.equal(owner.status().limitMet, false);
  const before = calls; await service.runOnce(); assert.equal(calls, before);
});
