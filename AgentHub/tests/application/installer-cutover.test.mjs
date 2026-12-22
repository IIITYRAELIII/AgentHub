import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { MaintenanceOperationStore } from "../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { cancelInstallerWaitingAdmission, claimInstallerWaitCutover, createRuntimeInstallerCutover, installerAdmissionClosed,
  installerCutoverOperation, installerCutoverSnapshot, installerScope, settlePreApplyInstallerRecovery,
  wakeRefusedInstallerWait } from "../../src/application/installer-cutover.mjs";
import { RunCoordinator } from "../../src/application/run-coordinator.mjs";
import { DatabaseSync } from "node:sqlite";

function coordinatorPorts() {
  return { taskRuns: { forTask: () => null }, providers: { call: async () => {} },
    externalActivity: async () => ({ state: "inactive" }), repositoryConflict: async () => null,
    deferInput: async () => { throw Error("Unexpected deferred effect"); },
    beginRun: async () => { throw Error("Unexpected new run"); },
    rollbackAdmission: async () => {}, launchTurn: async () => { throw Error("Unexpected provider launch"); } };
}

test("startup excludes each retained installer stop phase by original identity", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-startup-cutover-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  await mkdir(dataDir);
  const store = new MaintenanceOperationStore({ dataDir });
  const start = () => createRuntimeInstallerCutover({ store, dataDir, runtimeReady: () => true });
  const running = start();
  for (const phase of ["installer-stopping", "installer-retiring", "installer-backed-up", "installer-applying"]) {
    const original = store.create({ ...installerScope(dataDir), operationId: phase, phase, status: "running",
      metadata: { autonomousInstaller: { runtimeRoot: root, mode: "wait", nativeStopFence: 1, workerPid: process.pid } } });
    assert.equal(running.admissionClosed(), true, phase);
    const replacement = start();
    assert.equal(replacement.admissionClosed(), false, phase);
    assert.deepEqual(store.getReadonly(original.operationId), original);
    const change = store.transition(original.operationId, { phase: "installer-applying" }, { expectedRevision: original.revision });
    assert.equal(change.applied, true);
    assert.equal(replacement.admissionClosed(), false, phase);
    assert.equal(running.admissionClosed(), true, phase);
    assert.equal(store.transition(original.operationId, { status: "succeeded", phase: "ready", outcome: "succeeded" },
      { expectedRevision: change.operation.revision }).applied, true);
  }
});

test("manual installer wait cancellation fences the exact original before native stop", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-installer-cancel-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  await mkdir(dataDir);
  const createStore = () => new MaintenanceOperationStore({ dataDir });
  const store = createStore();
  const create = operationId => store.create({
    operationId, kind: "restart", streamId: "agent-hub-installer",
    threadId: process.platform === "win32" ? root.toLowerCase() : root,
    status: "running", phase: "installer-waiting",
    metadata: { autonomousInstaller: { runtimeRoot: root, mode: "wait", waitAdmissionProtocol: 2 } },
  });
  const original = create("waiting-original");
  const selection = { operationId: original.operationId, requestId: "manual-abort", revision: original.revision };
  assert.equal((await cancelInstallerWaitingAdmission({ store, dataDir }, selection)).state, "wait-cancelled");
  const reopened = createStore();
  const repeated = await cancelInstallerWaitingAdmission({ store: reopened, dataDir }, selection);
  assert.equal(repeated.state, "wait-cancelled");
  assert.equal(repeated.revision, original.revision + 1);
  assert.equal(installerCutoverOperation(reopened, dataDir), null);
  const other = create("already-admitted");
  store.transition(other.operationId, { phase: "installer-stopping" }, { expectedRevision: other.revision });
  const refused = await cancelInstallerWaitingAdmission({ store: reopened, dataDir },
    { ...selection, operationId: other.operationId, revision: other.revision + 1 });
  assert.equal(refused.state, "selection-changed");
  assert.equal(refused.phase, "installer-stopping");
  assert.equal(installerCutoverOperation(reopened, dataDir).operationId, other.operationId);
});

