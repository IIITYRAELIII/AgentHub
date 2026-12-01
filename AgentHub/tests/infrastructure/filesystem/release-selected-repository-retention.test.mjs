import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { taskRepositoryKey } from "../../../src/domain/task-git-reference.mjs";
import { MaintenanceOperationStore } from "../../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { OwnedNativeObjectStore } from "../../../src/infrastructure/filesystem/owned-native-object-store.mjs";
import { ReleaseSelectedRepositoryRetention } from "../../../src/infrastructure/filesystem/release-selected-repository-retention.mjs";
import { retireSealedNativeCapture } from "../../../src/infrastructure/filesystem/sealed-native-capture.mjs";
import { nativeReuseCandidates } from "../../../src/infrastructure/filesystem/native-merge-reuse.mjs";
import { withSealedRuntimeExecutor } from "../../../src/infrastructure/filesystem/sealed-runtime-executor.mjs";
import { inventoryNativeCapture } from "../../../src/infrastructure/filesystem/native-capture-inventory.mjs";
import { TaskIntegrationGitService } from "../../../src/infrastructure/filesystem/task-integration-git.mjs";
import { TaskBoardStore } from "../../../src/infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { StorageRetentionService } from "../../../src/application/storage-retention-service.mjs";
import { withStorageRetentionLease } from "../../../src/composition/storage-retention-composition.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
async function gitAt(cwd, args, options = {}) {
  const { input, rawOutput, stdoutFd = "pipe", encoding = "utf8" } = options;
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["--no-optional-locks", ...args], { cwd, windowsHide: true, stdio: ["pipe", stdoutFd, "pipe"] });
    const stdout = [], stderr = [];
    child.stdout?.on("data", bytes => stdout.push(bytes));
    child.stderr.on("data", bytes => stderr.push(bytes));
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(Error("Fixture Git failed: " + Buffer.concat(stderr).toString("utf8")));
      const output = encoding === "buffer" ? Buffer.concat(stdout) : Buffer.concat(stdout).toString("utf8");
      resolve(rawOutput ? output : output.trim());
    });
    child.stdin.end(input);
  });
}

