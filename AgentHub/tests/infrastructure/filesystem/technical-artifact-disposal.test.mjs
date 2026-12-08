import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TechnicalArtifactDisposal, TECHNICAL_DISPOSAL_KIND } from "../../../src/infrastructure/filesystem/technical-artifact-disposal.mjs";
import { MaintenanceOperationStore } from "../../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { inventoryNativeCapture } from "../../../src/infrastructure/filesystem/native-capture-inventory.mjs";
import { retireSealedNativeCapture } from "../../../src/infrastructure/filesystem/sealed-native-capture.mjs";
import { runTaskGitCommand, TaskGitWorkspaceService } from "../../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { mergeSelectedResults } from "../../../src/infrastructure/filesystem/native-release-merge.mjs";
import { nativeObjectStorageDescriptor, OwnedNativeObjectStore } from "../../../src/infrastructure/filesystem/owned-native-object-store.mjs";
import { setTimeout as wait } from "node:timers/promises";
import { StorageRetentionService } from "../../../src/application/storage-retention-service.mjs";
import { withStorageRetentionLease } from "../../../src/composition/storage-retention-composition.mjs";
import { assertDisposalUnreachable } from "../../../src/infrastructure/filesystem/technical-disposal-live-set.mjs";
import { assertNativeCaptureNotSourcePinned } from "../../../src/infrastructure/filesystem/native-capture-source-pins.mjs";
import { captureRuntimeReleaseBinding } from "../../../src/infrastructure/filesystem/runtime-installation-custody.mjs";
import { TaskBoardStore } from "../../../src/infrastructure/persistence/task-board-store.mjs";
import { TaskBoardService } from "../../../src/application/task-board-service.mjs";
import { taskRepositoryKey } from "../../../src/domain/task-git-reference.mjs";
import { withTaskOperationTiming } from "../../../src/infrastructure/process/task-operation-timing.mjs";
import { withInterprocessLocks } from "../../../src/infrastructure/process/interprocess-lock.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const absent = async root => lstat(root).catch(error => { if (error.code === "ENOENT") return null; throw error; });
const git = (cwd, args) => new Promise((resolve, reject) => {
  const child = spawn("git", args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = ""; child.stdout.on("data", bytes => { out += bytes; }); child.stderr.on("data", bytes => { err += bytes; });
  child.on("error", reject); child.on("close", code => code ? reject(Error(err)) : resolve(out.trim()));
});

function assertRemainderFence(original, current) {
  assert.deepEqual(current, { ...original, revision: original.revision + 1, updatedAt: current.updatedAt,
    metadata: { ...original.metadata, technicalDisposalRemainderRequired: true } });
}

async function fixture(t, { retire, quiescent = async () => {}, verifyRuntimePins = false, checkCheckpoint = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-disposal-")), runtimeRoot = path.join(root, "runtime"), dataDir = path.join(runtimeRoot, "data");
  const store = new MaintenanceOperationStore({ dataDir });
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const primary = path.join(root, "primary"), group = path.join(dataDir, "task-native-merges", "a".repeat(24), "repository");
  await mkdir(primary, { recursive: true }); await mkdir(group, { recursive: true });
  await git(primary, ["init", "--template=", "-b", "main"]);
  await mkdir(path.join(runtimeRoot, "releases", "current"), { recursive: true });
  await writeFile(path.join(runtimeRoot, "current.json"), JSON.stringify({ current: "current", previous: null }));
  await writeFile(path.join(runtimeRoot, "releases", "current", "runtime-manifest.json"), JSON.stringify({ sourceRoot: primary }));
  await writeFile(path.join(runtimeRoot, "config.json"), "live config\n");
  const userData = path.join(runtimeRoot, "attachments"); await mkdir(userData); await writeFile(path.join(userData, "image.png"), "user attachment\n");
  for (let i = 0; i < 66; i++) await writeFile(path.join(group, `value-${String(i).padStart(3, "0")}.txt`), `obsolete audit ${i}\n`);
  const shared = path.join(root, "shared-dependency"); await writeFile(shared, "shared bytes\n");
  await link(shared, path.join(group, "linked-a")); await link(shared, path.join(group, "linked-b"));
  const liveFile = path.join(root, "LIVE.json"), liveInput = { kind: "explicit-technical-disposal-live-set-v1", roots: [
    { path: primary, kind: "git-source", reason: "canonical-primary" },
    { path: userData, kind: "user-data", reason: "user-attachments" },
  ] };
  const raw = Buffer.from(JSON.stringify(liveInput)); await writeFile(liveFile, raw);
  const candidate = { kind: TECHNICAL_DISPOSAL_KIND, category: "native-merge-copy", root: group, repositoryRoot: primary,
    disposition: "user-authorized-consumable-no-archive-v1", cursor: group,
    liveSet: { path: liveFile, bytes: raw.length, sha256: sha(raw) } };
  candidate.id = sha(JSON.stringify([candidate.category, candidate.root]));
  const closedTask = { id: "22222222-2222-4222-8222-222222222222", status: "done", workflowStatus: "done", completedAt: "2026-01-01T00:00:00Z",
    gitReferences: [{ projectRoot: primary, branch: "HUB-12", resultCommit: "c".repeat(40) }] };
  const tasks = [closedTask], taskBoard = { list: () => tasks };
  await writeFile(path.join(path.dirname(group), "merge.json"), JSON.stringify({ version: 1, identity: { taskId: closedTask.id },
    next: 1, head: "c".repeat(40), merging: false, conflict: null }));
  let active = false, calls = 0;
  const createOwner = operationStore => new TechnicalArtifactDisposal({ dataDir, taskBoard, store: operationStore,
    recordTiming: () => {}, localUserRoot: null, readClaimCustodyNamespace: () => null,
    assertSourceUnpinned: (target, preparedRuntimeSources) => verifyRuntimePins
      ? assertNativeCaptureNotSourcePinned(runtimeRoot, target, { preparedRuntimeSources }) : undefined,
    withOwnedGroup: async (_candidate, _target, action) => {
      assert.equal(active, false); active = true;
      try { return await action({ lease: { assertOwned: async () => assert.equal(active, true) }, assertQuiescent: quiescent }); }
      finally { active = false; }
    }, retire: async (...args) => {
      if (checkCheckpoint && calls) assert.equal(store.getReadonly("disposal-original").metadata.technicalDisposalBatchSequence, calls);
      calls++; return retire ? retire(...args) : retireSealedNativeCapture(...args);
    },
  });
  const owner = createOwner(store);
  return { root, runtimeRoot, dataDir, group, primary, liveFile, liveInput, candidate, owner, store, tasks, shared,
    reopenOwner: () => createOwner(new MaintenanceOperationStore({ dataDir })),
    stats: () => ({ active, calls }),
    async admit() {
      const preview = await owner.preview({ candidate }); assert.equal(preview.status, "eligible", preview.reason);
      store.create({ operationId: "disposal-original", kind: "storage-retention", streamId: "agent-hub-runtime", threadId: "fixture",
        status: "running", metadata: { owner: owner.id, candidate, admitted: true, binding: preview.binding } });
      return { operationId: "disposal-original", candidate, binding: preview.binding };
    } };
}

test("explicit disposal removes whole consumable group without archive, preserving shared dependency and user data", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), input = await f.admit();
  const result = await f.owner.prune(input);
  assert.equal(result.status, "removed", result.reason); assert.equal(await absent(f.group), null);
  assert.equal(await readFile(f.shared, "utf8"), "shared bytes\n");
  assert.equal(await readFile(path.join(f.runtimeRoot, "attachments", "image.png"), "utf8"), "user attachment\n");
  assert.ok(f.stats().calls > 1); assert.equal(f.stats().active, false);
  const row = f.store.getReadonly(input.operationId);
  assert.ok(row.metadata.technicalDisposalIntent); assert.equal(row.metadata.technicalDisposalBatchSequence, f.stats().calls);
  assert.equal(row.metadata.taskArtifactArchive, undefined);
  assert.equal(await absent(path.join(f.dataDir, "native-git-objects", "sha1")), null);
  assert.ok(result.allocatedBytesUnlinked > 0);
});

