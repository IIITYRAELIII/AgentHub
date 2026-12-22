import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RuntimeReleaseRetention } from "../../../src/infrastructure/filesystem/runtime-release-retention.mjs";
import { captureRuntimeReleaseBinding, readRuntimePointer, withRuntimeInstallationLease,
  writeRuntimePointer } from "../../../src/infrastructure/filesystem/runtime-installation-custody.mjs";
import { MAX_RETIRED_RUNTIMES, runtimePointerTransition } from "../../../src/infrastructure/filesystem/runtime-release-retention-policy.mjs";
import { retireSealedRuntimeRelease } from "../../../src/infrastructure/filesystem/sealed-runtime-release.mjs";
import { StorageRetentionService } from "../../../src/application/storage-retention-service.mjs";
import { MaintenanceOperationStore } from "../../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { createStorageRetentionComposition, withStorageRetentionLease } from "../../../src/composition/storage-retention-composition.mjs";
import { TaskRunRegistry } from "../../../src/domain/task-runs.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const execute = promisify(execFile);
async function generatedCache(f) {
  const python = (await execute("python", ["-I", "-S", "-B", "-c", "import sys; print(sys.executable)"])).stdout.trim();
  const source = Buffer.from("def transcribe():\n    return 'fixture only'\n");
  const file = path.join(f.body, "whisper_runtime.py"), manifestFile = path.join(f.body, "runtime-manifest.json");
  await writeFile(file, source);
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  manifest.files.push({ path: "whisper_runtime.py", bytes: source.length, sha256: hash(source) });
  await writeFile(manifestFile, JSON.stringify(manifest));
  const binding = await captureRuntimeReleaseBinding(f.body, "runtime-1");
  const pointer = await readRuntimePointer(f.runtimeRoot);
  pointer.runtimeRetention.retired = [{ ...pointer.runtimeRetention.retired[0], ...binding }];
  await writeRuntimePointer(f.runtimeRoot, pointer);
  f.candidate = (await f.owner.list({ limit: 3, context: f.context })).items[0];
  f.owner.pythonExe = python;
  const cache = (await execute(python, ["-I", "-S", "-B", "-c",
    "import py_compile,sys; print(py_compile.compile(sys.argv[1], doraise=True))", file])).stdout.trim();
  return { file, cache, manifest: await readFile(manifestFile) };
}
async function fixture(t, count = 2) {
  const parent = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(parent, "runtime-retirement-"));
  const runtimeRoot = path.join(root, "AgentHub"), sourceRoot = path.join(root, "source");
  await mkdir(sourceRoot);
  t.after(async () => {
    assert.equal(path.dirname(root), parent);
    assert.equal((await lstat(root)).isSymbolicLink(), false);
    const alias = path.join(root, "logical-runtime");
    const aliasInfo = await lstat(alias).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (aliasInfo) {
      assert.equal(aliasInfo.isSymbolicLink(), true);
      assert.equal(await realpath(alias), await realpath(runtimeRoot));
      await rm(alias);
    }
    await rm(root, { recursive: true });
  });
  const release = async (number, filesCount = 1, metadata = {}) => {
    const releaseId = metadata.releaseId ?? `runtime-${number}`, body = path.join(runtimeRoot, "releases", releaseId);
    await mkdir(path.join(body, "assets"), { recursive: true });
    const files = [];
    for (let n = 0; n < filesCount; n++) {
      const relative = `assets/${String(n).padStart(3, "0")}.txt`, bytes = Buffer.from(`known fixture ${n}`);
      await writeFile(path.join(body, relative), bytes);
      files.push({ path: relative, bytes: bytes.length, sha256: hash(bytes) });
    }
    await writeFile(path.join(body, "runtime-manifest.json"), JSON.stringify({ releaseId, sourceRoot, directories: ["assets"], files, ...metadata }));
    return { body, binding: await captureRuntimeReleaseBinding(body, releaseId) };
  };
  let pointer = {};
  for (let n = 1; n <= 3; n++) {
    const entry = await release(n, n === 1 ? count : 1);
    pointer = runtimePointerTransition({ pointer, installed: entry.binding }).pointer;
  }
  await writeRuntimePointer(runtimeRoot, pointer);
  const context = { ready: true, isolated: false, releaseId: "runtime-3" };
  await mkdir(path.join(root, "maintenance"));
  const store = new MaintenanceOperationStore({ dataDir: path.join(root, "maintenance") });
  t.after(() => store.close?.());
  const owner = new RuntimeReleaseRetention({ runtimeRoot, readOperation: id => store.get(id) });
  const candidate = (await owner.list({ limit: 3, context })).items[0];
  assert.equal(candidate.releaseId, "runtime-1");
  const service = new StorageRetentionService({ store, owners: [owner], maxUnits: 1,
    readContext: () => context, withLease: fn => fn({ assertOwned: async () => {} }) });
  return { root, runtimeRoot, sourceRoot, release, owner, context, candidate, store, service,
    body: path.join(runtimeRoot, "releases/runtime-1") };
}

