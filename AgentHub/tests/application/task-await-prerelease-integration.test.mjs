import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { HubMcpService } from "../../src/application/hub-mcp-service.mjs";
import { createPersistenceMutationCapabilities } from "../../src/composition/persistence-mutation-composition.mjs";
import * as legacyClaimGit from "../../src/domain/task-git-reference.mjs";
import { TaskLifecycleService } from "../../src/application/task-lifecycle-service.mjs";
import { TaskCompositionPlanService } from "../../src/application/task-composition-plan-service.mjs";
import { TaskIntegrationService } from "../../src/application/task-integration-service.mjs";
import { taskGitIdentityHash, taskRepositoryKey } from "../../src/domain/task-git-reference.mjs";
import { migrationDigest, RELEASE_WORKTREE_KIND } from "../../src/infrastructure/filesystem/release-worktree.mjs";
import { withInterprocessLocks } from "../../src/infrastructure/process/interprocess-lock.mjs";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { publicationStateFile } from "../../src/infrastructure/persistence/publication-state.mjs";
import { withPublicationLock } from "../../src/infrastructure/process/publication-lock.mjs";
import { runTaskGitCommand, TaskGitWorkspaceService } from "../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { TaskIntegrationGitService } from "../../src/infrastructure/filesystem/task-integration-git.mjs";
import { assertRetainedReleasePathDelta } from "../../src/infrastructure/filesystem/native-release-merge.mjs";
import { readManualPublishedRepository } from "../../src/infrastructure/filesystem/manual-task-delivery.mjs";
import { assertNativeMergedResults as assertReviewedNativeContent, nativeIntegrationRecordFile } from "../../src/infrastructure/filesystem/native-release-merge.mjs";
import * as reviewedPublicationState from "../../src/infrastructure/persistence/publication-state.mjs";
import { runtimeMaintenance } from "../../runtime-maintenance.mjs";


const exec = promisify(execFile);
async function git(cwd, ...args) {
  return String((await exec("git", args, { cwd, windowsHide: true })).stdout).trim();
}
async function commit(cwd, message) {
  await git(cwd, "add", "--all");
  await git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", message);
}