async function dependencyJunction(f) {
  const target = path.join(f.dataDir, "task-worktrees", f.tasks[0].id, taskRepositoryKey(f.primary), "AgentHub", "node_modules");
  const name = path.join(f.group, "AgentHub", "node_modules");
  await mkdir(target, { recursive: true });
  await mkdir(path.dirname(name));
  await writeFile(path.join(target, "retained.txt"), "retained dependency");
  await symlink(target, name, "junction");
  const detached = path.join(f.root, "old-dependency");
  await rename(target, detached);
  return { target, name, detached };
}

test("the explicit owner unlinks a dead dependency junction by name and resumes the same inventory", { skip: process.platform !== "win32" }, async t => {
  let stop = false, firstBatch = true;
  const f = await fixture(t, {
    quiescent: async () => { if (stop) throw Error("fixture disposal stopped"); },
    retire: async (...args) => {
      const result = await retireSealedNativeCapture(...args);
      if (firstBatch) { firstBatch = false; stop = true; }
      return result;
    },
  });
  const j = await dependencyJunction(f);
  await assert.rejects(inventoryNativeCapture(path.dirname(j.name)), /Native capture reparse retained/u);
  const input = await f.admit();
  const paused = await f.owner.prune(input);
  assert.match(paused.reason, /fixture disposal stopped/u);
  assert.equal(await absent(j.name), null);
  assert.equal(f.store.getReadonly(input.operationId).metadata.technicalDisposalBatchSequence, 1);
  stop = false;
  const result = await f.reopenOwner().reconcile(input);
  assert.equal(result.status, "removed", result.reason);
  assert.equal(await absent(f.group), null);
  assert.equal(await absent(j.target), null);
  assert.equal(await readFile(path.join(j.detached, "retained.txt"), "utf8"), "retained dependency");
});

test("the native owner rejects a replacement junction with the same missing target", { skip: process.platform !== "win32" }, async t => {
  let j;
  const f = await fixture(t, { retire: async (...args) => {
    await rename(j.name, path.join(f.root, "original-junction"));
    await symlink(j.target, j.name, "junction");
    return retireSealedNativeCapture(...args);
  } });
  j = await dependencyJunction(f);
  const input = await f.admit();
  const result = await f.owner.prune(input);
  assert.match(result.reason, /capture-physical-identity-changed/u);
  assert.equal((await lstat(j.name)).isSymbolicLink(), true);
  assert.ok(await absent(path.join(f.group, "value-000.txt")));
});

test("the native owner retains the junction and files if the dependency returns after intent", { skip: process.platform !== "win32" }, async t => {
  let j;
  const f = await fixture(t, { retire: async (...args) => {
    await rename(j.detached, j.target);
    return retireSealedNativeCapture(...args);
  } });
  j = await dependencyJunction(f);
  const input = await f.admit();
  const result = await f.owner.prune(input);
  assert.match(result.reason, /capture-dependency-junction-target-present-or-unknown/u);
  assert.equal((await lstat(j.name)).isSymbolicLink(), true);
  assert.equal(await readFile(path.join(j.target, "retained.txt"), "utf8"), "retained dependency");
  assert.ok(await absent(path.join(f.group, "value-000.txt")));
  const row = f.store.getReadonly(input.operationId);
  assert.ok(row.metadata.technicalDisposalIntent);
  assert.equal(row.metadata.technicalDisposalBatchSequence ?? 0, 0);
});

test("publishing an ordinary disposal inode into the pool waits for the native batch", { skip: process.platform !== "win32" }, async t => {
  const enteredNative = Promise.withResolvers(), releaseNative = Promise.withResolvers();
  const acquiredPool = Promise.withResolvers();
  const f = await fixture(t, { async retire(...args) {
    enteredNative.resolve();
    await releaseNative.promise;
    return retireSealedNativeCapture(...args);
  } });
  const pool = new OwnedNativeObjectStore({ dataDir: f.dataDir, store: f.store,
    withLease: operation => withInterprocessLocks([path.join(f.dataDir, "native-git-objects")], () => {
      acquiredPool.resolve();
      return operation();
    }),
  });
  const pack = path.join(pool.repository, "objects", "pack", "pack-" + "0".repeat(40) + ".pack");
  await mkdir(path.dirname(pack), { recursive: true });
  const alias = path.join(f.group, "linked-a"), before = await lstat(alias, { bigint: true });
  const input = await f.admit();
  const disposal = f.owner.prune(input);
  await Promise.race([enteredNative.promise, disposal.then(result => assert.fail(result.reason))]);
  const publication = pool.withLease(async () => {
    const retiredBeforePublication = await absent(alias) === null;
    await link(f.shared, pack);
    return retiredBeforePublication;
  });
  try {
    await acquiredPool.promise;
    await wait(100);
    assert.equal(await absent(pack), null, "pool admission stays blocked while the ordinary batch owns membership");
    assert.equal((await lstat(alias, { bigint: true })).ctimeNs, before.ctimeNs);
  } finally { releaseNative.resolve(); }
  const [result, retiredBeforePublication] = await Promise.all([disposal, publication]);
  assert.equal(result.status, "removed", result.reason);
  assert.equal(retiredBeforePublication, true);
  const published = await lstat(pack, { bigint: true });
  assert.equal(published.ino, before.ino);
  assert.equal(published.nlink, 2n);
  assert.equal(await readFile(pack, "utf8"), "shared bytes\n");
});