test("installed retention frees a full queue behind a busy Git owner while the ordinary turn continues", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t);
  const pinnedSource = await f.release(4);
  const prepared = await f.release(5, 1, { sourceRoot: pinnedSource.body });
  const panel = await f.release(6);
  const toBeReplaced = await f.release(7);
  const before = await readRuntimePointer(f.runtimeRoot);
  before.localWindowRelease = panel.binding.releaseId;
  const retired = before.runtimeRetention.retired;
  Object.assign(retired[0], { operationId: randomUUID(), phase: "pruning" });
  const missingOriginal = retired[0].operationId;
  retired.push({ ...pinnedSource.binding, retiredAt: before.updatedAt });
  retired.push({ ...toBeReplaced.binding, retiredAt: before.updatedAt });
  for (let i = 3; i < MAX_RETIRED_RUNTIMES; i++) retired.push({
    ...retired[0], releaseId: `reserved-${i}`, dispositionOperationId: "held-by-disposition",
  });
  await writeRuntimePointer(f.runtimeRoot, before);
  const runs = new TaskRunRegistry();
  const turn = runs.add({ id: "ordinary-run", provider: "codex", threadId: "ordinary-thread", turnId: "ordinary-turn" });
  const ownerIds = ["runtime-update-backup", "native-merge-transport", "runtime-release",
    "release-generation-transport", "release-selected-repository", "task-git-artifact"];
  const now = new Date();
  f.store.create({ operationId: "storage-retention:v1", kind: "storage-retention", streamId: "agent-hub-runtime",
    threadId: "storage-retention", metadata: { version: 1, policyVersion: 4, ownerIds, pending: [],
      retainedHistoricalPending: [], cycle: `${f.context.releaseId}:${Math.floor(now.getTime() / (6 * 60 * 60_000))}`,
      ownerIndex: 1, cursor: "last-transport", summary: { removed: 0, alreadyRemoved: 0, logicalBytes: 0, retained: 0, reasons: {} } } });
  const guarded = id => ({ id, list: () => assert.fail(`${id} must wait until idle`),
    preview: () => assert.fail("busy owner preview"), prune: () => assert.fail("busy owner prune"),
    reconcile: () => assert.fail("busy owner reconcile") });
  let stopping = false;
  const spans = [];
  const service = createStorageRetentionComposition({
    config: { dataDir: f.store.dataDir }, store: f.store, taskBoard: {},
    taskGitWorkspaces: { storageRetentionOwner: () => guarded(ownerIds[1]), artifactRetentionOwner: () => guarded(ownerIds[5]) },
    releaseGitWorkspaces: { storageRetentionOwner: () => guarded(ownerIds[3]), selectedRepositoryRetentionOwner: () => guarded(ownerIds[4]) },
    readReady: () => true, readBusy: () => runs.size > 0, isStopping: () => stopping,
    health: { setDiagnosticSource() {} }, trace: { recordBestEffort: span => spans.push(span) },
    environment: { LOCALAPPDATA: f.root, AGENT_HUB_RUNTIME_ROOT: f.runtimeRoot, AGENT_HUB_RELEASE_ID: f.context.releaseId },
  });
  service.now = () => now;
  t.after(() => service.close());
  const runtime = service.owners.find(owner => owner.id === "runtime-release");
  const prune = runtime.prune.bind(runtime);
  const preview = runtime.preview.bind(runtime);
  let replacement;
  runtime.preview = async input => {
    const outcome = await preview(input);
    if (!replacement && input.candidate.releaseId === toBeReplaced.binding.releaseId && outcome.status === "eligible") {
      await rename(toBeReplaced.body, path.join(f.root, "superseded-body"));
      replacement = await f.release(7);
    }
    return outcome;
  };
  let stopBeforePrune = true;
  runtime.prune = async input => {
    if (!stopBeforePrune || input.candidate.id !== f.candidate.id) return prune(input);
    const preparedManifest = path.join(prepared.body, "runtime-manifest.json");
    const open = fs.open;
    const mock = t.mock.method(fs, "open", async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file === preparedManifest) {
        const close = handle.close.bind(handle);
        handle.close = async () => { await close(); stopping = true; };
      }
      return handle;
    });
    syncBuiltinESMExports();
    try { return await prune(input); }
    finally { mock.mock.restore(); syncBuiltinESMExports(); }
  };
  let result;
  for (let i = 0; i < MAX_RETIRED_RUNTIMES && !stopping; i++) {
    result = await service.runOnce();
    assert.notEqual(result.reason, "active-turns", "a later runnable package owner must get its discovery pass");
  }
  assert.ok(stopping);
  assert.ok(await readFile(path.join(f.body, "assets/000.txt")));
  const child = f.store.latestStorageArtifactReadonly("runtime-release", f.candidate.id);
  assert.ok(child, "the admitted attempt survives cutover");
  // The cutover boundary prevents new work while stopping remains set.
  assert.equal((await service.runOnce()).reason, "runtime-not-ready-or-isolated");
  stopBeforePrune = false;
  stopping = false;
  for (let i = 0; i < MAX_RETIRED_RUNTIMES; i++) {
    result = await service.runOnce();
    if (result.removed === 1 && result.reason === "active-turns") break;
  }
  assert.equal(result.removed, 1);
  await assert.rejects(lstat(f.body), { code: "ENOENT" });
  assert.equal(f.store.getReadonly(missingOriginal), null);
  const final = await readRuntimePointer(f.runtimeRoot);
  assert.equal(final.runtimeRetention.retired.length, MAX_RETIRED_RUNTIMES - 1);
  assert.ok(final.runtimeRetention.retired.some(record => record.releaseId === pinnedSource.binding.releaseId));
  assert.ok(final.runtimeRetention.retired.some(record => record.releaseId === toBeReplaced.binding.releaseId));
  assert.ok(replacement, "discovery attempted the exact original before its replacement");
  assert.notDeepEqual(replacement.binding.root, toBeReplaced.binding.root);
  assert.equal(replacement.binding.manifestSha256, toBeReplaced.binding.manifestSha256);
  assert.ok(await readFile(path.join(replacement.body, "assets/000.txt")));
  assert.equal(f.store.latestStorageArtifactReadonly("runtime-release", f.candidate.id).operationId, child.operationId);
  assert.equal(f.store.getReadonly(child.operationId).metadata.result.status, "removed");
  for (const id of [final.current, final.previous, panel.binding.releaseId, pinnedSource.binding.releaseId, prepared.binding.releaseId]) {
    assert.ok(await readFile(path.join(f.runtimeRoot, "releases", id, "runtime-manifest.json")));
  }
  const parent = f.store.get("storage-retention:v1");
  assert.equal(parent.metadata.ownerIndex, 1);
  assert.equal(parent.metadata.cursor, "last-transport");
  assert.equal(runs.forEvent({ provider: "codex", threadId: turn.threadId, turnId: turn.turnId }), turn);
  t.diagnostic(JSON.stringify({ operationId: child.operationId, turnId: turn.turnId, queueBefore: MAX_RETIRED_RUNTIMES,
    queueAfter: final.runtimeRetention.retired.length, prunePhaseMs: spans.reduce((total, span) => total + (span.metadata.pruneMs ?? 0), 0) }));
});

