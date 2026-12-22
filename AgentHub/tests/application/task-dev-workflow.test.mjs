import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { HubMcpService } from "../../src/application/hub-mcp-service.mjs";
import { createPersistenceMutationCapabilities } from "../../src/composition/persistence-mutation-composition.mjs";
import { TaskLifecycleService } from "../../src/application/task-lifecycle-service.mjs";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { withPublicationLock } from "../../src/infrastructure/process/publication-lock.mjs";
import { TaskGitWorkspaceService } from "../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { TaskIntegrationGitService } from "../../src/infrastructure/filesystem/task-integration-git.mjs";
import { readManualPublishedRepository } from "../../src/infrastructure/filesystem/manual-task-delivery.mjs";
import { runtimeMaintenance } from "../../runtime-maintenance.mjs";


const exec = promisify(execFile);
async function git(cwd, ...args) {
  return String((await exec("git", args, { cwd, windowsHide: true })).stdout).trim();
}
async function commit(cwd, message) {
  await git(cwd, "add", "--all");
  await git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", message);
}

async function fixture(t, { maintenance = false, notes = null } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-dev-release-"));
  const primary = path.join(root, "primary");
  const origin = path.join(root, "origin.git");
  const dataDir = path.join(root, "data");
  await mkdir(primary);
  await git(root, "init", "--bare", "--initial-branch=main", origin);
  await git(primary, "init", "--initial-branch=main");
  await git(primary, "config", "core.autocrlf", "false");
  await writeFile(path.join(primary, ".gitattributes"), "* text eol=lf\n");
  await writeFile(path.join(primary, "app.txt"), "main\n");
  if (notes !== null) await writeFile(path.join(primary, "notes.txt"), notes);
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
  const taskGitWorkspaces = new TaskGitWorkspaceService({ dataDir,
    recordTiming: () => {},
    withPublication: operation => withPublicationLock(operation, { lockTarget: path.join(root, "publication"), environment: {} }),
    readPublication: async () => publication });
  const releaseGitWorkspaces = new TaskIntegrationGitService({ dataDir });
  const releasePreflight = {
    withAwaitTransition: (id, operation) => releaseGitWorkspaces.withAwaitTransition(id, operation),
    prepareAwaitAcceptance: () => assert.fail("Ordinary Accept must only verify dev"),
  };
  const lifecycle = new TaskLifecycleService({ taskBoard, workspaceCatalog, taskGitWorkspaces, releasePreflight });
  async function testedTask(name, file, content) {
    const task = store.create({ text: name, bucket: "workspace", workspaceId: workspace.id });
    const prepared = await taskGitWorkspaces.prepare({ taskId: task.id, taskNumber: task.taskNumber, projectRoot: primary });
    await writeFile(path.join(prepared.projectRoot, file), content);
    const result = await lifecycle.updateWorkflowStatus({ taskId: task.id, status: "testing", operationId: `test-${task.id}` });
    assert.equal(result.task.workflowStatus, "testing");
    return task;
  }
  return { root, primary, catalogStore, store, taskBoard, taskGitWorkspaces, releaseGitWorkspaces, releasePreflight,
    lifecycle, testedTask, workspace, publication };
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
  await assert.rejects(status(a, "awaiting_implementation", "accept-deferred"), /must enter Test/u);
  assert.equal(f.store.task(a.id).workflowStatus, "blocked");
  assert.equal(f.store.taskDevHistory(a.id, f.primary).results.length, 0);

  const restored = await status(a, "testing", "restore");
  assert.equal(restored.task.workflowStatus, "testing");
  assert.equal(restored.task.gitReferences[0].resultCommit, sourceCommit);
  assert.equal(await git(f.primary, "show", "dev:a.txt"), "second");
  assert.equal(await git(f.primary, "show", "dev:b.txt"), "later");
  assert.equal(f.store.task(b.id).workflowStatus, "testing");
  const beforeRefusal = await git(f.primary, "rev-parse", "dev");
  const commitStatus = f.taskBoard.commitWorkflowTransition.bind(f.taskBoard);
  f.taskBoard.commitWorkflowTransition = input => {
    if (input.operationId.endsWith("-reject-defer")) throw new Error("SQLite rejected status");
    return commitStatus(input);
  };
  await assert.rejects(status(a, "blocked", "reject-defer"), /SQLite rejected status/u);
  assert.equal(await git(f.primary, "rev-parse", "dev"), beforeRefusal);
  assert.equal(f.store.task(a.id).workflowStatus, "testing");
  assert.equal((await status(a, "blocked", "second-defer")).gitWithdrawal.removedIntegrations.length, 1);
  assert.equal(await git(f.primary, "ls-tree", "dev", "a.txt"), "");
});