test("exact prepared source evidence fences borrowers and supports SAME disposal after a stop", { skip: process.platform !== "win32" }, async t => {
  let stopping = false, stopAfterBatch = false;
  const f = await fixture(t, {
    verifyRuntimePins: true,
    quiescent() { if (stopping) throw Error("fixture disposal stopped"); },
    async retire(...args) {
      const result = await retireSealedNativeCapture(...args);
      if (stopAfterBatch) stopping = true;
      return result;
    },
  });
  const releaseId = "prepared", releaseRoot = path.join(f.runtimeRoot, "releases", releaseId);
  const commit = "b".repeat(40), proof = path.join(f.root, "prepared-source.json");
  await mkdir(releaseRoot);
  const recordManifest = async sourceRoot => {
    const identity = { releaseId, publicationRevision: commit, files: [] };
    const original = JSON.stringify({ ...identity, sourceRoot });
    await writeFile(proof, original);
    await writeFile(path.join(releaseRoot, "runtime-manifest.json"),
      JSON.stringify({ ...identity, distributionSource: { repository: "IIITYRAELIII/AgentHub",
        commit, preparedManifestSha256: sha(original) } }));
  };
  const bindProof = async () => {
    f.liveInput.preparedRuntimeSources = [{ binding: await captureRuntimeReleaseBinding(releaseRoot, releaseId), manifestFile: proof }];
    const raw = JSON.stringify(f.liveInput);
    await writeFile(f.liveFile, raw);
    Object.assign(f.candidate.liveSet, { bytes: Buffer.byteLength(raw), sha256: sha(raw) });
  };
  await recordManifest(f.group);
  assert.match((await f.owner.preview({ candidate: f.candidate })).reason, /custody unavailable/u);
  await bindProof();
  assert.match((await f.owner.preview({ candidate: f.candidate })).reason, /runtime\/prepared source/u);
  await recordManifest(path.join(f.root, "retired-source"));
  await bindProof();
  const correctProof = await readFile(proof);
  await writeFile(proof, JSON.stringify({ sourceRoot: f.group }));
  assert.match((await f.owner.preview({ candidate: f.candidate })).reason, /does not match the public variant/u);
  await writeFile(proof, correctProof);
  const input = await f.admit();
  stopAfterBatch = true;
  assert.match((await f.owner.prune(input)).reason, /fixture disposal stopped/u);
  assert.ok(await lstat(f.group));
  assert.equal(f.store.getReadonly(input.operationId).metadata.technicalDisposalBatchSequence, 1);
  assert.equal(f.stats().calls, 1);
  stopping = stopAfterBatch = false;
  const result = await f.reopenOwner().reconcile(input);
  assert.equal(result.status, "removed", result.reason);
  assert.equal(await absent(f.group), null);
  assert.ok(await lstat(releaseRoot));
  assert.deepEqual(await readFile(proof), correctProof);
  assert.equal(await readFile(f.shared, "utf8"), "shared bytes\n");
  assert.equal(f.store.getReadonly(input.operationId).metadata.technicalDisposalBatchSequence, f.stats().calls);
});