test("missing maintenance receipt resumes the exact partially pruned body under durable fresh admission", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t, 66);
  const pointer = await readRuntimePointer(f.runtimeRoot);
  const orphanedOperationId = randomUUID();
  const original = pointer.runtimeRetention.retired[0];
  Object.assign(original, { phase: "pruning", operationId: orphanedOperationId });
  await writeRuntimePointer(f.runtimeRoot, pointer);
  await unlink(path.join(f.body, "assets/000.txt"));

  assert.equal((await f.service.runOnce()).partialBatches, 1);
  const resumed = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0];
  assert.notEqual(resumed.operationId, orphanedOperationId);
  assert.equal(f.store.get(orphanedOperationId), null);
  assert.equal(f.store.get(resumed.operationId).metadata.binding.orphanedOperationId, orphanedOperationId);
  assert.equal((await f.service.runOnce()).removed, 1);
  assert.equal(f.store.get(resumed.operationId).status, "succeeded");
  await assert.rejects(lstat(f.body), { code: "ENOENT" });
});

test("missing maintenance receipt preserves a replacement or in-use release and frees an absent slot", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t);
  const pointer = await readRuntimePointer(f.runtimeRoot);
  const record = pointer.runtimeRetention.retired[0];
  const operationId = randomUUID();
  Object.assign(record, { phase: "pruning", operationId });
  await writeRuntimePointer(f.runtimeRoot, pointer);
  const inspect = context => f.owner.preview({ candidate: f.candidate, context });
  assert.equal((await inspect({ ...f.context, releaseId: record.releaseId })).reason, "runtime-retirement-pinned-or-unproven");
  const panel = path.join(f.runtimeRoot, "data", "local-window");
  await mkdir(panel, { recursive: true });
  const pending = path.join(panel, "current.json");
  await writeFile(pending, JSON.stringify({ release: record.releaseId, phase: "prepared" }));
  assert.equal((await inspect(f.context)).reason, "runtime-local-window-pinned");
  await unlink(pending);
  await rename(f.body, path.join(f.root, "original"));
  const replacement = await f.release(1, 2);
  assert.equal(replacement.binding.manifestSha256, record.manifestSha256);
  assert.equal((await inspect(f.context)).reason, "runtime-original-root-changed");
  assert.ok(await readFile(path.join(replacement.body, "assets/000.txt")));
  await rename(replacement.body, path.join(f.root, "replacement"));
  f.owner.retire = () => assert.fail("An absent directory needs no native effect");
  assert.equal((await f.service.runOnce()).alreadyRemoved, 1);
  assert.equal(f.store.get(operationId), null);
  assert.deepEqual((await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired, []);
});

