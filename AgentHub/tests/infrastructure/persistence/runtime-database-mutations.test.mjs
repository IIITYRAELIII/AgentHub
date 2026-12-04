import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { installerScope } from "../../../src/application/installer-cutover.mjs";
import { runApprovedInstallerStorageCleanup } from "../../../src/composition/storage-retention-composition.mjs";
import { MaintenanceOperationStore } from "../../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { ProviderRunTerminalStore } from "../../../src/infrastructure/persistence/provider-run-terminal-store.mjs";
import { runtimeDatabaseMutations } from "../../../src/infrastructure/persistence/runtime-database-mutations.mjs";
import { RuntimeStateStore, runtimeDatabasePath } from "../../../src/infrastructure/persistence/runtime-state-store.mjs";

import { DesktopControlServer } from "../../../src/infrastructure/process/desktop-control.mjs";
import { SingleInstanceGuard } from "../../../src/infrastructure/process/instance-lock.mjs";
import { externalRuntimeMaintenanceCheckpoint, runRuntimeMaintenanceCheckpoint } from "../../../src/infrastructure/persistence/runtime-maintenance-checkpoint.mjs";
import { ManualLockControl } from "../../../src/runtime/manual-lock-control.mjs";
import { runtimeMaintenance } from "../../../runtime-maintenance.mjs";

