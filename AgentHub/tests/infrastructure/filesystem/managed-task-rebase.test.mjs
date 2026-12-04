import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";

import { HubMcpService } from "../../../src/application/hub-mcp-service.mjs";
import { TaskBoardService } from "../../../src/application/task-board-service.mjs";
import { createPersistenceMutationCapabilities } from "../../../src/composition/persistence-mutation-composition.mjs";
import { runTaskGitCommand, TaskGitWorkspaceService } from "../../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { projectTaskSource, taskSourceProjection } from "../../../src/infrastructure/filesystem/task-source-projection.mjs";
import { TaskBoardStore } from "../../../src/infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { withPublicationLock } from "../../../src/infrastructure/process/publication-lock.mjs";
import { DesktopTaskBoardController } from "../../../src/interfaces/desktop/desktop-task-board-controller.mjs";
import { launchBrowser, openFixture, snapshot } from "../../public/composer-production.fixture.mjs";

const exec = promisify(execFile);
const fixtureTaskId = "65600000-1111-4111-8111-111111111111";

async function git(root, ...args) {
  return (await exec("git", args, { cwd: root })).stdout.trim();
}

async function commit(root, name, files) {
  for (const [file, contents] of Object.entries(files)) {
    await writeFile(path.join(root, file), contents);
    await git(root, "add", "--", file);
  }
  await git(root, "commit", "-m", name);
  return git(root, "rev-parse", "HEAD");
}

function metadata(version) {
  return {
    "CHANGELOG.md": "# " + version + "\n",
    "AgentHub/package.json": JSON.stringify({ name: "agent-hub", version }, null, 2) + "\n",
    "AgentHub/package-lock.json": JSON.stringify({ name: "agent-hub", version, lockfileVersion: 3,
      packages: { "": { name: "agent-hub", version } } }, null, 2) + "\n",
  };
}