test("the normal discovery cycle refills a freed slot from a Local Window Ready receipt", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t);
  const pointer = await readRuntimePointer(f.runtimeRoot);
  const commit = "a".repeat(40);
  const release = await f.release(null, 1, { releaseId: `local-branch-${commit}-9c24f45a7ea9e466`, publicationRevision: commit });
  const foreign = await f.release(null, 1, { releaseId: `local-branch-${"b".repeat(40)}-9c24f45a7ea9e466`, publicationRevision: "b".repeat(40) });
  const replacement = await f.release(null, 1, { releaseId: `local-branch-${"c".repeat(40)}-9c24f45a7ea9e466`, publicationRevision: "c".repeat(40) });
  const changed = await f.release(null, 1, { releaseId: `local-branch-${"d".repeat(40)}-9c24f45a7ea9e466`, publicationRevision: "d".repeat(40) });
  const legacy = await f.release(null, 1, { releaseId: `local-branch-${"e".repeat(40)}-9c24f45a7ea9e466`, publicationRevision: "e".repeat(40) });
  const alternative = path.join(f.root, "already-existing-alternative");
  await cp(replacement.body, alternative, { recursive: true });
  const receipts = path.join(f.runtimeRoot, "data", "local-window");
  await mkdir(receipts, { recursive: true });
  const receipt = async (releaseId, revision, phase, installedBinding) => {
    const id = randomUUID();
    const file = path.join(receipts, id + ".json");
    await writeFile(file, JSON.stringify({ id, action: "launch-branch-after-turns",
      release: releaseId, commit: revision, phase, error: null, installedBinding }));
    return id;
  };
  const original = await receipt(release.binding.releaseId, commit, "ready", release.binding);
  await receipt(foreign.binding.releaseId, commit, "ready", foreign.binding);
  await receipt(foreign.binding.releaseId, "b".repeat(40), "failed", foreign.binding);
  await receipt(replacement.binding.releaseId, "c".repeat(40), "ready", replacement.binding);
  await receipt(changed.binding.releaseId, "d".repeat(40), "ready", changed.binding);
  await receipt(legacy.binding.releaseId, "e".repeat(40), "ready");
  await rename(replacement.body, path.join(f.root, "original-body"));
  await rename(alternative, replacement.body);
  const replacementBinding = await captureRuntimeReleaseBinding(replacement.body, replacement.binding.releaseId);
  assert.notDeepEqual(replacementBinding.root, replacement.binding.root);
  assert.equal(replacementBinding.manifestSha256, replacement.binding.manifestSha256);
  const changedManifest = path.join(changed.body, "runtime-manifest.json");
  await writeFile(changedManifest, (await readFile(changedManifest, "utf8")) + "\n");
  const changedBinding = await captureRuntimeReleaseBinding(changed.body, changed.binding.releaseId);
  assert.deepEqual(changedBinding.root, changed.binding.root);
  assert.notEqual(changedBinding.manifestSha256, changed.binding.manifestSha256);
  const retired = pointer.runtimeRetention.retired;
  for (let i = 1; i < MAX_RETIRED_RUNTIMES; i++) retired.push({
    ...retired[0], releaseId: `reserved-${i}`, retiredAt: pointer.updatedAt,
  });
  await writeRuntimePointer(f.runtimeRoot, pointer);
  const list = () => f.owner.list({ context: f.context, limit: MAX_RETIRED_RUNTIMES });
  assert.equal((await list()).items.some(item => item.releaseId === release.binding.releaseId), false);
  // Model earlier completions so every receipt can be considered on this pass.
  retired.splice(-4);
  await writeRuntimePointer(f.runtimeRoot, pointer);
  const preview = await f.owner.preview({ candidate: f.candidate, context: f.context });
  assert.equal((await f.service.runApproved([{ ownerId: f.owner.id, candidate: f.candidate, binding: preview.binding }])).removed, 1);
  const eligible = (await list()).items.map(item => item.releaseId);
  for (const other of [foreign, replacement, changed, legacy]) assert.ok(!eligible.includes(other.binding.releaseId), other.binding.releaseId);
  assert.ok(eligible.includes(release.binding.releaseId));
  let observed;
  f.owner.retire = async (...args) => {
    const records = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired;
    assert.equal(records.length, MAX_RETIRED_RUNTIMES - 4);
    observed = records.find(record => record.releaseId === release.binding.releaseId);
    return retireSealedRuntimeRelease(...args);
  };
  for (let pass = 0; pass < MAX_RETIRED_RUNTIMES && !observed; pass++) await f.service.runOnce();
  assert.equal(observed?.localWindowOperationId, original);
  assert.equal(f.store.get(observed.operationId).metadata.result.status, "removed");
  await assert.rejects(lstat(release.body), { code: "ENOENT" });
  for (const other of [foreign, replacement, changed, legacy]) assert.ok(await readFile(path.join(other.body, "assets/000.txt")));
});

