import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { HubMcpService } from "../../src/application/hub-mcp-service.mjs";
import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { TaskBoardLaunchService } from "../../src/application/task-board-launch-service.mjs";
import { mcpArgumentsHash } from "../../src/domain/mcp-arguments-hash.mjs";
import { DesktopTaskBoardController } from "../../src/interfaces/desktop/desktop-task-board-controller.mjs";
import { TaskLifecycleService } from "../../src/application/task-lifecycle-service.mjs";
import { createTaskBoardMutationOwner } from "../../src/application/sqlite-mutation-owner.mjs";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { createInterstreamMessage } from "../../src/domain/interstream-message.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { TaskGitWorkspaceService, runTaskGitCommand } from "../../src/infrastructure/filesystem/task-git-workspace.mjs";

const exec = promisify(execFile);
const sha = raw => createHash("sha256").update(raw).digest("hex");
async function git(cwd, ...args) {
  return String((await exec("git", args, { cwd, windowsHide: true })).stdout).trim();
}
async function commit(cwd, message) {
  await git(cwd, "add", ".");
  await git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}
async function fixture(t, { operational = false, contained = false, ambiguous = false, legacyDelete = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-direct-clean-"));
  const primary = path.join(root, "repository"), runtimeRoot = path.join(root, "historical-runtime");
  await mkdir(primary); await mkdir(runtimeRoot);
  const catalog = new WorkspaceCatalogStore({ databaseFile: path.join(root, "journal.sqlite") });
  await catalog.load();
  const store = new TaskBoardStore({ databaseFile: path.join(root, "journal.sqlite") });
  t.after(async () => { store.close(); catalog.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  await git(primary, "init", "--initial-branch=main");
  await git(primary, "config", "core.autocrlf", "false");
  const repeated = "pad1\npad2\npad3\noriginal\npad4\npad5\npad6\n";
  const originalText = ambiguous ? repeated + "separator\n" + repeated : "original\n";
  await writeFile(path.join(primary, "feature.txt"), originalText);
  await writeFile(path.join(primary, ".gitignore"), "ignored/\nWIP/\n");
  const base = await commit(primary, "original");
  await git(primary, "update-ref", "refs/remotes/origin/main", base);
  const workspace = await catalog.runMutation(() => catalog.createWorkspace({ name: "Historical", settings: {
    workingDirectory: primary, releaseWorkflowEnabled: true, taskPrefix: "HIST",
  } }));
  const stream = await catalog.runMutation(() => catalog.createStream({ workspaceId: workspace.id, name: "RM",
    settings: { releaseManager: true, workingDirectory: primary } }));
  await catalog.runMutation(() => catalog.bindThread({ provider: "codex", threadId: "rm", streamId: stream.id }));
  const board = new TaskBoardService({ store: createTaskBoardMutationOwner(store), workspaceCatalog: catalog });
  const task = store.create({ text: "Exact delivered source", bucket: "workspace", workspaceId: workspace.id });
  await board.assignWorkspaceTaskNumbers(workspace.id);
  await board.setWorkflowStatus({ id: task.id, status: "blocked" });
  let fault = false, unregisterFault = false, removals = 0, trackedCheckout;
  let durablePublication = null;
  const taskGit = new TaskGitWorkspaceService({ dataDir: path.join(root, "data"), readPublication: async () => durablePublication,
    prepareDependencies: async () => ({}), recordTiming: () => {}, runCommand: async (args, options) => {
      if (args[0] === "worktree" && args[1] === "remove" && args.at(-1) === trackedCheckout) {
        if (unregisterFault) {
          unregisterFault = false; throw Error("controlled worktree unregistration transport failure");
        }
        removals++;
      }
      if (fault && args[0] === "update-ref" && args[1] === "-d" && args[2].startsWith("refs/heads/")) {
        fault = false; throw Error("controlled branch deletion transport failure");
      }
      return runTaskGitCommand(args, options);
    } });
  if (legacyDelete) {
    // Recreate an original admitted before the worktree-contents policy.
    for (const method of ["cleanupPreview", "cleanupOwned"]) {
      const run = taskGit[method].bind(taskGit);
      taskGit[method] = (id, options) => run(id, { ...options, confirmedDelete: null });
    }
  }
  const managed = await taskGit.prepare({ taskId: task.id, taskNumber: board.task(task.id).taskNumber, projectRoot: primary });
  trackedCheckout = managed.projectRoot;
  if (!operational) await writeFile(path.join(managed.projectRoot, "feature.txt"), originalText.replace("original\n", "delivered\n"));
  const sourceCommit = operational ? base : await commit(managed.projectRoot, "source result without a Test ref");
  // A separate published commit contains the exact port after unrelated history.
  const publicationRoot = path.join(root, "publication");
  await git(primary, "worktree", "add", "-b", "publication", publicationRoot, contained ? sourceCommit : base);
  await writeFile(path.join(publicationRoot, "other.txt"), "another published Task\n");
  const publicationBaseCommit = await commit(publicationRoot, "other delivered work");
  const position = originalText.lastIndexOf("original\n");
  await writeFile(path.join(publicationRoot, "feature.txt"), ambiguous
    ? originalText.slice(0, position) + originalText.slice(position).replace("original\n", "delivered\n") : "delivered\n");
  await writeFile(path.join(publicationRoot, "CHANGELOG.md"), "Original release-owned consolidated notes\n");
  const revision = await commit(publicationRoot, "exact direct publication port");
  await git(primary, "update-ref", "refs/remotes/origin/main", revision);
  durablePublication = { revision, generation: "existing-publication", repositories: [{ root: primary, revision }] };
  const artifact = path.join(runtimeRoot, "prepared.json");
  const prepared = { revision, base, releaseId: "original-direct", prepared: { releaseId: "original-direct" },
    tree: await git(primary, "rev-parse", `${revision}^{tree}`), newManifestSha256: "a".repeat(64) };
  await writeFile(artifact, JSON.stringify(prepared));
  const run = { version: 2, runId: "original-run", status: "published", finishedAt: "2026-10-05T09:30:51Z",
    currentStep: null, error: null, identity: { mode: "direct-user-override", revision, from: base, runtimeRoot, artifact },
    progress: { expectedReleaseId: "original-direct", publicationState: { mode: "direct-user-override", revision,
      generation: "original-generation", tasks: [task.id], repositories: [{ root: primary, revision, baseCommit: base }], artifact } },
    steps: [{ id: "ready", status: "completed" }, { id: "published", status: "completed" }] };
  const runFile = path.join(runtimeRoot, "publication-status.json");
  await writeFile(runFile, JSON.stringify(run));
  const input = { runtimeRoot, publicationRunSha256: sha(await readFile(runFile)), preparedSha256: sha(await readFile(artifact)),
    sourceBaseCommit: base, sourceCommit, publicationBaseCommit };
  const lifecycle = new TaskLifecycleService({ taskBoard: board, workspaceCatalog: catalog, taskGitWorkspaces: taskGit });
  const hub = new HubMcpService({ workspaceCatalog: catalog, taskBoard: board, taskGitWorkspaces: taskGit, taskLifecycle: lifecycle,
    releasePreflight: { preflight: () => assert.fail("cleanup cannot prepare a release") },
    releasePlanner: { plan: () => assert.fail("cleanup cannot select Tasks") },
    releaseCompleter: { completeRelease: () => assert.fail("cleanup cannot publish") },
    workLog: { threadTurns: () => [] }, attachmentDirectory: root, secret: "fixture", reconcilePendingOnStartup: false });
  const token = hub.contextToken({ provider: "codex", threadId: "rm" });
  const call = (name, args) => hub.call(name, { context_token: token, ...args });
  let serial = 0;
  const envelope = operational ? { completion_mode: "operational" }
    : { completion_mode: "published_delivery", published_delivery: input };
  const preview = (extra = {}) => call("hub_task_complete", { request_id: `preview-${++serial}`, task_id: task.id,
    ...envelope, ...extra });
  const confirm = (p, id = "confirmed-original") => call("hub_task_complete", { request_id: id, task_id: task.id,
    ...envelope, confirm_cleanup: true, expected_cleanup_token: p.cleanupToken });
  return { root, primary, runtimeRoot, store, board, catalog, task, managed, taskGit, hub, token, call, preview, confirm,
    run, runFile, artifact, input, base, revision, sourceCommit,
    fault: () => { fault = true; }, failUnregister: () => { unregisterFault = true; }, get removals() { return removals; } };
}

test("direct published cleanup closes Blocked and deletes only exact published managed artifacts without a Test ref", { timeout: 45_000 }, async t => {
  const f = await fixture(t);
  const run = await readFile(f.runFile), prepared = await readFile(f.artifact);
  const ordinary = await f.call("hub_task_complete", { request_id: "ordinary-preview", task_id: f.task.id });
  assert.ok(ordinary.preview.unpublished.length);
  const p = await f.preview();
  assert.equal(p.confirmationRequired, true);
  assert.equal(p.preview.unpublished.length, 0);
  assert.deepEqual(p.preview.gitReferences, []);
  assert.ok(p.preview.deleting.some(d => d.kind === "branch" && d.name === f.managed.branch));
  const result = await f.confirm(p);
  assert.equal(result.status, "done"); assert.equal(result.workflowStatus, "blocked");
  assert.deepEqual(result.gitReferences, []);
  await assert.rejects(access(f.managed.projectRoot), { code: "ENOENT" });
  await assert.rejects(git(f.primary, "rev-parse", "--verify", `refs/heads/${f.managed.branch}`));
  assert.equal(await git(f.primary, "for-each-ref", "--format=%(refname)", `refs/agent-hub/task-bases/${f.task.id}`), "");
  assert.equal(await git(f.primary, "rev-parse", "main"), f.base);
  assert.equal(await git(f.primary, "rev-parse", "origin/main"), f.revision);
  assert.equal(await git(f.primary, "status", "--porcelain"), "");
  assert.deepEqual(await readFile(f.runFile), run); assert.deepEqual(await readFile(f.artifact), prepared);
  assert.equal((await f.confirm(p)).id, f.task.id); assert.equal(f.removals, 1);
});

test("direct publication cleanup refuses stale evidence, wrong membership, later data and stale preview before deletion", { timeout: 45_000 }, async t => {
  const f = await fixture(t), original = await readFile(f.runFile);
  const worker = await f.catalog.runMutation(() => f.catalog.createStream({ workspaceId: f.board.task(f.task.id).workspaceId,
    name: "Worker", settings: { workingDirectory: f.primary } }));
  await f.catalog.runMutation(() => f.catalog.bindThread({ provider: "codex", threadId: "worker", streamId: worker.id }));
  const ordinary = await f.preview({ context_token: f.hub.contextToken({ provider: "codex", threadId: "worker" }) });
  assert.equal(ordinary.confirmationRequired, true);
  await assert.rejects(f.preview({ published_delivery: { ...f.input, publicationRunSha256: "b".repeat(64) } }), /journal changed/);
  f.run.progress.publicationState.tasks = ["foreign-task"];
  await writeFile(f.runFile, JSON.stringify(f.run));
  await assert.rejects(f.preview({ published_delivery: { ...f.input, publicationRunSha256: sha(await readFile(f.runFile)) } }), /membership/);
  await writeFile(f.runFile, original);
  await assert.rejects(f.preview({ published_delivery: { ...f.input, sourceBaseCommit: f.sourceCommit } }), /baseline/);
  const p = await f.preview();
  await writeFile(path.join(f.managed.projectRoot, "feature.txt"), "later dirty work\n");
  await assert.rejects(f.confirm(p, "dirty-confirm"), /changed|later work/);
  await writeFile(path.join(f.managed.projectRoot, "feature.txt"), "delivered\n");
  await mkdir(path.join(f.managed.projectRoot, "ignored"));
  await writeFile(path.join(f.managed.projectRoot, "ignored/evidence.txt"), "useful WIP\n");
  await assert.rejects(f.confirm(p, "ignored-confirm"), /stale|local data|ignored/);
  await rm(path.join(f.managed.projectRoot, "ignored"), { recursive: true });
  await f.board.update({ id: f.task.id, title: "Later metadata" });
  await assert.rejects(f.confirm(p, "stale-confirm"), /stale/);
  await writeFile(path.join(f.managed.projectRoot, "feature.txt"), "later committed work\n");
  await commit(f.managed.projectRoot, "not in the old publication");
  await assert.rejects(f.preview(), /HEAD changed/);
  assert.equal(f.removals, 0); assert.equal(f.board.task(f.task.id).status, "open");
  assert.deepEqual(f.board.task(f.task.id).gitReferences, []);
  assert.equal(await readFile(path.join(f.managed.projectRoot, "feature.txt"), "utf8"), "later committed work\n");
});

test("direct cleanup refuses an unsealed historical Complete without settling it or deleting source", { timeout: 45_000 }, async t => {
  const f = await fixture(t);
  const ordinary = await f.call("hub_task_complete", { request_id: "old-preview", task_id: f.task.id });
  await assert.rejects(f.call("hub_task_complete", { request_id: "old-unsealed-complete", task_id: f.task.id,
    confirm_cleanup: true, expected_cleanup_token: ordinary.cleanupToken }), /before Test|workflow|published|release|Complete/i);
  const old = JSON.stringify(f.catalog.mcpOperation("old-unsealed-complete"));
  await assert.rejects(f.call("hub_task_operation_reconcile", { request_id: "unsealed", task_id: f.task.id,
    operation_request_id: "old-unsealed-complete", confirm_reconcile: true }), /unsealed originals remain unknown/);
  assert.equal(JSON.stringify(f.catalog.mcpOperation("old-unsealed-complete")), old);
  assert.equal(f.removals, 0);
  assert.equal(f.board.task(f.task.id).status, "open");
  assert.equal(await git(f.managed.projectRoot, "rev-parse", "HEAD"), f.sourceCommit);
});

test("direct cleanup reconciles its admitted original after partial deletion", { timeout: 45_000 }, async t => {
  const f = await fixture(t), p = await f.preview(); f.fault();
  await assert.rejects(f.confirm(p), /controlled branch deletion/);
  assert.equal(f.board.task(f.task.id).status, "open");
  assert.equal(f.board.lifecycleTransition("confirmed-original").phase, "cleanup");
  const original = f.catalog.mcpOperation("confirmed-original");
  assert.ok(["unknown", "pending"].includes(original.status));
  const done = await f.call("hub_task_operation_reconcile", { request_id: "original-reconcile", task_id: f.task.id,
    operation_request_id: "confirmed-original", confirm_reconcile: true, project_root: f.primary });
  assert.equal(done.outcome, "COMPLETED"); assert.equal(done.result.status, "done");
  assert.equal(f.catalog.mcpOperation("confirmed-original").status, "succeeded");
  assert.equal(f.removals, 1);
  await assert.rejects(git(f.primary, "rev-parse", "--verify", `refs/heads/${f.managed.branch}`));
  const again = await f.call("hub_task_operation_reconcile", { request_id: "original-readback", task_id: f.task.id,
    operation_request_id: "confirmed-original", confirm_reconcile: true });
  assert.equal(again.result.id, f.task.id); assert.equal(f.removals, 1);
  assert.deepEqual(again.result, done.result);
});

test("direct cleanup recovers an already committed original outcome after a lost MCP reply without replaying Git", { timeout: 45_000 }, async t => {
  const f = await fixture(t), p = await f.preview();
  const complete = f.catalog.completeMcpOperation.bind(f.catalog);
  let lost = false;
  f.catalog.completeMcpOperation = (id, ...args) => {
    if (id === "confirmed-original" && !lost) { lost = true; throw Error("controlled lost terminal MCP write"); }
    return complete(id, ...args);
  };
  await assert.rejects(f.confirm(p), /effect completed but receipt reconciliation is required/);
  assert.equal(f.board.task(f.task.id).status, "done");
  assert.equal(f.board.lifecycleOutcome("confirmed-original").kind, "complete");
  const recovered = await f.call("hub_task_operation_reconcile", { request_id: "lost-reply-reconcile", task_id: f.task.id,
    operation_request_id: "confirmed-original", confirm_reconcile: true });
  assert.equal(recovered.result.id, f.task.id); assert.equal(f.removals, 1);
  assert.equal(f.catalog.mcpOperation("confirmed-original").status, "succeeded");
});

test("completed operational Task deletes zero-own-delta artifacts and resumes its exact partial cleanup without fake Test", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true }), p = await f.preview();
  assert.equal(p.preview.publishedDelivery.kind, "operational-zero-own-cleanup-v1");
  assert.equal(p.preview.unpublished.length, 0); assert.deepEqual(p.preview.gitReferences, []);
  f.fault(); await assert.rejects(f.confirm(p), /controlled branch deletion/);
  const done = await f.call("hub_task_operation_reconcile", { request_id: "operational-original-reconcile", task_id: f.task.id,
    operation_request_id: "confirmed-original", confirm_reconcile: true });
  assert.equal(done.result.status, "done"); assert.equal(done.result.workflowStatus, "blocked");
  assert.deepEqual(done.result.gitReferences, []); assert.equal(f.removals, 1);
  await assert.rejects(access(f.managed.projectRoot), { code: "ENOENT" });
  await assert.rejects(git(f.primary, "rev-parse", "--verify", `refs/heads/${f.managed.branch}`));
  assert.equal(await git(f.primary, "rev-parse", "main"), f.base);
});

