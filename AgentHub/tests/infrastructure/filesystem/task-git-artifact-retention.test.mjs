import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { taskRepositoryKey } from "../../../src/domain/task-git-reference.mjs";
import { MaintenanceOperationStore } from "../../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { OwnedNativeObjectStore } from "../../../src/infrastructure/filesystem/owned-native-object-store.mjs";
import { TaskGitArtifactRetention } from "../../../src/infrastructure/filesystem/task-git-artifact-retention.mjs";
import { TaskGitWorkspaceService } from "../../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { TaskBoardStore } from "../../../src/infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { StorageRetentionService } from "../../../src/application/storage-retention-service.mjs";
import { withStorageRetentionLease } from "../../../src/composition/storage-retention-composition.mjs";
import { retireSealedNativeCapture } from "../../../src/infrastructure/filesystem/sealed-native-capture.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const taskId = "11111111-1111-4111-8111-111111111111";
async function gitAt(cwd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["--no-optional-locks", ...args], { cwd, windowsHide: true, stdio: ["pipe", options.stdoutFd ?? "pipe", "pipe"] });
    const stdout = [], stderr = [];
    child.stdout?.on("data", b => stdout.push(b)); child.stderr.on("data", b => stderr.push(b));
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(Error("Fixture Git: " + Buffer.concat(stderr).toString("utf8")));
      const body = Buffer.concat(stdout);
      const output = options.raw || options.encoding === "buffer" ? body : body.toString("utf8");
      resolve(options.raw || options.rawOutput || Buffer.isBuffer(output) ? output : output.trim());
    });
    child.stdin.end(options.input);
  });
}

async function fixture(t, { sourceCheck = async () => {}, artifactCheck = async () => {}, retire } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-task-artifact-"));
  const closers = [];
  t.after(async () => { for (const close of closers) await close(); await rm(root, { recursive: true, force: true }); });
  const dataDir = path.join(root, "data"), primary = path.join(root, "primary");
  await mkdir(primary, { recursive: true });
  await gitAt(primary, ["init", "--template=", "-b", "main"]);
  await gitAt(primary, ["config", "user.name", "Fixture"]); await gitAt(primary, ["config", "user.email", "fixture@example.invalid"]);
  for (let i = 0; i < 65; i++) await writeFile(path.join(primary, `value-${i}.txt`), `value ${i}\n`);
  await gitAt(primary, ["add", "."]); await gitAt(primary, ["commit", "-m", "source"]);
  const head = await gitAt(primary, ["rev-parse", "HEAD"]);
  await gitAt(primary, ["update-ref", "refs/heads/HUB-12", head]);
  const repositoryKey = taskRepositoryKey(primary), relativePath = "AgentHub/WIP/completed-probe/repository";
  const outer = path.join(dataDir, "task-worktrees", taskId, repositoryKey);
  const repository = path.join(outer, ...relativePath.split("/"));
  await mkdir(path.dirname(repository), { recursive: true });
  await gitAt(primary, ["clone", "--no-local", "--template=", primary, repository]);
  const dangling = await gitAt(repository, ["hash-object", "-w", "--stdin"], { input: "private unreachable\n" });
  await gitAt(repository, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "tag", "-a", "private-tag", "-m", "retained", head]);
  await writeFile(path.join(repository, "value-0.txt"), "staged variant\n");
  await gitAt(repository, ["add", "value-0.txt"]);
  const stagedOid = await gitAt(repository, ["rev-parse", ":value-0.txt"]);
  await writeFile(path.join(repository, "value-0.txt"), "working variant\n");
  await writeFile(path.join(repository, "unique.txt"), "unique historical evidence\n");
  const rawIndex = await readFile(path.join(repository, ".git", "index"));
  const task = { id: taskId, revision: 7, status: "done", workflowStatus: "done", completedAt: "2026-01-01T00:00:00Z",
    gitReferences: [{ projectRoot: primary, branch: "HUB-12", resultCommit: head }] };
  const candidate = { kind: "task-git-artifact-retirement-v1", id: `${taskId}:${repositoryKey}:${relativePath}`,
    cursor: relativePath, taskId, repositoryKey, repositoryRoot: primary, relativePath,
    disposition: { kind: "finished-task-private-git-materialization-v1", purpose: "completed-technical-copy",
      protectedObjectStores: [path.join(primary, ".git", "objects")] } };
  const store = new MaintenanceOperationStore({ dataDir });
  let leaseActive = false, nativeCalls = 0, fullReads = 0, namespace = null, unresolved = false;
  const lease = { assertOwned: async () => assert.equal(leaseActive, true) };
  const objects = new OwnedNativeObjectStore({ dataDir, store, gitAt, assertCurrent: lease.assertOwned });
  const readArchive = objects.readArchive.bind(objects);
  objects.readArchive = (...args) => { fullReads++; return readArchive(...args); };
  const timings = [];
  const owner = new TaskGitArtifactRetention({ dataDir, taskBoard: { task: () => task }, store,
    recordTiming: x => timings.push(x), readClaimCustodyNamespace: () => namespace,
    readLifecycle: () => { if (unresolved) throw Error("unresolved original"); return { taskId, originalsSha256: "b".repeat(64), retainedUnknownOriginals: ["stopped-old-original"] }; },
    assertSourceUnpinned: async () => sourceCheck({ nativeCalls }),
    withOwnedArtifact: async (item, action) => {
      assert.deepEqual(item, candidate); leaseActive = true;
      try { return await action({ lease, objects, assertArtifactQuiescent: artifactCheck,
        git: (args, options) => gitAt(repository, args, options),
        readSourceReference: branch => gitAt(primary, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]) }); }
      finally { leaseActive = false; }
    },
    retire: async (...args) => {
      if (nativeCalls) assert.equal(store.getReadonly("artifact-original").metadata.taskArtifactBatchSequence, nativeCalls);
      nativeCalls++;
      return (retire ?? retireSealedNativeCapture)(...args);
    },
  });
  return { root, dataDir, primary, outer, repository, candidate, owner, store, objects, task, head, dangling, stagedOid, rawIndex, timings,
    close: x => closers.push(x), setNamespace: x => { namespace = x; }, setUnresolved: x => { unresolved = x; },
    stats: () => ({ leaseActive, nativeCalls, fullReads }),
    async admit() { const preview = await owner.preview({ candidate }); assert.equal(preview.status, "eligible", preview.reason);
      store.create({ operationId: "artifact-original", kind: "storage-retention", streamId: "agent-hub-runtime", threadId: "fixture", status: "running",
        metadata: { owner: owner.id, candidate, admitted: true, binding: preview.binding } });
      return { candidate, binding: preview.binding, operationId: "artifact-original" }; },
  };
}