for (const advanced of [false, true]) {
  test(`Accept records overlapping Integrates ${advanced ? "after later dev changes replace part of the effect" : "at the exact dev head"}`, async t => {
    const notes = Array.from({ length: 32 }, (_, index) => `Notes section ${index + 1}\n`).join("");
    const firstNotes = notes.replace("Notes section 8\n", "First integrated fragment\n");
    const finalNotes = firstNotes.replace("Notes section 17\n", "Second integrated fragment\n");
    const laterNotes = finalNotes.replace("Notes section 29\n", "Notes section 29\nDisjoint later insertion\n");
    const f = await fixture(t, { notes });
    const task = f.store.create({ text: "Repeated Integrate", bucket: "workspace", workspaceId: f.workspace.id });
    const { projectRoot: worktree, branch, baseCommit } = await f.taskGitWorkspaces.prepare({
      taskId: task.id, taskNumber: task.taskNumber, projectRoot: f.primary,
    });
    const dev = (await f.taskGitWorkspaces.prepareDev(f.primary)).projectRoot;
    const status = (value, operationId) => f.lifecycle.updateWorkflowStatus({ taskId: task.id, status: value, operationId });
    const mergeSource = () => git(dev, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "merge", "--no-ff", "--no-edit", branch);
    async function recordIntegrate(operationId, devBeforeCommit) {
      const resultCommit = await git(worktree, "rev-parse", "HEAD");
      const devHeadCommit = await git(dev, "rev-parse", "HEAD");
      f.store.beginLifecycleTransition(task.id, {
        operationId, targetWorkflowStatus: "testing", expectedRevision: f.store.task(task.id).revision,
      });
      f.store.commitWorkflowTransition({ operationId,
        gitReferences: [{ projectRoot: f.primary, branch, resultCommit }],
        evidence: { outcome: "integrated", resultCommit, devHeadCommit, devBeforeCommit, response: {
          gitWorkspace: { branch, baseCommit, headCommit: resultCommit },
          gitIntegration: { integrated: true, devHeadCommit },
        } },
      });
      return resultCommit;
    }

    await writeFile(path.join(dev, "foreign.txt"), "foreign\n");
    await commit(dev, "first effect of another Task");
    const firstParent = await git(dev, "rev-parse", "HEAD");
    await rename(path.join(worktree, "app.txt"), path.join(worktree, "renamed.txt"));
    await writeFile(path.join(worktree, "shared.txt"), "first\n");
    await writeFile(path.join(worktree, "foreign.txt"), "first side\n");
    await writeFile(path.join(worktree, "notes.txt"), firstNotes);
    await commit(worktree, "first Task source");
    await assert.rejects(mergeSource(), error => /CONFLICT.*foreign\.txt/u.test(error.stdout));
    await writeFile(path.join(dev, "foreign.txt"), "first side\nforeign\nresolved\n");
    await commit(dev, "resolve first Task effect");
    await recordIntegrate("first-integrate", firstParent);

    await writeFile(path.join(dev, "shared.txt"), "first\nforeign side\n");
    await commit(dev, "later effect of another Task");
    const secondParent = await git(dev, "rev-parse", "HEAD");

    await writeFile(path.join(worktree, "second.txt"), "second\n");
    await writeFile(path.join(worktree, "notes.txt"), finalNotes);
    await commit(worktree, "second Task source");
    await mergeSource();
    const result = await recordIntegrate("second-integrate", secondParent);
    const testedHead = await git(dev, "rev-parse", "HEAD");
    assert.equal(f.store.taskDevHistory(task.id, f.primary).results.length, 2);
    assert.equal(await git(dev, "show", "HEAD:foreign.txt"), "first side\nforeign\nresolved");
    assert.equal(await git(dev, "show", "HEAD:shared.txt"), "first\nforeign side");
    assert.equal(await git(dev, "ls-tree", "HEAD", "app.txt"), "");

    await assert.rejects(status("blocked", "defer-overlap"), { code: "TASK_DEV_RESULT_CONFLICT" });
    assert.equal(f.store.task(task.id).workflowStatus, "testing");
    assert.equal(await git(dev, "rev-parse", "HEAD"), testedHead);

    if (advanced) {
      await writeFile(path.join(dev, "unrelated.txt"), "later\n");
      await writeFile(path.join(dev, "notes.txt"), laterNotes.replace("Second integrated fragment", "Replaced fragment"));
      await rm(path.join(dev, "renamed.txt"));
      await commit(dev, "replace part of the earlier Task effect");
    }

    const head = await git(dev, "rev-parse", "HEAD");
    const tree = await git(dev, "rev-parse", "HEAD^{tree}");
    const refs = await git(f.primary, "show-ref");
    const accepted = await status("awaiting_implementation", "accept-tested-effect");
    assert.equal(accepted.task.workflowStatus, "awaiting_implementation");
    assert.deepEqual(accepted.devAcceptance, {
      taskId: task.id, repositoryRoot: f.primary, resultCommit: result, integrationOperationId: "second-integrate",
      devCommit: head, devTree: tree,
    });
    assert.equal(await git(f.primary, "show-ref"), refs);
    assert.equal(await git(dev, "rev-parse", "HEAD^{tree}"), tree);
    assert.equal(await git(dev, "status", "--porcelain"), "");
  });
}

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