const terminal = { provider: "codex", threadId: "thread", turnId: "turn", status: "completed" };
const input = { kind: "restart", streamId: "fixture-stream", threadId: "fixture-thread", operationId: "writer-checkpoint" };

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "runtime-writer-"));
  const state = new RuntimeStateStore({ dataDir });
  t.after(async () => {
    await state.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  return { dataDir, state, maintenance: new MaintenanceOperationStore({ dataDir }),
    terminals: new ProviderRunTerminalStore({ dataDir }) };
}

test("snapshot worker and runtime receipts wait for the same writer while committed reads remain available", async t => {
  const { dataDir, state, maintenance, terminals } = await fixture(t);
  await state.save({ marker: "committed" });
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const callOrder = [];
  const initial = maintenance.runRestartMutation(async () => {
    const blocker = new DatabaseSync(runtimeDatabasePath(dataDir));
    blocker.exec("BEGIN IMMEDIATE");
    held.resolve();
    try { await release.promise; }
    finally { blocker.exec("ROLLBACK"); blocker.close(); }
    return maintenance.create(input);
  });
  await held.promise;
  const writer = runtimeDatabaseMutations(dataDir);
  const timing = { sync: (_phase, operation) => operation(), writerPosted: () => value => { timing.worker = value; } };
  const save = state.save({ marker: "new" }, timing).then(() => callOrder.push("snapshot"));
  const receipt = terminals.record(terminal).then(() => callOrder.push("terminal"));
  const checkpointWriter = new MaintenanceOperationStore({ dataDir });
  const orderCheck = checkpointWriter.runRestartMutation(() => {
    const previous = maintenance.getReadonly(input.operationId);
    return checkpointWriter.transition(input.operationId, { status: "running" }, { expectedRevision: previous.revision });
  }).then(() => callOrder.push("checkpoint"));
  await delay(50);
  try {
    assert.equal(state.read().marker, "committed");
    assert.deepEqual(callOrder, []);
    assert.equal(writer.diagnostics().queued, 4);
  } finally { release.resolve(); }
  await Promise.all([initial, save, receipt, orderCheck]);
  assert.deepEqual(new Set(callOrder), new Set(["snapshot", "terminal", "checkpoint"]));
  assert.equal(state.read().marker, "new");
  assert.equal(terminals.get(terminal).status, "completed");
  assert.equal(maintenance.getReadonly(input.operationId).revision, 2);
  assert.equal(timing.worker.sqliteAttempts, 1);
  assert.ok(timing.writerAdmissionWaitMs > 0);
});

test("maintenance preparation runs before writer admission and repeats after external SQLite contention", async t => {
  const { dataDir, state, maintenance, terminals } = await fixture(t);
  await state.save({ marker: "initial" });
  await maintenance.runRestartMutation(() => maintenance.create(input));
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  let preparations = 0;
  let attempts = 0;
  const foreign = new DatabaseSync(runtimeDatabasePath(dataDir));
  const pending = maintenance.runRestartMutation(proof => {
    attempts++;
    return maintenance.transition(input.operationId, { status: "running", metadata: { proof } }, { expectedRevision: 1 });
  }, { timeoutMs: 2000, prepare: async () => {
    const count = ++preparations;
    if (count === 1) { held.resolve(); await release.promise; }
    if (count === 2) foreign.exec("COMMIT");
    return count;
  } });
  await held.promise;
  try {
    assert.equal((await terminals.record(terminal)).status, "completed");
    foreign.exec("BEGIN IMMEDIATE");
  } finally { release.resolve(); }
  try {
    const committed = await pending;
    assert.equal(committed.applied, true);
    assert.equal(committed.operation.metadata.proof, 2);
    assert.equal(attempts, 2);
  } finally {
    if (foreign.isTransaction) foreign.exec("ROLLBACK");
    foreign.close();
  }
  assert.equal(maintenance.getReadonly(input.operationId).revision, 2);
});

for (const accessPath of ["direct", "hub-junction", "helper-junction"]) {
  test(`live Hub IPC and lost reply preserve the original revision: ${accessPath}`, {
    skip: accessPath !== "direct" && process.platform !== "win32",
  }, t => exerciseLiveOwner(t, accessPath));
}

async function exerciseLiveOwner(t, accessPath) {
  const root = await mkdtemp(path.join(os.tmpdir(), "runtime-writer-ipc-"));
  const dataDir = path.join(root, "data");
  const aliasedDataDir = path.join(root, "linked-data");
  await mkdir(dataDir);
  if (accessPath !== "direct") await symlink(dataDir, aliasedDataDir, "junction");
  const liveDataDir = accessPath === "hub-junction" ? aliasedDataDir : dataDir;
  const helperDataDir = accessPath === "helper-junction" ? aliasedDataDir : dataDir;
  const guard = new SingleInstanceGuard({ dataDir: liveDataDir, runtimeWriterProtocol: 1 });
  await guard.acquire();
  const maintenance = new MaintenanceOperationStore({ dataDir: liveDataDir });
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const observed = Promise.withResolvers();
  let hideReply = false;
  const server = new DesktopControlServer({ runtimeRoot: root, protectSecret: async () => {},
    handler: async ({ action, params, context }) => {
      assert.equal(action, "runtime-maintenance-checkpoint");
      assert.equal(context.source, "desktop-control");
      observed.resolve();
      const result = await runRuntimeMaintenanceCheckpoint(maintenance, { dataDir: liveDataDir, instanceId: guard.instanceToken,
        cleanupInstallerStorage: approved => runApprovedInstallerStorageCleanup({
          runtimeRoot: root, store: maintenance, approved,
          readHealth: () => ({ live: true, ready: true, process: { releaseId: "current" },
            diagnostics: { storageRetention: { busy: true } } }),
        }),
      }, params);
      if (hideReply) throw new Error("synthetic lost checkpoint reply");
      return result;
    },
  });
  t.after(async () => {
    release.resolve();
    await server.close();
    await guard.release();
    await rm(root, { force: true, recursive: true });
  });
  await server.start();

  const installer = { ...input, streamId: "agent-hub-installer", status: "running", phase: "installer-waiting" };
  const helper = new MaintenanceOperationStore({ dataDir: helperDataDir, externalRuntimeRoot: root });
  const fixture = new URL("../../../src/infrastructure/persistence/maintenance-operation-store.mjs", import.meta.url);
  const source = `import { MaintenanceOperationStore } from ${JSON.stringify(fixture.href)};
    const { dataDir, root, record } = JSON.parse(process.argv[1]);
    const helper = new MaintenanceOperationStore({ dataDir, externalRuntimeRoot: root });
    process.stdout.write(JSON.stringify(await helper.checkpointCreate(record)));`;
  const blocker = runtimeDatabaseMutations(dataDir).run(async () => {
    held.resolve();
    await release.promise;
  }, { retryContention: false });
  await held.promise;
  const result = promisify(execFile)(process.execPath, ["--input-type=module", "-e", source,
    JSON.stringify({ dataDir: helperDataDir, root, record: installer })]);
  try {
    await Promise.race([observed.promise, delay(2500, undefined, { ref: false }).then(() => assert.fail("helper did not reach owner"))]);
    assert.equal(maintenance.get(input.operationId), null);
  } finally { release.resolve(); }
  await blocker;
  assert.equal(JSON.parse((await result).stdout).revision, 1);

  const update = { phase: "installer-stopping" };
  hideReply = true;
  await assert.rejects(helper.checkpointTransition(input.operationId, update, { expectedRevision: 1 }), /synthetic lost checkpoint reply/u);
  assert.equal(maintenance.get(input.operationId).revision, 2);
  hideReply = false;
  assert.equal((await helper.checkpointTransition(input.operationId, update, { expectedRevision: 1 })).applied, false);
  assert.equal(maintenance.get(input.operationId).revision, 2);

  const waiting = { ...installer, ...installerScope(dataDir), operationId: "installer-panel-cancel",
    metadata: { autonomousInstaller: { runtimeRoot: root, mode: "wait", waitAdmissionProtocol: 2 } } };
  await helper.checkpointCreate(waiting);
  const panel = new ManualLockControl({ runtimeRoot: root });
  const cancellation = { action: "cancel-installer-wait", requestId: "a535fc73-7134-440e-ac30-733a32655e2d",
    original: { operationId: waiting.operationId, revision: 1 } };
  const cancelled = await panel.command(cancellation);
  assert.deepEqual(cancelled, { state: "wait-cancelled", operationId: waiting.operationId, revision: 2 });
  assert.deepEqual(await panel.command(cancellation), cancelled);
  assert.equal(maintenance.get(waiting.operationId).revision, 2);

  await writeFile(path.join(root, "current.json"), JSON.stringify({ current: "current" }));
  const cleanup = await runtimeMaintenance("installer-storage-cleanup", {
    runtimeRoot: root, approved: [{ ownerId: "runtime-update-backup", candidate: { id: "original", cursor: "1" }, binding: {} }],
  });
  assert.deepEqual(cleanup.result, { state: "deferred", reason: "active-turns", retry: true });
}

test("a helper can update an original while a Hub from before the IPC protocol is live", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "runtime-writer-legacy-"));
  const dataDir = path.join(root, "data");
  const legacyHub = new SingleInstanceGuard({ dataDir });
  t.after(async () => {
    await legacyHub.release();
    await rm(root, { force: true, recursive: true });
  });
  await legacyHub.acquire();
  const maintenance = new MaintenanceOperationStore({ dataDir });
  const installer = { ...input, streamId: "agent-hub-installer" };
  await maintenance.checkpointCreate(installer);
  const result = await externalRuntimeMaintenanceCheckpoint(maintenance, root, {
    action: "transition", operationId: installer.operationId, changes: { status: "running" }, revision: 1,
  }, { control: () => assert.fail("legacy Hub does not have the checkpoint action") });
  assert.equal(result.applied, true);
  assert.equal(maintenance.get(installer.operationId).revision, 2);
});