async function fixture(t, { sqlite = false } = {}) {
  const parent = await mkdtemp(path.join(os.tmpdir(), "h656-"));
  const close = [];
  t.after(async () => {
    for (const dispose of close) dispose();
    await rm(parent, { recursive: true, force: true, maxRetries: 3 });
  });
  const root = path.join(parent, "repo");
  await mkdir(path.join(root, "AgentHub"), { recursive: true });
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.name", "Hub Test");
  await git(root, "config", "user.email", "test@example.invalid");
  await git(root, "config", "commit.gpgSign", "false");
  await git(root, "config", "core.autocrlf", "false");
  const originalMain = await commit(root, "release 2.2.0", {
    ...metadata("2.2.0"), ".gitignore": "WIP/\n", "compose.txt": "original\n",
  });
  let main = originalMain;
  let revision = 5;
  const owner = new TaskGitWorkspaceService({ dataDir: path.join(parent, "data"),
    recordTiming: () => {},
    withPublication: operation => withPublicationLock(operation, { lockTarget: path.join(parent, "publication"), environment: {} }),
    readPublication: async () => ({ generation: "publication-" + main, repositories: [{ root, revision: main }] }) });
  let taskId = fixtureTaskId, taskNumber = "HUB-656";
  let sql = null;
  if (sqlite) {
    const databaseFile = path.join(parent, "hub.sqlite");
    const rawCatalog = new WorkspaceCatalogStore({ databaseFile });
    await rawCatalog.load();
    const rawBoard = new TaskBoardStore({ databaseFile });
    close.push(() => rawBoard.close(), () => rawCatalog.close());
    const capabilities = createPersistenceMutationCapabilities({ rawWorkspaceCatalogStore: rawCatalog, rawTaskBoardStore: rawBoard });
    const catalog = capabilities.workspaceCatalogStore;
    const board = new TaskBoardService({ store: capabilities.taskBoardStore, workspaceCatalog: catalog });
    const workspace = await catalog.createWorkspace({ name: "Rebase", settings: {
      workingDirectory: root, releaseWorkflowEnabled: true,
    } });
    const stream = await catalog.createStream({ workspaceId: workspace.id, name: "Owner" });
    const threadId = "isolated-rebase-thread";
    await catalog.bindThread({ streamId: stream.id, provider: "codex", threadId, projectRoot: root });
    const created = await board.create({ text: "Rebase exact Task", bucket: "workspace", workspaceId: workspace.id });
    taskId = created.id;
    taskNumber = created.taskNumber;
    const hub = new HubMcpService({ workspaceCatalog: catalog, taskBoard: board, taskGitWorkspaces: owner,
      workLog: { threadTurns: async () => [] }, secret: "isolated-rebase-secret", attachmentDirectory: parent,
      releasePreflight: { withAwaitTransition: (_workspace, apply) => apply() }, reconcilePendingOnStartup: false });
    hub.setActiveRuns(() => [{ id: "running", streamId: stream.id, provider: "codex", threadId,
      turnId: "rebase-owner-turn", status: "running" }]);
    hub.setDeferredInputs(() => []);
    const token = hub.contextToken({ provider: "codex", threadId });
    sql = { board, hub, catalog, workspace, stream, threadId, token };
  }
  const task = await owner.prepare({ taskId, taskNumber, projectRoot: root });
  if (sql) await sql.board.claim({ id: taskId, workspaceId: sql.workspace.id, streamId: sql.stream.id, provider: "codex",
    threadId: sql.threadId, turnId: "rebase-owner-turn", operationId: "rebase-fixture-claim", gitBaseline: task.gitBaseline });
  const rebase = (operationRequestId, action = "start") => owner.rebaseOnPublishedMain({
    taskId, taskNumber, projectRoot: root, workspaceId: "workspace", taskRevision: 5, operationRequestId, action,
    assertCurrent() { if (revision !== 5) throw Error("Task revision changed"); },
  });
  return { root, owner, task, taskId, taskNumber, originalMain, rebase, sql,
    async publish(files = {}, source = null) {
      if (source) await git(root, "merge", "--no-ff", source, "-m", "published selected task");
      main = await commit(root, "release 2.3.0", { ...metadata("2.3.0"), ...files });
      return main;
    },
    changeRevision() { revision += 1; },
    restoreRevision() { revision = 5; },
  };
}

