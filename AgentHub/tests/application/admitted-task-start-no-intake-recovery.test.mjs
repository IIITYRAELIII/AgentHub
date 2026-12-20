import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { HubMcpService } from "../../src/application/hub-mcp-service.mjs";
import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { createPersistenceMutationCapabilities } from "../../src/composition/persistence-mutation-composition.mjs";
import { admittedTaskStartNoIntakeIdentity } from "../../src/domain/admitted-task-start-no-intake.mjs";
import { mcpArgumentsHash } from "../../src/domain/mcp-arguments-hash.mjs";
import { messageCommandLedgerPath } from "../../src/infrastructure/persistence/message-command-ledger-store.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { runtimeDatabasePath, RuntimeStateStore } from "../../src/infrastructure/persistence/runtime-state-store.mjs";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";

async function removeTempDir(root) {
  for (let attempt = 0; ; attempt += 1) {
    try { await rm(root, { recursive: true, force: true }); return; }
    catch (error) {
      if (error?.code !== "ENOTEMPTY" || attempt === 4) throw error;
      await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

function commitProviderEvidence(store, turnId, commandId = "mcp:original-start") {
  return store.commit({
    provider: "codex",
    threadId: "thread-destination",
    turnId,
    status: "completed",
    finalAnswer: "Provider acknowledged the command",
    usageIdentity: `usage-${turnId}`,
    payload: {
      history: { provider: "codex", threadId: "thread-destination", turnId,
        id: `run-${turnId}`, clientUserMessageId: commandId },
      completion: { provider: "codex", threadId: "thread-destination", turnId,
        runId: `run-${turnId}`, clientUserMessageId: commandId,
        startedAt: "2026-12-20T09:00:00.000Z", completedAt: "2026-12-20T09:00:01.000Z" },
    },
  });
}

function assertNoNoIntakeFences(root) {
  assert.deepEqual(noIntakeFenceCounts(root), { ledger: 0, runtime: 0 });
}

function noIntakeFenceCounts(root) {
  const ledger = new DatabaseSync(messageCommandLedgerPath(root), { readOnly: true });
  const runtime = new DatabaseSync(runtimeDatabasePath(root), { readOnly: true });
  try {
    return {
      ledger: ledger.prepare("SELECT count(*) AS count FROM message_command_no_intake_fences").get().count,
      runtime: runtime.prepare("SELECT count(*) AS count FROM runtime_message_no_intake_fences").get().count,
    };
  } finally {
    ledger.close();
    runtime.close();
  }
}

async function reopenFixture(f) {
  const rawCatalog = new WorkspaceCatalogStore({ databaseFile: f.databaseFile });
  const rawTasks = new TaskBoardStore({ databaseFile: f.databaseFile });
  const runtime = new RuntimeStateStore({ dataDir: f.root });
  await rawCatalog.load();
  const { workspaceCatalogStore: catalog, taskBoardStore } = createPersistenceMutationCapabilities({
    rawWorkspaceCatalogStore: rawCatalog, rawTaskBoardStore: rawTasks,
  });
  const board = new TaskBoardService({ store: taskBoardStore, workspaceCatalog: catalog });
  const service = new HubMcpService({ workspaceCatalog: catalog, taskBoard: board,
    attachmentDirectory: path.join(f.root, "attachments"),
    workLog: { threadTurns: async () => [] }, secret: "no-intake-test", reconcilePendingOnStartup: false,
    withLaunchMessageCommand: (id, operation) => runtime.withMessageCommand(id, operation),
    fenceMissingLaunchMessageCommand: (identity, operation) => runtime.fenceMissingMessageCommand(identity, operation),
    taskOperationReconciliation: { reconcileUnknownWorkflow() { throw new Error("Git workflow reconciler must not run"); } },
  });
  service.setActiveRuns(() => []);
  service.setDeferredInputs(() => []);
  return {
    rawCatalog, rawTasks, runtime, board, service,
    token: service.contextToken({ provider: "codex", threadId: "thread-source" }),
    async close() { await runtime.close(); rawTasks.close(); rawCatalog.close(); },
  };
}

async function fixture(t, { receiptState = "pending", existingDestination = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-start-no-intake-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const attachmentDirectory = path.join(root, "attachments");
  await mkdir(attachmentDirectory);
  const rawCatalog = new WorkspaceCatalogStore({ databaseFile });
  const rawTasks = new TaskBoardStore({ databaseFile });
  const runtime = new RuntimeStateStore({ dataDir: root });
  await rawCatalog.load();
  const { workspaceCatalogStore: catalog, taskBoardStore } = createPersistenceMutationCapabilities({
    rawWorkspaceCatalogStore: rawCatalog, rawTaskBoardStore: rawTasks,
  });
  const board = new TaskBoardService({ store: taskBoardStore, workspaceCatalog: catalog });
  const workspace = await catalog.createWorkspace({ name: "Agent HUB" });
  const source = await catalog.createStream({ workspaceId: workspace.id, name: "Source" });
  await catalog.bindThread({ streamId: source.id, provider: "codex", threadId: "thread-source", projectRoot: root });
  const destination = existingDestination
    ? await catalog.createStream({ workspaceId: workspace.id, name: "Destination" })
    : { id: "planned-new-stream", workspaceId: workspace.id };
  if (existingDestination) {
    await catalog.bindThread({ streamId: destination.id, provider: "codex",
      threadId: "thread-destination", projectRoot: root });
  }
  const created = await board.create({ text: "Recover admitted Start", source: "test",
    bucket: "workspace", workspaceId: workspace.id });
  const launch = { task_id: created.id, stream_id: destination.id, request_id: "original-start",
    message: "Start after the exact durable assignment." };
  const execution = { version: 1, protocol: "task-operation-interruption-v1", ownerId: "execution-owner",
    taskId: created.id, taskWorkspaceId: workspace.id, arguments: launch };
  await catalog.beginMcpOperation({ requestId: launch.request_id, workspaceId: workspace.id,
    streamId: source.id, provider: "codex", threadId: "thread-source", toolName: "hub_task_start",
    argumentsHash: mcpArgumentsHash(launch), taskExecution: execution });
  const prepared = await board.prepareStart({ id: created.id, workspaceId: workspace.id,
    streamId: destination.id, requestId: launch.request_id, expectedRevision: created.revision });
  const admitted = await board.admitPreparedStart({ id: created.id, requestId: launch.request_id,
    attemptId: "launch-attempt", expectedRevision: prepared.revision });
  if (receiptState === "unknown") {
    await catalog.markMcpOperationUnknown(launch.request_id, new Error("fixture lost worker after admission"));
  }
  let afterFence = null;
  let afterTaskOperation = null;
  let activeRuns = [];
  let deferredInputs = [];
  const service = new HubMcpService({ workspaceCatalog: catalog, taskBoard: board, attachmentDirectory,
    workLog: { threadTurns: async () => [] }, secret: "no-intake-test", reconcilePendingOnStartup: false,
    withLaunchMessageCommand: (id, operation) => runtime.withMessageCommand(id, operation),
    fenceMissingLaunchMessageCommand: (identity, operation) => runtime.fenceMissingMessageCommand(
      identity,
      async fence => {
        await afterFence?.(identity, fence);
        const result = await operation(fence);
        await afterTaskOperation?.(identity, fence, result);
        return result;
      },
    ),
    taskOperationReconciliation: { reconcileUnknownWorkflow() { throw new Error("Git workflow reconciler must not run"); } },
  });
  service.setActiveRuns(() => activeRuns);
  service.setDeferredInputs(() => deferredInputs);
  const token = service.contextToken({ provider: "codex", threadId: "thread-source" });
  const cancel = { request_id: "recover-start", launch_request_id: launch.request_id,
    task_id: created.id, expected_task_revision: admitted.revision };
  let storesClosed = false;
  const closeStores = async () => {
    if (storesClosed) return;
    storesClosed = true;
    await runtime.close();
    rawTasks.close();
    rawCatalog.close();
  };
  t.after(async () => {
    await closeStores();
    await removeTempDir(root);
  });
  return {
    root, databaseFile, rawCatalog, rawTasks, runtime, catalog, board, service, token,
    workspace, source, destination, created, launch, admitted, cancel,
    recover: (args = cancel) => service.call("hub_task_launch_cancel", { ...args, context_token: token }),
    setAfterFence(value) { afterFence = value; },
    setAfterTaskOperation(value) { afterTaskOperation = value; },
    setActiveRuns(value) { activeRuns = value; },
    setDeferredInputs(value) { deferredInputs = value; },
    closeStores,
  };
}

for (const receiptState of ["pending", "unknown"]) {
  test(`admitted existing-Stream Start recovers durably absent intake: ${receiptState}`, async t => {
    const f = await fixture(t, { receiptState });
    const beforeRevision = f.admitted.revision;
    const result = await f.recover();
    assert.equal(result.task.status, "open");
    assert.equal(result.task.streamId, null);
    assert.equal(result.task.revision, beforeRevision + 1);
    assert.equal(result.cancelledLaunch.kind, "admitted-task-start-no-intake-v1");
    assert.equal(result.cancelledLaunch.intakeAbsent, true);
    assert.equal(result.cancelledLaunch.providerEffect, "not-dispatched");
    const original = f.rawCatalog.mcpOperation(f.launch.request_id);
    assert.equal(original.status, "failed");
    assert.equal(original.result.noEffect, true);
    assert.deepEqual(await f.recover(), JSON.parse(JSON.stringify(result)));
    const reconciled = await f.service.call("hub_task_operation_reconcile", {
      context_token: f.token,
      operation_request_id: f.launch.request_id,
      expected_arguments_hash: mcpArgumentsHash(f.launch),
    });
    assert.equal(reconciled.resolved, true);
    assert.equal(reconciled.outcome, "failed");
    assert.throws(() => f.runtime.saveDeferredIntake({
      item: { id: "mcp:original-start", clientUserMessageId: "mcp:original-start" },
      receipt: { clientUserMessageId: "mcp:original-start", fingerprint: "a".repeat(64) },
    }), error => error.code === "MESSAGE_COMMAND_NO_INTAKE_FENCED");
    await f.runtime.save({
      pendingInputs: [{ clientUserMessageId: "mcp:original-start" }],
      activeRuns: [{ clientUserMessageId: "mcp:original-start", status: "running" }],
    });
    const runtimeState = await f.runtime.load();
    assert.deepEqual(runtimeState.pendingInputs ?? [], []);
    assert.deepEqual(runtimeState.activeRuns ?? [], []);
    assert.equal(f.runtime.messageCommand("mcp:original-start"), null);
  });
}

test("no-intake recovery and fence survive restart with exact SAME readback", async t => {
  const f = await fixture(t);
  const expected = await f.recover();
  await f.closeStores();
  const rawCatalog = new WorkspaceCatalogStore({ databaseFile: f.databaseFile });
  const rawTasks = new TaskBoardStore({ databaseFile: f.databaseFile });
  const runtime = new RuntimeStateStore({ dataDir: f.root });
  await rawCatalog.load();
  const { workspaceCatalogStore: catalog, taskBoardStore } = createPersistenceMutationCapabilities({
    rawWorkspaceCatalogStore: rawCatalog, rawTaskBoardStore: rawTasks,
  });
  const board = new TaskBoardService({ store: taskBoardStore, workspaceCatalog: catalog });
  const service = new HubMcpService({ workspaceCatalog: catalog, taskBoard: board,
    attachmentDirectory: path.join(f.root, "attachments"), workLog: { threadTurns: async () => [] },
    secret: "no-intake-test", reconcilePendingOnStartup: false });
  const token = service.contextToken({ provider: "codex", threadId: "thread-source" });
  try {
    assert.deepEqual(await service.call("hub_task_launch_cancel", { ...f.cancel, context_token: token }),
      JSON.parse(JSON.stringify(expected)));
    assert.throws(() => runtime.saveDeferredIntake({
      item: { id: "mcp:original-start", clientUserMessageId: "mcp:original-start" },
      receipt: { clientUserMessageId: "mcp:original-start", fingerprint: "d".repeat(64) },
    }), error => error.code === "MESSAGE_COMMAND_NO_INTAKE_FENCED");
  } finally {
    await runtime.close(); rawTasks.close(); rawCatalog.close();
  }
});

test("durable fences survive interruption before Task CAS and exact retry continues", async t => {
  const f = await fixture(t);
  f.setAfterFence(() => { throw new Error("fixture interrupted after durable fences"); });
  await assert.rejects(f.recover(), /interrupted after durable fences/iu);
  assert.deepEqual(noIntakeFenceCounts(f.root), { ledger: 1, runtime: 1 });
  assert.equal(f.rawCatalog.mcpOperation(f.launch.request_id).status, "pending");
  assert.equal(f.board.task(f.created.id).status, "starting");
  f.setAfterFence(null);
  const retry = { ...f.cancel, request_id: "recover-start-after-durable-fences" };
  const recovered = await f.recover(retry);
  assert.equal(recovered.cancelledLaunch.providerEffect, "not-dispatched");
  assert.deepEqual(await f.recover(retry), JSON.parse(JSON.stringify(recovered)));
});

test("runtime fence survives interruption after Task commit and blocks provider after reopen", async t => {
  const f = await fixture(t);
  let committed;
  f.setAfterTaskOperation((_identity, _fence, result) => {
    committed = JSON.parse(JSON.stringify(result));
    throw new Error("fixture interrupted after Task commit");
  });
  await assert.rejects(f.recover(), /interrupted after Task commit/iu);
  assert.equal(committed.recovery.providerEffect, "not-dispatched");
  assert.deepEqual(noIntakeFenceCounts(f.root), { ledger: 1, runtime: 1 });
  assert.equal(f.rawCatalog.mcpOperation(f.launch.request_id).status, "failed");
  assert.equal(f.rawCatalog.mcpOperation(f.launch.request_id).result.noEffect, true);
  assert.equal(f.board.task(f.created.id).status, "open");
  await f.closeStores();

  const reopened = await reopenFixture(f);
  try {
    assert.deepEqual(noIntakeFenceCounts(f.root), { ledger: 1, runtime: 1 });
    assert.equal(reopened.rawCatalog.mcpOperation(f.launch.request_id).status, "failed");
    assert.equal(reopened.board.task(f.created.id).status, "open");
    const provider = new ProviderTurnTerminalStore({ dataDir: f.root });
    await assert.rejects(commitProviderEvidence(provider, "post-crash-late-provider"), /durably fenced as absent/iu);
    const expected = { task: { id: f.created.id, status: "open", streamId: null,
      revision: committed.recovery.taskRevision }, cancelledLaunch: committed.recovery };
    const same = await reopened.service.call("hub_task_launch_cancel", { ...f.cancel, context_token: reopened.token });
    assert.deepEqual(same.task, expected.task);
    assert.deepEqual(same.cancelledLaunch, expected.cancelledLaunch);
    assert.equal(same.operatorReconciliation.kind, "task-operation-reconciliation-control-v1");
    assert.deepEqual(await reopened.service.call("hub_task_launch_cancel", { ...f.cancel, context_token: reopened.token }), same);
  } finally {
    await reopened.close();
  }
});

test("no-intake recovery refuses hot command evidence", async t => {
  const f = await fixture(t);
  await f.runtime.saveDeferredIntake({
    item: { id: "mcp:original-start", clientUserMessageId: "mcp:original-start" },
    receipt: { clientUserMessageId: "mcp:original-start", fingerprint: "a".repeat(64) },
  });
  const task = f.board.task(f.created.id);
  const original = f.rawCatalog.mcpOperation(f.launch.request_id);
  await assert.rejects(f.recover(), /message command exists/iu);
  assert.deepEqual(f.board.task(f.created.id), task);
  assert.deepEqual(f.rawCatalog.mcpOperation(f.launch.request_id), original);
});

test("no-intake recovery refuses archived command evidence", async t => {
  const f = await fixture(t);
  const database = new DatabaseSync(messageCommandLedgerPath(f.root));
  try {
    database.prepare(`
      INSERT INTO message_command_terminal_archive (
        client_user_message_id, state, accepted_at_ms, terminal_at_ms, archived_at_ms, revision
      ) VALUES (?, 'failed', 1, 1, 1, 1)
    `).run("mcp:original-start");
  } finally { database.close(); }
  await assert.rejects(f.recover(), /exists or was archived/iu);
  assert.equal(f.board.task(f.created.id).status, "starting");
});

test("no-intake recovery refuses retained runtime deferred evidence", async t => {
  const f = await fixture(t);
  const database = new DatabaseSync(runtimeDatabasePath(f.root));
  try {
    database.prepare(`
      INSERT INTO runtime_deferred_intake (id, destination, item_json, receipt_json, created_at, updated_at)
      VALUES (?, 'pending', ?, NULL, ?, ?)
    `).run("mcp:original-start", JSON.stringify({ id: "mcp:original-start" }), new Date().toISOString(), new Date().toISOString());
  } finally { database.close(); }
  await assert.rejects(f.recover(), /runtime deferred intake exists/iu);
  assert.equal(f.board.task(f.created.id).status, "starting");
});

test("no-intake recovery refuses a persisted active-run reference", async t => {
  const f = await fixture(t);
  await f.runtime.save({ activeRuns: [{ id: "run-start", status: "running",
    clientUserMessageId: "mcp:original-start" }] });
  await assert.rejects(f.recover(), /runtime state still references/iu);
  assert.equal(f.board.task(f.created.id).status, "starting");
});

test("no-intake recovery refuses live run and deferred projections", async t => {
  const f = await fixture(t);
  f.setActiveRuns([{ status: "running", clientUserMessageId: "mcp:original-start" }]);
  await assert.rejects(f.recover(), /still active/iu);
  f.setActiveRuns([]);
  f.setDeferredInputs([{ clientUserMessageId: "mcp:original-start" }]);
  await assert.rejects(f.recover({ ...f.cancel, request_id: "recover-start-deferred" }), /still active/iu);
  assert.equal(f.board.task(f.created.id).status, "starting");
});

test("no-intake recovery refuses journal and outbox references", async t => {
  const f = await fixture(t);
  const database = new DatabaseSync(f.databaseFile);
  try {
    database.exec("CREATE TABLE fixture_provider_reference (client_user_message_id TEXT)");
    database.prepare("INSERT INTO fixture_provider_reference VALUES (?)").run("mcp:original-start");
  } finally { database.close(); }
  await assert.rejects(f.recover(), /journal retains/iu);
  assert.doesNotThrow(() => f.runtime.saveDeferredIntake({
    item: { id: "mcp:original-start", clientUserMessageId: "mcp:original-start" },
    receipt: { clientUserMessageId: "mcp:original-start", fingerprint: "b".repeat(64) },
  }));
  assert.equal(f.rawCatalog.mcpOperation(f.launch.request_id).status, "pending");
});

for (const legacyPayloadOnly of [false, true]) {
  test(`no-intake recovery refuses production provider outbox evidence: ${legacyPayloadOnly ? "legacy payload" : "scalar"}`, async t => {
    const f = await fixture(t);
    const provider = new ProviderTurnTerminalStore({ dataDir: f.root });
    await commitProviderEvidence(provider, legacyPayloadOnly ? "legacy-outbox" : "scalar-outbox");
    if (legacyPayloadOnly) {
      const database = new DatabaseSync(runtimeDatabasePath(f.root));
      try {
        database.exec(`UPDATE provider_turn_terminal_outbox
          SET command_client_user_message_id = NULL, command_updated_at = NULL`);
      } finally { database.close(); }
    }
    await assert.rejects(f.recover(), /provider (?:outbox|terminal).*command evidence/iu);
    assertNoNoIntakeFences(f.root);
    assert.doesNotThrow(() => f.runtime.saveDeferredIntake({
      item: { id: "mcp:original-start", clientUserMessageId: "mcp:original-start" },
      receipt: { clientUserMessageId: "mcp:original-start", fingerprint: "e".repeat(64) },
    }));
    assert.equal(f.rawCatalog.mcpOperation(f.launch.request_id).status, "pending");
    assert.equal(f.board.task(f.created.id).status, "starting");
  });
}

test("no-intake recovery refuses retained provider terminal evidence without an outbox row", async t => {
  const f = await fixture(t);
  const provider = new ProviderTurnTerminalStore({ dataDir: f.root });
  await commitProviderEvidence(provider, "terminal-only");
  const database = new DatabaseSync(runtimeDatabasePath(f.root));
  try { database.exec("DELETE FROM provider_turn_terminal_outbox"); } finally { database.close(); }
  await assert.rejects(f.recover(), /provider terminal retains admitted Start command evidence/iu);
  assertNoNoIntakeFences(f.root);
  assert.equal(f.rawCatalog.mcpOperation(f.launch.request_id).status, "pending");
  assert.equal(f.board.task(f.created.id).status, "starting");
});

test("provider outbox admitted first wins the runtime owner before recovery fencing", async t => {
  const f = await fixture(t);
  const provider = new ProviderTurnTerminalStore({ dataDir: f.root });
  const providerCommit = commitProviderEvidence(provider, "concurrent-winner");
  const recovery = f.recover();
  await providerCommit;
  await assert.rejects(recovery, /provider (?:outbox|terminal).*command evidence/iu);
  assertNoNoIntakeFences(f.root);
  assert.doesNotThrow(() => f.runtime.saveDeferredIntake({
    item: { id: "mcp:original-start", clientUserMessageId: "mcp:original-start" },
    receipt: { clientUserMessageId: "mcp:original-start", fingerprint: "f".repeat(64) },
  }));
  assert.equal(f.rawCatalog.mcpOperation(f.launch.request_id).status, "pending");
  assert.equal(f.board.task(f.created.id).status, "starting");
});

test("late provider outbox loses to the exact runtime no-intake fence", async t => {
  const f = await fixture(t);
  const provider = new ProviderTurnTerminalStore({ dataDir: f.root });
  let lateCommit;
  f.setAfterFence(() => { lateCommit = commitProviderEvidence(provider, "late-outbox"); });
  const recovered = await f.recover();
  assert.equal(recovered.cancelledLaunch.providerEffect, "not-dispatched");
  await assert.rejects(lateCommit, /durably fenced as absent/iu);
  const database = new DatabaseSync(runtimeDatabasePath(f.root), { readOnly: true });
  try {
    assert.equal(database.prepare(`SELECT count(*) AS count FROM provider_turn_terminal_outbox
      WHERE command_client_user_message_id = ?`).get("mcp:original-start").count, 0);
  } finally { database.close(); }
});

test("no-intake fence wins against a late reserve", async t => {
  const f = await fixture(t);
  f.setAfterFence(async () => {
    assert.throws(() => f.runtime.saveDeferredIntake({
      item: { id: "mcp:original-start", clientUserMessageId: "mcp:original-start" },
      receipt: { clientUserMessageId: "mcp:original-start", fingerprint: "b".repeat(64) },
    }), error => error.code === "MESSAGE_COMMAND_NO_INTAKE_FENCED");
  });
  const result = await f.recover();
  assert.equal(result.cancelledLaunch.intakeAbsent, true);
  assert.equal(f.runtime.messageCommand("mcp:original-start"), null);
});

test("no-intake recovery refuses Task drift after the ledger fence", async t => {
  const f = await fixture(t);
  f.setAfterFence(() => {
    const database = new DatabaseSync(f.databaseFile);
    try {
      database.prepare(`UPDATE hub_board_tasks SET start_effect_owner_id = ? WHERE id = ?`)
        .run("foreign-attempt", f.created.id);
    } finally { database.close(); }
  });
  await assert.rejects(f.recover(), /owner or revision changed/iu);
  assert.equal(f.rawCatalog.mcpOperation(f.launch.request_id).status, "pending");
  assert.equal(f.board.task(f.created.id).status, "starting");
});

test("no-intake recovery refuses revision, destination and receipt hash drift", async t => {
  const revision = await fixture(t);
  await assert.rejects(revision.recover({ ...revision.cancel,
    expected_task_revision: revision.cancel.expected_task_revision + 1 }), /revision changed/iu);
  assert.equal(revision.board.task(revision.created.id).status, "starting");

  const destination = await fixture(t);
  destination.setAfterFence(() => {
    const database = new DatabaseSync(destination.databaseFile);
    try {
      database.prepare(`
        UPDATE hub_board_tasks SET stream_id = ?, start_destination_stream_id = ? WHERE id = ?
      `).run(destination.source.id, destination.source.id, destination.created.id);
    } finally { database.close(); }
  });
  await assert.rejects(destination.recover(), /owner or revision changed/iu);
  assert.equal(destination.rawCatalog.mcpOperation(destination.launch.request_id).status, "pending");

  const hash = await fixture(t);
  const database = new DatabaseSync(hash.databaseFile);
  try {
    database.prepare("UPDATE hub_mcp_operations SET arguments_hash = ? WHERE request_id = ?")
      .run("e".repeat(64), hash.launch.request_id);
  } finally { database.close(); }
  await assert.rejects(hash.recover(), /exact rejected intake evidence is required/iu);
  assert.equal(hash.board.task(hash.created.id).status, "starting");
});

test("no-intake recovery refuses an incompatible durable fence", async t => {
  const f = await fixture(t);
  const original = f.rawCatalog.mcpOperation(f.launch.request_id);
  const identity = admittedTaskStartNoIntakeIdentity(original, f.board.task(f.created.id));
  await f.runtime.fenceMissingMessageCommand({ ...identity, argumentsHash: "f".repeat(64) });
  await assert.rejects(f.recover(), /fence identity changed/iu);
  assert.equal(f.board.task(f.created.id).status, "starting");
});

test("no-intake recovery refuses a newly planned destination Stream", async t => {
  const f = await fixture(t, { existingDestination: false });
  await assert.rejects(f.recover(), /pre-existing destination Stream/iu);
  assert.equal(f.board.task(f.created.id).status, "starting");
});

test("no-intake recovery refuses a destination created after the Start without fencing", async t => {
  const f = await fixture(t);
  const database = new DatabaseSync(f.databaseFile);
  try {
    database.prepare("UPDATE hub_streams SET created_at_ms = ? WHERE id = ?")
      .run(Date.now() + 60_000, f.destination.id);
  } finally { database.close(); }
  await assert.rejects(f.recover(), /pre-existing destination Stream/iu);
  assert.doesNotThrow(() => f.runtime.saveDeferredIntake({
    item: { id: "mcp:original-start", clientUserMessageId: "mcp:original-start" },
    receipt: { clientUserMessageId: "mcp:original-start", fingerprint: "c".repeat(64) },
  }));
  assert.equal(f.board.task(f.created.id).status, "starting");
});

test("Task Start operation reconcile never enters the Git workflow owner", async t => {
  const f = await fixture(t);
  const result = await f.service.call("hub_task_operation_reconcile", {
    context_token: f.token,
    operation_request_id: f.launch.request_id,
    expected_arguments_hash: mcpArgumentsHash(f.launch),
  });
  assert.equal(result.resolved, false);
  assert.match(result.error, /owned by hub_task_launch_cancel/iu);
  assert.equal(f.rawCatalog.mcpOperation(f.launch.request_id).status, "pending");
});
