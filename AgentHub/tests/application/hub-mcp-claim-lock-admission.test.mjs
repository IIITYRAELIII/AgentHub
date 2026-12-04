import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync as createDirectorySync, utimesSync, writeFileSync } from "node:fs";
import { completionPersistenceFailure } from "../helpers/mcp-completion-persistence.fixture.mjs";
import { spawn, execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, access, lstat, readFile, cp, rename, open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { HubMcpService } from "../../src/application/hub-mcp-service.mjs";
import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { createPersistenceMutationCapabilities } from "../../src/composition/persistence-mutation-composition.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { TaskGitWorkspaceService } from "../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { prepareTaskWorktreeDependencies } from "../../src/infrastructure/filesystem/task-worktree-dependencies.mjs";
import { taskRepositoryKey } from "../../src/domain/task-git-reference.mjs";
import { TaskClaimLockAdmissionError } from "../../src/domain/task-board-task.mjs";

const execute = promisify(execFile);
async function fixture(t, { dependencies = false, dependencyPackage = null } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "claim-lock-"));
  const repo = path.join(root, "repo"), dataDir = path.join(root, "data");
  await mkdir(repo);
  const git = async (...args) => (await execute("git", args, { cwd: repo, windowsHide: true })).stdout.trim();
  await git("init", "--initial-branch=main");
  await writeFile(path.join(repo, "source.txt"), "untouched\n");
  if (dependencies) {
    const manifest = { name: "fixture", version: "1.0.0" };
    const packages = {};
    if (dependencyPackage) {
      manifest.dependencies = { [dependencyPackage.name]: dependencyPackage.version };
      packages[`node_modules/${dependencyPackage.name}`] = { version: dependencyPackage.version };
    }
    await writeFile(path.join(repo, "package.json"), JSON.stringify(manifest));
    await writeFile(path.join(repo, "package-lock.json"), JSON.stringify({ name: "fixture", version: "1.0.0", lockfileVersion: 3, packages }));
  }
  await git("add", ".");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "main");
  const databaseFile = path.join(root, "hub.sqlite"), sessions = [];
  const open = async () => {
    const rawCatalog = new WorkspaceCatalogStore({ databaseFile }); await rawCatalog.load();
    const rawTasks = new TaskBoardStore({ databaseFile }); sessions.push({ rawCatalog, rawTasks });
    const caps = createPersistenceMutationCapabilities({ rawWorkspaceCatalogStore: rawCatalog, rawTaskBoardStore: rawTasks });
    return { rawCatalog, rawTasks, catalog: caps.workspaceCatalogStore,
      tasks: new TaskBoardService({ store: caps.taskBoardStore, workspaceCatalog: caps.workspaceCatalogStore }) };
  };
  t.after(async () => {
    for (const s of sessions) { s.rawTasks.close(); s.rawCatalog.close(); }
    await rm(root, { recursive: true, force: true });
  });
  const current = await open();
  const workspace = await current.catalog.createWorkspace({ name: "Lock fixture", settings: { workingDirectory: repo } });
  const caller = await current.catalog.createStream({ workspaceId: workspace.id, name: "Caller" });
  const manager = await current.catalog.createStream({ workspaceId: workspace.id, name: "RM", settings: { releaseManager: true } });
  for (const s of [caller, manager]) await current.catalog.bindThread({ streamId: s.id, provider: "codex", threadId: s.id, projectRoot: repo });
  const created = await current.tasks.create({ text: "Fresh source", bucket: "workspace", workspaceId: workspace.id });
  const prior = current.tasks.task(created.id);
  const taskGit = new TaskGitWorkspaceService({ dataDir, recordTiming: () => {},
    prepareDependencies: () => assert.fail("A refused claim cannot prepare dependencies") });
  const service = (stores = current, startup = false) => {
    const hub = new HubMcpService({ workspaceCatalog: stores.catalog, taskBoard: stores.tasks, taskGitWorkspaces: taskGit,
      workLog: { threadTurns: async () => [] }, secret: "fixture-secret", attachmentDirectory: root,
      reconcilePendingOnStartup: startup, taskLifecycle: {}, releasePreflight: { preflight: async () => ({}) },
      releasePlanner: { plan: async () => ({ ready: [] }) }, releaseCompleter: { completeRelease: async () => ({}) } });
    hub.setActiveRuns(() => [{ id: "caller-run", provider: "codex", threadId: caller.id,
      streamId: caller.id, turnId: "caller-turn", status: "running" }]);
    hub.setDeferredInputs(() => []); return hub;
  };
  const hub = service();
  const input = { context_token: hub.contextToken({ provider: "codex", threadId: caller.id }),
    task_id: prior.id, request_id: "original-lock-claim", dependency_mode: "ensure" };
  const reconcile = (h, requestId, overrides = {}) => h.call("hub_task_operation_reconcile", {
    context_token: h.contextToken({ provider: "codex", threadId: manager.id }), request_id: requestId,
    task_id: prior.id, operation_request_id: input.request_id, project_root: repo, confirm_reconcile: true, ...overrides });
  const untouched = async () => {
    assert.deepEqual(current.tasks.task(prior.id), prior);
    assert.equal(current.tasks.claimBindingForOperation(input.request_id), null);
    assert.equal(await git("status", "--porcelain"), "");
    assert.equal(await git("for-each-ref", "--format=%(refname)"), "refs/heads/main");
    await assert.rejects(access(path.join(dataDir, "task-worktrees", prior.id)), { code: "ENOENT" });
  };
  return { ...current, root, repo, dataDir, taskGit, service, open, hub, input, prior, reconcile, untouched, caller, manager, workspace };
}