test("installer original fences new inputs through the existing run owner while current completion remains available", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-cutover-"));
  try {
    const dataDir = path.join(root, "data");
    await mkdir(dataDir);
    const store = new MaintenanceOperationStore({ dataDir });
    const threadId = process.platform === "win32" ? root.toLowerCase() : root;
    const current = { id: "old", status: "running", provider: "codex", threadId: "thread", turnId: "turn" };
    const queued = [];
    const coordinator = new RunCoordinator({
      ...coordinatorPorts(),
      taskRuns: { forTask: () => current.status === "running" ? current : null },
      providers: { call: async (provider, method, run) => {
        assert.equal(method, "completeManagedRun"); run.status = "completed";
      } },
      isRuntimeStopping: () => installerAdmissionClosed(installerCutoverOperation(store, dataDir)),
      deferInput: async (input, attachments, options) => {
        queued.push({ input, attachments, ...options });
        return { id: "queued-original", item: { id: "queued-original" } };
      },
      scheduleDeferred: () => {},
    });
    for (const mode of ["wait", "force"]) {
      current.status = "running";
      const original = store.create({ operationId: "installer-" + mode, kind: "restart",
        streamId: "agent-hub-installer", threadId, status: "running", phase: "installer-stopping",
        metadata: { autonomousInstaller: { runtimeRoot: root, mode } } });
      const result = await coordinator.submitClientInput({ input: "next", attachments: ["retained-image"],
        target: current, clientUserMessageId: "same-input-" + mode });
      assert.equal(result.reason, "runtime-restart");
      assert.equal(result.queued, true);
      assert.equal(queued.at(-1).clientUserMessageId, "same-input-" + mode);
      assert.deepEqual(queued.at(-1).attachments, ["retained-image"]);
      const snapshot = () => installerCutoverSnapshot({ operation: installerCutoverOperation(store, dataDir),
        runs: [current], pendingAdmission: coordinator.hasPendingAdmission(() => true) });
      assert.equal(snapshot().activeCount, 1);
      await coordinator.completeManaged(current, {});
      assert.equal(snapshot().activeCount, 0);
      assert.equal(snapshot().admissionClosed, true);
      store.transition(original.operationId, { status: "failed", phase: "installer-wait-refused", outcome: "wait-refused" },
        { expectedRevision: original.revision });
      assert.equal(coordinator.admissionBarrier(current), null);
    }
    assert.equal(queued.length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("wait snapshot retains unknown execution and pending admission instead of declaring idle", async () => {
  const coordinator = new RunCoordinator(coordinatorPorts());
  let release;
  const pending = coordinator.withPendingAdmission({ threadId: "old" }, () => new Promise(resolve => { release = resolve; }));
  const snapshot = () => installerCutoverSnapshot({ operation: null,
    runs: [{ id: "unknown", status: "running", activityUnknown: true }, { status: "completed" }],
    maintenanceCount: 1, pendingAdmission: coordinator.hasPendingAdmission(() => true) });
  assert.deepEqual([snapshot().activeCount, snapshot().unknownCount, snapshot().pendingAdmission], [2, 1, true]);
  release(); await pending;
  assert.equal(snapshot().pendingAdmission, false);
});

test("wait opens admission until the owning runtime claims idle and a pre-stop refusal wakes the exact queued input", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-cutover-atomic-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  await mkdir(dataDir);
  const store = new MaintenanceOperationStore({ dataDir });
  const threadId = process.platform === "win32" ? root.toLowerCase() : root;
  const operation = store.create({ operationId: "atomic-wait", kind: "restart",
    streamId: "agent-hub-installer", threadId, status: "running", phase: "installer-waiting",
    metadata: { autonomousInstaller: { runtimeRoot: root, mode: "wait", waitAdmissionProtocol: 2 } } });
  const processIdentity = { pid: process.pid, instanceId: "original-instance", releaseId: "original-release" };
  const target = { streamId: "stream", provider: "codex", threadId: "thread" };
  const queued = [], launches = [];
  let run, releaseAdmission, onAdmitting;
  const coordinator = new RunCoordinator({
    ...coordinatorPorts(),
    taskRuns: { forTask: () => run },
    providers: { call: async (_, method, current) => {
      assert.equal(method, "completeManagedRun");
      current.status = "completed";
    } },
    isRuntimeStopping: () => installerAdmissionClosed(installerCutoverOperation(store, dataDir)),
    externalActivity: async () => {
      if (onAdmitting) {
        const started = onAdmitting;
        onAdmitting = null;
        await new Promise(resolve => { releaseAdmission = resolve; started(); });
      }
      return { state: "inactive" };
    },
    beginRun: async () => (run = { ...target, id: "run", status: "running", turnId: "turn" }),
    launchTurn: async (_, input) => { launches.push(input); },
    deferInput: async (input, attachments, options) => {
      queued.push({ input, attachments, ...options });
      return { id: "queued", item: { id: "queued" } };
    },
  });
  const observe = () => ({ live: true, ready: true, process: processIdentity,
    installerCutover: installerCutoverSnapshot({
      operation: installerCutoverOperation(store, dataDir),
      runs: run ? [run] : [],
      pendingAdmission: coordinator.hasPendingAdmission(() => true),
    }),
  });
  const claim = (expected = processIdentity) => claimInstallerWaitCutover({
    store, dataDir, observe, isStopping: () => false,
  }, { operationId: operation.operationId, process: expected,
    oldProcesses: [{ pid: 1 }, { pid: processIdentity.pid }] });
  assert.equal(observe().installerCutover.admissionClosed, false);
  await assert.rejects(claim({ ...processIdentity, instanceId: "foreign" }), /identity/u);
  const admitting = new Promise(resolve => { onAdmitting = resolve; });
  const first = coordinator.submitClientInput({ input: "before cutover", target, clientUserMessageId: "first-id" });
  await admitting;
  const duringAdmission = (await claim()).installerCutover;
  assert.equal(duringAdmission.admissionClosed, false);
  assert.equal(duringAdmission.pendingAdmission, true);
  releaseAdmission();
  await first;
  assert.deepEqual(launches, ["before cutover"]);
  run.activityUnknown = true;
  await assert.rejects(claim(), /unknown/u);
  run.activityUnknown = false;
  const whileRunning = (await claim()).installerCutover;
  assert.equal(whileRunning.activeCount, 1);
  assert.equal(whileRunning.admissionClosed, false);
  await coordinator.completeManaged(run, {});

  const closed = (await claim()).installerCutover;
  assert.equal(closed.admissionClosed, true);
  assert.equal(closed.revision, operation.revision + 1);
  assert.equal((await claim()).installerCutover.revision, closed.revision);
  assert.equal(store.getReadonly(operation.operationId).phase, "installer-stopping");
  const second = await coordinator.submitClientInput({
    input: "after cutover claim", target, clientUserMessageId: "second-id", attachments: ["kept-image"],
  });
  assert.equal(second.reason, "runtime-restart");
  assert.deepEqual(queued.map(entry => [entry.clientUserMessageId, entry.attachments]), [
    ["second-id", ["kept-image"]],
  ]);
  const release = store.transition(operation.operationId,
    { status: "failed", phase: "installer-wait-refused", outcome: "wait-refused" },
    { expectedRevision: closed.revision });
  assert.equal(release.applied, true);
  let wakeResult;
  const wake = () => {
    const saved = queued.shift();
    wakeResult = coordinator.submitClientInput({ ...saved, target });
  };
  assert.equal(wakeRefusedInstallerWait({ store, dataDir, wake }, "foreign"), false);
  assert.equal(wakeRefusedInstallerWait({ store, dataDir, wake }, operation.operationId), true);
  await wakeResult;
  assert.deepEqual(launches, ["before cutover", "after cutover claim"]);
  assert.equal(queued.length, 0);
});

test("a finished installer cannot reserve admission on the recovered Hub", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-installer-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  await mkdir(dataDir);
  const store = new MaintenanceOperationStore({ dataDir });
  const threadId = process.platform === "win32" ? root.toLowerCase() : root;
  const operation = store.create({
    operationId: "pre-apply-failure", kind: "restart", streamId: "agent-hub-installer",
    threadId, status: "running", phase: "installer-preparing",
    metadata: { autonomousInstaller: {
      runtimeRoot: root, mode: "force", nativeStopFence: 1, workerPid: process.pid,
      releaseId: "candidate", previous: { releaseId: "old" },
    } },
  });
  const read = () => installerCutoverOperation(store, dataDir);
  assert.equal(installerAdmissionClosed(read()), false);
  const transition = (patch) => {
    const current = store.getReadonly(operation.operationId);
    const change = store.transition(operation.operationId, patch, { expectedRevision: current.revision });
    assert.equal(change.applied, true);
    return change.operation;
  };
  transition({ phase: "installer-stopping" });
  assert.equal(installerAdmissionClosed(read()), false);
  transition({ phase: "installer-retiring" });
  assert.equal(installerAdmissionClosed(read()), true);
  const target = { streamId: "stream", threadId: "thread", provider: "codex" };
  const saved = new Map();
  const sent = [];
  const coordinator = new RunCoordinator({
    ...coordinatorPorts(),
    isRuntimeStopping: () => installerAdmissionClosed(read()),
    deferInput: async (input, attachments, options) => {
      saved.set(options.clientUserMessageId, { input, attachments, target, clientUserMessageId: options.clientUserMessageId });
      return { id: "saved", item: { id: "saved" } };
    },
    beginRun: async (input, options) => ({ ...target, ...options, id: "run", status: "running" }),
    describeAttachments: attachments => attachments,
    launchTurn: async (run, input) => sent.push({
      input, attachments: run.messageAttachments, clientUserMessageId: run.clientUserMessageId,
    }),
  });
  const clientUserMessageId = "original-image-message";
  const message = { input: "original", attachments: ["original-image"], target, clientUserMessageId };
  assert.equal((await coordinator.submitClientInput(message)).reason, "runtime-restart");
  const failure = transition({
    status: "reconciling", phase: "installer-recovery-required", outcome: "unknown",
    metadata: { autonomousError: { diagnostic: "backup refused" } },
  });
  assert.equal(installerAdmissionClosed(read()), false);
  await writeFile(path.join(root, "current.json"), JSON.stringify({ current: "emergency-dev" }));
  const health = {
    live: true, ready: true, degraded: false,
    process: { pid: 202, instanceId: "emergency-boot", releaseId: "emergency-dev" },
  };
  const settle = (override = {}) => settlePreApplyInstallerRecovery({ store, dataDir, health, ...override });
  assert.equal(await settle(), false);
  assert.equal(store.getReadonly(operation.operationId).revision, failure.revision);
  transition({
    metadata: { autonomousPreApplyFailure: { schema: 1, previousReleaseId: "old", previousNodePid: 101 } },
  });
  assert.equal(await settle({ health: { ...health, ready: false } }), false);
  assert.equal(await settle({ health: { ...health, process: { ...health.process, pid: 101 } } }), false);
  assert.equal(await settle({ health: { ...health, process: { ...health.process, releaseId: "foreign" } } }), false);
  assert.equal(await settle({ operationId: "different-original" }), false);
  const enqueue = store.runMaintenanceMutation.bind(store);
  store.runMaintenanceMutation = (mutation, options) => enqueue(async () => {
    await writeFile(path.join(root, "current.json"), JSON.stringify({ current: "candidate" }));
    return mutation();
  }, options);
  assert.equal(await settle(), false);
  assert.equal(store.getReadonly(operation.operationId).status, "reconciling");
  store.runMaintenanceMutation = enqueue;
  await writeFile(path.join(root, "current.json"), JSON.stringify({ current: "emergency-dev" }));
  assert.equal(await settle(), true);
  assert.equal(await settle(), false);
  assert.equal(read(), null);
  const recovered = store.getReadonly(operation.operationId);
  assert.equal(recovered.status, "failed");
  assert.equal(recovered.outcome, "recovered-before-apply");
  assert.equal(recovered.metadata.autonomousError.diagnostic, "backup refused");
  const deliveries = [];
  const wake = () => {
    const original = saved.get(clientUserMessageId);
    if (!original) return;
    saved.delete(clientUserMessageId);
    deliveries.push(coordinator.submitClientInput(original));
  };
  assert.equal(wakeRefusedInstallerWait({ store, dataDir, wake }, operation.operationId), true);
  assert.equal(wakeRefusedInstallerWait({ store, dataDir, wake }, operation.operationId), true);
  await Promise.all(deliveries);
  assert.equal(deliveries.length, 1);
  assert.deepEqual(sent, [{ input: "original", attachments: ["original-image"], clientUserMessageId }]);
});

test("a surviving Ready runtime admits messages after the installer dies at native retirement", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-abandoned-retirement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  await mkdir(dataDir);
  const store = new MaintenanceOperationStore({ dataDir });
  const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true });
  const exited = once(worker, "exit");
  t.after(async () => { worker.kill(); await exited; });
  const operation = store.create({
    operationId: "worker-exit", kind: "restart", streamId: "agent-hub-installer",
    threadId: process.platform === "win32" ? root.toLowerCase() : root,
    status: "running", phase: "installer-retiring",
    metadata: { autonomousInstaller: {
      runtimeRoot: root, mode: "force", nativeStopFence: 1, workerPid: worker.pid, releaseId: "candidate",
      storageScope: { worker: { pid: worker.pid, created: "fixture-birth", image: process.execPath } },
    } },
  });
  assert.equal(installerAdmissionClosed(operation, true), true);
  worker.kill();
  await exited;
  assert.equal(installerAdmissionClosed(operation, false), true);
  assert.equal(installerAdmissionClosed(operation, true), false);
  assert.equal(installerAdmissionClosed({ ...operation, phase: "installer-applying" }, true), true);
  await writeFile(path.join(root, "current.json"), JSON.stringify({ current: "previous" }));
  const health = { live: true, ready: true, process: { pid: process.pid, instanceId: "survivor", releaseId: "previous" } };
  assert.equal(await settlePreApplyInstallerRecovery({ store, dataDir, health }), true);
  const retained = store.getReadonly(operation.operationId);
  assert.equal(retained.status, "reconciling");
  assert.equal(retained.outcome, "unknown");
  assert.equal(retained.metadata.autonomousExternalRecovery.pid, process.pid);
});

test("fresh runtime SQLite without maintenance schema is readonly absence, malformed schema still refuses", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-cutover-fresh-"));
  try {
    const dataDir = path.join(root, "data"); await mkdir(dataDir);
    const file = path.join(dataDir, "runtime.sqlite");
    const database = new DatabaseSync(file);
    try {
      database.exec("CREATE TABLE runtime_marker(value); INSERT INTO runtime_marker VALUES(71)");
      const store = new MaintenanceOperationStore({ dataDir });
      assert.equal(installerCutoverOperation(store, dataDir), null);
      assert.equal(database.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name='maintenance_operations'").get().count, 0);
      assert.equal(database.prepare("SELECT value FROM runtime_marker").get().value, 71);
      database.exec("CREATE TABLE maintenance_operations(broken)");
      assert.throws(() => installerCutoverOperation(store, dataDir));
      database.exec("DROP TABLE maintenance_operations; CREATE VIEW maintenance_operations AS SELECT 1 AS broken");
      assert.throws(() => installerCutoverOperation(store, dataDir), /schema type/);
    } finally { database.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