async function fixture(t, { retire, sourceCheck = async () => {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-selected-retire-"));
  const beforeCleanup = [];
  t.after(async () => {
    for (const close of beforeCleanup) await close();
    await rm(root, { recursive: true, force: true });
  });
  const dataDir = path.join(root, "data"), primary = path.join(root, "primary");
  await mkdir(primary, { recursive: true });
  await gitAt(primary, ["init", "--template=", "-b", "main"]);
  await gitAt(primary, ["config", "user.name", "Fixture"]);
  await gitAt(primary, ["config", "user.email", "fixture@example.invalid"]);
  await writeFile(path.join(primary, "base.txt"), "base\n");
  await gitAt(primary, ["add", "."]); await gitAt(primary, ["commit", "-m", "base"]);
  const base = await gitAt(primary, ["rev-parse", "HEAD"]);
  for (let i = 0; i < 65; i++) await writeFile(path.join(primary, `file-${i}.txt`), `selected ${i}\n`);
  await gitAt(primary, ["add", "."]); await gitAt(primary, ["commit", "-m", "selected"]);
  const head = await gitAt(primary, ["rev-parse", "HEAD"]);
  const selected = { taskId: "selected-task", taskRevision: 1, baseCommit: base, resultCommit: head };
  const identity = { policy: "main-selected-git-merge-v1", workspaceId: "fixture-workspace",
    planRevision: "fixture-plan", baseCommit: base, tasks: [selected] };
  const captureId = hash(JSON.stringify(identity, null, 2) + "\n").slice(0, 24), repositoryKey = taskRepositoryKey(primary);
  const capture = path.join(dataDir, "release-repositories", repositoryKey, "native-merges", captureId);
  const repository = path.join(capture, "repository");
  await mkdir(capture, { recursive: true });
  await gitAt(primary, ["clone", "--no-local", "--template=", primary, repository]);
  const state = { version: 1, identity, next: 1, head, merges: [{ ...selected, commit: head }], conflict: null, merging: null };
  await writeFile(path.join(capture, "merge.json"), JSON.stringify(state));
  // A detached/unreachable commit and annotated tag are preservation inputs,
  // even though generated-head acceptance is outside this maintenance kind.
  const dangling = await gitAt(repository, ["hash-object", "-w", "--stdin"], { input: "unreachable bytes\n" });
  await gitAt(repository, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "tag", "-a", "retained-tag", "-m", "tag", head]);
  const generationIdentity = { schemaVersion: 1, operationId: "published-original", generation: 1, repositoryRoot: primary,
    identitySha256: hash("published-original:1:" + primary) };
  const generationRoot = path.join(dataDir, "release-gens", generationIdentity.identitySha256.slice(0, 24));
  const generationOwner = path.join(generationRoot, "release-repositories", repositoryKey);
  await mkdir(path.join(generationOwner, "evidence"), { recursive: true });
  await writeFile(path.join(generationRoot, "identity.json"), JSON.stringify(generationIdentity));
  const manifest = { compositionPolicy: identity.policy, workspaceId: identity.workspaceId, primaryRoot: primary,
    releaseRoot: path.join(generationOwner, "repository"), tasks: [selected], publication: { head } };
  const manifestBytes = JSON.stringify(manifest), manifestHash = hash(manifestBytes);
  await writeFile(path.join(generationOwner, "evidence", manifestHash + ".json"), manifestBytes);
  await writeFile(path.join(generationOwner, "checkpoint.json"), JSON.stringify({ phase: "frozen", preReleaseHead: head, manifestHash }));
  const publication = { operationId: "published-original", generation: 1, completedAt: "2026-01-01T00:00:00Z",
    candidates: [{ repositoryRoot: primary, generationRoot, releaseRoot: manifest.releaseRoot, commit: head, manifestHash }] };
  const original = { requestId: "preparation-original", status: "succeeded", operationStatus: "succeeded", receiptState: "succeeded",
    completedAtMs: 1, taskExecution: { taskId: selected.taskId, arguments: { status: "awaiting_implementation" } },
    result: { id: selected.taskId, releaseCandidate: { status: "prepared", planRevision: identity.planRevision },
      releaseIntegration: selected } };
  const candidate = { id: repositoryKey + ":" + captureId + ":repository", cursor: captureId,
    kind: "release-selected-repository-retirement-v1", repositoryRoot: primary, repositoryKey, captureId,
    disposition: { kind: "retired-selected-technical-copy-v1", originalOperationId: original.requestId,
      publication: { operationId: publication.operationId, generation: 1 },
      protectedObjectStores: [path.join(primary, ".git", "objects")] } };
  const store = new MaintenanceOperationStore({ dataDir });
  let leaseActive = false, fullReads = 0, sourceChecks = 0, nativeCalls = 0;
  const timings = [];
  const lease = { assertOwned: async () => assert.ok(leaseActive) };
  const objects = new OwnedNativeObjectStore({ dataDir, store, gitAt, assertCurrent: lease.assertOwned });
  const readArchive = objects.readArchive.bind(objects);
  objects.readArchive = async descriptor => { fullReads++; return readArchive(descriptor); };
  const owner = new ReleaseSelectedRepositoryRetention({ dataDir, store,
    recordTiming: event => timings.push(event),
    taskBoard: { task: () => ({ status: "done", workflowStatus: "done", completedAt: "2026-01-01", revision: 2 }) },
    readOriginal: async () => original, readGeneration: async () => publication,
    readTaskEvidence: () => ({ taskId: selected.taskId, originalCount: 1, originalsSha256: "b".repeat(64) }),
    assertSourceUnpinned: async () => { sourceChecks++; await sourceCheck({ nativeCalls }); },
    withOwnedRepository: async (item, ids, action) => {
      assert.equal(item, candidate); assert.deepEqual(ids, [selected.taskId]);
      leaseActive = true;
      try { return await action({ lease, objects, git: (args, options) => gitAt(repository, args, options) }); }
      finally { leaseActive = false; }
    },
    retire: async (...args) => {
      if (nativeCalls) assert.equal(store.getReadonly("retire-original").metadata.selectedBatchSequence, nativeCalls);
      nativeCalls++;
      return (retire ?? retireSealedNativeCapture)(...args);
    },
  });
  return { root, dataDir, repository, primary, capture, candidate, owner, store, original, publication,
    generationRoot, generationOwner, dangling, objects, timings,
    beforeCleanup: action => beforeCleanup.push(action),
    stats: () => ({ leaseActive, fullReads, sourceChecks, nativeCalls }),
    async admit() {
      const preview = await owner.preview({ candidate });
      assert.equal(preview.status, "eligible", preview.reason);
      store.create({ operationId: "retire-original", kind: "storage-retention", streamId: "agent-hub-runtime", threadId: "fixture",
        status: "running", metadata: { owner: owner.id, candidate, admitted: true, binding: preview.binding } });
      return { candidate, binding: preview.binding, operationId: "retire-original" };
    } };
}

test("selected technical repository archives all objects and raw index before a finite native series", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), input = await f.admit();
  const unrelated = path.join(f.dataDir, "task-native-merges", "unrelated", "repository", ".git", "objects");
  await mkdir(unrelated, { recursive: true });
  const index = await readFile(path.join(f.repository, ".git", "index"));
  const withArchiveLease = f.objects.withArchiveLease.bind(f.objects);
  f.objects.withArchiveLease = (archive, consume) => withArchiveLease(archive, async fresh => {
    const result = await consume(fresh);
    assert.ok(f.timings.some(event => event.stage === "native-retire:producer-close"),
      "the selected producer must join before releasing the archive lease");
    return result;
  });
  const result = await withSealedRuntimeExecutor(() => f.owner.prune(input));
  assert.equal(result.status, "removed", result.reason);
  assert.ok(result.totalFiles > 64);
  assert.equal(await lstat(f.repository).catch(error => error.code === "ENOENT" ? null : Promise.reject(error)), null);
  const row = f.store.getReadonly(input.operationId), stats = f.stats();
  assert.ok(stats.nativeCalls > 1);
  assert.equal(row.metadata.selectedBatchSequence, stats.nativeCalls);
  assert.equal(stats.fullReads, 2, "archive intake plus one full entry proof, independent of batch count");
  assert.ok(stats.sourceChecks > stats.nativeCalls);
  assert.equal(stats.leaseActive, false);
  assert.ok(f.timings.some(event => event.stage === "native-retire:producer-close"));
  assert.ok(f.timings.filter(event => event.stage === "native-retire:batch").every(event => event.operationId === input.operationId));
  // A fresh reader obtains the canonical archive through the actual store.
  const saved = await f.owner.withRetainedArchive({ operationId: input.operationId, candidate: f.candidate }, archive => archive);
  assert.ok(saved.manifest.objects.some(item => item.oid === f.dangling));
  assert.ok(saved.manifest.objects.some(item => item.type === "tag"));
  const rawIndex = saved.manifest.files.find(item => item.path === ".git/index");
  const bytes = await gitAt(saved.repository, ["cat-file", "blob", rawIndex.blob], { encoding: "buffer", rawOutput: true });
  assert.deepEqual(bytes, index);
  assert.deepEqual(JSON.parse(await readFile(path.join(f.capture, "merge.json"))), saved.manifest.binding.state);
  const optionalHints = await nativeReuseCandidates({ root: path.join(path.dirname(f.capture), "future"),
    identity: saved.manifest.binding.state.identity, context: {} });
  assert.deepEqual(optionalHints, [], "future composition skips the retired optional clone");
  await assert.rejects(f.owner.withRetainedArchive({ operationId: "foreign", candidate: f.candidate }, archive => archive), /exact selected repository archive original/iu);
});