test("private dirty Git artifact preserves all variants before joined native retirement", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), input = await f.admit();
  const sourceBefore = await gitAt(f.primary, ["show-ref"]), taskBefore = structuredClone(f.task);
  const result = await f.owner.prune(input);
  assert.equal(result.status, "removed", result.reason);
  assert.ok(result.totalFiles > 64); assert.ok(f.stats().nativeCalls > 1);
  assert.equal(f.stats().fullReads, 2); assert.equal(f.stats().leaseActive, false);
  assert.equal(await lstat(f.repository).catch(e => e.code === "ENOENT" ? null : Promise.reject(e)), null);
  assert.equal(await gitAt(f.primary, ["show-ref"]), sourceBefore); assert.deepEqual(f.task, taskBefore);
  assert.ok(await lstat(f.outer));
  const archived = await f.owner.withRetainedArchive({ operationId: input.operationId, candidate: f.candidate }, x => x);
  assert.ok(archived.manifest.objects.some(x => x.oid === f.dangling));
  assert.ok(archived.manifest.objects.some(x => x.oid === f.stagedOid));
  assert.ok(archived.manifest.objects.some(x => x.type === "tag"));
  for (const [name, expected] of [[".git/index", f.rawIndex], ["value-0.txt", Buffer.from("working variant\n")], ["unique.txt", Buffer.from("unique historical evidence\n")]]) {
    const raw = archived.manifest.files.find(x => x.path === name);
    assert.ok(raw, name); assert.deepEqual(await gitAt(archived.repository, ["cat-file", "blob", raw.blob], { raw: true }), expected);
  }
  assert.deepEqual(input.binding.authority.lifecycle.retainedUnknownOriginals, ["stopped-old-original"]);
  assert.ok(f.timings.some(x => x.stage === "native-retire:producer-close"));
});