test("actual bounded batches retain SAME original operation, manifest and current/rollback bodies", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t, 65);
  const original = await readFile(path.join(f.body, "runtime-manifest.json"));
  const first = await f.service.runOnce();
  assert.equal(first.pending, 1);
  assert.equal(first.partialBatches, 1);
  assert.equal((await readdir(path.join(f.body, "assets"))).length, 1);
  assert.deepEqual(await readFile(path.join(f.body, "runtime-manifest.json")), original);
  const record = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0];
  assert.equal(record.phase, "pruning");
  const child = f.store.get(record.operationId);
  assert.equal(child.status, "reconciling");
  assert.equal((await f.owner.preview({ candidate: f.candidate, context: f.context })).reason, "runtime-original-operation-required");
  assert.equal(child.metadata.lastObservation.status, "partial");
  const second = await f.service.runOnce();
  assert.equal(second.pending, 0);
  assert.equal(second.removed, 1);
  assert.equal(f.store.get(record.operationId).status, "succeeded");
  await assert.rejects(lstat(f.body), { code: "ENOENT" });
  const pointer = await readRuntimePointer(f.runtimeRoot);
  assert.equal(pointer.current, "runtime-3");
  assert.equal(pointer.previous, "runtime-2");
  assert.deepEqual(pointer.runtimeRetention.retired, []);
  for (const id of [2, 3]) assert.ok(await readFile(path.join(f.runtimeRoot, `releases/runtime-${id}/runtime-manifest.json`)));
  const revision = f.store.get(record.operationId).revision;
  await f.service.runOnce();
  assert.equal(f.store.get(record.operationId).revision, revision);
});

test("large background packages advance more files on the same receipt and free the slot", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t, 1100), spans = [];
  f.owner.trace = { recordBestEffort: span => spans.push(span) };
  const preview = await f.owner.preview({ candidate: f.candidate, context: f.context });
  await f.service.runApproved([{ ownerId: f.owner.id, candidate: f.candidate, binding: preview.binding }]);
  const [original] = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired;
  assert.equal(f.store.getReadonly(original.operationId).metadata.lastObservation.files, 64);
  f.context.busy = true;
  const progress = await f.service.runOnce();
  assert.equal(progress.runtimeReleaseProgress, true);
  assert.equal(f.store.getReadonly(original.operationId).metadata.lastObservation.files, 1024);
  assert.equal(await readdir(path.join(f.body, "assets")).then(files => files.length), 12);
  assert.equal((await f.service.runOnce()).removed, 1);
  await assert.rejects(lstat(f.body), { code: "ENOENT" });
  assert.deepEqual((await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired, []);
  assert.equal(f.store.getReadonly(original.operationId).status, "succeeded");
  assert.deepEqual(spans.map(span => [span.commandId, span.metadata.files]), [[original.operationId, 64],
    [original.operationId, 1024], [original.operationId, 12]]);
  assert.ok(spans.every(span => Number.isSafeInteger(span.metadata.inventoryMs)));
});

test("finite foreground held storage lease reuses producer across real runApproved originals", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t, 130), producers = [], originalSpawn = childProcess.spawn;
  const observed = t.mock.method(childProcess, "spawn", (...args) => {
    const child = originalSpawn(...args);
    if (args[2]?.env?.AGENT_HUB_RUNTIME_RETIRE_SOURCE) {
      const entry = { closed: false }; producers.push(entry);
      child.once("close", () => { entry.closed = true; });
    }
    return child;
  });
  syncBuiltinESMExports();
  const began = performance.now(), passes = []; let originalId;
  try {
    const preview = await f.owner.preview({ candidate: f.candidate, context: f.context });
    assert.equal(preview.status, "eligible");
    const approved = { ownerId: f.owner.id, candidate: f.candidate, binding: preview.binding };
    // Exact foreground caller wiring: acquire ONCE, then delegate the SAME real
    // token on each normal pass. Per-unit installation custody remains fresh.
    await withStorageRetentionLease(path.join(f.root, "maintenance"), async lease => {
      const service = new StorageRetentionService({ store: f.store, owners: [f.owner], maxUnits: 1,
        readContext: () => f.context, withLease: fn => fn(lease) });
      try {
        for (let pass = 0; pass < 3; pass++) {
          await lease.assertOwned();
          const status = await service.runApproved([approved]);
          const record = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0];
          originalId ??= record?.operationId;
          assert.ok(originalId);
          const original = f.store.get(originalId);
          passes.push(original.metadata.lastObservation?.files ?? original.result?.files);
          assert.equal(producers.length, 1);
          assert.equal(producers[0].closed, false, "producer stays inside the actual foreground lease");
          if (pass < 2) {
            assert.equal(record.operationId, originalId); assert.equal(status.partialBatches, pass + 1);
            assert.equal(original.status, "reconciling");
          } else { assert.equal(status.removed, 1); assert.equal(original.status, "succeeded"); }
        }
      } finally { await service.close(); }
    });
    assert.equal(producers.length, 1); assert.equal(producers[0].closed, true);
    await withStorageRetentionLease(path.join(f.root, "maintenance"), async lease => {
      await lease.assertOwned(); assert.equal(producers[0].closed, true);
    });
    await assert.rejects(lstat(f.body), { code: "ENOENT" });
    assert.deepEqual(passes.slice(0, 2), [64, 64]);
    t.diagnostic(JSON.stringify({ runApprovedPasses: 3, nativeProducerStarts: producers.length,
      originalId, elapsedMs: performance.now() - began }));
  } finally { observed.mock.restore(); syncBuiltinESMExports(); }
});