test("published selection plus three own changes rebase on the canonical projection and Integrate", { timeout: 180_000 }, async t => {
  const f = await fixture(t, { sqlite: true });
  const { root, task, taskId, originalMain, sql } = f;
  const work = task.projectRoot;
  const publishedResult = await commit(work, "published result", { "published.txt": "published\n" });
  await commit(work, "first", { "one.txt": "one\n" });
  await commit(work, "second", { "two.txt": "two\n" });
  const source = await commit(work, "third", { "three.txt": "three\n" });
  const main = await f.publish({ "main-only.txt": "upstream\n" }, publishedResult);
  const proofWorktree = path.join(path.dirname(root), "manual");
  await git(root, "worktree", "add", "--detach", proofWorktree, source);
  await git(proofWorktree, "rebase", "--onto", main, publishedResult);
  const manual = await git(proofWorktree, "rev-parse", "HEAD");
  assert.equal(await git(root, "show", manual + ":CHANGELOG.md"), "# 2.3.0");
  assert.equal(await git(root, "show", manual + ":three.txt"), "three");

  const before = sql.board.task(taskId);
  const admitted = { context_token: sql.token, task_id: taskId, request_id: "managed-primary",
    expected_task_revision: before.revision, action: "start" };
  const result = (await sql.hub.call("hub_task_rebase", admitted)).taskRebase;
  assert.equal(result.status, "succeeded");
  assert.equal(result.previousHead, source);
  assert.equal(result.previousBase, originalMain);
  assert.equal(result.baseCommit, main);
  const adapter = (args, options) => runTaskGitCommand(args, { ...options, cwd: root });
  assert.equal(result.projectedBase, await projectTaskSource(adapter, main));
  assert.deepEqual(await taskSourceProjection(adapter, { baseCommit: main, resultCommit: result.headCommit }),
    { base: result.projectedBase });
  assert.equal(await git(root, "log", "--reverse", "--format=%s", result.projectedBase + ".." + result.headCommit),
    ["first", "second", "third"].join("\n"));
  assert.equal(await git(work, "rev-parse", "HEAD"), result.headCommit);
  assert.equal(await git(root, "rev-parse", task.baseRef), originalMain);
  assert.equal(await git(work, "status", "--porcelain"), "");
  await assert.rejects(git(root, "cat-file", "-e", result.headCommit + ":CHANGELOG.md"));
  assert.equal(await git(root, "show", result.headCommit + ":main-only.txt"), "upstream");
  assert.equal(await git(root, "show", result.headCommit + ":published.txt"), "published");
  const readArgs = { context_token: sql.token, operation_request_id: admitted.request_id,
    task_id: taskId, expected_arguments_hash: result.argumentsHash };
  assert.deepEqual((await sql.hub.call("hub_task_operation_get", readArgs)).result.taskRebase, result);
  assert.deepEqual((await sql.hub.call("hub_task_rebase", admitted)).taskRebase, result);
  assert.deepEqual(sql.board.task(taskId), before);
  await git(root, "branch", "dev", main);
  const integration = await sql.hub.call("hub_task_status_update", {
    context_token: sql.token, task_id: taskId, request_id: "ordinary-integrate-rebased-task",
    status: "testing", expected_task_revision: before.revision, expected_workflow_status: before.workflowStatus,
  });
  assert.equal(integration.gitWorkspace.baseCommit, main);
  assert.equal(integration.gitWorkspace.headCommit, result.headCommit);
  assert.equal(sql.board.task(taskId).workflowStatus, "testing");
  assert.equal(sql.board.task(taskId).gitReferences[0].resultCommit, result.headCommit);
  assert.deepEqual((await sql.hub.call("hub_task_operation_get", readArgs)).result.taskRebase, result);
  assert.equal(await git(root, "show", "dev:CHANGELOG.md"), "# 2.3.0");
  assert.equal(await git(root, "show", "dev:three.txt"), "three");
  const repeated = await sql.hub.call("hub_task_status_update", {
    context_token: sql.token, task_id: taskId, request_id: "ordinary-integrate-rebased-task-again",
    status: "testing", expected_task_revision: sql.board.task(taskId).revision, expected_workflow_status: "testing",
  });
  assert.equal(repeated.gitWorkspace.baseCommit, main);
  assert.equal(repeated.gitWorkspace.headCommit, result.headCommit);
});

test("conflict, cancellation, continuation and stale authority keep the source fenced", { timeout: 180_000 }, async t => {
  const f = await fixture(t);
  const work = f.task.projectRoot;
  const source = await commit(work, "own edit", { "compose.txt": "owned\n" });
  const main = await f.publish({ "compose.txt": "published\n" });
  const cancelled = await f.rebase("cancel-example");
  assert.equal(cancelled.status, "conflict");
  assert.deepEqual(cancelled.conflicts, ["compose.txt"]);
  assert.equal(await git(work, "rev-parse", "HEAD"), source);
  assert.equal((await f.rebase("cancel-example", "cancel")).status, "cancelled");
  assert.equal((await f.rebase("cancel-example", "continue")).status, "cancelled");
  assert.equal(await git(work, "rev-parse", "HEAD"), source);
  const continued = await f.rebase("continue-example");
  assert.equal(continued.status, "conflict");
  assert.equal((await f.rebase("continue-example", "continue")).status, "conflict");
  await writeFile(path.join(continued.conflictRoot, "compose.txt"), "published and owned\n");
  await git(continued.conflictRoot, "add", "--", "compose.txt");
  await writeFile(path.join(work, "local.txt"), "do not lose\n");
  const prepared = await f.rebase("continue-example", "continue");
  assert.equal(prepared.status, "worktree_dirty");
  assert.equal(await readFile(path.join(work, "local.txt"), "utf8"), "do not lose\n");
  assert.equal(await git(work, "rev-parse", "HEAD"), source);
  f.changeRevision();
  await assert.rejects(f.rebase("continue-example", "continue"), /Task revision changed/u);
  assert.equal(await git(work, "rev-parse", "HEAD"), source);
  assert.equal(await git(f.root, "rev-parse", "main"), main);
  assert.equal(await git(f.root, "show", prepared.headCommit + ":compose.txt"), "published and owned");
  f.restoreRevision();
  await unlink(path.join(work, "local.txt"));
  const completed = await f.rebase("continue-example", "continue");
  assert.equal(completed.status, "succeeded");
  assert.equal(completed.headCommit, prepared.headCommit);
  assert.equal(await readFile(path.join(work, "compose.txt"), "utf8"), "published and owned\n");
  assert.deepEqual(await f.rebase("continue-example", "read"), completed);
});