async function connectedMcp(f) {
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
  return { hub, token: hub.contextToken({ provider: "codex", threadId }) };
}

test("MCP Defer replays the original receipt without changing dev twice", async t => {
  const f = await fixture(t);
  const task = await f.testedTask("Via MCP", "mcp.txt", "mcp\n");
  const { hub, token } = await connectedMcp(f);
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
    readReleaseTask: () => task, readReleaseTasks: id => f.store.releaseTasksSnapshot(id),
    readTaskDevHistory: (id, root) => f.store.taskDevHistory(id, root) };
  const command = { runtimeRoot: f.root, projectRoot: f.primary, workspaceId: f.workspace.id, releaseTaskId: release.id };
  const other = await f.catalogStore.runMutation(() => f.catalogStore.createWorkspace({ name: "Other",
    settings: { workingDirectory: f.root, releaseWorkflowEnabled: true } }));
  await writeFile(path.join(f.root, "config.json"), JSON.stringify({ projectRoot: f.root }));
  await assert.rejects(runtimeMaintenance("dev-release-pin", { ...command, projectRoot: f.root }), /release-enabled Workspace/u);
  await assert.rejects(runtimeMaintenance("dev-release-pin", { ...command, workspaceId: other.id }), /release-enabled Workspace/u);
  const pinned = await runtimeMaintenance("dev-release-pin", command);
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

test("release pin records the exact later dev tree and its Integrate receipt", async t => {
  const f = await fixture(t, { maintenance: true });
  const task = await f.testedTask("Removed effect", "removed.txt", "tested bytes\n");
  const result = f.store.task(task.id).gitReferences[0].resultCommit;
  const dev = await f.taskGitWorkspaces.readDev(f.primary);
  await git(dev.projectRoot, "rm", "removed.txt");
  await commit(dev.projectRoot, "Later dev removal");
  await git(f.primary, "merge-base", "--is-ancestor", result, "dev");
  const { hub, token } = await connectedMcp(f);
  const args = { context_token: token, task_id: task.id, status: "awaiting_implementation",
    request_id: "accept-before-pin", expected_workflow_status: "testing", expected_task_revision: f.store.task(task.id).revision };
  const refs = await git(f.primary, "show-ref");
  const accepted = await hub.call("hub_task_status_update", args);
  assert.equal(accepted.workflowStatus, "awaiting_implementation");
  assert.deepEqual(await hub.call("hub_task_status_update", args), JSON.parse(JSON.stringify(accepted)));
  assert.equal(await git(f.primary, "show-ref"), refs);
  const release = f.store.create({ text: "Release", bucket: "workspace", workspaceId: f.workspace.id });
  const pinned = await runtimeMaintenance("dev-release-pin", {
    runtimeRoot: f.root, projectRoot: f.primary, workspaceId: f.workspace.id, releaseTaskId: release.id,
  });
  assert.equal(pinned.source.commit, await git(f.primary, "rev-parse", "dev"));
  assert.equal(pinned.source.tree, await git(f.primary, "rev-parse", "dev^{tree}"));
  assert.equal(await git(pinned.releaseRoot, "ls-tree", "HEAD", "removed.txt"), "");
  assert.deepEqual(pinned.source.tasks.map(item => [item.taskId, item.resultCommit, item.integrationOperationId]),
    [[task.id, result, f.store.taskDevHistory(task.id, f.primary).results.at(-1).operationId]]);
  assert.equal(f.store.task(task.id).workflowStatus, "awaiting_implementation");
});

test("release pin uses the successful Integrate receipt after conflicting edits on dev", async t => {
  const f = await fixture(t, { maintenance: true, notes: "original\n" });
  const task = f.store.create({ text: "Effect", bucket: "workspace", workspaceId: f.workspace.id });
  const { projectRoot: source } = await f.taskGitWorkspaces.prepare({
    taskId: task.id, taskNumber: task.taskNumber, projectRoot: f.primary,
  });
  await writeFile(path.join(source, "notes.txt"), "effect\n");
  await f.lifecycle.updateWorkflowStatus({ taskId: task.id, status: "testing", operationId: "integrate-effect" });
  await f.lifecycle.updateWorkflowStatus({ taskId: task.id, status: "awaiting_implementation", operationId: "accept-effect" });
  const { results: [integrate] } = f.store.taskDevHistory(task.id, f.primary);
  const dev = (await f.taskGitWorkspaces.readDev(f.primary)).projectRoot;
  await writeFile(path.join(dev, "notes.txt"), "effect plus later work\n");
  await commit(dev, "preserve the effect in a later implementation");
  const preserved = await git(dev, "rev-parse", "HEAD");
  const release = f.store.create({ text: "Release", bucket: "workspace", workspaceId: f.workspace.id });
  const command = { runtimeRoot: f.root, projectRoot: f.primary, workspaceId: f.workspace.id, releaseTaskId: release.id };
  const pinned = await runtimeMaintenance("dev-release-pin", command);
  assert.equal(pinned.source.commit, preserved);
  assert.equal(pinned.source.tree, await git(dev, "rev-parse", "HEAD^{tree}"));
  assert.equal(await git(pinned.releaseRoot, "show", "HEAD:notes.txt"), "effect plus later work");
  assert.deepEqual(pinned.source.tasks.map(item => [item.taskId, item.resultCommit, item.integrationOperationId]),
    [[task.id, integrate.resultCommit, integrate.operationId]]);
  assert.deepEqual(await runtimeMaintenance("dev-release-pin", command), pinned);
});

test("release pin asks about newer commits on the Task branch, not neighboring Integrates", async t => {
  const f = await fixture(t, { maintenance: true });
  const task = await f.testedTask("Task under review", "own.txt", "integrated\n");
  const original = f.store.task(task.id).gitReferences[0];
  const source = (await f.taskGitWorkspaces.describe(task.id))[0].projectRoot;
  const commits = [];
  for (const subject of ["first late commit", "second late commit"]) {
    await writeFile(path.join(source, "own.txt"), `${subject}\n`);
    await commit(source, subject);
    commits.push({ commit: await git(source, "rev-parse", "HEAD"), subject });
  }
  const neighbor = await f.testedTask("Neighbor", "other.txt", "neighbor\n");
  const release = f.store.create({ text: "Release", bucket: "workspace", workspaceId: f.workspace.id });
  const pin = () => runtimeMaintenance("dev-release-pin", {
    runtimeRoot: f.root, projectRoot: f.primary, workspaceId: f.workspace.id, releaseTaskId: release.id,
  });
  const refs = await git(f.primary, "show-ref");
  const decision = await pin();
  assert.equal(decision.decisionRequired, true);
  assert.equal(decision.commit, await git(f.primary, "rev-parse", "dev"));
  assert.equal(decision.tree, await git(f.primary, "rev-parse", "dev^{tree}"));
  assert.deepEqual(decision.choices, ["integrate", "defer"]);
  assert.deepEqual(decision.tasks.map(({ taskId, branch, resultCommit, branchHead, newCommits, devReverts }) =>
    ({ taskId, branch, resultCommit, branchHead, newCommits, devReverts })), [{
    taskId: task.id, branch: original.branch, resultCommit: original.resultCommit,
    branchHead: commits.at(-1).commit, newCommits: commits, devReverts: [],
  }]);
  assert.equal(await git(f.primary, "show-ref"), refs);
  assert.equal(f.store.task(task.id).gitReferences[0].resultCommit, original.resultCommit);

  await f.lifecycle.updateWorkflowStatus({ taskId: task.id, status: "testing", operationId: "integrate-late" });
  const pinned = await pin();
  assert.deepEqual(new Set(pinned.source.tasks.map(item => item.taskId)), new Set([task.id, neighbor.id]));
  assert.equal(pinned.source.tasks.find(item => item.taskId === task.id).resultCommit, commits.at(-1).commit);

  await writeFile(path.join(source, "own.txt"), "after pin\n");
  await commit(source, "new work after pin");
  assert.deepEqual(await pin(), pinned);
});

test("release pin reports explicit Git reverts of a result or its Integrate by exact SHA", async t => {
  const f = await fixture(t, { maintenance: true });
  const resultTask = await f.testedTask("Result reverted", "result.txt", "result\n");
  const mergeTask = await f.testedTask("Integrate reverted", "merged.txt", "merged\n");
  const stableTask = await f.testedTask("Neighbor not reverted", "stable.txt", "stable\n");
  await f.lifecycle.updateWorkflowStatus({ taskId: mergeTask.id, status: "awaiting_implementation", operationId: "accept-merge" });
  const resultCommit = f.store.task(resultTask.id).gitReferences[0].resultCommit;
  const mergeCommit = f.store.taskDevHistory(mergeTask.id, f.primary).results.at(-1).devCommit;
  const dev = (await f.taskGitWorkspaces.readDev(f.primary)).projectRoot;
  async function revert(target, ...options) {
    await git(dev, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "revert", "--no-edit", ...options, target);
    return { commit: await git(dev, "rev-parse", "HEAD"), subject: await git(dev, "log", "-1", "--format=%s"), target };
  }
  const resultRevert = await revert(resultCommit);
  const mergeRevert = await revert(mergeCommit, "-m", "1");
  await writeFile(path.join(dev, "remark.txt"), "ordinary later work\n");
  await commit(dev, `note about reverting ${f.store.task(stableTask.id).gitReferences[0].resultCommit}`);

  const release = f.store.create({ text: "Release", bucket: "workspace", workspaceId: f.workspace.id });
  const pin = () => runtimeMaintenance("dev-release-pin", {
    runtimeRoot: f.root, projectRoot: f.primary, workspaceId: f.workspace.id, releaseTaskId: release.id,
  });
  const refs = await git(f.primary, "show-ref");
  const decision = await pin();
  assert.equal(decision.decisionRequired, true);
  assert.deepEqual(new Map(decision.tasks.map(item => [item.taskId, [item.newCommits, item.devReverts]])), new Map([
    [resultTask.id, [[], [resultRevert]]],
    [mergeTask.id, [[], [mergeRevert]]],
  ]));
  assert.equal(await git(f.primary, "show-ref"), refs);
  assert.equal(f.store.task(mergeTask.id).workflowStatus, "awaiting_implementation");

  await f.lifecycle.updateWorkflowStatus({ taskId: resultTask.id, status: "testing", operationId: "no-op-integrate" });
  assert.equal(f.store.taskDevHistory(resultTask.id, f.primary).results.at(-1).alreadyIntegrated, true);
  assert.deepEqual((await pin()).tasks.find(item => item.taskId === resultTask.id).devReverts, [resultRevert]);

  for (const task of [resultTask, mergeTask]) {
    await f.lifecycle.updateWorkflowStatus({ taskId: task.id, status: "blocked", operationId: `defer-${task.id}` });
  }
  assert.deepEqual((await pin()).source.tasks.map(item => item.taskId), [stableTask.id]);
});

test("legacy ref retirement preserves Await, historical objects and unique legacy work", async t => {
  const f = await fixture(t);
  const scope = { projectRoot: f.primary, workspaceId: f.workspace.id,
    readAwaitResults: (id, root) => f.store.acceptedReleaseResults(id, root),
    readTaskDevHistory: (id, root) => f.store.taskDevHistory(id, root) };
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

test("MCP Integrate warns about an old base, merges cleanly and still refuses Git conflicts", async t => {
  const f = await fixture(t);
  f.publication.generation = "rebase-published-fixture";
  const task = f.store.create({ text: "Stale work", bucket: "workspace", workspaceId: f.workspace.id });
  const conflicting = f.store.create({ text: "Conflicting work", bucket: "workspace", workspaceId: f.workspace.id });
  await f.lifecycle.updateWorkflowStatus({ taskId: task.id, status: "in_progress", operationId: "begin-stale-task" });
  await f.lifecycle.updateWorkflowStatus({ taskId: conflicting.id, status: "blocked", operationId: "block-stale-task" });
  const source = await f.taskGitWorkspaces.prepare({ taskId: task.id, taskNumber: task.taskNumber, projectRoot: f.primary });
  const conflictSource = await f.taskGitWorkspaces.prepare({ taskId: conflicting.id, taskNumber: conflicting.taskNumber, projectRoot: f.primary });
  const dev = await f.taskGitWorkspaces.prepareDev(f.primary);
  await writeFile(path.join(source.projectRoot, "task.txt"), "task work\n");
  await commit(source.projectRoot, "Original task");
  const taskHead = await git(source.projectRoot, "rev-parse", "HEAD");
  await writeFile(path.join(conflictSource.projectRoot, "app.txt"), "conflicting task work\n");
  await commit(conflictSource.projectRoot, "Conflicting task");
  await writeFile(path.join(f.primary, "upstream.txt"), "published work\n");
  await writeFile(path.join(f.primary, "app.txt"), "published edit\n");
  await commit(f.primary, "Published main");
  await git(f.primary, "push", "origin", "main");
  f.publication.repositories[0].revision = await git(f.primary, "rev-parse", "main");
  await git(dev.projectRoot, "merge", "--ff-only", "main");
  const { hub, token } = await connectedMcp(f);
  const input = {
    context_token: token, task_id: task.id, status: "testing", request_id: "stale-integrate",
    expected_task_revision: f.store.task(task.id).revision, expected_workflow_status: "in_progress",
  };
  const integrated = await hub.call("hub_task_status_update", input);
  assert.equal(integrated.workflowStatus, "testing");
  assert.equal(integrated.taskBaseAdvisory.code, "TASK_INTEGRATE_BASE_BEHIND");
  assert.equal(integrated.taskBaseAdvisory.taskBaseCommit, source.baseCommit);
  assert.equal(integrated.taskBaseAdvisory.publishedMainCommit, f.publication.repositories[0].revision);
  assert.match(integrated.taskBaseAdvisory.message, /Task Rebase.*if needed/u);
  const replay = await hub.call("hub_task_operation_get", {
    context_token: token, task_id: task.id, operation_request_id: input.request_id,
  });
  assert.deepEqual(replay.result.taskBaseAdvisory, integrated.taskBaseAdvisory);
  assert.equal(integrated.gitWorkspace.headCommit, taskHead);
  assert.equal(await git(source.projectRoot, "rev-parse", "HEAD"), taskHead);
  assert.equal(await git(f.primary, "show", "dev:upstream.txt"), "published work");
  assert.equal(await git(f.primary, "show", "dev:task.txt"), "task work");

  const devBeforeConflict = await git(f.primary, "rev-parse", "dev");
  await assert.rejects(f.lifecycle.updateWorkflowStatus({
    taskId: conflicting.id, status: "testing", operationId: "stale-conflicting-integrate",
  }), error => error.code === "TASK_INTEGRATION_CONFLICT" && error.details.conflicts.includes("app.txt"));
  assert.equal(await git(f.primary, "rev-parse", "dev"), devBeforeConflict);
  assert.equal(f.store.task(conflicting.id).workflowStatus, "blocked");
});