test("foreground stop joins before lease release and late source pin still refuses SAME original", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t, 130), producers = [], originalSpawn = childProcess.spawn;
  const observed = t.mock.method(childProcess, "spawn", (...args) => {
    const child = originalSpawn(...args);
    if (args[2]?.env?.AGENT_HUB_RUNTIME_RETIRE_SOURCE) {
      const entry = { closed: false }; producers.push(entry); child.once("close", () => { entry.closed = true; });
    }
    return child;
  });
  syncBuiltinESMExports(); let originalId;
  try {
    const preview = await f.owner.preview({ candidate: f.candidate, context: f.context });
    const approved = { ownerId: f.owner.id, candidate: f.candidate, binding: preview.binding };
    await assert.rejects(withStorageRetentionLease(path.join(f.root, "maintenance"), async lease => {
      const service = new StorageRetentionService({ store: f.store, owners: [f.owner], maxUnits: 1,
        readContext: () => f.context, withLease: fn => fn(lease) });
      try {
        assert.equal((await service.runApproved([approved])).partialBatches, 1);
        originalId = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0].operationId;
        const prepared = await f.release(99), file = path.join(prepared.body, "runtime-manifest.json");
        const manifest = JSON.parse(await readFile(file, "utf8")); manifest.sourceRoot = f.body;
        await writeFile(file, JSON.stringify(manifest));
        await service.runApproved([approved]);
        assert.equal(f.store.get(originalId).status, "reconciling");
        assert.equal(f.store.get(originalId).metadata.lastObservation.reason, "runtime-source-pinned");
        assert.equal((await readdir(path.join(f.body, "assets"))).length, 66);
        assert.equal(producers.length, 1);
        throw Error("foreground cooperative boundary");
      } finally { await service.close(); }
    }), /foreground cooperative boundary/u);
    assert.equal(producers[0].closed, true);
    await withStorageRetentionLease(path.join(f.root, "maintenance"), async lease => {
      await lease.assertOwned(); assert.equal(producers[0].closed, true);
    });
    assert.equal((await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0].operationId, originalId);
    assert.ok(await readFile(path.join(f.body, "runtime-manifest.json")));
  } finally { observed.mock.restore(); syncBuiltinESMExports(); }
});

test("cutover on the final producer source read prevents native dispatch and resumes the same original", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t);
  let stopping = false, sourceReads = 0;
  f.owner.isStopping = () => stopping;
  const producers = [], spawn = childProcess.spawn, read = fs.readFile;
  const source = fileURLToPath(new URL("../../../src/infrastructure/filesystem/sealed-runtime-release.cs", import.meta.url));
  const observeSpawn = t.mock.method(childProcess, "spawn", (...args) => {
    const child = spawn(...args);
    if (args[2]?.env?.AGENT_HUB_RUNTIME_RETIRE_SOURCE === source) {
      const observed = { closed: false };
      producers.push(observed);
      child.once("close", () => { observed.closed = true; });
    }
    return child;
  });
  const hold = t.mock.method(fs, "readFile", async (file, ...args) => {
    const bytes = await read(file, ...args);
    if (file === source && ++sourceReads === 2) {
      assert.equal(producers.length, 1, "the producer has already started");
      stopping = true;
    }
    return bytes;
  });
  syncBuiltinESMExports();
  try { await f.service.runOnce(); }
  finally { hold.mock.restore(); observeSpawn.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(sourceReads, 2);
  assert.deepEqual(producers, [{ closed: true }], "the idle producer joins at scope exit");
  assert.ok(await readFile(path.join(f.body, "assets/000.txt")), "no native batch reached the artifact");
  const { operationId } = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0];
  assert.equal(f.store.getReadonly(operationId).metadata.lastObservation.reason, "runtime-owner-stopping");
  stopping = false;
  assert.equal((await f.service.runOnce()).removed, 1);
  assert.equal(f.store.getReadonly(operationId).metadata.result.status, "removed");
  await assert.rejects(lstat(f.body), { code: "ENOENT" });
});