test("rebase retains rewritten merge parents and manual merge content; stale branch or main cannot apply", { timeout: 180_000 }, async t => {
  const f = await fixture(t);
  const work = f.task.projectRoot;
  const sideRoot = path.join(path.dirname(f.root), "side");
  await git(f.root, "worktree", "add", "--detach", sideRoot, "HEAD");
  const side = await commit(sideRoot, "side patch", { "side.txt": "from side\n" });
  const left = await commit(work, "own patch", { "own.txt": "from Task\n" });
  await git(work, "merge", "--no-ff", "--no-commit", side);
  const source = await commit(work, "merge with manual edit", { "compose.txt": "chosen in merge\n" });
  await f.publish({ "upstream.txt": "latest main\n" });
  const scratch = path.join(work, "uncommitted.txt");
  await writeFile(scratch, "keep untracked\n");
  const prepared = await f.rebase("stale-head");
  assert.equal(prepared.status, "worktree_dirty");
  const advanced = await commit(work, "new concurrent patch", { "concurrent.txt": "early\n" });
  await unlink(scratch);
  await assert.rejects(f.rebase("stale-head", "continue"), /HEAD or published main changed/u);
  assert.equal(await git(work, "rev-parse", "HEAD"), advanced);
  assert.equal((await f.rebase("stale-head", "cancel")).status, "cancelled");
  await writeFile(scratch, "keep again\n");
  const staleBase = await f.rebase("stale-base");
  assert.equal(staleBase.status, "worktree_dirty");
  await f.publish({ "second-upstream.txt": "new publication\n" });
  await unlink(scratch);
  await assert.rejects(f.rebase("stale-base", "continue"), /HEAD or published main changed/u);
  assert.equal(await git(work, "rev-parse", "HEAD"), advanced);

  const result = await f.rebase("rebase-merges");
  assert.equal(result.status, "succeeded");
  const merge = await git(f.root, "log", "-1", "--format=%H %P", "--merges", result.projectedBase + ".." + result.headCommit);
  const [pickedMerge, pickedLeft, pickedSide] = merge.split(" ");
  assert.notEqual(pickedMerge, source);
  assert.notEqual(pickedLeft, left);
  assert.notEqual(pickedSide, side);
  assert.equal(await git(f.root, "show", pickedMerge + ":compose.txt"), "chosen in merge");
  assert.equal(await git(f.root, "show", pickedSide + ":side.txt"), "from side");
  assert.equal(await git(f.root, "show", result.headCommit + ":second-upstream.txt"), "new publication");
  assert.equal(await git(work, "status", "--porcelain"), "");
});

