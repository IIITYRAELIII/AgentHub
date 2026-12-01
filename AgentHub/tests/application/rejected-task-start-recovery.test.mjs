import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { HubMcpService } from "../../src/application/hub-mcp-service.mjs";
import { TaskBoardLaunchService } from "../../src/application/task-board-launch-service.mjs";
import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { createPersistenceMutationCapabilities } from "../../src/composition/persistence-mutation-composition.mjs";
import { createInterstreamMessage } from "../../src/domain/interstream-message.mjs";
import { mcpArgumentsHash } from "../../src/domain/mcp-arguments-hash.mjs";
import { messageWithTaskReferences } from "../../src/domain/task-board-task.mjs";
import { MessageCommandLedgerStore, messageCommandLedgerPath } from "../../src/infrastructure/persistence/message-command-ledger-store.mjs";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";

async function rejectedLaunch(t, variant, formatLaunch = args => args) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-start-refusal-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const attachmentDirectory = path.join(root, "attachments");
  await mkdir(attachmentDirectory);
  const c = new WorkspaceCatalogStore({ databaseFile });
  const b = new TaskBoardStore({ databaseFile });
  const ledger = new MessageCommandLedgerStore({ dataDir: root });
  t.after(async () => { b.close(); c.close(); ledger.close(); await rm(root, { recursive: true, force: true }); });
  await c.load();
  const { workspaceCatalogStore: catalog, taskBoardStore } = createPersistenceMutationCapabilities({
    rawWorkspaceCatalogStore: c, rawTaskBoardStore: b,
  });
  const board = new TaskBoardService({ store: taskBoardStore, workspaceCatalog: catalog });
  const workspace = await catalog.createWorkspace({ name: "Agent HUB" });
  const source = await catalog.createStream({ workspaceId: workspace.id, name: "Arch" });
  const destination = await catalog.createStream({ workspaceId: workspace.id, name: variant === "legacy" ? "S4" : "S6" });
  for (const stream of [source, destination]) {
    await catalog.bindThread({ streamId: stream.id, provider: "codex", threadId: "thread-" + stream.id, projectRoot: root });
  }
  const task = await board.create({ text: "Recover existing stream Start", source: "hub", bucket: "workspace", workspaceId: workspace.id });
  let beforeProof = null;
  let failRecoveryAcknowledgment = false;
  let nextCanStart = false;
  const deliveryIds = [];
  const newHub = () => {
    const service = new HubMcpService({ workspaceCatalog: catalog, taskBoard: board, attachmentDirectory,
      workLog: { threadTurns: async () => [] }, secret: "rejected-launch-test",
      measureOperation: (stage, operation) => {
        if (stage === "mcp:receipt" && failRecoveryAcknowledgment) {
          failRecoveryAcknowledgment = false;
          throw new Error("fixture lost recovery acknowledgment");
        }
        return operation();
      },
      withLaunchMessageCommand: (id, operation) => {
        beforeProof?.();
        return ledger.withCurrentCommand(id, operation);
      },
    });
    const launcher = new TaskBoardLaunchService({ taskBoard: board, workspaceCatalog: catalog,
      dispatchCommand: async type => { assert.equal(type, "task.select"); return {}; },
      sendMessage: async (params, context) => {
        const { threadId, provider, clientUserMessageId } = params;
        const refs = [{ kind: "task", taskId: task.id, taskNumber: task.taskNumber,
          title: task.title, workspaceId: workspace.id, workflowStatus: "new", intent: "start" }];
        const body = messageWithTaskReferences(params.text, refs);
        const origin = context.messageOrigin;
        await context.bindInterstreamAuditContent(createInterstreamMessage({ ...origin, text: body }));
        deliveryIds.push(clientUserMessageId);
        if (nextCanStart) return { accepted: true };
        const error = "durable message command capacity is exhausted (500)";
        const result = { threadId, clientUserMessageId, origin, attachments: refs, accepted: false,
          pending: false, rejected: true, error, ...(variant === "typed" ? { errorCode: "MESSAGE_COMMAND_CAPACITY_EXHAUSTED" } : {}) };
        const receipt = { provider, threadId, clientUserMessageId, fingerprint: "a".repeat(64), result,
          createdAt: new Date().toISOString() };
        if (["accepted", "queued", "unknown"].includes(variant)) {
          ledger.accept({ item: { id: clientUserMessageId, provider, threadId, streamId: destination.id,
            clientUserMessageId }, receipt, destination: "queued" });
          if (variant !== "queued") ledger.transition({ clientUserMessageId, state: variant === "accepted" ? "started" : "unknown",
            result: { provider, threadId, turnId: "fixture-turn", providerAccepted: variant === "accepted", unknown: variant === "unknown" } });
        } else {
          const key = variant === "foreign" ? "mcp:another-start" : clientUserMessageId;
          if (variant === "different-content") result.attachments = [{ ...refs[0], title: "Wrong Task reference" }];
          ledger.migrateLegacy({ desktopMessageReceipts: [{ ...receipt, clientUserMessageId: key }] });
        }
        throw Object.assign(new Error(error), { code: "MESSAGE_COMMAND_CAPACITY_EXHAUSTED" });
      },
    });
    service.setTaskLauncher((params, context) => launcher.start(params, context));
    return service;
  };
  let service = newHub();
  const token = () => service.contextToken({ provider: "codex", threadId: "thread-" + source.id });
  const launch = formatLaunch({
    task_id: task.id, stream_id: destination.id, request_id: "original-start", message: "Take exact Task in an existing Stream.",
  });
  await assert.rejects(service.call("hub_task_start", { ...launch, context_token: token() }), /capacity is exhausted/u);
  service = newHub();
  await service.call("hub_tasks_list", { context_token: token() });
  assert.equal(c.mcpOperation(launch.request_id).status, "unknown");
  const prepared = board.task(task.id);
  assert.equal(prepared.status, "starting");
  assert.equal(prepared.startEffectState, "admitted");
  assert.equal(prepared.startDestinationStreamId, destination.id);
  const cancel = { request_id: "recover-original", launch_request_id: launch.request_id.trim(), task_id: task.id,
    expected_task_revision: prepared.revision };
  const recover = (args = cancel) => service.call("hub_task_launch_cancel", { ...args, context_token: token() });
  return { root, get service() { return service; }, token, launch, recover, cancel, c, board, ledger, task, destination, deliveryIds,
    setBeforeProof: callback => { beforeProof = callback; },
    loseRecoveryAcknowledgment: () => { failRecoveryAcknowledgment = true; },
    reopenService: () => { service = newHub(); },
    allowNext: () => { nextCanStart = true; },
  };
}

