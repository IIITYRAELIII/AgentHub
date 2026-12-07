import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TaskGitWorkspaceService } from "../../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { StorageRetentionService } from "../../../src/application/storage-retention-service.mjs";
import { MaintenanceOperationStore } from "../../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { NativeMergeTransportRetention } from "../../../src/infrastructure/filesystem/native-merge-transport-retention.mjs";
import { withInterprocessLocks } from "../../../src/infrastructure/process/interprocess-lock.mjs";
import { readBundleHeads } from "../../../src/infrastructure/filesystem/retained-bundle-heads.mjs";
import { automaticNativeCandidate } from "../../../src/infrastructure/filesystem/native-automatic-disposal.mjs";
import { synchronizePublishedDev } from "../../../src/infrastructure/filesystem/published-dev-sync.mjs";
import { taskRepositoryKey } from "../../../src/domain/task-git-reference.mjs";

function gitAt(cwd, args, { input = null, acceptableExitCodes = [] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const stdout = [], stderr = [];
    child.stdout.on("data", b => stdout.push(b)); child.stderr.on("data", b => stderr.push(b));
    child.on("error", reject);
    child.on("close", code => code === 0 || acceptableExitCodes.includes(code)
      ? resolve(Buffer.concat(stdout).toString("utf8").trim())
      : reject(new Error(Buffer.concat(stderr).toString("utf8") || `git ${args[0]} exited ${code}`)));
    child.stdin.end(input);
  });
}

async function fixture(t, wide = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-native-transport-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "primary"), dataDir = path.join(root, "data");
  await mkdir(source); await mkdir(dataDir);
  await gitAt(source, ["init", "-b", "main"]);
  await writeFile(path.join(source, "text"), "valuable tracked data");
  await gitAt(source, ["add", "."]);
  await gitAt(source, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base"]);
  const commit = await gitAt(source, ["rev-parse", "HEAD"]);
  const blob = await gitAt(source, ["rev-parse", "HEAD:text"]);
  await gitAt(source, ["update-ref", "refs/agent-hub/fixture-evidence", blob]);
  if (wide) {
    await gitAt(source, ["update-ref", "-d", "refs/agent-hub/fixture-evidence"]);
    await gitAt(source, ["update-ref", "--stdin"], { input: Array.from({ length: 700 }, (_, i) =>
      `update refs/agent-hub/retained/${String(i).padStart(5, "0")}/${"x".repeat(60)} ${commit}\n`).join("") });
  }
  await gitAt(source, ["update-ref", "refs/remotes/origin/main", commit]);
  const taskId = "11111111-1111-4111-8111-111111111111";
  const identity = { policy: "native-dev-merge-v1", taskId, resultCommit: commit, before: commit, mainCommit: commit };
  const id = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 24);
  const capture = path.join(dataDir, "task-native-merges", id); await mkdir(capture, { recursive: true });
  const bundle = path.join(capture, "source.bundle"), repository = path.join(capture, "repository");
  await gitAt(source, ["bundle", "create", bundle, "--all"]);
  await gitAt(capture, ["clone", "--no-local", "--no-hardlinks", bundle, repository]);
  const stateFile = path.join(capture, "merge.json");
  const state = { version: 1, identity, next: 1, head: commit,
    merges: [{ taskId, resultCommit: commit, commit }], conflict: null };
  await writeFile(stateFile, JSON.stringify(state));
  let publication = { revision: commit, generation: "published-generation" };
  const taskGitWorkspaces = new TaskGitWorkspaceService({ dataDir, readPublication: async () => publication, recordTiming: () => {} });
  const task = { id: taskId, revision: 9, workflowStatus: "done", status: "done", completedAt: "2026-10-20T00:00:00Z",
    gitReferences: [{ projectRoot: source, resultCommit: commit, branch: "" }] };
  const tasks = [task];
  const owner = taskGitWorkspaces.storageRetentionOwner({
    taskBoard: { task: id => tasks.find(item => item.id === id), retentionTasks: () => tasks }, isStopping: () => false,
  });
  const candidate = { id, cursor: id };
  return { owner, candidate, root, source, dataDir, taskGitWorkspaces, bundle, repository, stateFile, state, task, tasks, commit,
    setPublication: value => { publication = value; } };
}