test("operational completion preserves ignored artifacts and refuses any own source commit", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true }), p = await f.preview();
  await mkdir(path.join(f.managed.projectRoot, "ignored"));
  await writeFile(path.join(f.managed.projectRoot, "ignored/result.txt"), "valuable operational evidence\n");
  await assert.rejects(f.confirm(p, "operational-ignored"), /stale|local data/);
  assert.equal(await readFile(path.join(f.managed.projectRoot, "ignored/result.txt"), "utf8"), "valuable operational evidence\n");
  await rm(path.join(f.managed.projectRoot, "ignored"), { recursive: true });
  await writeFile(path.join(f.managed.projectRoot, "feature.txt"), "unpublished implementation\n");
  await commit(f.managed.projectRoot, "not operational");
  await assert.rejects(f.preview(), /zero own source commits/);
  assert.equal(f.removals, 0); assert.equal(f.board.task(f.task.id).status, "open");
});

test("operational cleanup of an already closed service preserves the complete card and original completion time", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true });
  await f.board.complete({ id: f.task.id });
  const before = f.board.task(f.task.id), p = await f.preview();
  await f.confirm(p);
  assert.deepEqual(f.board.task(f.task.id), before);
  await assert.rejects(access(f.managed.projectRoot), { code: "ENOENT" });
  assert.equal(f.removals, 1);
});