test("selected repository refuses a foreign original or source publication before archive intake", async t => {
  const f = await fixture(t);
  f.original.requestId = "foreign-original";
  assert.match((await f.owner.preview({ candidate: f.candidate })).reason, /terminal preparation original/u);
  f.original.requestId = f.candidate.disposition.originalOperationId;
  f.original.result.releaseCandidate.planRevision = "foreign-plan";
  assert.match((await f.owner.preview({ candidate: f.candidate })).reason, /terminal preparation original/u);
  assert.equal(f.stats().nativeCalls, 0);
  assert.equal(f.stats().fullReads, 0);
});

test("selected repository refuses a newly attached recursive borrower before archive intake", async t => {
  const f = await fixture(t), input = await f.admit();
  await writeFile(path.join(f.primary, ".git", "objects", "info", "alternates"), path.join(f.repository, ".git", "objects") + "\n");
  const result = await f.owner.prune(input);
  assert.equal(result.status, "unknown");
  assert.match(result.reason, /protected object borrower/u);
  assert.equal(f.stats().nativeCalls, 0);
  assert.equal(f.stats().fullReads, 0);
});

test("selected repository discovers an omitted managed object borrower", async t => {
  const f = await fixture(t), input = await f.admit();
  const objects = path.join(f.dataDir, "task-worktrees", "other-task", "other-repository", ".git", "objects");
  await mkdir(path.join(objects, "info"), { recursive: true });
  await writeFile(path.join(objects, "info", "alternates"), path.join(f.repository, ".git", "objects") + "\n");
  const result = await f.owner.prune(input);
  assert.equal(result.status, "unknown");
  assert.match(result.reason, /protected object borrower/u);
  assert.equal(f.stats().nativeCalls, 0);
});