test("native Integrate and technical disposal share the lease only for shared Git batches", { skip: process.platform !== "win32", timeout: 90_000 }, async t => {
  const f = await fixture(t);
  const commit = async text => {
    await writeFile(path.join(f.primary, "file.txt"), text);
    await git(f.primary, ["add", "file.txt"]);
    await git(f.primary, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", text]);
    return git(f.primary, ["rev-parse", "HEAD"]);
  };
  const base = await commit("base"), result = await commit("task result");
  const gitAt = (cwd, args, options) => runTaskGitCommand(args, { ...options, cwd });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const objects = new OwnedNativeObjectStore({ dataDir: f.dataDir, store: f.store, gitAt });
  let inventoryReady = false, held = false;
  const heldObjects = new OwnedNativeObjectStore({ dataDir: f.dataDir, store: f.store,
    gitAt,
    async assertCurrent() {
      if (inventoryReady && !held) {
        held = true;
        entered.resolve();
        await release.promise;
      }
    },
  });
  const compose = (root, taskId, owner) => mergeSelectedResults({
    root, sourceRoot: f.primary, baseCommit: base, gitAt,
    tasks: [{ taskId, baseCommit: base, resultCommit: result }],
    identity: { policy: "native-dev-merge-v1", taskId, resultCommit: result, before: base,
      mainCommit: base, objectStorage: nativeObjectStorageDescriptor() },
    provisionNativeObjects: input => owner.provision(input),
    readJson: async file => (await readFile(file, "utf8").then(JSON.parse, error => {
      if (error.code === "ENOENT") return null;
      throw error;
    })),
    writeJson: (file, value) => writeFile(file, JSON.stringify(value)),
  });
  const capture = path.join(f.dataDir, "task-native-merges", "b".repeat(24));
  const target = path.join(capture, "repository");
  await mkdir(capture, { recursive: true });
  await compose(capture, f.tasks[0].id, objects);
  const packRelative = path.join("objects", "pack", (await readdir(path.join(target, ".git", "objects", "pack")))
    .find(file => file.endsWith(".pack")));
  const pool = path.join(objects.repository, packRelative), alias = path.join(target, ".git", packRelative);
  const nestedAlias = path.join(target, "nested.git", packRelative);
  const opaqueAlias = path.join(target, ".git", "d-retained-pack.snapshot");
  const unrelatedAlias = path.join(target, ".git", "c-archive.git", packRelative);
  await mkdir(path.dirname(nestedAlias), { recursive: true });
  await mkdir(path.dirname(unrelatedAlias), { recursive: true });
  await link(pool, nestedAlias);
  await link(pool, opaqueAlias);
  await link(f.shared, unrelatedAlias);
  const before = await lstat(pool, { bigint: true });
  assert.equal((await lstat(alias, { bigint: true })).ino, before.ino);
  assert.equal((await lstat(opaqueAlias, { bigint: true })).ino, before.ino);
  assert.ok(before.nlink >= 2n);
  const operationId = "shared-alias-disposal";
  let stopAfterSharedBatch = true;
  const createOwner = store => new TaskGitWorkspaceService({
    dataDir: f.dataDir, readClaimCustodyNamespace: () => null, recordTiming: () => {},
  }).artifactRetentionOwner({ taskBoard: { retentionTasks: () => f.tasks, task: () => f.tasks[0] },
    store, readGeneration: () => null, isStopping: () => {
      const progress = store.getReadonly(operationId)?.metadata;
      return stopAfterSharedBatch && progress?.technicalDisposalBatchSequence > 1
        && progress.technicalDisposalLastResult?.sharedObjectsUnlinked > 0;
    } });
  const owner = createOwner(f.store);
  const candidate = { ...f.candidate, root: target, cursor: target, id: sha(JSON.stringify([f.candidate.category, target])) };
  const preview = await owner.preview({ candidate });
  assert.equal(preview.status, "eligible", preview.reason);
  f.store.create({ operationId, kind: "storage-retention", streamId: "agent-hub-runtime", threadId: "fixture",
    status: "running", metadata: { owner: owner.id, candidate, binding: preview.binding, admitted: true } });
  const competing = path.join(f.root, "competing-integrate");
  await mkdir(competing);
  const integrated = withTaskOperationTiming({ operationId: "fixture-pool-link",
    record(event) { if (event.stage === "native:object-inventory-size") inventoryReady = true; },
  }, () => compose(competing, "second-integrate", heldObjects));
  await Promise.race([entered.promise, integrated.then(() => assert.fail("Integrate never held the pool lease"))]);
  const input = { operationId, candidate, binding: preview.binding };
  const deleting = owner.prune(input);
  try {
    for (let tries = 0; !f.store.getReadonly(operationId).metadata.technicalDisposalBatchSequence && tries < 120; tries++) await wait(100);
    assert.equal(await absent(path.join(target, ".git", "config")), null, "regular files progress while Integrate holds the pool lease");
    assert.equal(await absent(unrelatedAlias), null, "a Git-shaped hardlink outside the pool does not wait");
    assert.equal((await lstat(opaqueAlias, { bigint: true })).ino, before.ino, "a renamed pool alias waits for the lease");
    assert.equal((await lstat(alias, { bigint: true })).ino, before.ino, "shared alias waits for that lease");
    assert.equal((await lstat(nestedAlias, { bigint: true })).ino, before.ino);
    assert.equal((await lstat(pool, { bigint: true })).ctimeNs, before.ctimeNs);
  } finally { release.resolve(); }
  const [interrupted] = await Promise.all([deleting, integrated]);
  assert.equal(interrupted.status, "unknown");
  assert.match(interrupted.reason, /owner stopping/u);
  const checkpoint = f.store.getReadonly(operationId);
  assert.ok(checkpoint.metadata.technicalDisposalLastResult.sharedObjectsUnlinked > 0);
  assert.equal(await absent(opaqueAlias), null);
  assert.ok(await lstat(target));
  stopAfterSharedBatch = false;
  const disposal = await createOwner(new MaintenanceOperationStore({ dataDir: f.dataDir })).reconcile(input);
  assert.equal(disposal.status, "removed", disposal.reason);
  assert.equal(await absent(target), null);
  assert.equal(await git(path.join(competing, "repository"), ["show", `${result}:file.txt`]), "task result");
  assert.equal((await lstat(pool, { bigint: true })).ino, before.ino);
  assert.equal(disposal.logicalBytes, preview.binding.allocation.logicalBytes);
  const resumed = f.store.getReadonly(operationId);
  assert.equal(resumed.metadata.technicalDisposalIntent, checkpoint.metadata.technicalDisposalIntent);
  assert.ok(resumed.metadata.technicalDisposalBatchSequence > checkpoint.metadata.technicalDisposalBatchSequence);
});

test("the sealed ordinary batch still refuses a replaced file after intent", { skip: process.platform !== "win32" }, async t => {
  let f, mutate = false, original;
  f = await fixture(t, { async quiescent() {
    if (!mutate || !f.store.getReadonly("disposal-original")?.metadata.technicalDisposalIntent) return;
    mutate = false;
    const target = path.join(f.group, "value-000.txt");
    original = await readFile(target);
    await rename(target, path.join(f.root, "original-identity.txt"));
    await writeFile(target, original);
  } });
  const input = await f.admit();
  mutate = true;
  const result = await f.owner.prune(input);
  assert.equal(result.status, "unknown");
  assert.match(result.reason, /capture-.*(?:identity|file).*changed/u);
  assert.deepEqual(await readFile(path.join(f.group, "value-000.txt")), original);
  assert.equal(f.store.getReadonly(input.operationId).metadata.technicalDisposalBatchSequence, undefined);
});

test("absent fixture registrations allow proof and a restored borrower stops the original", async t => {
  const f = await fixture(t);
  const taskId = "1".repeat(36);
  f.tasks.push({ id: taskId, status: "started", workflowStatus: "in_progress", completedAt: null });
  const worktrees = [path.join(f.dataDir, "dev-worktrees", "old-fixture"),
    path.join(f.dataDir, "task-worktrees", taskId, "old-fixture")];
  const repository = path.join(f.root, "removed-fixture");
  const registration = path.join(repository, ".git", "worktrees", "old-fixture");
  for (const worktree of worktrees) {
    await mkdir(worktree, { recursive: true });
    await writeFile(path.join(worktree, ".git"), `gitdir: ${registration}\n`);
  }
  const input = await f.admit();
  await mkdir(repository);
  assert.match((await f.owner.prune(input)).reason, /ENOENT/u);
  assert.equal(f.stats().calls, 0);
  await mkdir(registration, { recursive: true });
  await writeFile(path.join(registration, "commondir"), "../..\n");
  const objects = path.join(repository, ".git", "objects", "info");
  await mkdir(objects, { recursive: true });
  await writeFile(path.join(objects, "alternates"), `${f.group}\n`);
  assert.match((await f.owner.prune(input)).reason, /live dependency/u);
  assert.equal(f.stats().calls, 0);
  assert.ok(await lstat(f.group));
});

test("open Task and live recursive alternate refuse without archival or deletion", async t => {
  const f = await fixture(t);
  const taskRoot = path.join(f.dataDir, "task-worktrees", "1".repeat(36), "b".repeat(12), "AgentHub", "WIP", "old-probe");
  await mkdir(taskRoot, { recursive: true });
  const candidate = { ...f.candidate, category: "task-ignored-wip", root: taskRoot };
  candidate.id = sha(JSON.stringify([candidate.category, candidate.root]));
  f.tasks.push({ id: "1".repeat(36), status: "started", workflowStatus: "in_progress", completedAt: null });
  assert.match((await f.owner.preview({ candidate })).reason, /completed canonical Task/u);
  f.tasks.pop();
  const objects = path.join(f.primary, ".git", "objects"); await mkdir(path.join(objects, "info"), { recursive: true });
  await mkdir(path.join(f.group, "objects"));
  await writeFile(path.join(objects, "info", "alternates"), path.join(f.group, "objects") + "\n");
  assert.match((await f.owner.preview({ candidate: f.candidate })).reason, /live dependency/u);
  assert.equal(f.stats().calls, 0);
});

test("changed live input, redirected target and untyped user directory are refused", async t => {
  const f = await fixture(t), input = await f.admit();
  await writeFile(f.liveFile, JSON.stringify({ ...f.liveInput, roots: [] }));
  assert.match((await f.owner.prune(input)).reason, /live-set/u); assert.equal(f.stats().calls, 0);
  const candidate = { ...f.candidate, root: path.join(f.runtimeRoot, "attachments") };
  candidate.id = sha(JSON.stringify([candidate.category, candidate.root]));
  assert.match((await f.owner.preview({ candidate })).reason, /namespace/u);
});

test("late live borrower stops SAME disposal after durable positive native progress", { skip: process.platform !== "win32" }, async t => {
  let f;
  f = await fixture(t, { retire: async (...args) => {
    const result = await retireSealedNativeCapture(...args);
    const objects = path.join(f.primary, ".git", "objects", "info"); await mkdir(objects, { recursive: true });
    await mkdir(path.join(f.group, "remaining-objects"));
    await writeFile(path.join(objects, "alternates"), path.join(f.group, "remaining-objects") + "\n");
    return result;
  } });
  const input = await f.admit(), result = await f.owner.prune(input);
  assert.equal(result.status, "unknown"); assert.match(result.reason, /live dependency/u);
  assert.equal(f.stats().calls, 1); assert.equal(f.stats().active, false);
  assert.equal(f.store.getReadonly(input.operationId).metadata.technicalDisposalBatchSequence, 1);
});

test("a stopped native disposal revalidates the old remainder against a fresh live graph", { skip: process.platform !== "win32" }, async t => {
  for (const [name, refusal] of [
    ["unrelated store", null],
    ["added path", /Disposal remainder file changed/u],
    ["changed shared bytes", /Disposal remainder file changed/u],
    ["missing unrecorded file", /capture-remainder-file-missing/u],
    ["missing empty file", /capture-remainder-file-missing/u],
    ["live borrower", /live dependency/u],
  ]) await t.test(name, async t => {
    let stop = false;
    const nativeBatches = [];
    const f = await fixture(t, {
      quiescent: async () => { if (stop) throw Error("fixture disposal stopped"); },
      retire: async (...args) => {
        const result = await retireSealedNativeCapture(...args);
        nativeBatches.push(result);
        stop = nativeBatches.length === 1;
        return result;
      },
    });
    const survivor = path.join(f.group, "value-065.txt");
    // The existing native plan allows a shared inode's link count and ctime
    // to change. Its bytes still have to match before any resumed effect.
    const alias = path.join(f.root, "survivor-alias");
    await link(survivor, alias);
    const empty = path.join(f.group, "z-empty.txt");
    await writeFile(empty, "");
    const input = await f.admit();
    assert.match((await f.owner.prune(input)).reason, /fixture disposal stopped/u);
    const first = f.store.getReadonly(input.operationId);
    assert.equal(first.metadata.technicalDisposalBatchSequence, 1);
    assert.equal(first.metadata.technicalDisposalLastResult.status, "partial");
    assert.equal(first.metadata.technicalDisposalLogicalBytes, nativeBatches[0].logicalBytes);
    assert.equal(await absent(path.join(f.group, "value-000.txt")), null);
    const planFile = path.join(f.dataDir, "native-git-objects", "proofs", input.binding.inventorySha256 + ".disposal.json");
    const planBytes = await readFile(planFile);
    assert.equal(sha(planBytes), input.binding.inventorySha256);

    const unrelated = path.join(f.root, "unrelated-objects");
    await mkdir(unrelated);
    const target = name === "live borrower" ? f.group : unrelated;
    await writeFile(path.join(f.primary, ".git", "objects", "info", "alternates"), target + "\n");
    if (name === "added path") await writeFile(path.join(f.group, "new.txt"), "keep me\n");
    if (name === "changed shared bytes") await writeFile(alias, "obsolete audit XX\n");
    if (name === "missing unrecorded file") await rm(survivor);
    if (name === "missing empty file") await rm(empty);
    if (name !== "live borrower") {
      const authority = await assertDisposalUnreachable({ target: f.group, dataDir: f.dataDir, runtimeRoot: f.runtimeRoot,
        taskBoard: { list: () => f.tasks }, liveSet: input.candidate.liveSet, readClaimCustodyNamespace: () => null });
      assert.notEqual(authority.dependenciesSha256, input.binding.authority.dependenciesSha256);
    }

    const transition = f.store.transition(first.operationId, { status: "reconciling" }, { expectedRevision: first.revision });
    assert.equal(transition.applied, true);
    const checkpoint = f.store.getReadonly(first.operationId);
    stop = false;
    const resumed = await f.reopenOwner().reconcile(input);
    const latest = f.store.getReadonly(first.operationId);
    assert.equal(latest.operationId, first.operationId);
    assert.deepEqual(latest.metadata.candidate, first.metadata.candidate);
    assert.deepEqual(latest.metadata.binding, first.metadata.binding);
    assert.equal(latest.metadata.technicalDisposalIntent, first.metadata.technicalDisposalIntent);
    assert.deepEqual(await readFile(planFile), planBytes);
    if (refusal) {
      assert.equal(resumed.status, "unknown");
      assert.match(resumed.reason, refusal);
      if (name.startsWith("missing ")) {
        assertRemainderFence(checkpoint, latest);
        assert.equal(f.stats().calls, 2);
      } else {
        assert.deepEqual(latest, checkpoint);
        assert.equal(f.stats().calls, 1);
      }
      if (name !== "missing unrecorded file") assert.ok(await absent(survivor));
    } else {
      assert.equal(resumed.status, "removed", resumed.reason);
      assert.equal(await absent(f.group), null);
      assert.equal(latest.metadata.technicalDisposalBatchSequence, nativeBatches.length);
      assert.equal(resumed.logicalBytes, input.binding.allocation.logicalBytes);
      assert.equal(resumed.allocatedBytesUnlinked, nativeBatches.reduce((total, batch) => total + batch.allocatedBytesUnlinked, 0));
      assert.equal(await readFile(alias, "utf8"), "obsolete audit 65\n");
    }
  });
});

test("an original partial disposal must identify the exact removed set after live graph drift", { skip: process.platform !== "win32" }, async t => {
  for (const cut of ["equal-byte substitution", "disappearance after validation"]) await t.test(cut, async t => {
    let stop = false, armed = false, observations = 0, batches = 0;
    let late;
    const f = await fixture(t, {
      quiescent: async () => {
        if (stop) throw Error("isolated stop after the first native batch");
        if (armed && ++observations === 2) await rm(late);
      },
      retire: async (...args) => {
        const result = await retireSealedNativeCapture(...args);
        stop = ++batches === 1;
        return result;
      },
    });
    late = path.join(f.group, "z-late.txt");
    const earlier = path.join(f.group, "value-000.txt");
    const outsideAlias = path.join(f.root, "early-file-outside-alias");
    const exactBytes = await readFile(earlier);
    if (cut === "equal-byte substitution") await link(earlier, outsideAlias);
    await writeFile(late, exactBytes);
    const input = await f.admit();
    assert.match((await f.owner.prune(input)).reason, /isolated stop/u);
    const original = f.store.getReadonly(input.operationId);
    assert.equal(original.metadata.technicalDisposalBatchSequence, 1);
    assert.equal(await absent(earlier), null);
    assert.ok(await absent(late));
    const unrelated = path.join(f.root, "fresh-unrelated-objects");
    await mkdir(unrelated);
    await writeFile(path.join(f.primary, ".git", "objects", "info", "alternates"), unrelated + "\n");
    if (cut === "equal-byte substitution") {
      await link(outsideAlias, earlier);
      await rm(late);
    }
    assert.equal(f.store.transition(input.operationId, { status: "reconciling" }, { expectedRevision: original.revision }).applied, true);
    const checkpoint = f.store.getReadonly(input.operationId);
    stop = false;
    armed = cut === "disappearance after validation";
    const result = await f.reopenOwner().reconcile(input);
    const terminal = f.store.getReadonly(input.operationId);
    t.diagnostic(JSON.stringify({ cut, status: result.status, nativeCalls: f.stats().calls,
      checkpointCursor: checkpoint.metadata.technicalDisposalBatchSequence,
      finalCursor: terminal.metadata.technicalDisposalBatchSequence,
      plannedBytes: input.binding.allocation.logicalBytes, receiptBytes: result.logicalBytes,
      groupStillPresent: Boolean(await absent(f.group)),
      restoredNameStillPresent: Boolean(await absent(earlier)) }));
    assert.equal(result.status, "unknown", "unproved disappearance may not complete the original");
    assert.ok(await absent(path.join(f.group, "value-065.txt")), "the surviving file must not be deleted");
    if (cut === "equal-byte substitution") assert.ok(await absent(earlier), "the restored name must not be deleted again");
    assertRemainderFence(checkpoint, terminal);
  });
});

test("legacy multi-batch receipts require a unique native prefix", { skip: process.platform !== "win32" }, async t => {
  for (const ambiguous of [false, true]) await t.test(ambiguous ? "ambiguous zero-byte boundary" : "durable prefix after recovery", async t => {
    let batches = 0, stopAt = 2;
    const f = await fixture(t, {
      quiescent: async () => { if (batches === stopAt) throw Error("isolated stop"); },
      retire: async (...args) => {
        const result = await retireSealedNativeCapture(...args);
        batches++;
        return result;
      },
    });
    for (let i = 0; i < 140; i++) await writeFile(path.join(f.group, `z-${String(i).padStart(3, "0")}.txt`), "suffix\n");
    const names = (await readdir(f.group)).sort();
    if (ambiguous) {
      // The unrecorded first batch could have consumed 63 or 64 names:
      // adding the empty 128th file and dropping the empty 64th keeps the
      // recorded last batch's count and byte total the same.
      for (const index of [63, 127]) await writeFile(path.join(f.group, names[index]), "");
    }
    const input = await f.admit();
    assert.match((await f.owner.prune(input)).reason, /isolated stop/u);
    const original = f.store.getReadonly(input.operationId);
    assert.equal(original.metadata.technicalDisposalBatchSequence, 2);
    assert.equal(original.metadata.technicalDisposalRemovedPrefix, undefined);
    assert.equal(await absent(path.join(f.group, names[127])), null);
    assert.ok(await absent(path.join(f.group, names[128])));
    const alternate = path.join(f.primary, ".git", "objects", "info", "alternates");
    const unrelated = path.join(f.root, "unrelated-objects");
    await mkdir(unrelated);
    await writeFile(alternate, unrelated + "\n");
    stopAt = 3;
    const resumed = await f.reopenOwner().reconcile(input);
    const checkpoint = f.store.getReadonly(input.operationId);
    if (ambiguous) {
      assert.equal(resumed.status, "unknown");
      assert.match(resumed.reason, /capture-remainder-checkpoint-ambiguous/u);
      assertRemainderFence(original, checkpoint);
      assert.ok(await absent(path.join(f.group, names[128])));
      return;
    }

    assert.match(resumed.reason, /isolated stop/u);
    assert.equal(checkpoint.metadata.technicalDisposalBatchSequence, 3);
    assert.equal(checkpoint.metadata.technicalDisposalRemovedPrefix, 192);
    assert.deepEqual(checkpoint.metadata.binding, original.metadata.binding);
    await rm(alternate);
    stopAt = 0;
    const completed = await f.reopenOwner().reconcile(input);
    assert.equal(completed.status, "removed", completed.reason);
    assert.equal(completed.logicalBytes, input.binding.allocation.logicalBytes);
    const terminal = f.store.getReadonly(input.operationId);
    assert.equal(terminal.metadata.technicalDisposalRemovedPrefix, names.length);
    assert.equal((await f.reopenOwner().reconcile(input)).status, "already-removed");
    assert.deepEqual(f.store.getReadonly(input.operationId), terminal);
  });
});

test("the strict native resume fence survives a lost batch checkpoint", { skip: process.platform !== "win32" }, async t => {
  for (const cut of ["restored graph", "changed graph", "lost fence CAS"]) await t.test(cut, async t => {
    let stop = true;
    const batches = [];
    const f = await fixture(t, {
      checkCheckpoint: false,
      quiescent: async () => { if (stop && batches.length === 1) throw Error("isolated stop"); },
      retire: async (...args) => {
        if (args[3].remainder) {
          assert.equal(f.store.getReadonly("disposal-original").metadata.technicalDisposalRemainderRequired, true);
        }
        const result = await retireSealedNativeCapture(...args);
        batches.push(result);
        return result;
      },
    });
    for (let i = 0; i < 140; i++) await writeFile(path.join(f.group, `z-${String(i).padStart(3, "0")}.txt`), "suffix\n");
    const input = await f.admit();
    assert.match((await f.owner.prune(input)).reason, /isolated stop/u);
    const original = f.store.getReadonly(input.operationId);
    assert.equal(original.metadata.technicalDisposalBatchSequence, 1);
    assert.equal(original.metadata.technicalDisposalRemovedPrefix, undefined);
    const alternate = path.join(f.primary, ".git", "objects", "info", "alternates");
    const unrelated = path.join(f.root, "unrelated-objects");
    await mkdir(unrelated);
    await writeFile(alternate, unrelated + "\n");
    const transition = f.store.transition.bind(f.store);
    f.store.transition = (id, patch, options) => {
      const lose = cut === "lost fence CAS" ? patch.metadata?.technicalDisposalRemainderRequired
        : patch.metadata?.technicalDisposalBatchSequence === 2;
      return lose ? { applied: false } : transition(id, patch, options);
    };
    stop = false;
    const interrupted = await f.owner.reconcile(input);
    assert.equal(interrupted.status, "unknown");
    assert.match(interrupted.reason, /original CAS changed/u);
    const checkpoint = f.store.getReadonly(input.operationId);
    const lastSurvivor = path.join(f.group, "z-139.txt");
    if (cut === "lost fence CAS") {
      assert.deepEqual(checkpoint, original);
      assert.equal(f.stats().calls, 1);
      assert.ok(await absent(path.join(f.group, "value-065.txt")));
      assert.ok(await absent(lastSurvivor));
      return;
    }

    assertRemainderFence(original, checkpoint);
    assert.equal(batches.length, 2);
    assert.ok(batches[1].logicalBytes > 0);
    assert.equal(await absent(path.join(f.group, "value-065.txt")), null);
    if (cut === "restored graph") await rm(alternate);
    const resumed = await f.reopenOwner().reconcile(input);
    assert.equal(resumed.status, "unknown");
    assert.match(resumed.reason, /capture-remainder-file-missing/u);
    assert.equal(batches.length, 2);
    assert.equal(f.stats().calls, 3);
    assert.ok(await absent(lastSurvivor));
    assert.deepEqual(f.store.getReadonly(input.operationId), checkpoint);
  });
});

test("lost progress persistence stops before another native call", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), input = await f.admit(), transition = f.store.transition.bind(f.store);
  f.store.transition = (id, patch, options) => patch.metadata?.technicalDisposalBatchSequence ? { applied: false } : transition(id, patch, options);
  const result = await f.owner.prune(input);
  assert.equal(result.status, "unknown"); assert.equal(f.stats().calls, 1); assert.equal(f.stats().active, false);
  assert.ok(f.store.getReadonly(input.operationId).metadata.technicalDisposalIntent);
});

