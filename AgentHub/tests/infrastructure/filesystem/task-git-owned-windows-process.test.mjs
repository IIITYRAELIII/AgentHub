import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { TaskLifecycleService } from "../../../src/application/task-lifecycle-service.mjs";
import { mcpArgumentsHash } from "../../../src/domain/mcp-arguments-hash.mjs";
import { taskRepositoryKey } from "../../../src/domain/task-git-reference.mjs";
import { runOwnedGit, TaskGitWorkspaceService } from "../../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { withInterprocessLocks } from "../../../src/infrastructure/process/interprocess-lock.mjs";
import { NAMED_WINDOWS_TASK_JOB, prepareOwnedWindowsTaskProcess } from "../../../src/infrastructure/process/windows-task-process-owner.mjs";
import { ManualLockControl } from "../../../src/runtime/manual-lock-control.mjs";
import { claimCustodyFixture } from "../../fixtures/claim-custody-public-fixture.mjs";

const worker = fileURLToPath(new URL("../../fixtures/task-git-windows-job-child.mjs", import.meta.url));
const run = promisify(execFile);
const windows = process.platform === "win32";
async function waitFor(check, description) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const match = await check();
    if (match) return match;
    await delay(25);
  }
  assert.fail(description);
}
async function optionalFile(file) {
  return readFile(file, "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

test("offline repository recovery verifies a later Windows boot for historical guards without a Task",
  { skip: !windows, timeout: 45_000 }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ah-repo-boot-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const dataDir = path.join(root, "data");
    const repositoryRoot = path.join(root, "repository");
    await mkdir(repositoryRoot);
    await run("git", ["init", "-q", "-b", "dev"], { cwd: repositoryRoot, windowsHide: true });
    const key = taskRepositoryKey(repositoryRoot);
    const guardOwner = "repository-native-" + key;
    const guardDir = path.join(dataDir, "task-process-tree-guards", guardOwner);
    const proofDir = path.join(dataDir, "task-process-tree-recoveries", guardOwner);
    await Promise.all([mkdir(guardDir, { recursive: true }), mkdir(proofDir, { recursive: true })]);
    const guardFile = path.join(guardDir, key + ".json");
    const controls = () => new ManualLockControl({ runtimeRoot: root, desktop: async () => null });
    const command = async record => {
      const { locks } = await controls().list();
      const original = locks.find(row => row.kind === "git-process-guard"
        && row.guardOwner === guardOwner && row.guardId === record.guardId);
      assert.ok(original, "selected Git process guard is missing");
      return { requestId: randomUUID(), action: "recover-git-guard", original };
    };
    const guard = { taskId: guardOwner, repositoryRoot, cwd: repositoryRoot, scope: "repository", command: ["merge-base"] };
    const legacy = { ...guard, version: 2, guardId: randomUUID(), operationId: null, operationTaskId: null };
    const records = path.join(proofDir, createHash("sha256").update("native-" + legacy.guardId).digest("hex") + ".json");
    await writeFile(records + ".started", JSON.stringify({ version: 1, guardId: legacy.guardId }));
    await writeFile(records + ".admitted", JSON.stringify({
      version: 1, guardId: legacy.guardId, parentPid: 4000, parentBirth: "134000000000000000",
      rootPid: 4004, rootBirth: "134000000100000000",
    }));
    const afterBoot = JSON.stringify({ ...legacy, createdAt: new Date().toISOString() });
    await writeFile(guardFile, afterBoot);
    await assert.rejects(controls().command(await command(legacy)), { code: "TASK_GIT_WINDOWS_JOB_RETIREMENT_PENDING" });
    assert.equal(await optionalFile(guardFile), afterBoot);
    for (const record of [
      { ...legacy, createdAt: "2000-01-01T00:00:00Z" },
      { ...guard, version: 1, guardId: randomUUID(), createdAt: "2000-01-01T00:00:00Z" },
    ]) {
      await writeFile(guardFile, JSON.stringify(record));
      const request = await command(record);
      assert.deepEqual(request.original.actions, ["recover-git-guard"]);
      if (record.version === 2) {
        const interrupted = new TaskGitWorkspaceService({ dataDir, removeProcessGuard: async () => {
          throw new Error("interrupted after boot proof was saved");
        } });
        await assert.rejects(interrupted.recoverProcessTreeGuard(null, request.original), /interrupted after boot proof/);
        assert.equal(await optionalFile(guardFile), JSON.stringify(record));
      }
      assert.deepEqual(await controls().command(request), {
        state: "git-guard-released", operationId: null, guardId: record.guardId,
        retirement: "system-restart-after-guard", reused: record.version === 2,
      });
      assert.equal(await optionalFile(guardFile), null);
      const next = JSON.stringify({ ...legacy, guardId: randomUUID(), createdAt: new Date().toISOString() });
      await writeFile(guardFile, next);
      assert.equal((await controls().command(request)).reused, true);
      assert.equal(await optionalFile(guardFile), next);
      await assert.rejects(controls().command({
        ...request, original: { ...request.original, selection: "1".repeat(64) },
      }), /selection changed/);
      assert.equal(await optionalFile(guardFile), next);
    }
  });

test("offline repository guard fences a Windows Job without a Task or a result and reopens the original receipt",
  { skip: !windows, timeout: 45_000 }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ah-repo-job-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const dataDir = path.join(root, "data");
    const repositoryRoot = path.join(root, "repository");
    const sourceRoot = path.join(root, "source");
    await mkdir(repositoryRoot);
    await run("git", ["init", "-q", "-b", "dev"], { cwd: repositoryRoot, windowsHide: true });
    const git = (...args) => run("git", args, { cwd: repositoryRoot, windowsHide: true }).then(r => r.stdout.trim());
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base");
    const initial = await git("rev-parse", "HEAD");
    const tree = await git("rev-parse", "HEAD^{tree}");
    const target = await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", tree, "-p", initial, "-m", "target");
    const key = taskRepositoryKey(repositoryRoot);
    const guardOwner = "repository-native-" + key;
    const guardId = randomUUID();
    const guardDir = path.join(dataDir, "task-process-tree-guards", guardOwner);
    const jobDir = path.join(dataDir, "task-process-tree-recoveries", guardOwner);
    await Promise.all([mkdir(guardDir, { recursive: true }), mkdir(jobDir, { recursive: true })]);
    const guardFile = path.join(guardDir, key + ".json");
    const recordBase = path.join(jobDir, createHash("sha256").update("native-" + guardId).digest("hex") + ".json");
    const record = {
      version: 2, taskId: guardOwner, guardId, repositoryRoot, cwd: repositoryRoot, scope: "repository",
      command: ["merge-base"], operationId: null, operationTaskId: null,
    };
    const legacyGuard = JSON.stringify(record);
    await writeFile(guardFile, legacyGuard);
    await writeFile(recordBase + ".started", JSON.stringify({ version: 1, guardId }));
    await writeFile(recordBase + ".admitted", "{");
    const controls = () => new ManualLockControl({ runtimeRoot: root, desktop: async () => null });
    const selected = async () => (await controls().list()).locks.find(lock => lock.guardId === guardId);
    const command = original => ({ requestId: randomUUID(), action: "recover-git-guard", original });
    const legacy = command(await selected());
    assert.deepEqual(legacy.original.actions, ["recover-git-guard"]);
    await assert.rejects(controls().command(legacy), { code: "TASK_GIT_WINDOWS_JOB_RETIREMENT_PENDING" });
    assert.equal(await optionalFile(guardFile), legacyGuard);

    await rename(recordBase + ".started", recordBase + ".permit");
    await rm(recordBase + ".admitted");
    await writeFile(guardFile, JSON.stringify({ ...record, jobProtocol: NAMED_WINDOWS_TASK_JOB }));
    const running = path.join(root, "running");
    const late = path.join(root, "late");
    const release = path.join(root, "release");
    const launch = await prepareOwnedWindowsTaskProcess({ guardId, recordBase, protocol: NAMED_WINDOWS_TASK_JOB },
      process.execPath, [worker, "git-and-descendant", repositoryRoot, running, late, target, release], { timeoutMs: 30_000 });
    const child = spawn(launch.executable, launch.args, { cwd: repositoryRoot, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const closed = once(child, "close");
    t.after(async () => { if (child.exitCode == null && child.signalCode == null) child.kill(); await closed; });
    await waitFor(() => optionalFile(running), "Windows Job did not admit Git and its descendant");
    assert.equal(await git("rev-parse", "HEAD"), target);
    await writeFile(recordBase + ".admitted", "{");
    await assert.rejects(controls().command(legacy), /selection changed/);
    const next = command(await selected());
    const service = new TaskGitWorkspaceService({ dataDir });
    const recoverOnline = (original = next.original) => service.recoverSelectedRepositoryGitGuard(original, { idleOnly: true });
    const readRecovery = (original = next.original) => service.recoverSelectedRepositoryGitGuard(original, { readbackOnly: true });
    await withInterprocessLocks([path.join(dataDir, "locks", "native-repository-" + key)], async () => {
      await assert.rejects(controls().command(next), /lock|timeout/iu);
      await assert.rejects(recoverOnline(), /lock|timeout/iu);
      assert.equal(child.exitCode, null);
      assert.ok(await optionalFile(guardFile));
    });
    await assert.rejects(recoverOnline(), { code: "TASK_GIT_WINDOWS_JOB_ACTIVE" });
    assert.equal(child.exitCode, null);
    assert.ok(await optionalFile(guardFile));
    await assert.rejects(recoverOnline({ ...next.original, repositoryRoot: sourceRoot }), /exact guarded scope owner/u);
    await assert.rejects(recoverOnline(legacy.original), /selection changed/u);
    await assert.rejects(service.withNativeRepositoryOwner({ sourceRoot, repositoryRoot }, () => assert.fail()),
      /unresolved process-tree guard/);
    const crashAfterReceipt = new TaskGitWorkspaceService({ dataDir, removeProcessGuard: async () => {
      throw new Error("interrupted after saving recovery");
    } });
    await assert.rejects(crashAfterReceipt.recoverProcessTreeGuard(null, next.original), /interrupted after saving recovery/);
    assert.ok(await optionalFile(guardFile));
    assert.equal(await readRecovery(), null, "receipt alone does not confirm removal");
    assert.ok(await optionalFile(guardFile));
    assert.deepEqual(await controls().command(next), {
      state: "git-guard-released", operationId: null, guardId, retirement: "windows-owned-job-retired-without-result", reused: true,
    });
    await closed;
    assert.equal(await optionalFile(guardFile), null);
    assert.equal((await readRecovery()).reused, true);
    assert.equal(await readRecovery({ ...next.original, selection: "1".repeat(64) }), null);
    assert.equal((await controls().command(next)).reused, true);
    const successor = JSON.stringify({ ...record, guardId: randomUUID() });
    await writeFile(guardFile, successor);
    await withInterprocessLocks([path.join(dataDir, "locks", "native-repository-" + key)], async () => {
      assert.equal((await readRecovery()).reused, true);
      assert.equal(await optionalFile(guardFile), successor);
    });
    assert.equal((await controls().command(next)).reused, true);
    assert.notEqual(JSON.parse(await readFile(guardFile, "utf8")).guardId, guardId);
    await rm(guardFile);
    await delay(4100);
    assert.equal(await optionalFile(late), null);
    assert.equal(await service.withNativeRepositoryOwner({ sourceRoot, repositoryRoot },
      ({ gitAt }) => gitAt(repositoryRoot, ["merge-base", "HEAD", "HEAD"])), target);
    assert.equal(await git("status", "--porcelain"), "");
  });

test("offline recovery asks the exact anonymous Job helper to drain a repository guard",
  { skip: !windows, timeout: 45_000 }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ah-anonymous-job-"));
    const dataDir = path.join(root, "data");
    const repositoryRoot = path.join(root, "repository");
    const sourceRoot = path.join(root, "source");
    const key = taskRepositoryKey(repositoryRoot);
    const guardOwner = "repository-native-" + key;
    const guardId = randomUUID();
    const guardDir = path.join(dataDir, "task-process-tree-guards", guardOwner);
    const jobDir = path.join(dataDir, "task-process-tree-recoveries", guardOwner);
    const guardFile = path.join(guardDir, key + ".json");
    const recordBase = path.join(jobDir, createHash("sha256").update("native-" + guardId).digest("hex") + ".json");
    const running = path.join(root, "running");
    const late = path.join(root, "late");
    const release = path.join(root, "release");
    let child, closed;
    t.after(async () => {
      if (child?.exitCode === null && child.signalCode === null) child.kill();
      await closed;
      await rm(root, { force: true, recursive: true });
    });
    await Promise.all([mkdir(repositoryRoot), mkdir(guardDir, { recursive: true }), mkdir(jobDir, { recursive: true })]);
    const git = (...args) => run("git", args, { cwd: repositoryRoot, windowsHide: true }).then(r => r.stdout.trim());
    await git("init", "-q", "-b", "dev");
    await writeFile(path.join(repositoryRoot, "tracked"), "tracked bytes");
    await git("add", "tracked");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
    const base = await git("rev-parse", "HEAD");
    const target = await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "commit-tree", await git("rev-parse", "HEAD^{tree}"), "-p", base, "-m", "target");
    await writeFile(guardFile, JSON.stringify({
      version: 2, taskId: guardOwner, guardId, repositoryRoot, cwd: repositoryRoot, scope: "repository",
      command: ["update-ref"], operationId: null, operationTaskId: null,
    }));
    await writeFile(recordBase + ".permit", JSON.stringify({ version: 1, guardId }));
    const launch = await prepareOwnedWindowsTaskProcess({ guardId, recordBase }, process.execPath,
      [worker, "git-and-descendant", repositoryRoot, running, late, target, release], { timeoutMs: 30_000 });
    child = spawn(launch.executable, launch.args, { cwd: repositoryRoot, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    closed = once(child, "close");
    await waitFor(() => optionalFile(running), "The anonymous Job did not admit Git and its descendant");
    const admission = JSON.parse(await readFile(recordBase + ".admitted", "utf8"));
    assert.equal(await git("rev-parse", "HEAD"), target);
    const controls = new ManualLockControl({ runtimeRoot: root, desktop: async () => null });
    const original = (await controls.list()).locks.find(lock => lock.guardId === guardId);
    const recover = () => controls.command({ requestId: randomUUID(), action: "recover-git-guard", original });
    await withInterprocessLocks([path.join(dataDir, "locks", "native-repository-" + key)], async () => {
      await assert.rejects(recover(), /lock|timeout/iu);
      assert.equal(await optionalFile(recordBase + ".stop"), null);
    });
    assert.deepEqual(await recover(), {
      state: "git-guard-released", operationId: null, guardId, retirement: "windows-owned-job-retired", reused: false,
    });
    await closed;
    assert.equal(await optionalFile(guardFile), null);
    assert.equal((await recover()).reused, true);
    await writeFile(release, "continue");
    const owner = new TaskGitWorkspaceService({ dataDir });
    const retained = await owner.recoverProcessTreeGuard(null, original);
    assert.equal(retained.proof.completion.reason, "cancelled");
    assert.equal(retained.proof.completion.activeProcesses, 0);
    assert.equal(retained.proof.completion.rootPid, admission.rootPid);
    assert.equal(retained.proof.completion.rootBirth, admission.rootBirth);
    assert.equal(await owner.withNativeRepositoryOwner({ sourceRoot, repositoryRoot },
      ({ gitAt }) => gitAt(repositoryRoot, ["merge-base", "HEAD", "HEAD"])), target);
    assert.equal(await git("status", "--porcelain"), "");
    assert.equal(await readFile(path.join(repositoryRoot, "tracked"), "utf8"), "tracked bytes");
    assert.equal(await optionalFile(late), null);
  });

test("Windows native repository Git publishes admission and completion on long paths",
  { skip: !windows, timeout: 20_000 }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ah-job-long-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const repositoryRoot = path.join(root, "repo");
    await mkdir(repositoryRoot);
    await run("git", ["init", "-q"], { cwd: repositoryRoot, windowsHide: true });
    const dataDir = path.join(root, "data", "nested-a-".repeat(12), "nested-b-".repeat(12));
    const service = new TaskGitWorkspaceService({ dataDir });
    assert.equal(await service.withNativeRepositoryOwner({ sourceRoot: path.join(root, "source"), repositoryRoot },
      ({ gitAt }) => gitAt(repositoryRoot, ["rev-parse", "--is-inside-work-tree"])), "true");
    assert.deepEqual(await readdir(path.join(dataDir, "task-process-tree-recoveries", "repository-native-" + taskRepositoryKey(repositoryRoot))), []);
  });

for (const mode of ["running", "completed"]) {
  test("Windows Task Git records " + mode + " Job across worker termination and settles only the original requested cancellation",
    { skip: !windows, timeout: 45_000 }, async t => {
    const f = await claimCustodyFixture(t, { unassigned: true });
    const repositoryRoot = f.source.repositoryRoot;
    const taskId = f.prior.id;
    const dataDir = path.join(f.root, "data");
    const operationId = "windows-interrupted-test-" + mode;
    const args = { request_id: operationId, task_id: taskId, status: "testing",
      expected_task_revision: f.prior.revision, expected_workflow_status: f.prior.workflowStatus };
    const actor = { workspaceId: f.prior.workspaceId, streamId: f.manager.id, provider: "codex",
      threadId: f.manager.id + "-thread", releaseManager: true };
    const argumentsHash = mcpArgumentsHash(args);
    await f.catalog.beginMcpOperation({ requestId: operationId, ...actor, toolName: "hub_task_status_update", argumentsHash,
      taskExecution: { version: 1, protocol: "task-operation-interruption-v1", ownerId: "killed-test-worker",
        taskId, taskWorkspaceId: f.prior.workspaceId, arguments: args } });
    await f.tasks.beginLifecycleTransition({ id: taskId, operationId, kind: "workflow",
      targetWorkflowStatus: "testing", expectedRevision: f.prior.revision });
    const resultRef = "refs/agent-hub/task-results/" + taskId + "/" + taskRepositoryKey(repositoryRoot);
    await f.git(repositoryRoot, "update-ref", resultRef, f.source.headCommit);
    // A private persisted intent matching the actual test ref transaction.
    const nativeDir = path.join(dataDir, "task-native-integrations", taskId, taskRepositoryKey(repositoryRoot));
    await mkdir(nativeDir, { recursive: true });
    const key = createHash("sha256").update(operationId, "utf8").digest("hex");
    await writeFile(path.join(nativeDir, key + ".json"), JSON.stringify({
      version: 1, kind: "native-task-integration-v1", phase: "pending", operationId,
      target: f.source.headCommit, snapshot: { taskId, repositoryRoot, headCommit: f.source.headCommit },
    }));
    const running = path.join(f.root, "running");
    const late = path.join(f.root, "late");
    const child = spawn(process.execPath, [worker, "hub", dataDir, repositoryRoot, taskId, operationId, f.source.headCommit], {
      windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HUB_JOB_FIXTURE_MODE: mode, HUB_JOB_RUNNING: running, HUB_JOB_LATE: late },
    });
    const joined = once(child, "close");
    t.after(async () => { if (child.exitCode == null && child.signalCode == null) child.kill(); await joined; });
    let stdout = "", stderr = "";
    child.stdout.on("data", bytes => { stdout += bytes; });
    child.stderr.on("data", bytes => { stderr += bytes; });
    await waitFor(async () => {
      assert.equal(child.exitCode, null, stderr);
      return mode === "completed" ? stdout.includes("completed-held") : optionalFile(running);
    }, "Fixture did not reach the interruption point");
    const directory = path.join(dataDir, "task-process-tree-guards", taskId);
    const entries = await readdir(directory);
    assert.equal(entries.length, 1);
    const guardFile = path.join(directory, entries[0]);
    const guard = JSON.parse(await readFile(guardFile, "utf8"));
    assert.equal(guard.version, 2);
    assert.equal(guard.operationId, operationId);
    const evidenceDir = path.join(dataDir, "task-process-tree-recoveries", taskId);
    const proofFile = path.join(evidenceDir, createHash("sha256").update("native-" + guard.guardId).digest("hex") + ".json.finished");
    assert.equal(await f.git(repositoryRoot, "rev-parse", "refs/heads/dev"), f.source.headCommit);
    const original = await f.catalog.requestTaskOperationInterruption(operationId, { taskId, targetWorkspaceId: f.prior.workspaceId,
      expectedArgumentsHash: argumentsHash, expectedTaskRevision: f.prior.revision, actor, arguments: args,
      cancellationRequestId: "already-requested-" + mode, requestedAtMs: Date.now() });
    assert.equal(child.kill(), true);
    await joined;
    const proof = JSON.parse(await waitFor(() => optionalFile(proofFile), "Native Job never wrote a completion"));
    assert.equal(proof.reason, mode === "completed" ? "completed" : "owner-ended");
    assert.equal(proof.activeProcesses, 0);
    const reopened = await f.open();
    const hub = f.service(reopened, true);
    const token = hub.contextToken({ provider: "codex", threadId: actor.threadId });
    const reconcile = step => hub.call("hub_task_operation_reconcile", {
      context_token: token, request_id: "reconcile-" + mode + "-" + step, task_id: taskId, operation_request_id: operationId,
      expected_arguments_hash: argumentsHash, expected_task_revision: f.prior.revision,
      expected_workflow_status: f.prior.workflowStatus, project_root: repositoryRoot, confirm_reconcile: true,
    });
    // Missing process receipts do not imply Git success. The exact named Job
    // can separately prove that the stopped invocation can no longer write.
    const admissionFile = proofFile.replace(/\.finished$/u, ".admitted");
    let sharedGuard, replacement, sharedFile;
    if (mode === "running") {
      await rename(proofFile, proofFile + ".held");
      await writeFile(admissionFile, "{");
      const lost = await f.workspaces.recoverProcessTreeGuard(taskId, { repositoryRoot, guardId: guard.guardId, operationId });
      assert.equal(lost.proof.kind, "windows-owned-job-retired-without-result");
      assert.equal(await optionalFile(guardFile), null);
      assert.equal(reopened.catalog.mcpOperation(operationId).taskExecution.cancellation.phase, "requested");

      const repoKey = taskRepositoryKey(repositoryRoot);
      const scope = "repository-native-" + repoKey;
      sharedGuard = { ...guard, taskId: scope, guardId: randomUUID() };
      sharedFile = path.join(dataDir, "task-process-tree-guards", scope, repoKey + ".json");
      const sharedReceiptDir = path.join(dataDir, "task-process-tree-recoveries", scope);
      await Promise.all([mkdir(path.dirname(sharedFile), { recursive: true }), mkdir(sharedReceiptDir, { recursive: true })]);
      await writeFile(sharedFile, JSON.stringify(sharedGuard));
      const permit = createHash("sha256").update("native-" + sharedGuard.guardId).digest("hex") + ".json.permit";
      await writeFile(path.join(sharedReceiptDir, permit), JSON.stringify({ version: 1, guardId: sharedGuard.guardId }));
      const shared = await f.workspaces.recoverProcessTreeGuard(taskId, {
        repositoryRoot, guardId: sharedGuard.guardId, operationId, guardOwner: scope,
      });
      assert.equal(shared.proof.kind, "windows-owned-job-fenced-before-execution");
      replacement = { ...sharedGuard, guardId: randomUUID(), operationId: "another-operation" };
      await writeFile(sharedFile, JSON.stringify(replacement));
    }
    const settled = await reconcile("available");
    assert.equal(settled.resolved, true);
    assert.equal(settled.cancellation.effects, "retained_unknown");
    assert.equal(settled.cancellation.requestedAtMs, original.requestedAtMs);
    const stopped = reopened.catalog.mcpOperation(operationId);
    assert.equal(stopped.status, "failed");
    assert.equal(stopped.taskExecution.cancellation.phase, "stopped");
    assert.equal(stopped.taskExecution.cancellation.cancellationRequestId, original.cancellationRequestId);
    assert.deepEqual(stopped.taskExecution.cancellation.retirement.retiredWindowsGuardIds, [guard.guardId]);
    if (sharedGuard) {
      assert.deepEqual(stopped.taskExecution.cancellation.retirement.fencedWindowsGuardIds, [sharedGuard.guardId]);
      assert.deepEqual(JSON.parse(await readFile(sharedFile, "utf8")), replacement);
    }
    assert.equal(stopped.taskExecution.cancellation.retirement.gitReadback.matchesIntent, true);
    assert.equal(reopened.tasks.lifecycleTransition(operationId).phase, "failed");
    assert.equal(reopened.tasks.lifecycleOutcome(operationId), null);
    assert.deepEqual(reopened.tasks.task(taskId), f.prior);
    assert.equal(await f.git(repositoryRoot, "rev-parse", resultRef), f.source.headCommit);
    assert.equal(await optionalFile(guardFile), null);
    const recovery = await f.workspaces.recoverProcessTreeGuard(taskId, {
      repositoryRoot, guardId: guard.guardId, operationId,
    });
    assert.equal(recovery.reused, true);
    assert.equal(recovery.proof.kind, mode === "running" ? "windows-owned-job-retired-without-result" : "windows-owned-job-retired");
    assert.equal(await f.workspaces.withTaskLock(taskId, lease =>
      runOwnedGit(["rev-parse", "refs/heads/dev"], { cwd: repositoryRoot, lease })), f.source.headCommit);
    const repeated = await hub.call("hub_task_operation_cancel", { context_token: token, request_id: "repeat-stop-" + mode,
      task_id: taskId, operation_request_id: operationId, expected_arguments_hash: argumentsHash,
      expected_task_revision: f.prior.revision, confirm_cancel: true });
    assert.deepEqual(repeated, settled.cancellation);
    if (mode === "running") {
      await delay(4100);
      assert.equal(await optionalFile(late), null);
    }
  });
}