test("a published Hub using its launch junction still owns the physical directory", {
  skip: process.platform !== "win32",
}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "runtime-writer-legacy-junction-"));
  const dataDir = path.join(root, "data");
  const launchDir = path.join(root, "launch");
  await mkdir(dataDir);
  await symlink(dataDir, launchDir, "junction");
  const instanceToken = randomUUID();
  const id = createHash("sha256").update(launchDir.toLowerCase()).digest("hex").slice(0, 24);
  const endpoint = `\\\\.\\pipe\\agent-hub-${id}`;
  const previousHub = createServer(socket => {
    socket.on("error", () => socket.destroy());
    socket.end(instanceToken);
  });
  await new Promise((resolve, reject) => { previousHub.once("error", reject); previousHub.listen(endpoint, resolve); });
  t.after(async () => {
    await new Promise(resolve => previousHub.close(resolve));
    await rm(root, { force: true, recursive: true });
  });
  const lockFile = path.join(dataDir, "bot.lock");
  const oldRecord = JSON.stringify({ pid: process.pid, instanceToken, endpoint, ready: true });
  await writeFile(lockFile, oldRecord);
  const candidate = new SingleInstanceGuard({ dataDir });
  await assert.rejects(candidate.acquire(), { code: "HUB_INSTANCE_OCCUPIED" });
  const maintenance = new MaintenanceOperationStore({ dataDir });
  const installer = { ...input, streamId: "agent-hub-installer" };
  const result = await externalRuntimeMaintenanceCheckpoint(maintenance, root, {
    action: "create", operationId: installer.operationId, record: installer,
  }, {
    requireLive: true,
    control: () => assert.fail("previous Hub does not dispatch the new checkpoint action"),
  });
  assert.equal(result.revision, 1);
});

test("offline helper fences startup and serializes a competing helper without publishing a running Hub", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "runtime-writer-offline-"));
  const dataDir = path.join(root, "data");
  await mkdir(dataDir);
  const state = new RuntimeStateStore({ dataDir });
  await state.close();
  t.after(() => rm(root, { force: true, recursive: true }));
  const maintenance = new MaintenanceOperationStore({ dataDir });
  const otherPath = process.platform === "win32" ? path.join(root, "junction") : dataDir;
  if (otherPath !== dataDir) await symlink(dataDir, otherPath, "junction");
  const secondHelper = new MaintenanceOperationStore({ dataDir: otherPath, externalRuntimeRoot: root });
  const installer = { ...input, streamId: "agent-hub-installer" };
  await maintenance.checkpointCreate(installer);
  let concurrent;
  const result = await externalRuntimeMaintenanceCheckpoint(maintenance, root,
    { action: "transition", operationId: installer.operationId, changes: { status: "running" }, revision: 1 }, {
      async write() {
        const nextHub = new SingleInstanceGuard({ dataDir: otherPath });
        await assert.rejects(nextHub.acquire(), /already running/u);
        await assert.rejects(access(path.join(dataDir, "bot.lock")), { code: "ENOENT" });
        concurrent = secondHelper.checkpointTransition(installer.operationId, { status: "failed" }, { expectedRevision: 1 });
        concurrent.catch(() => {});
        await delay(50);
        assert.equal(maintenance.get(installer.operationId).revision, 1);
        return maintenance.checkpointTransition(installer.operationId, { status: "running" }, { expectedRevision: 1 });
      },
    });
  assert.equal(result.applied, true);
  assert.equal((await concurrent).applied, false);
  const nextHub = new SingleInstanceGuard({ dataDir });
  await nextHub.acquire();
  try { assert.equal(maintenance.get(installer.operationId).revision, 2); }
  finally { await nextHub.release(); }
});