test("archive-retirement native entry cannot consume an explicit-disposal plan", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), plan = await inventoryNativeCapture(f.group, { explicitDisposal: true });
  const raw = Buffer.from(JSON.stringify(plan)), file = path.join(f.root, "plan.json"); await writeFile(file, raw);
  await assert.rejects(retireSealedNativeCapture(f.group, file, sha(raw)), /disposal-authority-mismatch/u);
  assert.ok(await lstat(f.group));
});

test("canonical public Task artifact factory reaches disposal through existing runApproved registry", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), taskGit = new TaskGitWorkspaceService({ dataDir: f.dataDir, readClaimCustodyNamespace: () => null, recordTiming: () => {} });
  const taskBoard = { retentionTasks: () => f.tasks, task: () => null };
  const owner = taskGit.artifactRetentionOwner({ taskBoard, store: f.store, readGeneration: () => null });
  const preview = await owner.preview({ candidate: f.candidate }); assert.equal(preview.status, "eligible", preview.reason);
  const ids = ["runtime-update-backup", "native-merge-transport", "runtime-release", "release-generation-transport", "release-selected-repository"];
  const service = new StorageRetentionService({ store: f.store,
    owners: [...ids.map(id => ({ id, list: async () => ({ items: [], done: true }), preview: async () => { throw Error("unselected"); }, prune: async () => {}, reconcile: async () => {} })), owner],
    readContext: () => ({ ready: true, releaseId: "current" }), withLease: action => withStorageRetentionLease(f.dataDir, action) });
  t.after(() => service.close());
  await service.runApproved([{ ownerId: owner.id, candidate: f.candidate, binding: preview.binding }]);
  const row = f.store.latestStorageArtifactReadonly(owner.id, f.candidate.id);
  assert.equal(row.status, "succeeded", row.metadata.lastObservation?.reason);
  assert.equal(row.metadata.result.status, "removed"); assert.equal(await absent(f.group), null);
  assert.equal(await absent(path.join(f.dataDir, "native-git-objects", "sha1")), null);
});