test("direct delivery membership permits an entire source result actually contained in the original publication", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { contained: true }), p = await f.preview();
  assert.equal(p.preview.publishedDelivery.projection, "published-ancestry");
  assert.equal((await f.confirm(p)).status, "done");
  assert.equal(f.removals, 1); assert.deepEqual(f.board.task(f.task.id).gitReferences, []);
});

test("confirmed Delete removes ignored local files and leaves neighboring data and junction targets intact", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true });
  const taskRoot = f.managed.projectRoot;
  await writeFile(path.join(taskRoot, ".gitignore"), "ignored/\nWIP/\nnode_modules/\n*.local\n");
  for (const name of ["ignored", "WIP", "node_modules"]) {
    await mkdir(path.join(taskRoot, name), { recursive: true });
    await writeFile(path.join(taskRoot, name, "private.txt"), name);
  }
  await writeFile(path.join(taskRoot, "settings.local"), "local settings");
  await git(f.primary, "merge", "--ff-only", f.revision);
  const neighbor = f.store.create({ text: "Separate task", workspaceId: f.task.workspaceId, bucket: "workspace" });
  const other = await f.taskGit.prepare({ taskId: neighbor.id, projectRoot: f.primary });
  const outside = path.join(other.projectRoot, "keep.txt");
  await writeFile(outside, "neighbor bytes");
  await symlink(other.projectRoot, path.join(taskRoot, "ignored", "external"),
    process.platform === "win32" ? "junction" : "dir");

  const desktop = new DesktopTaskBoardController({ taskBoard: f.board, workspaceCatalog: f.catalog,
    taskLauncher: {}, taskLifecycle: f.hub.taskLifecycle, hubMcpService: f.hub, snapshot: () => ({}) });
  const id = f.task.id;
  const read = ({ requestId, argumentsHash }) => desktop.read({ id, operationRequestId: requestId, argumentsHash });
  const submit = async (operationId, params = {}) => {
    const { taskOperation } = await desktop.remove({ id, operationId, ...params }, { taskOperationReceipt: true });
    assert.equal(taskOperation.actorKind, "authenticated-user");
    return taskOperation;
  };
  const outcome = async taskOperation => {
    let original = read(taskOperation).operation;
    while (original.taskOperation.active) {
      await delay(10);
      original = read(taskOperation).operation;
    }
    return original;
  };
  const previewReceipt = await outcome(await submit("local-files-preview"));
  assert.equal(previewReceipt.taskOperation.status, "succeeded", previewReceipt.taskOperation.error);
  const p = previewReceipt.result;
  assert.deepEqual(new Set(p.preview.workspaces[0].ignoredPaths),
    new Set(["ignored/", "WIP/", "node_modules/", "settings.local"]));
  assert.equal(f.removals, 0);
  const confirmation = { confirmCleanup: true, expectedCleanupToken: p.cleanupToken };
  const taskContainer = path.dirname(taskRoot), originalContainer = path.join(f.root, "original-container");
  await rename(taskContainer, originalContainer);
  await symlink(path.dirname(other.projectRoot), taskContainer, process.platform === "win32" ? "junction" : "dir");
  const refused = await outcome(await submit("redirected-container-delete", confirmation));
  assert.match(refused.taskOperation.error, /not plain/);
  assert.equal(await readFile(outside, "utf8"), "neighbor bytes");
  await rm(taskContainer);
  await rename(originalContainer, taskContainer);
  const cardRemoved = Promise.withResolvers(), settleReceipt = Promise.withResolvers();
  const completeMcpOperation = f.catalog.completeMcpOperation.bind(f.catalog);
  f.catalog.completeMcpOperation = async (operationId, ...args) => {
    if (operationId === "local-files-delete") {
      cardRemoved.resolve();
      await settleReceipt.promise;
    }
    return completeMcpOperation(operationId, ...args);
  };
  const original = await submit("local-files-delete", confirmation);
  try {
    await cardRemoved.promise;
    const pending = read(original);
    assert.equal(pending.task, null);
    assert.equal(pending.operation.taskOperation.status, "pending");
    assert.equal(pending.operation.taskOperation.active, true);
  } finally {
    settleReceipt.resolve();
  }
  const deleted = await outcome(original);
  assert.equal(deleted.taskOperation.status, "succeeded", deleted.taskOperation.error);
  assert.equal(deleted.result.deleted, true);
  assert.equal(f.board.task(id, { required: false }), null);
  await assert.rejects(access(path.dirname(taskRoot)), { code: "ENOENT" });
  await assert.rejects(git(f.primary, "rev-parse", "--verify", `refs/heads/${f.managed.branch}`));
  assert.equal(await readFile(outside, "utf8"), "neighbor bytes");
  assert.equal(await git(other.projectRoot, "rev-parse", "HEAD"), f.revision);
  assert.equal(f.board.task(neighbor.id).id, neighbor.id);
  assert.deepEqual(read(original).operation, deleted);
  assert.equal(f.removals, 1);
});

test("original confirmed Delete resumes after artifact retirement with preserved dirty bytes and keeps its failed history", { timeout: 60_000 }, async t => {
  const f = await fixture(t, { operational: true, legacyDelete: true });
  const relativePath = "feature.txt", retainedPath = path.join(f.root, "retained-original.txt");
  const value = "original saved useful edit\n";
  await writeFile(path.join(f.managed.projectRoot, relativePath), value);
  await writeFile(retainedPath, value);
  await mkdir(path.join(f.managed.projectRoot, "ignored"));
  await writeFile(path.join(f.managed.projectRoot, "ignored/reproducible.txt"), "owned temporary artifact\n");
  const p = await f.call("hub_task_delete", { request_id: "delete-preview", task_id: f.task.id });
  await assert.rejects(f.call("hub_task_delete", { request_id: "delete-original", task_id: f.task.id,
    confirm_cleanup: true, expected_cleanup_token: p.cleanupToken }), /ignored local data/);
  assert.equal(f.board.lifecycleTransition("delete-original").phase, "failed");
  const original = JSON.stringify(f.catalog.mcpOperation("delete-original"));
  await rm(path.join(f.managed.projectRoot, "ignored"), { recursive: true });
  const files = [{ projectRoot: f.managed.projectRoot, relativePath, retainedPath, sha256: sha(value) }];
  const reconcile = (id, extra = {}) => f.call("hub_task_operation_reconcile", { request_id: id, task_id: f.task.id,
    operation_request_id: "delete-original", cleanup_preview_request_id: "delete-preview", cleanup_preserved_files: files,
    confirm_reconcile: true, ...extra });
  await assert.rejects(reconcile("missing-copy", { cleanup_preserved_files: [] }), /no exact preserved copy/);
  assert.equal(f.catalog.mcpOperation("missing-copy").status, "failed");
  await writeFile(retainedPath, "changed retained file\n");
  await assert.rejects(reconcile("changed-copy"), /hash changed/);
  await writeFile(retainedPath, value);
  await writeFile(path.join(f.managed.projectRoot, relativePath), "new unsaved edit\n");
  await assert.rejects(reconcile("changed-source"), /differs from its preserved file/);
  await writeFile(path.join(f.managed.projectRoot, relativePath), value);
  assert.equal(JSON.stringify(f.catalog.mcpOperation("delete-original")), original); assert.equal(f.removals, 0);
  f.fault(); await assert.rejects(reconcile("partial-cleanup"), /controlled branch deletion/);
  assert.equal(f.board.lifecycleTransition("delete-original").phase, "cleanup");
  const completed = await reconcile("finish-original");
  assert.equal(completed.outcome, "COMPLETED"); assert.equal(completed.result.deleted, true);
  assert.equal("rawText" in completed.result.task, false);
  assert.equal(f.catalog.mcpOperation("delete-original").status, "succeeded"); assert.equal(f.removals, 1);
  assert.equal(f.board.lifecycleOutcome("delete-original").result.evidence.cleanupForward.originalFailure.phase, "failed");
  assert.match(f.board.lifecycleOutcome("delete-original").result.evidence.cleanupForward.originalFailure.error, /ignored local data/);
  assert.equal(await readFile(retainedPath, "utf8"), value);
  assert.deepEqual((await reconcile("original-readback")).result, completed.result); assert.equal(f.removals, 1);
});