async function prepareAutomaticRuntime(f) {
  const runtime = path.join(f.root, "releases", "current");
  await mkdir(runtime, { recursive: true });
  await writeFile(path.join(f.root, "current.json"), JSON.stringify({ current: "current" }));
  await writeFile(path.join(runtime, "runtime-manifest.json"), JSON.stringify({ sourceRoot: f.source }));
}

function automaticRetention(f, options = {}) {
  return new StorageRetentionService({
    store: new MaintenanceOperationStore({ dataDir: f.dataDir }), owners: [f.owner],
    readContext: () => ({ ready: true, releaseId: "current" }),
    withLease: fn => withInterprocessLocks([path.join(f.dataDir, "storage-retention")], fn), ...options,
  });
}

async function finishAutomaticRetention(service, expectedRemoved) {
  for (let pass = 0; pass < 12; pass++) {
    const outcome = await service.runOnce();
    if (outcome.removed >= expectedRemoved && outcome.pending === 0) return outcome;
  }
  assert.fail(JSON.stringify(service.status()));
}

async function obsoleteConflict(t, files) {
  const f = await fixture(t);
  await prepareAutomaticRuntime(f);
  const conflict = { ...f.state, next: 0, merges: [], conflict: { paths: ["text"] }, merging: true };
  await writeFile(f.stateFile, JSON.stringify(conflict));
  const taskId = f.task.id, operationId = "old-conflict-without-success";
  const records = path.join(f.dataDir, "task-native-integrations", taskId, taskRepositoryKey(f.source));
  await mkdir(records, { recursive: true });
  const original = path.join(records, createHash("sha256").update(operationId).digest("hex") + ".json");
  await writeFile(original, JSON.stringify({ version: 1, kind: "native-task-integration-v1", operationId,
    snapshot: { taskId, repositoryRoot: f.source, headCommit: f.commit }, before: f.commit,
    mainCommit: f.commit, phase: "failed" }));
  for (let index = 0; index < files; index++) await writeFile(path.join(f.repository, `!obsolete-${index}`), "temporary conflict work");
  return { ...f, original };
}

test("background removes a published closed Task's conflict copy and keeps its unsuccessful original", { skip: process.platform !== "win32" }, async t => {
  const f = await obsoleteConflict(t, 70);
  const originalBytes = await readFile(f.original), journal = await readFile(f.stateFile);
  const candidate = automaticNativeCandidate(f.candidate.id, "repository");
  f.task.status = "started";
  assert.match((await f.owner.preview({ candidate })).reason, /open Task work/u);
  f.task.status = "done";
  assert.equal((await f.owner.preview({ candidate: {
    captureId: f.candidate.id, id: f.candidate.id + ":repository", kind: "native-capture-retirement-v1",
  } })).reason, "native-capture-incomplete");
  f.setPublication(null);
  assert.match((await f.owner.preview({ candidate })).reason, /lacks published/u);
  f.setPublication({ revision: f.commit, generation: "published-generation" });
  const alternate = path.join(f.source, ".git", "objects", "info", "alternates");
  await writeFile(alternate, path.join(f.repository, ".git", "objects") + "\n");
  assert.match((await f.owner.preview({ candidate })).reason, /intersects live dependency/u);
  assert.ok(await lstat(f.repository));
  await rm(alternate);
  const service = automaticRetention(f);
  t.after(() => service.close());
  const outcome = await finishAutomaticRetention(service, 2);
  assert.ok(outcome.partialBatches >= 1);
  await assert.rejects(lstat(f.repository), { code: "ENOENT" });
  await assert.rejects(lstat(f.bundle), { code: "ENOENT" });
  assert.deepEqual(await readFile(f.stateFile), journal);
  assert.deepEqual(await readFile(f.original), originalBytes);
  assert.equal(await gitAt(f.source, ["rev-parse", "HEAD"]), f.commit);
});