test("canonical dev and independent-custody alternate chains cannot be omitted by explicit input", async t => {
  const f = await fixture(t);
  for (const [namespace, leaf] of [["dev-worktrees", ""], ["task-custody", "repository"]]) {
    const root = path.join(f.dataDir, namespace, "active", leaf), objects = path.join(root, ".git", "objects", "info");
    await mkdir(objects, { recursive: true });
    const target = path.join(f.group, "objects"); await mkdir(target, { recursive: true });
    await writeFile(path.join(objects, "alternates"), target + "\n");
    assert.match((await f.owner.preview({ candidate: f.candidate })).reason, /live dependency/u);
    await rm(path.join(f.dataDir, namespace), { recursive: true });
  }
  assert.equal(f.stats().calls, 0);
});

test("open native Task unfinished or uncommitted work remains protected", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), task = f.tasks[0];
  task.status = "started"; task.workflowStatus = "in_progress"; task.completedAt = null;
  const file = path.join(path.dirname(f.group), "merge.json"), journal = JSON.parse(await readFile(file));
  journal.merging = true; await writeFile(file, JSON.stringify(journal));
  assert.match((await f.owner.preview({ candidate: f.candidate })).reason, /unfinished native work/u);
  journal.merging = false; await writeFile(file, JSON.stringify(journal));
  await git(f.group, ["init", "--template=", "-b", "main"]);
  const taskGit = new TaskGitWorkspaceService({ dataDir: f.dataDir, readClaimCustodyNamespace: () => null, recordTiming: () => {} });
  const owner = taskGit.artifactRetentionOwner({ taskBoard: { retentionTasks: () => f.tasks, task: () => task }, store: f.store, readGeneration: () => null });
  assert.match((await owner.preview({ candidate: f.candidate })).reason, /uncommitted work/u);
  assert.equal(f.stats().calls, 0);
});