test("original Delete continuation rejects Task drift and a different successful preview", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true, legacyDelete: true });
  await mkdir(path.join(f.managed.projectRoot, "ignored"));
  await writeFile(path.join(f.managed.projectRoot, "ignored/temp.txt"), "owned artifact\n");
  const p = await f.call("hub_task_delete", { request_id: "preview-one", task_id: f.task.id });
  await assert.rejects(f.call("hub_task_delete", { request_id: "original-delete", task_id: f.task.id,
    confirm_cleanup: true, expected_cleanup_token: p.cleanupToken }), /ignored local data/);
  const original = JSON.stringify(f.catalog.mcpOperation("original-delete"));
  await rm(path.join(f.managed.projectRoot, "ignored"), { recursive: true });
  await f.call("hub_task_delete", { request_id: "preview-two", task_id: f.task.id });
  const reconcile = (id, preview) => f.call("hub_task_operation_reconcile", { request_id: id, task_id: f.task.id,
    operation_request_id: "original-delete", cleanup_preview_request_id: preview, confirm_reconcile: true });
  await assert.rejects(reconcile("wrong-preview", "preview-two"), /argument hash/);
  await f.board.update({ id: f.task.id, title: "changed after original admission" });
  await assert.rejects(reconcile("task-drift", "preview-one"), /Task\/CAS changed/);
  assert.equal(JSON.stringify(f.catalog.mcpOperation("original-delete")), original);
  assert.equal(f.removals, 0); await access(f.managed.projectRoot);
});

test("confirmed Delete continues its original after the files are removed and Git unregistration fails", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true });
  await mkdir(path.join(f.managed.projectRoot, "ignored"));
  await writeFile(path.join(f.managed.projectRoot, "ignored/temporary.txt"), "reproducible fixture artifact\n");
  const p = await f.call("hub_task_delete", { request_id: "partial-preview", task_id: f.task.id });
  const original = { request_id: "partial-delete", task_id: f.task.id, confirm_cleanup: true, expected_cleanup_token: p.cleanupToken };
  f.failUnregister();
  await assert.rejects(f.call("hub_task_delete", original), /controlled worktree unregistration/);
  await assert.rejects(access(f.managed.projectRoot), { code: "ENOENT" });
  assert.equal(f.board.task(f.task.id).status, "open");
  assert.match(await git(f.primary, "worktree", "list", "--porcelain"), new RegExp(f.managed.branch, "u"));
  const result = await f.call("hub_task_operation_reconcile", { request_id: "partial-original-reconcile", task_id: f.task.id,
    operation_request_id: original.request_id, cleanup_preview_request_id: "partial-preview", project_root: f.primary, confirm_reconcile: true });
  assert.equal(result.outcome, "COMPLETED"); assert.equal(result.result.deleted, true);
  assert.match(await git(f.primary, "worktree", "list", "--porcelain"), /branch refs\/heads\/main/u);
  assert.doesNotMatch(await git(f.primary, "worktree", "list", "--porcelain"), new RegExp(f.managed.branch, "u"));
  const repeated = await f.call("hub_task_operation_get", { task_id: f.task.id, operation_request_id: original.request_id,
    expected_arguments_hash: f.catalog.mcpOperation(original.request_id).argumentsHash });
  assert.deepEqual(repeated.result, {
    ...JSON.parse(JSON.stringify(result.result)),
    operatorReconciliation: { kind: "confirmed-delete-forward-v1", lifecycleOperationId: original.request_id },
  });
  assert.equal(repeated.taskOperation.status, "succeeded"); assert.equal(f.removals, 1);
});

test("confirmed Delete retains a locked Git worktree and its local files", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true });
  const root = f.managed.projectRoot;
  await writeFile(path.join(root, "WIP", "fixture.txt"), "local data");
  await git(f.primary, "worktree", "lock", "--reason", "fixture lock", root);
  const p = await f.call("hub_task_delete", { request_id: "locked-preview", task_id: f.task.id });
  await assert.rejects(f.call("hub_task_delete", { request_id: "locked-delete", task_id: f.task.id,
    confirm_cleanup: true, expected_cleanup_token: p.cleanupToken }), /worktree is locked/);
  assert.equal(f.board.task(f.task.id).status, "open");
  assert.equal(await readFile(path.join(root, "WIP", "fixture.txt"), "utf8"), "local data");
  assert.equal(await readFile(path.join(root, "feature.txt"), "utf8"), "original\n");
  assert.equal(await git(root, "rev-parse", "HEAD"), f.base);
  assert.equal(f.removals, 0);
  assert.equal(f.board.lifecycleTransition("locked-delete").evidence.deleteWorktrees, undefined);
});

for (const heldPath of ["ignored/held.txt", ".git"]) test(
  `original Delete removes the pinned remainder after Windows releases ${heldPath}`,
  { timeout: 45_000, skip: process.platform !== "win32" }, async t => {
    const f = await fixture(t, { operational: true });
    const root = f.managed.projectRoot;
    await mkdir(path.join(root, "ignored"));
    await writeFile(path.join(root, "ignored", "held.txt"), "fixture local data");
    const helper = execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
      "$file = [IO.File]::Open($env:HUB741_FIXTURE_HOLD, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)",
      'try { [Console]::WriteLine("held"); [void][Console]::ReadLine() } finally { $file.Dispose() }',
    ].join("\n")], { windowsHide: true, env: { ...process.env, HUB741_FIXTURE_HOLD: path.join(root, heldPath) } });
    const exit = once(helper, "close");
    const lines = createInterface({ input: helper.stdout });
    const task_id = f.task.id;
    try {
      const [ready] = await once(lines, "line");
      assert.equal(ready, "held");
      const p = await f.call("hub_task_delete", { request_id: "sharing-preview", task_id });
      await assert.rejects(f.call("hub_task_delete", { request_id: "sharing-delete", task_id,
        confirm_cleanup: true, expected_cleanup_token: p.cleanupToken }), /EBUSY|EPERM/u);
      const expected = heldPath === ".git" ? [".git"] : ["ignored"];
      for (let attempts = 0; attempts < 20; attempts++) {
        const entries = await readdir(root);
        if (entries.length === 1 && entries[0] === expected[0]) break;
        await delay(100);
      }
      assert.deepEqual(await readdir(root), expected);
      assert.equal(f.board.task(task_id).status, "open");
      assert.equal(f.board.lifecycleTransition("sharing-delete").evidence.deleteWorktrees.length, 1);
    } finally {
      helper.stdin.end("\n");
      await exit;
      lines.close();
    }
    const reconcile = request_id => f.call("hub_task_operation_reconcile", {
      request_id, task_id, operation_request_id: "sharing-delete",
      cleanup_preview_request_id: "sharing-preview", confirm_reconcile: true,
    });
    const remainder = path.join(f.root, "original-remainder");
    await rename(root, remainder);
    await mkdir(root);
    await writeFile(path.join(root, "keep.txt"), "replacement");
    await assert.rejects(reconcile("sharing-replacement"), /directory identity changed/u);
    assert.equal(await readFile(path.join(root, "keep.txt"), "utf8"), "replacement");
    assert.equal(f.catalog.mcpOperation("sharing-delete").status, "unknown");
    await rm(root, { recursive: true });
    await rename(remainder, root);
    const result = await reconcile("sharing-reconcile");
    assert.equal(result.result.deleted, true);
    assert.equal(f.catalog.mcpOperation("sharing-delete").status, "succeeded");
    await assert.rejects(access(root), { code: "ENOENT" });
    assert.equal(f.removals, 1);
  },
);

