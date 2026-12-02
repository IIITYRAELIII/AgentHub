import assert from "node:assert/strict";
import { completionPersistenceFailure } from "../helpers/mcp-completion-persistence.fixture.mjs";
import childProcess, { execFile } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { HubMcpService } from "../../src/application/hub-mcp-service.mjs";
import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { createPersistenceMutationCapabilities } from "../../src/composition/persistence-mutation-composition.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { TaskGitWorkspaceService } from "../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { readPublicationState, writePublicationState } from "../../src/infrastructure/persistence/publication-state.mjs";
import { publicationLockOwned, withPublicationLock } from "../../src/infrastructure/process/publication-lock.mjs";
import { taskRepositoryKey } from "../../src/domain/task-git-reference.mjs";

const execute = promisify(execFile);
async function fixture(t, { readPublication = async () => null } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "claim-source-"));
  const repo = path.join(root, "repo"), invalid = path.join(root, "installed-runtime");
  const dataDir = path.join(root, "data"), databaseFile = path.join(root, "hub.sqlite"), opened = [];
  await mkdir(repo); await mkdir(invalid);
  const git = async (cwd, ...args) => (await execute("git", args, { cwd, windowsHide: true })).stdout.trim();
  await git(repo, "init", "--initial-branch=main");
  await writeFile(path.join(repo, "theme.css"), "accepted\n");
  await git(repo, "add", ".");
  await git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "main");
  const open = async () => {
    const rawCatalog = new WorkspaceCatalogStore({ databaseFile }); await rawCatalog.load();
    const rawTasks = new TaskBoardStore({ databaseFile }); opened.push({ rawCatalog, rawTasks });
    const caps = createPersistenceMutationCapabilities({ rawWorkspaceCatalogStore: rawCatalog, rawTaskBoardStore: rawTasks });
    return { rawCatalog, catalog: caps.workspaceCatalogStore,
      tasks: new TaskBoardService({ store: caps.taskBoardStore, workspaceCatalog: caps.workspaceCatalogStore }) };
  };
  t.after(async () => {
    for (const s of opened) { s.rawTasks.close(); s.rawCatalog.close(); }
    await rm(root, { recursive: true, force: true });
  });
  const current = await open();
  const workspace = await current.catalog.createWorkspace({ name: "Source fixture", settings: { workingDirectory: repo } });
  const caller = await current.catalog.createStream({ workspaceId: workspace.id, name: "Caller" });
  const manager = await current.catalog.createStream({ workspaceId: workspace.id, name: "RM", settings: { releaseManager: true } });
  for (const s of [caller, manager]) await current.catalog.bindThread({ streamId: s.id, provider: "codex", threadId: s.id, projectRoot: repo });
  const task = await current.tasks.create({ text: "Preserved dirty source", bucket: "workspace", workspaceId: workspace.id });
  const taskGit = new TaskGitWorkspaceService({ dataDir, readPublication, recordTiming: () => {},
    prepareDependencies: () => assert.fail("Fixture has no lockfile and must not run dependency preparation") });
  const service = (stores = current) => {
    const hub = new HubMcpService({ workspaceCatalog: stores.catalog, taskBoard: stores.tasks, taskGitWorkspaces: taskGit,
      workLog: { threadTurns: async () => [] }, secret: "fixture-secret", attachmentDirectory: root,
      reconcilePendingOnStartup: false, taskLifecycle: {}, releasePreflight: { preflight: async () => ({}) },
      releasePlanner: { plan: async () => ({ ready: [] }) }, releaseCompleter: { completeRelease: async () => ({}) } });
    hub.setActiveRuns(() => [{ id: "caller-run", provider: "codex", threadId: caller.id, streamId: caller.id,
      turnId: "caller-turn", status: "running" }]); hub.setDeferredInputs(() => []); return hub;
  };
  const hub = service(), token = hub.contextToken({ provider: "codex", threadId: caller.id });
  const args = { context_token: token, task_id: task.id, request_id: "initial-valid", dependency_mode: "ensure" };
  const initial = await hub.call("hub_task_claim", args);
  const managed = initial.gitWorkspace.projectRoot, dirty = Buffer.from("saved unsent theme bytes\r\n");
  await writeFile(path.join(managed, "theme.css"), dirty);
  const prior = current.tasks.task(task.id), refs = await git(repo, "show-ref"), status = await git(managed, "status", "--porcelain");
  const route = async value => {
    const w = current.catalog.workspace(workspace.id);
    await current.catalog.updateWorkspaceSettings(w.id, { ...w.settings, workingDirectory: value });
  };
  const unchanged = async () => {
    assert.deepEqual(current.tasks.task(task.id), prior);
    assert.deepEqual(await readFile(path.join(managed, "theme.css")), dirty);
    assert.equal(await git(repo, "show-ref"), refs);
    assert.equal(await git(managed, "status", "--porcelain"), status);
  };
  const reconcile = (h, id, original, rootLocator = invalid) => h.call("hub_task_operation_reconcile", {
    context_token: h.contextToken({ provider: "codex", threadId: manager.id }), request_id: id,
    task_id: task.id, operation_request_id: original, project_root: rootLocator, confirm_reconcile: true });
  return { ...current, hub, service, open, args, taskGit, task, caller, workspace, repo, invalid, managed, dirty, git, route, unchanged, reconcile };
}