test("resolved user-runtime alias protects user state without retaining the whole technical namespace", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), alias = path.join(f.root, "user-runtime-alias");
  await symlink(f.runtimeRoot, alias, "junction");
  const result = await assertDisposalUnreachable({ target: f.group, dataDir: f.dataDir, runtimeRoot: f.runtimeRoot,
    taskBoard: { list: () => f.tasks }, liveSet: f.candidate.liveSet, readClaimCustodyNamespace: () => null, localUserRoot: alias });
  assert.ok(result.liveRoots > 0);
  await assert.rejects(assertDisposalUnreachable({ target: path.join(f.runtimeRoot, "attachments"), dataDir: f.dataDir,
    runtimeRoot: f.runtimeRoot, taskBoard: { list: () => f.tasks }, liveSet: f.candidate.liveSet,
    readClaimCustodyNamespace: () => null, localUserRoot: alias }), /live dependency/u);
});

test("technical disposal protects a guarded rollback release as a live dependency", async t => {
  const f = await fixture(t);
  const previous = path.join(f.runtimeRoot, "releases", "previous");
  await mkdir(previous);
  await writeFile(path.join(previous, "runtime-manifest.json"), "{}");
  await writeFile(path.join(f.runtimeRoot, "current.json"), JSON.stringify({
    current: "current", previous: null, guardedPrevious: "previous",
  }));
  await assert.rejects(assertDisposalUnreachable({ target: previous, dataDir: f.dataDir,
    runtimeRoot: f.runtimeRoot, taskBoard: { list: () => f.tasks }, liveSet: f.candidate.liveSet,
    readClaimCustodyNamespace: () => null, localUserRoot: null }), /live dependency/u);
});

test("explicit completed synthetic fixture disposal does not archive its synthetic DB and WAL", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), group = path.join(f.root, "AH429-installer-finished-fixture");
  await rename(f.group, group);
  await writeFile(path.join(group, "runtime.sqlite"), "synthetic completed fixture DB\n");
  await writeFile(path.join(group, "runtime.sqlite-wal"), "synthetic completed fixture WAL\n");
  f.liveInput.disposableSyntheticFixtures = [{ root: group, disposition: "completed-synthetic-fixture-user-disposal-v1" }];
  const raw = Buffer.from(JSON.stringify(f.liveInput)); await writeFile(f.liveFile, raw);
  Object.assign(f.candidate, { category: "synthetic-private-fixture", root: group, liveSet: { path: f.liveFile, bytes: raw.length, sha256: sha(raw) } });
  f.candidate.id = sha(JSON.stringify([f.candidate.category, f.candidate.root]));
  const input = await f.admit(), result = await f.owner.prune(input);
  assert.equal(result.status, "removed", result.reason); assert.equal(await absent(group), null);
  assert.equal(await absent(path.join(f.dataDir, "native-git-objects", "sha1")), null);
  assert.equal(await readFile(f.shared, "utf8"), "shared bytes\n");
});

test("canonical compact Task census works through service and readonly store without hydrating history", async t => {
  const f = await fixture(t), databaseFile = path.join(f.dataDir, "journal.sqlite");
  const store = new TaskBoardStore({ databaseFile });
  const task = store.create({ text: "Open Task", bucket: "backlog" });
  store.recordTaskGitReference({ taskId: task.id, projectRoot: f.primary, branch: "HUB-12",
    resultSnapshot: { repoRoot: f.primary, tree: "c".repeat(40) } });
  store.close();
  const readonly = new TaskBoardStore({ databaseFile, readOnly: true });
  try {
    const rows = TaskBoardService.prototype.retentionTasks.call({ store: readonly });
    assert.equal(rows.length, 1); assert.equal(rows[0].id, task.id); assert.equal(rows[0].completedAt, null);
    assert.deepEqual(rows[0].gitReferences, [{ projectRoot: f.primary, branch: "HUB-12", resultCommit: "c".repeat(40) }]);
    assert.equal(rows[0].description, undefined); assert.equal(rows[0].workLog, undefined);
  } finally { readonly.close(); }
});

test("explicit whole ignored-WIP and nested obsolete-audit groups have only the typed disposal authority", async t => {
  const f = await fixture(t);
  for (const [category, root] of [["task-ignored-wip", path.join(f.dataDir, "task-worktrees", f.tasks[0].id, taskRepositoryKey(f.primary), "AgentHub", "WIP")],
    ["obsolete-audit", path.join(f.runtimeRoot, "audits", "old-review", "private-validation")]]) {
    await mkdir(root, { recursive: true }); await writeFile(path.join(root, "old-result.txt"), "regenerable obsolete result\n");
    const candidate = { ...f.candidate, category, root };
    candidate.id = sha(JSON.stringify([category, root]));
    const result = await f.owner.preview({ candidate }); assert.equal(result.status, "eligible", result.reason);
  }
  assert.equal(f.stats().calls, 0);
});