test("Windows Job admission refuses a mismatched parent creation time at the same PID",
  { skip: !windows, timeout: 20_000 }, async t => {
  const f = await claimCustodyFixture(t, { unassigned: true });
  const recordBase = path.join(f.root, "receipt");
  const marker = path.join(f.root, "must-not-execute");
  const command = await prepareOwnedWindowsTaskProcess({ guardId: randomUUID(), recordBase }, process.execPath,
    ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker], { timeoutMs: 1000 });
  command.args[4] = (BigInt(command.args[4]) - 1n).toString();
  await assert.rejects(run(command.executable, command.args, { cwd: f.root, windowsHide: true }),
    error => error.code === 1 && /Task Job evidence unavailable/.test(error.stderr));
  assert.equal(await optionalFile(marker), null);
  assert.equal(await optionalFile(recordBase + ".admitted"), null);
  assert.equal(await optionalFile(recordBase + ".finished"), null);
});

test("Live MCP cancellation drains its Windows Job with an already applied Git ref",
  { skip: !windows, timeout: 120_000 }, async t => {
  const f = await claimCustodyFixture(t, { emptyWip: true });
  const repositoryRoot = f.source.repositoryRoot;
  const workspace = f.catalog.workspace(f.prior.workspaceId);
  await f.catalog.updateWorkspaceSettings(workspace.id, { ...workspace.settings, releaseWorkflowEnabled: true });
  const running = path.join(f.root, "running");
  const late = path.join(f.root, "late");
  const integrate = f.workspaces.snapshotAndMergeOwned.bind(f.workspaces);
  f.workspaces.snapshotAndMergeOwned = async ({ lease }) => runOwnedGit([
    worker, "git-and-descendant", repositoryRoot, running, late, f.source.headCommit,
  ], { cwd: repositoryRoot, lease, executable: process.execPath });
  f.hub.taskLifecycle = new TaskLifecycleService({
    taskBoard: f.tasks, workspaceCatalog: f.catalog, taskGitWorkspaces: f.workspaces,
    releasePreflight: { withAwaitTransition: (_id, operation) => operation() },
  });
  const requestId = "live-native-test";
  const before = f.tasks.task(f.prior.id);
  const args = { context_token: f.managerToken, request_id: requestId, task_id: before.id,
    status: "testing", expected_task_revision: before.revision, expected_workflow_status: before.workflowStatus };
  const mutation = assert.rejects(f.hub.call("hub_task_status_update", args), /explicitly interrupted/);
  await waitFor(() => optionalFile(running), "The live Git descendant was never started");
  assert.equal(await f.git(repositoryRoot, "rev-parse", "refs/heads/dev"), f.source.headCommit);
  const cancellation = await f.hub.call("hub_task_operation_cancel", {
    context_token: f.managerToken, request_id: "live-native-cancel", task_id: before.id,
    operation_request_id: requestId, expected_arguments_hash: f.catalog.mcpOperation(requestId).argumentsHash,
    expected_task_revision: before.revision, confirm_cancel: true,
  });
  await mutation;
  assert.equal(cancellation.phase, "stopped");
  assert.equal(cancellation.effects, "retained_unknown");
  assert.equal(f.tasks.lifecycleTransition(requestId).phase, "failed");
  assert.deepEqual(f.tasks.task(before.id), before);
  assert.equal(await f.git(repositoryRoot, "rev-parse", "refs/heads/dev"), f.source.headCommit);
  await delay(4100);
  assert.equal(await optionalFile(late), null);

  f.workspaces.snapshotAndMergeOwned = integrate;
  await writeFile(path.join(f.source.projectRoot, "source.txt"), "independently tested work\n");
  const next = await f.hub.call("hub_task_status_update", { ...args, request_id: "ordinary-test-after-stop" });
  assert.equal(next.workflowStatus, "testing");
  assert.equal(f.catalog.mcpOperation(args.request_id).taskExecution.cancellation.phase, "stopped");
  assert.equal(f.catalog.mcpOperation("ordinary-test-after-stop").status, "succeeded");
});