test("automatic conflict disposal retains a nested Integrate borrower and advances once per pass", { skip: process.platform !== "win32" }, async t => {
  const f = await obsoleteConflict(t, 240);
  const payload = "Object used only by the nested Integrate";
  const blob = await gitAt(f.repository, ["hash-object", "-w", "--stdin"], { input: payload });
  const active = { id: "00000000-0000-4000-8000-000000000057", revision: 1, status: "started",
    workflowStatus: "in_progress", gitReferences: [] };
  f.tasks.push(active);
  const borrower = path.join(f.dataDir, "task-worktrees", active.id, "integrate", "a".repeat(24), "repository");
  await mkdir(borrower, { recursive: true });
  await gitAt(borrower, ["init", "-q"]);
  const alternate = path.join(borrower, ".git", "objects", "info", "alternates");
  const borrow = () => writeFile(alternate, path.join(f.repository, ".git", "objects") + "\n");
  await borrow();
  const candidate = automaticNativeCandidate(f.candidate.id, "repository");
  assert.match((await f.owner.preview({ candidate })).reason, /intersects live dependency/u);
  assert.equal(await gitAt(borrower, ["cat-file", "-p", blob]), payload);
  await rm(alternate);

  const store = new MaintenanceOperationStore({ dataDir: f.dataDir });
  let time = 0;
  const service = automaticRetention(f, { store, now: () => new Date(time), intervalMs: 60_000 });
  t.after(() => service.close());
  const original = () => store.get("storage-retention:v1").metadata.pending
    .find(item => item.candidate.id === candidate.id).operationId;
  assert.equal((await service.runOnce()).partialBatches, 1);
  const operationId = original();
  time += 60_000;
  assert.equal((await service.runOnce()).partialBatches, 1);
  assert.equal(original(), operationId);

  await borrow();
  time += 60_000;
  assert.equal((await service.runOnce()).partialBatches ?? 0, 0);
  assert.equal(original(), operationId);
  assert.equal(store.get(operationId).metadata.technicalDisposalBatchSequence, 2);
  assert.equal(await gitAt(borrower, ["cat-file", "-p", blob]), payload);
});