for (const variant of ["legacy", "typed"]) {
  test("existing Stream Start recovers an exact pre-dispatch rejection: " + variant, async t => {
    const f = await rejectedLaunch(t, variant);
    const id = "mcp:" + f.launch.request_id;
    const before = f.ledger.get(id);
    assert.equal(before.state, "failed");
    assert.equal(before.revision, 1);
    const recovered = await f.recover();
    assert.equal(recovered.task.status, "open");
    assert.equal(recovered.task.streamId, null);
    assert.equal(recovered.cancelledLaunch.deliveryRejected, true);
    assert.equal(f.c.mcpOperation(f.launch.request_id).status, "failed");
    assert.equal(f.c.mcpOperation(f.launch.request_id).result.cancelled, true);
    assert.ok(f.c.stream(f.destination.id));
    assert.deepEqual(f.ledger.get(id), before);
    assert.deepEqual(await f.recover(), JSON.parse(JSON.stringify(recovered)));
    await assert.rejects(f.service.call("hub_task_start", { ...f.launch, context_token: f.token() }), /rejected before dispatch/u);
    assert.deepEqual(f.deliveryIds, [id]);
    f.allowNext();
    const next = await f.service.call("hub_task_start", { ...f.launch, context_token: f.token(), request_id: "new-start" });
    assert.equal(next.task.status, "started");
    assert.deepEqual(f.deliveryIds, [id, "mcp:new-start"]);
  });
}

for (const variant of ["accepted", "queued", "unknown", "foreign", "different-content", "later-revision"]) {
  test("existing Stream Start preserves uncertain or changed ownership: " + variant, async t => {
    const f = await rejectedLaunch(t, variant);
    const taskBefore = f.board.task(f.task.id);
    const originalBefore = f.c.mcpOperation(f.launch.request_id);
    if (variant === "later-revision") {
      f.setBeforeProof(() => {
        const database = new DatabaseSync(messageCommandLedgerPath(f.root));
        try {
          database.prepare("UPDATE message_commands SET revision = revision + 1 WHERE client_user_message_id = ?")
            .run("mcp:" + f.launch.request_id);
        } finally { database.close(); }
      });
    }
    await assert.rejects(f.recover());
    assert.deepEqual(f.board.task(f.task.id), taskBefore);
    assert.deepEqual(f.c.mcpOperation(f.launch.request_id), originalBefore);
    assert.deepEqual(f.deliveryIds, ["mcp:" + f.launch.request_id]);
  });
}