test("a stale local main refuses a new Task base without changing existing claims", async t => {
  let publication = null;
  const f = await fixture(t, { readPublication: async () => publication });
  const localMain = await f.git(f.repo, "rev-parse", "main");
  await f.git(f.repo, "switch", "-c", "published");
  await f.git(f.repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-m", "publication");
  const published = await f.git(f.repo, "rev-parse", "HEAD");
  await f.git(f.repo, "switch", "main");
  publication = { generation: "fixture", repositories: [{ root: f.repo, revision: published }] };

  const existing = await f.hub.call("hub_task_claim", { ...f.args, request_id: "existing-base" });
  assert.equal(existing.gitWorkspace.baseCommit, localMain);
  assert.deepEqual(await readFile(path.join(f.managed, "theme.css")), f.dirty);

  const created = await f.tasks.create({ text: "New base", bucket: "workspace", workspaceId: f.workspace.id });
  const task = f.tasks.task(created.id);
  const input = { ...f.args, task_id: task.id, request_id: "stale-main-original" };
  const refs = await f.git(f.repo, "show-ref");
  const worktrees = await f.git(f.repo, "worktree", "list", "--porcelain");
  const assertStale = () => assert.rejects(f.hub.call("hub_task_claim", input), {
    code: "TASK_CLAIM_SOURCE_ADMISSION_FAILED", message: /Synchronize local main/,
  });
  await assertStale();
  const refusal = f.catalog.mcpOperation(input.request_id);
  assert.equal(refusal.status, "failed");
  assert.equal(refusal.result.outcome, "NO_EFFECT");
  assert.equal(refusal.result.evidence.sourceAdmission.reason, "main-behind-publication");
  assert.deepEqual(f.tasks.task(task.id), task);
  assert.equal(await f.git(f.repo, "show-ref"), refs);
  assert.equal(await f.git(f.repo, "worktree", "list", "--porcelain"), worktrees);

  await f.git(f.repo, "merge", "--ff-only", published);
  await assertStale();
  assert.deepEqual(f.catalog.mcpOperation(input.request_id), refusal);
  const claimed = await f.hub.call("hub_task_claim", { ...input, request_id: "fresh-main-claim" });
  assert.equal(claimed.gitWorkspace.baseCommit, published);
});

test("publication cannot advance between the freshness read and new Task base pin", async t => {
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), "claim-publication-"));
  const priorAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = stateRoot;
  t.after(async () => {
    if (priorAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = priorAppData;
    await rm(stateRoot, { recursive: true, force: true });
  });

  const { promise: reading, resolve: markReading } = Promise.withResolvers();
  const { promise: pinnedMayProceed, resolve: releaseRead } = Promise.withResolvers();
  let pause = false;
  const f = await fixture(t, { readPublication: async () => {
    const state = await readPublicationState();
    if (pause) {
      pause = false;
      markReading({ state, lockOwned: publicationLockOwned() });
      await pinnedMayProceed;
    }
    return state;
  } });
  const main = await f.git(f.repo, "rev-parse", "main");
  await f.git(f.repo, "switch", "-c", "published");
  await f.git(f.repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-m", "publication");
  const published = await f.git(f.repo, "rev-parse", "HEAD");
  await f.git(f.repo, "switch", "main");
  await writePublicationState({ repositories: [{ root: f.repo, revision: main }] });

  const create = async text => f.tasks.create({ text, bucket: "workspace", workspaceId: f.workspace.id });
  const task = await create("Claim concurrent with publication");
  pause = true;
  const claim = f.hub.call("hub_task_claim", { ...f.args, task_id: task.id, request_id: "claim-during-publication" });
  const observed = await Promise.race([reading, claim.then(() => assert.fail("claim did not read publication"))]);
  const writer = withPublicationLock(async () => {
    const baseRef = `refs/agent-hub/task-bases/${task.id}/${taskRepositoryKey(f.repo)}`;
    assert.equal(await f.git(f.repo, "rev-parse", baseRef), main);
    await writePublicationState({ repositories: [{ root: f.repo, revision: published }] });
  });
  try {
    assert.equal(observed.lockOwned, true);
    assert.equal(observed.state.repositories[0].revision, main);
    assert.equal(await readPublicationState().then(state => state.repositories[0].revision), main);
  } finally {
    releaseRead();
    await Promise.all([claim, writer]);
  }
  assert.equal((await claim).gitWorkspace.baseCommit, main);
  assert.equal(await readPublicationState().then(state => state.repositories[0].revision), published);

  const later = await create("Claim after publication");
  const input = { ...f.args, task_id: later.id, request_id: "claim-after-publication" };
  await assert.rejects(f.hub.call("hub_task_claim", input), /Synchronize local main/);
  assert.equal(f.catalog.mcpOperation(input.request_id).result.outcome, "NO_EFFECT");
});