test("unfinished, independent-custody and unresolved Tasks retain their artifacts", async t => {
  const f = await fixture(t);
  f.task.workflowStatus = "in_progress";
  assert.equal((await f.owner.preview({ candidate: f.candidate })).status, "retained");
  f.task.workflowStatus = "done"; f.setNamespace({ epoch: "live" });
  assert.match((await f.owner.preview({ candidate: f.candidate })).reason, /independent claim custody/u);
  f.setNamespace(null); f.setUnresolved(true);
  assert.match((await f.owner.preview({ candidate: f.candidate })).reason, /unresolved original/u);
  assert.equal(f.stats().nativeCalls, 0); assert.equal(f.stats().fullReads, 0);
});

test("artifact source reference drift refuses before archive intake", async t => {
  const f = await fixture(t), input = await f.admit();
  f.task.gitReferences[0].resultCommit = "f".repeat(40);
  const result = await f.owner.prune(input);
  assert.equal(result.status, "unknown"); assert.match(result.reason, /source branch changed/u);
  assert.equal(f.stats().nativeCalls, 0); assert.equal(f.stats().fullReads, 0);
});

test("Task artifact live child is checked independently of the source repository", async t => {
  const f = await fixture(t, { artifactCheck: async () => { throw Error("artifact child still active"); } });
  const result = await f.owner.preview({ candidate: f.candidate });
  assert.equal(result.status, "retained"); assert.match(result.reason, /artifact child still active/u);
  assert.equal(f.stats().nativeCalls, 0); assert.equal(f.stats().fullReads, 0);
});

test("raw transports, whole WIP and escaped paths have no Git-artifact authority", async t => {
  const f = await fixture(t);
  for (const relativePath of ["../outside", "AgentHub/WIP", "AgentHub/WIP/../source", "AgentHub/WIP/copy.zip"]) {
    const candidate = { ...f.candidate, relativePath, id: `${taskId}:${f.candidate.repositoryKey}:${relativePath}` };
    assert.equal((await f.owner.preview({ candidate })).status, "retained");
  }
  assert.equal(f.stats().nativeCalls, 0); assert.equal(f.stats().fullReads, 0);
});

test("canonical claim namespace attached after a positive batch stops SAME original", { skip: process.platform !== "win32" }, async t => {
  let f;
  let calls = 0;
  f = await fixture(t, { retire: async (...args) => {
    const result = await retireSealedNativeCapture(...args);
    if (++calls === 1) {
      const objects = path.join(f.dataDir, "task-custody", "late-epoch", "repository", ".git", "objects");
      await mkdir(path.join(objects, "info"), { recursive: true });
      await writeFile(path.join(objects, "info", "alternates"), path.join(f.repository, ".git", "objects") + "\n");
    }
    return result;
  } });
  const input = await f.admit(), result = await f.owner.prune(input);
  assert.equal(result.status, "unknown"); assert.match(result.reason, /protected object borrower/u);
  assert.equal(f.stats().nativeCalls, 1);
  const row = f.store.getReadonly(input.operationId);
  assert.equal(row.metadata.taskArtifactBatchSequence, 1); assert.equal(row.metadata.taskArtifactLastResult.status, "partial");
  assert.ok(row.metadata.taskArtifactArchive); assert.equal(f.stats().leaseActive, false);
});

test("lost archive reply and lost positive persistence never admit another native batch", { skip: process.platform !== "win32" }, async t => {
  const first = await fixture(t), input = await first.admit();
  first.objects.archive = async () => { throw Error("lost archive reply"); };
  const result = await first.owner.prune(input);
  assert.equal(result.status, "unknown"); assert.equal(first.stats().nativeCalls, 0);
  assert.ok(first.store.getReadonly(input.operationId).metadata.taskArtifactArchiveIntent);
  const second = await fixture(t), next = await second.admit(), transition = second.store.transition.bind(second.store);
  second.store.transition = (id, patch, options) => patch.metadata?.taskArtifactBatchSequence
    ? { applied: false } : transition(id, patch, options);
  const stopped = await second.owner.prune(next);
  assert.equal(stopped.status, "unknown"); assert.equal(second.stats().nativeCalls, 1);
  assert.equal(second.stats().leaseActive, false);
});