test("closed service cleanup reuses its canonical closure for a historical repository instead of today's publication", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true });
  const child = f.store.create({ text: "Published fixture result", bucket: "workspace", workspaceId: f.board.task(f.task.id).workspaceId });
  await f.board.setWorkflowStatus({ id: child.id, status: "done" }); await f.board.complete({ id: child.id });
  await f.board.updateChecklist({ id: f.task.id, operation: "add", text: "Published fixture child", expectedRevision: f.board.task(f.task.id).revision, requestId: "add-child" });
  await f.board.updateChecklist({ id: f.task.id, operation: "link", itemId: f.board.task(f.task.id).checklist[0].id,
    linkedTaskId: child.id, expectedRevision: f.board.task(f.task.id).revision, requestId: "link-child" });
  const actual = f.taskGit.publishedReleaseServiceEvidenceOwned;
  // Controlled existing reader port: this test covers consumption of its
  // canonical lifecycle outcome. Actual archived-manifest verification is the
  // separately maintained HUB-360 owner coverage, not simulated publication.
  f.taskGit.publishedReleaseServiceEvidenceOwned = async ({ source }) => ({ version: 1, mode: "published_release_service",
    source: { taskId: source.id, taskRevision: source.revision }, publicationGeneration: "original-published-generation",
    publishedRevision: f.revision, preserving: [{ projectRoot: f.primary, branch: f.managed.branch, headCommit: f.base }] });
  const args = { task_id: f.task.id, completion_mode: "published_release_service" };
  const p = await f.call("hub_task_complete", { ...args, request_id: "service-close-preview" });
  await f.call("hub_task_complete", { ...args, request_id: "service-close-original", confirm_cleanup: true, expected_cleanup_token: p.cleanupToken });
  f.taskGit.publishedReleaseServiceEvidenceOwned = actual;
  f.taskGit.readPublication = async () => null;
  const before = f.board.task(f.task.id);
  await assert.rejects(f.preview({ completed_operation_request_id: "not-its-closure" }), /canonical closed outcome/);
  const cleanup = await f.preview({ completed_operation_request_id: "service-close-original" });
  await f.call("hub_task_complete", { task_id: f.task.id, completion_mode: "operational",
    completed_operation_request_id: "service-close-original", request_id: "closed-source-cleanup",
    confirm_cleanup: true, expected_cleanup_token: cleanup.cleanupToken });
  assert.deepEqual(f.board.task(f.task.id), before); assert.equal(f.removals, 1);
});

test("ordinary retained archive closes a metadata-only service without its publication receipt, and keeps task Git", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true });
  const workspaceId = f.board.task(f.task.id).workspaceId;
  const service = f.store.create({ text: "Metadata-only release", bucket: "workspace", workspaceId });
  await f.board.recordTaskGitReference({ taskId: f.task.id, projectRoot: f.primary, branch: f.managed.branch,
    resultSnapshot: { repoRoot: f.primary, tree: f.base } });
  await f.board.setWorkflowStatus({ id: f.task.id, status: "done" });
  await f.board.complete({ id: f.task.id });
  await f.board.updateChecklist({ id: service.id, operation: "add", text: "Published member",
    expectedRevision: service.revision, requestId: "service-checklist-add" });
  const checklistItem = f.board.task(service.id).checklist[0];
  await f.board.updateChecklist({ id: service.id, operation: "link", itemId: checklistItem.id,
    linkedTaskId: f.task.id, expectedRevision: f.board.task(service.id).revision, requestId: "service-checklist-link" });
  await assert.rejects(f.call("hub_task_complete", { task_id: service.id, completion_mode: "published_release_service",
    request_id: "service-no-proof" }), /Metadata-only release service requires its exact completed original/u);
  const args = { task_id: service.id, completion_mode: "archive", retain_artifacts: true };
  const preview = await f.call("hub_task_complete", { ...args, request_id: "ordinary-card-preview" });
  assert.equal(preview.preview.retainedWithoutCleanup, true);
  const inventory = f.taskGit.archiveCleanupPreview.bind(f.taskGit);
  let gitPreviews = 0;
  f.taskGit.archiveCleanupPreview = (...input) => {
    gitPreviews++;
    return inventory(...input);
  };
  await f.board.setWorkflowStatus({ id: service.id, status: "blocked" });
  const stale = { ...args, request_id: "ordinary-card-stale", confirm_cleanup: true, expected_cleanup_token: preview.cleanupToken };
  await assert.rejects(f.call("hub_task_complete", stale), /confirmation is stale/u);
  assert.equal(gitPreviews, 0);
  assert.notEqual(f.board.task(service.id).status, "done");
  assert.equal(f.catalog.mcpOperation(stale.request_id).status, "failed");
  const nextPreview = await f.call("hub_task_complete", { ...args, request_id: "ordinary-card-fresh-preview" });
  const close = { ...args, request_id: "ordinary-card-close", confirm_cleanup: true, expected_cleanup_token: nextPreview.cleanupToken };
  const [first, duplicate] = await Promise.all([f.call("hub_task_complete", close), f.call("hub_task_complete", close)]);
  assert.equal(JSON.stringify(duplicate), JSON.stringify(first));
  assert.equal(first.status, "done");
  assert.equal(first.workflowStatus, "blocked");
  assert.equal(gitPreviews, 0);
  assert.equal(f.board.task(service.id).checklist[0].linkedTaskId, f.task.id);
  const head = await git(f.primary, "rev-parse", `refs/heads/${f.managed.branch}`);
  await access(path.join(f.managed.projectRoot, "feature.txt"));
  assert.equal(head, f.sourceCommit);
  assert.equal(f.removals, 0);
});

test("legacy retained-inventory archive still honors its original confirmation", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true });
  const args = { task_id: f.task.id, completion_mode: "archive", retain_artifacts: true };
  const historical = await f.hub.taskLifecycle.complete({ taskId: f.task.id, operationId: "legacy-archive-preview",
    completionMode: "archive", retainArtifacts: true, inventoryRetainedArtifacts: true });
  assert.match(historical.cleanupToken, /^[a-f0-9]{64}$/u);
  const close = { ...args, request_id: "legacy-retained-inventory-close", confirm_cleanup: true,
    expected_cleanup_token: historical.cleanupToken };
  const result = await f.call("hub_task_complete", close);
  assert.equal(result.status, "done");
  assert.equal(result.archive.retainedWithoutCleanup, undefined);
  assert.deepEqual(await f.call("hub_task_complete", close), JSON.parse(JSON.stringify(result)));
  assert.equal(f.removals, 0);
});