test("selected repository discovers an omitted canonical claim custody borrower", async t => {
  const f = await fixture(t);
  const claim = path.join(f.dataDir, "task-custody", "custody-epoch", "repository");
  await mkdir(path.dirname(claim), { recursive: true });
  await gitAt(f.primary, ["clone", "--no-local", "--template=", f.primary, claim]);
  await writeFile(path.join(claim, ".git", "objects", "info", "alternates"), path.join(f.repository, ".git", "objects") + "\n");
  const preview = await f.owner.preview({ candidate: f.candidate });
  assert.equal(preview.status, "retained", preview.reason);
  assert.match(preview.reason, /protected object borrower/u);
  assert.equal(f.stats().nativeCalls, 0);
  assert.equal(f.stats().fullReads, 0);
});

test("late claim commondir and recursive borrower stop before the next native batch", { skip: process.platform !== "win32" }, async t => {
  let f, attached = false;
  f = await fixture(t, { retire: async (...args) => {
    const result = await retireSealedNativeCapture(...args);
    if (!attached) {
      attached = true;
      await writeFile(path.join(common, ".git", "objects", "info", "alternates"), bridge + "\n");
    }
    return result;
  } });
  const common = path.join(f.root, "claim-common"), bridge = path.join(f.root, "recursive-objects");
  const claim = path.join(f.dataDir, "task-custody", "late-epoch", "repository");
  await mkdir(path.dirname(claim), { recursive: true });
  await gitAt(f.primary, ["clone", "--no-local", "--template=", f.primary, common]);
  await gitAt(common, ["worktree", "add", "--detach", claim, "HEAD"]);
  await mkdir(path.join(bridge, "info"), { recursive: true });
  await writeFile(path.join(bridge, "info", "alternates"), path.join(f.repository, ".git", "objects") + "\n");
  const input = await f.admit(), result = await f.owner.prune(input);
  assert.equal(result.status, "unknown");
  assert.match(result.reason, /protected object borrower/u);
  assert.equal(f.stats().nativeCalls, 1);
  const row = f.store.getReadonly(input.operationId);
  assert.equal(row.metadata.selectedBatchSequence, 1);
  assert.equal(row.metadata.selectedLastResult.status, "partial");
  assert.ok(row.metadata.selectedArchive);
  assert.equal(f.stats().leaseActive, false);
  assert.ok(f.timings.some(event => event.stage === "native-retire:producer-close"));
});