test("the Task card recovers the first lost reply and continues the issued Git resolution", { timeout: 120_000 }, async t => {
  const f = await fixture(t, { sqlite: true });
  const { taskId, task, sql } = f;
  const previous = await commit(task.projectRoot, "own edit", { "compose.txt": "from task\n" });
  const main = await f.publish({ "compose.txt": "from main\n" });
  const data = snapshot();
  data.workspaces.push({ id: sql.workspace.id, name: "Managed rebase fixture", streams: [] });
  const readSnapshot = () => ({ ...data, boardTasks: sql.board.snapshot() });
  const controller = new DesktopTaskBoardController({ taskBoard: sql.board, workspaceCatalog: sql.catalog,
    hubMcpService: sql.hub, taskLauncher: {}, snapshot: async () => readSnapshot() });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    page.setDefaultTimeout(30_000);
    const errors = await openFixture(page, { fixtureSnapshot: readSnapshot() });
    const rebaseCalls = [], receiptReads = [];
    await page.exposeFunction("__rebaseControl", async message => {
      try {
        const { id, action, params } = message;
        if (action === "board-task-read") {
          if (params.operationRequestId) receiptReads.push(params.operationRequestId);
          return { id, ok: true, result: await controller.read(params) };
        }
        rebaseCalls.push(params);
        const result = await controller.rebase(params, { commandId: message.id });
        if (params.action === "start") return { id, ok: false, error: "Desktop control connection closed without a response" };
        return { id, ok: true, result };
      } catch (error) {
        return { id: message.id, ok: false, error: error.message };
      }
    });
    await page.evaluate(() => {
      const previous = window.__fixtureBridge.postMessage;
      window.__fixtureBridge.postMessage = message => {
        if (!["board-task-read", "board-task-rebase"].includes(message.action)) return previous(message);
        void window.__rebaseControl(message).then(result => window.dispatchEvent(new MessageEvent("message", {
          data: { type: "agenthub:control-result", ...result },
        })));
      };
    });
    await page.locator('[data-view-button="dashboard"]').click();
    await page.locator(`[data-board-task-id="${taskId}"]`).first().click();
    const panel = page.locator("[data-task-card-modal]");
    await panel.getByRole("button", { name: "Перебазировать на main", exact: true }).click();
    const continueButton = panel.getByRole("button", { name: "Продолжить ребейз", exact: true });
    try { await continueButton.waitFor(); } catch (error) {
      error.message += "\n" + JSON.stringify({ rebase: sql.hub.latestTaskRebase(taskId), rebaseCalls, receiptReads,
        panel: await panel.innerText(), errors });
      throw error;
    }
    const conflict = sql.hub.latestTaskRebase(taskId);
    assert.equal(conflict.status, "conflict");
    assert.equal(await git(task.projectRoot, "rev-parse", "HEAD"), previous);
    assert.ok(receiptReads.includes(conflict.operationRequestId));
    assert.equal(sql.catalog.mcpOperation(conflict.operationRequestId).actorKind, "authenticated-user");
    await panel.getByText("compose.txt", { exact: true }).waitFor();
    await writeFile(path.join(conflict.conflictRoot, "compose.txt"), "resolved\n");
    await git(conflict.conflictRoot, "add", "--", "compose.txt");
    await continueButton.click();
    await panel.getByText(/Новый HEAD .*база main/u).waitFor();
    const completed = sql.hub.latestTaskRebase(taskId);
    assert.equal(completed.status, "succeeded");
    assert.equal(completed.baseCommit, main);
    assert.equal(completed.operationRequestId, conflict.operationRequestId);
    assert.equal(rebaseCalls.length, 2);
    assert.equal(rebaseCalls[1].argumentsHash, conflict.argumentsHash);
    assert.equal(rebaseCalls[1].operationRequestId, conflict.operationRequestId);
    assert.equal(sql.board.task(taskId).workflowStatus, "in_progress");
    assert.equal(await readFile(path.join(task.projectRoot, "compose.txt"), "utf8"), "resolved\n");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("a main addition cannot overwrite an ignored Task file", { timeout: 90000 }, async t => {
  const f = await fixture(t);
  const work = f.task.projectRoot;
  const file = "WIP/same-file";
  const previous = await git(work, "rev-parse", "HEAD");
  await mkdir(path.join(f.root, "WIP"), { recursive: true });
  await writeFile(path.join(f.root, file), "published\n");
  await git(f.root, "add", "-f", "--", file);
  const main = await f.publish();
  await mkdir(path.join(work, "WIP"), { recursive: true });
  await writeFile(path.join(work, file), "uncommitted preserved bytes\n");
  assert.equal(await git(work, "status", "--porcelain"), "");
  const prepared = await f.rebase("ignored-collision");
  assert.equal(prepared.status, "worktree_dirty");
  assert.equal(prepared.blockingPath, file);
  assert.equal(await readFile(path.join(work, file), "utf8"), "uncommitted preserved bytes\n");
  assert.equal(await git(work, "rev-parse", "HEAD"), previous);
  await unlink(path.join(work, file));
  const result = await f.rebase("ignored-collision", "continue");
  assert.equal(result.status, "succeeded");
  assert.equal(result.baseCommit, main);
  assert.equal(await readFile(path.join(work, file), "utf8"), "published\n");
});

test("a clean porcelain cannot hide an unfinished Task merge from rebase", { timeout: 90000 }, async t => {
  const f = await fixture(t);
  const work = f.task.projectRoot;
  const source = await commit(work, "own edit", { "task-only.txt": "task\n" });
  const main = await f.publish({ "main-only.txt": "published\n" });
  await git(work, "merge", "--no-ff", "--no-commit", "-s", "ours", main);
  assert.equal(await git(work, "status", "--porcelain"), "");
  const index = await git(work, "write-tree");
  await assert.rejects(f.rebase("merge-already-in-progress"), { code: "TASK_REBASE_REJECTED" });
  assert.equal(await git(work, "rev-parse", "HEAD"), source);
  assert.equal(await git(work, "rev-parse", "MERGE_HEAD"), main);
  assert.equal(await git(work, "write-tree"), index);
});

for (const recoverBy of ["read", "retry"]) {
  test(`rebase settles the original SQLite receipt after a failed completion through ${recoverBy}`, { timeout: 90000 }, async t => {
    const f = await fixture(t, { sqlite: true });
    const { taskId, task, sql } = f;
    const source = await commit(task.projectRoot, "own patch", { "task-only.txt": "task\n" });
    const main = await f.publish({ "main-only.txt": "main\n" });
    const before = sql.board.task(taskId);
    const id = "lose-sqlite-completion";
    const args = { context_token: sql.token, task_id: taskId, request_id: id,
      expected_task_revision: before.revision, action: "start" };
    const db = new DatabaseSync(path.join(path.dirname(f.root), "hub.sqlite"));
    db.exec("CREATE TRIGGER test_fail_rebase_completion BEFORE UPDATE ON hub_mcp_operations " +
      "WHEN NEW.request_id='lose-sqlite-completion' AND NEW.receipt_state='succeeded' " +
      "BEGIN SELECT RAISE(ABORT, 'isolated SQLite write interruption'); END;");
    try {
      await assert.rejects(sql.hub.call("hub_task_rebase", args), /effect completed but receipt reconciliation is required/u);
    } finally {
      db.exec("DROP TRIGGER test_fail_rebase_completion;");
      db.close();
    }
    const original = sql.catalog.mcpOperation(id);
    assert.equal(original.status, "unknown");
    const installed = await git(task.projectRoot, "rev-parse", "HEAD");
    assert.notEqual(installed, source);
    const readArgs = { context_token: sql.token, task_id: taskId,
      operation_request_id: id, expected_arguments_hash: original.argumentsHash };
    const outcome = recoverBy === "read" ? (await sql.hub.call("hub_task_operation_get", readArgs)).result
      : await sql.hub.call("hub_task_rebase", args);
    assert.equal(outcome.taskRebase.headCommit, installed);
    assert.equal(outcome.taskRebase.baseCommit, main);
    assert.equal(outcome.taskRebase.operationRequestId, id);
    const settled = await sql.hub.call("hub_task_operation_get", readArgs);
    assert.equal(settled.taskOperation.argumentsHash, original.argumentsHash);
    assert.equal(settled.taskOperation.status, "succeeded");
    assert.deepEqual(settled.result, outcome);
    assert.equal(await git(task.projectRoot, "rev-parse", "HEAD"), installed);
    assert.deepEqual(sql.board.task(taskId), before);
  });
}