test("MCP reassigns an active or archived Task atomically and fences late results without a second launch", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true });
  const workspaceId = f.board.task(f.task.id).workspaceId;
  const old = f.catalog.hierarchy().find(w => w.id === workspaceId).streams[0];
  const targets = await Promise.all(["Next", "Third"].map(name => f.catalog.runMutation(() =>
    f.catalog.createStream({ workspaceId, name }))));
  await f.catalog.runMutation(() => f.catalog.bindThread({ provider: "codex", threadId: "next", streamId: targets[0].id }));
  const binding = { workspaceId, streamId: old.id, provider: "codex", threadId: "rm", turnId: "old-turn", operationId: "original-claim" };
  await f.board.claim({ id: f.task.id, ...binding });
  await f.board.setWorkflowStatus({ id: f.task.id, status: "testing" });
  await f.board.recordTaskGitReference({ taskId: f.task.id, projectRoot: f.primary, branch: f.managed.branch,
    resultSnapshot: { repoRoot: f.primary, tree: f.sourceCommit } });
  const original = f.board.task(f.task.id);
  const sent = [];
  const launcher = new TaskBoardLaunchService({
    taskBoard: f.board, workspaceCatalog: f.catalog,
    activeRuns: () => [{ streamId: old.id }],
    deferredInputs: () => [{ provider: "codex", threadId: "rm" }],
    taskGitWorkspaces: { prepare: () => assert.fail("busy checkout must not be prepared for a second executor") },
    dispatchCommand: () => assert.fail("busy reassignment must not start a provider"),
    sendMessage: async (input, context) => {
      await context.bindInterstreamAuditContent(input.text);
      sent.push(input);
      return { accepted: true };
    },
  });
  f.hub.setTaskLauncher((params, context) => launcher.start(params, context));
  const request = { task_id: f.task.id, stream_id: targets[0].id, confirm_launch: true,
    expected_task_revision: original.revision, request_id: "move-busy" };
  const race = await Promise.allSettled([
    f.call("hub_task_reassign", request),
    f.call("hub_task_reassign", { ...request, request_id: "competing-revision", stream_id: targets[1].id }),
  ]);
  assert.equal(race.filter(x => x.status === "fulfilled").length, 1);
  const winner = race[0].status === "fulfilled" ? request
    : { ...request, request_id: "competing-revision", stream_id: targets[1].id };
  const result = race.find(x => x.status === "fulfilled").value;
  assert.equal(result.assignment.launchStatus, "separate-start");
  assert.equal(result.task.workflowStatus, original.workflowStatus);
  assert.equal(result.task.status, original.status);
  assert.equal(result.task.streamId, winner.stream_id);
  assert.deepEqual(await f.call("hub_task_reassign", winner), JSON.parse(JSON.stringify(result)));
  assert.deepEqual(sent, []);
  await f.board.recordTaskTurn({ taskId: f.task.id, ...binding, projectRoot: f.primary, summary: "Late old turn",
    changedFiles: [{ path: "feature.txt", operation: "modified", projectRoot: f.primary, turnId: binding.turnId }],
    resultSnapshot: { repoRoot: f.primary, tree: "a".repeat(40) } });
  assert.equal(f.board.task(f.task.id).workLog[0].summary, "Late old turn");
  assert.deepEqual(f.board.task(f.task.id).gitReferences, original.gitReferences);
  const desktop = new DesktopTaskBoardController({ taskBoard: f.board, workspaceCatalog: f.catalog,
    taskLauncher: launcher, taskLifecycle: f.hub.taskLifecycle, snapshot: () => ({ boardTasks: f.board.snapshot() }) });
  const archive = { id: f.task.id, completionMode: "archive", retainArtifacts: true };
  await writeFile(path.join(f.managed.projectRoot, "private-wip.txt"), "unfinished work");
  const preview = await desktop.complete(archive, { commandId: "archive-after-transfer-preview" });
  const close = await desktop.complete({ ...archive, confirmCleanup: true,
    expectedCleanupToken: preview.lifecycleResult.cleanupToken }, { commandId: "archive-after-transfer" });
  const closed = close.lifecycleResult;
  assert.equal(await readFile(path.join(f.managed.projectRoot, "private-wip.txt"), "utf8"), "unfinished work");
  const reassigned = await f.call("hub_task_reassign", { ...request, request_id: "move-archived",
    stream_id: winner.stream_id === targets[0].id ? targets[1].id : targets[0].id,
    expected_task_revision: closed.revision });
  assert.equal(reassigned.task.status, "done");
  assert.equal(reassigned.task.workflowStatus, original.workflowStatus);
  assert.equal(reassigned.task.completedAt, closed.completedAt);
  assert.notEqual(reassigned.task.streamId, winner.stream_id);
  assert.deepEqual(await f.call("hub_task_reassign", winner), JSON.parse(JSON.stringify(result)));
  assert.equal(f.board.task(f.task.id).streamId, reassigned.task.streamId);
  assert.deepEqual(sent, []);
  const newDestination = { id: f.task.id, workspaceId, reassign: true, streamName: "New archived owner",
    expectedRevision: reassigned.task.revision, clientUserMessageId: "desktop-reassign-archived" };
  const desktopMove = await desktop.start(newDestination);
  assert.equal(desktopMove.taskAssignment.launchStatus, "separate-start");
  const current = f.board.task(f.task.id);
  assert.equal(current.status, "done");
  assert.equal(current.completedAt, closed.completedAt);
  assert.equal(f.catalog.stream(current.streamId).name, newDestination.streamName);
  await desktop.start(newDestination);
  assert.equal(f.catalog.hierarchy().find(w => w.id === workspaceId).streams.filter(s => s.name === newDestination.streamName).length, 1);
});

test("MCP startup recovers the original assignment across a later reassignment without replaying delivery", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true });
  const original = f.board.task(f.task.id);
  const workspaceId = original.workspaceId;
  const previous = f.catalog.resolveThread({ provider: "codex", threadId: "rm" }).streamId;
  const next = await f.catalog.runMutation(() => f.catalog.createStream({ workspaceId, name: "Next" }));
  const requestId = "pending-committed-assignment";
  const args = { task_id: original.id, stream_id: next.id, request_id: requestId, confirm_launch: true };
  const argumentsHash = mcpArgumentsHash(args);
  await f.catalog.runMutation(() => f.catalog.beginMcpOperation({
    requestId, argumentsHash, workspaceId, streamId: previous, provider: "codex", threadId: "rm",
    toolName: "hub_task_reassign",
  }));
  const assigned = await f.board.reassignCard({ id: original.id, workspaceId, streamId: next.id,
    operationId: requestId, argumentsHash, expectedRevision: original.revision });
  await f.board.reassignCard({ id: original.id, workspaceId, streamId: previous,
    operationId: "later-user-assignment", expectedRevision: assigned.task.revision });
  const reopened = new HubMcpService({ workspaceCatalog: f.catalog, taskBoard: f.board,
    taskLifecycle: f.hub.taskLifecycle, taskGitWorkspaces: f.taskGit,
    workLog: { threadTurns: () => [] }, attachmentDirectory: f.root, secret: "fixture" });
  reopened.setTaskLauncher(() => assert.fail("startup assignment recovery must not dispatch again"));
  const result = await reopened.call("hub_task_reassign", { ...args, context_token: f.token });
  assert.equal(result.task.streamId, next.id);
  assert.equal(result.assignment.launchStatus, "unconfirmed");
  assert.equal(f.board.task(original.id).streamId, previous);
});