test("selected source proof reads its original normal generation archive without reconstructing a clone", async t => {
  const f = await fixture(t);
  const archive = path.join(f.dataDir, "release-generation-evidence", path.basename(f.generationRoot));
  await mkdir(path.join(archive, "evidence"), { recursive: true });
  const { copyFile } = await import("node:fs/promises");
  await copyFile(path.join(f.generationRoot, "identity.json"), path.join(archive, "identity.json"));
  await copyFile(path.join(f.generationOwner, "checkpoint.json"), path.join(archive, "checkpoint.json"));
  const manifest = f.publication.candidates[0].manifestHash + ".json";
  await copyFile(path.join(f.generationOwner, "evidence", manifest), path.join(archive, "evidence", manifest));
  await rm(f.generationRoot, { recursive: true });
  const preview = await f.owner.preview({ candidate: f.candidate });
  assert.equal(preview.status, "eligible", preview.reason);
  assert.equal(preview.binding.authority.publication.metadataSource, "normal-generation-archive");
  assert.equal(await lstat(f.generationRoot).catch(error => error.code === "ENOENT" ? null : Promise.reject(error)), null);
  assert.equal(f.stats().nativeCalls, 0);
});

test("selected repository refuses a different full archive binding before native admission", async t => {
  const f = await fixture(t), input = await f.admit();
  const withArchiveLease = f.objects.withArchiveLease.bind(f.objects);
  f.objects.withArchiveLease = (archive, consume) => withArchiveLease(archive, fresh => {
    fresh.manifest.binding.retirement.inventorySha256 = "0".repeat(64);
    return consume(fresh);
  });
  const result = await f.owner.prune(input);
  assert.equal(result.status, "unknown");
  assert.match(result.reason, /full archive binding changed/u);
  assert.equal(f.stats().nativeCalls, 0);
  assert.ok(f.store.getReadonly(input.operationId).metadata.selectedArchive);
});

test("selected repository stops after native progress whose durable CAS is lost", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), input = await f.admit();
  const transition = f.store.transition.bind(f.store);
  f.store.transition = (id, patch, options) => {
    if (patch.metadata?.selectedBatchSequence) throw Error("fixture durable progress unavailable");
    return transition(id, patch, options);
  };
  const result = await f.owner.prune(input);
  assert.equal(result.status, "unknown");
  assert.match(result.reason, /fixture durable progress unavailable/u);
  assert.equal(f.stats().nativeCalls, 1);
  assert.equal(f.store.getReadonly(input.operationId).metadata.selectedBatchSequence, undefined);
  assert.ok(f.store.getReadonly(input.operationId).metadata.selectedPruningIntent);
  assert.equal(f.stats().leaseActive, false);
  assert.ok(f.timings.some(event => event.stage === "native-retire:producer-close"));
});

test("selected repository keeps unfinished working bytes and current checkpoint consumers", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.repository, "file-0.txt"), "unique unfinished bytes\n");
  assert.match((await f.owner.preview({ candidate: f.candidate })).reason, /completed clean original/u);
  assert.equal(f.stats().nativeCalls, 0);
  await gitAt(f.repository, ["checkout", "--", "file-0.txt"]);
  const ownerRoot = path.dirname(path.dirname(f.capture));
  await writeFile(path.join(ownerRoot, "checkpoint.json"), JSON.stringify({ planRevision: "fixture-plan" }));
  assert.match((await f.owner.preview({ candidate: f.candidate })).reason, /current checkpoint source/u);
});