test("lost native completion reply reconciles exact absence without a second deletion", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t);
  let calls = 0;
  f.owner.retire = async (...args) => { calls++; await retireSealedRuntimeRelease(...args); throw new Error("lost native response"); };
  await f.service.runOnce();
  const record = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0];
  assert.equal(f.store.get(record.operationId).status, "reconciling");
  await assert.rejects(lstat(f.body), { code: "ENOENT" });
  const result = await f.service.runOnce();
  assert.equal(calls, 1);
  assert.equal(result.alreadyRemoved, 1);
  assert.equal(result.logicalBytes, 0, "unknown old effects do not become measured reclaimed bytes");
  assert.equal(f.store.get(record.operationId).status, "succeeded");
});

test("running and prepared-source pins preserve retired bodies; unknown legacy bodies are not discovered", async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.owner.list({ limit: 3, context: { ...f.context, releaseId: "runtime-1" } })).items, []);
  const prepared = await f.release(99);
  const file = path.join(prepared.body, "runtime-manifest.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  manifest.sourceRoot = f.body;
  await writeFile(file, JSON.stringify(manifest));
  const before = await readFile(path.join(f.body, "assets/000.txt"));
  assert.deepEqual(await f.owner.preview({ candidate: f.candidate, context: f.context }),
    { status: "retained", reason: "runtime-source-pinned" });
  assert.deepEqual(await readFile(path.join(f.body, "assets/000.txt")), before);
  assert.deepEqual((await f.owner.list({ limit: 3, context: f.context })).items.map(c => c.releaseId), ["runtime-1"]);
  assert.ok(await readFile(file));
});

test("foreign data refuses actual batch and remains unknown under original intent", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t);
  const foreign = path.join(f.body, "useful-WIP.txt");
  await writeFile(foreign, "unpublished useful bytes");
  await f.service.runOnce();
  const record = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0];
  const id = record.operationId;
  assert.equal(f.store.get(id).status, "reconciling");
  assert.equal(await readFile(foreign, "utf8"), "unpublished useful bytes");
  assert.ok(await readFile(path.join(f.body, "assets/000.txt")));
  await f.service.runOnce();
  assert.equal((await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0].operationId, id);
  assert.equal(f.store.get(id).status, "reconciling");
  assert.equal(await readFile(foreign, "utf8"), "unpublished useful bytes");
});

test("logical alias and native path share one installation lease", async t => {
  if (process.platform !== "win32") return t.skip("Windows junction");
  const f = await fixture(t);
  const alias = path.join(f.root, "logical-runtime");
  await symlink(f.runtimeRoot, alias, "junction");
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const first = withRuntimeInstallationLease(alias, async () => { enter(); await gate; });
  await entered;
  let secondEntered = false;
  const second = withRuntimeInstallationLease(f.runtimeRoot, async () => { secondEntered = true; });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(secondEntered, false);
  release();
  await Promise.all([first, second]);
  assert.equal(secondEntered, true);
});

test("verified generated Python cache retires first within SAME bounded original", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t, 65), generated = await generatedCache(f);
  const first = await f.service.runOnce();
  assert.equal(first.partialBatches, 1);
  await assert.rejects(lstat(generated.cache), { code: "ENOENT" });
  assert.ok(await readFile(generated.file), "cache retires while its proven source still exists");
  assert.deepEqual(await readFile(path.join(f.body, "runtime-manifest.json")), generated.manifest);
  const record = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0];
  assert.equal(f.store.get(record.operationId).metadata.lastObservation.files, 64);
  assert.equal((await f.service.runOnce()).removed, 1);
  assert.equal(f.store.get(record.operationId).status, "succeeded");
  await assert.rejects(lstat(f.body), { code: "ENOENT" });
  assert.equal((await readRuntimePointer(f.runtimeRoot)).current, "runtime-3");
});

test("foreign bytecode and late source drift preserve SAME UNKNOWN runtime original", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t), generated = await generatedCache(f);
  const correct = await readFile(generated.cache);
  await writeFile(generated.cache, Buffer.concat([correct, Buffer.from("foreign")]));
  await f.service.runOnce();
  const record = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0], id = record.operationId;
  assert.equal(f.store.get(id).status, "reconciling");
  assert.ok(await readFile(path.join(f.body, "assets/000.txt")));
  await writeFile(generated.cache, correct);
  f.owner.retire = async (...args) => {
    await writeFile(generated.file, "foreign source after proof");
    return retireSealedRuntimeRelease(...args);
  };
  await f.service.runOnce();
  assert.equal(f.store.get(id).status, "reconciling");
  assert.equal((await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0].operationId, id);
  assert.deepEqual(await readFile(generated.cache), correct);
  assert.ok(await readFile(path.join(f.body, "assets/000.txt")));
});