async function holdRepository(f, target = path.join(f.dataDir, "locks", `task-git-dev-${taskRepositoryKey(f.repo)}`)) {
  const uri = pathToFileURL(path.resolve("src/infrastructure/process/interprocess-lock.mjs")).href;
  const script = `import { withInterprocessLocks } from ${JSON.stringify(uri)};
    await withInterprocessLocks([${JSON.stringify(target)}], async () => {
      console.log('OWNED');
      await new Promise(resolve => { const timer=setTimeout(resolve, 85000);
        process.stdin.once('end', () => { clearTimeout(timer); resolve(); }); process.stdin.resume(); });
      process.stdin.destroy();
    });`;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", script], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = ""; child.stderr.on("data", b => { stderr += b; });
  const exit = new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", code => code === 0 ? resolve() : reject(new Error(stderr))); });
  await new Promise((resolve, reject) => {
    child.stdout.on("data", b => { if (String(b).includes("OWNED")) resolve(); });
    child.once("exit", () => reject(new Error(`holder ended before acquisition: ${stderr}`)));
  });
  return { async release() { child.stdin.end(); await exit; } };
}

test("a stopped Claim's exact owner seals and reuses its retained input without another npm", { timeout: 45000 }, async t => {
  const dependencyPackage = { name: "recovery-fixture", version: "1.0.0" };
  const f = await fixture(t, { dependencies: true, dependencyPackage });
  let installed = 0, retained, reachedMarker;
  const markerWritten = new Promise(resolve => { reachedMarker = resolve; });
  const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
  f.taskGit.prepareDependencies = opts => prepareTaskWorktreeDependencies({
    ...opts,
    runNpm: async (_args, { cwd }) => {
      installed++;
      assert.equal(installed, 1);
      const dependencyRoot = path.join(cwd, "node_modules", dependencyPackage.name);
      await mkdir(dependencyRoot, { recursive: true });
      await writeFile(path.join(dependencyRoot, "package.json"), JSON.stringify(dependencyPackage));
      await writeFile(path.join(dependencyRoot, "index.js"), "module.exports = 'fixture';\n");
      const lock = JSON.parse(await readFile(path.join(cwd, "package-lock.json"), "utf8"));
      await writeFile(path.join(cwd, "node_modules/.package-lock.json"), JSON.stringify(lock));
    },
    sharedDependencies: (fingerprint, operation) => opts.sharedDependencies(fingerprint, input => {
      if (opts.recovery || retained) return operation(input);
      const marker = path.join(input.root, "node_modules/.agent-hub-task-dependencies.json");
      return operation({ ...input, lease: { ...input.lease, assertOwned: async () => {
        await input.lease.assertOwned();
        const exists = await access(marker).then(() => true, error => {
          if (error.code === "ENOENT") return false;
          throw error;
        });
        if (exists && !retained) {
          retained = { fingerprint, marker, root: input.root, project: opts.projectRoot };
          reachedMarker();
          const { signal } = opts.lease;
          await new Promise((_, reject) => {
            if (signal.aborted) reject(signal.reason);
            else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
      } } });
    }),
  });
  const original = f.hub.call("hub_task_claim", f.input);
  const stoppedWorker = assert.rejects(original, /explicitly interrupted/u);
  await markerWritten;
  const pending = f.catalog.mcpOperation(f.input.request_id);
  const markerBytes = await readFile(retained.marker);
  const proofFile = path.join(retained.root, "input.json");
  const request = { context_token: f.input.context_token, request_id: "seal-original", task_id: f.prior.id,
    operation_request_id: f.input.request_id, expected_arguments_hash: pending.argumentsHash,
    dependency_input_recovery: { fingerprint: retained.fingerprint, marker_sha256: sha256(markerBytes),
      project_root: retained.project, lockfile: "package-lock.json" } };
  const recover = args => f.hub.call("hub_task_operation_reconcile", args);
  const trace = [];
  const observers = new Map();
  f.taskGit.recordTiming = event => {
    trace.push(event);
    observers.get(event.operationId)?.(event);
  };
  const observeRecovery = async ({ operationId, record }, operation) => {
    observers.set(operationId, record);
    try { return await operation(); }
    finally { observers.delete(operationId); }
  };
  await assert.rejects(recover({ ...request, request_id: "while-active" }), /still active/u);
  const cancel = await f.hub.call("hub_task_operation_cancel", { context_token: f.input.context_token,
    request_id: "stop-after-success-marker", task_id: f.prior.id, operation_request_id: pending.requestId,
    expected_arguments_hash: pending.argumentsHash, expected_task_revision: f.prior.revision, confirm_cancel: true });
  await stoppedWorker;
  assert.equal(cancel.phase, "stopped");
  const originalAfterStop = f.catalog.mcpOperation(pending.requestId);
  assert.equal(originalAfterStop.status, "failed");
  assert.deepEqual(originalAfterStop.taskExecution.cancellation.original, pending);
  await assert.rejects(recover({ ...request, request_id: "other-caller",
    context_token: f.hub.contextToken({ provider: "codex", threadId: f.manager.id }) }), /original dependency Claim and caller/u);
  await assert.rejects(recover({ ...request, request_id: "wrong-marker", dependency_input_recovery: {
    ...request.dependency_input_recovery, marker_sha256: "0".repeat(64),
  } }), /evidence differs/u);
  const nestedLock = path.join(retained.root, "node_modules/.package-lock.json");
  const nestedLockBytes = await readFile(nestedLock);
  const untouchedPackageFile = path.join(retained.root, "node_modules", dependencyPackage.name, "index.js");
  const writableModes = async () => Promise.all([nestedLock, untouchedPackageFile].map(async file => (await lstat(file)).mode & 0o222));
  const beforeRejection = await writableModes();
  assert.ok(beforeRejection.every(Boolean));
  await writeFile(nestedLock, "tampered");
  await assert.rejects(recover({ ...request, request_id: "changed-installed-lock" }), /installation evidence differs/u);
  await assert.rejects(access(proofFile), { code: "ENOENT" });
  assert.deepEqual(await writableModes(), beforeRejection);
  await writeFile(nestedLock, nestedLockBytes);

  for (const trigger of ["start", "end"]) {
    let changed = false;
    const changedBytes = Buffer.from("different from the installed npm success marker");
    await assert.rejects(observeRecovery({
      operationId: `late-lock-${trigger}`, taskId: f.prior.id,
      record: event => {
        if (!changed && event.stage === "dependency-inventory" && event.phase === trigger) {
          chmodSync(nestedLock, 0o644);
          writeFileSync(nestedLock, changedBytes);
          changed = true;
        }
      },
    }, () => recover({ ...request, request_id: `late-lock-${trigger}` })), /before publication|installation evidence differs/u);
    assert.ok(changed);
    assert.deepEqual(await readFile(nestedLock), changedBytes);
    await assert.rejects(access(proofFile), { code: "ENOENT" });
    chmodSync(nestedLock, 0o644);
    await writeFile(nestedLock, nestedLockBytes);
  }

  const packageManifest = path.join(retained.root, "node_modules", dependencyPackage.name, "package.json");
  let graphReads = 0;
  const changedManifest = JSON.stringify({ ...dependencyPackage, description: "changed during the final graph read" });
  await assert.rejects(observeRecovery({
    operationId: "late-graph", taskId: f.prior.id,
    record: event => {
      if (event.stage === "dependency-full-proof" && event.phase === "start" && ++graphReads === 1) {
        chmodSync(packageManifest, 0o644);
        writeFileSync(packageManifest, changedManifest);
      }
    },
  }, () => recover({ ...request, request_id: "late-graph" })), /graph evidence changed before publication/u);
  assert.equal(graphReads, 1);
  assert.equal(await readFile(packageManifest, "utf8"), changedManifest);
  await assert.rejects(access(proofFile), { code: "ENOENT" });
  await writeFile(packageManifest, JSON.stringify(dependencyPackage));

  for (const [name, file, drift] of [
    ["lock", nestedLock, Buffer.from("different lock after the final graph")],
    ["manifest", packageManifest, Buffer.from(changedManifest)],
    ["payload", path.join(path.dirname(packageManifest), "index.js"), Buffer.from("changed package payload")],
  ]) {
    const originalBytes = await readFile(file);
    let completedGraphs = 0;
    const requestId = `post-graph-${name}`;
    await assert.rejects(observeRecovery({
      operationId: requestId, taskId: f.prior.id,
      record: event => {
        if (event.stage === "dependency-full-proof" && event.phase === "end" && event.outcome === "ok"
            && ++completedGraphs === 1) {
          chmodSync(file, 0o644);
          writeFileSync(file, drift);
        }
      },
    }, () => recover({ ...request, request_id: requestId })), /evidence changed (before sealing|at publication)/u);
    assert.equal(completedGraphs, 1);
    assert.deepEqual(await readFile(file), drift);
    await assert.rejects(access(proofFile), { code: "ENOENT" });
    await writeFile(file, originalBytes);
  }

  for (const [name, parent] of [
    ["root", path.join(retained.root, "node_modules")],
    ["nested", path.dirname(packageManifest)],
  ]) {
    const added = path.join(parent, "late-unlisted-package");
    let completedGraphs = 0;
    const requestId = `post-graph-directory-${name}`;
    await assert.rejects(observeRecovery({
      operationId: requestId, taskId: f.prior.id,
      record: event => {
        if (event.stage === "dependency-full-proof" && event.phase === "end" && event.outcome === "ok"
            && ++completedGraphs === 1) {
          createDirectorySync(added);
          writeFileSync(path.join(added, "package.json"), "{}");
        }
      },
    }, () => recover({ ...request, request_id: requestId })), /directory membership changed at publication/u);
    assert.equal(completedGraphs, 1);
    await access(path.join(added, "package.json"));
    await assert.rejects(access(proofFile), { code: "ENOENT" });
    await rm(added, { recursive: true });
  }

  const backup = retained.root + "-pre-stop";
  const stoppedAt = originalAfterStop.taskExecution.cancellation.stoppedAtMs;
  await rename(retained.root, backup);
  await cp(backup, retained.root, { recursive: true, preserveTimestamps: true });
  assert.ok((await lstat(path.join(retained.root, "intent.json"))).birthtimeMs > stoppedAt);
  const copiedMarker = await lstat(retained.marker);
  assert.ok(copiedMarker.birthtimeMs > stoppedAt);
  assert.ok(Math.floor(copiedMarker.mtimeMs) <= stoppedAt);
  await assert.rejects(recover({ ...request, request_id: "late-copy" }), /recovery pins/u);
  await assert.rejects(access(proofFile), { code: "ENOENT" });
  await rm(retained.root, { recursive: true });
  await rename(backup, retained.root);

  const readOnlyPayload = path.join(path.dirname(packageManifest), "index.js");
  chmodSync(readOnlyPayload, 0o444);
  chmodSync(nestedLock, 0o444);
  const before = await lstat(readOnlyPayload);

  // Write between the owner's descriptor check and chmod, restoring mtime.
  async function changeDuringSeal(file, replacement, operation) {
    chmodSync(file, 0o644);
    const stamp = new Date("2026-01-01T00:00:00Z");
    utimesSync(file, stamp, stamp);
    const target = await lstat(file);
    const handle = await open(file, "r");
    const prototype = Object.getPrototypeOf(handle);
    await handle.close();
    const chmod = prototype.chmod;
    let rewrites = 0;
    const mock = t.mock.method(prototype, "chmod", async function(mode) {
      const entry = await this.stat();
      if (entry.dev === target.dev && entry.ino === target.ino) {
        writeFileSync(file, replacement);
        utimesSync(file, stamp, stamp);
        const rewritten = await this.stat();
        assert.deepEqual([rewritten.ino, rewritten.size, rewritten.mtimeMs], [target.ino, target.size, target.mtimeMs]);
        rewrites += 1;
      }
      return chmod.call(this, mode);
    });
    try {
      const result = await operation();
      assert.equal(rewrites, 1);
      return result;
    } finally { mock.mock.restore(); }
  }

  const changedLock = nestedLockBytes.toString().replace("1.0.0", "2.0.0");
  assert.notEqual(sha256(changedLock), sha256(nestedLockBytes));
  await changeDuringSeal(nestedLock, changedLock, async () => {
    await assert.rejects(recover({ ...request, request_id: "changed-lock-during-seal" }), /graph evidence changed while sealing/u);
    await assert.rejects(access(proofFile), { code: "ENOENT" });
  });
  chmodSync(nestedLock, 0o644);
  await writeFile(nestedLock, nestedLockBytes);
  chmodSync(nestedLock, 0o444);
  await changeDuringSeal(packageManifest, JSON.stringify({ ...dependencyPackage, version: "2.0.0" }), async () => {
    await assert.rejects(recover({ ...request, request_id: "changed-graph-during-seal" }), /graph evidence changed while sealing/u);
    await assert.rejects(access(proofFile), { code: "ENOENT" });
  });
  chmodSync(packageManifest, 0o644);
  await writeFile(packageManifest, JSON.stringify(dependencyPackage));
  const writablePayload = path.join(path.dirname(packageManifest), "extra.js");
  await writeFile(writablePayload, "module.exports = 'before';\n");
  const sealedPayload = Buffer.from("module.exports = 'sealed';\n");
  const complete = f.rawCatalog.completeMcpOperation.bind(f.rawCatalog);
  f.rawCatalog.completeMcpOperation = (id, ...args) => {
    if (id === request.request_id) throw new Error("recovery reply persistence lost");
    return complete(id, ...args);
  };
  const [, next] = await changeDuringSeal(writablePayload, sealedPayload, () => Promise.all([
    assert.rejects(recover(request), error => /receipt reconciliation is required/u.test(error.message)
      && error.cause?.message === "recovery reply persistence lost"),
    recover({ ...request, request_id: "seal-concurrent" }),
  ]));
  assert.equal(next.outcome, "dependency-input-recovered");
  assert.equal(f.catalog.mcpOperation(request.request_id).status, "unknown");
  const published = await lstat(proofFile);
  const bytes = await readFile(proofFile);
  assert.equal(next.inputSha256, sha256(bytes));
  const content = JSON.parse(bytes).content;
  assert.equal(content.files.find(file => file.path === dependencyPackage.name + "/extra.js")?.sha256, sha256(sealedPayload));
  assert.deepEqual(await readFile(writablePayload), sealedPayload);
  const publicationIds = [request.request_id, "seal-concurrent"];
  const work = trace.filter(event => event.stage === "dependency-recovery-work" && publicationIds.includes(event.operationId));
  assert.equal(work.length, 1);
  const events = trace.filter(event => event.operationId === work[0].operationId && event.phase === "start");
  assert.equal(events.filter(event => event.stage === "dependency-inventory").length, 1);
  assert.equal(events.filter(event => event.stage === "dependency-full-proof").length, 1);
  assert.equal(work[0].payloadReads, 1);
  assert.equal(work[0].sealedReads, 2);
  assert.equal(work[0].payloadReads + work[0].graphReads + work[0].sealedReads, content.files.length + 1);
  assert.equal(work[0].payloadReadBytes + work[0].graphReadBytes + work[0].sealedReadBytes,
    content.files.reduce((sum, file) => sum + file.bytes, 0) + Buffer.byteLength(JSON.stringify(dependencyPackage)));
  assert.equal(work[0].graphReads, 2);
  assert.equal(work[0].newlySealed, 2);
  assert.equal((await lstat(readOnlyPayload)).ctimeMs, before.ctimeMs);
  assert.equal((await lstat(packageManifest)).mode & 0o222, 0);
  assert.equal(trace.some(event => event.stage === "dependency-npm" && event.operationId === work[0].operationId), false);
  const { payloadReads, payloadReadBytes, graphReads: graphFileReads, graphReadBytes,
    sealedReads, sealedReadBytes, newlySealed } = work[0];
  t.diagnostic(JSON.stringify({ payloadReads, payloadReadBytes, graphFileReads, graphReadBytes,
    sealedReads, sealedReadBytes, newlySealed }));
  const reopened = await f.open();
  const hub = f.service(reopened, true);
  const recovered = await hub.call("hub_task_operation_reconcile", request);
  const { operatorReconciliation, ...proof } = recovered;
  assert.deepEqual(proof, next);
  assert.equal(operatorReconciliation.previousReceipt.status, "unknown");
  assert.equal(operatorReconciliation.originalRequestId, pending.requestId);
  assert.deepEqual(await hub.call("hub_task_operation_reconcile", request), recovered);
  assert.deepEqual(await hub.call("hub_task_operation_reconcile", {
    ...request, request_id: "readback-through-owner",
  }), next);
  assert.equal((await lstat(proofFile)).ino, published.ino);
  assert.deepEqual(await readFile(retained.marker), markerBytes);
  assert.deepEqual(reopened.catalog.mcpOperation(pending.requestId), originalAfterStop);
  assert.deepEqual(reopened.tasks.task(f.prior.id), f.prior);
  assert.equal(reopened.tasks.claimBindingForOperation(pending.requestId), null);
  await assert.rejects(access(path.join(retained.project, "node_modules")), { code: "ENOENT" });
  const claimed = await hub.call("hub_task_claim", { ...f.input, request_id: "ordinary-ensure-after-seal" });
  assert.equal(claimed.id, f.prior.id);
  assert.equal(installed, 1);
});

test("real repository lock timeout seals pre-effect claim refusal and exact readback never assigns", { timeout: 90000 }, async t => {
  let holder; t.after(async () => holder?.release());
  const f = await fixture(t); holder = await holdRepository(f);
  f.input.dependency_override_reason = "Exercise the explicit repository-owned release-wait override";
  const pending = f.hub.call("hub_task_claim", f.input);
  await assert.rejects(f.reconcile(f.hub, "live-reconcile"), /active|still running|unavailable/);
  let refusal;
  await assert.rejects(pending, e => { refusal = e; return e.code === "TASK_CLAIM_LOCK_ADMISSION_TIMEOUT"; });
  const receipt = f.catalog.mcpOperation(f.input.request_id);
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.receiptState, "failed");
  assert.equal(receipt.result.outcome, "NO_EFFECT");
  assert.equal(receipt.result.evidence.kind, "task-claim-lock-admission-v1");
  assert.equal(await f.taskGit.claimAdmissionNoEffectEvidence({ taskId: f.prior.id,
    projectRoot: f.repo, operationId: "foreign-original", error: refusal }), null);
  await f.untouched();
  await holder.release(); holder = null;
  await assert.rejects(f.hub.call("hub_task_claim", f.input), e => e.code === "TASK_CLAIM_LOCK_ADMISSION_TIMEOUT");
  assert.deepEqual(f.catalog.mcpOperation(f.input.request_id), receipt);
  await assert.rejects(f.hub.call("hub_task_claim", { ...f.input, dependency_mode: "verify" }), /already used/);
  await assert.rejects(f.hub.call("hub_task_claim", { ...f.input,
    context_token: f.hub.contextToken({ provider: "codex", threadId: f.manager.id }) }), /already used/);
  await assert.rejects(f.reconcile(f.hub, "foreign-task", { task_id: "different-task" }), /Original operation Task identity differs/);
  await assert.rejects(f.reconcile(f.hub, "foreign-root", { project_root: f.dataDir }), /locator/);
  await assert.rejects(f.tasks.claim({ id: f.prior.id, workspaceId: f.workspace.id, streamId: f.caller.id,
    provider: "codex", threadId: f.caller.id, turnId: "late-turn", operationId: f.input.request_id }), /durably refused/);
  assert.deepEqual(f.catalog.mcpOperation(f.input.request_id), receipt);
  const read = await f.reconcile(f.hub, "terminal-readback");
  assert.equal(read.outcome, "NO_EFFECT");
  assert.equal(read.operationId, f.input.request_id);
  assert.deepEqual(f.catalog.mcpOperation(f.input.request_id), receipt);
  await f.untouched();
});

test("typed timeout without the live Git owner's proof cannot settle an unsealed original", async t => {
  const f = await fixture(t);
  f.taskGit.prepareOwned = async () => { throw new TaskClaimLockAdmissionError(); };
  await assert.rejects(f.hub.call("hub_task_claim", f.input), { code: "TASK_CLAIM_LOCK_ADMISSION_TIMEOUT" });
  const original = f.catalog.mcpOperation(f.input.request_id);
  assert.equal(original.status, "unknown"); assert.equal(original.result, null);
  await assert.rejects(f.reconcile(f.hub, "unsealed-readback"), /exact durable/);
  await assert.rejects(f.hub.call("hub_task_claim", f.input), /outcome is unknown/);
  assert.deepEqual(f.catalog.mcpOperation(f.input.request_id), original);
  await f.untouched();
});

test("typed failure after real Git preparation remains UNKNOWN and is not a no-effect refusal", async t => {
  const f = await fixture(t);
  const prepare = f.taskGit.prepareOwned.bind(f.taskGit);
  f.taskGit.prepareOwned = async input => { await prepare(input); throw new TaskClaimLockAdmissionError(); };
  await assert.rejects(f.hub.call("hub_task_claim", f.input), { code: "TASK_CLAIM_LOCK_ADMISSION_TIMEOUT" });
  const original = f.catalog.mcpOperation(f.input.request_id);
  assert.equal(original.status, "unknown"); assert.equal(original.result, null);
  await access(path.join(f.dataDir, "task-worktrees", f.prior.id));
  assert.deepEqual(f.tasks.task(f.prior.id), f.prior);
  await assert.rejects(f.reconcile(f.hub, "partial-readback"), /exact durable/);
  assert.deepEqual(f.catalog.mcpOperation(f.input.request_id), original);
});

test("admitted assignment with a lost outer receipt cannot be classified as lock refusal", async t => {
  const f = await fixture(t);
  f.rawCatalog.completeMcpOperation = () => { throw Error("lost committed assignment reply"); };
  await assert.rejects(f.hub.call("hub_task_claim", f.input), /receipt reconciliation/);
  const original = f.catalog.mcpOperation(f.input.request_id);
  assert.equal(original.status, "unknown"); assert.equal(original.result, null);
  assert.ok(f.tasks.claimBindingForOperation(f.input.request_id));
  await assert.rejects(f.reconcile(f.hub, "admitted-readback"), /exact durable/);
  assert.deepEqual(f.catalog.mcpOperation(f.input.request_id), original);
});

test("sealed lock refusal survives receipt-write loss and RM reconciliation after reopen", { timeout: 90000 }, async t => {
  let holder; t.after(async () => holder?.release());
  const f = await fixture(t); holder = await holdRepository(f);
  f.input.dependency_override_reason = "Exercise the explicit repository-owned release-wait override";
  const terminalFailure = new Error("lost outer terminal write");
  f.rawCatalog.failMcpOperation = () => { throw terminalFailure; };
  await assert.rejects(f.hub.call("hub_task_claim", f.input),
    completionPersistenceFailure("TASK_CLAIM_LOCK_ADMISSION_TIMEOUT", terminalFailure));
  const pending = f.catalog.mcpOperation(f.input.request_id);
  assert.equal(pending.status, "pending");
  assert.equal(pending.taskExecution.completionFailure.originalError.code, "TASK_CLAIM_LOCK_ADMISSION_TIMEOUT");
  assert.equal(pending.taskExecution.completionFailure.persistenceError.message, terminalFailure.message);
  // This case separately covers a retained UNKNOWN, while the following case
  // covers the genuine pending receipt after both failed completion writes.
  await f.catalog.markMcpOperationUnknown(f.input.request_id, new Error("fixture retained original uncertainty"));
  const unknown = f.catalog.mcpOperation(f.input.request_id);
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.result.evidence.kind, "task-claim-lock-admission-v1");
  await f.untouched(); await holder.release(); holder = null;
  const second = await f.open(), hub = f.service(second);
  const result = await f.reconcile(hub, "reopen-reconcile");
  assert.equal(result.outcome, "NO_EFFECT");
  const terminal = second.catalog.mcpOperation(f.input.request_id);
  assert.equal(terminal.status, "failed");
  assert.deepEqual(terminal.result.operatorReconciliation.evidence, unknown.result.evidence);
  const again = await f.reconcile(hub, "second-readback");
  assert.equal(again.outcome, "NO_EFFECT");
  assert.deepEqual(second.catalog.mcpOperation(f.input.request_id), terminal);
  await f.untouched();
});

test("pending sealed lock refusal recovers at startup after both outer writes are lost", { timeout: 90000 }, async t => {
  let holder; t.after(async () => holder?.release());
  const f = await fixture(t); holder = await holdRepository(f);
  f.input.dependency_override_reason = "Exercise the explicit repository-owned release-wait override";
  const terminalFailure = new Error("process lost before terminal receipt");
  f.rawCatalog.failMcpOperation = () => { throw terminalFailure; };
  f.rawCatalog.markMcpOperationUnknown = () => { throw Error("process already lost"); };
  await assert.rejects(f.hub.call("hub_task_claim", f.input),
    completionPersistenceFailure("TASK_CLAIM_LOCK_ADMISSION_TIMEOUT", terminalFailure));
  const pending = f.catalog.mcpOperation(f.input.request_id);
  assert.equal(pending.status, "pending"); assert.equal(pending.result.evidence.kind, "task-claim-lock-admission-v1");
  await holder.release(); holder = null;
  const stores = await f.open(), hub = f.service(stores, true);
  await assert.rejects(hub.call("hub_task_claim", f.input), { code: "TASK_CLAIM_LOCK_ADMISSION_TIMEOUT" });
  const terminal = stores.catalog.mcpOperation(f.input.request_id);
  assert.equal(terminal.status, "failed"); assert.deepEqual(terminal.result, pending.result);
  await f.untouched();
});

test("real dependency lock timeout after source preparation remains UNKNOWN", { timeout: 90000 }, async t => {
  let holder; t.after(async () => holder?.release());
  const f = await fixture(t, { dependencies: true });
  holder = await holdRepository(f, path.join(f.dataDir, "locks", `task-dependencies-${f.prior.id}-${taskRepositoryKey(f.repo)}`));
  await assert.rejects(f.hub.call("hub_task_claim", f.input), { code: "INTERPROCESS_LOCK_ADMISSION_TIMEOUT" });
  const original = f.catalog.mcpOperation(f.input.request_id);
  assert.equal(original.status, "unknown"); assert.equal(original.result, null);
  await access(path.join(f.dataDir, "task-worktrees", f.prior.id));
  assert.deepEqual(f.tasks.task(f.prior.id), f.prior);
  await holder.release(); holder = null;
  await assert.rejects(f.reconcile(f.hub, "dependency-readback"), /exact durable/);
  assert.deepEqual(f.catalog.mcpOperation(f.input.request_id), original);
});