test("background removes a completed main/dev sync without a Task or replaying delivery", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  await prepareAutomaticRuntime(f);
  await gitAt(f.source, ["checkout", "-b", "dev"]);
  const manualDelivery = { kind: "verified-manual-task-delivery-v1", revision: f.commit,
    manifestSha256: "b".repeat(64), releaseId: "current" };
  const identity = { policy: "manual-main-dev-sync-v1", operationId: "original-delivery", workspaceId: "fixture-workspace",
    repositoryRoot: f.source, devBranch: "dev", devCommit: f.commit, publishedRevision: f.commit,
    manualDelivery, publicationIdentity: JSON.stringify(manualDelivery) };
  const captureId = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 24);
  const root = path.join(f.dataDir, "task-native-merges", captureId);
  await rename(path.dirname(f.repository), root);
  const stateFile = path.join(root, "merge.json"), repository = path.join(root, "repository"), bundle = path.join(root, "source.bundle");
  const tree = await gitAt(f.source, ["rev-parse", "HEAD^{tree}"]);
  const state = { version: 1, identity, next: 1, head: f.commit, merges: [{
    taskId: `published:${identity.operationId}`, resultCommit: f.commit, commit: f.commit,
  }], delivery: { commit: f.commit, tree } };
  const candidate = automaticNativeCandidate(captureId, "repository");
  await writeFile(stateFile, JSON.stringify(state));
  assert.match((await f.owner.preview({ candidate })).reason, /no exact completed result/u);
  state.delivery.readback = { version: 1, commit: f.commit, tree, ref: "refs/heads/dev" };
  await writeFile(stateFile, JSON.stringify(state));
  const journal = await readFile(stateFile);
  await gitAt(f.source, ["checkout", "main"]);
  await writeFile(path.join(f.source, "foreign"), "independent root");
  await gitAt(f.source, ["add", "foreign"]);
  await gitAt(f.source, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "later"]);
  const later = await gitAt(f.source, ["rev-parse", "HEAD"]);
  const blockRoot = path.join(f.dataDir, "integration-blocks");
  const block = path.join(blockRoot, taskRepositoryKey(f.source) + ".json");
  await mkdir(blockRoot, { recursive: true });
  await writeFile(block, JSON.stringify({ publishedDevSync: "retained original", nativeRoot: root }));
  assert.match((await f.owner.preview({ candidate })).reason, /original native effect readback/u);
  await rm(block);
  const laterTree = await gitAt(f.source, ["rev-parse", `${later}^{tree}`]);
  await writeFile(stateFile, JSON.stringify({ ...state, head: later, merges: [{ ...state.merges[0], commit: later }],
    delivery: { commit: later, tree: laterTree, readback: { ...state.delivery.readback, commit: later, tree: laterTree } },
  }));
  assert.equal((await f.owner.preview({ candidate })).status, "retained");
  assert.ok(await lstat(repository));
  await writeFile(stateFile, journal);
  await gitAt(f.source, ["checkout", "dev"]);
  await gitAt(f.source, ["merge", "--ff-only", later]);
  const service = automaticRetention(f);
  t.after(() => service.close());
  await finishAutomaticRetention(service, 2);
  await assert.rejects(lstat(repository), { code: "ENOENT" });
  await assert.rejects(lstat(bundle), { code: "ENOENT" });
  assert.deepEqual(await readFile(stateFile), journal);
  const retry = await synchronizePublishedDev({ root, sourceRoot: f.source, devRoot: f.source, devBranch: "dev",
    identity, gitAt, readJson: async file => JSON.parse(await readFile(file)), fence: async () => {},
    beforeDelivery: () => assert.fail("completed sync attempted delivery"),
    afterDelivery: () => assert.fail("completed sync repeated readback write"),
    writeJson: () => assert.fail("completed sync changed its original journal"),
  });
  assert.equal(retry.status, "already_synchronized");
  assert.equal(retry.headCommit, f.commit);
  assert.equal(await gitAt(f.source, ["rev-parse", "dev"]), later);
  await assert.rejects(lstat(repository), { code: "ENOENT" });
});

test("published completed capture retires only independent transport, repeat observes absence", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  const originalState = await readFile(f.stateFile), originalRefs = await gitAt(f.source, ["show-ref"]);
  const preview = await f.owner.preview({ candidate: f.candidate });
  assert.equal(preview.status, "eligible", JSON.stringify(preview));
  assert.ok(preview.binding.heads.some(h => h.endsWith("refs/agent-hub/fixture-evidence")), "advertised ref names survive in the durable binding");
  const bytes = (await lstat(f.bundle)).size;
  const result = await f.owner.prune({ candidate: f.candidate, binding: preview.binding });
  assert.equal(result.status, "removed"); assert.equal(result.logicalBytes, bytes);
  assert.match(result.freeAfterBytes, /^\d+$/u);
  await assert.rejects(readFile(f.bundle), { code: "ENOENT" });
  assert.equal((await f.owner.reconcile({ candidate: f.candidate, binding: preview.binding })).status, "already-removed");
  assert.equal((await f.owner.preview({ candidate: f.candidate })).reason, "transport-absent");
  assert.deepEqual(await readFile(f.stateFile), originalState);
  assert.equal(await gitAt(f.source, ["show-ref"]), originalRefs);
  assert.equal(await gitAt(f.repository, ["rev-parse", "HEAD"]), f.commit);
  assert.equal(await readFile(path.join(f.repository, "text"), "utf8"), "valuable tracked data");
});