test("a separate start after reassignment fences the exact owner and delivers once", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true });
  const workspaceId = f.board.task(f.task.id).workspaceId;
  const previous = f.catalog.resolveThread({ provider: "codex", threadId: "rm" }).streamId;
  const next = await f.catalog.runMutation(() => f.catalog.createStream({ workspaceId, name: "Next" }));
  const final = await f.catalog.runMutation(() => f.catalog.createStream({ workspaceId, name: "Final" }));
  await f.catalog.runMutation(() => f.catalog.bindThread({ provider: "codex", threadId: "final",
    streamId: final.id, projectRoot: f.managed.projectRoot }));
  await f.board.claim({ id: f.task.id, workspaceId, streamId: previous, provider: "codex", threadId: "rm",
    turnId: "original-work", operationId: "original-work-claim" });
  await f.board.setWorkflowStatus({ id: f.task.id, status: "testing" });
  let busy = true;
  let preparations = 0;
  const enteredSend = Promise.withResolvers(), releaseSend = Promise.withResolvers();
  const deliveries = [];
  const launcher = new TaskBoardLaunchService({
    taskBoard: f.board, workspaceCatalog: f.catalog,
    deferredInputs: () => busy ? [{ provider: "codex", threadId: "rm" }] : [],
    taskGitWorkspaces: { prepare: () => { preparations++; return f.managed; } },
    dispatchCommand: async command => assert.equal(command, "task.select"),
    sendMessage: async (input, context) => {
      if (context.bindInterstreamAuditContent) {
        await context.bindInterstreamAuditContent(createInterstreamMessage({ ...context.messageOrigin, text: input.text }));
      }
      deliveries.push(input);
      enteredSend.resolve();
      await releaseSend.promise;
      return { accepted: true };
    },
  });
  f.hub.setTaskLauncher((params, context) => launcher.start(params, context));
  const move = (stream, request_id) => f.call("hub_task_reassign", {
    task_id: f.task.id, stream_id: stream.id, confirm_launch: true, request_id,
  });
  assert.equal((await move(next, "assigned-next")).assignment.launchStatus, "separate-start");
  const assigned = await move(final, "assigned-final");
  assert.equal(assigned.assignment.launchStatus, "separate-start");
  assert.equal(assigned.task.assignedStartPending, true);
  await assert.rejects(f.board.claim({ id: f.task.id, workspaceId, streamId: previous,
    provider: "codex", threadId: "rm", turnId: "formerly-queued-turn", operationId: "late-unbound-claim" }),
  /ownership was transferred/u);
  assert.equal(f.board.task(f.task.id).revision, assigned.task.revision);
  const reopenedStore = new TaskBoardStore({ databaseFile: path.join(f.root, "journal.sqlite") });
  try {
    assert.equal(reopenedStore.task(f.task.id).startHandoffStreamId, previous);
  } finally {
    reopenedStore.close();
  }
  const args = { task_id: f.task.id, expected_task_revision: assigned.task.revision, confirm_launch: true,
    message: "Продолжи работу", request_id: "start-assigned-final" };
  await assert.rejects(f.call("hub_task_start", { ...args, request_id: "start-before-free" }), /Stream ещё работает/u);
  busy = false;
  await assert.rejects(f.call("hub_task_start", { ...args, stream_id: next.id, request_id: "start-wrong-owner" }), /current Task assignment/u);
  await assert.rejects(f.call("hub_task_start", { ...args, expected_task_revision: args.expected_task_revision - 1,
    request_id: "start-stale-owner" }), /revision conflict/u);
  assert.equal(preparations, 0);
  const started = f.call("hub_task_start", args);
  const replay = f.call("hub_task_start", args);
  await Promise.race([enteredSend.promise, started.then(() => assert.fail("start completed without delivery"))]);
  try {
    await assert.rejects(f.call("hub_task_start", { ...args, request_id: "start-concurrent" }), /revision conflict/u);
  } finally {
    releaseSend.resolve();
  }
  const [result, duplicate] = await Promise.all([started, replay]);
  assert.deepEqual(duplicate, result);
  assert.equal(result.target.streamId, final.id);
  assert.equal(result.task.workflowStatus, "testing");
  assert.equal(result.task.assignedStartPending, undefined);
  const reopened = new HubMcpService({ workspaceCatalog: f.catalog, taskBoard: f.board,
    taskLifecycle: f.hub.taskLifecycle, workLog: { threadTurns: () => [] }, attachmentDirectory: f.root, secret: "fixture" });
  reopened.setTaskLauncher(() => assert.fail("receipt replay must not reach the launcher"));
  assert.deepEqual(await reopened.call("hub_task_start", { ...args, context_token: f.token }), JSON.parse(JSON.stringify(result)));
  assert.equal(preparations, 1);
  assert.equal(deliveries.length, 1);
  assert.deepEqual(deliveries[0].taskReferences, [{ taskId: f.task.id, intent: "start" }]);
  assert.equal(deliveries[0].threadId, "final");

  const desktop = new DesktopTaskBoardController({ taskBoard: f.board, workspaceCatalog: f.catalog,
    taskLauncher: launcher, taskLifecycle: f.hub.taskLifecycle, snapshot: () => ({ boardTasks: f.board.snapshot() }) });
  const unstarted = f.store.create({ text: "Assigned before first launch", bucket: "workspace", workspaceId });
  const transfer = await desktop.start({ id: unstarted.id, workspaceId, streamId: final.id, provider: "codex",
    reassign: true, expectedRevision: unstarted.revision, clientUserMessageId: "desktop-assign-open" });
  assert.equal(transfer.taskAssignment.launchStatus, "separate-start");
  const desktopTask = f.board.task(unstarted.id);
  assert.equal(desktopTask.assignedStartPending, true);
  assert.equal(desktopTask.startHandoffStreamId, null);
  const desktopInput = { id: unstarted.id, workspaceId, streamId: final.id, provider: "codex",
    expectedRevision: desktopTask.revision, clientUserMessageId: "desktop-launch-current-owner" };
  const launched = await desktop.start(desktopInput);
  const repeated = await desktop.start(desktopInput);
  assert.deepEqual(launched.startedBoardTask, { id: unstarted.id, streamId: final.id });
  assert.deepEqual(repeated.startedBoardTask, launched.startedBoardTask);
  assert.equal(preparations, 2);
  assert.deepEqual(deliveries.map(input => input.taskReferences[0].taskId), [f.task.id, unstarted.id]);
});

test("reassignment during an admitted start waits for the queued and running destination", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true });
  const { id, workspaceId } = f.board.task(f.task.id);
  const a = f.catalog.resolveThread({ provider: "codex", threadId: "rm" }).streamId;
  const [b, c] = await f.catalog.runMutation(() => ["B", "C"].map(name => {
    const stream = f.catalog.createStream({ workspaceId, name });
    f.catalog.bindThread({ provider: "codex", threadId: name, streamId: stream.id, projectRoot: f.managed.projectRoot });
    return stream;
  }));
  await f.board.claim({ id, workspaceId, streamId: a, provider: "codex", threadId: "rm",
    turnId: "completed-a", operationId: "claim-a" });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const bThread = { provider: "codex", threadId: "B" };
  const deliveries = [];
  let bPhase = "sending";
  let prepares = 0;
  const launcher = taskBoard => new TaskBoardLaunchService({
    taskBoard, workspaceCatalog: f.catalog,
    deferredInputs: () => bPhase === "queued" ? [bThread] : [],
    activeRuns: () => bPhase === "running" ? [bThread] : [],
    taskGitWorkspaces: { prepare: () => { prepares++; return f.managed; } },
    dispatchCommand: async command => assert.equal(command, "task.select"),
    sendMessage: async (input, context) => {
      await context.bindInterstreamAuditContent(createInterstreamMessage({ ...context.messageOrigin, text: input.text }));
      deliveries.push([input.threadId, input.taskReferences[0].intent]);
      if (input.threadId === bThread.threadId) {
        entered.resolve();
        await release.promise;
        bPhase = "queued";
      }
      return { accepted: true, queued: input.threadId === bThread.threadId };
    },
  });
  const originalLauncher = launcher(f.board);
  f.hub.setTaskLauncher((params, context) => originalLauncher.start(params, context));
  const move = (stream, request_id) => f.call("hub_task_reassign", { task_id: id, stream_id: stream.id, request_id });
  const startArgs = (stream, request_id) => ({ task_id: id, stream_id: stream.id, request_id, confirm_launch: true,
    expected_task_revision: f.board.task(id).revision, message: "Continue" });
  await move(b, "admitted-race-move-b");
  const first = f.call("hub_task_start", startArgs(b, "admitted-race-start-b"));
  const firstOutcome = first.then(result => ({ result }), error => ({ error }));
  try {
    await Promise.race([entered.promise, firstOutcome.then(() => assert.fail("B did not reach delivery"))]);
    const assigned = await move(c, "admitted-race-move-c");
    assert.equal(assigned.task.streamId, c.id);
    assert.equal(assigned.assignment.launchStatus, "separate-start");
    await assert.rejects(f.call("hub_task_start", startArgs(c, "admitted-race-c-while-sending")), /Stream ещё работает/u);
  } finally {
    release.resolve();
  }
  assert.match((await firstOutcome).error?.message ?? "", /launch request does not match/u);
  assert.equal(bPhase, "queued");

  const reopenedStore = new TaskBoardStore({ databaseFile: path.join(f.root, "journal.sqlite") });
  try {
    const reopenedBoard = new TaskBoardService({ store: reopenedStore, workspaceCatalog: f.catalog });
    const reopenedLauncher = launcher(reopenedBoard);
    const reopenedHub = new HubMcpService({ workspaceCatalog: f.catalog, taskBoard: reopenedBoard,
      taskLifecycle: f.hub.taskLifecycle, workLog: { threadTurns: () => [] }, attachmentDirectory: f.root, secret: "fixture" });
    reopenedHub.setTaskLauncher((params, context) => reopenedLauncher.start(params, context));
    const startC = args => reopenedHub.call("hub_task_start", { ...args, context_token: f.token });
    await assert.rejects(startC(startArgs(c, "admitted-race-c-while-queued")), /Stream ещё работает/u);
    assert.equal(reopenedBoard.task(id).startHandoffStreamId, b.id);
    bPhase = "running";
    await assert.rejects(startC(startArgs(c, "admitted-race-c-while-running")), /Stream ещё работает/u);
    assert.deepEqual(deliveries, [["B", "start"]]);
    assert.equal(prepares, 1);
    assert.equal(reopenedBoard.task(id).streamId, c.id);

    bPhase = "finished";
    const args = startArgs(c, "admitted-race-c-after-release");
    const [result, duplicate] = await Promise.all([startC(args), startC(args)]);
    assert.equal(result.task.streamId, c.id);
    assert.equal(result.task.assignedStartPending, undefined);
    assert.deepEqual(duplicate, result);
    assert.deepEqual(deliveries, [["B", "start"], ["C", "start"]]);
    assert.equal(prepares, 2);
  } finally {
    reopenedStore.close();
  }
});

test("direct cleanup refuses identical patch lines applied to a different repeated source context", { timeout: 45_000 }, async t => {
  const f = await fixture(t, { ambiguous: true });
  await assert.rejects(f.preview(), /Ambiguous publication projection context/);
  assert.equal(f.removals, 0); assert.equal(f.board.task(f.task.id).status, "open");
  await access(f.managed.projectRoot);
});