test("Windows recovery takes the durable launch permit before Git can start after a Hub dies",
  { skip: !windows, timeout: 45_000 }, async t => {
  const f = await claimCustodyFixture(t, { unassigned: true });
  const repositoryRoot = f.source.repositoryRoot;
  const taskId = f.prior.id;
  const operationId = "crash-before-native-dispatch";
  const dataDir = path.join(f.root, "data");
  const child = spawn(process.execPath, [worker, "hub", dataDir, repositoryRoot, taskId, operationId, f.source.headCommit], {
    windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HUB_JOB_FIXTURE_MODE: "before-spawn" },
  });
  const joined = once(child, "close");
  t.after(async () => { if (child.exitCode == null && child.signalCode == null) child.kill(); await joined; });
  let stdout = "", stderr = "";
  child.stdout.on("data", bytes => { stdout += bytes; });
  child.stderr.on("data", bytes => { stderr += bytes; });
  await waitFor(() => {
    assert.equal(child.exitCode, null, stderr);
    return stdout.includes("prepared-held");
  }, "The guard was never prepared before dispatch");
  const directory = path.join(dataDir, "task-process-tree-guards", taskId);
  const [name] = await readdir(directory);
  const guardFile = path.join(directory, name);
  const guard = JSON.parse(await readFile(guardFile, "utf8"));
  const evidenceDir = path.join(dataDir, "task-process-tree-recoveries", taskId);
  const recordBase = path.join(evidenceDir, createHash("sha256").update("native-" + guard.guardId).digest("hex") + ".json");
  assert.equal(guard.operationId, operationId);
  assert.deepEqual(JSON.parse(await readFile(recordBase + ".permit", "utf8")), { version: 1, guardId: guard.guardId });
  assert.equal(await optionalFile(recordBase + ".admitted"), null);
  assert.equal(child.kill(), true);
  await joined;
  const reopened = new TaskGitWorkspaceService({ dataDir });
  const recovery = { repositoryRoot, guardId: guard.guardId, operationId };
  await assert.rejects(reopened.recoverProcessTreeGuard(taskId, { ...recovery, operationId: "different" }), /guard identity/);
  const proof = await reopened.recoverProcessTreeGuard(taskId, recovery);
  assert.equal(proof.proof.kind, "windows-owned-job-fenced-before-execution");
  assert.deepEqual(proof.proof.permit, { version: 1, guardId: guard.guardId });
  assert.equal(await optionalFile(guardFile), null);
  assert.equal(await optionalFile(recordBase + ".permit"), null);
  assert.equal((await reopened.recoverProcessTreeGuard(taskId, recovery)).reused, true);

  // Even a helper entering with a live, valid Hub identity cannot start this
  // exact invocation after the recovery owner took its permit.
  const marker = path.join(f.root, "late-dispatch-must-not-run");
  const command = await prepareOwnedWindowsTaskProcess({ guardId: guard.guardId, recordBase }, process.execPath,
    ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker], { timeoutMs: 1000 });
  await assert.rejects(run(command.executable, command.args, { cwd: f.root, windowsHide: true }),
    error => error.code === 1 && /Task Job evidence unavailable/.test(error.stderr));
  assert.equal(await optionalFile(marker), null);
  assert.equal(await optionalFile(recordBase + ".admitted"), null);
  assert.equal(await reopened.withTaskLock(taskId, lease =>
    runOwnedGit(["rev-parse", "HEAD"], { cwd: repositoryRoot, lease })), f.source.headCommit);
});
