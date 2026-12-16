import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { TaskLifecycleService, TaskIntegrationConflictError } from "../../src/application/task-lifecycle-service.mjs";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { TaskGitWorkspaceService } from "../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { taskBranchName, taskRepositoryKey } from "../../src/domain/task-git-reference.mjs";
import { createTaskSelectionProjectResolver } from "../../src/domain/task-project-root.mjs";
import { createCodexLaunchDirectoryResolver } from "../../src/application/codex-launch-directory.mjs";
import { messageWithTaskReferences } from "../../src/domain/task-board-task.mjs";
import { DesktopTaskService } from "../../src/interfaces/desktop/desktop-task-service.mjs";
import { createDesktopMessageController } from "../../src/interfaces/desktop/desktop-message-controller.mjs";
import { ClientTaskSelectionService } from "../../src/application/client-task-selection-service.mjs";
import { MessageReceiptRegistry } from "../../src/infrastructure/persistence/message-receipts.mjs";
import { HubSessionState } from "../../src/runtime/hub-session-state.mjs";



import { TaskGitHistoryRejectedError } from "../../src/domain/task-git-reference.mjs";
import { TaskIntegrationRejectedError } from "../../src/application/task-lifecycle-service.mjs";

const exec = promisify(execFile);
async function git(cwd, ...args) {
  return String((await exec("git", args, { cwd, windowsHide: true })).stdout).trim();
}
async function fixture(t, { wipOverrides = false, trackedWipRules = null } = {}) {
  // The native Windows Job proof adds a full digest and an atomic-write suffix.
  const root = await mkdtemp(path.join(os.tmpdir(), "ah-cl-"));
  const primary = path.join(root, "primary");
  await mkdir(primary);
  await git(primary, "init", "--initial-branch=main");
  await writeFile(path.join(primary, "app.txt"), "main\n");
  if (wipOverrides) await writeFile(path.join(primary, ".gitignore"), "!/WIP/\n!/WIP/**\n");
  if (trackedWipRules) {
    await mkdir(path.join(primary, "WIP"));
    await writeFile(path.join(primary, "WIP", ".gitignore"), trackedWipRules);
  }
  await git(primary, "add", ".");
  await git(primary, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "main");
  const databaseFile = path.join(root, "tasks.sqlite");
  const catalog = new WorkspaceCatalogStore({ databaseFile });
  await catalog.load();
  const store = new TaskBoardStore({ databaseFile });
  t.after(async () => {
    store.close();
    catalog.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const workspace = await catalog.runMutation(() => catalog.createWorkspace({
    name: "Workspace", settings: { workingDirectory: primary, releaseWorkflowEnabled: true },
  }));
  const workspaceCatalog = { workspace: () => workspace, stream: () => null, hierarchy: () => [workspace] };
  const taskBoard = new TaskBoardService({ store, workspaceCatalog });
  let publication = null;
  const timings = [];
  const taskGitWorkspaces = new TaskGitWorkspaceService({
    dataDir: path.join(root, "data"), readPublication: async () => publication,
    recordTiming: event => timings.push(event),
  });
  const lifecycle = new TaskLifecycleService({ taskBoard, workspaceCatalog, taskGitWorkspaces,
    releasePreflight: {
      withAwaitTransition: (_id, op) => op(),
      validateAwaitAcceptance: async ({ acceptingTask }) => {
        const current = taskBoard.task(acceptingTask.id);
        return {
          planRevision: `plan-${current.revision}`,
          task: { taskId: current.id, resultCommit: current.gitReferences[0].resultCommit },
        };
      },
      prepareAwaitSet: async (options) => { const result = { releaseCandidates: [] }; if (options.commitPrepared) await options.commitPrepared(result); return result; },
    },
  });
  async function create(name) {
    const task = store.create({ text: name, bucket: "workspace", workspaceId: workspace.id });
    const prepared = await taskGitWorkspaces.prepare({ taskId: task.id, taskNumber: task.taskNumber, projectRoot: primary });
    return { task, root: prepared.projectRoot };
  }
  const status = (id, value, operationId) => lifecycle.updateWorkflowStatus({ taskId: id, status: value, operationId });
  return { root, primary, workspace, catalog, store, taskBoard, taskGitWorkspaces, lifecycle, create, status, timings,
    publish: (value) => { publication = value; } };
}

test("ordinary Close and subsequent Delete retain the exact Codex Thread", async t => {
  const f = await fixture(t);
  const stream = f.catalog.createStream({ workspaceId: f.workspace.id, name: "Executor",
    settings: { workingDirectory: f.primary } });
  const task = f.store.create({ text: "Task using a separate checkout", bucket: "workspace",
    workspaceId: f.workspace.id });
  const { projectRoot } = await f.taskGitWorkspaces.prepare({
    taskId: task.id, taskNumber: task.taskNumber, projectRoot: f.primary,
  });
  const binding = { streamId: stream.id, provider: "codex", threadId: "retained-codex", projectRoot };
  await f.catalog.bindThread({ ...binding, source: "created" });
  await f.taskBoard.claim({ ...binding, id: task.id, workspaceId: f.workspace.id,
    turnId: "task-turn", operationId: "claim-codex" });
  const retained = f.catalog.thread(binding);
  assert.equal(f.taskBoard.task(task.id).streamId, stream.id);
  assert.equal(retained.projectRoot, projectRoot);
  const source = await f.taskGitWorkspaces.managedSourceWorkingDirectory(projectRoot, {
    taskId: task.id, taskNumber: f.taskBoard.task(task.id).taskNumber,
  });
  assert.ok(source);
  assert.equal(path.relative(f.primary, source), "");
  const resolve = createTaskSelectionProjectResolver({
    findProject: directory => path.relative(directory, f.primary) === "" ? { path: f.primary } : null,
    findThread: identity => f.catalog.thread(identity),
    findStream: id => f.catalog.stream(id),
    findTask: id => f.taskBoard.task(id, { required: false }),
    closedWorktreeEvidence: scope => f.taskBoard.closedWorktreeEvidence(scope),
    hasDeletedWorktreeEvidence: scope => f.taskBoard.hasDeletedWorktreeEvidence(scope),
    taskGitWorkspaces: f.taskGitWorkspaces,
    samePath: (left, right) => path.relative(left, right) === "",
  });
  const launch = createCodexLaunchDirectoryResolver({
    workspaceCatalog: f.catalog, taskBoard: f.taskBoard, taskGitWorkspaces: f.taskGitWorkspaces,
    resolveSelectionProjectRoot: resolve,
    samePath: (left, right) => path.relative(left, right) === "",
  });
  const rawPrompt = messageWithTaskReferences("Edit the Task", [{ taskId: task.id, intent: "start" }]);
  assert.deepEqual(await launch({ ...binding, rawPrompt }), { cwd: f.primary, taskEditDirectory: projectRoot });
  assert.deepEqual(await launch({ ...binding, rawPrompt: "Continue the Task" }),
    { cwd: f.primary, taskEditDirectory: projectRoot });
  const external = path.join(f.root, "cwd-outside-project-catalog");
  await mkdir(external);
  await f.catalog.updateStreamSettings(stream.id, { workingDirectory: external });
  assert.deepEqual(await launch({ ...binding, rawPrompt: "Continue the Task" }),
    { cwd: external, taskEditDirectory: projectRoot });
  const unavailable = path.join(f.root, "temporarily-unavailable-checkout");
  await rename(projectRoot, unavailable);
  try {
    assert.deepEqual(await launch({ ...binding, rawPrompt: "Explain the result" }), {
      cwd: external, taskEditDirectory: null, workspaceWriteRoot: external, taskEditDirectoryUnavailable: true,
    });
  } finally {
    await rename(unavailable, projectRoot);
    await f.catalog.updateStreamSettings(stream.id, { workingDirectory: f.primary });
  }
  assert.equal(await resolve(binding), projectRoot);
  assert.equal((await f.lifecycle.complete({
    taskId: task.id, operationId: "close-codex", completionMode: "close",
  })).status, "done");
  await assert.rejects(lstat(projectRoot), { code: "ENOENT" });
  assert.deepEqual(f.catalog.thread(binding), retained);
  assert.deepEqual(await launch(binding), { cwd: f.primary, taskEditDirectory: null, workspaceWriteRoot: f.primary });
  await f.catalog.updateStreamSettings(stream.id, { workingDirectory: "" });
  assert.deepEqual(await launch(binding), { cwd: f.primary, taskEditDirectory: null, workspaceWriteRoot: f.primary });
  await f.catalog.updateStreamSettings(stream.id, { workingDirectory: external });
  assert.deepEqual(await launch(binding), { cwd: external, taskEditDirectory: null, workspaceWriteRoot: external });
  await f.catalog.updateStreamSettings(stream.id, { workingDirectory: "" });
  await assert.rejects(launch({ ...binding, rawPrompt }), { code: "ERR_CODEX_WORKING_DIRECTORY_UNAVAILABLE" });
  await assert.rejects(launch({ ...binding, streamId: "foreign-stream" }), { code: "ERR_CODEX_WORKING_DIRECTORY_UNAVAILABLE" });
  assert.equal(await resolve(binding), projectRoot);
  assert.equal(await resolve(binding), projectRoot);
  assert.equal(await resolve({ ...binding, streamId: "foreign-stream" }), null);

  const sessionState = new HubSessionState();
  sessionState.setChatId(42);
  const telegram = new ClientTaskSelectionService({
    sessionState, fallbackSelection: () => ({ ...binding, threadId: "other-thread" }), fallbackTitle: () => "",
    resolveProjectRoot: resolve, isManagedCodexThread: () => true,
    catalogEntries: () => [], catalogEntryIsSelected: () => false,
    preferences: { current: () => ({}) }, samePath: (left, right) => path.relative(left, right) === "",
    save: async () => {},
  });
  assert.equal((await telegram.select(binding)).changed, true);
  assert.equal((await telegram.select(binding)).changed, false);
  assert.equal(telegram.turnTarget().threadId, binding.threadId);
  assert.equal((await launch(telegram.turnTarget())).cwd, f.primary);

  const history = { items: [{ id: "original-turn", answer: "Retained answer" }] };
  let selected = null;
  const desktop = new DesktopTaskService({
    catalog: () => [binding], refreshCatalog: async () => [binding],
    currentThread: id => f.catalog.activeThread(id),
    threadsForStream: id => f.catalog.threadsForStream(id),
    retainedManagedThread: reference => {
      const thread = f.catalog.thread(reference);
      return thread?.provider === "codex" && (!reference.streamId || thread.streamId === reference.streamId) ? thread : null;
    },
    activateBinding: async reference => {
      assert.equal(await resolve(reference), projectRoot);
      const changed = selected !== reference.threadId;
      selected = reference.threadId;
      return { changed };
    },
    dispatchCommand: (_type, params) => desktop.select(params),
    commandTaskTarget: params => params,
    taskHistory: async params => {
      assert.equal(params.threadId, binding.threadId);
      return history;
    },
    samePath: (left, right) => path.relative(left, right) === "",
    streamDetails: () => ({ workspaceName: f.workspace.name, streamName: stream.name }),
    chatId: () => 42,
  });
  assert.deepEqual((await desktop.openTask({ streamId: stream.id })).history, history);
  assert.equal((await desktop.select({ ...binding, deferSnapshot: true })).selectionChanged, false);
  assert.equal((await launch(await desktop.resolveTarget({ streamId: stream.id }))).cwd, f.primary);
  const successor = { ...binding, provider: "opencode", threadId: "new-thread", projectRoot: f.primary };
  await f.catalog.bindThread({ ...successor, source: "rebirth" });
  desktop.catalog = () => [successor];
  desktop.refreshCatalog = async () => desktop.catalog();
  assert.deepEqual((await desktop.openTask(binding)).history, history);
  assert.equal(selected, binding.threadId);
  const admitted = [];
  const { sendMessage } = createDesktopMessageController({
    resolveTarget: (...args) => desktop.resolveTarget(...args), attachmentPaths: async () => [],
    receipts: new MessageReceiptRegistry(), persistReceipts: async () => {},
    runCoordinator: {
      submitClientInput: async ({ target }) => {
        admitted.push(target);
        return { accepted: true, queued: true };
      },
      steer: async () => assert.fail("This is an ordinary send"),
    },
  });
  await assert.rejects(sendMessage({ provider: binding.provider, threadId: binding.threadId,
    text: "Legacy send", clientUserMessageId: "legacy-history-send" }), /Поток сообщения больше не существует/u);
  assert.equal(admitted.length, 0);
  desktop.catalog = () => [binding, successor];
  await sendMessage({ ...binding, text: "Continue this stream", clientUserMessageId: "stale-composer-snapshot" });
  assert.equal(admitted.length, 1);
  assert.equal(admitted[0].threadId, successor.threadId);
  assert.equal(admitted[0].provider, successor.provider);
  assert.equal((await desktop.resolveTarget({ streamId: stream.id })).threadId, successor.threadId);

  const deleteOptions = { taskId: task.id, operationId: "delete-closed-codex" };
  const preview = await f.lifecycle.delete(deleteOptions);
  assert.deepEqual(preview.preview.workspaces, []);
  const result = await f.lifecycle.delete({
    ...deleteOptions, confirmCleanup: true, expectedCleanupToken: preview.cleanupToken,
  });
  assert.equal(result.deleted, true);
  assert.equal(f.taskBoard.task(task.id, { required: false }), null);
  assert.deepEqual(f.catalog.thread(binding), retained);
  assert.deepEqual((await desktop.openTask(binding)).history, history);
  assert.deepEqual(await launch(binding), { cwd: f.primary, taskEditDirectory: null, workspaceWriteRoot: f.primary });
  assert.equal(await resolve({ ...binding, streamId: "foreign-stream" }), null);
  assert.equal(await resolve({ ...binding, projectRoot: projectRoot + "-foreign" }), null);

  const scope = { ...f.taskGitWorkspaces.worktreeTaskScope(projectRoot),
    streamId: stream.id, workspaceId: f.workspace.id, linkedAtMs: retained.linkedAtMs };
  assert.equal(f.taskBoard.hasDeletedWorktreeEvidence(scope), true);
  const close = f.taskBoard.lifecycleOutcome("close-codex");
  assert.equal(f.taskBoard.hasDeletedWorktreeEvidence({ ...scope, linkedAtMs: close.completedAtMs + 1 }), false);
  assert.equal(f.taskBoard.hasDeletedWorktreeEvidence({ ...scope, checkout: projectRoot + "-foreign" }), false);
  assert.equal(f.taskBoard.hasDeletedWorktreeEvidence({ ...scope, workspaceId: "foreign-workspace" }), false);
});

test("Close follows an installation-root junction registered by Windows Git", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  const task = f.store.create({ text: "Moved installation", bucket: "workspace", workspaceId: f.workspace.id });
  const owned = { task, root: path.join(f.root, "data", "task-worktrees", task.id, taskRepositoryKey(f.primary)) };
  await git(f.primary, "worktree", "add", "-b", taskBranchName(task.id, f.primary), owned.root, "main");
  const sibling = { root: path.join(f.root, "data", "task-worktrees", randomUUID(), taskRepositoryKey(f.primary)) };
  await git(f.primary, "worktree", "add", "--detach", sibling.root, "main");
  const external = path.join(f.root, "external-sibling");
  await git(f.primary, "worktree", "add", "--detach", external, "main");
  const externalGit = path.join(external, ".git");
  const externalAdmin = await git(external, "rev-parse", "--absolute-git-dir");
  const externalBackPointer = path.join(externalAdmin, "gitdir");
  const previousBackPointer = await readFile(externalBackPointer);
  const staleAdmin = path.join(f.root, "old-primary", ".git", "worktrees", path.basename(externalAdmin));
  const stalePointer = Buffer.from("gitdir: " + staleAdmin.replaceAll(path.sep, "/") + "\n");
  await exec("attrib.exe", ["-h", "-s", externalGit], { windowsHide: true });
  await writeFile(externalGit, stalePointer);
  const oldData = path.join(f.root, "data");
  const newData = path.join(f.root, "physical");
  await rename(oldData, newData);
  await symlink(newData, oldData, "junction");
  const workspaces = new TaskGitWorkspaceService({ dataDir: newData });
  const lifecycle = new TaskLifecycleService({ taskBoard: f.taskBoard, workspaceCatalog: f.lifecycle.workspaceCatalog,
    taskGitWorkspaces: workspaces });
  const list = () => git(f.primary, "worktree", "list", "--porcelain");
  const ownedRegistration = owned.root.replaceAll(path.sep, "/");
  const before = await list();
  const siblingBody = await readFile(path.join(sibling.root, "app.txt"));
  assert.ok(before.includes(ownedRegistration));
  const close = () => lifecycle.complete({ taskId: owned.task.id, operationId: "close-alias", completionMode: "close" });
  assert.equal((await close()).status, "done");
  assert.equal((await close()).status, "done");
  assert.equal(await list(), before.split("\n\n").filter(record => !record.startsWith("worktree " + ownedRegistration + "\n")).join("\n\n"));
  await assert.rejects(lstat(path.join(newData, path.relative(oldData, owned.root))), { code: "ENOENT" });
  assert.deepEqual(await readFile(path.join(sibling.root, "app.txt")), siblingBody);
  assert.deepEqual(await readFile(externalGit), stalePointer);
  assert.deepEqual(await readFile(externalBackPointer), previousBackPointer);
  assert.ok((await lstat(oldData)).isSymbolicLink());
});

test("Close refuses the same Task suffix registered under a different physical root", async t => {
  const f = await fixture(t);
  const task = f.store.create({ text: "Other installation", bucket: "workspace", workspaceId: f.workspace.id });
  const branch = taskBranchName(task.id, f.primary);
  const foreign = path.join(f.root, "other-data", "task-worktrees", task.id, taskRepositoryKey(f.primary));
  await git(f.primary, "worktree", "add", "-b", branch, foreign, "main");
  const before = await git(f.primary, "worktree", "list", "--porcelain");
  await assert.rejects(f.lifecycle.complete({ taskId: task.id, operationId: "foreign-close", completionMode: "close" }),
    /another installation path/u);
  assert.equal(await git(f.primary, "worktree", "list", "--porcelain"), before);
  assert.equal(await git(foreign, "symbolic-ref", "--short", "HEAD"), branch);
  assert.equal(f.taskBoard.task(task.id).status, task.status);
});

for (const durableFailure of [true, false]) test(`history refusal becomes terminal only with durable failure=${durableFailure}`, async (t) => {
  const f = await fixture(t);
  const a = await f.create("Validation");
  f.taskGitWorkspaces.snapshotAndMergeOwned = async () => {
    throw new TaskGitHistoryRejectedError("Sibling Task exact parent is not approved");
  };
  if (!durableFailure) f.taskBoard.failLifecycleTransition = () => { throw new Error("database unavailable"); };
  await assert.rejects(f.status(a.task.id, "testing", "history-refusal"), error => {
    assert.equal(error instanceof TaskIntegrationRejectedError, durableFailure);
    return true;
  });
  assert.equal(f.taskBoard.task(a.task.id).workflowStatus, "new");
  assert.equal(f.taskBoard.lifecycleTransition("history-refusal").phase, durableFailure ? "failed" : "pending_git");
});

test("Test after manual Done prepares the Task once before snapshot and merge", async (t) => {
  const f = await fixture(t);
  const a = await f.create("One preparation");
  let calls = 0;
  const prepare = f.taskGitWorkspaces.prepareOwned.bind(f.taskGitWorkspaces);
  f.taskGitWorkspaces.prepareOwned = async (...args) => { calls += 1; return prepare(...args); };
  await writeFile(path.join(a.root, "result.txt"), "result\n");
  const manual = await f.lifecycle.updateManualWorkflowStatus({
    taskId: a.task.id, status: "done", operationId: "manual-done-before-test",
    argumentsHash: createHash("sha256").update("manual-done-before-test").digest("hex"),
  });
  assert.equal(manual.workflowStatus, "done");
  assert.equal(manual.releaseWorkflowStatus, "new");
  assert.equal(calls, 0);
  await f.status(a.task.id, "testing", "single-preparation");
  assert.equal(f.taskBoard.task(a.task.id).releaseWorkflowStatus, undefined);
  assert.equal(calls, 1);
  assert.equal(f.taskBoard.task(a.task.id).workflowStatus, "testing");
  const timing = f.timings.filter(event => event.operationId === "single-preparation");
  assert.equal(timing.some(event => ["await-transition", "await-admitted"].includes(event.stage)), false);
  for (const stage of ["workflow", "prepare-task", "snapshot", "test-dev-inputs", "test-detached-stage",
    "test-dev-owned", "integrate-dev", "persistence", "git-child"]) {
    assert.ok(timing.some(event => event.stage === stage && event.phase === "end"), stage);
  }
});

test("ordinary Integrate leaves an agreed main conflict with its original owner", async (t) => {
  const f = await fixture(t);
  const first = await f.create("First unrelated Task"), second = await f.create("Second unrelated Task");
  const previousMainCommit = await git(f.primary, "rev-parse", "main");
  const dev = await f.taskGitWorkspaces.prepareDev(f.primary);
  await writeFile(path.join(dev.projectRoot, "app.txt"), "dev contribution\n");
  await git(dev.projectRoot, "add", "app.txt");
  await git(dev.projectRoot, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "dev contribution");
  const expectedDevCommit = await git(f.primary, "rev-parse", "dev");
  await writeFile(path.join(f.primary, "app.txt"), "reviewed main\n");
  await git(f.primary, "add", "app.txt");
  await git(f.primary, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "-m", "reviewed main advance");
  const expectedMainCommit = await git(f.primary, "rev-parse", "main");
  const original = { projectRoot: f.primary, agreedMainSync: { operationId: "original-main-advance",
    workspaceId: f.workspace.id, previousMainCommit, expectedMainCommit, expectedDevCommit } };
  const conflict = await f.taskGitWorkspaces.synchronizeMainIntoDev(original);
  assert.equal(conflict.status, "review_required");
  for (const [task, operationId] of [[first, "first-task-integrate"], [second, "second-task-integrate"]]) {
    await writeFile(path.join(task.root, "task.txt"), "separate result\n");
    await assert.rejects(f.status(task.task.id, "testing", operationId), error =>
      error instanceof TaskIntegrationRejectedError && /continue its original main synchronization/u.test(error.message));
    assert.equal(f.taskBoard.lifecycleTransition(operationId).phase, "failed");
    assert.equal(f.taskBoard.task(task.task.id).workflowStatus, "new");
    assert.equal(f.timings.some(event => event.operationId === operationId && event.stage === "test-detached-stage"), false);
  }
  assert.equal((await f.taskGitWorkspaces.synchronizeMainIntoDev(original)).nativeConflictRoot, conflict.nativeConflictRoot);
  assert.equal(await git(f.primary, "rev-parse", "dev"), expectedDevCommit);
  assert.equal(await git(dev.projectRoot, "status", "--porcelain"), "");
});

test("real conflict saves a terminal failed lifecycle with file and revision evidence", async (t) => {
  const f = await fixture(t, { wipOverrides: true });
  const a = await f.create("A"), b = await f.create("B");
  const originalIgnore = await readFile(path.join(b.root, ".gitignore"));
  await writeFile(path.join(a.root, "app.txt"), "A\n");
  await f.status(a.task.id, "testing", "test-a");
  const devBefore = await git(f.primary, "rev-parse", "dev");
  const readPublication = f.taskGitWorkspaces.readPublication;
  let publicationReads = 0;
  f.taskGitWorkspaces.readPublication = (...args) => {
    publicationReads += 1;
    return readPublication(...args);
  };
  let conflictRoot;
  await writeFile(path.join(b.root, "app.txt"), "B\n");
  await assert.rejects(f.status(b.task.id, "testing", "test-b"), (error) => {
    assert.ok(error instanceof TaskIntegrationConflictError);
    assert.deepEqual(error.details.conflicts, ["app.txt"]);
    assert.equal(error.details.devRestored, true);
    assert.equal(error.details.taskId, b.task.id);
    conflictRoot = error.details.nativeConflictRoot;
    return true;
  });
  assert.equal(f.taskBoard.lifecycleTransition("test-b").phase, "failed");
  assert.equal(f.taskBoard.task(b.task.id).workflowStatus, "new");
  assert.equal(await git(f.primary, "status", "--porcelain"), "");
  assert.equal(await git(f.primary, "rev-parse", "dev"), devBefore);
  assert.equal(publicationReads, 2, "read authority at preparation and recheck it under the dev lease");
  assert.equal(await git(conflictRoot, "rev-parse", "MERGE_HEAD"), await git(b.root, "rev-parse", "HEAD"));
  const taskRoot = path.dirname(b.root);
  assert.equal(path.dirname(path.dirname(path.dirname(conflictRoot))), taskRoot);
  const oldCapture = path.join(f.root, "data", "task-native-merges", path.basename(path.dirname(conflictRoot)));
  await mkdir(oldCapture, { recursive: true });
  await assert.rejects(f.status(b.task.id, "testing", "retry-test-with-empty-legacy"), error =>
    error instanceof TaskIntegrationConflictError && error.details.nativeConflictRoot === conflictRoot);
  await assert.rejects(lstat(path.join(oldCapture, "merge.json")), { code: "ENOENT" });
  const [prepared] = await f.taskGitWorkspaces.describe(b.task.id);
  await writeFile(path.join(b.root, "WIP", "scratch.txt"), "temporary work");
  await git(b.root, "add", "-A");
  assert.equal(await git(b.root, "ls-files", "--", "WIP/"), "");
  assert.equal(await git(b.root, "status", "--porcelain", "--untracked-files=all"), "");
  assert.deepEqual(await readFile(path.join(b.root, ".gitignore")), originalIgnore);
  await writeFile(path.join(b.root, "app.txt"), "dirty task checkout");
  const close = () => f.lifecycle.complete({ taskId: b.task.id, operationId: "close-conflict", completionMode: "close" });
  const finalize = f.taskBoard.finalizeCleanupTransition.bind(f.taskBoard);
  f.taskBoard.finalizeCleanupTransition = () => { throw Error("Lost Close reply"); };
  await assert.rejects(close(), /Lost Close reply/u);
  await assert.rejects(f.status(b.task.id, "testing", "queued-test"), /Close is in progress/u);
  await assert.rejects(f.taskGitWorkspaces.prepare({ taskId: b.task.id, taskNumber: b.task.taskNumber, projectRoot: f.primary,
    validateOwner: () => f.taskBoard.assertTaskWorkOpen(b.task.id) }), /Close is in progress/u);
  f.taskBoard.finalizeCleanupTransition = finalize;
  assert.equal((await close()).status, "done");
  await assert.rejects(f.status(b.task.id, "testing", "stale-test"), /Closed Tasks/u);
  await assert.rejects(lstat(taskRoot), { code: "ENOENT" });
  await assert.rejects(git(f.primary, "show-ref", "--verify", "refs/heads/" + prepared.branch));
  assert.equal(await readFile(path.join(a.root, "app.txt"), "utf8"), "A\n");
  assert.equal(await git(f.primary, "rev-parse", "dev"), devBefore);
  assert.equal(f.timings.find(event => event.operationId === "test-b" && event.stage === "workflow" && event.phase === "end").outcome, "error");
});

test("Task preparation distinguishes complete tracked WIP rules from a scratch exception", async t => {
  for (const allowScratch of [false, true]) {
    const rules = "*\n!.gitignore\n" + (allowScratch ? "!scratch.txt\n" : "");
    const f = await fixture(t, { wipOverrides: true, trackedWipRules: rules });
    const prepare = () => f.create("Tracked WIP rules");
    if (allowScratch) {
      await assert.rejects(prepare(), /Tracked WIP\/\.gitignore does not ignore all scratch files/u);
      const [task] = f.store.list();
      const [workspace] = await f.taskGitWorkspaces.describe(task.id);
      assert.equal((await readFile(path.join(workspace.projectRoot, "WIP", ".gitignore"), "utf8")).replaceAll("\r\n", "\n"), rules);
    } else {
      const prepared = await prepare();
      await writeFile(path.join(prepared.root, "WIP", "scratch.txt"), "temporary work");
      await git(prepared.root, "add", "-A");
      assert.equal(await git(prepared.root, "diff", "--cached", "--name-only"), "");
    }
  }
});

test("detached conflict re-prepares when a publication appears before dev cutover", async (t) => {
  const f = await fixture(t);
  const a = await f.create("A"), b = await f.create("B");
  await writeFile(path.join(a.root, "app.txt"), "A\n");
  await f.status(a.task.id, "testing", "publish-drift-a");
  const devBefore = await git(f.primary, "rev-parse", "dev");
  const main = await git(f.primary, "rev-parse", "main");
  const release = path.join(f.root, "releases", "published");
  await mkdir(release, { recursive: true });
  await writeFile(path.join(release, "runtime-manifest.json"),
    JSON.stringify({ releaseId: "published", publicationRevision: main }), "utf8");
  await writeFile(path.join(f.root, "current.json"), JSON.stringify({ current: "published" }), "utf8");
  const ordinary = f.taskGitWorkspaces.withOrdinaryTestRepository.bind(f.taskGitWorkspaces);
  let observed = false;
  f.taskGitWorkspaces.withOrdinaryTestRepository = (options, operation) => ordinary(options, (...args) => {
    if (!observed) {
      observed = true;
      f.publish({ generation: "published-during-test", revision: main,
        repositories: [{ root: f.primary, revision: main }] });
    }
    return operation(...args);
  });
  await writeFile(path.join(b.root, "app.txt"), "B\n");
  await assert.rejects(f.status(b.task.id, "testing", "publish-drift-b"), TaskIntegrationConflictError);
  assert.equal(f.timings.filter(event => event.operationId === "publish-drift-b"
    && event.stage === "test-detached-stage-stale").length, 1);
  assert.equal(await git(f.primary, "rev-parse", "dev"), devBefore);
  assert.equal(f.taskBoard.lifecycleTransition("publish-drift-b").phase, "failed");
});

test("correction preserves its accepted result without touching another pending withdrawal", async (t) => {
  const f = await fixture(t);
  const a = await f.create("A"), b = await f.create("B");
  await writeFile(path.join(a.root, "a.txt"), "A\n");
  await writeFile(path.join(b.root, "b.txt"), "B\n");
  await f.status(a.task.id, "testing", "test-owner");
  await f.status(b.task.id, "testing", "test-other");
  const tasks = f.taskBoard.releaseTasks(f.workspace.id).flatMap((task) => (
    task.gitReferences.map((ref) => ({ taskId: task.id, ...ref }))
  ));
  const resultCommit = f.taskBoard.task(a.task.id).gitReferences[0].resultCommit;
  let ambiguous = false;
  await assert.rejects(f.taskGitWorkspaces.withTaskLock(a.task.id, (lease) => (
    f.taskGitWorkspaces.withdrawResultOwned({
      taskId: a.task.id, taskNumber: a.task.taskNumber, projectRoot: f.primary,
      operationId: "original-withdrawal", resultCommit, tasks, lease,
      readWorkflowOutcome: async () => ({ status: ambiguous ? "unknown" : "not_committed" }),
      commitWorkflow: async () => { ambiguous = true; throw new Error("lost commit reply"); },
    })
  )), { code: "TASK_WITHDRAWAL_UNKNOWN" });
  const before = await git(f.primary, "rev-parse", "dev");
  const corrected = await f.status(b.task.id, "in_progress", "other-correction");
  assert.equal(corrected.task.workflowStatus, "in_progress");
  assert.equal(corrected.acceptedResultPreserved, true);
  assert.equal(f.taskBoard.lifecycleTransition("other-correction"), null);
  assert.equal(await git(f.primary, "rev-parse", "dev"), before);
  assert.equal(await f.taskGitWorkspaces.pendingWithdrawal({
    projectRoot: f.primary, taskId: a.task.id, operationId: "original-withdrawal",
  }), true);
});

test("native consolidation without an authenticated handoff refuses Test and preserves source archive", async (t) => {
  const f = await fixture(t);
  const origin = path.join(f.root, "origin.git");
  await git(f.root, "init", "--bare", "--initial-branch=main", origin);
  await git(f.primary, "remote", "add", "origin", origin);
  await git(f.primary, "push", "-u", "origin", "main");
  const a = await f.create("Absorbed"), b = await f.create("Survivor");
  await writeFile(path.join(a.root, "a.txt"), "source work\n");
  await git(a.root, "add", "a.txt");
  await git(a.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "Save source");
  const sourceHead = await git(a.root, "rev-parse", "HEAD");
  const sourceBranch = await git(a.root, "branch", "--show-current");
  await writeFile(path.join(b.root, "b.txt"), "surviving work\n");
  await git(b.root, "add", "b.txt");
  await git(b.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "Save survivor");
  await git(b.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-ff", "--no-edit", sourceHead);
  const devBefore = (await f.taskGitWorkspaces.prepareDev(f.primary)).headCommit;
  await assert.rejects(f.status(b.task.id, "testing", "combined-test"), {
    code: "RELEASE_NATIVE_HISTORY_REQUIRED",
  });
  assert.equal(f.taskBoard.lifecycleTransition("combined-test").phase, "failed");
  assert.equal(await git(f.primary, "rev-parse", "dev"), devBefore);
  await assert.rejects(f.lifecycle.complete({ taskId: a.task.id, absorbedIntoTaskId: b.task.id,
    operationId: "unreviewed-combined-close" }), /Surviving Task must be open and tested/u);
  assert.notEqual(f.taskBoard.task(a.task.id).status, "done");
  assert.equal(await git(f.primary, "rev-parse", sourceBranch), sourceHead);
  assert.equal(await git(a.root, "rev-parse", "HEAD"), sourceHead);
  assert.equal(await readFile(path.join(a.root, "a.txt"), "utf8"), "source work\n");
});

test("combined closure rejects missing source commits, dirty work and a separate source integration", async (t) => {
  const f = await fixture(t);
  const a = await f.create("Source"), b = await f.create("Target");
  await writeFile(path.join(a.root, "a.txt"), "A\n");
  await f.status(a.task.id, "testing", "test-a");
  await writeFile(path.join(b.root, "b.txt"), "B\n");
  await f.status(b.task.id, "testing", "test-b");
  const options = { taskId: a.task.id, absorbedIntoTaskId: b.task.id, operationId: "preview-absorb" };
  await assert.rejects(f.lifecycle.complete(options), /Return the source/);
  // Simulate an old direct-claim status change that omitted withdrawal.
  f.taskBoard.beginLifecycleTransition({ id: a.task.id, operationId: "legacy-claim", kind: "workflow",
    targetWorkflowStatus: "in_progress", expectedRevision: f.taskBoard.task(a.task.id).revision });
  f.taskBoard.commitWorkflowTransition({ operationId: "legacy-claim", replaceGitReferences: false });
  await assert.rejects(f.lifecycle.complete(options), /does not contain all source/);
  const sourceHead = await git(a.root, "rev-parse", "HEAD");
  const targetBefore = await git(b.root, "rev-parse", "HEAD");
  const sourceBefore = f.taskBoard.task(a.task.id);
  await git(b.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-ff", "--no-edit", sourceHead);
  const combinedHead = await git(b.root, "rev-parse", "HEAD");
  await assert.rejects(f.lifecycle.complete(options), /Surviving Task changed after Test/u);
  // Known managed dev ancestry is valid for Test preview, but does not prove absorption.
  const tested = await f.status(b.task.id, "testing", "test-combined");
  assert.equal(tested.task.gitReferences[0].resultCommit, combinedHead);
  assert.equal(await git(b.root, "show", "-s", "--format=%P", combinedHead), `${targetBefore} ${sourceHead}`);
  assert.equal(await git(b.root, "show", `${combinedHead}:a.txt`), "A");
  assert.equal(await git(b.root, "show", `${combinedHead}:b.txt`), "B");
  await assert.rejects(f.lifecycle.complete(options), /Source Task still has a separate dev integration/u);
  assert.deepEqual(f.taskBoard.task(a.task.id), sourceBefore);
  assert.equal(f.taskBoard.lifecycleOutcome(options.operationId), null);
  await writeFile(path.join(a.root, "unfinished.txt"), "unsaved\n");
  await assert.rejects(f.lifecycle.complete(options), /Save the source/);
  assert.notEqual(f.taskBoard.task(a.task.id).status, "done");
});

for (const [owner, change] of [["source", "dirty"], ["source", "commit"],
  ["survivor", "dirty"], ["survivor", "commit"]]) {
  test(`unreviewed absorption preserves ${owner} ${change} work`, async t => {
    const f = await fixture(t), source = await f.create("Source"), survivor = await f.create("Survivor");
    for (const [task, file] of [[source, "source.txt"], [survivor, "survivor.txt"]]) {
      await writeFile(path.join(task.root, file), "saved work\n");
      await git(task.root, "add", file);
      await git(task.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "Save work");
    }
    await git(survivor.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-ff", "--no-edit",
      await git(source.root, "rev-parse", "HEAD"));
    const changed = owner === "source" ? source : survivor;
    await writeFile(path.join(changed.root, "late.txt"), "late work\n");
    if (change === "commit") {
      await git(changed.root, "add", "late.txt");
      await git(changed.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "Late work");
    }
    const sourceBefore = f.taskBoard.task(source.task.id);
    const head = await git(changed.root, "rev-parse", "HEAD");
    const dev = await f.taskGitWorkspaces.prepareDev(f.primary);
    await assert.rejects(f.status(survivor.task.id, "testing", "unreviewed-survivor"), { code: "RELEASE_NATIVE_HISTORY_REQUIRED" });
    await assert.rejects(f.lifecycle.complete({ taskId: source.task.id, absorbedIntoTaskId: survivor.task.id,
      operationId: "unreviewed-close" }), /Surviving Task must be open and tested/u);
    assert.deepEqual(f.taskBoard.task(source.task.id), sourceBefore);
    assert.equal(f.taskBoard.lifecycleTransition("unreviewed-survivor").phase, "failed");
    assert.equal(f.taskBoard.lifecycleOutcome("unreviewed-close"), null);
    assert.equal(await git(f.primary, "rev-parse", "dev"), dev.headCommit);
    const currentHead = await git(changed.root, "rev-parse", "HEAD");
    if (owner === "survivor" && change === "dirty") {
      // Ordinary Test saves the owned Task snapshot before refusing its foreign merge history.
      await git(changed.root, "merge-base", "--is-ancestor", head, currentHead);
    } else assert.equal(currentHead, head);
    assert.equal(await readFile(path.join(changed.root, "late.txt"), "utf8"), "late work\n");
  });
}

test("a sibling branch cannot hide an unapproved upstream merge", async (t) => {
  const f = await fixture(t);
  const a = await f.create("Source"), b = await f.create("Target");
  await writeFile(path.join(a.root, "a.txt"), "A\n");
  await git(a.root, "add", "a.txt");
  await git(a.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "A");
  const tree = await git(f.primary, "rev-parse", "main^{tree}");
  const upstream = await git(f.primary, "-c", "user.name=Other", "-c", "user.email=other@example.invalid", "commit-tree", tree, "-p", "main", "-m", "Unapproved upstream");
  await git(a.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-ff", "--no-edit", upstream);
  await writeFile(path.join(b.root, "b.txt"), "B\n");
  await git(b.root, "add", "b.txt");
  await git(b.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "B");
  await git(b.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-ff", "--no-edit", await git(a.root, "rev-parse", "HEAD"));
  await f.taskGitWorkspaces.prepareDev(f.primary);
  const before = await git(f.primary, "rev-parse", "dev");
  await assert.rejects(f.status(b.task.id, "testing", "unapproved-combined"), { code: "RELEASE_NATIVE_HISTORY_REQUIRED" });
  assert.equal(await git(f.primary, "rev-parse", "dev"), before);
});

test("an accepted prerequisite remains available to its dependent during correction", async (t) => {
  const f = await fixture(t);
  const a = await f.create("Prerequisite"), b = await f.create("Dependent");
  await writeFile(path.join(a.root, "a.txt"), "A\n");
  const tested = await f.status(a.task.id, "testing", "test-a");
  await git(b.root, "merge", "--ff-only", tested.task.gitReferences[0].resultCommit);
  await writeFile(path.join(b.root, "b.txt"), "B\n");
  await f.status(b.task.id, "testing", "test-b");
  await f.lifecycle.updateWorkflowStatus({ taskId: b.task.id, status: "blocked", operationId: "block-b",
    operationEvidence: { blockedBy: { taskId: a.task.id, resultCommit: tested.task.gitReferences[0].resultCommit } } });
  await f.taskGitWorkspaces.prepare({ taskId: b.task.id, taskNumber: b.task.taskNumber, projectRoot: f.primary });
  await f.status(b.task.id, "in_progress", "resume-b");
  await f.taskGitWorkspaces.prepare({ taskId: b.task.id, taskNumber: b.task.taskNumber, projectRoot: f.primary });
  assert.equal(f.taskBoard.task(b.task.id).workflowStatus, "in_progress");
});

test("manual dependency cancellation preserves Git and resumes the same original after a lost final write", async t => {
  const f = await fixture(t);
  const prerequisite = await f.create("Prerequisite");
  const dependent = await f.create("Dependent");
  const blockedBy = { taskId: prerequisite.task.id, resultCommit: await git(prerequisite.root, "rev-parse", "HEAD") };
  await f.lifecycle.updateWorkflowStatus({ taskId: dependent.task.id, status: "blocked", operationId: "mark-blocked",
    operationEvidence: { blockedBy } });
  const task = f.taskBoard.task(dependent.task.id);
  const selection = { taskId: task.id, operationId: "release-wait", expectedRevision: task.revision, blocker: blockedBy };
  const ref = `refs/agent-hub/task-release-waits/${task.id}/${taskRepositoryKey(f.primary)}`;
  const body = path.join(f.root, "wait.json");
  await writeFile(body, JSON.stringify({ version: 1, taskId: task.id, repositoryRoot: f.primary, blockedBy }));
  const object = await git(f.primary, "hash-object", "-w", body);
  await git(f.primary, "update-ref", ref, object);
  const head = await git(dependent.root, "rev-parse", "HEAD");
  const main = await git(f.primary, "rev-parse", "main");
  await assert.rejects(f.lifecycle.cancelDependencyWait({ ...selection, expectedRevision: task.revision + 1 }), /changed/u);
  assert.equal(await git(f.primary, "rev-parse", ref), object);
  const commit = f.taskBoard.commitWorkflowTransition.bind(f.taskBoard);
  f.taskBoard.commitWorkflowTransition = () => { throw new Error("failed final write"); };
  await assert.rejects(f.lifecycle.cancelDependencyWait(selection), /failed final write/u);
  assert.equal(f.taskBoard.task(task.id).workflowStatus, "blocked");
  assert.equal(f.taskBoard.lifecycleTransition(selection.operationId).evidence.cancelDependencyWait.wait.object, object);
  await assert.rejects(git(f.primary, "rev-parse", "--verify", ref));
  f.taskBoard.commitWorkflowTransition = commit;
  const result = await f.lifecycle.cancelDependencyWait(selection);
  assert.equal(result.state, "dependency-wait-cancelled");
  assert.deepEqual(await f.lifecycle.cancelDependencyWait(selection), result);
  assert.equal(f.taskBoard.task(task.id).blockedBy, undefined);
  assert.equal(await git(dependent.root, "rev-parse", "HEAD"), head);
  assert.equal(await git(f.primary, "rev-parse", "main"), main);
});

test("manual Git recheck preserves a native index lock and retires only the exact block after release", async t => {
  const f = await fixture(t);
  const source = await f.create("Index hold");
  await f.taskGitWorkspaces.prepareDev(f.primary);
  const key = taskRepositoryKey(f.primary);
  const data = path.join(f.root, "data");
  const dev = path.join(data, "dev-worktrees", key);
  const indexLock = await git(dev, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
  const blockRoot = path.join(data, "integration-blocks");
  await mkdir(blockRoot);
  const file = path.join(blockRoot, `${key}.json`);
  const bytes = JSON.stringify({ repositoryRoot: f.primary, devRoot: dev, reason: "index.lock exists" });
  await writeFile(file, bytes);
  const action = { projectRoot: f.primary, operationId: randomUUID(), selection: createHash("sha256").update(bytes).digest("hex") };
  await writeFile(indexLock, "owner hold", { flag: "wx" });
  const first = await f.taskGitWorkspaces.recheckDevIndexBlock(action);
  assert.equal(first.state, "git-resource-still-held");
  assert.equal(await readFile(indexLock, "utf8"), "owner hold");
  assert.equal(await readFile(file, "utf8"), bytes);
  await unlink(indexLock);
  assert.equal((await f.taskGitWorkspaces.recheckDevIndexBlock(action)).state, "recorded-block-released");
  assert.equal(await readFile(`${file}.retired-${action.operationId}`, "utf8"), bytes);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.equal((await f.taskGitWorkspaces.recheckDevIndexBlock(action)).originalReleased, true);
  assert.equal(await git(source.root, "rev-parse", "HEAD"), await git(f.primary, "rev-parse", "main"));
});

test("a corrected prerequisite remains accepted so its dependent can resume immediately", async (t) => {
  const f = await fixture(t);
  const a = await f.create("A");
  await writeFile(path.join(a.root, "a.txt"), "A\n");
  const testedA = await f.status(a.task.id, "testing", "test-a");
  const aCommit = testedA.task.gitReferences[0].resultCommit;
  const b = await f.create("B");
  await git(b.root, "merge", "--ff-only", aCommit);
  await writeFile(path.join(b.root, "b.txt"), "B\n");
  await f.status(b.task.id, "testing", "test-b");
  await f.lifecycle.updateWorkflowStatus({ taskId: b.task.id, status: "blocked", operationId: "block-b",
    operationEvidence: { blockedBy: { taskId: a.task.id, taskNumber: a.task.taskNumber, resultCommit: aCommit } } });
  await f.status(a.task.id, "in_progress", "return-a");
  const blocked = f.taskBoard.task(b.task.id);
  assert.equal(blocked.workflowStatus, "blocked");
  assert.equal(blocked.blockedBy.taskId, a.task.id);
  await f.status(b.task.id, "blocked", "repeat-blocked");
  assert.equal(f.taskBoard.task(b.task.id).blockedBy.taskId, a.task.id);
  await f.status(b.task.id, "in_progress", "early-resume");
  assert.equal(f.taskBoard.task(b.task.id).workflowStatus, "in_progress");
  await git(f.primary, "update-ref", "refs/remotes/origin/main", aCommit);
  f.publish({ generation: "published", revision: aCommit, repositories: [{ root: f.primary, revision: aCommit }] });
  assert.equal(f.taskBoard.task(b.task.id).workflowStatus, "in_progress");
  assert.equal(f.taskBoard.task(b.task.id).blockedBy, undefined);
  const tree = await git(f.primary, "rev-parse", `${aCommit}^{tree}`);
  const laterMain = await git(f.primary, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit-tree", tree, "-p", aCommit, "-m", "Later published main");
  await git(f.primary, "update-ref", "refs/remotes/origin/main", laterMain);
  await f.taskGitWorkspaces.prepare({ taskId: b.task.id, taskNumber: b.task.taskNumber, projectRoot: f.primary });
});

test("correction does not cascade into a dependent accepted Task", async (t) => {
  const f = await fixture(t);
  const a = await f.create("A");
  await writeFile(path.join(a.root, "a.txt"), "A\n");
  const testedA = await f.status(a.task.id, "testing", "test-a");
  const b = await f.create("B");
  await git(b.root, "merge", "--ff-only", testedA.task.gitReferences[0].resultCommit);
  await writeFile(path.join(b.root, "b.txt"), "B\n");
  await f.status(b.task.id, "testing", "test-b");
  const before = await git(f.primary, "rev-parse", "dev");
  const bBefore = f.taskBoard.task(b.task.id);
  const returnedA = await f.status(a.task.id, "in_progress", "return-a");
  assert.equal(returnedA.acceptedResultPreserved, true);
  assert.equal(f.taskBoard.lifecycleTransition("return-a"), null);
  assert.equal(await git(f.primary, "rev-parse", "dev"), before);
  assert.deepEqual(f.taskBoard.task(b.task.id), bBefore);
  await f.status(b.task.id, "in_progress", "return-b");
  assert.equal(f.taskBoard.task(a.task.id).workflowStatus, "in_progress");
  assert.equal(f.taskBoard.task(b.task.id).workflowStatus, "in_progress");
});

test("a conflict diagnostic longer than 4000 characters still has a confirmed terminal outcome", async (t) => {
  const f = await fixture(t);
  const a = await f.create("Large conflict");
  f.taskGitWorkspaces.snapshotAndMergeOwned = async () => ({
    snapshot: { projectRoot: a.root, headCommit: "a".repeat(40) },
    integration: { integrated: false, devRestored: true,
      conflicts: Array.from({ length: 90 }, (_, i) => `src/long-directory-name/module-${i}.mjs`),
      dev: { headCommit: "b".repeat(40) } },
  });
  await assert.rejects(f.status(a.task.id, "testing", "large-conflict"), (error) => {
    assert.ok(error instanceof TaskIntegrationConflictError);
    assert.ok(error.message.length > 4000);
    return true;
  });
  assert.equal(f.taskBoard.lifecycleTransition("large-conflict").phase, "failed");
});

for (const committed of [false, true]) test(`old conflict keeps immutable accepted code (committed=${committed})`, async (t) => {
  const f = await fixture(t);
  const a = await f.create("A"), b = await f.create("B");
  await writeFile(path.join(a.root, "app.txt"), "A\n");
  const testedA = await f.status(a.task.id, "testing", "test-a");
  await writeFile(path.join(b.root, "app.txt"), "B\n");
  await assert.rejects(f.status(b.task.id, "testing", "conflict-b"), TaskIntegrationConflictError);
  const d1 = await git(f.primary, "rev-parse", "dev");
  const bBefore = await git(b.root, "rev-parse", "HEAD");
  await assert.rejects(git(b.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-commit", d1));
  await writeFile(path.join(b.root, "app.txt"), "A and B\n");
  if (committed) {
    await git(b.root, "add", "app.txt");
    await git(b.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "Resolve B");
  }
  await f.status(a.task.id, "in_progress", "return-a");
  const before = await git(f.primary, "rev-parse", "dev");
  assert.equal(before, d1);
  const acceptedA = f.taskBoard.task(a.task.id).gitReferences;
  const resolved = await f.status(b.task.id, "testing", "finish-b");
  const result = resolved.task.gitReferences[0].resultCommit;
  assert.equal(await git(b.root, "show", "-s", "--format=%P", result), `${bBefore} ${d1}`);
  assert.equal(await git(b.root, "show", `${result}:app.txt`), "A and B");
  assert.equal(await git(f.primary, "show", `${testedA.task.gitReferences[0].resultCommit}:app.txt`), "A");
  assert.deepEqual(f.taskBoard.task(a.task.id).gitReferences, acceptedA);
  await git(f.primary, "merge-base", "--is-ancestor", before, "dev");
  await git(f.primary, "merge-base", "--is-ancestor", testedA.task.gitReferences[0].resultCommit, "dev");
});

test("correction leaves another Task pending operation untouched", async (t) => {
  const f = await fixture(t);
  const a = await f.create("A");
  await writeFile(path.join(a.root, "a.txt"), "A\n");
  const testedA = await f.status(a.task.id, "testing", "test-a");
  const b = await f.create("B");
  await git(b.root, "merge", "--ff-only", testedA.task.gitReferences[0].resultCommit);
  await writeFile(path.join(b.root, "b.txt"), "B\n");
  await f.status(b.task.id, "testing", "test-b");
  f.taskBoard.beginLifecycleTransition({ id: b.task.id, operationId: "foreign-b", kind: "workflow",
    targetWorkflowStatus: "in_progress", expectedRevision: f.taskBoard.task(b.task.id).revision });
  const before = await git(f.primary, "rev-parse", "dev");
  const returned = await f.status(a.task.id, "in_progress", "return-a");
  assert.equal(returned.acceptedResultPreserved, true);
  assert.equal(f.taskBoard.lifecycleTransition("return-a"), null);
  assert.equal(f.taskBoard.lifecycleTransition("foreign-b").phase, "pending_git");
  assert.equal(await git(f.primary, "rev-parse", "dev"), before);
});