test("disposable WIP requires exact completed Task/source namespace and fences later reopening", async t => {
  const f = await fixture(t), root = path.join(f.dataDir, "task-worktrees", f.tasks[0].id, taskRepositoryKey(f.primary), "WIP");
  await mkdir(root, { recursive: true }); await writeFile(path.join(root, "old-result.txt"), "old audit\n");
  const candidate = { ...f.candidate, category: "task-ignored-wip", root };
  candidate.id = sha(JSON.stringify([candidate.category, root]));
  const before = await f.owner.preview({ candidate }); assert.equal(before.status, "eligible", before.reason);
  assert.deepEqual(before.binding.authority.taskDisposition.sourceReference, f.tasks[0].gitReferences[0]);
  const bad = { ...candidate, repositoryRoot: path.join(f.root, "foreign-source") };
  assert.match((await f.owner.preview({ candidate: bad })).reason, /source namespace differs/u);
  const task = f.tasks.pop();
  assert.match((await f.owner.preview({ candidate })).reason, /completed canonical Task/u);
  f.tasks.push(task);task.workflowStatus = "in_progress";
  f.store.create({ operationId: "wip-original", kind: "storage-retention", streamId: "agent-hub-runtime", threadId: "wip",
    status: "running", metadata: { owner: f.owner.id, admitted: true, candidate, binding: before.binding } });
  const result = await f.owner.prune({ operationId: "wip-original", candidate, binding: before.binding });
  assert.equal(result.status, "unknown"); assert.match(result.reason, /completed canonical Task/u);
  assert.equal(f.stats().calls, 0);
});

test("actual public factory disposes completed Task whole WIP under Task and native leases", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), target = path.join(f.dataDir, "task-worktrees", f.tasks[0].id, taskRepositoryKey(f.primary), "AgentHub", "WIP");
  await mkdir(path.dirname(target), { recursive: true }); await rename(f.group, target);
  Object.assign(f.candidate, { category: "task-ignored-wip", root: target });
  f.candidate.id = sha(JSON.stringify([f.candidate.category, target]));
  const before = structuredClone(f.tasks);
  const taskGit = new TaskGitWorkspaceService({ dataDir: f.dataDir, readClaimCustodyNamespace: () => null, recordTiming: () => {} });
  const owner = taskGit.artifactRetentionOwner({ taskBoard: { retentionTasks: () => f.tasks, task: () => f.tasks[0] }, store: f.store, readGeneration: () => null });
  const preview = await owner.preview({ candidate: f.candidate }); assert.equal(preview.status, "eligible", preview.reason);
  const ids = ["runtime-update-backup", "native-merge-transport", "runtime-release", "release-generation-transport", "release-selected-repository"];
  const service = new StorageRetentionService({ store: f.store,
    owners: [...ids.map(id => ({ id, list: async () => ({ items: [], done: true }), preview: async () => { throw Error("unselected"); }, prune: async () => {}, reconcile: async () => {} })), owner],
    readContext: () => ({ ready: true, releaseId: "current" }), withLease: action => withStorageRetentionLease(f.dataDir, action) });
  t.after(() => service.close());
  await service.runApproved([{ ownerId: owner.id, candidate: f.candidate, binding: preview.binding }]);
  const row = f.store.latestStorageArtifactReadonly(owner.id, f.candidate.id);
  assert.equal(row.status, "succeeded", row.metadata.lastObservation?.reason);
  assert.equal(row.metadata.result.status, "removed"); assert.equal(await absent(target), null);
  assert.deepEqual(f.tasks, before); assert.ok(await lstat(f.primary));
  assert.equal(await readFile(f.shared, "utf8"), "shared bytes\n");
});

test("redirected derivative-plan directory refuses before metadata write or native effect", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), input = await f.admit(), outside = path.join(f.root, "outside-proof-owner");
  await mkdir(outside);
  await symlink(outside, path.join(f.dataDir, "native-git-objects"), "junction");
  const result = await f.owner.prune(input);
  assert.equal(result.status, "unknown"); assert.match(result.reason, /proof directory redirected/u);
  assert.deepEqual(await readdir(outside), []); assert.equal(f.stats().calls, 0);
  assert.equal(f.store.getReadonly(input.operationId).metadata.technicalDisposalIntent, undefined);
});


async function preparedReleaseFixture(f) {
  const metadata = path.join(f.dataDir, "release-repositories", taskRepositoryKey(f.primary));
  const repository = path.join(metadata, "repository"), evidence = path.join(metadata, "evidence");
  await mkdir(repository, { recursive: true }); await mkdir(evidence, { recursive: true });
  await git(repository, ["init", "--template=", "-b", "main"]);
  await git(repository, ["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "--allow-empty", "-m", "Prepared fixture"]);
  const head = await git(repository, ["rev-parse", "HEAD"]);
  const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, compositionPolicy: "main-selected-git-merge-v1", releaseRoot: repository, head }));
  const manifestHash = sha(manifestBytes), manifest = path.join(evidence, manifestHash + ".json");
  await writeFile(manifest, manifestBytes);
  const checkpoint = path.join(metadata, "checkpoint.json"), preparation = path.join(metadata, "native-preparation.json");
  const value = { schemaVersion: 2, phase: "prepared", compositionPolicy: "main-selected-git-merge-v1",
    planRevision: "a".repeat(64), manifestHash, manifestFile: manifest, baseCommit: head, preReleaseHead: head };
  await writeFile(checkpoint, JSON.stringify(value));
  await writeFile(preparation, JSON.stringify({ version: 1, phase: "completed", target: head, manifestHash }));
  const old = path.join(metadata, "native-merges", "e".repeat(24), "repository"); await mkdir(old, { recursive: true });
  await writeFile(path.join(old, "stale.txt"), "obsolete selected technical copy\n");
  await writeFile(path.join(path.dirname(old), "merge.json"), JSON.stringify({ version: 1,
    identity: { taskId: f.tasks[0].id }, next: 1, head: "c".repeat(40), merging: false, conflict: null }));
  const candidate = { ...f.candidate, category: "selected-merge-copy", root: old, cursor: old };
  candidate.id = sha(JSON.stringify([candidate.category, candidate.root]));
  const collect = target => assertDisposalUnreachable({ target, dataDir: f.dataDir, runtimeRoot: f.runtimeRoot,
    taskBoard: { list: () => f.tasks }, liveSet: f.candidate.liveSet, readClaimCustodyNamespace: () => null,
    localUserRoot: null, includeDependencies: true });
  return { metadata, repository, evidence, checkpoint, preparation, manifest, value, candidate, collect };
}

test("active prepared release unit protects sibling metadata while unbound selected copies remain eligible", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), active = await preparedReleaseFixture(f);
  for (const target of [active.repository, active.checkpoint, active.preparation, active.evidence, active.manifest]) {
    await assert.rejects(active.collect(target), /live dependency/u);
  }
  const old = await f.owner.preview({ candidate: active.candidate });
  assert.equal(old.status, "eligible", old.reason); assert.equal(f.stats().calls, 0);
  // A missing current derivative stays a protected reference until its owner
  // restores it; this does not make unrelated obsolete copies live.
  await rm(active.evidence, { recursive: true });
  await assert.rejects(active.collect(active.evidence), /live dependency/u);
  const snapshot = await active.collect(active.candidate.root);
  assert.ok(snapshot.dependencies.some(item => item.path === active.manifest && item.absent === true));
  assert.equal((await f.owner.preview({ candidate: active.candidate })).status, "eligible");
  assert.equal(f.stats().calls, 0);
});

test("changed prepared checkpoint fences an admitted disposal before any native call", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), active = await preparedReleaseFixture(f), input = await f.admit();
  const row = f.store.getReadonly(input.operationId);
  await writeFile(active.checkpoint, JSON.stringify({ ...active.value, planRevision: "b".repeat(64) }));
  const result = await f.owner.prune(input);
  assert.equal(result.status, "unknown"); assert.match(result.reason, /live proof changed/u);
  assert.equal(f.stats().calls, 0); assert.ok(await absent(f.group));
  assert.deepEqual(f.store.getReadonly(input.operationId), row);
});