test("rejected Start recovery reads back the original after a lost acknowledgment", async t => {
  const f = await rejectedLaunch(t, "legacy");
  f.loseRecoveryAcknowledgment();
  await assert.rejects(f.recover(), error => error.cause?.message === "fixture lost recovery acknowledgment");
  assert.equal(f.c.mcpOperation(f.launch.request_id).status, "failed");
  assert.equal(f.c.mcpOperation(f.cancel.request_id).status, "unknown");
  const opened = f.board.task(f.task.id);
  f.reopenService();
  f.allowNext();
  await f.service.call("hub_task_start", { ...f.launch, context_token: f.token(), request_id: "new-start" });
  const current = f.board.task(f.task.id);
  const recovered = await f.recover();
  assert.deepEqual(recovered.task, { id: opened.id, status: "open", streamId: null, revision: opened.revision });
  assert.equal(f.c.mcpOperation(f.cancel.request_id).status, "succeeded");
  assert.equal(current.status, "started");
  assert.deepEqual(f.board.task(f.task.id), current);
  assert.deepEqual(f.deliveryIds, ["mcp:" + f.launch.request_id, "mcp:new-start"]);
});

test("rejected Start recovery rolls back the original when reopening the Task fails", async t => {
  const f = await rejectedLaunch(t, "legacy");
  const task = f.board.task(f.task.id);
  const original = f.c.mcpOperation(f.launch.request_id);
  const database = new DatabaseSync(path.join(f.root, "journal.sqlite"));
  try {
    database.exec(`
      CREATE TRIGGER reject_fixture_task_reopen BEFORE UPDATE OF status ON hub_board_tasks
      WHEN OLD.status = 'starting' AND NEW.status = 'open'
      BEGIN SELECT RAISE(ABORT, 'fixture rejected Task reopen'); END;
    `);
    await assert.rejects(f.recover(), /fixture rejected Task reopen/u);
    assert.deepEqual(f.board.task(f.task.id), task);
    assert.deepEqual(f.c.mcpOperation(f.launch.request_id), original);
    database.exec("DROP TRIGGER reject_fixture_task_reopen");
    const result = await f.recover({ ...f.cancel, request_id: "retry-recovery-after-rollback" });
    assert.equal(result.task.status, "open");
    assert.equal(f.c.mcpOperation(f.launch.request_id).status, "failed");
    assert.deepEqual(f.deliveryIds, ["mcp:" + f.launch.request_id]);
  } finally { database.close(); }
});

test("recovery accepts padded original Start identifiers and verifies the raw hash", async t => {
  const format = args => ({ ...args, task_id: " " + args.task_id + " ", request_id: " " + args.request_id + " ",
    stream_id: " " + args.stream_id + " ", new_stream_name: " " });
  const f = await rejectedLaunch(t, "legacy", format);
  const original = f.c.mcpOperation("original-start");
  assert.deepEqual(original.taskExecution.arguments, f.launch);
  assert.equal(original.argumentsHash, mcpArgumentsHash(f.launch));
  assert.notEqual(original.argumentsHash, mcpArgumentsHash({ ...f.launch, task_id: f.task.id }));
  const recovered = await f.recover();
  assert.equal(recovered.task.status, "open");
  assert.equal(recovered.cancelledLaunch.requestId, "original-start");
  assert.equal(recovered.cancelledLaunch.argumentsHash, original.argumentsHash);
  assert.deepEqual(f.deliveryIds, ["mcp:original-start"]);
});

for (const field of ["task_id", "request_id", "launch_request_id"]) {
  test("recovery reads back after acknowledgment loss with padded " + field, async t => {
    const f = await rejectedLaunch(t, "typed");
    const args = { ...f.cancel, [field]: " " + f.cancel[field] + " " };
    f.loseRecoveryAcknowledgment();
    await assert.rejects(f.recover(args), error => error.cause?.message === "fixture lost recovery acknowledgment");
    assert.equal(f.c.mcpOperation(f.launch.request_id).status, "failed");
    const receipt = f.c.mcpOperation(f.cancel.request_id);
    assert.equal(receipt.status, "unknown");
    assert.equal(receipt.argumentsHash, mcpArgumentsHash(args));
    f.reopenService();
    const token = f.token();
    const submit = input => f.service.submitTaskOperation("hub_task_launch_cancel", { ...input, context_token: token });
    await assert.rejects(submit(f.cancel), /request_id was already used/u);
    const foreignToken = f.service.contextToken({ provider: "codex", threadId: "thread-" + f.destination.id });
    await assert.rejects(f.service.submitTaskOperation("hub_task_launch_cancel", {
      ...args, context_token: foreignToken,
    }), /request_id was already used/u);
    assert.equal(f.c.mcpOperation(f.cancel.request_id).status, "unknown");
    await submit(args);
    const replay = await f.service.joinSubmittedTaskOperation({ ...args, context_token: token });
    assert.equal(replay.taskOperation.status, "succeeded");
    assert.equal(replay.taskOperation.argumentsHash, receipt.argumentsHash);
    assert.equal(replay.result.task.status, "open");
    assert.equal(replay.result.cancelledLaunch.requestId, f.launch.request_id);
    assert.deepEqual(f.deliveryIds, ["mcp:original-start"]);
  });
}