test("invalid claim source seals a terminal refusal and a fresh corrected admission preserves dirty managed bytes", async t => {
  const f = await fixture(t); await f.route(f.invalid);
  const input = { ...f.args, request_id: "invalid-original" };
  await assert.rejects(f.hub.call("hub_task_claim", input), { code: "TASK_CLAIM_SOURCE_ADMISSION_FAILED" });
  const receipt = f.catalog.mcpOperation(input.request_id);
  assert.equal(receipt.status, "failed"); assert.equal(receipt.result.outcome, "NO_EFFECT");
  assert.equal(receipt.result.evidence.kind, "task-claim-source-admission-v1");
  assert.equal(path.resolve(receipt.result.evidence.sourceAdmission.projectRoot), path.resolve(f.invalid));
  await f.unchanged();
  await assert.rejects(f.tasks.claim({ id: f.task.id, workspaceId: f.workspace.id, streamId: f.caller.id,
    provider: "codex", threadId: f.caller.id, turnId: "late", operationId: input.request_id }), /durably refused/);
  await f.route(f.repo);
  await assert.rejects(f.hub.call("hub_task_claim", input), { code: "TASK_CLAIM_SOURCE_ADMISSION_FAILED" });
  assert.deepEqual(f.catalog.mcpOperation(input.request_id), receipt);
  const result = await f.hub.call("hub_task_claim", { ...f.args, request_id: "corrected-new-admission" });
  assert.equal(result.gitWorkspace.projectRoot, f.managed);
  assert.deepEqual(await readFile(path.join(f.managed, "theme.css")), f.dirty);
});

test("source refusal seal survives terminal-write loss and reopens with its original invalid locator", async t => {
  const f = await fixture(t); await f.route(f.invalid);
  const terminalFailure = new Error("lost terminal reply");
  f.rawCatalog.failMcpOperation = () => { throw terminalFailure; };
  const input = { ...f.args, request_id: "lost-source-original" };
  await assert.rejects(f.hub.call("hub_task_claim", input),
    completionPersistenceFailure("TASK_CLAIM_SOURCE_ADMISSION_FAILED", terminalFailure));
  const original = f.catalog.mcpOperation(input.request_id);
  assert.equal(original.status, "pending"); assert.equal(original.result.evidence.kind, "task-claim-source-admission-v1");
  assert.equal(original.taskExecution.completionFailure.originalError.code, "TASK_CLAIM_SOURCE_ADMISSION_FAILED");
  assert.equal(original.taskExecution.completionFailure.persistenceError.message, terminalFailure.message);
  await f.route(f.repo); const reopened = await f.open(), hub = f.service(reopened);
  await assert.rejects(f.reconcile(hub, "wrong-locator", input.request_id, f.repo), /locator/);
  const result = await f.reconcile(hub, "exact-source-reconcile", input.request_id);
  assert.equal(result.outcome, "NO_EFFECT");
  assert.equal(reopened.catalog.mcpOperation(input.request_id).status, "failed");
  await f.unchanged();
});