async function fixture(t, { recordTiming = () => {}, maintenance = false, isolatePublication = false,
  useFixturePublication = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-await-integration-"));
  const primary = path.join(root, "primary");
  const origin = path.join(root, "origin.git");
  const dataDir = path.join(root, "data");
  await mkdir(primary);
  await git(root, "init", "--bare", "--initial-branch=main", origin);
  await git(primary, "init", "--initial-branch=main");
  await git(primary, "config", "core.autocrlf", "false");
  await writeFile(path.join(primary, ".gitattributes"), "* text eol=lf\n");
  await writeFile(path.join(primary, "app.txt"), "main\n");
  await mkdir(path.join(primary, "AgentHub"));
  const packageMetadata = { name: "agent-hub", version: "2026.9.15" };
  await writeFile(path.join(primary, "AgentHub", "package.json"), JSON.stringify(packageMetadata));
  await writeFile(path.join(primary, "AgentHub", "package-lock.json"), JSON.stringify({
    ...packageMetadata, packages: { "": packageMetadata },
  }));
  // Source-only results take release metadata from this published Git tree.
  await writeFile(path.join(primary, "CHANGELOG.md"), "# Fixture release notes\n");
  await commit(primary, "main");
  const publication = { repositories: [{ root: primary, revision: await git(primary, "rev-parse", "HEAD") }] };
  await git(primary, "remote", "add", "origin", origin);
  await git(primary, "push", "-u", "origin", "main");
  if (maintenance) {
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(root, "config.json"), JSON.stringify({ projectRoot: primary }));
  }
  const databaseFile = maintenance ? path.join(dataDir, "journal.sqlite") : path.join(root, "tasks.sqlite");
  const catalogStore = new WorkspaceCatalogStore({ databaseFile });
  await catalogStore.load();
  const store = new TaskBoardStore({ databaseFile });
  t.after(async () => {
    store.close();
    catalogStore.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const workspace = await catalogStore.runMutation(() => catalogStore.createWorkspace({ name: "Workspace", settings: {
    workingDirectory: primary, releaseWorkflowEnabled: true,
  } }));
  const workspaceCatalog = {
    hierarchy: () => [workspace], workspace: () => workspace, stream: () => null,
  };
  const taskBoard = new TaskBoardService({ store, workspaceCatalog });
  const taskGitWorkspaces = new TaskGitWorkspaceService({ dataDir, recordTiming,
    withPublication: operation => withPublicationLock(operation, { lockTarget: path.join(root, "publication"), environment: {} }),
    ...(useFixturePublication ? { readPublication: async () => publication } : {}) });
  const environment = isolatePublication ? { ...process.env, LOCALAPPDATA: path.join(root, "profile") } : undefined;
  const releaseGitWorkspaces = new TaskIntegrationGitService({ dataDir, environment });
  const releasePlanner = new TaskCompositionPlanService({ taskBoard, taskGitWorkspaces });
  const forbidden = () => assert.fail("Await must not start publication or production validation");
  const releasePreflight = new TaskIntegrationService({
    releasePlanner, taskGitWorkspaces, releaseGitWorkspaces,
    resolveReleaseValidationSource: forbidden, validateProductionCandidate: forbidden,
    readPublicationState: async () => publication,
  });
  const lifecycle = new TaskLifecycleService({ taskBoard, workspaceCatalog, taskGitWorkspaces, releasePreflight });
  async function testedTask(name, file, content, beforeChange = null) {
    const task = store.create({ text: name, bucket: "workspace", workspaceId: workspace.id });
    const prepared = await taskGitWorkspaces.prepare({ taskId: task.id, taskNumber: task.taskNumber, projectRoot: primary });
    if (beforeChange) await beforeChange(prepared.projectRoot);
    await writeFile(path.join(prepared.projectRoot, file), content);
    const result = await lifecycle.updateWorkflowStatus({ taskId: task.id, status: "testing", operationId: `test-${task.id}` });
    assert.equal(result.task.workflowStatus, "testing");
    return task;
  }
  return { root, primary, origin, databaseFile, catalogStore, store, taskBoard, taskGitWorkspaces, releaseGitWorkspaces, releasePlanner, releasePreflight, lifecycle, testedTask, workspace, publication, environment };
}

test("dev workflow accepts without editing Git and defers the effective result across repeated Integrate", async t => {
  const f = await fixture(t);
  const a = await f.testedTask("First", "a.txt", "first\n");
  const b = await f.testedTask("Later", "b.txt", "later\n");
  const worktree = (await f.taskGitWorkspaces.describe(a.id))[0].projectRoot;
  await writeFile(path.join(worktree, "a.txt"), "second\n");
  const status = (task, value, suffix) => f.lifecycle.updateWorkflowStatus({
    taskId: task.id, status: value, operationId: `${task.id}-${suffix}`,
  });
  const corrected = await status(a, "testing", "correction");
  const sourceCommit = corrected.task.gitReferences[0].resultCommit;
  const refs = await git(f.primary, "show-ref");
  const accepted = await status(a, "awaiting_implementation", "accept");
  assert.equal(accepted.task.workflowStatus, "awaiting_implementation");
  assert.equal(accepted.devAcceptance.resultCommit, sourceCommit);
  assert.equal(await git(f.primary, "show-ref"), refs);

  const deferred = await status(a, "blocked", "defer");
  assert.equal(deferred.task.workflowStatus, "blocked");
  assert.equal(deferred.gitWithdrawal.removedIntegrations.length, 2);
  assert.equal(await git(f.primary, "rev-parse", "dev^{tree}"), deferred.gitWithdrawal.afterDevTree);
  assert.equal(await git(worktree, "rev-parse", "HEAD"), sourceCommit);
  assert.equal(await git(f.primary, "ls-tree", "dev", "a.txt"), "");
  assert.equal(await git(f.primary, "show", "dev:b.txt"), "later");
  await git(f.primary, "merge-base", "--is-ancestor", sourceCommit, "dev");
  assert.equal(f.store.lifecycleOutcome(`${a.id}-defer`).result.evidence.devWithdrawal.afterDevCommit,
    deferred.gitWithdrawal.afterDevCommit);

  const restored = await status(a, "testing", "restore");
  assert.equal(restored.task.workflowStatus, "testing");
  assert.equal(restored.task.gitReferences[0].resultCommit, sourceCommit);
  assert.equal(await git(f.primary, "show", "dev:a.txt"), "second");
  assert.equal(await git(f.primary, "show", "dev:b.txt"), "later");
  assert.equal(f.store.task(b.id).workflowStatus, "testing");
  assert.equal((await status(a, "blocked", "second-defer")).gitWithdrawal.removedIntegrations.length, 1);
  assert.equal(await git(f.primary, "ls-tree", "dev", "a.txt"), "");
});

test("dev Defer conflict leaves dev and Test intact and retries a committed Git resolution", async t => {
  const f = await fixture(t);
  const task = await f.testedTask("Deferred edit", "app.txt", "first\n");
  const dev = await f.taskGitWorkspaces.readDev(f.primary);
  await writeFile(path.join(dev.projectRoot, "app.txt"), "edited afterwards\n");
  await commit(dev.projectRoot, "later edit");
  const before = await git(f.primary, "rev-parse", "dev");
  const defer = request => f.lifecycle.updateWorkflowStatus({
    taskId: task.id, status: "blocked", operationId: request,
  });
  let resolution;
  await assert.rejects(defer("defer-conflict"), error => {
    resolution = error.nativeConflictRoot;
    return error.code === "TASK_DEV_RESULT_CONFLICT" && !!resolution;
  });
  assert.equal(await git(f.primary, "rev-parse", "dev"), before);
  assert.equal(f.store.task(task.id).workflowStatus, "testing");
  await writeFile(path.join(resolution, "app.txt"), "later work without the deferred edit\n");
  await commit(resolution, "resolve removal");
  assert.equal((await defer("resolved-defer")).task.workflowStatus, "blocked");
  assert.equal(await git(f.primary, "show", "dev:app.txt"), "later work without the deferred edit");
});

test("MCP Defer replays the original receipt without changing dev twice", async t => {
  const f = await fixture(t);
  const task = await f.testedTask("Via MCP", "mcp.txt", "mcp\n");
  const { workspaceCatalogStore: catalog, taskBoardStore } = createPersistenceMutationCapabilities({
    rawWorkspaceCatalogStore: f.catalogStore, rawTaskBoardStore: f.store,
  });
  const stream = await catalog.createStream({ name: "Executor", workspaceId: f.workspace.id });
  const threadId = "dev-defer-fixture";
  await catalog.bindThread({ streamId: stream.id, provider: "codex", threadId, projectRoot: f.primary });
  const board = new TaskBoardService({ store: taskBoardStore, workspaceCatalog: catalog });
  const hub = new HubMcpService({ workspaceCatalog: catalog, taskBoard: board, taskGitWorkspaces: f.taskGitWorkspaces,
    releasePreflight: f.releasePreflight, workLog: { threadTurns: async () => [] },
    secret: "isolated-dev-defer", attachmentDirectory: f.root, reconcilePendingOnStartup: false });
  hub.setActiveRuns(() => [{ id: "run", streamId: stream.id, provider: "codex", threadId,
    turnId: "dev-defer-turn", status: "running" }]);
  hub.setDeferredInputs(() => []);
  const token = hub.contextToken({ provider: "codex", threadId });
  const args = { context_token: token, task_id: task.id, status: "blocked", request_id: "defer-via-mcp",
    expected_task_revision: f.store.task(task.id).revision, expected_workflow_status: "testing" };
  const result = await hub.call("hub_task_status_update", args);
  assert.equal(result.workflowStatus, "blocked");
  const dev = await git(f.primary, "rev-parse", "dev");
  assert.equal(result.gitWithdrawal.afterDevCommit, dev);
  assert.deepEqual(await hub.call("hub_task_status_update", args), JSON.parse(JSON.stringify(result)));
  const saved = await hub.call("hub_task_operation_get", {
    context_token: token, task_id: task.id, operation_request_id: args.request_id,
  });
  assert.equal(saved.taskOperation.status, "succeeded");
  assert.deepEqual(saved.result.gitWithdrawal, result.gitWithdrawal);
  assert.equal(await git(f.primary, "rev-parse", "dev"), dev);
});

test("release pins Test and Await results and builds their exact dev tree after dev advances", async t => {
  const f = await fixture(t, { maintenance: true });
  const accepted = await f.testedTask("Accepted", "accepted.txt", "accepted\n");
  await f.lifecycle.updateWorkflowStatus({ taskId: accepted.id, status: "awaiting_implementation", operationId: "accept-pinned" });
  const tested = await f.testedTask("Test only", "tested.txt", "tested\n");
  const release = f.store.create({ text: "Release", bucket: "workspace", workspaceId: f.workspace.id });
  const task = { ...release, checklist: [{ linkedTaskId: accepted.id }, { linkedTaskId: tested.id }] };
  const input = { projectRoot: f.primary, workspaceId: f.workspace.id, releaseTaskId: release.id,
    readReleaseTask: () => task, readReleaseTasks: id => f.store.releaseTasksSnapshot(id) };
  const pinned = await f.releaseGitWorkspaces.pinDevRelease(input);
  assert.deepEqual(new Set(pinned.source.tasks.map(item => item.taskId)), new Set([accepted.id, tested.id]));
  await f.testedTask("Later", "later.txt", "later\n");
  await writeFile(path.join(pinned.releaseRoot, "CHANGELOG.md"), "release notes\n");
  await commit(pinned.releaseRoot, "release notes");
  const buildInput = { ...input, commit: await git(pinned.releaseRoot, "rev-parse", "HEAD"),
    tree: await git(pinned.releaseRoot, "rev-parse", "HEAD^{tree}") };
  const build = await f.releaseGitWorkspaces.pinDevRelease(buildInput);
  assert.equal(await git(build.releaseRoot, "rev-parse", "HEAD^{tree}"), buildInput.tree);
  assert.equal(await git(build.releaseRoot, "ls-tree", "HEAD", "later.txt"), "");
  assert.equal(await git(f.primary, "show", "dev:later.txt"), "later");
  assert.deepEqual(await f.releaseGitWorkspaces.pinDevRelease(buildInput), build);
  await git(f.primary, "merge", "--ff-only", buildInput.commit);
  await git(f.primary, "push", "origin", "main");
  const published = await readManualPublishedRepository({ dataDir: path.join(f.root, "data"), repositoryRoot: f.primary,
    revision: buildInput.commit, gitAt: async (cwd, args, { acceptableExitCodes = [] } = {}) => {
      try { return await git(cwd, ...args); }
      catch (error) { if (acceptableExitCodes.includes(error.code)) return error.stdout.trim(); throw error; }
    } });
  assert.equal(published.root, build.releaseRoot);
  assert.equal(published.devReleaseSource.releaseTaskId, release.id);
  assert.deepEqual(published.devReleaseSource.tasks, pinned.source.tasks);
});

test("legacy ref retirement preserves Await, historical objects and unique legacy work", async t => {
  const f = await fixture(t);
  const scope = { projectRoot: f.primary, workspaceId: f.workspace.id,
    readAwaitResults: (id, root) => f.store.acceptedReleaseResults(id, root) };
  const oldInput = { ...scope, requestId: "historical-worktree" };
  const preview = await f.releaseGitWorkspaces.migratePreReleaseWorktree(oldInput);
  const historical = await f.releaseGitWorkspaces.migratePreReleaseWorktree({ ...oldInput, expectedDigest: preview.digest });
  const task = await f.testedTask("Await", "await.txt", "await\n");
  await f.lifecycle.updateWorkflowStatus({ taskId: task.id, status: "awaiting_implementation", operationId: "await-before-retire" });
  const outcome = f.store.lifecycleOutcome("await-before-retire");
  const slot = historical.plan.releaseRoot;
  await git(slot, "merge", "--ff-only", "dev");
  await writeFile(path.join(slot, "legacy.txt"), "legacy only\n");
  await commit(slot, "Legacy-only correction");
  const old = await git(slot, "rev-parse", "HEAD");
  const blocked = await f.releaseGitWorkspaces.retireLegacyPreRelease(scope);
  assert.equal(blocked.status, "unique-work");
  assert.equal(blocked.plan.uniquePaths, "legacy.txt");
  await assert.rejects(f.releaseGitWorkspaces.retireLegacyPreRelease({ ...scope, expectedDigest: blocked.digest }), /unique work/u);
  assert.equal(await git(f.primary, "rev-parse", "PreRelease"), old);
  const dev = await f.taskGitWorkspaces.readDev(f.primary);
  await writeFile(path.join(dev.projectRoot, "legacy.txt"), "legacy only\n");
  await commit(dev.projectRoot, "Apply verified legacy correction in dev");
  const ready = await f.releaseGitWorkspaces.retireLegacyPreRelease(scope);
  assert.equal(ready.status, "ready");
  assert.deepEqual(ready.plan.awaitResults.map(item => item.taskId), [task.id]);
  const result = await f.releaseGitWorkspaces.retireLegacyPreRelease({ ...scope, expectedDigest: ready.digest });
  assert.equal(result.status, "retired");
  assert.equal(await git(f.primary, "rev-parse", result.plan.archiveRef), old);
  assert.equal(await git(slot, "rev-parse", "HEAD"), old);
  await assert.rejects(git(f.primary, "rev-parse", "--verify", "refs/heads/PreRelease"));
  assert.equal(await git(f.primary, "rev-parse", "dev^{tree}"), ready.plan.devTree);
  assert.deepEqual(f.store.lifecycleOutcome("await-before-retire"), outcome);
  assert.equal(f.store.task(task.id).workflowStatus, "awaiting_implementation");
  assert.deepEqual(await f.releaseGitWorkspaces.retireLegacyPreRelease({ ...scope, expectedDigest: ready.digest }), result);
});

test("Integrate refuses stale In Progress base and succeeds after normal Task Rebase", async t => {
  const f = await fixture(t, { useFixturePublication: true });
  f.publication.generation = "rebase-published-fixture";
  const task = f.store.create({ text: "Stale work", bucket: "workspace", workspaceId: f.workspace.id });
  await f.lifecycle.updateWorkflowStatus({ taskId: task.id, status: "in_progress", operationId: "begin-stale-task" });
  const source = await f.taskGitWorkspaces.prepare({ taskId: task.id, taskNumber: task.taskNumber, projectRoot: f.primary });
  const dev = await f.taskGitWorkspaces.prepareDev(f.primary);
  await writeFile(path.join(source.projectRoot, "task.txt"), "task work\n");
  await commit(source.projectRoot, "Original task");
  await writeFile(path.join(f.primary, "upstream.txt"), "published work\n");
  await commit(f.primary, "Published main");
  await git(f.primary, "push", "origin", "main");
  f.publication.repositories[0].revision = await git(f.primary, "rev-parse", "main");
  await git(dev.projectRoot, "merge", "--ff-only", "main");
  const integrate = operationId => f.lifecycle.updateWorkflowStatus({ taskId: task.id, status: "testing", operationId });
  await assert.rejects(integrate("stale-integrate"), /Task Rebase.*repeat Integrate/u);
  assert.equal(f.store.task(task.id).workflowStatus, "in_progress");
  const rebase = await f.lifecycle.rebaseOnMain({ taskId: task.id, taskRevision: f.store.task(task.id).revision,
    operationRequestId: "rebase-stale-task", action: "start" });
  assert.equal(rebase.status, "succeeded");
  assert.equal((await integrate("fresh-integrate")).task.workflowStatus, "testing");
  assert.equal(await git(f.primary, "show", "dev:upstream.txt"), "published work");
  assert.equal(await git(f.primary, "show", "dev:task.txt"), "task work");
});

// A successful Await already carries its prepared candidate: the accepted
// result is composed into PreRelease before the lifecycle CAS.
async function acceptAndPrepare(fixture, task, operationId) {
  const response = await fixture.lifecycle.updateWorkflowStatus({
    taskId: task.id, status: "awaiting_implementation", operationId,
  });
  assert.equal(response.releaseCandidate.status, "prepared");
  const prepared = await fixture.releasePreflight.prepareAwaitSet({ workspaceId: fixture.workspace.id });
  return { response, prepared, candidate: prepared.releaseCandidates[0] };
}

test("PreRelease maintenance CLI uses the selected Workspace directory outside the global project list", async t => {
  const f = await fixture(t, { maintenance: true });
  await writeFile(path.join(f.root, "config.json"), JSON.stringify({ projectRoot: f.root }));
  const foreignWorkspace = await f.catalogStore.runMutation(() => f.catalogStore.createWorkspace({
    name: "Other", settings: { workingDirectory: f.root, releaseWorkflowEnabled: true },
  }));
  const input = {
    runtimeRoot: f.root, projectRoot: f.primary, workspaceId: f.workspace.id, requestId: "workspace-project",
  };
  const runMaintenance = async (action, changes = {}) => {
    const pending = exec(process.execPath, ["runtime-maintenance.mjs", action], {
      cwd: new URL("../../", import.meta.url), windowsHide: true,
    });
    pending.child.stdin.end(JSON.stringify({ ...input, ...changes }));
    return JSON.parse((await pending).stdout);
  };
  const migrate = "prerelease-worktree-migrate";
  const buildPin = "prerelease-build-pin";
  const preview = await runMaintenance(migrate);
  assert.equal(preview.phase, "preview");
  assert.equal(preview.plan.head, await git(f.primary, "rev-parse", "HEAD"));
  const pin = { commit: preview.plan.head, tree: preview.plan.tree };
  for (const [action, args] of [[migrate, { expectedDigest: preview.digest }], [buildPin, pin]]) {
    await assert.rejects(runMaintenance(action, { ...args, projectRoot: f.root }), /release-enabled Workspace for this project/u);
    await assert.rejects(runMaintenance(action, { ...args, workspaceId: foreignWorkspace.id }), /release-enabled Workspace for this project/u);
  }
  await assert.rejects(git(f.primary, "rev-parse", "--verify", "refs/heads/PreRelease"));
  assert.equal((await runMaintenance(migrate, { expectedDigest: preview.digest })).phase, "succeeded");
  const build = await runMaintenance(buildPin, pin);
  assert.equal(await git(build.releaseRoot, "rev-parse", "HEAD"), pin.commit);
  assert.equal(await git(build.releaseRoot, "rev-parse", "HEAD^{tree}"), pin.tree);
});

test("PreRelease migration preserves its actual history and ordinary Accept, with a pinned build and separate dev", async t => {
  const f = await fixture(t, { maintenance: true, isolatePublication: true });
  const publishedFile = publicationStateFile(f.environment);
  await mkdir(path.dirname(publishedFile), { recursive: true });
  await writeFile(publishedFile, JSON.stringify({ ...f.publication, generationId: "build-pin-fixture" }), { flag: "wx" });
  const first = await f.testedTask("First", "first.txt", "selected first\n");
  await f.lifecycle.updateWorkflowStatus({
    taskId: first.id, status: "awaiting_implementation", operationId: "legacy-first",
  });
  const legacy = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  await writeFile(path.join(legacy.releaseRoot, "candidate-build.mjs"),
    "import { readFileSync } from 'node:fs'; import { execFileSync } from 'node:child_process';\n"
    + "process.stdout.write(JSON.stringify({ commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), first: readFileSync('first.txt', 'utf8') }));\n");
  await commit(legacy.releaseRoot, "Manual PreRelease build input");
  const second = await f.testedTask("Second", "second.txt", "selected second\n");
  const main = await git(f.primary, "rev-parse", "HEAD");
  const dev = await git(f.primary, "rev-parse", "dev");
  await writeFile(path.join(f.primary, "app.txt"), "participant edit\n");
  await writeFile(path.join(f.primary, "personal.txt"), "untracked data\n");
  await git(f.primary, "add", "app.txt");
  const primaryIndex = await readFile(path.join(f.primary, ".git", "index"));
  const historicalCheckpoint = await readFile(legacy.checkpointFile);
  const historicalManifest = await readFile(legacy.manifestFile);
  const legacyStatus = await git(legacy.releaseRoot, "status", "--porcelain");
  const input = { runtimeRoot: f.root, projectRoot: f.primary, workspaceId: f.workspace.id, requestId: "pre-release-worktree-original" };
  const migrate = args => runtimeMaintenance("prerelease-worktree-migrate", { ...input, ...args });
  const pinBuild = args => runtimeMaintenance("prerelease-build-pin", { ...input, ...args });
  await assert.rejects(migrate({ workspaceId: "other-workspace" }), /release-enabled Workspace/u);
  await git(legacy.releaseRoot, "rm", "first.txt");
  await commit(legacy.releaseRoot, "Remove an accepted path in the fixture");
  const blocked = await migrate();
  assert.equal(blocked.selectedContent.status, "blocked");
  assert.deepEqual(blocked.selectedContent.missingPaths, ["first.txt"]);
  await assert.rejects(migrate({ expectedDigest: blocked.digest }), { code: "RELEASE_SELECTED_CONTENT_MISSING" });
  await assert.rejects(git(f.primary, "rev-parse", "--verify", "refs/heads/PreRelease"));
  await writeFile(path.join(legacy.releaseRoot, "first.txt"), "selected first\n");
  await commit(legacy.releaseRoot, "Restore the accepted bytes in the fixture");
  const original = await git(legacy.releaseRoot, "rev-parse", "HEAD");
  const originalTree = await git(legacy.releaseRoot, "rev-parse", "HEAD^{tree}");
  const preview = await migrate();
  assert.equal(preview.plan.head, original);
  assert.equal(preview.plan.preparedHead, legacy.preReleaseHead);
  assert.equal(preview.plan.tree, originalTree);
  assert.equal(preview.phase, "preview");
  assert.deepEqual(preview.selectedContent, { status: "verified" });
  await assert.rejects(git(f.primary, "rev-parse", "--verify", "refs/heads/PreRelease"));
  // Changing the preview boundary cannot silently become the confirmed migration.
  await writeFile(path.join(f.primary, "personal.txt"), "new untracked data\n");
  await assert.rejects(migrate({ expectedDigest: preview.digest }),
    /changed after preview/u);
  await assert.rejects(git(f.primary, "rev-parse", "--verify", "refs/heads/PreRelease"));
  await writeFile(path.join(f.primary, "personal.txt"), "untracked data\n");
  const migration = await migrate({ expectedDigest: preview.digest });
  assert.equal(migration.phase, "succeeded");
  const shared = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  assert.equal(shared.preReleaseHead, original);
  const common = cwd => git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
  assert.equal(await common(shared.releaseRoot), await common(f.primary));
  assert.notEqual(await common(legacy.releaseRoot), await common(f.primary));
  const archive = shared.manifestFile + ".archived";
  await rename(shared.manifestFile, archive);
  let pin;
  try {
    await assert.rejects(pinBuild({ commit: original, tree: "a".repeat(40) }),
      /exact clean PreRelease checkout/u);
    pin = await pinBuild({ commit: original, tree: originalTree });
  } finally {
    await rename(archive, shared.manifestFile);
  }
  assert.equal(await common(pin.releaseRoot), await common(f.primary));
  assert.deepEqual(JSON.parse((await exec(process.execPath, ["candidate-build.mjs"], { cwd: pin.releaseRoot })).stdout),
    { commit: original, first: "selected first\n" });
  await assert.rejects(pinBuild({ commit: original, tree: "a".repeat(40) }),
    /changed/u);
  await f.lifecycle.updateWorkflowStatus({ taskId: second.id, status: "awaiting_implementation", operationId: "shared-second" });
  const appended = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  assert.equal(appended.manifest.taskIds.length, 2);
  assert.equal(await git(appended.releaseRoot, "rev-parse", "HEAD^1"), original);
  assert.equal(await git(appended.releaseRoot, "show", "HEAD:second.txt"), "selected second");
  assert.equal(await git(appended.releaseRoot, "show", "HEAD:first.txt"), "selected first");
  assert.deepEqual(await pinBuild({ commit: original, tree: originalTree }), pin);
  assert.equal(await git(pin.releaseRoot, "rev-parse", "HEAD"), original);
  assert.equal(await git(pin.releaseRoot, "rev-parse", pin.retainedRef), original);
  await assert.rejects(git(pin.releaseRoot, "show", "HEAD:second.txt"));
  assert.deepEqual(await migrate({ expectedDigest: preview.digest }), migration);
  assert.equal(await git(legacy.releaseRoot, "rev-parse", "HEAD"), original);
  assert.equal(await git(legacy.releaseRoot, "status", "--porcelain"), legacyStatus);
  assert.deepEqual(await readFile(legacy.checkpointFile), historicalCheckpoint);
  assert.deepEqual(await readFile(legacy.manifestFile), historicalManifest);
  assert.equal(await git(f.primary, "rev-parse", "HEAD"), main);
  assert.equal(await git(f.primary, "rev-parse", "dev"), dev);
  assert.deepEqual(await readFile(path.join(f.primary, ".git", "index")), primaryIndex);
  assert.equal(await readFile(path.join(f.primary, "app.txt"), "utf8"), "participant edit\n");
  assert.equal(await readFile(path.join(f.primary, "personal.txt"), "utf8"), "untracked data\n");
  const publication = () => readManualPublishedRepository({ dataDir: path.join(f.root, "data"),
    repositoryRoot: f.primary, revision: original,
    gitAt: async (cwd, args, { acceptableExitCodes = [] } = {}) => {
      try { return await git(cwd, ...args); }
      catch (error) { if (acceptableExitCodes.includes(error.code)) return error.stdout.trim(); throw error; }
    } });
  await assert.rejects(publication(), /pinned revision/u);
  // Simulate the separately authorized exact publication on the local fixture remote.
  await git(pin.releaseRoot, "push", "origin", `${original}:refs/heads/main`);
  await assert.rejects(publication(), /pinned revision/u);
  await git(f.primary, "merge", "--ff-only", original);
  assert.equal((await publication()).root, pin.releaseRoot);
});

test("PreRelease can start without a clone and issues conflicts in the shared Git repository", async t => {
  const f = await fixture(t, { maintenance: true });
  const main = await git(f.primary, "rev-parse", "HEAD");
  const input = { runtimeRoot: f.root, projectRoot: f.primary, workspaceId: f.workspace.id, requestId: "start-shared-pre-release" };
  const migrate = args => runtimeMaintenance("prerelease-worktree-migrate", { ...input, ...args });
  const preview = await migrate();
  assert.equal(preview.plan.head, main);
  assert.equal(preview.plan.sourceRoot, null);
  assert.deepEqual(preview.plan.awaitResults, []);
  const migrationFile = path.join(path.dirname(preview.plan.releaseRoot), "migration.json");
  await mkdir(path.dirname(migrationFile), { recursive: true });
  // Persist the original boundary as if activation had stopped after allocating
  // its linked checkout. The next invocation must reuse that exact worktree.
  await writeFile(migrationFile, JSON.stringify({ phase: "requested", plan: preview.plan, digest: preview.digest }));
  await git(f.primary, "worktree", "add", "--detach", "--lock", "--reason", `Agent Hub PreRelease ${preview.digest}`,
    preview.plan.releaseRoot, main);
  await assert.rejects(f.releaseGitWorkspaces.frozenCandidate(f.primary), /original PreRelease worktree migration/u);
  const checkoutIdentity = await git(preview.plan.releaseRoot, "rev-parse", "--absolute-git-dir");
  const migrated = await migrate({ expectedDigest: preview.digest });
  assert.equal(migrated.phase, "succeeded");
  const shared = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  assert.equal(await git(shared.releaseRoot, "rev-parse", "--absolute-git-dir"), checkoutIdentity);
  await assert.rejects(f.releaseGitWorkspaces.prepareCandidate({
    projectRoot: f.primary, workspaceId: "another-workspace", planRevision: "foreign", approvedBaseCommit: main,
  }), /belongs to another Workspace/u);
  await assert.rejects(readFile(path.join(path.dirname(path.dirname(shared.releaseRoot)), "repository", ".git")),
    { code: "ENOENT" });
  const task = await f.testedTask("Conflict", "app.txt", "from checked Task\n");
  await writeFile(path.join(shared.releaseRoot, "app.txt"), "from current PreRelease\n");
  await commit(shared.releaseRoot, "Independent PreRelease amendment");
  const prior = await git(shared.releaseRoot, "rev-parse", "HEAD");
  const checkpoint = await readFile(shared.checkpointFile);
  await assert.rejects(f.lifecycle.updateWorkflowStatus({ taskId: task.id, status: "awaiting_implementation",
    operationId: "shared-conflict" }), error => error.cause?.code === "RELEASE_NATIVE_MERGE_CONFLICT");
  assert.equal(f.store.list().find(item => item.id === task.id).workflowStatus, "testing");
  assert.equal(await git(shared.releaseRoot, "rev-parse", "refs/heads/PreRelease"), prior);
  assert.deepEqual(await readFile(shared.checkpointFile), checkpoint);
  const taskRoot = path.join(f.root, "data", "task-worktrees", task.id);
  const staging = path.join(taskRoot, "accept", taskRepositoryKey(f.primary));
  const [capture] = await readdir(staging);
  const conflictRoot = path.join(staging, capture, "repository");
  const emptyLegacy = path.join(path.dirname(shared.releaseRoot), "native-merges", capture);
  await mkdir(emptyLegacy, { recursive: true });
  await assert.rejects(f.lifecycle.updateWorkflowStatus({ taskId: task.id, status: "awaiting_implementation",
    operationId: "shared-conflict-with-empty-legacy" }), error =>
    error.cause?.code === "RELEASE_NATIVE_MERGE_CONFLICT" && error.cause.conflictRoot === conflictRoot);
  await assert.rejects(lstat(path.join(emptyLegacy, "merge.json")), { code: "ENOENT" });
  assert.equal(await git(conflictRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    await git(f.primary, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  assert.match(await git(conflictRoot, "ls-files", "-u", "--", "app.txt"), /app\.txt/u);
  const [worktree] = await f.taskGitWorkspaces.describe(task.id);
  const branch = worktree.branch;
  const conflictGitDir = await git(conflictRoot, "rev-parse", "--absolute-git-dir");
  const dev = await git(f.primary, "rev-parse", "refs/heads/dev");
  const artifact = path.join(f.root, "data", "task-artifacts", task.id, "measurement");
  await mkdir(artifact, { recursive: true });
  await writeFile(path.join(artifact, "README.md"), "Measurements kept for the release report.\n");
  await writeFile(path.join(artifact, "timing.txt"), "42 ms\n");
  await writeFile(path.join(worktree.projectRoot, "WIP", "temporary.txt"), "scratch\n");
  assert.equal(await git(worktree.projectRoot, "status", "--porcelain", "--untracked-files=all"), "");
  await writeFile(path.join(worktree.projectRoot, "app.txt"), "uncommitted source\n");
  await writeFile(path.join(taskRoot, "extra.tmp"), "task-local file\n");
  const close = () => f.lifecycle.complete({ taskId: task.id, operationId: "close-owned-conflict", completionMode: "close" });
  const closed = await close();
  assert.equal(closed.status, "done");
  assert.deepEqual(await close(), closed);
  assert.equal(f.taskBoard.lifecycleTransition("shared-conflict").phase, "failed");
  await assert.rejects(lstat(taskRoot), { code: "ENOENT" });
  await assert.rejects(lstat(conflictGitDir), { code: "ENOENT" });
  assert.doesNotMatch(await git(f.primary, "worktree", "list", "--porcelain"), new RegExp(task.id, "u"));
  await assert.rejects(git(f.primary, "show-ref", "--verify", "refs/heads/" + branch));
  assert.equal(await git(f.primary, "rev-parse", "refs/heads/dev"), dev);
  assert.equal(await git(shared.releaseRoot, "rev-parse", "refs/heads/PreRelease"), prior);
  assert.equal(await readFile(path.join(artifact, "timing.txt"), "utf8"), "42 ms\n");
  assert.match(await readFile(path.join(artifact, "README.md"), "utf8"), /release report/u);
  assert.equal(f.taskBoard.task(task.id).text, task.text);
});


test("ordinary Close removes its shared Accept worktrees and resumes the same original", async t => {
  const f = await fixture(t, { maintenance: true });
  const primary = await realpath(f.primary);
  const base = await git(primary, "rev-parse", "HEAD");
  const shared = path.join(f.root, "data", "release-repositories", taskRepositoryKey(primary), "common");
  const release = path.join(shared, "repository");
  const commonDir = await git(primary, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const plan = { kind: RELEASE_WORKTREE_KIND, workspaceId: f.workspace.id, primaryRoot: primary,
    primaryGitCommonDir: commonDir, releaseRoot: release };
  const digest = migrationDigest(plan);
  await mkdir(shared, { recursive: true });
  await writeFile(path.join(shared, "migration.json"), JSON.stringify({ phase: "succeeded", plan, digest }));
  await git(primary, "worktree", "add", "--lock", "--reason", "Agent Hub PreRelease " + digest, "-b", "PreRelease", release, base);
  const releaseGitDir = await git(release, "rev-parse", "--absolute-git-dir");
  await writeFile(path.join(releaseGitDir, "agent-hub-release-worktree.json"), JSON.stringify({
    schemaVersion: 1, kind: RELEASE_WORKTREE_KIND, migrationDigest: digest, primaryRoot: primary,
    releaseRoot: release, releaseGitDir, primaryGitCommonDir: commonDir, releaseGitCommonDir: commonDir,
  }));

  const task = f.store.create({ text: "Close completed work", bucket: "workspace", workspaceId: f.workspace.id });
  const foreign = f.store.create({ text: "Keep foreign work", bucket: "workspace", workspaceId: f.workspace.id });
  const capture = async (label, owner = task, { conflict = false, provisioning = false, change = null, standalone = false } = {}) => {
    const identity = { policy: "main-selected-git-merge-v1", workspaceId: f.workspace.id,
      planRevision: label, baseCommit: base, tasks: [{ taskId: owner.id, taskRevision: owner.revision,
        baseCommit: base, resultCommit: base }],
      ...(standalone ? {} : { commonGitAppend: { before: base, taskId: owner.id, previousHead: base } }) };
    const id = createHash("sha256").update(JSON.stringify(identity, null, 2) + "\n").digest("hex").slice(0, 24);
    const parent = path.join(standalone ? path.dirname(shared) : shared, "native-merges", id);
    const repository = path.join(parent, "repository");
    await mkdir(parent, { recursive: true });
    const reason = "Agent Hub PreRelease conflict " + taskGitIdentityHash(identity);
    if (standalone) await git(primary, "clone", "--no-local", "--no-hardlinks", primary, repository);
    else await git(primary, "worktree", "add", "--detach", "--lock", "--reason", reason, repository, base);
    if (change) await change(repository);
    const head = await git(repository, "rev-parse", "HEAD");
    const gitDir = await git(repository, "rev-parse", "--absolute-git-dir");
    const journal = path.join(parent, "merge.json");
    await writeFile(journal, JSON.stringify({
      version: 1, identity, next: conflict ? 0 : 1, head, merging: conflict,
      conflict: conflict ? { paths: ["app.txt"] } : null,
      merges: conflict ? [] : [{ taskId: owner.id, resultCommit: base, commit: head, resolved: true }],
      ...(provisioning ? { provisioningObjects: true } : { objectStorage: { kind: RELEASE_WORKTREE_KIND, gitDir } }),
    }));
    return { repository, gitDir, journal };
  };
  const installed = path.join(f.root, "releases", "fixture");
  await mkdir(installed, { recursive: true });
  await writeFile(path.join(f.root, "current.json"), JSON.stringify({ current: "fixture" }));
  await writeFile(path.join(installed, "runtime-manifest.json"), JSON.stringify({ releaseId: "fixture", sourceRoot: primary, files: [] }));
  const complete = await capture("retired");
  const unfinished = await capture("unfinished", task, { conflict: true, change: async root => {
    await writeFile(path.join(root, "app.txt"), "first conflict side");
    await commit(root, "First conflict side");
    const side = await git(root, "rev-parse", "HEAD");
    await git(root, "checkout", "--detach", base);
    await writeFile(path.join(root, "app.txt"), "second conflict side");
    await commit(root, "Second conflict side");
    await assert.rejects(git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-edit", side));
    assert.match(await git(root, "ls-files", "-u", "--", "app.txt"), /app\.txt/u);
  } });
  const provisioning = await capture("provisioning", task, { provisioning: true });
  const unique = await capture("unique", task, { change: async root => {
    await writeFile(path.join(root, "app.txt"), "unique commit");
    await commit(root, "Unpublished resolution");
  } });
  const borrowed = await capture("borrowed", task, {
    change: root => git(root, "update-ref", "refs/worktree/keep", base),
  });
  const concealed = [];
  for (const [flag, indexTag] of [["assume-unchanged", "h"], ["skip-worktree", "S"]]) {
    const bytes = Buffer.from("unique " + flag + "\n");
    const worktree = await capture(flag, task, { change: async root => {
      await writeFile(path.join(root, "app.txt"), bytes);
      await git(root, "update-index", "--" + flag, "--", "app.txt");
      assert.equal(await git(root, "ls-files", "-v", "--", "app.txt"), indexTag + " app.txt");
      assert.equal(await git(root, "status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching"), "");
    } });
    concealed.push(worktree);
  }
  const other = await capture("foreign", foreign);
  const standalone = await capture("legacy-standalone", task, { conflict: true, standalone: true,
    change: root => writeFile(path.join(root, "app.txt"), "old uncommitted work\n") });
  const owned = [complete, unfinished, provisioning, unique, borrowed, standalone, ...concealed];
  const captures = [...owned, other];
  const journals = await Promise.all(captures.map(item => readFile(item.journal)));
  const truncated = Buffer.from('{"version":1,"identity":');
  await writeFile(other.journal, truncated);
  const primaryIndex = await readFile(path.join(primary, ".git", "index"));
  const sharedRef = await git(release, "rev-parse", "refs/heads/PreRelease");

  const finalize = f.taskBoard.finalizeCleanupTransition.bind(f.taskBoard);
  let firstOutcome;
  f.taskBoard.finalizeCleanupTransition = (operationId, options) => {
    firstOutcome = options.receiptEvidence?.releaseCopies;
    throw new Error("Injected lost Close before finalization");
  };
  const close = () => f.lifecycle.complete({ taskId: task.id, operationId: "close-native-capture", completionMode: "close" });
  await assert.rejects(close(), /Injected lost Close before finalization/u);
  for (const item of owned) {
    await assert.rejects(lstat(item.repository), { code: "ENOENT" }, JSON.stringify(firstOutcome));
    await assert.rejects(lstat(item.gitDir), { code: "ENOENT" });
  }
  assert.equal(firstOutcome.filter(item => item.status === "removed").length, owned.length);
  assert.equal((await lstat(other.repository)).isDirectory(), true);

  f.taskBoard.finalizeCleanupTransition = finalize;
  const closed = await close();
  assert.equal(closed.status, "done");
  const outcome = f.taskBoard.lifecycleOutcome("close-native-capture");
  assert.equal(outcome.result.evidence.releaseCopies.filter(item => item.status === "already-removed").length, owned.length);
  assert.deepEqual(await close(), closed);

  assert.deepEqual(await readFile(other.journal), truncated);
  assert.equal((await lstat(other.gitDir)).isDirectory(), true);
  await writeFile(other.journal, journals.at(-1));
  const releaseLease = path.join(f.root, "data", "locks", "release-git-" + taskRepositoryKey(primary));
  const closeForeign = () => f.lifecycle.complete({ taskId: foreign.id, operationId: "close-busy-release", completionMode: "close" });
  await withInterprocessLocks([releaseLease], async () => {
    await assert.rejects(closeForeign(), /timeout|timed out/u);
    assert.equal(f.taskBoard.task(foreign.id).status, foreign.status);
    assert.equal((await lstat(other.repository)).isDirectory(), true);
  });
  const begin = f.taskBoard.beginLifecycleTransition.bind(f.taskBoard);
  f.taskBoard.beginLifecycleTransition = async args => {
    const admitted = await begin(args);
    await writeFile(other.journal, truncated);
    return admitted;
  };
  await assert.rejects(closeForeign(), SyntaxError);
  assert.equal(f.taskBoard.lifecycleTransition("close-busy-release").phase, "cleanup");
  assert.equal((await lstat(other.repository)).isDirectory(), true);
  await writeFile(other.journal, journals.at(-1));
  f.taskBoard.beginLifecycleTransition = begin;
  assert.equal((await closeForeign()).status, "done");
  await assert.rejects(lstat(other.repository), { code: "ENOENT" });
  assert.deepEqual(await Promise.all(captures.map(item => readFile(item.journal))), journals);
  assert.deepEqual(await readFile(path.join(primary, ".git", "index")), primaryIndex);
  assert.equal(await git(release, "rev-parse", "refs/heads/PreRelease"), sharedRef);
  assert.equal((await lstat(release)).isDirectory(), true);
});

test("PreRelease migration refuses an absent or incomplete legacy candidate for the current Await set", async t => {
  const f = await fixture(t, { maintenance: true });
  const main = await git(f.primary, "rev-parse", "HEAD");
  await f.releaseGitWorkspaces.prepareCandidate({
    projectRoot: f.primary, workspaceId: f.workspace.id, planRevision: "empty", approvedBaseCommit: main,
  });
  const empty = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  const emptyCheckpoint = await readFile(empty.checkpointFile);
  const task = await f.testedTask("First", "first.txt", "accepted\n");
  await f.lifecycle.updateWorkflowStatus({ taskId: task.id, status: "awaiting_implementation", operationId: "accept-first" });
  const legacy = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  assert.equal(await git(legacy.releaseRoot, "show", "HEAD:first.txt"), "accepted");
  const checkpoint = await readFile(legacy.checkpointFile);
  const input = { runtimeRoot: f.root, projectRoot: f.primary, workspaceId: f.workspace.id, requestId: "migrate-current-await" };
  const migrate = args => runtimeMaintenance("prerelease-worktree-migrate", { ...input, ...args });
  const preview = await migrate();
  const legacyRoot = path.dirname(legacy.releaseRoot);
  const saved = path.join(f.root, "retained-fixture");
  const refs = await git(f.primary, "for-each-ref");
  const migrationFile = path.join(path.dirname(preview.plan.releaseRoot), "migration.json");
  const assertNoCutover = async () => {
    assert.equal(await git(f.primary, "for-each-ref"), refs);
    await assert.rejects(readFile(migrationFile), { code: "ENOENT" });
    assert.equal(f.taskBoard.task(task.id).workflowStatus, "awaiting_implementation");
  };
  await t.test("missing legacy does not authorize an empty bootstrap", async () => {
    await rename(legacyRoot, saved);
    try {
      await assert.rejects(migrate(), /Legacy PreRelease is required for the current Await set/u);
      await assert.rejects(migrate({ expectedDigest: preview.digest }), /Legacy PreRelease is required for the current Await set/u);
      await assertNoCutover();
    } finally { await rename(saved, legacyRoot); }
  });
  await t.test("complete historical digest cannot authorize an incomplete manifest", async () => {
    await writeFile(legacy.checkpointFile, emptyCheckpoint);
    try {
      await assert.rejects(migrate(), /Legacy PreRelease manifest differs from the current Await set/u);
      await assert.rejects(migrate({ expectedDigest: preview.digest }), /Legacy PreRelease manifest differs from the current Await set/u);
      await assertNoCutover();
    } finally { await writeFile(legacy.checkpointFile, checkpoint); }
  });
});

test("Await refuses a missing native runtime import before promotion and accepts its reviewed private amendment", async t => {
  const timings = [];
  const f = await fixture(t, { recordTiming: event => timings.push(event) });
  const relative = "AgentHub/src/direct-gateway-handoff.mjs";
  const helper = "export const handoff = () => 'exact selected helper';\n";
  await mkdir(path.join(f.primary, "AgentHub/src"));
  await writeFile(path.join(f.primary, relative), helper);
  await writeFile(path.join(f.primary, "AgentHub/src/gateway.mjs"), "export const before = true;\n");
  await commit(f.primary, "original runtime helper");
  const original = await git(f.primary, "rev-parse", "HEAD");
  await git(f.primary, "push", "origin", "main");
  f.publication.repositories[0].revision = original;
  const lastGood = await f.releaseGitWorkspaces.prepareCandidate({
    projectRoot: f.primary, workspaceId: f.workspace.id, planRevision: "last-good",
    approvedBaseCommit: original, frozenTasks: [],
  });
  const checkpointFile = path.join(path.dirname(lastGood.releaseRoot), "checkpoint.json");
  const checkpointBefore = await readFile(checkpointFile);
  const task = await f.testedTask("Gateway", "AgentHub/src/gateway.mjs",
    "import { handoff } from './direct-gateway-handoff.mjs';\nexport const gateway = handoff;\n");
  const taskBefore = f.taskBoard.task(task.id);
  const selected = taskBefore.gitReferences[0].resultCommit;
  // The selected result retains this helper unchanged from its historical base;
  // the newer runtime base deleted it. Git's automatic merge keeps that deletion.
  await git(f.primary, "rm", relative);
  await commit(f.primary, "installed runtime removed old helper");
  const current = await git(f.primary, "rev-parse", "HEAD");
  await git(f.primary, "push", "origin", "main");
  f.publication.repositories[0].revision = current;
  await f.taskGitWorkspaces.synchronizeMainIntoDev({ projectRoot: f.primary, publishedRevision: current });
  const primaryBefore = await git(f.primary, "status", "--porcelain=v1");
  await assert.rejects(f.lifecycle.updateWorkflowStatus({
    taskId: task.id, status: "awaiting_implementation", operationId: "missing-runtime-import",
  }), error => error.code === "TASK_AWAIT_INTEGRATION_FAILED"
    && /missing relative imports.*gateway\.mjs -> \.\/direct-gateway-handoff\.mjs/u.test(error.message));
  assert.deepEqual(f.taskBoard.task(task.id), taskBefore, "no Task CAS before runtime closure");
  const refusalTiming = timings.find(event => event.operationId === "missing-runtime-import"
    && event.stage === "preparation:runtime-import-closure" && event.phase === "end");
  assert.equal(refusalTiming?.outcome, "error");
  assert.ok(Number.isFinite(refusalTiming.durationMs));
  assert.equal(refusalTiming.taskId, task.id);
  assert.equal(f.taskBoard.lifecycleTransition("missing-runtime-import").phase, "failed");
  assert.deepEqual(await readFile(checkpointFile), checkpointBefore);
  assert.equal(await git(lastGood.releaseRoot, "rev-parse", "HEAD"), lastGood.preReleaseHead);
  assert.equal(await git(lastGood.releaseRoot, "rev-parse", "refs/heads/PreRelease"), lastGood.preReleaseHead);
  const nativeRoot = path.join(f.root, "data", "task-worktrees", task.id, "accept", taskRepositoryKey(f.primary));
  let capture;
  for (const name of await readdir(nativeRoot)) {
    const folder = path.join(nativeRoot, name);
    const state = JSON.parse(await readFile(path.join(folder, "merge.json"), "utf8"));
    if (state.identity.tasks.some(entry => entry.taskId === task.id)) capture = { folder, state };
  }
  assert.ok(capture, "the issued private capture is retained");
  assert.equal(capture.state.next, 1);
  assert.equal(capture.state.conflict, null);
  const repository = path.join(capture.folder, "repository");
  const automatic = capture.state.head;
  assert.equal(await git(repository, "rev-parse", "HEAD"), automatic);
  assert.equal(await git(repository, "status", "--porcelain=v1"), "");
  await assert.rejects(readFile(path.join(repository, relative)), /ENOENT/u);
  assert.equal(await git(repository, "show", `${selected}:${relative}`), helper.trim());
  const oldJournal = await readFile(path.join(capture.folder, "merge.json"));
  // A normal amended merge, not a journal edit or altered selected Task result.
  await writeFile(path.join(repository, relative), helper);
  await git(repository, "add", relative);
  await git(repository, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "--amend", "--no-edit");
  const amended = await git(repository, "rev-parse", "HEAD");
  const tree = await git(repository, "rev-parse", "HEAD^{tree}");
  const automaticTree = await git(repository, "rev-parse", `${automatic}^{tree}`);
  const diff = (await exec("git", ["diff", "--binary", "--full-index", "--no-renames", automaticTree, tree],
    { cwd: repository, windowsHide: true, encoding: "buffer" })).stdout;
  const accepted = await f.lifecycle.updateWorkflowStatus({ taskId: task.id,
    status: "awaiting_implementation", operationId: "owned-runtime-amendment" });
  assert.equal(accepted.task.workflowStatus, "awaiting_implementation");
  assert.equal(await git(lastGood.releaseRoot, "rev-parse", "refs/heads/PreRelease"), amended);
  assert.equal(await git(lastGood.releaseRoot, "show", `HEAD:${relative}`), helper.trim());
  const finalState = JSON.parse(await readFile(path.join(capture.folder, "merge.json"), "utf8"));
  assert.equal(finalState.head, amended);
  assert.equal(finalState.merges[0].resolution.binding.commit, amended);
  const checkpointAfter = await readFile(checkpointFile);
  const journalAfter = await readFile(path.join(capture.folder, "merge.json"));
  const reflogAfter = await git(repository, "reflog", "--format=%H %gs");
  const terminal = f.taskBoard.lifecycleOutcome("owned-runtime-amendment");
  assert.equal(terminal.taskId, task.id);
  assert.equal(terminal.result.task.workflowStatus, "awaiting_implementation");
  // This lower-level public lifecycle service refuses a terminal mutation;
  // the existing command/receipt owner supplies original-request readback.
  await assert.rejects(f.lifecycle.updateWorkflowStatus({ taskId: task.id, status: "awaiting_implementation",
    operationId: "owned-runtime-amendment" }), { code: "TASK_LIFECYCLE_BEGIN_REJECTED" });
  assert.deepEqual(f.taskBoard.lifecycleOutcome("owned-runtime-amendment"), terminal);
  assert.deepEqual(await readFile(checkpointFile), checkpointAfter);
  assert.deepEqual(await readFile(path.join(capture.folder, "merge.json")), journalAfter);
  assert.equal(await git(repository, "reflog", "--format=%H %gs"), reflogAfter);
  assert.equal(await git(f.primary, "rev-parse", "HEAD"), current);
  assert.equal(await git(f.primary, "status", "--porcelain=v1"), primaryBefore);
});





// Await, return and re-acceptance exercise finite Git/SQLite transitions. Await
// their assertions and cleanup instead of cancelling the scenario by wall time.
test("ordinary Accept rebuilds a shared PreRelease after an accepted Task returns", async t => {
  const f = await fixture(t, { maintenance: true });
  await writeFile(path.join(f.primary, "CHANGELOG.md"), "Published release notes\n");
  await commit(f.primary, "Publish release notes");
  await git(f.primary, "push", "origin", "main");
  const published = await git(f.primary, "rev-parse", "main");
  f.publication.repositories[0].revision = published;
  const environment = { ...process.env, LOCALAPPDATA: path.join(f.root, "local-app-data") };
  const publicationFile = reviewedPublicationState.publicationStateFile(environment);
  await mkdir(path.dirname(publicationFile), { recursive: true });
  await writeFile(publicationFile, JSON.stringify({ ...f.publication, generationId: "reviewed-rebuild-fixture" }), { flag: "wx" });
  const owner = new TaskIntegrationGitService({ dataDir: path.join(f.root, "data"), environment });
  f.releasePreflight.releaseGitWorkspaces = owner;
  const accept = (task, operationId) => f.lifecycle.updateWorkflowStatus({
    taskId: task.id, status: "awaiting_implementation", operationId,
  });

  const early = await f.testedTask("Early retained", "early.txt", "early retained\n");
  await accept(early, "accept-early");
  const legacy = await owner.frozenCandidate(f.primary);
  const dev = await f.taskGitWorkspaces.prepareDev(f.primary);
  const incoming = f.store.create({ text: "Older Claim after another Task returns", bucket: "workspace", workspaceId: f.workspace.id });
  const branch = legacyClaimGit.taskBranchName(incoming.id, f.primary, incoming.taskNumber);
  const incomingRoot = path.join(f.root, "legacy-task");
  await git(f.primary, "worktree", "add", "-b", branch, incomingRoot, published);
  const repositoryRoot = await git(f.primary, "rev-parse", "--show-toplevel");
  await git(f.primary, "update-ref", "refs/agent-hub/task-bases/" + incoming.id + "/" + legacyClaimGit.taskRepositoryKey(repositoryRoot), published);
  const updatedMetadata = { name: "agent-hub", version: "2026.9.16" };
  await writeFile(path.join(f.primary, "AgentHub", "package.json"), JSON.stringify(updatedMetadata));
  await writeFile(path.join(f.primary, "AgentHub", "package-lock.json"), JSON.stringify({
    ...updatedMetadata, packages: { "": updatedMetadata },
  }));
  await writeFile(path.join(f.primary, "reviewed-main.txt"), "reviewed main\n");
  await commit(f.primary, "Advance reviewed main without publishing");
  await git(f.primary, "push", "origin", "main");
  const reviewedMain = await git(f.primary, "rev-parse", "main");
  for (const root of [legacy.releaseRoot, dev.projectRoot]) {
    await git(root, "fetch", f.primary, reviewedMain);
    await git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-edit", reviewedMain);
  }
  const migration = {
    projectRoot: f.primary, workspaceId: f.workspace.id, requestId: "rebuild-reviewed-main",
    readAwaitResults: (...args) => f.store.acceptedReleaseResults(...args),
    approvedLocalMainCommit: reviewedMain, approvedOriginMainCommit: reviewedMain,
  };
  const preview = await owner.migratePreReleaseWorktree(migration);
  assert.equal((await owner.migratePreReleaseWorktree({ ...migration, expectedDigest: preview.digest })).phase, "succeeded");
  const retained = await f.testedTask("Retained from reviewed main", "retained.txt", "retained\n");
  const withdrawn = await f.testedTask("Returned for correction", "withdrawn.txt", "withdrawn\n");
  await git(incomingRoot, "merge", "--ff-only", reviewedMain);
  await writeFile(path.join(incomingRoot, "incoming.txt"), "incoming\n");
  await commit(incomingRoot, "Exact result from an older Claim");
  const incomingResultCommit = await git(incomingRoot, "rev-parse", "HEAD");
  const incomingIntegrateId = "test-" + incoming.id;
  const before = await git(dev.projectRoot, "rev-parse", "HEAD");
  await git(dev.projectRoot, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "merge", "--no-ff", "--no-edit", incomingResultCommit);
  const target = await git(dev.projectRoot, "rev-parse", "HEAD");
  const targetTree = await git(dev.projectRoot, "rev-parse", "HEAD^{tree}");
  // This is a legacy Integrate captured before the current Test projection.
  // Seed the original Git and SQLite bindings, then use an ordinary Accept.
  const recordFile = nativeIntegrationRecordFile(path.join(f.root, "data"), incoming.id, f.primary, incomingIntegrateId);
  await mkdir(path.dirname(recordFile), { recursive: true });
  await writeFile(recordFile, JSON.stringify({
    version: 1, kind: "native-task-integration-v1", phase: "prepared", operationId: incomingIntegrateId,
    before, target, targetTree, mainCommit: reviewedMain,
    snapshot: { taskId: incoming.id, repositoryRoot: f.primary, branch, baseCommit: published,
      headCommit: incomingResultCommit },
    nativeHistoryAuthority: { claimBase: published, agreedMainBase: reviewedMain, baseline: null, adoptions: [] },
  }));
  await f.store.beginLifecycleTransition(incoming.id, { operationId: incomingIntegrateId, targetWorkflowStatus: "testing",
    expectedRevision: f.taskBoard.task(incoming.id).revision });
  await f.store.commitWorkflowTransition({ operationId: incomingIntegrateId,
    gitReferences: [{ projectRoot: f.primary, branch, resultCommit: incomingResultCommit }],
    evidence: { outcome: "integrated", resultCommit: incomingResultCommit, devHeadCommit: target,
      response: { gitWorkspace: { branch, headCommit: incomingResultCommit, baseCommit: published },
        gitIntegration: { integrated: true, devHeadCommit: target } } },
  });
  const resultFor = task => f.taskBoard.task(task.id).gitReferences[0].resultCommit;
  const retainedResult = resultFor(retained);
  const incomingResult = resultFor(incoming);
  await accept(retained, "accept-retained");
  await accept(withdrawn, "accept-withdrawn");
  const previous = await owner.frozenCandidate(f.primary);
  const previousCheckpoint = await readFile(previous.checkpointFile);
  const returnResult = await f.lifecycle.updateWorkflowStatus({
    taskId: withdrawn.id, status: "in_progress", operationId: "return-withdrawn",
  });
  assert.equal(returnResult.releaseCandidate.status, "preserved");
  assert.equal(await git(f.primary, "rev-parse", "PreRelease"), previous.preReleaseHead);

  const integrateId = `test-${retained.id}`;
  const receiptQuery = (sql, method, ...args) => {
    const db = new DatabaseSync(f.databaseFile);
    try { return db.prepare(sql)[method](...args); }
    finally { db.close(); }
  };
  const readReceipt = id => receiptQuery("SELECT * FROM hub_task_lifecycle_outcomes WHERE operation_id = ?", "get", id);
  const originalReceipt = readReceipt(incomingIntegrateId);
  assert.equal(JSON.parse(readReceipt(integrateId).result_json).evidence.response.gitWorkspace.baseCommit, reviewedMain);
  assert.equal(JSON.parse(originalReceipt.result_json).evidence.response.gitWorkspace.baseCommit, published);
  const deleteReceipt = () => receiptQuery("DELETE FROM hub_task_lifecycle_outcomes WHERE operation_id = ?", "run", incomingIntegrateId);
  const persistReceipt = payload => receiptQuery(`INSERT OR REPLACE INTO hub_task_lifecycle_outcomes
    (operation_id, task_id, kind, result_json, completed_at_ms) VALUES (?, ?, ?, ?, ?)`,
    "run", incomingIntegrateId, originalReceipt.task_id, originalReceipt.kind, payload, originalReceipt.completed_at_ms);
  const prepare = owner.prepareCandidate.bind(owner);
  for (const [operationId, changeReceipt] of [
    ["rebuild-missing-receipt", deleteReceipt],
    ["rebuild-changed-receipt", () => {
      const altered = JSON.parse(originalReceipt.result_json);
      // The plan still selects the same result and revision.
      altered.evidence.extraFixtureField = true;
      persistReceipt(JSON.stringify(altered));
    }],
  ]) {
    let reachedPromoted = false;
    owner.prepareCandidate = input => prepare({ ...input, commitPrepared: async (...args) => {
      assert.notEqual(args[0].preReleaseHead, previous.preReleaseHead);
      assert.equal(await git(f.primary, "rev-parse", "PreRelease"), args[0].preReleaseHead);
      reachedPromoted = true;
      changeReceipt();
      return input.commitPrepared(...args);
    } });
    try {
      await assert.rejects(accept(incoming, operationId), /Committed Integrate receipt|Original Integrate agreed main evidence changed/u);
      assert.equal(reachedPromoted, true);
      assert.equal(f.taskBoard.task(incoming.id).workflowStatus, "testing");
      assert.equal(f.taskBoard.lifecycleOutcome(operationId), null);
      assert.equal(await git(f.primary, "rev-parse", "PreRelease"), previous.preReleaseHead);
      assert.deepEqual(await readFile(previous.checkpointFile), previousCheckpoint);
    } finally {
      owner.prepareCandidate = prepare;
      persistReceipt(originalReceipt.result_json);
    }
  }

  assert.equal((await accept(incoming, "rebuild-accept")).task.workflowStatus, "awaiting_implementation");
  const candidate = await owner.frozenCandidate(f.primary);
  const manifest = JSON.parse(await readFile(candidate.manifestFile, "utf8"));
  assert.equal(manifest.baseCommit, published);
  assert.equal(manifest.baseProvenance.publishedBaseCommit, published);
  assert.equal(manifest.commonGitAppend, undefined);
  assert.equal(manifest.reviewedRebuild.main, reviewedMain);
  assert.deepEqual(manifest.reviewedRebuild.integrates.map(({ taskId, resultCommit, operationId }) =>
    ({ taskId, resultCommit, operationId })), [{ taskId: incoming.id, resultCommit: incomingResult, operationId: incomingIntegrateId }]);
  assert.equal(manifest.tasks.find(task => task.taskId === incoming.id).baseCommit, published);
  assert.deepEqual(new Map(manifest.tasks.map(task => [task.taskId, task.resultCommit])), new Map([
    [early.id, resultFor(early)], [retained.id, retainedResult], [incoming.id, incomingResult],
  ]));
  assert.equal(f.taskBoard.task(withdrawn.id).workflowStatus, "in_progress");
  assert.equal(await git(candidate.releaseRoot, "show", "PreRelease:early.txt"), "early retained");
  assert.equal(await git(candidate.releaseRoot, "show", "PreRelease:retained.txt"), "retained");
  assert.equal(await git(candidate.releaseRoot, "show", "PreRelease:incoming.txt"), "incoming");
  await assert.rejects(git(candidate.releaseRoot, "show", "PreRelease:withdrawn.txt"));
  const validation = await owner.validateCandidate({ projectRoot: f.primary, workspaceId: f.workspace.id,
    planRevision: manifest.planRevision, frozenTasks: manifest.tasks, approvedBaseCommit: published,
    baseProvenance: manifest.baseProvenance });
  assert.equal(validation.tree, candidate.tree);
  assert.deepEqual(validation.taskIds, [early.id, retained.id, incoming.id].sort());
  try {
    deleteReceipt();
    await assert.rejects(owner.validateCandidate({ projectRoot: f.primary, workspaceId: f.workspace.id,
      planRevision: manifest.planRevision, frozenTasks: manifest.tasks, approvedBaseCommit: published,
      baseProvenance: manifest.baseProvenance }), /Original Integrate agreed main evidence changed/u);
  } finally { persistReceipt(originalReceipt.result_json); }
});

test("cold PreRelease validation and original Accept use the exact reviewed Integrate", async t => {
  const f = await fixture(t, { maintenance: true });
  await writeFile(path.join(f.primary, "CHANGELOG.md"), "Initial release notes\n");
  await commit(f.primary, "Add release-owned notes to the published fixture");
  await git(f.primary, "push", "origin", "main");
  f.publication.repositories[0].revision = await git(f.primary, "rev-parse", "HEAD");
  const dataDir = path.join(f.root, "data");
  const environment = { ...process.env, LOCALAPPDATA: path.join(f.root, "local-app-data") };
  await reviewedPublicationState.writePublicationState(f.publication, reviewedPublicationState.publicationStateFile(environment));
  const owner = new TaskIntegrationGitService({ dataDir, environment });
  f.releasePreflight.releaseGitWorkspaces = owner;
  const workspaceId = f.workspace.id;
  const baseCommit = f.publication.repositories[0].revision;
  const first = await f.testedTask("First", "first.txt", "already accepted\n");
  await f.lifecycle.updateWorkflowStatus({ taskId: first.id, status: "awaiting_implementation",
    operationId: "reviewed-prefix" });
  const legacy = await owner.frozenCandidate(f.primary);

  const metadata = { name: "agent-hub", version: "2026.9.16" };
  await writeFile(path.join(f.primary, "AgentHub", "package.json"), JSON.stringify(metadata));
  await writeFile(path.join(f.primary, "AgentHub", "package-lock.json"), JSON.stringify({
    ...metadata, packages: { "": metadata },
  }));
  await writeFile(path.join(f.primary, "inherited.txt"), "Inherited from reviewed main\n");
  await commit(f.primary, "Reviewed main updates release metadata");
  const reviewedMain = await git(f.primary, "rev-parse", "HEAD");
  await git(f.primary, "push", "origin", "main");
  await git(legacy.releaseRoot, "fetch", f.primary, reviewedMain);
  await git(legacy.releaseRoot, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "merge", "--no-edit", reviewedMain);
  await git(legacy.releaseRoot, "rm", "inherited.txt");
  await commit(legacy.releaseRoot, "PreRelease intentionally removes an inherited file");
  const migrate = { projectRoot: f.primary, workspaceId, requestId: "reviewed-main-migration",
    readAwaitResults: (...args) => f.store.acceptedReleaseResults(...args),
    approvedLocalMainCommit: reviewedMain, approvedOriginMainCommit: reviewedMain };
  const preview = await owner.migratePreReleaseWorktree(migrate);
  const migration = await owner.migratePreReleaseWorktree({ ...migrate, expectedDigest: preview.digest });
  assert.equal(migration.phase, "succeeded");
  const readAcceptedAwaitOutcome = id => f.taskBoard.lifecycleOutcome(id);
  const prefix = await owner.readConfirmedAwaitPrefix({ projectRoot: f.primary, workspaceId, readAcceptedAwaitOutcome });

  // Model an older Claim whose exact result already carries the later main.
  // Its Integrate merge exists in the common ODB, outside the PreRelease history.
  const taskId = "reviewed-legacy-task", branch = "reviewed-legacy-branch", integrateId = "reviewed-integrate-original";
  const taskRoot = path.join(f.root, "reviewed-task");
  await git(f.primary, "worktree", "add", "--detach", taskRoot, reviewedMain);
  await writeFile(path.join(taskRoot, "reviewed.txt"), "reviewed selected result\n");
  await commit(taskRoot, "Selected changes after reviewed main");
  const resultCommit = await git(taskRoot, "rev-parse", "HEAD");
  const resultTree = await git(taskRoot, "rev-parse", "HEAD^{tree}");
  const dev = await git(f.primary, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit-tree", resultTree, "-p", reviewedMain, "-p", resultCommit, "-m", "Exact Integrate merge");
  await git(f.primary, "update-ref", "refs/heads/dev", dev);
  const recordFile = nativeIntegrationRecordFile(dataDir, taskId, f.primary, integrateId);
  await mkdir(path.dirname(recordFile), { recursive: true });
  await writeFile(recordFile, JSON.stringify({
    version: 1, kind: "native-task-integration-v1", phase: "prepared", operationId: integrateId,
    before: reviewedMain, target: dev, targetTree: resultTree, mainCommit: reviewedMain,
    snapshot: { taskId, repositoryRoot: f.primary, branch, baseCommit, headCommit: resultCommit },
    nativeHistoryAuthority: { claimBase: baseCommit, agreedMainBase: reviewedMain, baseline: null, adoptions: [] },
  }));
  const writeReceipt = (extra = {}) => {
    const db = new DatabaseSync(f.databaseFile);
    try {
      db.prepare(`INSERT OR REPLACE INTO hub_task_lifecycle_outcomes
        (operation_id, task_id, kind, result_json, completed_at_ms) VALUES (?, ?, 'workflow', ?, ?)`)
        .run(integrateId, taskId, JSON.stringify({
          task: { id: taskId, workspaceId, workflowStatus: "testing",
            gitReferences: [{ projectRoot: f.primary, branch, resultCommit }] },
          evidence: { outcome: "integrated", resultCommit, devHeadCommit: dev,
            response: { gitWorkspace: { branch, headCommit: resultCommit, baseCommit },
              gitIntegration: { integrated: true, devHeadCommit: dev } }, ...extra },
        }), 1);
    } finally { db.close(); }
  };
  writeReceipt();
  const request = { projectRoot: f.primary, workspaceId, planRevision: "reviewed-legacy-plan",
    approvedBaseCommit: baseCommit, baseProvenance: prefix.manifest.baseProvenance,
    frozenTasks: [...prefix.tasks, { taskId, taskRevision: 1, baseCommit, resultCommit,
      integrations: [{ commit: dev, parent: reviewedMain, order: 1 }] }] };
  const operation = { awaitOperationId: "reviewed-legacy-original", appendTaskId: taskId, readAcceptedAwaitOutcome };
  let original;
  await assert.rejects(owner.prepareCandidate({ ...request, ...operation,
    confirmedAwaitPrefix: { head: prefix.head, manifestHash: prefix.manifestHash, checkpointHash: prefix.checkpointHash },
    validateBeforeCommit: async () => {},
    commitPrepared(candidate) {
      original = candidate;
      throw Object.assign(new Error("fixture lost the Task CAS response"), { code: "AWAIT_ACCEPTANCE_UNKNOWN" });
    },
  }), { code: "AWAIT_ACCEPTANCE_UNKNOWN" });
  assert.equal(original.manifest.commonGitAppend.reviewedIntegrate.operationId, integrateId);
  assert.equal(original.manifest.commonGitAppend.contentReplayBase, baseCommit);
  assert.equal(original.manifest.commonGitAppend.reviewedHistoryBase, reviewedMain);
  assert.equal(await git(original.releaseRoot, "rev-parse", "HEAD^1"), prefix.head);
  assert.equal(await git(original.releaseRoot, "show", "HEAD:reviewed.txt"), "reviewed selected result");
  await assert.rejects(git(original.releaseRoot, "cat-file", "-e", "HEAD:inherited.txt"));
  await assert.rejects(git(original.releaseRoot, "merge-base", "--is-ancestor", dev, original.preReleaseHead), { code: 1 });
  const checkpointFile = path.join(path.dirname(original.releaseRoot), "checkpoint.json");
  const checkpoint = await readFile(checkpointFile);
  const journalFile = path.join(path.dirname(original.releaseRoot), "native-preparation.json");
  const interruptedJournal = await readFile(journalFile);
  const resume = await owner.readReviewedAwaitContinuation({
    projectRoot: f.primary, workspaceId, operationId: operation.awaitOperationId,
  });
  let commits = 0;
  const continueOriginal = () => owner.prepareCandidate({ ...request, ...operation, reviewedAwaitContinuation: resume,
    commitPrepared: async candidate => {
      await candidate.verifyNativeAwaitAuthority();
      assert.equal(candidate.nativeAwaitProof.operationId, operation.awaitOperationId);
      commits++;
    },
  });
  const validated = await owner.validateCandidate(request);
  assert.equal(validated.tree, original.tree);
  assert.deepEqual(validated.taskIds, [first.id, taskId].sort());
  await git(taskRoot, "checkout", "--detach", original.preReleaseHead);
  await git(taskRoot, "rm", "reviewed.txt");
  await commit(taskRoot, "Remove an actual selected change for the negative control");
  const damagedHead = await git(taskRoot, "rev-parse", "HEAD");
  const damagedTree = await git(taskRoot, "rev-parse", "HEAD^{tree}");
  const gitAt = async (args, { rawOutput = false, acceptableExitCodes = [] } = {}) => {
    try {
      const { stdout } = await exec("git", args, { cwd: taskRoot, encoding: "buffer", windowsHide: true });
      return rawOutput ? stdout : stdout.toString("utf8").trim();
    } catch (error) {
      if (!acceptableExitCodes.includes(error.code)) throw error;
      return rawOutput ? error.stdout : error.stdout.toString("utf8").trim();
    }
  };
  await assert.rejects(assertReviewedNativeContent({ git: gitAt, baseCommit: damagedHead, head: damagedHead,
    tree: damagedTree, tasks: request.frozenTasks.filter(task => task.taskId === taskId),
    merges: [{ taskId, resultCommit, commit: damagedHead, contained: true }],
    identity: { policy: original.manifest.compositionPolicy, commonGitAppend: original.manifest.commonGitAppend },
  }), { code: "RELEASE_SELECTED_CONTENT_MISSING", missingPaths: ["reviewed.txt"] });
  const pool = path.join(dataDir, "native-git-objects", "sha1", "objects.git");
  assert.equal(await git(pool, "cat-file", "-t", original.preReleaseHead), "commit");
  await assert.rejects(git(pool, "cat-file", "-t", dev));
  await assert.rejects(git(pool, "rev-parse", "--verify", migration.retainedRef));
  await git(f.primary, "update-ref", migration.retainedRef, reviewedMain, prefix.head);
  await assert.rejects(owner.validateCandidate(request), /Migrated PreRelease pin changed/u);
  await git(f.primary, "update-ref", migration.retainedRef, prefix.head, reviewedMain);
  writeReceipt({ changed: true });
  await assert.rejects(owner.validateCandidate(request), /Original Integrate agreed main evidence changed/u);
  await assert.rejects(continueOriginal(), { code: "AWAIT_PREPARATION_UNKNOWN" });
  assert.equal(commits, 0);
  assert.deepEqual(await readFile(journalFile), interruptedJournal);
  assert.deepEqual(await readFile(checkpointFile), checkpoint);
  writeReceipt();
  await continueOriginal();
  assert.equal(commits, 1);
  assert.equal(await git(original.releaseRoot, "rev-parse", "refs/heads/PreRelease"), original.preReleaseHead);
  assert.deepEqual(await readFile(checkpointFile), checkpoint);

  await git(taskRoot, "checkout", "--detach", baseCommit);
  await writeFile(path.join(taskRoot, "disjoint.txt"), "Disjoint successor content\n");
  await commit(taskRoot, "A new disjoint Test result");
  const successor = { taskId: "disjoint-successor", taskRevision: 1, baseCommit,
    resultCommit: await git(taskRoot, "rev-parse", "HEAD") };
  assert.ok(Array.isArray(original.manifest.retainedReleasePaths));
  assert.ok(!original.manifest.retainedReleasePaths.includes("disjoint.txt"));
  const readAccepted = id => id === operation.awaitOperationId ? {
    taskId, result: { task: { workflowStatus: "awaiting_implementation" }, evidence: {
      nativeAwaitProof: original.nativeAwaitProof, resultCommit,
    } },
  } : readAcceptedAwaitOutcome(id);
  const finalPrefix = await owner.readConfirmedAwaitPrefix({ projectRoot: f.primary, workspaceId, readAcceptedAwaitOutcome: readAccepted });
  assert.equal(finalPrefix.head, original.preReleaseHead);
  let successorCommits = 0;
  const acceptSuccessor = (label, validateBeforeCommit, beforeTaskCas = async () => {}) => owner.prepareCandidate({
    ...request, planRevision: "disjoint-next-plan", frozenTasks: [...request.frozenTasks, successor],
    awaitOperationId: "disjoint-" + label, appendTaskId: successor.taskId, readAcceptedAwaitOutcome: readAccepted,
    confirmedAwaitPrefix: { head: finalPrefix.head, manifestHash: finalPrefix.manifestHash, checkpointHash: finalPrefix.checkpointHash },
    validateBeforeCommit,
    async commitPrepared(candidate) {
      await beforeTaskCas(candidate);
      assert.equal(typeof candidate.verifyNativeAwaitAuthority, "function");
      await candidate.verifyNativeAwaitAuthority();
      successorCommits++;
    },
  });
  const assertUnchanged = async () => {
    assert.equal(successorCommits, 0);
    assert.equal(await git(original.releaseRoot, "rev-parse", "refs/heads/PreRelease"), original.preReleaseHead);
    assert.deepEqual(await readFile(checkpointFile), checkpoint);
  };
  writeReceipt({ changed: true });
  await assert.rejects(acceptSuccessor("stale", async () => {}), /Original Integrate agreed main evidence changed/u);
  await assertUnchanged();
  writeReceipt();
  let changedAtPromotion = false;
  await assert.rejects(acceptSuccessor("late", async () => {
    changedAtPromotion = true;
    writeReceipt({ changed: true });
  }), /Original Integrate agreed main evidence changed/u);
  assert.ok(changedAtPromotion);
  await assertUnchanged();
  writeReceipt();
  let changedAfterPromotion = false;
  await assert.rejects(acceptSuccessor("terminal", async () => {}, async candidate => {
    assert.notEqual(candidate.preReleaseHead, original.preReleaseHead);
    assert.equal(await git(original.releaseRoot, "rev-parse", "refs/heads/PreRelease"), candidate.preReleaseHead);
    changedAfterPromotion = true;
    writeReceipt({ changed: true });
  }), /Original Integrate agreed main evidence changed/u);
  assert.ok(changedAfterPromotion);
  await assertUnchanged();
  writeReceipt();
  const accepted = await acceptSuccessor("exact", async () => {});
  assert.equal(successorCommits, 1);
  assert.equal(await git(original.releaseRoot, "rev-parse", "refs/heads/PreRelease"), accepted.preReleaseHead);
  assert.equal(await git(original.releaseRoot, "show", "HEAD:disjoint.txt"), "Disjoint successor content");
});

test("disjoint Accept rechecks retained conflict evidence before Task CAS", async t => {
  const f = await fixture(t, { maintenance: true });
  await writeFile(path.join(f.primary, "CHANGELOG.md"), "Published release notes\n");
  await commit(f.primary, "Publish release notes");
  await git(f.primary, "push", "origin", "main");
  f.publication.repositories[0].revision = await git(f.primary, "rev-parse", "main");
  const environment = { ...process.env, LOCALAPPDATA: path.join(f.root, "local-app-data") };
  const publicationFile = reviewedPublicationState.publicationStateFile(environment);
  await mkdir(path.dirname(publicationFile), { recursive: true });
  await writeFile(publicationFile, JSON.stringify({ ...f.publication, generation: "retained-conflict-fixture" }), { flag: "wx" });
  f.releaseGitWorkspaces = new TaskIntegrationGitService({ dataDir: path.join(f.root, "data"), environment,
    readAcceptedAwaitOutcome: id => f.store.lifecycleOutcome(id) });
  f.releasePreflight.releaseGitWorkspaces = f.releaseGitWorkspaces;
  await activateCommonPreRelease(f, "retained-conflict-layout");
  const first = await f.testedTask("First", "first.txt", "first\n");
  const bridge = await f.testedTask("Bridge", "bridge.txt", "bridge\n");
  const next = await f.testedTask("Next", "disjoint.txt", "next\n");
  const accept = (task, operationId) => f.lifecycle.updateWorkflowStatus({
    taskId: task.id, status: "awaiting_implementation", operationId,
  });
  const firstId = "accept-first";
  await accept(first, firstId);
  const original = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  const manifest = JSON.parse(await readFile(original.manifestFile, "utf8"));
  const retained = manifest.merges[0];
  const parents = (await git(f.primary, "show", "-s", "--format=%P", retained.commit)).split(" ");
  assert.equal(parents[1], retained.resultCommit);

  // Seed the durable evidence a rebuild would leave. The successor runs the
  // real Git promotion and Task CAS, independently of the clean-context gate.
  const historyId = "historical-conflict-accept";
  const evidenceDir = path.dirname(original.manifestFile);
  const journalFile = path.join(path.dirname(original.releaseRoot), "native-preparation.json");
  const checkpoint = JSON.parse(await readFile(original.checkpointFile, "utf8"));
  const journal = JSON.parse(await readFile(journalFile, "utf8"));
  const encode = value => JSON.stringify(value, null, 2) + "\n";
  const binding = { ...retained.resolution?.binding, commit: retained.commit, tree: original.tree, parents };
  const history = { ...manifest, merges: [{ ...retained, resolution: { binding } }] };
  const historyHash = createHash("sha256").update(encode(history)).digest("hex");
  await writeFile(path.join(evidenceDir, historyHash + ".json"), encode(history));

  const rebuilt = { ...history, retainedReleasePaths: ["first.txt"],
    acceptedResolutionSource: { requestId: historyId, manifestHash: historyHash,
      head: original.preReleaseHead, tree: original.tree } };
  delete rebuilt.commonGitAppend;
  rebuilt.merges = [{ ...retained, resolution: { binding: { ...binding, acceptedResolution: {
    taskId: first.id, resultCommit: retained.resultCommit, manifestHash: historyHash,
    commit: retained.commit, tree: original.tree, parents,
  } } } }];
  const rebuiltHash = createHash("sha256").update(encode(rebuilt)).digest("hex");
  const rebuiltFile = path.join(evidenceDir, rebuiltHash + ".json");
  await writeFile(rebuiltFile, encode(rebuilt));
  await writeFile(original.checkpointFile, encode({ ...checkpoint, manifestHash: rebuiltHash, manifestFile: rebuiltFile }));
  await writeFile(journalFile, encode({ ...journal, manifestHash: rebuiltHash }));

  const query = (sql, method, ...args) => {
    const db = new DatabaseSync(f.databaseFile);
    try { return db.prepare(sql)[method](...args); }
    finally { db.close(); }
  };
  const firstRow = query("SELECT * FROM hub_task_lifecycle_outcomes WHERE operation_id = ?", "get", firstId);
  const originalOutcome = JSON.parse(firstRow.result_json);
  const historyOutcome = structuredClone(originalOutcome);
  Object.assign(historyOutcome.evidence.nativeAwaitProof, { operationId: historyId, manifestHash: historyHash });
  const restoreHistory = () => query(
    "INSERT INTO hub_task_lifecycle_outcomes (operation_id, task_id, kind, result_json, completed_at_ms) VALUES (?, ?, ?, ?, ?)",
    "run", historyId, first.id, firstRow.kind, JSON.stringify(historyOutcome), firstRow.completed_at_ms,
  );
  restoreHistory();
  originalOutcome.evidence.nativeAwaitProof.manifestHash = rebuiltHash;
  query("UPDATE hub_task_lifecycle_outcomes SET result_json = ? WHERE operation_id = ?",
    "run", JSON.stringify(originalOutcome), firstId);

  // Keep the witness one immutable manifest link behind the fast prefix.
  await accept(bridge, "accept-bridge");
  const previousCheckpoint = await readFile(original.checkpointFile);
  const previousHead = await git(f.primary, "rev-parse", "PreRelease");
  const previous = JSON.parse(previousCheckpoint);
  const previousManifest = JSON.parse(await readFile(previous.manifestFile, "utf8"));
  assert.equal(previousManifest.commonGitAppend.previousManifestHash, rebuiltHash);

  let taskCas = 0;
  let promoted = false;
  const commitTask = f.taskBoard.commitWorkflowTransition.bind(f.taskBoard);
  f.taskBoard.commitWorkflowTransition = (...args) => {
    taskCas++;
    return commitTask(...args);
  };
  const prepare = f.releaseGitWorkspaces.prepareCandidate.bind(f.releaseGitWorkspaces);
  f.releaseGitWorkspaces.prepareCandidate = input => prepare({ ...input, commitPrepared: async (...args) => {
    assert.notEqual(args[0].preReleaseHead, previousHead);
    assert.equal(await git(f.primary, "rev-parse", "PreRelease"), args[0].preReleaseHead);
    promoted = true;
    query("DELETE FROM hub_task_lifecycle_outcomes WHERE operation_id = ?", "run", historyId);
    return input.commitPrepared(...args);
  } });
  try {
    await assert.rejects(accept(next, "accept-disjoint-missing-outcome"), /Historical PreRelease resolution outcome changed/u);
    assert.equal(promoted, true);
    assert.equal(taskCas, 0);
    assert.equal(f.taskBoard.task(next.id).workflowStatus, "testing");
    assert.equal(f.taskBoard.lifecycleOutcome("accept-disjoint-missing-outcome"), null);
    assert.equal(await git(f.primary, "rev-parse", "PreRelease"), previousHead);
    assert.deepEqual(await readFile(original.checkpointFile), previousCheckpoint);
  } finally {
    f.releaseGitWorkspaces.prepareCandidate = prepare;
    if (!f.taskBoard.lifecycleOutcome(historyId)) restoreHistory();
  }
  assert.equal((await accept(next, "accept-disjoint-restored-outcome")).task.workflowStatus, "awaiting_implementation");
  assert.equal(taskCas, 1);
  assert.notEqual(await git(f.primary, "rev-parse", "PreRelease"), previousHead);
  assert.equal(await git(f.primary, "show", "PreRelease:disjoint.txt"), "next");
});

test("ordinary Accept refuses to lose an accepted edit at a rename destination", async t => {
  const timings = [];
  const f = await fixture(t, { maintenance: true, isolatePublication: true, recordTiming: event => timings.push(event) });
  const original = Array.from({ length: 80 }, (_, i) => `original line ${i}\n`).join("");
  const edited = original.replace("original line 42\n", "previously accepted edit\n");
  const source = "rename-source.txt";
  const destination = "rename-target.txt";
  await writeFile(path.join(f.primary, "CHANGELOG.md"), "Release-owned notes\n");
  await writeFile(path.join(f.primary, source), original);
  await commit(f.primary, "Agree on the original file");
  f.publication.repositories[0].revision = await git(f.primary, "rev-parse", "HEAD");
  await git(f.primary, "push", "origin", "main");
  const stateFile = publicationStateFile(f.environment);
  await mkdir(path.dirname(stateFile), { recursive: true });
  await writeFile(stateFile, JSON.stringify({ repositories: [{ ...f.publication.repositories[0], status: "verified" }] }));
  await activateCommonPreRelease(f, "retained-rename-layout");
  const first = await f.testedTask("First", source, edited);
  await f.lifecycle.updateWorkflowStatus({ taskId: first.id, status: "awaiting_implementation", operationId: "keep-rename-origin" });
  const warmup = await f.testedTask("Warmup", "warmup.txt", "also accepted\n");
  await f.lifecycle.updateWorkflowStatus({ taskId: warmup.id, status: "awaiting_implementation", operationId: "keep-rename-warmup" });
  const retained = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  const manifest = JSON.parse(await readFile(retained.manifestFile, "utf8"));
  assert.ok(manifest.retainedReleasePaths.includes(source));
  assert.ok(!manifest.retainedReleasePaths.includes(destination));
  const firstResult = f.taskBoard.task(first.id).gitReferences[0].resultCommit;
  const second = await f.testedTask("Second", "second.txt", "second\n", async root => {
    await git(root, "merge", "--ff-only", firstResult);
    await git(root, "mv", source, destination);
    await writeFile(path.join(root, destination), original);
  });
  const operationId = "rename-discards-retained";
  const checkpoint = await readFile(retained.checkpointFile);
  await assert.rejects(f.lifecycle.updateWorkflowStatus({ taskId: second.id,
    status: "awaiting_implementation", operationId }), error => {
    const cause = error.cause ?? error;
    assert.equal(cause.code, "RELEASE_SELECTED_CONTENT_MISSING");
    assert.deepEqual(cause.missingPaths, [destination]);
    return true;
  });
  assert.ok(timings.some(event => event.operationId === operationId
    && event.stage === "native:await-retained-delta" && event.phase === "end" && event.outcome === "error"));
  assert.equal(await git(retained.releaseRoot, "rev-parse", "PreRelease"), retained.preReleaseHead);
  assert.deepEqual(await readFile(retained.checkpointFile), checkpoint);
  assert.equal(f.taskBoard.task(second.id).workflowStatus, "testing");
  assert.equal(f.taskBoard.lifecycleOutcome(operationId), null);
});

test("retained delta requires the exact Git tree and still detects removal through rename", async t => {
  const f = await fixture(t);
  const baseCommit = await git(f.primary, "rev-parse", "HEAD");
  await writeFile(path.join(f.primary, "already accepted.txt"), "keep the accepted bytes\n");
  await commit(f.primary, "Accepted result");
  const resultCommit = await git(f.primary, "rev-parse", "HEAD");
  await writeFile(path.join(f.primary, "neighbor.txt"), "also accepted\n");
  await commit(f.primary, "Second accepted result");
  const prefix = await git(f.primary, "rev-parse", "HEAD");
  const prefixTree = await git(f.primary, "rev-parse", "HEAD^{tree}");
  const tasks = [
    { taskId: "retained", baseCommit, resultCommit },
    { taskId: "neighbor", baseCommit, resultCommit: prefix },
  ];
  await git(f.primary, "mv", "already accepted.txt", "moved.txt");
  await commit(f.primary, "Move the accepted path");
  const head = await git(f.primary, "rev-parse", "HEAD");
  const tree = await git(f.primary, "rev-parse", "HEAD^{tree}");
  const baseTree = await git(f.primary, "rev-parse", baseCommit + "^{tree}");
  const check = (args, options) => runTaskGitCommand(args, { ...options, cwd: f.primary });
  const input = { git: check, tasks, head, tree, contentBase: baseCommit,
    paths: ["already accepted.txt", "moved.txt"] };
  await assertRetainedReleasePathDelta({ ...input, head: prefix, tree: prefixTree });
  const invalidTail = async (args, options) => {
    const output = await check(args, options);
    return args[0] === "merge-tree" && args.includes("--stdin")
      ? Buffer.concat([output, Buffer.from("unexpected")]) : output;
  };
  await assert.rejects(assertRetainedReleasePathDelta({ ...input, git: invalidTail, head: prefix, tree: prefixTree }),
    { code: "RELEASE_NATIVE_HISTORY_REQUIRED" });
  await assert.rejects(assertRetainedReleasePathDelta({ ...input, tree: baseTree }), /head or tree changed/u);
  await assert.rejects(assertRetainedReleasePathDelta({ ...input, head: baseCommit, tree: baseTree }),
    { code: "RELEASE_NATIVE_CHECKOUT_CHANGED" });
  await assert.rejects(assertRetainedReleasePathDelta(input), {
    code: "RELEASE_SELECTED_CONTENT_MISSING", missingPaths: ["already accepted.txt"],
  });
});

test("retained delta discounts proven retired insertions but refuses a lost live edit in the same file", async t => {
  const f = await fixture(t);
  const check = (args, options) => runTaskGitCommand(args, { ...options, cwd: f.primary });
  const file = "nested/reviewed.txt";
  const other = "unrelated.txt";
  await mkdir(path.join(f.primary, "nested"));
  const pad = label => Array.from({ length: 10 }, (_, index) => `${label} ${index}\n`).join("");
  const first = pad("early");
  const second = pad("middle");
  const third = pad("late");
  const fourth = pad("end");
  const base = `base conflict\n${first}retired anchor\n${second}live anchor\n${third}neighbor\n${fourth}`;
  const selected = base.replace("base conflict", "task conflict")
    .replace("retired anchor\n", "retired anchor\nretired selection\n")
    .replace("live anchor\n", "live anchor\nlive selection\n");
  const accepted = base.replace("base conflict", "accepted resolution")
    .replace("live anchor\n", "live anchor\nlive selection\n");
  const makeTree = async (value, unrelated = "original\n", layout = []) => {
    await writeFile(path.join(f.primary, file), value);
    await check(["add", "--", file]);
    for (const [file, contents] of [[other, unrelated], ...layout]) {
      if (contents === null) await check(["update-index", "--force-remove", "--", file]);
      else {
        const blob = await check(["hash-object", "-w", "--stdin"], { input: contents });
        await check(["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`]);
      }
    }
    return check(["write-tree"]);
  };
  const makeCommit = (tree, ...parents) => check(["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit-tree", tree, ...parents.flatMap(parent => ["-p", parent]), "-m", "Retained composition"]);
  const baseCommit = await makeCommit(await makeTree(base), await check(["rev-parse", "HEAD"]));
  const resultCommit = await makeCommit(await makeTree(selected), baseCommit);
  const prefixTree = await makeTree(accepted, "modified\n");
  const prefixHead = await makeCommit(prefixTree, baseCommit, resultCommit);
  const changed = accepted.replace("neighbor\n", "new neighbor\n");
  const candidateTree = await makeTree(changed, "modified\n");
  const incoming = await makeCommit(await makeTree(base.replace("neighbor\n", "new neighbor\n"), null), baseCommit);
  const candidateHead = await makeCommit(candidateTree, prefixHead, incoming);
  const lostTree = await makeTree(changed.replace("live selection\n", ""), "modified\n");
  const lostHead = await makeCommit(lostTree, prefixHead, incoming);
  const replacedTree = await makeTree(changed.replace("accepted resolution", "replaced old resolution"), "modified\n");
  const replacedHead = await makeCommit(replacedTree, prefixHead, incoming);
  const input = { git: check, tasks: [{ taskId: "retained", baseCommit, resultCommit }],
    contentBase: baseCommit, paths: [file] };
  const prefix = { head: prefixHead, tree: prefixTree };
  await assert.rejects(assertRetainedReleasePathDelta({ ...input, head: prefixHead, tree: prefixTree }),
    { code: "RELEASE_SELECTED_CONTENT_MISSING", missingPaths: [file] });
  await assertRetainedReleasePathDelta({ ...input, head: prefixHead, tree: prefixTree, prefix });
  await assertRetainedReleasePathDelta({ ...input, head: candidateHead, tree: candidateTree, prefix });
  for (const [label, invalid] of [
    ["conflict at path", fields => [...fields.slice(0, 2), file, ...fields.slice(2)]],
    ["conflict above path", fields => [...fields.slice(0, 2), "nested", ...fields.slice(2)]],
    ["conflict below path", fields => [...fields.slice(0, 2), file + "/child", ...fields.slice(2)]],
    ["truncated message", fields => fields.slice(0, -2)],
    ["missing conflict messages", fields => [...fields.slice(0, 3), "", ""]],
    ["clean status with conflict paths", fields => ["1", ...fields.slice(1)]],
    ["unattributed conflict message", fields => [...fields.slice(0, -2), "0", "CONFLICT (unknown path)", "unattributed", "", ""]],
    ["Git error", () => { throw Object.assign(new Error("Git unavailable"), { exitCode: 128 }); }],
  ]) {
    let injected;
    const invalidReplay = async (args, options) => {
      const output = await check(args, options);
      if (args[0] !== "merge-tree" || !args.includes("-Xtheirs") || !args.includes("--stdin")) return output;
      const fields = String(output).split("\0");
      const [status, , conflict] = fields;
      injected = { status, conflict };
      return Buffer.from(invalid(fields).join("\0"));
    };
    await assert.rejects(assertRetainedReleasePathDelta({ ...input, git: invalidReplay,
      head: candidateHead, tree: candidateTree, prefix }),
    { code: "RELEASE_SELECTED_CONTENT_MISSING", missingPaths: [file] }, label);
    assert.deepEqual(injected, { status: "0", conflict: other }, label);
  }
  await assert.rejects(assertRetainedReleasePathDelta({ ...input, head: candidateHead, tree: candidateTree,
    prefix: { ...prefix, tree: candidateTree } }), /Confirmed retained prefix tree changed/u);
  await assert.rejects(assertRetainedReleasePathDelta({ ...input, head: lostHead, tree: lostTree, prefix }),
    { code: "RELEASE_SELECTED_CONTENT_MISSING", missingPaths: [file] });
  await assert.rejects(assertRetainedReleasePathDelta({ ...input, head: replacedHead, tree: replacedTree, prefix }),
    { code: "RELEASE_SELECTED_CONTENT_MISSING", missingPaths: [file] });

  const moved = "move/reviewed.txt";
  const originalLayout = ["a", "b", "c"].map(name => [`move/${name}.txt`, `file seed ${name}\n`]);
  const renameBase = await makeCommit(await makeTree(base, "original\n", originalLayout), baseCommit);
  const renameHistory = await makeCommit(await makeTree(selected), renameBase);
  const renamePrefixTree = await makeTree(accepted, "modified\n", [[moved, "new file in moved directory\n"]]);
  const renamePrefix = await makeCommit(renamePrefixTree, renameBase, renameHistory);
  const renameLayout = originalLayout.flatMap(([file, value]) => [[file, null], [file.replace("move/", "nested/"), value]]);
  const renameIncoming = await makeCommit(await makeTree(base.replace("neighbor\n", "new neighbor\n"),
    null, [[moved, null], ...renameLayout]), renameBase);
  const options = { input: `${renamePrefix} ${renameIncoming}\n`, rawOutput: true };
  const replay = ["merge-tree", "--write-tree", "--name-only", "-z", "-Xours", "--stdin"];
  const brief = String(await check([...replay, "--no-messages"], options)).split("\0");
  assert.deepEqual(brief, ["0", brief[1], other, "", ""]);
  const full = String(await check([...replay, "--messages"], options)).split("\0");
  assert.equal(full[1], brief[1]);
  assert.deepEqual(full.slice(4, 8), ["2", file, moved, "CONFLICT (file in way of directory rename)"]);
  const renameHead = await makeCommit(brief[1], renamePrefix, renameIncoming);
  await assert.rejects(assertRetainedReleasePathDelta({ ...input,
    head: renameHead, tree: brief[1], contentBase: renameBase,
    tasks: [{ taskId: "retained", baseCommit: renameBase, resultCommit: renameHistory }],
    prefix: { head: renamePrefix, tree: renamePrefixTree } }),
  { code: "RELEASE_SELECTED_CONTENT_MISSING", missingPaths: [file] });
});

test("retained delta still refuses a selected path whose bytes cannot be passed as a literal argument", async t => {
  const f = await fixture(t);
  const check = (args, options) => runTaskGitCommand(args, { ...options, cwd: f.primary });
  const baseCommit = await check(["rev-parse", "HEAD"]);
  const baseTree = await check(["rev-parse", "HEAD^{tree}"]);
  const blob = await check(["hash-object", "-w", "--stdin"], { input: "retained bytes\n" });
  const entry = Buffer.concat([Buffer.from(`100644 blob ${blob}\told-`), Buffer.from([0xff]),
    Buffer.from(".txt\0")]);
  const selectedTree = await check(["mktree", "-z"], { input: entry });
  const commitTree = (tree, parent) => check(["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit-tree", tree, "-p", parent, "-m", "Exact path bytes"]);
  const resultCommit = await commitTree(selectedTree, baseCommit);
  const head = await commitTree(baseTree, resultCommit);
  const paths = String(await check(["diff", "--name-only", "--no-renames", "-z", resultCommit, head],
    { rawOutput: true })).split("\0").filter(Boolean);
  assert.ok(paths.some(file => file.includes("\uFFFD")));
  await assert.rejects(assertRetainedReleasePathDelta({ git: check,
    tasks: [{ taskId: "retained", baseCommit, resultCommit }], head, tree: baseTree, contentBase: baseCommit, paths }));
});

test("ordinary Await appends only the exact Test to current PreRelease and retains its manual history", async t => {
  const timings = [];
  const f = await fixture(t, { recordTiming: value => timings.push(value) });
  const accept = async (name, file, operationId) => {
    const task = await f.testedTask(name, file, name + "\n");
    const result = await f.lifecycle.updateWorkflowStatus({ taskId: task.id,
      status: "awaiting_implementation", operationId });
    assert.equal(result.releaseCandidate.status, "prepared");
    return { task, proof: f.taskBoard.lifecycleOutcome(operationId).result.evidence.nativeAwaitProof };
  };
  const first = await accept("first", "first.txt", "first-accepted");
  assert.ok(first.proof.manifestHash);
  const firstOutcome = f.taskBoard.lifecycleOutcome("first-accepted");
  const old = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  const releaseRoot = old.releaseRoot;
  await writeFile(path.join(releaseRoot, "app.txt"), "manual candidate\n");
  await writeFile(path.join(releaseRoot, "manual-only.txt"), "reviewed manual pin\n");
  await commit(releaseRoot, "checked manual candidate after the checkpoint");
  const manual = await git(releaseRoot, "rev-parse", "PreRelease");
  const manualTree = await git(releaseRoot, "rev-parse", "PreRelease^{tree}");
  await assert.rejects(f.releaseGitWorkspaces.frozenCandidate(f.primary), /PreRelease branch no longer matches/u);
  const started = performance.now();
  const second = await accept("second", "second.txt", "second-accepted");
  const appendMs = performance.now() - started;
  assert.ok(second.proof.manifestHash);
  const secondResult = f.taskBoard.task(second.task.id).gitReferences[0].resultCommit;
  const head = await git(releaseRoot, "rev-parse", "PreRelease");
  assert.equal(await git(releaseRoot, "show", "-s", "--format=%P", head), `${manual} ${secondResult}`);
  assert.equal(await git(releaseRoot, "show", "PreRelease:manual-only.txt"), "reviewed manual pin");
  assert.equal(await git(releaseRoot, "show", "PreRelease:first.txt"), "first");
  assert.equal(await git(releaseRoot, "show", "PreRelease:second.txt"), "second");
  assert.equal(await git(releaseRoot, "rev-parse", `${manual}^{tree}`), manualTree);
  assert.deepEqual(f.taskBoard.lifecycleOutcome("first-accepted"), firstOutcome);
  const readback = await f.releasePreflight.prepareAwaitSet({ workspaceId: f.workspace.id });
  assert.equal(readback.releaseCandidates[0].preReleaseHead, head);
  const manifest = JSON.parse(await readFile(readback.releaseCandidates[0].manifestFile, "utf8"));
  assert.equal(manifest.tasks.length, 2);
  assert.deepEqual(manifest.awaitAppend, { before: manual, taskId: second.task.id });
  assert.deepEqual(manifest.merges.map(step => step.resultCommit), [secondResult]);
  const prepared = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  assert.equal(await git(prepared.releaseRoot, "for-each-ref", "refs/agent-hub/await-prepared"), "");
  for (const { task } of [first, second]) {
    const preparedMerges = path.join(f.root, "data", "task-worktrees", task.id, "accept", taskRepositoryKey(f.primary));
    const [name, ...remaining] = await readdir(preparedMerges);
    assert.deepEqual(remaining, []);
    const capture = path.join(preparedMerges, name);
    assert.equal(JSON.parse(await readFile(path.join(capture, "merge.json"), "utf8")).ordinaryGitObjects, true);
    await assert.rejects(readdir(path.join(capture, "repository")), { code: "ENOENT" });
  }
  assert.equal(timings.filter(event => event.operationId === "second-accepted"
    && event.stage === "native:selected-content" && event.phase === "end").length, 1);

  const contained = await f.testedTask("Contained", "contained.txt", "contained\n");
  const containedResult = f.taskBoard.task(contained.id).gitReferences[0].resultCommit;
  const checkpointFile = readback.releaseCandidates[0].checkpointFile;
  const beforeLost = await readFile(checkpointFile);
  await rm(path.join(releaseRoot, "first.txt"));
  await commit(releaseRoot, "lose an already accepted file");
  const lost = await git(releaseRoot, "rev-parse", "PreRelease");
  await assert.rejects(f.lifecycle.updateWorkflowStatus({ taskId: contained.id,
    status: "awaiting_implementation", operationId: "lost-retained-content" }),
  { code: "TASK_AWAIT_INTEGRATION_FAILED", message: /changes are missing from the candidate/u });
  assert.equal(f.taskBoard.task(contained.id).workflowStatus, "testing");
  assert.equal(f.taskBoard.lifecycleTransition("lost-retained-content").phase, "failed");
  assert.equal(await git(releaseRoot, "rev-parse", "PreRelease"), lost);
  assert.deepEqual(await readFile(checkpointFile), beforeLost);

  await writeFile(path.join(releaseRoot, "first.txt"), "first\n");
  await commit(releaseRoot, "restore the accepted file");
  await git(releaseRoot, "fetch", f.primary, containedResult);
  await git(releaseRoot, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge",
    "--no-ff", "--no-edit", containedResult);
  const containedHead = await git(releaseRoot, "rev-parse", "PreRelease");
  const containedStarted = performance.now();
  const noOp = await f.lifecycle.updateWorkflowStatus({ taskId: contained.id,
    status: "awaiting_implementation", operationId: "accept-contained-result" });
  const containedMs = performance.now() - containedStarted;
  assert.equal(noOp.task.workflowStatus, "awaiting_implementation");
  const containedManifest = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  assert.equal(containedManifest.preReleaseHead, containedHead);
  assert.equal(containedManifest.manifest.merges[0].contained, true);
  assert.equal(timings.some(event => event.operationId === "accept-contained-result" && event.stage === "native:merge"), false);

  const conflicting = await f.testedTask("Conflict", "app.txt", "task candidate\n");
  const checkpointBeforeConflict = await readFile(checkpointFile);
  const conflictStarted = performance.now();
  await assert.rejects(f.lifecycle.updateWorkflowStatus({ taskId: conflicting.id,
    status: "awaiting_implementation", operationId: "conflicting-append" }), asyncError => {
    assert.equal(asyncError.code, "TASK_AWAIT_INTEGRATION_FAILED");
    assert.equal(asyncError.cause?.code, "RELEASE_NATIVE_MERGE_CONFLICT");
    assert.deepEqual(asyncError.cause.conflicts, ["app.txt"]);
    assert.ok(asyncError.cause.conflictRoot);
    return true;
  });
  const conflictMs = performance.now() - conflictStarted;
  assert.equal(f.taskBoard.task(conflicting.id).workflowStatus, "testing");
  assert.equal(f.taskBoard.lifecycleTransition("conflicting-append").phase, "failed");
  assert.equal(await git(releaseRoot, "rev-parse", "HEAD"), containedHead);
  assert.deepEqual(await readFile(checkpointFile), checkpointBeforeConflict);
  t.diagnostic(JSON.stringify({ appendMs, containedMs, conflictMs }));
});

for (const changedAuthority of ["publication", "primary", "PreRelease", "dev", "receipt"]) test(`ordinary Await handles a change to ${changedAuthority} during its final plan`, async t => {
  const timings = [];
  const f = await fixture(t, { recordTiming: event => timings.push(event) });
  const first = await f.testedTask("First", "first.txt", "first\n");
  await f.lifecycle.updateWorkflowStatus({ taskId: first.id, status: "awaiting_implementation", operationId: "keep-first" });
  const candidate = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  const checkpointFile = path.join(path.dirname(candidate.releaseRoot), "checkpoint.json");
  const checkpoint = await readFile(checkpointFile);
  const next = await f.testedTask("Next", "next.txt", "next\n");
  const readPlan = f.releasePlanner.planAcceptance.bind(f.releasePlanner);
  const newPublication = f.taskBoard.task(first.id).gitReferences[0].resultCommit;
  const app = path.join(changedAuthority === "PreRelease" ? candidate.releaseRoot : f.primary, "app.txt");
  const changedContent = `${changedAuthority} changed during final plan\n`;
  const operationId = `late-${changedAuthority}-change`;
  let preparedHead;
  let changed = false;
  const changeAfterRefPromotion = async () => {
    const head = await git(candidate.releaseRoot, "rev-parse", "refs/heads/PreRelease");
    if (!changed && head !== candidate.preReleaseHead) {
      changed = true;
      preparedHead = head;
      if (changedAuthority === "publication") f.publication.repositories[0].revision = newPublication;
      else if (changedAuthority === "dev") {
        await git(f.primary, "update-ref", "refs/heads/dev", candidate.baseCommit);
      } else if (changedAuthority === "receipt") {
        const db = new DatabaseSync(f.databaseFile);
        try {
          db.prepare(`UPDATE hub_task_lifecycle_outcomes
            SET result_json = json_set(result_json, '$.evidence.resultCommit', ?)
            WHERE operation_id = ?`).run(candidate.baseCommit, "test-" + next.id);
        } finally { db.close(); }
      } else {
        await writeFile(app, changedContent);
        if (changedAuthority === "primary") await git(f.primary, "add", "--", "app.txt");
      }
    }
  };
  f.releasePlanner.planAcceptance = async (...args) => {
    const result = await readPlan(...args);
    if (!result.validateCurrent) {
      await changeAfterRefPromotion();
      return result;
    }
    return { ...result, validateCurrent: async () => {
      await changeAfterRefPromotion();
      await result.validateCurrent();
    } };
  };
  const acceptance = f.lifecycle.updateWorkflowStatus({
    taskId: next.id, status: "awaiting_implementation", operationId,
  });
  if (changedAuthority === "publication") {
    await acceptance;
    assert.equal(changed, true);
    assert.equal(f.taskBoard.task(next.id).workflowStatus, "awaiting_implementation");
    assert.equal(await git(candidate.releaseRoot, "rev-parse", "PreRelease^1"), candidate.preReleaseHead);
    assert.equal(timings.some(event => event.operationId === operationId && event.stage === "release:publication"), false);
    return;
  }
  if (changedAuthority === "primary") {
    await acceptance;
    assert.equal(changed, true);
    assert.equal(f.taskBoard.task(next.id).workflowStatus, "awaiting_implementation");
    assert.equal(await readFile(app, "utf8"), changedContent);
    assert.equal(await git(f.primary, "show", ":app.txt"), changedContent.trim());
    assert.equal(await git(candidate.releaseRoot, "show", "PreRelease:app.txt"), "main");
    assert.equal(timings.some(event => event.operationId === operationId && event.stage === "release:primary-dirty"), false);
    return;
  }
  if (changedAuthority === "dev" || changedAuthority === "receipt") {
    await assert.rejects(acceptance, changedAuthority === "receipt"
      ? { code: "TASK_AWAIT_INTEGRATION_FAILED", message: /Committed Integrate receipt/u }
      : { code: "TASK_AWAIT_INTEGRATION_FAILED" });
    assert.equal(await git(candidate.releaseRoot, "rev-parse", "refs/heads/PreRelease"), candidate.preReleaseHead);
    assert.deepEqual(await readFile(checkpointFile), checkpoint);
  } else {
    await assert.rejects(acceptance, { code: "AWAIT_PREPARATION_UNKNOWN", message: /Native release checkout changed/u });
    assert.equal(await readFile(app, "utf8"), changedContent);
    assert.equal(await git(candidate.releaseRoot, "rev-parse", "refs/heads/PreRelease"), preparedHead);
    assert.notDeepEqual(await readFile(checkpointFile), checkpoint);
    assert.equal(JSON.parse(await readFile(checkpointFile, "utf8")).preReleaseHead, preparedHead);
  }
  assert.equal(changed, true);
  assert.equal(f.taskBoard.task(next.id).workflowStatus, "testing");
  assert.equal(f.taskBoard.lifecycleOutcome(operationId), null);
});

test("Await membership prepares the candidate and fences changed agreed-main evidence before acceptance", async (t) => {
  const { root, origin, taskBoard, taskGitWorkspaces, lifecycle, testedTask, primary } = await fixture(t);
  const unaccepted = await testedTask("Unaccepted", "unaccepted.txt", "not accepted\n");
  const accepted = await testedTask("Accepted", "accepted.txt", "accepted\n");
  const response = await lifecycle.updateWorkflowStatus({
    taskId: accepted.id, status: "awaiting_implementation", operationId: "accept-first",
  });
  assert.equal(response.task.workflowStatus, "awaiting_implementation");
  assert.equal(response.releaseCandidate.status, "prepared");
  let prepared = await lifecycle.releasePreflight.prepareAwaitSet({ workspaceId: response.task.workspaceId });
  assert.deepEqual(prepared.taskIds, [accepted.id]);
  let candidate = prepared.releaseCandidates[0];
  assert.equal(await git(candidate.releaseRoot, "show", `${candidate.preReleaseHead}:accepted.txt`), "accepted");
  await assert.rejects(git(candidate.releaseRoot, "show", `${candidate.preReleaseHead}:unaccepted.txt`));
  assert.equal(taskBoard.task(unaccepted.id).workflowStatus, "testing");
  const returned = await lifecycle.updateWorkflowStatus({
    taskId: accepted.id, status: "in_progress", operationId: "return-accepted",
  });
  assert.equal(returned.task.workflowStatus, "in_progress");
  assert.equal(returned.acceptedResultPreserved, true);
  assert.equal(returned.releaseCandidate.status, "preserved");
  prepared = await lifecycle.releasePreflight.prepareAwaitSet({ workspaceId: returned.task.workspaceId });
  assert.deepEqual(prepared.taskIds, []);
  const dev = await taskGitWorkspaces.prepareDev(primary);
  assert.equal(await git(dev.projectRoot, "show", "HEAD:accepted.txt"), "accepted");
  assert.equal(await git(dev.projectRoot, "show", "HEAD:unaccepted.txt"), "not accepted");
  await lifecycle.updateWorkflowStatus({ taskId: accepted.id, status: "testing", operationId: "test-returned" });
  const acceptedAgain = await lifecycle.updateWorkflowStatus({
    taskId: accepted.id, status: "awaiting_implementation", operationId: "accept-again",
  });
  assert.equal(acceptedAgain.releaseCandidate.status, "prepared");
  prepared = await lifecycle.releasePreflight.prepareAwaitSet({ workspaceId: acceptedAgain.task.workspaceId });
  candidate = prepared.releaseCandidates[0];
  assert.equal(await git(candidate.releaseRoot, "show", "PreRelease:accepted.txt"), "accepted");
  const checkpointFile = path.join(path.dirname(candidate.releaseRoot), "checkpoint.json");
  const checkpointBefore = await readFile(checkpointFile, "utf8");

  const conflicting = await testedTask("Accepted with conflict", "app.txt", "task change\n");
  const publisher = path.join(root, "publisher");
  await git(root, "clone", origin, publisher);
  await writeFile(path.join(publisher, "app.txt"), "external main change\n");
  await commit(publisher, "external main change");
  await git(publisher, "push", "origin", "main");
  // Simulate confirmed publication authority; observation alone is no longer
  // allowed to move the candidate base or introduce this conflict.
  const published = await git(publisher, "rev-parse", "HEAD");
  await git(primary, "fetch", "origin", "main");
  // Conflict preparation starts from agreed local main, not observation of
  // origin alone. Advance this disposable fixture's agreed main explicitly.
  await git(primary, "merge", "--ff-only", "refs/remotes/origin/main");
  lifecycle.releasePreflight.readPublicationState = async () => ({ repositories: [{ root: primary, revision: published }] });
  await assert.rejects(
    lifecycle.updateWorkflowStatus({
      taskId: conflicting.id, status: "awaiting_implementation", operationId: "accept-conflicting",
    }),
    (error) => error?.code === "TASK_AWAIT_INTEGRATION_FAILED"
      && /does not contain accepted local main/u.test(error.message),
  );
  assert.equal(taskBoard.task(conflicting.id).workflowStatus, "testing");
  assert.equal(await readFile(checkpointFile, "utf8"), checkpointBefore);
  assert.equal(await git(candidate.releaseRoot, "rev-parse", "PreRelease"), candidate.preReleaseHead);
  assert.equal(await git(candidate.releaseRoot, "status", "--porcelain=v1"), "");
  assert.equal(taskBoard.lifecycleOutcome("accept-conflicting"), null);
  const failedTransition = taskBoard.lifecycleTransition("accept-conflicting");
  assert.equal(failedTransition.phase, "failed");
  assert.equal(failedTransition.priorTask.workflowStatus, "testing");
});

// Real Test/Await/withdrawal performs repeated native Git proofs; the former
// 90-second budget expired while those proofs were still executing.
test("Await and withdrawal retain the published base despite unreviewed origin movement", async (t) => {
  const f = await fixture(t);
  const published = f.publication.repositories[0].revision;
  await f.testedTask("Unaccepted", "unaccepted.txt", "unaccepted\n");
  const first = await f.testedTask("First", "first.txt", "first\n");
  const second = await f.testedTask("Second", "second.txt", "second\n");
  const publisher = path.join(f.root, "publisher");
  await git(f.root, "clone", f.origin, publisher);
  await writeFile(path.join(publisher, "external.txt"), "unreviewed\n");
  await commit(publisher, "unreviewed external change");
  await git(publisher, "push", "origin", "main");
  const originHead = await git(publisher, "rev-parse", "HEAD");
  for (const task of [first, second]) {
    const { candidate } = await acceptAndPrepare(f, task, `accept-${task.id}`);
    assert.equal(candidate.baseCommit, published);
    assert.equal(await git(candidate.releaseRoot, "rev-parse", "refs/remotes/origin/main"), originHead);
    await assert.rejects(git(candidate.releaseRoot, "show", "PreRelease:external.txt"));
    await assert.rejects(git(candidate.releaseRoot, "show", "PreRelease:unaccepted.txt"));
  }
  const returned = await f.lifecycle.updateWorkflowStatus({
    taskId: first.id, status: "in_progress", operationId: "return-first-pinned-base",
  });
  assert.equal(returned.releaseCandidate.status, "preserved", returned.releaseCandidate.reason);
  const candidate = (await f.releasePreflight.prepareAwaitSet({ workspaceId: f.workspace.id })).releaseCandidates[0];
  assert.equal(candidate.baseCommit, published);
  assert.equal(await git(candidate.releaseRoot, "show", "PreRelease:second.txt"), "second");
  for (const file of ["first.txt", "external.txt", "unaccepted.txt"]) {
    await assert.rejects(git(candidate.releaseRoot, "show", `PreRelease:${file}`));
  }
  assert.equal(await git(f.primary, "rev-parse", "main"), published);
  assert.equal(f.taskBoard.task(second.id).workflowStatus, "awaiting_implementation");
});

test("Await leaves PreRelease unchanged after SQLite rejection and rebuilds it after a lost committed reply", async (t) => {
  const f = await fixture(t);
  f.releaseGitWorkspaces.prepareGeneration = async () => assert.fail("Await must reuse live PreRelease");
  const first = await f.testedTask("First", "first.txt", "first\n");
  await f.lifecycle.updateWorkflowStatus({ taskId: first.id, status: "awaiting_implementation", operationId: "first" });
  const candidate = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  const checkpoint = path.join(path.dirname(candidate.releaseRoot), "checkpoint.json");
  const before = await readFile(checkpoint, "utf8");
  const next = await f.testedTask("Next", "next.txt", "next\n");
  const original = f.taskBoard.commitWorkflowTransition.bind(f.taskBoard);
  f.taskBoard.commitWorkflowTransition = () => { throw new Error("injected SQLite rejection"); };
  await assert.rejects(f.lifecycle.updateWorkflowStatus({ taskId: next.id, status: "awaiting_implementation", operationId: "rejected" }),
    { code: "TASK_AWAIT_INTEGRATION_FAILED" });
  assert.equal(f.taskBoard.task(next.id).workflowStatus, "testing");
  assert.equal(await readFile(checkpoint, "utf8"), before);
  assert.equal(await git(candidate.releaseRoot, "rev-parse", "PreRelease"), candidate.preReleaseHead);
  assert.equal(await git(candidate.releaseRoot, "symbolic-ref", "--short", "HEAD"), "PreRelease");
  f.taskBoard.commitWorkflowTransition = async (args) => {
    // The accepted result is already composed when the CAS runs.
    assert.equal(f.taskBoard.task(next.id).workflowStatus, "testing");
    assert.equal(await git(candidate.releaseRoot, "show", "PreRelease:next.txt"), "next");
    await original(args);
    throw new Error("injected lost SQLite reply");
  };
  const recovered = await f.lifecycle.updateWorkflowStatus({ taskId: next.id, status: "awaiting_implementation", operationId: "lost-reply" });
  assert.equal(recovered.task.workflowStatus, "awaiting_implementation");
  assert.equal(recovered.releaseCandidate.status, "prepared");
  assert.equal(recovered.releaseCandidate.planRevision, (await f.releasePlanner.plan(f.workspace.id)).revision);
  assert.equal(await git(candidate.releaseRoot, "show", "PreRelease:next.txt"), "next");
  assert.equal(recovered.cleanupWarnings?.length ?? 0, 0,
    recovered.cleanupWarnings?.map((error) => error.message).join("; "));
  assert.equal(await git(candidate.releaseRoot, "status", "--porcelain"), "");
  assert.deepEqual(await readdir(path.join(f.root, "data", "release-gens")).catch((error) => (
    error.code === "ENOENT" ? [] : Promise.reject(error)
  )), []);
});

test("ordinary Accept reconciles an already-promoted append under its original ID", async t => {
  const f = await fixture(t);
  const first = await f.testedTask("First", "first.txt", "first\n");
  await f.lifecycle.updateWorkflowStatus({ taskId: first.id, status: "awaiting_implementation", operationId: "warm-prefix" });
  const held = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  const next = await f.testedTask("Pending", "second.txt", "second\n");
  const read = f.taskBoard.lifecycleOutcome.bind(f.taskBoard);
  const commitStatus = f.taskBoard.commitWorkflowTransition.bind(f.taskBoard);
  f.taskBoard.commitWorkflowTransition = async ({operationId, ...binding}) => {
    if (operationId === "warm-original") throw new Error("transport lost before commit");
    return commitStatus({operationId, ...binding});
  };
  f.taskBoard.lifecycleOutcome = id => {
    if (id === "warm-original") throw new Error("injected unresolved readback");
    return read(id);
  };
  await assert.rejects(f.lifecycle.updateWorkflowStatus({ taskId: next.id, status: "awaiting_implementation",
    operationId: "warm-original" }), { code: "AWAIT_ACCEPTANCE_UNKNOWN" });
  const pending = await git(held.releaseRoot, "rev-parse", "PreRelease");
  const checkpoint = await readFile(held.checkpointFile);
  assert.notEqual(pending, held.preReleaseHead);
  assert.equal(f.taskBoard.lifecycleTransition("warm-original").phase, "pending_git");
  assert.equal(f.taskBoard.task(next.id).workflowStatus, "testing");
  await assert.rejects(f.lifecycle.updateWorkflowStatus({ taskId: next.id, status: "awaiting_implementation",
    operationId: "different-id" }));
  f.taskBoard.commitWorkflowTransition = commitStatus;
  f.taskBoard.lifecycleOutcome = read;
  f.taskGitWorkspaces.recoverProcessTreeGuard = async () => ({ recovered: true });
  const reconcile = () => f.lifecycle.reconcileUnknownWorkflowStatus({ taskId: next.id, operationId: "warm-original",
    projectRoot: f.primary, guardId: "warm-exact-guard", proof: { confirmed: true } });
  const journalFile = path.join(path.dirname(held.releaseRoot), "native-preparation.json");
  const journalBytes = await readFile(journalFile);
  const oldCheckpoint = Buffer.from(JSON.parse(journalBytes).before.checkpointBytes, "base64");
  const releaseRef = "refs/heads/PreRelease";
  const prepare = f.releaseGitWorkspaces.prepareCandidate.bind(f.releaseGitWorkspaces);
  const assertGuard = f.taskGitWorkspaces.assertNoProcessTreeGuardOwned.bind(f.taskGitWorkspaces);
  for (const boundary of ["after the first promoted read", "before the Task CAS"]) {
    let enteredCommit = false;
    let rewound = false;
    const rewind = async () => {
      if (rewound) return;
      rewound = true;
      await git(held.releaseRoot, "update-ref", "--no-deref", "HEAD", pending);
      await git(held.releaseRoot, "update-ref", releaseRef, held.preReleaseHead, pending);
      await writeFile(held.checkpointFile, oldCheckpoint);
    };
    f.releaseGitWorkspaces.prepareCandidate = ({ validateBeforeCommit, commitPrepared, ...request }) => prepare({
      ...request,
      validateBeforeCommit: async input => {
        await validateBeforeCommit(input);
        if (boundary === "after the first promoted read") await rewind();
      },
      commitPrepared: (...args) => {
        enteredCommit = true;
        return commitPrepared(...args);
      },
    });
    f.taskGitWorkspaces.assertNoProcessTreeGuardOwned = async (...args) => {
      await assertGuard(...args);
      if (boundary === "before the Task CAS" && enteredCommit) await rewind();
    };

    await assert.rejects(reconcile(), { code: "AWAIT_PREPARATION_UNKNOWN" });
    assert.ok(rewound, boundary);
    assert.equal(f.taskBoard.task(next.id).workflowStatus, "testing", boundary);
    assert.equal(f.taskBoard.lifecycleTransition("warm-original").phase, "pending_git", boundary);
    assert.equal(read("warm-original"), null, boundary);
    assert.equal(await git(held.releaseRoot, "rev-parse", releaseRef), held.preReleaseHead, boundary);
    assert.equal(await git(held.releaseRoot, "rev-parse", "HEAD"), pending, boundary);
    await assert.rejects(git(held.releaseRoot, "symbolic-ref", "-q", "HEAD"));
    assert.deepEqual(await readFile(held.checkpointFile), oldCheckpoint, boundary);
    assert.deepEqual(await readFile(journalFile), journalBytes, boundary);

    await git(held.releaseRoot, "update-ref", releaseRef, pending, held.preReleaseHead);
    await git(held.releaseRoot, "symbolic-ref", "HEAD", releaseRef);
    await writeFile(held.checkpointFile, checkpoint);
  }
  f.releaseGitWorkspaces.prepareCandidate = prepare;
  f.taskGitWorkspaces.assertNoProcessTreeGuardOwned = assertGuard;
  const recovered = await reconcile();
  assert.equal(recovered.result.task.workflowStatus, "awaiting_implementation");
  assert.equal(await git(held.releaseRoot, "rev-parse", "PreRelease"), pending);
  assert.deepEqual(await readFile(held.checkpointFile), checkpoint);
  assert.equal(await git(held.releaseRoot, "show", "PreRelease:first.txt"), "first");
  const outcome = read("warm-original");
  assert.equal(outcome.result.evidence.nativeAwaitProof.head, pending);
  assert.equal(outcome.result.task.id, next.id);
});


test("ambiguous Await preserves its pending operation and rebuilds the candidate during recovery", async (t) => {
  const f = await fixture(t);
  const task = await f.testedTask("Recover", "recover.txt", "recover\n");
  const commitStatus = f.taskBoard.commitWorkflowTransition.bind(f.taskBoard);
  const readOutcome = f.taskBoard.lifecycleOutcome.bind(f.taskBoard);
  // Capture the exact composed bytes at the moment the CAS outcome becomes
  // unknown, so the assertions below prove they were not rolled back.
  let composed = null;
  f.taskBoard.commitWorkflowTransition = async () => {
    // Captured before the failure so the assertions below cannot pass by timing.
    composed = await composedState();
    throw new Error("unknown SQLite transport result");
  };
  async function composedState() {
    const releaseRoot = path.join(f.root, "data", "release-repositories");
    const [entry] = await readdir(releaseRoot);
    const repository = path.join(releaseRoot, entry, "repository");
    return {
      repository,
      head: await git(repository, "rev-parse", "refs/heads/PreRelease"),
      recover: await git(repository, "show", "PreRelease:recover.txt"),
      checkpoint: await readFile(path.join(releaseRoot, entry, "checkpoint.json"), "utf8"),
    };
  }
  f.taskBoard.lifecycleOutcome = () => { throw new Error("readback unavailable"); };
  await assert.rejects(f.lifecycle.updateWorkflowStatus({ taskId: task.id, status: "awaiting_implementation", operationId: "ambiguous" }),
    { code: "AWAIT_ACCEPTANCE_UNKNOWN" });
  assert.equal(f.taskBoard.task(task.id).workflowStatus, "testing");
  assert.equal(f.taskBoard.lifecycleTransition("ambiguous").phase, "pending_git");
  const preserved = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  assert.equal(preserved.checkpointPhase, "prepared");
  assert.equal(await git(preserved.releaseRoot, "show", "PreRelease:recover.txt"), "recover");
  assert.ok(composed, "the composed candidate state was captured");
  const afterUnknown = await composedState();
  assert.equal(afterUnknown.head, composed.head);
  assert.equal(afterUnknown.checkpoint, composed.checkpoint);
  f.taskBoard.commitWorkflowTransition = commitStatus;
  f.taskBoard.lifecycleOutcome = readOutcome;
  // Guard proof itself has separate process-owner tests. Exercise the real Task
  // and dev locks here: preparation must reuse the held repository lease.
  f.taskGitWorkspaces.recoverProcessTreeGuard = async () => ({ recovered: true });
  const recovered = await f.lifecycle.reconcileUnknownWorkflowStatus({
    taskId: task.id, operationId: "ambiguous", projectRoot: f.primary,
    guardId: "test-exact-guard", proof: { confirmed: true },
  });
  assert.equal(recovered.result.task.workflowStatus, "awaiting_implementation");
  assert.equal(f.taskBoard.lifecycleTransition("ambiguous"), null);
  assert.equal(f.taskBoard.lifecycleOutcome("ambiguous").result.evidence.response.releaseCandidate.status, "prepared");
  const candidate = await f.releasePreflight.prepareAwaitSet({ workspaceId: f.workspace.id });
  assert.equal(await git(candidate.releaseCandidates[0].releaseRoot, "show", "PreRelease:recover.txt"), "recover");
});

test("same-status Await refuses an unrecognized native candidate ref rewind", async (t) => {
  const f = await fixture(t);
  const accepted = await f.testedTask("Accepted", "accepted.txt", "accepted\n");
  const { candidate } = await acceptAndPrepare(f, accepted, "accept-stale");
  const acceptedTask = f.taskBoard.task(accepted.id);
  const acceptanceIdentity = acceptedTask.releaseRevision;
  assert.equal(acceptedTask.workflowStatus, "awaiting_implementation");

  // Reproduce the acceptance-only defect shape: the Task is accepted while the
  // candidate does not contain its result.
  await git(candidate.releaseRoot, "update-ref", "refs/heads/PreRelease", candidate.baseCommit);
  await git(candidate.releaseRoot, "reset", "--hard", candidate.baseCommit);
  await assert.rejects(git(candidate.releaseRoot, "show", "PreRelease:accepted.txt"));

  f.taskGitWorkspaces.snapshotAndMergeOwned = async () => {
    throw new Error("repair must not ingest a new result");
  };
  await assert.rejects(f.lifecycle.updateWorkflowStatus({
    taskId: accepted.id, status: "awaiting_implementation", operationId: "repair-stale-await",
  }), /Native candidate ref changed/u);
  assert.equal(f.taskBoard.task(accepted.id).workflowStatus, "awaiting_implementation");
  assert.equal(f.taskBoard.task(accepted.id).releaseRevision, acceptanceIdentity);
  assert.equal(f.taskBoard.task(accepted.id).gitReferences[0].resultCommit, acceptedTask.gitReferences[0].resultCommit);
  assert.equal(await git(candidate.releaseRoot, "rev-parse", "PreRelease"), candidate.baseCommit);
});

async function activateCommonPreRelease(f, requestId) {
  const input = { runtimeRoot: f.root, projectRoot: f.primary, workspaceId: f.workspace.id, requestId };
  const preview = await runtimeMaintenance("prerelease-worktree-migrate", input);
  const result = await runtimeMaintenance("prerelease-worktree-migrate", { ...input, expectedDigest: preview.digest });
  assert.equal(result.phase, "succeeded");
}

test("ordinary Accept rechecks a retained migration pin before Task CAS", async t => {
  const f = await fixture(t, { maintenance: true, isolatePublication: true });
  const stateFile = publicationStateFile(f.environment);
  await mkdir(path.dirname(stateFile), { recursive: true });
  await writeFile(stateFile, JSON.stringify({ ...f.publication, generationId: "retained-migration" }), { flag: "wx" });
  const accept = (task, operationId) => f.lifecycle.updateWorkflowStatus({
    taskId: task.id, status: "awaiting_implementation", operationId,
  });
  const first = await f.testedTask("First", "shared.txt", "retained\n");
  await accept(first, "accept-before-migration");
  await activateCommonPreRelease(f, "retained-migration");
  const before = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  const manifest = JSON.parse(await readFile(before.manifestFile, "utf8"));
  assert.equal(manifest.retainedReleasePaths, undefined);
  const { retainedRef, head: migrationHead } = manifest.worktreeMigration;
  const checkpoint = await readFile(before.checkpointFile);
  const result = task => f.taskBoard.task(task.id).gitReferences[0].resultCommit;
  const next = await f.testedTask("Next", "shared.txt", "retained\nnew edit\n",
    root => git(root, "merge", "--ff-only", result(first)));

  const prepare = f.releaseGitWorkspaces.prepareCandidate.bind(f.releaseGitWorkspaces);
  let promoted = false;
  let commitPrepared;
  const moveMigrationPin = async (prepared, ...args) => {
    assert.equal(await git(before.releaseRoot, "rev-parse", "PreRelease"), prepared.preReleaseHead);
    promoted = true;
    await git(before.releaseRoot, "update-ref", retainedRef, result(next), migrationHead);
    try { return await commitPrepared(prepared, ...args); }
    finally { await git(before.releaseRoot, "update-ref", retainedRef, migrationHead, result(next)); }
  };
  f.releaseGitWorkspaces.prepareCandidate = input => {
    if (input.commitPrepared === moveMigrationPin) return prepare(input);
    commitPrepared = input.commitPrepared;
    return prepare({ ...input, commitPrepared: moveMigrationPin });
  };
  await assert.rejects(accept(next, "accept-with-moved-migration"), /Migrated PreRelease pin changed/u);
  assert.equal(promoted, true);
  assert.equal(f.taskBoard.task(next.id).workflowStatus, "testing");
  assert.equal(await git(before.releaseRoot, "rev-parse", "PreRelease"), before.preReleaseHead);
  assert.deepEqual(await readFile(before.checkpointFile), checkpoint);

  f.releaseGitWorkspaces.prepareCandidate = prepare;
  await accept(next, "accept-after-restoring-migration");
  const after = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  assert.deepEqual(after.manifest.tasks.map(task => task.resultCommit).sort(), [result(first), result(next)].sort());
  assert.equal(await git(after.releaseRoot, "show", "PreRelease:shared.txt"), "retained\nnew edit");
});

test("ordinary Accept uses the committed Integrate result with a different Task tip and detached primary", async t => {
  const timings = [];
  const f = await fixture(t, { maintenance: true, isolatePublication: true, recordTiming: event => timings.push(event) });
  const publishedFile = publicationStateFile(f.environment);
  await mkdir(path.dirname(publishedFile), { recursive: true });
  await writeFile(publishedFile, JSON.stringify({ ...f.publication, generationId: "receipt-append-fixture" }), { flag: "wx" });
  await activateCommonPreRelease(f, "receipt-append-layout");
  const first = await f.testedTask("First", "first.txt", "first\n");
  await f.lifecycle.updateWorkflowStatus({ taskId: first.id, status: "awaiting_implementation", operationId: "first" });
  const before = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  const next = await f.testedTask("Next", "second.txt", "second\n");
  const source = f.taskBoard.lifecycleOutcome("test-" + next.id).result.evidence.response.gitWorkspace;
  await writeFile(path.join(source.projectRoot, "after-test.txt"), "not integrated\n");
  await commit(source.projectRoot, "Later Task result");
  const later = await git(source.projectRoot, "rev-parse", "HEAD");
  await git(source.projectRoot, "checkout", "--detach", later);
  await git(f.primary, "update-ref", "refs/heads/" + source.branch, source.baseCommit, later);
  await git(f.primary, "checkout", "--detach", source.baseCommit);
  let publicationReads = 0;
  f.releasePreflight.readPublicationState = () => {
    publicationReads++;
    assert.fail("ordinary Accept on its confirmed prefix must not read publication");
  };
  const response = await f.lifecycle.updateWorkflowStatus({ taskId: next.id,
    status: "awaiting_implementation", operationId: "receipt-append" });
  const proof = f.taskBoard.lifecycleOutcome("receipt-append").result.evidence.nativeAwaitProof;
  assert.equal(response.task.gitReferences[0].resultCommit, source.headCommit);
  assert.equal(response.task.revision, next.revision + 2);
  assert.equal(await git(before.releaseRoot, "rev-parse", "HEAD^1"), before.preReleaseHead);
  assert.equal(await git(before.releaseRoot, "rev-parse", "HEAD^2"), source.headCommit);
  assert.equal(await git(before.releaseRoot, "rev-parse", "HEAD"), proof.head);
  assert.equal(await git(before.releaseRoot, "show", "HEAD:first.txt"), "first");
  assert.equal(await git(before.releaseRoot, "show", "HEAD:second.txt"), "second");
  await assert.rejects(git(before.releaseRoot, "show", "HEAD:after-test.txt"));
  assert.equal(await git(f.primary, "rev-parse", "HEAD"), source.baseCommit);
  assert.equal(await git(source.projectRoot, "rev-parse", "HEAD"), later);
  assert.equal(publicationReads, 0);
  assert.ok(timings.some(event => event.operationId === "receipt-append" && event.stage === "native:await-retained"));
  assert.equal(timings.some(event => event.operationId === "receipt-append"
    && event.stage === "native:await-retained-delta"), false);
});

test("ordinary Accept refuses to remove a previously accepted result from a confirmed prefix", async t => {
  const timings = [];
  const f = await fixture(t, { maintenance: true, recordTiming: event => timings.push(event) });
  await activateCommonPreRelease(f, "discard-retained-layout");
  const first = await f.testedTask("First", "first.txt", "keep this result\n");
  await f.lifecycle.updateWorkflowStatus({ taskId: first.id, status: "awaiting_implementation", operationId: "keep-first" });
  const warmup = await f.testedTask("Warmup", "warmup.txt", "also accepted\n");
  await f.lifecycle.updateWorkflowStatus({ taskId: warmup.id, status: "awaiting_implementation", operationId: "keep-warmup" });
  const retained = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  const manifest = JSON.parse(await readFile(retained.manifestFile, "utf8"));
  assert.ok(manifest.retainedReleasePaths?.includes("first.txt"));
  const firstResult = f.taskBoard.task(first.id).gitReferences[0].resultCommit;
  const second = await f.testedTask("Second", "second.txt", "second\n", async root => {
    await git(root, "merge", "--ff-only", firstResult);
    await git(root, "rm", "first.txt");
  });
  const before = await readFile(retained.checkpointFile);
  await assert.rejects(f.lifecycle.updateWorkflowStatus({ taskId: second.id,
    status: "awaiting_implementation", operationId: "discard-retained" }),
  error => error.cause?.code === "RELEASE_SELECTED_CONTENT_MISSING" || error.code === "RELEASE_SELECTED_CONTENT_MISSING");
  assert.ok(timings.some(event => event.operationId === "discard-retained"
    && event.stage === "native:await-retained-delta" && event.phase === "end" && event.outcome === "error"));
  assert.equal(await git(retained.releaseRoot, "rev-parse", "PreRelease"), retained.preReleaseHead);
  assert.equal(await git(retained.releaseRoot, "show", "PreRelease:first.txt"), "keep this result");
  assert.deepEqual(await readFile(retained.checkpointFile), before);
  assert.equal(f.taskBoard.task(first.id).workflowStatus, "awaiting_implementation");
  assert.equal(f.taskBoard.task(second.id).workflowStatus, "testing");
  assert.equal(f.taskBoard.lifecycleOutcome("discard-retained"), null);
});

test("ordinary Accept distinguishes a legacy result from a contradictory Integrate receipt", async t => {
  const f = await fixture(t);
  const legacy = await f.testedTask("Legacy", "legacy.txt", "legacy\n");
  const taskReference = f.taskBoard.task(legacy.id).gitReferences[0];
  const receipt = f.taskBoard.lifecycleOutcome("test-" + legacy.id).result.evidence.response.gitWorkspace;
  const database = new DatabaseSync(f.databaseFile);
  try {
    database.prepare(`UPDATE hub_task_lifecycle_outcomes
      SET result_json = json_set(result_json, '$.evidence.resultCommit', ?)
      WHERE operation_id = ?`).run(receipt.baseCommit, "test-" + legacy.id);
    await assert.rejects(f.lifecycle.updateWorkflowStatus({ taskId: legacy.id,
      status: "awaiting_implementation", operationId: "contradictory-receipt" }),
    /Committed Integrate receipt differs/u);
    assert.equal(f.taskBoard.task(legacy.id).workflowStatus, "testing");
    assert.equal(f.taskBoard.lifecycleOutcome("contradictory-receipt"), null);
    database.prepare("DELETE FROM hub_task_lifecycle_outcomes WHERE operation_id = ?").run("test-" + legacy.id);
  } finally { database.close(); }
  await git(receipt.projectRoot, "checkout", "--detach", receipt.headCommit);
  await git(f.primary, "update-ref", "refs/heads/" + receipt.branch, receipt.baseCommit, receipt.headCommit);
  const dev = await git(f.primary, "rev-parse", "refs/heads/dev");
  const tree = await git(f.primary, "rev-parse", receipt.headCommit + "^{tree}");
  const makeCommit = (...args) => git(f.primary, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit-tree", tree, ...args);
  const foreign = await makeCommit("-p", receipt.headCommit, "-m", "Foreign wrapper");
  const sideOnly = await makeCommit("-p", receipt.baseCommit, "-p", foreign, "-m", "Side-only integration");
  await git(f.primary, "update-ref", "refs/heads/dev", sideOnly, dev);
  await assert.rejects(f.lifecycle.updateWorkflowStatus({ taskId: legacy.id,
    status: "awaiting_implementation", operationId: "legacy-side-only" }), /no exact first-parent integration/u);
  assert.equal(f.taskBoard.task(legacy.id).workflowStatus, "testing");
  await git(f.primary, "update-ref", "refs/heads/dev", dev, sideOnly);
  const accepted = await f.lifecycle.updateWorkflowStatus({ taskId: legacy.id,
    status: "awaiting_implementation", operationId: "legacy-first-parent" });
  const result = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  assert.equal(accepted.task.gitReferences[0].resultCommit, taskReference.resultCommit);
  assert.equal(await git(result.releaseRoot, "show", "HEAD:legacy.txt"), "legacy");
  assert.equal(await git(result.releaseRoot, "rev-parse", "HEAD^2"), taskReference.resultCommit);
});

test("ordinary Await reuses an exact accepted prefix and falls back if its durable proof differs", async t => {
  const timings = [];
  const f = await fixture(t, { recordTiming: value => timings.push(value) });
  const accept = async (name, file, operationId) => {
    const task = await f.testedTask(name, file, name + "\n");
    const result = await f.lifecycle.updateWorkflowStatus({ taskId: task.id,
      status: "awaiting_implementation", operationId });
    assert.equal(result.releaseCandidate.status, "prepared");
    return { task, proof: f.taskBoard.lifecycleOutcome(operationId).result.evidence.nativeAwaitProof };
  };
  const first = await accept("first", "first.txt", "first-accepted");
  assert.ok(first.proof.manifestHash);
  const second = await accept("second", "second.txt", "second-accepted");
  assert.ok(second.proof.manifestHash);
  const prepared = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  assert.equal(await git(prepared.releaseRoot, "for-each-ref", "refs/agent-hub/await-prepared"), "");
  const preparedMerges = path.join(path.dirname(prepared.releaseRoot), "native-merges");
  for (const name of await readdir(preparedMerges)) {
    const capture = path.join(preparedMerges, name);
    assert.equal(JSON.parse(await readFile(path.join(capture, "merge.json"), "utf8")).ordinaryGitObjects, true);
    await assert.rejects(readdir(path.join(capture, "repository")), { code: "ENOENT" });
  }
  assert.equal(timings.filter(event => event.operationId === "second-accepted"
    && event.stage === "native:promotion-authority" && event.phase === "end").length, 3);
  assert.equal(timings.find(event => event.operationId === "second-accepted"
    && event.stage === "native:accepted-prefix-size")?.count, 1);
  const read = f.taskBoard.lifecycleOutcome.bind(f.taskBoard);
  f.taskBoard.lifecycleOutcome = id => {
    const original = read(id);
    if (id === "second-accepted") original.result.evidence.nativeAwaitProof.manifestHash = "f".repeat(64);
    return original;
  };
  const third = await accept("third", "third.txt", "third-accepted");
  assert.ok(third.proof.manifestHash);
  assert.equal(timings.some(event => event.operationId === "third-accepted"
    && event.stage === "native:accepted-prefix-size"), false);
  assert.ok(timings.some(event => event.operationId === "third-accepted"
    && event.stage === "native:task-histories" && event.phase === "end"));
  const retained = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  assert.equal(await git(retained.releaseRoot, "show", "HEAD:first.txt"), "first");
  assert.equal(await git(retained.releaseRoot, "show", "HEAD:second.txt"), "second");
  assert.equal(await git(retained.releaseRoot, "show", "HEAD:third.txt"), "third");
});