for (const distinctWorking of [false, true]) test(`original Delete preserves every staged and working version (distinctWorking=${distinctWorking})`, { timeout: 45_000 }, async t => {
  const f = await fixture(t, { operational: true, legacyDelete: true });
  const staged = Buffer.from("unpublished staged bytes\n"), working = distinctWorking ? Buffer.from("different working bytes\n") : staged;
  const relativePath = "feature.txt", file = path.join(f.managed.projectRoot, relativePath);
  await writeFile(file, staged); await git(f.managed.projectRoot, "add", relativePath);
  await writeFile(file, working);
  const index = await git(f.managed.projectRoot, "ls-files", "--stage");
  await mkdir(path.join(f.managed.projectRoot, "ignored"));
  await writeFile(path.join(f.managed.projectRoot, "ignored/temporary.txt"), "owned fixture artifact\n");
  const p = await f.call("hub_task_delete", { request_id: "versions-preview", task_id: f.task.id });
  await assert.rejects(f.call("hub_task_delete", { request_id: "versions-original", task_id: f.task.id,
    confirm_cleanup: true, expected_cleanup_token: p.cleanupToken }), /ignored local data/);
  await rm(path.join(f.managed.projectRoot, "ignored"), { recursive: true });
  const original = f.catalog.mcpOperation("versions-original"), before = f.board.task(f.task.id);
  const copy = async (name, value) => {
    const retainedPath = path.join(f.root, name); await writeFile(retainedPath, value);
    return { projectRoot: f.managed.projectRoot, relativePath, retainedPath, sha256: sha(value) };
  };
  const workingCopy = await copy("working-copy.txt", working);
  const reconcile = (id, files) => f.call("hub_task_operation_reconcile", { request_id: id, task_id: f.task.id,
    operation_request_id: "versions-original", cleanup_preview_request_id: "versions-preview",
    cleanup_preserved_files: files, confirm_reconcile: true });
  await assert.rejects(reconcile("incomplete-versions", distinctWorking ? [workingCopy] : []), /preserved (?:copy|file)/);
  assert.equal(f.removals, 0); assert.deepEqual(f.catalog.mcpOperation("versions-original"), original);
  assert.deepEqual(f.board.task(f.task.id), before); assert.deepEqual(await readFile(file), working);
  assert.equal(await git(f.managed.projectRoot, "ls-files", "--stage"), index);
  const files = distinctWorking ? [workingCopy, await copy("staged-copy.txt", staged)] : [workingCopy];
  const completed = await reconcile("all-versions", files);
  assert.equal(completed.result.deleted, true); assert.equal(f.removals, 1);
  for (const item of files) assert.equal(sha(await readFile(item.retainedPath)), item.sha256);
  assert.deepEqual((await reconcile("versions-readback", files)).result, completed.result);
  assert.equal(f.removals, 1);
});

async function publishedHead(f, message) {
  const root = path.join(f.root, "publication"), revision = message ? await commit(root, message) : await git(root, "rev-parse", "HEAD");
  await git(f.primary, "update-ref", "refs/remotes/origin/main", revision);
  f.run.identity.revision = revision;
  f.run.progress.publicationState.revision = revision;
  f.run.progress.publicationState.repositories[0].revision = revision;
  const prepared = JSON.parse(await readFile(f.artifact, "utf8"));
  prepared.revision = revision; prepared.tree = await git(root, "rev-parse", `${revision}^{tree}`);
  await writeFile(f.artifact, JSON.stringify(prepared));
  await writeFile(f.runFile, JSON.stringify(f.run));
  f.input.publicationRunSha256 = sha(await readFile(f.runFile));
  f.input.preparedSha256 = sha(await readFile(f.artifact));
  f.taskGit.readPublication = async () => ({ revision, generation: "existing-publication", repositories: [{ root: f.primary, revision }] });
  return revision;
}

async function combinedFixture(t) {
  const f = await fixture(t), root = path.join(f.root, "publication");
  const middle = f.input.publicationBaseCommit;
  // The own port shares one commit with another Task; another port follows it.
  await writeFile(path.join(root, "other.txt"), "different Task in the same commit\n");
  await git(root, "add", ".");
  await git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "--amend", "--no-edit");
  await writeFile(path.join(root, "feature.txt"), "delivered\n\nindependent later tail\n");
  await publishedHead(f, "later independent contribution");
  f.input.publicationBaseCommit = f.base;
  f.middle = middle;
  return f;
}

test("combined original delivery preserves a complete earlier Task port and other later bytes", { timeout: 45_000 }, async t => {
  const f = await combinedFixture(t), file = path.join(f.root, "publication", "feature.txt");
  const before = await readFile(file), journal = await readFile(f.runFile);
  const p = await f.preview();
  const result = await f.confirm(p);
  assert.equal(result.status, "done");
  assert.equal(f.board.task(f.task.id).status, "done");
  assert.deepEqual(await readFile(file), before); assert.deepEqual(await readFile(f.runFile), journal);
  assert.equal(f.removals, 1);
});

test("combined original delivery reads an explicitly retained journal without changing its current pointer", { timeout: 45_000 }, async t => {
  const f = await combinedFixture(t), raw = await readFile(f.runFile);
  const archive = path.join(f.root, "original-publication.json"); await writeFile(archive, raw);
  await writeFile(f.runFile, JSON.stringify({ ...f.run, runId: "later-current-run" }));
  await assert.rejects(f.preview(), /journal changed/);
  f.input.publicationJournalPath = archive;
  await assert.rejects(f.preview({ published_delivery: { ...f.input, publicationRunSha256: "f".repeat(64) } }), /journal changed/);
  const current = await readFile(f.runFile), p = await f.preview();
  await f.confirm(p);
  assert.deepEqual(await readFile(f.runFile), current); assert.deepEqual(await readFile(archive), raw);
  assert.equal(f.removals, 1);
});

test("combined original delivery refuses arbitrary ranges, incomplete survival, duplicate contexts and mode drift", { timeout: 45_000 }, async t => {
  const f = await combinedFixture(t), root = path.join(f.root, "publication"), file = path.join(root, "feature.txt");
  await f.preview();
  await assert.rejects(f.preview({ published_delivery: { ...f.input, publicationBaseCommit: f.middle } }), /projection parent/);
  await writeFile(file, "original\n\nindependent later tail\n"); await publishedHead(f, "own contribution missing");
  await assert.rejects(f.preview(), /projection context/);
  await writeFile(file, "delivered\n\ndelivered\n"); await publishedHead(f, "ambiguous repeated contribution");
  await assert.rejects(f.preview(), /projection context/);
  await writeFile(file, "delivered\n\nindependent later tail\n"); await publishedHead(f, "restore complete contribution");
  await git(root, "update-index", "--chmod=+x", "feature.txt");
  await git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "-m", "different published mode");
  await publishedHead(f, null);
  await assert.rejects(f.preview(), /path or mode/);
  assert.equal(f.removals, 0); assert.equal(f.board.task(f.task.id).status, "open");
  await access(f.managed.projectRoot);
});

test("combined original delivery requires whole binary identity in its final composition", { timeout: 45_000 }, async t => {
  const f = await combinedFixture(t), root = path.join(f.root, "publication");
  const value = Buffer.from([0, 1, 2, 10]);
  await writeFile(path.join(f.managed.projectRoot, "feature.txt"), value);
  f.input.sourceCommit = await commit(f.managed.projectRoot, "own binary result");
  await writeFile(path.join(root, "feature.txt"), value); await publishedHead(f, "complete binary contribution");
  await f.preview();
  await writeFile(path.join(root, "feature.txt"), Buffer.from([0, 1, 3, 10])); await publishedHead(f, "different final binary");
  await assert.rejects(f.preview(), /Binary publication projection differs/);
  assert.equal(f.removals, 0); assert.deepEqual(await readFile(path.join(f.managed.projectRoot, "feature.txt")), value);
});

test("combined original delivery refuses after-text elsewhere when the original replacement is missing", { timeout: 45_000 }, async t => {
  const f = await combinedFixture(t), root = path.join(f.root, "publication");
  await writeFile(path.join(root, "feature.txt"),
    "original\n\nunrelated other contribution\n\ndelivered\n\nindependent later tail\n");
  await publishedHead(f, "retain original while appending after-text elsewhere");
  const before = f.board.task(f.task.id), journal = await readFile(f.runFile);
  const index = await git(f.managed.projectRoot, "ls-files", "--stage");
  await assert.rejects(f.preview(), /complete Task delta|composition|projection/);
  assert.deepEqual(f.board.task(f.task.id), before); assert.equal(f.removals, 0);
  assert.equal(await readFile(path.join(f.managed.projectRoot, "feature.txt"), "utf8"), "delivered\n");
  assert.equal(await git(f.managed.projectRoot, "ls-files", "--stage"), index);
  assert.deepEqual(await readFile(f.runFile), journal); await access(f.managed.projectRoot);
});