test("canonical Task factory and public service retire only typed child while preserving source/card/pending", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), databaseFile = path.join(f.dataDir, "journal.sqlite");
  const catalog = await new WorkspaceCatalogStore({ databaseFile }).load();
  const workspace = catalog.createWorkspace({ name: "Task artifact fixture" });
  const board = new TaskBoardStore({ databaseFile, idFactory: () => taskId });
  f.close(() => { board.close(); catalog.close(); });
  const task = board.create({ text: "Completed Task artifact source", bucket: "workspace", workspaceId: workspace.id, taskPrefix: "HUB" });
  board.recordTaskGitReference({ taskId: task.id, projectRoot: f.primary, branch: "HUB-12", resultSnapshot: { repoRoot: f.primary, tree: f.head } });
  board.setWorkflowStatus(task.id, "done"); board.complete(task.id);
  const taskBefore = board.task(task.id), sourceBefore = await gitAt(f.primary, ["show-ref"]);
  const runtime = path.join(f.root, "releases", "fixture-current"); await mkdir(runtime, { recursive: true });
  await writeFile(path.join(runtime, "runtime-manifest.json"), JSON.stringify({ sourceRoot: f.primary, publicationRevision: f.head }));
  await writeFile(path.join(f.root, "current.json"), JSON.stringify({ current: "fixture-current", previous: null }));
  const taskGit = new TaskGitWorkspaceService({ dataDir: f.dataDir, recordTiming: x => f.timings.push(x),
    readClaimCustodyNamespace: id => catalog.claimCustodyNamespaceForTask(id) });
  const owner = taskGit.artifactRetentionOwner({ taskBoard: board, store: f.store, readGeneration: () => null });
  const preview = await owner.preview({ candidate: f.candidate }); assert.equal(preview.status, "eligible", preview.reason);
  const priorOwners = ["runtime-update-backup", "native-merge-transport", "runtime-release", "release-generation-transport", "release-selected-repository"];
  const old = f.store.create({ operationId: "unrelated-original", kind: "storage-retention", streamId: "agent-hub-runtime", threadId: "other",
    status: "reconciling", metadata: { owner: "native-merge-transport", candidate: { id: "old" }, admitted: true } });
  f.store.create({ operationId: "storage-retention:v1", kind: "storage-retention", streamId: "agent-hub-runtime", threadId: "storage-retention",
    metadata: { version: 1, policyVersion: 4, ownerIds: priorOwners, ownerIndex: 3, cursor: "kept", cycle: "kept-cycle",
      pending: [{ operationId: old.operationId, owner: "native-merge-transport", candidate: { id: "old" } }],
      summary: { removed: 0, alreadyRemoved: 0, logicalBytes: 0, retained: 0, reasons: {} } } });
  const service = new StorageRetentionService({ store: f.store, owners: [...priorOwners.map(id => ({ id,
    list: async () => ({ items: [], done: true }), preview: async () => { throw Error("not selected"); },
    prune: async () => { throw Error("not selected"); }, reconcile: async () => { throw Error("not selected"); } })), owner],
    readContext: () => ({ ready: true, releaseId: "fixture-current" }), withLease: action => withStorageRetentionLease(f.dataDir, action) });
  t.after(() => service.close());
  await service.runApproved([{ ownerId: owner.id, candidate: f.candidate, binding: preview.binding }]);
  const row = f.store.latestStorageArtifactReadonly(owner.id, f.candidate.id);
  assert.equal(row.status, "succeeded", row.metadata.lastObservation?.reason);
  assert.equal(row.metadata.result.status, "removed");
  assert.deepEqual(board.task(task.id), taskBefore); assert.equal(await gitAt(f.primary, ["show-ref"]), sourceBefore);
  assert.deepEqual(f.store.getReadonly(old.operationId), old);
  const parent = f.store.getReadonly("storage-retention:v1");
  assert.equal(parent.metadata.ownerIndex, 3); assert.equal(parent.metadata.cursor, "kept"); assert.equal(parent.metadata.cycle, "kept-cycle");
  assert.deepEqual(parent.metadata.ownerIds, [...priorOwners, owner.id]);
  const saved = await owner.withRetainedArchive({ operationId: row.operationId, candidate: f.candidate }, x => x);
  assert.ok(saved.manifest.objects.some(x => x.oid === f.dangling));
  assert.equal(await lstat(f.repository).catch(e => e.code === "ENOENT" ? null : Promise.reject(e)), null);
  const guards = path.join(f.dataDir, "task-process-tree-guards");
  for (const entry of await readdir(guards, { withFileTypes: true })) if (entry.isDirectory()) assert.deepEqual(await readdir(path.join(guards, entry.name)), []);
});