test("configured logical root alias retires only the verified physical transport", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  const alias = path.join(f.root, "logical-data"); await symlink(f.dataDir, alias, "junction");
  const owner = new NativeMergeTransportRetention({ dataDir: alias, taskBoard: { task: () => f.task },
    taskGitWorkspaces: f.taskGitWorkspaces, gitAt });
  const preview = await owner.preview({ candidate: f.candidate });
  assert.equal(preview.status, "eligible", JSON.stringify(preview));
  assert.equal((await owner.prune({ candidate: f.candidate, binding: preview.binding })).status, "removed");
  await assert.rejects(readFile(f.bundle), { code: "ENOENT" });
  assert.equal(await readFile(path.join(f.repository, "text"), "utf8"), "valuable tracked data");
});

test("repository-bound publication retires redundant transport after unrelated origin advancement", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.source, "later"), "not part of the durable publication");
  await gitAt(f.source, ["add", "later"]);
  await gitAt(f.source, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "later origin"]);
  const advanced = await gitAt(f.source, ["rev-parse", "HEAD"]);
  await gitAt(f.source, ["update-ref", "refs/remotes/origin/main", advanced]);
  f.setPublication({ revision: "f".repeat(40), generation: "multi-repository-generation", repositories: [
    { root: path.join(f.root, "other-repository"), revision: "f".repeat(40) },
    { root: f.source, revision: f.commit },
  ] });
  const refs = await gitAt(f.source, ["show-ref"]), journal = await readFile(f.stateFile);
  const preview = await f.owner.preview({ candidate: f.candidate });
  assert.equal(preview.status, "eligible", JSON.stringify(preview));
  assert.equal(preview.binding.publication.gitReferences[0].publishedRevision, f.commit);
  const bytes = (await lstat(f.bundle)).size;
  const store = new MaintenanceOperationStore({ dataDir: f.dataDir });
  const service = new StorageRetentionService({ store, owners: [f.owner],
    readContext: async () => ({ ready: true, releaseId: "fixed-current" }),
    withLease: fn => withInterprocessLocks([path.join(f.dataDir, "storage-retention")], fn) });
  const result = await service.runApproved([
    { ownerId: f.owner.id, candidate: f.candidate, binding: preview.binding },
  ]);
  assert.equal(result.removed, 1);
  assert.equal(result.logicalBytes, bytes);
  assert.deepEqual(store.get("storage-retention:v1").metadata.pending, []);
  await assert.rejects(readFile(f.bundle), { code: "ENOENT" });
  assert.equal(await gitAt(f.source, ["show-ref"]), refs);
  assert.deepEqual(await readFile(f.stateFile), journal);
  assert.equal(await gitAt(f.repository, ["rev-parse", "HEAD"]), f.commit);
  assert.equal(await readFile(path.join(f.source, "later"), "utf8"), "not part of the durable publication");
});

test("active/unpublished/dirty captures and changed admission are retained", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  f.task.status = "started";
  assert.equal((await f.owner.preview({ candidate: f.candidate })).reason, "task-not-completed");
  f.task.status = "done"; f.setPublication(null);
  assert.equal((await f.owner.preview({ candidate: f.candidate })).reason, "publication-or-work-pinned");
  f.setPublication({ revision: f.commit, generation: "published-generation" });
  await writeFile(path.join(f.repository, "WIP.txt"), "useful unfinished work");
  assert.equal((await f.owner.preview({ candidate: f.candidate })).reason, "capture-work-pinned");
  await rm(path.join(f.repository, "WIP.txt"));
  const preview = await f.owner.preview({ candidate: f.candidate });
  assert.equal(preview.status, "eligible");
  f.task.revision++;
  assert.equal((await f.owner.prune({ candidate: f.candidate, binding: preview.binding })).reason, "preview-changed");
  assert.ok((await lstat(f.bundle)).size > 0);
  f.state.conflict = { unresolved: true }; await writeFile(f.stateFile, JSON.stringify(f.state));
  assert.equal((await f.owner.reconcile({ candidate: f.candidate, binding: preview.binding })).status, "unknown");
  assert.ok((await lstat(f.bundle)).size > 0);
});