test("selected repository preserves positive SAME progress before a fresh mutable refusal", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t, { sourceCheck: async ({ nativeCalls }) => {
    if (nativeCalls) throw Error("fresh source borrower");
  } });
  const input = await f.admit();
  const result = await f.owner.prune(input);
  assert.equal(result.status, "unknown");
  assert.match(result.reason, /fresh source borrower/u);
  assert.equal(f.stats().nativeCalls, 1);
  const row = f.store.getReadonly(input.operationId);
  assert.equal(row.metadata.selectedBatchSequence, 1);
  assert.equal(row.metadata.selectedLastResult.status, "partial");
  assert.ok(row.metadata.selectedArchive);
  assert.equal(f.stats().leaseActive, false);
});

test("private selected series refuses an enclosing producer that has not joined", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), input = await f.admit();
  const parentRoot = path.join(f.root, "parent-native");
  await mkdir(parentRoot); await writeFile(path.join(parentRoot, "value.txt"), "parent value\n");
  const bytes = Buffer.from(JSON.stringify(await inventoryNativeCapture(parentRoot)));
  const plan = path.join(f.root, "parent-plan.json"); await writeFile(plan, bytes);
  await withSealedRuntimeExecutor(async () => {
    assert.equal((await retireSealedNativeCapture(parentRoot, plan, hash(bytes))).status, "complete");
    const outcome = await f.owner.prune(input);
    assert.equal(outcome.status, "unknown");
    assert.match(outcome.reason, /parent-producer-not-joined/u);
    assert.equal(f.stats().nativeCalls, 0);
    assert.ok(f.store.getReadonly(input.operationId).metadata.selectedArchive);
  });
  assert.equal(f.stats().leaseActive, false);
});

test("private scopes retain the enclosing failed native binding fence", { skip: process.platform !== "win32" }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-selected-private-fence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, "target"); await mkdir(target);
  const file = path.join(target, "value.txt"); await writeFile(file, "original\n");
  const bytes = Buffer.from(JSON.stringify(await inventoryNativeCapture(target)));
  const plan = path.join(root, "plan.json"); await writeFile(plan, bytes);
  await writeFile(file, "changed\n");
  await withSealedRuntimeExecutor(async () => {
    let originalError;
    await assert.rejects(withSealedRuntimeExecutor(() => retireSealedNativeCapture(target, plan, hash(bytes)),
      { privateScope: true }), error => { originalError = error; return error instanceof Error; });
    await writeFile(file, "original\n");
    await assert.rejects(withSealedRuntimeExecutor(() => retireSealedNativeCapture(target, plan, hash(bytes)),
      { privateScope: true }), error => error === originalError);
    assert.equal(await readFile(file, "utf8"), "original\n");
  });
});