test("missing and bare claim roots are refused before modifying an existing managed source", async t => {
  const f = await fixture(t), bare = path.join(f.invalid, "bare.git");
  await f.git(f.invalid, "init", "--bare", bare);
  for (const [kind, root] of [["missing", path.join(f.invalid, "missing")], ["bare", bare]]) {
    await f.route(root);
    const input = { ...f.args, request_id: `invalid-${kind}` };
    await assert.rejects(f.hub.call("hub_task_claim", input), { code: "TASK_CLAIM_SOURCE_ADMISSION_FAILED" });
    const receipt = f.catalog.mcpOperation(input.request_id);
    assert.equal(receipt.status, "failed"); assert.equal(receipt.result.outcome, "NO_EFFECT");
    await f.unchanged();
  }
});

test("long source locator retains exact live refusal evidence without a length ceiling", async t => {
  const f = await fixture(t);
  const locator = path.join(f.invalid, ...Array.from({ length: 220 }, (_, index) => `missing-segment-${index}`));
  assert(locator.length > 4000);
  await f.route(locator);
  const input = { ...f.args, request_id: "long-source-original" };
  const spawn = childProcess.spawn;
  let discoveryCalls = 0;
  // Control only the exact discovery process-never-started boundary. This is
  // not a native Windows long-cwd test; the real managed Git and SQL owner run.
  childProcess.spawn = (file, args, options) => {
    if (options?.cwd === path.resolve(locator)) {
      discoveryCalls += 1;
      assert.equal(file, "git");
      assert.deepEqual(args, ["rev-parse", "--path-format=absolute", "--show-toplevel"]);
      throw Object.assign(Error("controlled discovery process never started"), { code: "ENOENT" });
    }
    return spawn(file, args, options);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.hub.call("hub_task_claim", input), { code: "TASK_CLAIM_SOURCE_ADMISSION_FAILED" });
  } finally {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  }
  const receipt = f.catalog.mcpOperation(input.request_id);
  assert.equal(discoveryCalls, 1);
  assert.equal(receipt.status, "failed"); assert.equal(receipt.result.outcome, "NO_EFFECT");
  const proof = receipt.result.evidence;
  assert.equal(proof.sourceAdmission.projectRoot, path.resolve(locator));
  assert.equal(proof.argumentsHash, receipt.argumentsHash);
  for (const key of ["requestId", "workspaceId", "streamId", "provider", "threadId"]) assert.equal(proof[key], receipt[key]);
  await f.unchanged();
  await assert.rejects(f.hub.call("hub_task_claim", input), { code: "TASK_CLAIM_SOURCE_ADMISSION_FAILED" });
  assert.deepEqual(f.catalog.mcpOperation(input.request_id), receipt);
  await f.unchanged();
});

test("generic or forged discovery failures and failures after preparation never acquire source refusal evidence", async t => {
  const f = await fixture(t), prepare = f.taskGit.prepareOwned.bind(f.taskGit);
  for (const mode of ["generic", "forged", "after-prepare"]) {
    f.taskGit.prepareOwned = async args => {
      if (mode === "after-prepare") await prepare(args);
      throw mode === "generic" ? Error("fatal: not a git repository")
        : Object.assign(Error("forged source refusal"), { code: "TASK_CLAIM_SOURCE_ADMISSION_FAILED" });
    };
    const input = { ...f.args, request_id: `unsealed-${mode}` };
    await assert.rejects(f.hub.call("hub_task_claim", input));
    const receipt = f.catalog.mcpOperation(input.request_id);
    assert.equal(receipt.status, "unknown"); assert.equal(receipt.result, null);
    await assert.rejects(f.reconcile(f.hub, `refuse-${mode}`, input.request_id, f.repo), /exact durable/);
    assert.deepEqual(f.catalog.mcpOperation(input.request_id), receipt);
  }
  await f.unchanged();
});