test("lost native deletion reply reconciles the original intent without a second deletion", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  const dataDir = path.join(f.root, "maintenance");
  await mkdir(dataDir);
  const store = new MaintenanceOperationStore({ dataDir });
  const actualDelete = f.owner.deleteTransport;
  let attempts = 0;
  f.owner.deleteTransport = async (...args) => { attempts++; await actualDelete(...args); throw new Error("lost owner reply"); };
  const make = () => new StorageRetentionService({ store: new MaintenanceOperationStore({ dataDir }), owners: [f.owner],
    withLease: async fn => fn({ assertOwned: async () => {} }), readContext: async () => ({ ready: true, releaseId: "updated" }) });
  await make().runOnce();
  const original = store.get("storage-retention:v1").metadata.pending[0].operationId;
  assert.equal(store.get(original).status, "reconciling");
  await assert.rejects(readFile(f.bundle), { code: "ENOENT" });
  const recovered = make(); await recovered.runOnce();
  assert.equal(store.get(original).status, "succeeded");
  assert.equal(store.get(original).metadata.result.status, "already-removed");
  assert.equal(attempts, 1);
  assert.equal(recovered.status().removed, 0);
  assert.equal(recovered.status().alreadyRemoved, 1);
});

test("wide advertised heads retain complete canonical SQLite proof and reconcile the same native deletion once", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t, true);
  const heads = (await gitAt(f.repository, ["bundle", "list-heads", f.bundle])).split(/\r?\n/u);
  assert.ok(Buffer.byteLength(JSON.stringify(heads)) > 32 * 1024);
  const journal = await readFile(f.stateFile), refs = await gitAt(f.repository, ["show-ref"]);
  const preview = await f.owner.preview({ candidate: f.candidate });
  assert.equal(preview.status, "eligible", JSON.stringify(preview));
  assert.deepEqual(readBundleHeads(preview.binding), heads);
  assert.ok(Buffer.byteLength(JSON.stringify(preview.binding)) < 64 * 1024);
  const store = new MaintenanceOperationStore({ dataDir: f.dataDir });
  const effect = f.owner.deleteTransport;
  let effects = 0;
  f.owner.deleteTransport = async (...args) => { effects++; await effect(...args); throw new Error("lost wide reply"); };
  const make = () => new StorageRetentionService({ store, owners: [f.owner],
    readContext: async () => ({ ready: true, releaseId: "wide-current" }),
    withLease: fn => withInterprocessLocks([path.join(f.dataDir, "storage-retention")], fn) });
  const approved = [{ ownerId: f.owner.id, candidate: f.candidate, binding: preview.binding }];
  await make().runApproved(approved);
  const original = store.get("storage-retention:v1").metadata.pending[0].operationId;
  assert.equal(store.get(original).status, "reconciling");
  assert.deepEqual(readBundleHeads(store.get(original).metadata.binding), heads);
  await make().runApproved(approved);
  assert.equal(store.get(original).status, "succeeded");
  assert.equal(store.get(original).metadata.result.status, "already-removed");
  assert.equal(effects, 1);
  await assert.rejects(lstat(f.bundle), { code: "ENOENT" });
  assert.deepEqual(await readFile(f.stateFile), journal);
  assert.equal(await gitAt(f.repository, ["show-ref"]), refs);
  assert.equal(await readFile(path.join(f.repository, "text"), "utf8"), "valuable tracked data");
});