test("lost cache-first batch reply resumes SAME original without a persistent cache waiver", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t, 65), generated = await generatedCache(f);
  let calls = 0;
  f.owner.retire = async (...args) => {
    const result = await retireSealedRuntimeRelease(...args);
    if (++calls === 1) throw new Error("lost cache-first batch reply");
    return result;
  };
  await f.service.runOnce();
  const record = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0];
  await assert.rejects(lstat(generated.cache), { code: "ENOENT" });
  assert.equal(f.store.get(record.operationId).status, "reconciling");
  await f.service.runOnce();
  assert.equal(f.store.get(record.operationId).status, "succeeded");
  assert.equal(calls, 2);
});

test("generated cache requires configured compiler and refuses extra useful data or forged proof", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t), generated = await generatedCache(f);
  const python = f.owner.pythonExe;
  f.owner.pythonExe = "";
  await f.service.runOnce();
  const record = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0], id = record.operationId;
  assert.equal(f.store.get(id).status, "reconciling");
  const bytes = await readFile(generated.cache);
  f.owner.pythonExe = python;
  await writeFile(path.join(f.body, "useful-WIP.txt"), "retained unique bytes");
  await f.service.runOnce();
  assert.equal(f.store.get(id).status, "reconciling");
  assert.deepEqual(await readFile(generated.cache), bytes);
  assert.equal(await readFile(path.join(f.body, "useful-WIP.txt"), "utf8"), "retained unique bytes");
  assert.throws(() => retireSealedRuntimeRelease(f.body, record, { allowPartial: true,
    verifiedCache: { path: path.relative(f.body, generated.cache), bytes: bytes.length, sha256: hash(bytes) } }),
  /runtime-generated-cache-proof-required/u);
});

test("native asset failure after cache unlink recovers SAME original after exact asset restore", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t), generated = await generatedCache(f);
  const asset = path.join(f.body, "assets/000.txt"), bytes = await readFile(asset);
  await writeFile(asset, Buffer.alloc(bytes.length, 120));
  await f.service.runOnce();
  const record = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0], id = record.operationId;
  assert.equal(f.store.get(id).status, "reconciling");
  await assert.rejects(lstat(generated.cache), { code: "ENOENT" });
  assert.ok(await readFile(generated.file));
  await writeFile(asset, bytes);
  await f.service.runOnce();
  assert.equal(f.store.get(id).status, "succeeded");
  await assert.rejects(lstat(f.body), { code: "ENOENT" });
});

test("lost reply between cache and directory unlink resumes exact persisted directory custody", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t), generated = await generatedCache(f);
  f.owner.retire = async () => {
    const record = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0];
    assert.equal(record.generatedCache.empty, false);
    assert.equal(record.generatedCache.directoryIno, String((await lstat(path.dirname(generated.cache), { bigint: true })).ino));
    await unlink(generated.cache); // Fixture's precise crash boundary after the owned cache unlink.
    throw Error("lost reply before directory unlink");
  };
  await f.service.runOnce();
  const record = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0], id = record.operationId;
  assert.deepEqual(await readdir(path.dirname(generated.cache)), []);
  assert.equal(f.store.get(id).status, "reconciling");
  f.owner.retire = retireSealedRuntimeRelease;
  await f.service.runOnce();
  assert.equal(f.store.get(id).status, "succeeded");
  await assert.rejects(lstat(f.body), { code: "ENOENT" });
});

test("empty cache directory requires original custody and refuses a same-path replacement", async t => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const f = await fixture(t), generated = await generatedCache(f), directory = path.dirname(generated.cache);
  const cacheBytes = await readFile(generated.cache);
  await unlink(generated.cache);
  let calls = 0;
  f.owner.retire = async () => { calls++; throw Error("must never reach native without custody"); };
  await f.service.runOnce();
  const id = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0].operationId;
  assert.equal(calls, 0);
  assert.equal(f.store.get(id).status, "reconciling");
  await writeFile(generated.cache, cacheBytes);
  f.owner.retire = async () => {
    calls++;
    await unlink(generated.cache);
    await rename(directory, path.join(f.root, "retained-original-cache-directory"));
    await mkdir(directory);
    throw Error("foreign directory after lost reply");
  };
  await f.service.runOnce();
  assert.equal(calls, 1);
  f.owner.retire = async () => { calls++; throw Error("replacement must refuse before native"); };
  await f.service.runOnce();
  assert.equal(calls, 1);
  assert.equal(f.store.get(id).status, "reconciling");
  assert.deepEqual(await readdir(directory), []);
  assert.ok(await readFile(generated.file));
  assert.ok(await readFile(path.join(f.body, "assets/000.txt")));
});