test("TaskIntegrationGit factory retires the typed clone under real Task, repository, installation and archive guards", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), databaseFile = path.join(f.dataDir, "journal.sqlite");
  const catalog = await new WorkspaceCatalogStore({ databaseFile }).load();
  const workspace = catalog.createWorkspace({ name: "Selected retirement fixture" });
  const board = new TaskBoardStore({ databaseFile, idFactory: () => "selected-task" });
  f.beforeCleanup(() => { board.close(); catalog.close(); });
  const task = board.create({ text: "Completed selected source", bucket: "workspace", workspaceId: workspace.id, taskPrefix: "T" });
  board.setWorkflowStatus(task.id, "done"); board.complete(task.id);
  catalog.beginMcpOperation({ requestId: f.original.requestId, workspaceId: workspace.id, actorKind: "authenticated-user",
    toolName: "hub_task_status_update", argumentsHash: "a".repeat(64),
    taskExecution: { protocol: "task-operation-interruption-v1", taskId: task.id, taskWorkspaceId: workspace.id,
      arguments: { task_id: task.id, status: "awaiting_implementation" } } });
  catalog.completeMcpOperation(f.original.requestId, f.original.result);
  const runtime = path.join(f.root, "releases", "fixture-current");
  await mkdir(runtime, { recursive: true });
  // The source reader takes its own generation lease after the selected-source
  // metadata read releases that lease. Preserve the actual Gitless WIP remainder.
  const archive = path.join(f.dataDir, "release-generation-evidence", path.basename(f.generationRoot));
  await mkdir(path.join(archive, "evidence"), { recursive: true });
  const { copyFile } = await import("node:fs/promises");
  await copyFile(path.join(f.generationRoot, "identity.json"), path.join(archive, "identity.json"));
  await copyFile(path.join(f.generationOwner, "checkpoint.json"), path.join(archive, "checkpoint.json"));
  const manifest = f.publication.candidates[0].manifestHash + ".json";
  await copyFile(path.join(f.generationOwner, "evidence", manifest), path.join(archive, "evidence", manifest));
  await rm(f.generationRoot, { recursive: true });
  const source = path.join(f.generationOwner, "repository", "AgentHub");
  await mkdir(path.join(source, "WIP"), { recursive: true });
  const unique = path.join(source, "WIP", "retained.txt");
  await writeFile(unique, "unique retained source WIP\n");
  await writeFile(path.join(runtime, "runtime-manifest.json"), JSON.stringify({ sourceRoot: source,
    publicationRevision: f.publication.candidates[0].commit }));
  await writeFile(path.join(f.root, "current.json"), JSON.stringify({ current: "fixture-current", previous: null }));
  const releaseGit = new TaskIntegrationGitService({ dataDir: f.dataDir, readPreparationOriginal: id => catalog.mcpOperation(id) });
  const owner = releaseGit.selectedRepositoryRetentionOwner({ taskBoard: board, readGeneration: () => f.publication,
    store: f.store, recordTiming: event => f.timings.push(event) });
  const preview = await owner.preview({ candidate: f.candidate });
  assert.equal(preview.status, "eligible", preview.reason);
  const oldOwners = ["runtime-update-backup", "native-merge-transport", "runtime-release", "release-generation-transport"];
  f.store.create({ operationId: "storage-retention:v1", kind: "storage-retention", streamId: "agent-hub-runtime",
    threadId: "storage-retention", metadata: { version: 1, policyVersion: 4, ownerIds: oldOwners,
      pending: [], summary: { removed: 0, alreadyRemoved: 0, logicalBytes: 0, retained: 0, reasons: {} } } });
  const service = new StorageRetentionService({ store: f.store, maxUnits: 1,
    owners: [...oldOwners.map(id => ({ id, list: async () => ({ items: [], done: true }),
      preview: async () => { throw Error("unselected owner"); }, prune: async () => { throw Error("unselected owner"); },
      reconcile: async () => { throw Error("unselected owner"); } })), owner],
    readContext: async () => ({ ready: true, releaseId: "fixture-current" }),
    withLease: operation => withStorageRetentionLease(f.dataDir, operation) });
  let originalId;
  const prune = owner.prune.bind(owner);
  owner.prune = input => { originalId = input.operationId; return prune(input); };
  const result = await service.runApproved([{ ownerId: owner.id, candidate: f.candidate, binding: preview.binding }]);
  assert.equal(result.removed, 1, result.reason);
  assert.deepEqual(f.store.getReadonly("storage-retention:v1").metadata.pending, []);
  const original = f.store.getReadonly(originalId);
  assert.equal(original.status, "succeeded");
  const archived = await owner.withRetainedArchive({ operationId: original.operationId, candidate: f.candidate }, fresh => fresh);
  assert.ok(archived.manifest.objects.some(item => item.oid === f.dangling));
  assert.equal(await readFile(unique, "utf8"), "unique retained source WIP\n");
  const guardRoot = path.join(f.dataDir, "task-process-tree-guards");
  const { readdir } = await import("node:fs/promises");
  for (const entry of await readdir(guardRoot, { withFileTypes: true })) {
    if (entry.isDirectory()) assert.deepEqual(await readdir(path.join(guardRoot, entry.name)), []);
  }
});