test("wide heads do not retire present but unanchored history", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t, true);
  const tree = await gitAt(f.source, ["rev-parse", "HEAD^{tree}"]);
  const extra = await gitAt(f.source, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit-tree", tree, "-p", f.commit], { input: "keep dangling history\n" });
  await gitAt(f.source, ["update-ref", "refs/agent-hub/unanchored", extra]);
  await gitAt(f.repository, ["fetch", "--no-write-fetch-head", f.source, extra]);
  await rm(f.bundle); await gitAt(f.source, ["bundle", "create", f.bundle, "--all"]);
  assert.equal((await f.owner.preview({ candidate: f.candidate })).reason, "bundle-roots-unanchored");
  assert.ok((await lstat(f.bundle)).size > 0);
});

test("ambient graft cannot authorize wide unanchored roots or delete their transport", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t, true), journal = await readFile(f.stateFile);
  const tree = await gitAt(f.source, ["rev-parse", "HEAD^{tree}"]);
  const extra = await gitAt(f.source, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit-tree", tree], { input: "parentless original proof\n" });
  await gitAt(f.source, ["update-ref", "refs/agent-hub/graft-proof", extra]);
  await gitAt(f.repository, ["fetch", "--no-write-fetch-head", f.source, extra]);
  await rm(f.bundle); await gitAt(f.source, ["bundle", "create", f.bundle, "--all"]);
  assert.equal((await f.owner.preview({ candidate: f.candidate })).reason, "bundle-roots-unanchored");
  const graft = path.join(f.root, "external-grafts");
  await writeFile(graft, `${f.commit} ${extra}\n`);
  const prior = process.env.GIT_GRAFT_FILE;
  try {
    process.env.GIT_GRAFT_FILE = graft;
    assert.equal(await gitAt(f.repository, ["--no-replace-objects", "rev-list", "--max-count=1", "--stdin", "--not", "--all"], { input: extra + "\n" }), "",
      "actual Git consumes external graft even with --no-replace-objects");
    const preview = await f.owner.preview({ candidate: f.candidate });
    assert.equal(preview.reason, "bundle-roots-unanchored", JSON.stringify(preview));
    assert.equal((await f.owner.prune({ candidate: f.candidate, binding: preview.binding })).status, "retained");
    assert.ok((await lstat(f.bundle)).size > 0);
  } finally {
    if (prior === undefined) delete process.env.GIT_GRAFT_FILE; else process.env.GIT_GRAFT_FILE = prior;
  }
  assert.equal(await gitAt(f.repository, ["rev-list", "--max-count=1", "--stdin", "--not", "--all"], { input: extra + "\n" }), extra);
  assert.deepEqual(await readFile(f.stateFile), journal);
});

test("before-effect graft environment drift refuses an already approved wide preview", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t, true);
  const preview = await f.owner.preview({ candidate: f.candidate });
  assert.equal(preview.status, "eligible", JSON.stringify(preview));
  const graft = path.join(f.root, "external-grafts"); await writeFile(graft, "");
  const prior = process.env.GIT_GRAFT_FILE, actualGit = f.owner.gitAt, actualDelete = f.owner.deleteTransport;
  let rootsRead = false, armedAtFinalFence = false, effects = 0;
  f.owner.gitAt = async (root, args, options) => {
    const result = await actualGit(root, args, options);
    if (args.includes("rev-list")) rootsRead = true;
    return result;
  };
  f.owner.isStopping = () => {
    if (rootsRead) { process.env.GIT_GRAFT_FILE = graft; armedAtFinalFence = true; }
    return false;
  };
  f.owner.deleteTransport = async (...args) => { effects++; return actualDelete(...args); };
  try {
    const result = await f.owner.prune({ candidate: f.candidate, binding: preview.binding });
    assert.equal(armedAtFinalFence, true);
    assert.equal(result.reason, "bundle-roots-unanchored", JSON.stringify(result));
    assert.equal(effects, 0);
    assert.ok((await lstat(f.bundle)).size > 0);
  } finally {
    if (prior === undefined) delete process.env.GIT_GRAFT_FILE; else process.env.GIT_GRAFT_FILE = prior;
  }
});
