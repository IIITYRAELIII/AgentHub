import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MessageReceiptRegistry } from "../../../src/infrastructure/persistence/message-receipts.mjs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createRecentRestartFailure } from "../../../src/application/restart-failure-notice.mjs";
import { RESTART_FAILURE_NOTICE_WINDOW_MS } from "../../../src/domain/maintenance-operation.mjs";
import { MaintenanceOperationStore } from "../../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { createDesktopReadComposition } from "../../../src/composition/desktop-read-composition.mjs";
import { RunJournalService } from "../../../src/application/run-journal-service.mjs";
import { TerminalTurnCommitService } from "../../../src/application/terminal-turn-commit-service.mjs";
import { ProviderTurnTerminalStore } from "../../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { TaskReadStateStore } from "../../../src/infrastructure/persistence/task-read-state-store.mjs";
import { TaskBoardService } from "../../../src/application/task-board-service.mjs";
import { JournalDatabase } from "../../../src/infrastructure/persistence/journal-database.mjs";
import { TaskBoardStore } from "../../../src/infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { RuntimeStateStore } from "../../../src/infrastructure/persistence/runtime-state-store.mjs";
import { MessageCommandLedgerStore } from "../../../src/infrastructure/persistence/message-command-ledger-store.mjs";
import { completeCodexAgentMessage } from "../../../src/providers/codex/codex-agent-message-reducer.mjs";

import { DesktopControlServer, callDesktopControl } from "../../../src/infrastructure/process/desktop-control.mjs";
import { runInNewContext } from "node:vm";
import { DeferredInputController } from "../../../src/application/deferred-input-controller.mjs";
import { taskOccupancyIdentity } from "../../../src/domain/task-runs.mjs";
import { deferredPendingInputSnapshot } from "../../../src/interfaces/desktop/desktop-snapshot.mjs";

test("OpenCode inbox projects quote source from the retained input without a recent receipt", () => {
  const source = { version: 1, provider: "opencode", threadId: "thread", turnId: "source-turn",
    itemId: "source-item", role: "agent", messageKey: "provider\u001fopencode\u001fthread\u001fsource-turn\u001fsource-item\u001fagent",
    surfaceKind: "message-body", surfaceIndex: 0, start: 0, end: 5,
    contentHash: `sha256:${"a".repeat(64)}`, surfaceHash: `sha256:${"a".repeat(64)}`,
    selectionHash: `sha256:${"a".repeat(64)}` };
  const responseAnnotations = [{ text: "quote", annotation: "anchor", source }];
  const item = { id: "input", clientUserMessageId: "client", provider: "opencode", threadId: "thread",
    manualOpenCodeSteer: true, waitReason: "provider-steer-inbox", steerTargetRunId: "run",
    steerTargetTurnId: "turn", nativeSteerMessageId: "native", dispatchingAt: "2026-12-21T12:00:00.000Z" };
  const deferred = { inputPreview: input => input, hasDurableSteerInbox: () => true };
  const expected = { runId: "run", turnId: "turn", nativeMessageId: "native", dispatchedAt: item.dispatchingAt,
    responseAnnotations, responseAnnotationRequest: "actual request" };
  for (const heading of ["## My request:", "## My request for Codex:"]) {
    const input = `# Response annotations:\n<response-annotations>\n${JSON.stringify(responseAnnotations)}`
      + `\n</response-annotations>\n\n${heading}\nactual request`;
    assert.deepEqual(deferredPendingInputSnapshot({ ...item, input }, deferred, {}).steerInbox, expected);
  }
  const receipt = { result: { responseAnnotations, responseAnnotationRequest: "actual request" } };
  assert.deepEqual(deferredPendingInputSnapshot({ ...item, input: "actual request" }, deferred,
    { forMessage: () => receipt }).steerInbox, expected);
});

test("Desktop snapshot transports deferred Task presentation within the existing response bound", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-snapshot-presentation-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  const catalog = new WorkspaceCatalogStore({ databaseFile });
  await catalog.load();
  const store = new TaskBoardStore({ databaseFile });
  const board = new TaskBoardService({ store, workspaceCatalog: catalog, desktopDatabaseFile: databaseFile });
  const workspace = catalog.createWorkspace({ name: "Snapshot presentation" });
  const details = "retained presentation ".repeat(20_000);
  for (let index = 0; index < 4; index += 1) {
    await board.create({
      text: `Snapshot card ${index}\n\n${details}`, source: "test", bucket: "workspace", workspaceId: workspace.id,
    });
  }
  const canonical = board.snapshot();
  const setup = fixture({ board: {
    get snapshotRevision() { return board.snapshotRevision; },
    readBoard: () => board.readDesktopBoard(),
    snapshot: () => assert.fail("compact Desktop snapshot read cards on the main thread"),
    workspaces: () => board.workspaces(),
  }, revision: () => `snapshot:${board.snapshotRevision}` });
  const server = new DesktopControlServer({
    runtimeRoot: directory,
    protectSecret: async () => {},
    handler: ({ action, params }) => action === "snapshot"
      ? setup.desktopSnapshot(params) : { task: board.card(params.id) },
  });
  t.after(async () => {
    await server.close();
    await board.closeDesktopCards();
    store.close();
    catalog.close();
    await rm(directory, { recursive: true, force: true });
  });
  await server.start();
  const snapshot = await callDesktopControl("snapshot", { compactSnapshot: true, snapshotProtocol: 4 }, {
    runtimeRoot: directory,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot), "utf8") < 4 * 1024 * 1024);
  const legacySnapshot = await callDesktopControl("snapshot", {}, { runtimeRoot: directory });
  assert.ok(Buffer.byteLength(JSON.stringify(legacySnapshot), "utf8") < 4 * 1024 * 1024);
  assert.ok(legacySnapshot.boardTasks.every(task => task.presentationDeferred === true));
  const summaries = snapshot.collectionDeltas.boardTasks.reset;
  assert.equal(canonical.length, 4);
  assert.deepEqual(summaries, board.snapshot({ compactPresentation: true }));
  for (const [index, task] of summaries.entries()) {
    assert.equal(task.presentationDeferred, true);
    assert.equal(task.detailsDeferred, true);
    assert.equal(task.text, task.title);
    assert.equal(Object.hasOwn(task, "rawText"), false);
    assert.equal(Object.hasOwn(task, "correctedText"), false);
    assert.equal(Object.hasOwn(task, "description"), false);
    assert.equal(task.descriptionPreview, canonical[index].description.slice(0, 320));
  }
  const addressed = summaries[0];
  const read = await callDesktopControl("task-read", { id: addressed.id }, { runtimeRoot: directory });
  assert.equal(read.task.description, canonical[0].description);
  assert.equal(read.task.detailsRevision, addressed.detailsRevision);
  assert.equal(read.task.rawText, canonical[0].rawText);
  const oldRevision = addressed.detailsRevision;
  await board.update({ id: addressed.id, title: addressed.title, description: "changed exact presentation" });
  const changed = await setup.desktopSnapshot({ compactSnapshot: true, snapshotProtocol: 4,
    boardTasksVersion: snapshot.collectionDeltas.boardTasks.version });
  const updated = changed.collectionDeltas.boardTasks.upserts.find(task => task.id === addressed.id);
  assert.notEqual(updated.detailsRevision, oldRevision);
  assert.equal(board.card(addressed.id).description, "changed exact presentation");
});

test("Desktop board retries a moved card before sending either protocol's first snapshot", async () => {
  let revision = "original";
  const reads = [];
  const traces = [];
  const workspaceId = () => `workspace-${revision}`;
  const { desktopSnapshot } = fixture({
    commandTrace: { startBestEffortSpan: input => ({ finish: result => traces.push({ ...input, ...result }) }) },
    board: {
      get snapshotRevision() { return revision; },
      get catalogRevision() { return revision; },
      readBoard: () => new Promise(resolve => reads.push({
        revision, resolve,
        board: {
          workspaces: [{ id: workspaceId() }],
          boardLayout: { columnOrder: ["workspace:" + workspaceId()] },
          boardTasks: [{ id: "moving-card", workspaceId: workspaceId(), detailsRevision: revision }],
        },
      })),
    },
    revision: () => revision,
  });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const first = desktopSnapshot({ clientTraceId: "first-board-read" });
  const compact = desktopSnapshot({ compactSnapshot: true, snapshotProtocol: 4 });
  await flush();
  assert.deepEqual(reads.map(read => read.revision), ["original"]);

  revision = "updated";
  const later = desktopSnapshot();
  reads[0].resolve({ board: reads[0].board, workMs: 25 });
  await flush();
  assert.deepEqual(reads.map(read => read.revision), ["original", "updated"]);
  reads[1].resolve({ board: reads[1].board, workMs: 10 });

  const [legacy, modern, subsequent] = await Promise.all([first, compact, later]);
  for (const [snapshot, cards, workspaces] of [
    [legacy, legacy.boardTasks, legacy.workspaces],
    [modern, modern.collectionDeltas.boardTasks.reset, modern.collectionDeltas.workspaces.reset],
    [subsequent, subsequent.boardTasks, subsequent.workspaces],
  ]) {
    assert.equal(snapshot.catalogRevision, "updated");
    assert.deepEqual(snapshot.boardLayout.columnOrder, ["workspace:workspace-updated"]);
    assert.deepEqual(workspaces, [{ id: "workspace-updated" }]);
    assert.deepEqual(cards, [{ id: "moving-card", workspaceId: "workspace-updated", detailsRevision: "updated" }]);
  }
  assert.equal(legacy.snapshotTiming.boardWorkerMs, 35);
  assert.deepEqual(traces.map(({ commandId, stage, outcome, metadata }) => [commandId, stage, outcome, metadata]),
    [["first-board-read", "snapshot-board-read", "succeeded", { workerMs: 35, revisionRetries: 1 }]]);
  assert.deepEqual((await desktopSnapshot()).boardTasks, reads[1].board.boardTasks);
  assert.equal(reads.length, 2);
});

test("Desktop board reuses unrelated commits and fences racing card and Workspace edits", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-board-wal-progress-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  const catalog = new WorkspaceCatalogStore({ databaseFile });
  await catalog.load();
  const store = new TaskBoardStore({ databaseFile });
  const board = new TaskBoardService({ store, workspaceCatalog: catalog, desktopDatabaseFile: databaseFile });
  const writer = new DatabaseSync(databaseFile);
  t.after(async () => {
    await board.closeDesktopCards();
    writer.close();
    store.close();
    catalog.close();
    await rm(directory, { recursive: true, force: true });
  });
  const workspace = catalog.createWorkspace({ name: "Unchanged column" });
  const task = await board.create({ text: "Unchanged card", workspaceId: workspace.id, bucket: "workspace" });
  writer.exec("CREATE TABLE unrelated_fixture (id INTEGER PRIMARY KEY)");
  let reads = 0;
  let commits = "unrelated";
  let revisionAtDispatch;
  const { desktopSnapshot } = fixture({
    board: {
      get snapshotRevision() { return board.snapshotRevision; },
      get catalogRevision() { return catalog.snapshotRevision; },
      async readBoard() {
        reads += 1;
        revisionAtDispatch = catalog.snapshotRevision;
        const before = board.snapshotRevision;
        const result = await board.readDesktopBoard();
        if (commits === "unrelated") {
          writer.exec("INSERT INTO unrelated_fixture DEFAULT VALUES");
          assert.equal(board.snapshotRevision, before);
        } else if (commits === "workspace") {
          assert.ok(reads <= 3, "the same request must not wait for Workspace edits to stop");
          writer.prepare("UPDATE hub_workspaces SET name = ? WHERE id = ?").run("Workspace " + reads, workspace.id);
          assert.notEqual(board.snapshotRevision, before);
        }
        return result;
      },
    },
    revision: () => board.snapshotRevision,
  });

  const [legacy, modern] = await Promise.all([
    desktopSnapshot(),
    desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true }),
  ]);
  assert.equal(reads, 1);
  assert.equal(writer.prepare("SELECT COUNT(*) AS count FROM unrelated_fixture").get().count, 1);
  const expected = board.snapshot({ compactPresentation: true });
  assert.equal(expected[0].id, task.id);
  for (const [snapshot, cards, workspaces] of [
    [legacy, legacy.boardTasks, legacy.workspaces],
    [modern, modern.collectionDeltas.boardTasks.reset, modern.collectionDeltas.workspaces.reset],
  ]) {
    assert.equal(snapshot.catalogRevision, revisionAtDispatch);
    assert.deepEqual(cards, expected);
    assert.deepEqual(workspaces, board.workspaces());
    assert.deepEqual(snapshot.boardLayout, board.layout());
  }

  writer.exec("INSERT INTO unrelated_fixture DEFAULT VALUES");
  assert.equal((await desktopSnapshot({ knownVersion: legacy.version })).notModified, true);
  assert.equal(reads, 1);
  writer.prepare("UPDATE hub_board_tasks SET title = ? WHERE id = ?").run("Changed card", task.id);
  commits = "workspace";
  const overlapping = await desktopSnapshot({ knownVersion: legacy.version });
  assert.equal(reads, 3);
  assert.equal(overlapping.boardTasks.find(item => item.id === task.id).title, "Changed card");
  assert.equal(overlapping.workspaces.find(item => item.id === workspace.id).name, "Workspace 2");
  assert.equal(overlapping.catalogRevision, revisionAtDispatch);
  commits = "none";
  const stable = await desktopSnapshot({ knownVersion: overlapping.version });
  assert.equal(reads, 4, "the overlapping read must not certify the cache at the latest revision");
  assert.equal(stable.catalogRevision, catalog.snapshotRevision);
  assert.equal(stable.workspaces.find(item => item.id === workspace.id).name, "Workspace 3");
  assert.equal((await desktopSnapshot({ knownVersion: stable.version })).notModified, true);
  assert.equal(reads, 4);
});

test("Desktop board can read again after a worker failure", async () => {
  const traces = [];
  let fail = true;
  const { desktopSnapshot } = fixture({
    commandTrace: { startBestEffortSpan: input => ({ finish: result => traces.push({ ...input, ...result }) }) },
    board: {
      snapshotRevision: "unchanged",
      readBoard: async () => {
        if (fail) throw new Error("reader lost");
        return { board: { boardTasks: [{ id: "retry" }], workspaces: [] }, workMs: 5 };
      },
    },
  });
  await assert.rejects(desktopSnapshot({ clientTraceId: "failed-board-read" }), /reader lost/);
  assert.deepEqual(traces.map(({ commandId, outcome }) => [commandId, outcome]), [["failed-board-read", "failed"]]);
  fail = false;
  assert.deepEqual((await desktopSnapshot()).boardTasks, [{ id: "retry" }]);
});

async function cancelledReceiptFixture(t, later = 0) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub422-aged-receipt-"));
  const store = new RuntimeStateStore({ dataDir: directory });
  let external;
  t.after(async () => { external?.close(); await store.close(); await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); });
  const item = { id: "old-release-event", clientUserMessageId: "release:original:1441:operation.resumed",
    provider: "codex", threadId: "thread-1", streamId: "stream-1", projectRoot: "D:/work",
    input: "synthetic queued event", temporaryFiles: [], createdAt: new Date().toISOString() };
  const registry = new MessageReceiptRegistry();
  registry.reserve(item, "original-receipt-fingerprint", { id: item.id, streamId: item.streamId,
    accepted: true, queued: true, deferred: true, providerAccepted: false });
  await store.saveDeferredIntake({ item, destination: "queued", receipt: registry.get(item) });
  for (let i = 0; i < later; i++) registry.reserve({ ...item, clientUserMessageId: `later-${i}` },
    `later-fingerprint-${i}`, { id: `later-item-${i}`, accepted: true });
  const setup = fixture({ revisionFn: () => String(store.messageCommandRevision ?? 0),
    receiptForCommand: id => store.projectMessageReceipt({ clientUserMessageId: id }),
    recentReceipts: () => registry.snapshot().slice(-100).map(receipt => store.projectMessageReceipt(receipt)) });
  setup.state.receipts = registry.snapshot().slice(-100).map(receipt => store.projectMessageReceipt(receipt));
  external = new MessageCommandLedgerStore({ dataDir: directory });
  return { ...setup, store, item, registry, cancel: () => external.cancelQueuedInput(item) };
}

test("snapshot rechecks an addressed queued receipt beyond 100 later receipts and preserves its canonical cancellation", async t => {
  const f = await cancelledReceiptFixture(t, 120);
  const before = await f.desktopSnapshot({ messageReceiptIds: [f.item.clientUserMessageId] });
  assert.equal(before.messageReceipts.find(item => item.clientUserMessageId === f.item.clientUserMessageId)?.queued, true);
  assert.equal((await f.desktopSnapshot({ knownVersion: before.version, messageReceiptIds: [f.item.clientUserMessageId] })).notModified, true);
  f.cancel();
  const after = await f.desktopSnapshot({ knownVersion: before.version, messageReceiptIds: [f.item.clientUserMessageId] });
  assert.notEqual(after.notModified, true);
  const cancelled = after.messageReceipts.find(item => item.clientUserMessageId === f.item.clientUserMessageId);
  assert.equal(cancelled.cancelled, true); assert.equal(cancelled.queued, false);
  assert.equal(cancelled.clientUserMessageId, f.item.clientUserMessageId);
});

test("external canonical cancellation invalidates the live snapshot cache without a facade-local revision bump", async t => {
  const f = await cancelledReceiptFixture(t);
  const before = await f.desktopSnapshot();
  const revision = f.store.messageCommandRevision;
  f.cancel();
  const after = await f.desktopSnapshot({ knownVersion: before.version });
  assert.notEqual(f.store.messageCommandRevision, revision);
  assert.notEqual(after.notModified, true);
  // The production recent-receipts port reprojects cached receipts canonically.
  f.state.receipts = f.registry.snapshot().map(item => f.store.projectMessageReceipt(item));
  const fresh = await f.desktopSnapshot({ refresh: true });
  assert.equal(fresh.messageReceipts[0].cancelled, true);
});

test("changing addressed receipt identities cannot reuse a different snapshot request cache", async t => {
  const f = await cancelledReceiptFixture(t, 120);
  const before = await f.desktopSnapshot();
  const after = await f.desktopSnapshot({ knownVersion: before.version, messageReceiptIds: [f.item.clientUserMessageId] });
  assert.notEqual(after.notModified, true);
  assert.ok(after.messageReceipts.some(item => item.clientUserMessageId === f.item.clientUserMessageId));
});

test("exact receipt display follows queued and active messages without changing wire input", async () => {
  const receipts = new MessageReceiptRegistry();
  const identity = { provider: "codex", threadId: "thread-1", clientUserMessageId: "client-1" };
  const raw = "Ответ на вопрос агента [call-123]\nИсходный Thread: thread-1\n\nВопрос\nОтвет: Да";
  const displayText = "Вопрос\nОтвет: Да";
  receipts.reserve(identity, "fingerprint", { pending: true, displayText });
  const setup = fixture({ receiptForMessage: (key) => receipts.get(key) });
  setup.state.queued = [{ ...identity, id: "queue-1", input: raw }];
  setup.state.pending = [{ ...identity, id: "pending-1", input: raw }];
  let snapshot = await setup.desktopSnapshot();
  assert.deepEqual(snapshot.deferredInputs.map((item) => [item.text, item.preview]), [[displayText, displayText], [displayText, displayText]]);
  assert.equal(setup.state.queued[0].input, raw);
  setup.run.promptPreview = raw;
  setup.run.userMessages[0].text = raw;
  const live = setup.desktopRunSnapshot(setup.run);
  assert.equal(live.prompt, displayText);
  assert.equal(live.userMessages[0].text, displayText);
  assert.equal(setup.run.userMessages[0].text, raw);
  setup.run.threadId = "other-thread";
  setup.state.queued[0].threadId = "other-thread";
  setup.state.pending[0].clientUserMessageId = "different-id";
  snapshot = await setup.desktopSnapshot();
  assert.deepEqual(snapshot.deferredInputs.map((item) => item.text), [raw, raw]);
  assert.equal(setup.desktopRunSnapshot(setup.run).userMessages[0].text, raw);
});
import {
  createDesktopSnapshotFactory,
  workspaceBindingForTask,
} from "../../../src/interfaces/desktop/desktop-snapshot.mjs";
import { mergeTaskCatalog } from "../../../src/application/task-catalog-projection.mjs";
import { messageWithTaskReferences, taskReferenceDescriptor } from "../../../src/domain/task-board-task.mjs";
import { createInterstreamMessage, interstreamOriginAuthor } from "../../../src/domain/interstream-message.mjs";
import { restoreDeferredInput } from "../../../src/domain/deferred-input.mjs";
import { ClaudeEventService } from "../../../src/providers/claude/claude-event-service.mjs";
import { RunProgressPresentation } from "../../../src/application/run-progress-presentation.mjs";

test("generic annotation live Claude deltas remain raw while desktop and progress project both aliases",()=>{
  const setup=fixture(); const run=setup.run; run.provider='claude'; run.responseText='';
  const names=['isSelectedRun','reindexRun','setSelectedThread','runTitle','bindRunMessage','retargetClientSelection','saveState','noteActivity','scheduleProgress','appendReasoning','setStage','appendActivity','invalidateCatalog','trackContextUsage'];
  const service=new ClaudeEventService(Object.fromEntries(names.map(name=>[name,()=>false])));
  const progress=new RunProgressPresentation({telegramLimit:10000,formatProgressHeartbeat:()=>'',claudeModelLabels:{},codexReasoningLabels:{},currentClaudeModel:()=>'',currentClaudeReasoning:()=>'',taskExecutionOwners:{HUB:'hub'},taskExecutionRuntimeLabel:()=>'',formatProgressHeading:()=>'',taskTitle:()=>'',showProject:()=>false});
  run.userMessages[0].text='User :agent-annotation{index="1"}';
  service.handle(run,{event:{type:'stream_event',event:{type:'content_block_delta'}},textDelta:':agent-annotation{index="'});
  assert.equal(run.responseText,':agent-annotation{index="');
  assert.equal(setup.desktopRunSnapshot(run).response,'');
  assert.doesNotMatch(progress.render(run),/:agent/u);
  service.handle(run,{event:{type:'stream_event',event:{type:'content_block_delta'}},textDelta:'1"} Answer :codex-annotation{index="1"} continued'});
  const snapshot=setup.desktopRunSnapshot(run);
  assert.match(snapshot.response,/Цитата 1/u); assert.deepEqual(snapshot.responseAnnotationReferences,[{index:1,position:{start:0,end:8}}]);
  assert.equal(snapshot.userMessages[0].text,'User :agent-annotation{index="1"}');
  assert.ok(run.responseText.startsWith(':agent-annotation')); assert.doesNotMatch(progress.render(run),/:agent|:codex/u);
});
import {
  createMaintenanceOperation,
  MAINTENANCE_OPERATION_KINDS,
  MAINTENANCE_OPERATION_STATUSES,
} from "../../../src/domain/maintenance-operation.mjs";

function blockedRestartOperation(blockingCount = 6) {
  return createMaintenanceOperation({
    operationId: "restart-1",
    kind: MAINTENANCE_OPERATION_KINDS.RESTART,
    streamId: "stream-1",
    threadId: "thread-1",
    status: MAINTENANCE_OPERATION_STATUSES.BLOCKED,
    phase: "waiting-for-work",
    blockers: ["active-work"],
    metadata: { blockingCount },
    createdAt: "2026-07-30T10:01:00.000Z",
  });
}

test("live snapshots carry only the addressed frozen answers that fit and skip repeats", async () => {
  const calls = [];
  const answer = { dialog: true, text: "Details", questions: [], answers: {} };
  const setup = fixture({ readAnswers: ({ messages }) => {
    calls.push(messages);
    return messages.map(() => answer);
  } });
  const root = "question-answer:" + "a".repeat(64);
  const steer = "question-answer:" + "b".repeat(64);
  setup.run.clientUserMessageId = root;
  setup.run.userMessages[0].clientUserMessageId = root;
  setup.run.userMessages.push({ role: "user", itemId: "user-2", clientUserMessageId: steer,
    turnUserSlot: "steer", text: "Reply" });
  const options = { snapshotProtocol: 4, compactSnapshot: true, includeQuestionAnswers: true };
  const legacy = await setup.desktopSnapshot({ ...options, includeQuestionAnswers: false });
  assert.equal(legacy.questionAnswers, undefined);
  const full = await setup.desktopSnapshot(options);
  const identity = { provider: "codex", threadId: "thread-1", streamId: "stream-1" };
  assert.deepEqual(full.questionAnswers, [steer, root].map(clientUserMessageId => ({
    ...identity, clientUserMessageId, answer,
  })));
  assert.equal(full.version, legacy.version);
  assert.ok(full.snapshotTiming.liveAnswersMs >= 0);
  assert.ok(full.snapshotTiming.totalMs >= full.snapshotTiming.liveAnswersMs);
  assert.equal(calls.length, 1);
  setup.run.responseText += " more";
  const knownQuestionAnswers = [steer, root].map(id => JSON.stringify(["codex", "thread-1", "stream-1", id]));
  const delta = await setup.desktopSnapshot({ ...options, knownQuestionAnswers,
    conversationsVersion: full.collectionDeltas.conversations.version });
  assert.equal(delta.questionAnswers, undefined);
  assert.equal(calls.length, 1);
  assert.deepEqual((await setup.desktopSnapshot(options)).questionAnswers, full.questionAnswers);
  const small = await setup.desktopSnapshot({ ...options, maxResponseBytes: 64 });
  assert.equal(small.questionAnswers, undefined);
  assert.equal(small.collectionDeltas.conversations.reset[0].run.clientUserMessageId, root);
  const fresh = await setup.desktopSnapshot({ includeQuestionAnswers: true });
  assert.deepEqual(fresh.questionAnswers, full.questionAnswers);
});

test("live answers depend on the receiving browser even at the same conversations version", async () => {
  const replyId = "question-answer:" + "f".repeat(64);
  const answer = { dialog: true, text: "Details ".repeat(200), questions: [], answers: {} };
  const setup = fixture({ readAnswers: ({ messages }) => messages.map(() => answer) });
  setup.run.clientUserMessageId = replyId;
  setup.run.userMessages[0].clientUserMessageId = replyId;
  setup.state.boardTasks = Array.from({ length: 40 }, (_, i) => ({ id: "board-" + i, text: "Board ".repeat(80) }));
  const options = { snapshotProtocol: 4, compactSnapshot: true };
  const baseline = await setup.desktopSnapshot(options);
  const maxResponseBytes = Buffer.byteLength(JSON.stringify(baseline)) + 128;
  options.includeQuestionAnswers = true;
  const first = await setup.desktopSnapshot({ ...options, maxResponseBytes });
  const second = await setup.desktopSnapshot(options);
  const conversationsVersion = first.collectionDeltas.conversations.version;
  assert.equal(first.questionAnswers, undefined);
  assert.equal(second.questionAnswers[0].clientUserMessageId, replyId);
  assert.equal(conversationsVersion, second.collectionDeltas.conversations.version);
  setup.run.responseText += " continued";
  const next = { ...options, maxResponseBytes, conversationsVersion,
    boardTasksVersion: first.collectionDeltas.boardTasks.version };
  const delta = await setup.desktopSnapshot(next);
  assert.equal(delta.collectionDeltas.conversations.upserts[0].run.clientUserMessageId, replyId);
  assert.deepEqual(delta.questionAnswers, second.questionAnswers);
  assert.ok(Buffer.byteLength(JSON.stringify(delta)) <= maxResponseBytes);
  const key = threadId => JSON.stringify(["codex", threadId, "stream-1", replyId]);
  const wrong = await setup.desktopSnapshot({ ...next, knownQuestionAnswers: [key("other")] });
  assert.deepEqual(wrong.questionAnswers, second.questionAnswers);
  const received = await setup.desktopSnapshot({ ...next, knownQuestionAnswers: [key("thread-1")] });
  assert.equal(received.questionAnswers, undefined);
});

function fixture(overrides = {}) {
  const selected = {
    provider: "codex",
    projectRoot: "D:/work",
    threadId: "thread-1",
    ...(overrides.selected ?? {}),
  };
  const run = {
    id: "run-1",
    turnId: "turn-1",
    provider: "codex",
    projectRoot: "D:/work",
    threadId: "thread-1",
    status: "running",
    observer: true,
    executionOwner: "hub",
    appServer: "Agent Hub Server",
    model: "gpt-test",
    reasoning: "high",
    progressStage: "Проверяю",
    promptPreview: "Вопрос",
    userMessages: [{
      itemId: "user-1",
      clientUserMessageId: "client-1",
      role: "user",
      text: "Вопрос",
    }],
    progressReasoning: "Ход работы",
    responseText: "Ответ",
    clientUserMessageId: "client-1",
    responseItemId: "response-1",
    responseItems: [{ id: "response-1", phase: "commentary" }],
    submittedAt: "2026-07-30T09:59:00.000Z",
    startedAt: "2026-07-30T10:00:00.000Z",
    lastMeaningfulProgressAt: "2026-07-30T10:01:00.000Z",
    activities: [{ id: 1 }, { id: 2 }],
    activityGroups: [{ id: "commentary-1", reasoning: "Ход работы", activities: [{ id: 1 }] }],
  };
  const entry = {
    ...selected,
    streamId: "stream-1",
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    workspaceKind: "user",
    streamId: "stream-1",
    streamName: null,
    streamDisplayName: "",
    streamOrdinal: 1,
    threadPosition: 1,
    sessionCwd: "D:/work/repository",
    title: "Задача",
    running: true,
    activityUnknown: false,
    executionOwner: "vscode",
    startedAt: "2026-07-30T09:55:00.000Z",
    lastActivityAtMs: 100,
    updatedAtMs: 200,
  };
  const state = {
    entries: [entry],
    catalogStale: false,
    refreshCalls: [],
    warnings: [],
    usage: {
      usedTokens: 250,
      modelContextWindow: 1_000,
      turnId: "turn-1",
      updatedAt: "2026-07-30T10:01:00.000Z",
    },
    compaction: { id: "compact-1", status: "running" },
    run,
    lastMessage: {
      text: "Последний ответ",
      updatedAt: "2026-07-30T09:59:00.000Z",
      turnId: "turn-previous",
    },
    pending: [],
    queued: [],
    receipts: [],
    messagePins: [],
    revision: "initial",
    boardRevision: "board:1",
    snapshotBuilds: 0,
    boardSnapshotBuilds: 0,
    boardWorkspaceBuilds: 0,
    boardLayoutBuilds: 0,
    restartRequest: null,
    maintenance: null,
    telemetry: [],
    telemetryCalls: [],
    runForTask: null,
    refreshCatalog: null,
    ...overrides,
  };
  const factory = (overrides.createFactory ?? createDesktopSnapshotFactory)({
    backgroundVisibility: overrides.backgroundVisibility,
    clock: {
      nowMs: () => 7_000,
      nowIso: () => "2026-07-30T10:02:00.000Z",
    },
    context: {
      latestUsage: () => state.usage,
      isCompacting: (threadId) => threadId === "thread-1" && state.compaction?.status === "running",
      compactionFor: (threadId) => (
        threadId === "thread-1" ? state.compaction : undefined
      ),
    },
    maintenance: {
      entryFor: () => state.maintenance,
    },
    telemetry: {
      recent: async (params) => {
        state.telemetryCalls.push(params);
        return state.telemetry;
      },
    },
    board: overrides.board ?? {
      get snapshotRevision() {
        return state.boardRevision;
      },
      snapshot: () => {
        state.boardSnapshotBuilds += 1;
        return state.boardTasks ?? [{ id: "board-task-1", text: "Проверить дашборд" }];
      },
      workspaces: () => {
        state.boardWorkspaceBuilds += 1;
        return state.workspaces
          ?? [{ id: "workspace-2", name: "Second" }, { id: "workspace-1", name: "First" }];
      },
      archivedWorkspaces: () => state.archivedWorkspaces ?? [],
      layout: () => {
        state.boardLayoutBuilds += 1;
        return {
          columnOrder: ["workspace:workspace-2", "notes", "workspace:workspace-1"],
          notesComment: "Кино",
        };
      },
    },
    runs: {
      forTask: (task) => {
        state.snapshotBuilds += 1;
        return state.runForTask?.(task)
          ?? (task.threadId === "thread-1" ? state.run : null);
      },
      titleFor: (item) => item.taskTitle ?? "Задача",
    },
    tasks: {
      savedLastMessage: () => state.lastMessage,
      projectNameFor: () => "Проект",
      entryIsSelected: (left, right) => (
        left.provider === right.provider
        && left.projectRoot === right.projectRoot
        && left.threadId === right.threadId
      ),
      executionRuntimeLabel: (owner) => `runtime:${owner}`,
      orderingActivityAtMs: (_item, { run: activeRun }) => (
        activeRun ? 300 : 200
      ),
      samePath: (left, right) => left.toLowerCase() === right.toLowerCase(),
    },
    catalog: {
      entries: () => state.entries,
      stale: () => state.catalogStale,
      refresh: async (options) => state.refreshCatalog?.(options) ?? state.refreshCalls.push(options),
      merge: mergeTaskCatalog,
    },
    selection: {
      selectedTask: () => selected,
      hasThread: () => true,
      selectedTurnTarget: () => selected,
      activeProject: () => ({ name: "Проект" }),
      activeThreadTitle: () => "Задача",
    },
    settings: {
      current: () => ({
        activeProvider: "codex",
        activeProjectRoot: "D:/work",
        codexModel: "gpt-test",
        claudeModel: "opus",
        codexReasoningEffort: "high",
        claudeReasoningEffort: "medium",
        codexCollaborationMode: "default",
        claudeCollaborationMode: "plan",
        autoApprove: true,
        activityRecentMinutes: 180,
        streamOrderMode: "manual",
        streamCardWidthMode: "fixed",
        streamCardFixedWidth: 237,
        streamCardGapEnabled: true,
        quickMessageActionMode: "send",
        textPreviewWordWrap: overrides.textPreviewWordWrap,
        quickMessages: {
          global: [{ label: "Пинг", text: "пинг" }],
          streams: { "stream-1": [{ label: "релизь", text: "релизь" }] },
          workspaces: {},
        },
        codexModels: [{ value: "gpt-test", label: "GPT Test" }],
        codexModelLabel: () => "GPT Test",
        claudeModels: ["opus"],
        claudeModelLabels: { opus: "Opus" },
        reasoningEfforts: ["medium", "high"],
        reasoningLabels: { medium: "Medium", high: "High" },
        collaborationModes: ["default", "plan"],
        collaborationModeLabels: { default: "Default", plan: "Plan" },
        projects: [{ name: "Проект", path: "d:/WORK" }],
        ...(overrides.currentSettings ?? {}),
      }),
    },
    deferred: {
      pendingValues: () => state.pending,
      queuedValues: () => state.queued,
      queuedBehindPending: overrides.queuedBehindPending,
      inputPreview: (input) => String(input),
    },
    receipts: {
      recent: () => overrides.recentReceipts?.() ?? state.receipts,
      forCommand: overrides.receiptForCommand,
      forMessage: overrides.receiptForMessage ?? (() => null),
      forTurn: overrides.receiptsForTurn ?? (() => []),
    },
    pins: {
      snapshot: () => state.messagePins,
    },
    approvals: {
      readAnswers: overrides.readAnswers,
      snapshot: () => [{ id: "approval-1" }],
    },
    restart: {
      request: () => state.restartRequest,
      failure: () => overrides.restartFailure?.() ?? null,
      blockingRuns: () => [{ id: "blocking-1" }],
      compactionCount: () => 1,
      mediaJobCount: () => 2,
      speechJobCount: () => 3,
    },
    exchangeRates: {
      snapshot: () => ({
        usdRub: 78.4049,
        effectiveDate: "2026-07-30",
        source: "cbr",
      }),
    },
    server: {
      snapshot: overrides.serverSnapshot ?? (async ({ activeCount, restart }) => ({
        process: { status: "running", activeCount },
        restart,
      })),
    },
    revision: overrides.revision
      ?? (() => (overrides.revisionFn ? overrides.revisionFn() : state.revision)),
    readState: {
      hasUnread: (value) => value.accountId === "owner" && value.answerTurnId !== "turn-previous",
    },
    monotonicNow: overrides.monotonicNow,
    commandTrace: overrides.commandTrace,
    warn: (...args) => state.warnings.push(args),
  }, state);
  return { ...factory, state, selected, run, entry };
}

test("desktop full and compact snapshots publish the shared text preview setting", async () => {
  const legacy = fixture();
  assert.equal((await legacy.desktopSnapshot()).settings.textPreviewWordWrap, false);
  const saved = fixture({ textPreviewWordWrap: true });
  assert.equal((await saved.desktopSnapshot()).settings.textPreviewWordWrap, true);
  assert.equal((await saved.desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true })).settings.textPreviewWordWrap, true);
});

test("DashBot remains selectable without live or completed activity while the ordinary stream stays active", async () => {
  const background = { stream: id => id === "service", thread: ref => ref?.threadId === "dashbot" };
  const setup = fixture({ selected: { threadId: "dashbot" }, backgroundVisibility: () => background });
  setup.state.entries = [
    { ...setup.entry, threadId: "dashbot", streamId: "service", workspaceName: "Other", title: "DashBot",
      activityUnknown: true, lastActivityAtMs: Date.now() },
    { ...setup.entry, threadId: "thread-1", title: "DashBot" },
  ];
  for (const active of [true, false]) {
    setup.state.runForTask = task => task.threadId === "dashbot"
      ? { ...setup.run, threadId: "dashbot", status: active ? "running" : "completed" } : null;
    setup.state.revision = String(active);
    const state = await setup.desktopSnapshot();
    const bot = state.tasks.find(task => task.threadId === "dashbot");
    const user = state.tasks.find(task => task.threadId === "thread-1");
    assert.equal(state.selected.threadId, "dashbot");
    assert.equal(bot.workspaceName, "Other");
    assert.equal(bot.selected, true);
    assert.equal(bot.running, false);
    assert.equal(bot.activityUnknown, false);
    assert.equal(bot.unread, false);
    assert.equal(bot.orderingActivityAtMs, 0);
    assert.equal(bot.run, null);
    assert.equal(bot.context, null);
    assert.equal(bot.lastAnswerAt, null);
    assert.equal(user.running, true);
    assert.equal(state.activeCount, 1);
  }
});

test("composed exact read ACK does not await unrelated snapshot projections", async () => {
  let cursor = null;
  const reads = [];
  const setup = fixture({
    serverSnapshot: () => { throw new Error("unrelated server projection must not run for ACK"); },
    createFactory: (snapshot, state) => createDesktopReadComposition({
      snapshot,
      history: {},
      readModel: {
        readStateStore: {
          get: () => cursor,
          markRead: (value) => {
            reads.push(value);
            cursor = { answerAtMs: Date.parse(value.answerAt), answerTurnId: value.answerTurnId,
              answerRevision: value.answerRevision };
            return cursor;
          },
        },
        trustedDeviceUserId: (context) => context?.userId ?? "owner",
        hasAllowedUsers: () => true,
        lastTaskMessage: (task) => task?.provider === "codex" && task?.threadId === "thread-1"
          ? state.lastMessage : null,
      },
    }),
  });
  setup.state.lastMessage.terminalRevision = 2;
  const final = { provider: "codex", threadId: "thread-1", turnId: "turn-previous", revision: 2 };
  const result = await setup.markDesktopTaskRead({ final, streamId: "stream-1", accountId: "forged" });
  assert.equal(result.marked, true);
  assert.equal(reads[0].accountId, "owner");
  assert.equal(setup.state.snapshotBuilds, 0);
  assert.equal((await setup.markDesktopTaskRead({ final: { ...final, revision: 1 } })).reason, "stale-final");
  for (const params of [
    { final: { ...final, provider: "claude" } },
    { final: { ...final, threadId: "foreign" } },
    { final, streamId: "foreign" },
  ]) assert.equal((await setup.markDesktopTaskRead(params)).marked, false);
  assert.equal(reads.length, 1);
  // Preserve the existing selected-Thread fallback when catalog discovery has
  // not retained it yet. This reads its exact saved final, never another head.
  setup.state.entries = [];
  assert.equal((await setup.markDesktopTaskRead({ final })).marked, true);
  setup.selected.threadId = "different";
  assert.equal((await setup.markDesktopTaskRead({ final })).marked, false);
});

test("selected transient exact Stream from canonical snapshot advances the durable read cursor", async () => {
  const { TaskReadStateStore } = await import("../../../src/infrastructure/persistence/task-read-state-store.mjs");
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-read-transient-"));
  const store = new TaskReadStateStore({ dataDir });
  await store.initialize();
  try {
    const workspace = { id: "workspace-1", name: "First", kind: "user", streams: [{
      id: "stream-1", name: "Selected", threads: [{ provider: "codex", threadId: "thread-1", position: 1 }],
    }] };
    const setup = fixture({
      entries: [], run: null, workspaces: [workspace],
      createFactory: (snapshot, state) => createDesktopReadComposition({
        snapshot, history: {}, readModel: {
          readStateStore: store,
          trustedDeviceUserId: () => "owner", hasAllowedUsers: () => true,
          lastTaskMessage: (task) => task?.provider === "codex" && task?.threadId === "thread-1"
            ? state.lastMessage : null,
        },
      }),
    });
    setup.state.lastMessage.terminalRevision = 2;
    assert.equal(setup.selected.streamId, undefined);
    const view = await setup.desktopSnapshot();
    const displayed = view.tasks.find(task => task.provider === "codex" && task.threadId === "thread-1");
    assert.equal(displayed.streamId, "stream-1");
    assert.equal(displayed.unread, true);
    const builds = setup.state.snapshotBuilds;
    const boardBuilds = setup.state.boardSnapshotBuilds;
    assert.equal((await setup.markDesktopTaskRead({ final: displayed.latestFinal, streamId: "foreign" })).marked, false);
    const result = await setup.markDesktopTaskRead({ final: displayed.latestFinal, streamId: displayed.streamId });
    assert.equal(result.marked, true);
    assert.equal(store.get({ accountId: "owner", provider: "codex", threadId: "thread-1" }).answerRevision, 2);
    assert.equal(setup.state.snapshotBuilds, builds);
    assert.equal(setup.state.boardSnapshotBuilds, boardBuilds);
    assert.equal((await setup.desktopSnapshot()).tasks[0].unread, false);
    // A newer unseen final cannot inherit a guessed binding when two Streams
    // contain the selected Thread. The existing unique-binding owner refuses it.
    setup.state.lastMessage.terminalRevision = 3;
    workspace.streams.push({ id: "stream-2", threads: [{ provider: "codex", threadId: "thread-1" }] });
    const current = { ...displayed.latestFinal, revision: 3 };
    assert.equal((await setup.markDesktopTaskRead({ final: current, streamId: "stream-1" })).marked, false);
    assert.equal(store.get({ accountId: "owner", provider: "codex", threadId: "thread-1" }).answerRevision, 2);
    workspace.streams.pop();
    assert.equal((await setup.markDesktopTaskRead({ final: current, streamId: "stream-1" })).marked, true);
  } finally { await store.close(); await rm(dataDir, { recursive: true, force: true }); }
});

test("full snapshot keeps the journal body revision while a newer terminal outbox is pending", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-snapshot-terminal-revision-"));
  const reader = new TaskReadStateStore({ dataDir });
  t.after(async () => {
    await reader.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await reader.initialize();

  const journal = new RunJournalService({});
  const terminal = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) });
  const identity = { provider: "codex", projectRoot: "D:/work", threadId: "thread-1",
    streamId: "stream-1", turnId: "turn-previous" };
  const completedAt = "2026-07-30T10:00:00.000Z";
  const common = { ...identity, completedAt, status: "failed" };
  await terminal.commit({ ...common, finalAnswer: "Earlier summary" });
  journal.rememberLastMessage({ ...identity, status: "failed" }, "Earlier summary", {
    updatedAt: completedAt, terminalRevision: 1,
  });
  const setup = fixture({
    run: null,
    createFactory: (snapshot) => createDesktopReadComposition({
      snapshot: { ...snapshot, tasks: { ...snapshot.tasks,
        savedLastMessage: (task) => journal.lastMessageRecord(task) } },
      history: {},
      readModel: { readStateStore: reader, lastTaskMessage: (task) => journal.lastMessageRecord(task),
        trustedDeviceUserId: () => "owner", hasAllowedUsers: () => true },
    }),
  });
  setup.entry.running = false;
  const rawLifecycle = await readFile(new URL("../../../assets/web-app/messages/lifecycle.js", import.meta.url), "utf8");
  const client = {};
  runInNewContext(rawLifecycle, client);

  const [earlier] = (await setup.desktopSnapshot()).tasks;
  assert.equal(earlier.latestFinal?.revision, 1);
  const newer = await terminal.commit({ ...common, finalAnswer: "Current body", terminalFailureCode: "cyber_policy" });
  assert.equal(newer.terminal.terminalRevision, 2);
  assert.equal(newer.outbox.state, "pending");
  setup.state.revision = "indexed-newer-terminal";
  const [full] = (await setup.desktopSnapshot()).tasks;
  assert.equal(full.latestFinal?.revision, 2);
  assert.equal(full.latestFinal?.terminalFailureCode, "cyber_policy");
  assert.equal(full.lastAnswer, "Earlier summary");
  assert.equal(full.lastAnswerRevision, 1);
  assert.equal(client.AgentHubMessageLifecycle.snapshotCompletionCandidate(full).answer, "");
  assert.equal(client.AgentHubMessageLifecycle.latestAnswerTransition(earlier, full), true);
  assert.equal(client.AgentHubMessageLifecycle.latestAnswerTransition(full, full), false);

  const compact = await setup.desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true });
  const [summary] = compact.collectionDeltas.conversations.reset;
  assert.equal(summary.lastAnswer, "");
  assert.equal(summary.lastAnswerRevision, 1);
  assert.equal(summary.latestFinal?.revision, 2);

  journal.rememberLastMessage({ ...identity, status: "failed" }, "Current body", {
    updatedAt: completedAt, terminalRevision: 2, terminalFailureCode: "cyber_policy",
  });
  setup.state.revision = "journal-caught-up";
  const [caughtUp] = (await setup.desktopSnapshot()).tasks;
  assert.equal(caughtUp.lastAnswerRevision, 2);
  assert.equal(client.AgentHubMessageLifecycle.snapshotCompletionCandidate(caughtUp).answer, "Current body");

  const empty = await terminal.commit({ ...common, finalAnswer: "" });
  assert.equal(empty.terminal.terminalRevision, 3);
  assert.equal(empty.terminal.finalAnswer, "");
  assert.equal(empty.terminal.lastMessage.text, "");
  const { TurnEndDeliveryService } = await import("../../../src/application/turn-end-delivery-service.mjs");
  const delivery = new TurnEndDeliveryService({
    terminalCommits: terminal, rememberLastMessage: (...args) => journal.rememberLastMessage(...args),
    rememberSeenTurn() {},
  });
  delivery.rememberCompletion({ ...empty.terminal.payload.completion, terminalRevision: 3 },
    "Ход завершился с ошибкой.");
  assert.equal(journal.lastMessageRecord(identity).text, "");
  setup.state.revision = "empty-failed-terminal";
  const [emptyFull] = (await setup.desktopSnapshot()).tasks;
  const [emptyCompact] = (await setup.desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true }))
    .collectionDeltas.conversations.reset;
  for (const snapshot of [emptyFull, emptyCompact]) {
    assert.equal(snapshot.latestFinal?.revision, 3);
    const candidate = client.AgentHubMessageLifecycle.snapshotCompletionCandidate(snapshot);
    assert.equal(candidate.status, "failed");
    assert.equal(candidate.answer, "");
    assert.equal(candidate.terminalFailureDetail, undefined);
  }
});

test("protocol 4 full and compact rebuilds reuse their unchanged cards", async () => {
  const { desktopSnapshot, state, entry } = fixture({ run: null });
  state.entries = [entry, ...Array.from({ length: 299 }, (_, index) => ({
    ...entry, threadId: `mixed-thread-${index}`, streamId: `mixed-stream-${index}`,
  }))];
  state.lastMessage = { ...state.lastMessage, text: "retained answer ".repeat(512) };
  const full = { snapshotProtocol: 4, compactSnapshot: false };
  const compact = { snapshotProtocol: 4, compactSnapshot: true };
  const firstFull = await desktopSnapshot(full);
  const firstCompact = await desktopSnapshot(compact);
  const fullVersion = firstFull.collectionDeltas.conversations.version;
  const compactVersion = firstCompact.collectionDeltas.conversations.version;
  assert.notEqual(fullVersion, compactVersion);

  const rebuiltFull = await desktopSnapshot({ ...full, conversationsVersion: fullVersion });
  const rebuiltCompact = await desktopSnapshot({ ...compact, conversationsVersion: compactVersion });
  for (const [snapshot, version] of [[rebuiltFull, fullVersion], [rebuiltCompact, compactVersion]]) {
    assert.deepEqual(snapshot.collectionDeltas.conversations, { baseVersion: version, version });
    assert.equal(snapshot.snapshotTiming.conversationItems, 300);
    assert.equal(snapshot.snapshotTiming.conversationSerializations, 0);
  }
});

test("composed protocol 4 snapshots carry exact read identity before delta versioning", async () => {
  const reads = [];
  let cursor = null;
  let cursorReads = 0;
  const setup = fixture({
    run: null,
    createFactory: (snapshot, state) => createDesktopReadComposition({
      snapshot,
      history: {},
      readModel: {
        readStateStore: {
          get: ({ accountId }) => { cursorReads += 1; return cursor?.accountId === accountId ? cursor : null; },
          markRead: (value) => {
            reads.push(value);
            cursor = { accountId: value.accountId, answerAtMs: Date.parse(value.answerAt), answerTurnId: value.answerTurnId,
              answerRevision: value.answerRevision };
            state.revision = `read-${reads.length}`;
            return cursor;
          },
        },
        trustedDeviceUserId: (context) => context?.userId ?? "owner",
        hasAllowedUsers: () => true,
        lastTaskMessage: (task) => task?.threadId === "thread-1" ? state.lastMessage : null,
      },
    }),
  });
  setup.entry.running = false;
  setup.state.lastMessage.terminalRevision = 2;
  const first = await setup.desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true });
  assert.equal(first.openTurnHistoryOnly, true);
  const [task] = first.collectionDeltas.conversations.reset;
  assert.equal(task.latestFinal?.revision, 2);
  assert.equal(task.latestFinal?.turnId, "turn-previous");
  assert.equal(task.unread, true);
  assert.equal(task.running, false);
  assert.equal(cursorReads, 1);
  const builds = setup.state.snapshotBuilds;
  const unchanged = await setup.desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true,
    knownVersion: first.version,
    ...Object.fromEntries(Object.entries(first.collectionDeltas).map(([name, delta]) => [`${name}Version`, delta.version])),
  });
  assert.equal(unchanged.notModified, true);
  assert.equal(unchanged.snapshotTiming.cacheHit, true);
  assert.equal(setup.state.snapshotBuilds, builds);
  assert.equal(cursorReads, 1);
  const legacy = await setup.desktopSnapshot({ snapshotProtocol: 3 });
  assert.equal(legacy.openTurnHistoryOnly, true);
  assert.deepEqual(task.latestFinal, legacy.tasks[0].latestFinal);
  assert.equal((await setup.markDesktopTaskRead({ final: { ...task.latestFinal, revision: 1 } })).marked, false);
  assert.equal((await setup.markDesktopTaskRead({ final: { ...task.latestFinal, threadId: "foreign" } })).marked, false);
  assert.equal(reads.length, 0);
  assert.equal((await setup.markDesktopTaskRead({ final: task.latestFinal })).marked, true);
  const read = await setup.desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true,
    conversationsVersion: first.collectionDeltas.conversations.version });
  assert.equal(read.collectionDeltas.conversations.upserts[0].unread, false);
  assert.notEqual(read.collectionDeltas.conversations.version, first.collectionDeltas.conversations.version);
  const fullRead = await setup.desktopSnapshot({ snapshotProtocol: 3 });
  assert.equal(fullRead.tasks[0].unread, false);
  assert.notEqual(fullRead.version, legacy.version);
  const otherAccount = await setup.desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true }, { userId: "other" });
  assert.equal(otherAccount.collectionDeltas.conversations.reset[0].unread, true);
  setup.state.lastMessage.terminalRevision = 3;
  setup.state.revision = "final-revision-3";
  const newer = await setup.desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true,
    conversationsVersion: read.collectionDeltas.conversations.version });
  assert.equal(newer.collectionDeltas.conversations.upserts[0].latestFinal.revision, 3);
  assert.equal(newer.collectionDeltas.conversations.upserts[0].unread, true);
  assert.equal((await setup.markDesktopTaskRead({ final: task.latestFinal })).marked, false);
  assert.equal(reads.length, 1);
});

test("desktopContextSnapshot preserves the context JSON contract", () => {
  const { desktopContextSnapshot, state } = fixture();
  assert.deepEqual(desktopContextSnapshot("thread-1", "turn-1"), {
    usedTokens: 250,
    modelContextWindow: 1_000,
    percent: 25,
    estimated: false,
    turnId: "turn-1",
    updatedAt: "2026-07-30T10:01:00.000Z",
    compacting: true,
    compaction: { id: "compact-1", status: "running" },
    usagePending: false,
    breakdown: {
      precision: "mixed",
      categories: [
        { id: "provider-remainder", label: "Системный контекст, инструменты и история", tokens: 250, count: 0, estimated: true },
        { id: "free", label: "Свободно", tokens: 750, count: 0, estimated: false },
      ],
      note: "Общий объём и свободное место сообщает Codex точно. Hub оценивает только известные ему инструкции и содержимое текущего хода; системный prompt, определения tools и предыдущая история остаются объединённым остатком.",
    },
  });
  state.usage = null;
  assert.deepEqual(desktopContextSnapshot("thread-1"), {
    usedTokens: null,
    modelContextWindow: 0,
    percent: null,
    estimated: false,
    turnId: null,
    updatedAt: null,
    compacting: true,
    compaction: { id: "compact-1", status: "running" },
    usagePending: true,
    breakdown: {
      precision: "mixed",
      categories: [
        { id: "provider-remainder", label: "Системный контекст, инструменты и история", tokens: 0, count: 0, estimated: true },
        { id: "free", label: "Свободно", tokens: 0, count: 0, estimated: false },
      ],
      note: "Общий объём и свободное место сообщает Codex точно. Hub оценивает только известные ему инструкции и содержимое текущего хода; системный prompt, определения tools и предыдущая история остаются объединённым остатком.",
    },
  });
  state.compaction = null;
  assert.equal(desktopContextSnapshot("thread-1"), null);
});

test("desktop task snapshot carries server-side unread state for the account", () => {
  const { desktopTaskSnapshot, entry, state } = fixture({ run: null });
  assert.equal(desktopTaskSnapshot(entry, { accountId: "owner" }).unread, false);
  state.lastMessage = {
    ...state.lastMessage,
    turnId: "turn-new",
  };
  assert.equal(desktopTaskSnapshot(entry, { accountId: "owner" }).unread, true);
  assert.equal(desktopTaskSnapshot(entry, { accountId: "other" }).unread, false);
});

test("desktop snapshot exposes Task board state", async () => {
  const { desktopSnapshot } = fixture({
    archivedWorkspaces: [{ id: "workspace-archived", name: "Archive", purgeAfterMs: 9_000 }],
  });
  const snapshot = await desktopSnapshot();
  assert.deepEqual(snapshot.boardTasks, [{ id: "board-task-1", text: "Проверить дашборд" }]);
  assert.deepEqual(snapshot.workspaces.map((workspace) => workspace.id), ["workspace-2", "workspace-1"]);
  assert.deepEqual(snapshot.archivedWorkspaces, [{
    id: "workspace-archived",
    name: "Archive",
    purgeAfterMs: 9_000,
  }]);
  assert.deepEqual(snapshot.boardLayout, {
    columnOrder: ["workspace:workspace-2", "notes", "workspace:workspace-1"],
    notesComment: "Кино",
  });
});

test("workspaceBindingForTask recovers a unique catalog Stream by provider Thread", () => {
  const workspaces = [{
    id: "workspace-1",
    name: "AgentHub",
    kind: "user",
    streams: [{
      id: "stream-1",
      name: "Диалоги",
      displayName: "Stream 1",
      ordinal: 2,
      threads: [{ provider: "codex", threadId: "thread-1", position: 3 }],
    }],
  }];
  assert.deepEqual(workspaceBindingForTask({ provider: "codex", threadId: "thread-1" }, workspaces), {
    workspaceId: "workspace-1",
    workspaceName: "AgentHub",
    workspaceKind: "user",
    streamId: "stream-1",
    streamName: "Диалоги",
    streamDisplayName: "Stream 1",
    streamOrdinal: 2,
    threadPosition: 3,
  });
  assert.deepEqual(workspaceBindingForTask({ provider: "codex", threadId: "thread-1" }, [
    ...workspaces,
    {
      id: "workspace-2",
      name: "Other",
      kind: "system",
      streams: [{
        id: "stream-2",
        name: "Stream 1",
        threads: [{ provider: "codex", threadId: "thread-1" }],
      }],
    },
  ]), {});
});

test("desktop task snapshot exposes a persisted model without a live run", () => {
  const { desktopTaskSnapshot, entry } = fixture({ run: null });
  assert.equal(desktopTaskSnapshot({ ...entry, model: "Sol" }).model, "Sol");
});

test("saved unavailable model remains visible as current but not selectable", async () => {
  const setup = fixture({ run: null, currentSettings: {
    codexModel: "gpt-5.5",
    codexModels: [{ value: "gpt-5.6-terra", label: "GPT-5.6 Terra" }],
    codexModelLabel: (model) => model,
  } });
  const selected = await setup.desktopSnapshot();
  assert.equal(selected.settings.model, "gpt-5.5");
  assert.deepEqual(selected.settings.models.map((model) => model.value), ["gpt-5.6-terra"]);
  setup.state.entries = [];
  const unselected = await setup.desktopSnapshot();
  assert.deepEqual(unselected.settings.models.map((model) => model.value), ["gpt-5.6-terra"]);
});

test("a saved provider model remains in history but not in the refreshed picker", async () => {
  const setup = fixture({ run: null, currentSettings: {
    codexModel: "gpt-7-new",
    codexModels: [{ value: "gpt-6.1-sol", label: "GPT-6.1 Sol" }],
    codexModelLabel: (model) => model,
  } });
  const selected = await setup.desktopSnapshot();
  assert.deepEqual(selected.settings.models.map((model) => model.value), ["gpt-6.1-sol"]);
});

test("desktop task snapshot exposes active Stream maintenance", () => {
  const { desktopTaskSnapshot, entry, state } = fixture({ run: null });
  state.maintenance = {
    reason: "manual-rotation",
    startedAt: "2026-08-08T10:00:00.000Z",
  };
  assert.deepEqual(desktopTaskSnapshot(entry).maintenance, state.maintenance);
});

test("desktop task snapshot does not classify user activity by a legacy client prefix", () => {
  const { desktopTaskSnapshot, entry, state } = fixture();
  state.run.clientUserMessageId = "agent-hub-context-probe:probe-1";
  state.run.promptPreview = "Ответь строго: AGENT_HUB_CONTEXT_PROBE_OK_V1";
  state.run.userMessages = [{
    clientUserMessageId: state.run.clientUserMessageId,
    text: state.run.promptPreview,
  }];

  const snapshot = desktopTaskSnapshot(entry);

  assert.ok(snapshot.run);
  assert.equal(snapshot.running, true);
});

test("desktop task snapshot treats a saved final for the retained run as terminal", () => {
  const { desktopTaskSnapshot, entry, state } = fixture();
  state.lastMessage = {
    text: "Финальный ответ уже сохранён",
    updatedAt: "2026-07-30T10:01:30.000Z",
    turnId: state.run.turnId,
  };

  const snapshot = desktopTaskSnapshot(entry);

  assert.equal(snapshot.lastAnswer, "Финальный ответ уже сохранён");
  assert.equal(snapshot.lastAnswerTurnId, state.run.turnId);
  assert.equal(snapshot.running, false);
  assert.equal(snapshot.run, null);
});

test("desktop task snapshot rejects a retained run from the pre-rotation Thread", () => {
  const { desktopTaskSnapshot, entry, state } = fixture();
  state.run.threadId = "thread-before-rotation";
  state.run.responseText = "Старый финальный ответ";
  state.runForTask = () => state.run;
  entry.running = false;

  const snapshot = desktopTaskSnapshot(entry);

  assert.equal(snapshot.run, null);
});

test("desktop task snapshot synthesizes the active current binding while a pre-rotation run is retained", () => {
  const { desktopTaskSnapshot, entry, state } = fixture();
  state.run.threadId = "thread-before-rotation";
  state.run.turnId = "turn-before-rotation";
  state.run.responseText = "Старый промежуточный ответ";
  state.runForTask = () => state.run;
  Object.assign(entry, {
    threadId: "thread-after-rotation",
    running: true,
    turnId: "turn-after-rotation",
    executionOwner: "external",
    stage: "Ожидается ответ провайдера",
  });

  const snapshot = desktopTaskSnapshot(entry);

  assert.equal(snapshot.running, true);
  assert.equal(snapshot.run.threadId, "thread-after-rotation");
  assert.equal(snapshot.run.turnId, "turn-after-rotation");
  assert.equal(snapshot.run.status, "running");
  assert.equal(snapshot.run.operationKind, "user-turn");
  assert.equal(snapshot.run.observer, true);
  assert.equal(snapshot.run.executionOwner, "external");
  assert.equal(snapshot.run.stage, "Ожидается ответ провайдера");
  assert.equal(snapshot.run.response, "");
  assert.doesNotMatch(JSON.stringify(snapshot.run), /Старый промежуточный ответ/u);
});

test("desktop task snapshot hides a standalone automatic compaction observer", () => {
  const { desktopTaskSnapshot, entry, state } = fixture();
  state.compaction = {
    id: "compact-1",
    origin: "automatic",
    status: "completed",
    turnId: state.run.turnId,
  };
  state.run.promptPreview = "";
  state.run.userMessages = [];
  state.run.responseText = "";

  const snapshot = desktopTaskSnapshot(entry);

  assert.equal(snapshot.run, null);
  assert.equal(snapshot.running, false);
});

test("desktop task snapshot keeps an ordinary Claude turn that compacted automatically", () => {
  const { desktopTaskSnapshot, entry, state } = fixture({
    selected: { provider: "claude" },
  });
  entry.provider = "claude";
  state.run.provider = "claude";
  state.compaction = {
    id: "claude-compact-1",
    provider: "claude",
    origin: "automatic",
    status: "completed",
    turnId: state.run.turnId,
    beforePercent: 68,
    afterPercent: 21,
  };

  const snapshot = desktopTaskSnapshot(entry);

  assert.equal(snapshot.running, true);
  assert.equal(snapshot.run.turnId, "turn-1");
  assert.equal(snapshot.run.operationKind, "user-turn");
  assert.equal(snapshot.run.prompt, "Вопрос");
  assert.equal(snapshot.run.response, "Ответ");
  assert.equal(snapshot.context.compaction.id, "claude-compact-1");
});

test("dedicated automatic compaction hides an exact observer with stale prior content only", () => {
  const { desktopTaskSnapshot, entry, state } = fixture();
  state.compaction = { id: "compact-dedicated", origin: "automatic", status: "running",
    turnId: state.run.turnId, dedicatedProviderTurn: true };
  // A resumed observer can retain nonempty prior prompt/answer during compact.
  state.run.responseText = "Старый ответ про Happ";
  assert.equal(desktopTaskSnapshot(entry).run, null);
  state.run.observer = false;
  assert.equal(desktopTaskSnapshot(entry).run.response, "Старый ответ про Happ");
  state.run.observer = true;
  state.compaction.turnId = "another-turn";
  assert.equal(desktopTaskSnapshot(entry).run.response, "Старый ответ про Happ");
  state.compaction.turnId = state.run.turnId;
  state.compaction.dedicatedProviderTurn = false;
  assert.equal(desktopTaskSnapshot(entry).run.response, "Старый ответ про Happ");
});

test("desktop snapshot exposes bounded delivery receipts for client reconciliation", async () => {
  const { desktopSnapshot, state } = fixture();
  state.receipts = [{
    provider: "codex",
    threadId: "thread-1",
    clientUserMessageId: "client-lost-result",
    createdAt: "2026-07-30T10:01:30.000Z",
    fingerprint: "private-fingerprint",
    result: {
      accepted: true,
      streamId: "stream-1",
      runId: "run-2",
      turnId: "turn-2",
      clientProjectionIntent: "conversation",
      deliveredAt: "2026-07-30T10:02:00.000Z",
      secretInternalField: "must-not-leak",
    },
  }];
  const snapshot = await desktopSnapshot();
  assert.deepEqual(snapshot.messageReceipts, [{
    provider: "codex",
    threadId: "thread-1",
    clientUserMessageId: "client-lost-result",
    streamId: "stream-1",
    clientProjectionIntent: "conversation",
    createdAt: "2026-07-30T10:01:30.000Z",
    commandState: null,
    submittedAt: "2026-07-30T10:01:30.000Z",
    startedAt: "2026-07-30T10:02:00.000Z",
    completedAt: null,
    terminalRevision: null,
    providerAccepted: false,
    accepted: true,
    deferred: false,
    queued: false,
    dispatching: false,
    steered: false,
    cancelled: false,
    rejected: false,
    failed: false,
    completed: false,
    unknown: false,
    attentionRequired: false,
    paused: false,
    id: null,
    runId: "run-2",
    turnId: "turn-2",
    deliveredAt: "2026-07-30T10:02:00.000Z",
    message: null,
    displayText: "",
    responseAnnotations: [],
    responseAnnotationRequest: "",
    attachments: [],
  }]);
});

test("desktop snapshot distinguishes confirmed intake refusals from uncertain or accepted receipts", async () => {
  const { desktopSnapshot, state } = fixture();
  const rejected = {
    accepted: false, rejected: true, pending: false,
    error: "durable message command capacity is exhausted (500)",
  };
  state.receipts = [
    ["ordinary", { ...rejected, commandState: "failed", streamId: "stream-1", responseAnnotations: [{ text: "Quote" }] }],
    ["mcp:interstream", { ...rejected, displayTextKind: "interstream-body", displayText: "Failed request" }],
    ["typed", { ...rejected, error: "Different internal text", deliveryOutcome: "not-sent" }],
    ["mcp:uncertain", { ...rejected, unknown: true }],
    ["unobserved", { ...rejected, deliveryOutcome: "unknown" }],
    ["generic", { ...rejected, error: "Connection lost after starting" }],
    ["launched", { ...rejected, turnId: "accepted-turn" }],
    ["queued", { ...rejected, queued: true }],
  ].map(([clientUserMessageId, result]) => ({
    provider: "codex", threadId: "thread-1", clientUserMessageId, result,
  }));

  const { messageReceipts } = await desktopSnapshot();
  assert.deepEqual(messageReceipts.filter(receipt => receipt.intakeRejected).map(receipt => receipt.clientUserMessageId),
    ["ordinary", "mcp:interstream", "typed"]);
  assert.equal(messageReceipts.find(receipt => receipt.clientUserMessageId === "mcp:uncertain").unknown, true);
  assert.equal(messageReceipts.find(receipt => receipt.clientUserMessageId === "launched").turnId, "accepted-turn");
});

test("desktop snapshot exposes durable Stream message pins", async () => {
  const { desktopSnapshot, state } = fixture();
  state.messagePins = [{
    id: "pin-1",
    streamId: "stream-1",
    messageKey: "message:v1:answer",
    preview: "Точный ответ",
    available: true,
  }];
  const snapshot = await desktopSnapshot({ snapshotProtocol: 4 });
  assert.deepEqual(snapshot.collectionDeltas.messagePins.reset, state.messagePins);
});

test("desktopContextSnapshot shows exact current estimate and never reuses pre-compaction usage", () => {
  const { desktopContextSnapshot, state } = fixture();
  state.compaction = {
    id: "compact-2",
    status: "completed",
    startedAt: "2026-07-30T10:01:30.000Z",
    completedAt: "2026-07-30T10:01:31.000Z",
  };
  assert.equal(desktopContextSnapshot("thread-1").usagePending, false);
  assert.equal(desktopContextSnapshot("thread-1").percent, null);
  assert.equal(desktopContextSnapshot("thread-1").usedTokens, null);
  state.compaction.measurementStatus = "completed";
  state.compaction.measurementKind = "estimated";
  state.compaction.afterPercent = 28.37;
  assert.equal(desktopContextSnapshot("thread-1").percent, 28.37);
  assert.equal(desktopContextSnapshot("thread-1").estimated, true);
  state.usage.updatedAt = "2026-07-30T10:01:32.000Z";
  assert.equal(desktopContextSnapshot("thread-1").usagePending, false);
  assert.equal(desktopContextSnapshot("thread-1").estimated, false);
  state.usage.provisional = true;
  assert.equal(desktopContextSnapshot("thread-1").usagePending, false);
  assert.equal(desktopContextSnapshot("thread-1").estimated, true);
});

test("live snapshot distinguishes a completed exact final item from deltas", () => {
  const { desktopRunSnapshot, run } = fixture();
  const item = { id: run.responseItemId, turnId: run.turnId, phase: "final_answer", status: "inProgress" };
  run.responseItems = [item];
  assert.equal(desktopRunSnapshot(run).responseFinalItemCompleted, undefined);
  item.status = "completed";
  assert.equal(desktopRunSnapshot(run).responseFinalItemCompleted, true);
  item.textComplete = false;
  assert.equal(desktopRunSnapshot(run).responseFinalItemCompleted, undefined);
  delete item.textComplete;
  item.turnId = "foreign-turn";
  assert.equal(desktopRunSnapshot(run).responseFinalItemCompleted, undefined);
  item.turnId = run.turnId;
  item.phase = "commentary";
  assert.equal(desktopRunSnapshot(run).responseFinalItemCompleted, undefined);
});

test("desktopRunSnapshot preserves run fields and nested context", () => {
  const { desktopRunSnapshot, run } = fixture();
  const { activityTimeline, ...snapshot } = desktopRunSnapshot(run);
  assert.deepEqual(activityTimeline.map(entry => entry.seriesId ? entry.count : entry.groupIndex), [0, 1]);
  assert.deepEqual(snapshot, {
    id: "run-1",
    turnId: "turn-1",
    provider: "codex",
    threadId: "thread-1",
    taskTitle: "Задача",
    status: "running",
    observer: true,
    executionOwner: "hub",
    runtime: "Agent Hub Server",
    model: "gpt-test",
    reasoning: "high",
    stage: "Проверяю",
    prompt: "Вопрос",
    attachments: [],
    userMessages: [{
      itemId: "user-1",
      clientUserMessageId: "client-1",
      role: "user",
      text: "Вопрос",
      submittedAt: "2026-07-30T09:59:00.000Z",
      startedAt: "2026-07-30T10:00:00.000Z",
      time: "2026-07-30T09:59:00.000Z",
      attachments: [],
    }],
    progress: "Ход работы",
    response: "Ответ",
    responseAttachments: [],
    responsePhase: "commentary",
    clientUserMessageId: "client-1",
    submittedAt: "2026-07-30T09:59:00.000Z",
    responseItemId: "response-1",
    startedAt: "2026-07-30T10:00:00.000Z",
    providerConnection: null,
    lastActivityAt: "2026-07-30T10:01:00.000Z",
    activityCount: 2,
    activityGroups: [{ id: "commentary-1", reasoning: "Ход работы", activityCount: 1 }],
    context: {
      usedTokens: 250,
      modelContextWindow: 1_000,
      percent: 25,
      estimated: false,
      turnId: "turn-1",
      updatedAt: "2026-07-30T10:01:00.000Z",
      compacting: true,
      compaction: { id: "compact-1", status: "running" },
      usagePending: false,
      breakdown: {
        precision: "mixed",
        categories: [
          { id: "provider-remainder", label: "Системный контекст, инструменты и история", tokens: 250, count: 0, estimated: true },
          { id: "free", label: "Свободно", tokens: 750, count: 0, estimated: false },
        ],
        note: "Общий объём и свободное место сообщает Codex точно. Hub оценивает только известные ему инструкции и содержимое текущего хода; системный prompt, определения tools и предыдущая история остаются объединённым остатком.",
      },
    },
  });
  assert.equal(desktopRunSnapshot(null), null);
});

test("desktopRunSnapshot exposes live response citation references", () => {
  const { desktopRunSnapshot, run } = fixture();
  run.responseAnnotationReferences = [{ index: 1 }];
  assert.deepEqual(desktopRunSnapshot(run).responseAnnotationReferences, [{ index: 1 }]);
});

test("desktopRunSnapshot publishes both exact native final citations even if the run summary is sparse", () => {
  const { desktopRunSnapshot, run } = fixture();
  const references = ["second-batch", "first-batch"].map((clientUserMessageId, index) => ({
    index: 1, position: { start: index ? 524 : 34, end: index ? 532 : 42 },
    target: { clientUserMessageId, batchScoped: true, explicitBatch: true },
  }));
  const answer = "A".repeat(34) + "Цитата 1" + "\n\n" + "B".repeat(480) + "Цитата 1";
  const item = { id: run.responseItemId, turnId: run.turnId, phase: "final_answer",
    text: answer, responseAnnotationReferences: references };
  Object.assign(run, { responseText: answer, responseItems: [item] });
  for (const summary of [[], references.slice(0, 1)]) {
    run.responseAnnotationReferences = summary;
    for (const compactSnapshot of [false, true]) {
      const snapshot = desktopRunSnapshot(run, { compactSnapshot });
      assert.equal(snapshot.response, answer);
      assert.deepEqual(snapshot.responseAnnotationReferences, references);
    }
  }
  run.responseAnnotationReferences = [];
  for (const mismatch of [{ turnId: "foreign-turn" }, { id: "foreign-item" }, { text: answer + " changed" },
    { phase: "commentary" }]) {
    run.responseItems = [{ ...item, ...mismatch }];
    assert.equal(desktopRunSnapshot(run).responseAnnotationReferences, undefined);
  }
  run.responseItems = [item, { ...item }];
  assert.equal(desktopRunSnapshot(run).responseAnnotationReferences, undefined);

  const nativeItem = { ...item, type: "agentMessage", status: "completed" };
  run.responseItems = [{ ...nativeItem, responseAnnotationReferences: undefined }];
  assert.equal(desktopRunSnapshot(run).responseAnnotationReferences, undefined);
  run.responseItems = [nativeItem];
  const cleared = completeCodexAgentMessage(run, { turnId: run.turnId,
    item: { id: nativeItem.id, type: nativeItem.type, text: answer, phase: nativeItem.phase } });
  assert.deepEqual(cleared.responseAnnotationReferences, []);
  run.responseAnnotationReferences = references;
  for (const compactSnapshot of [false, true]) {
    const snapshot = desktopRunSnapshot(run, { compactSnapshot });
    assert.equal(snapshot.response, answer);
    assert.deepEqual(snapshot.responseAnnotationReferences, []);
  }
});

test("desktopRunSnapshot exposes generated response attachments without aliasing the run", () => {
  const { desktopRunSnapshot, run } = fixture();
  run.responseAttachments = [{ id: "generated-one.png", type: "image/png" }];
  const snapshot = desktopRunSnapshot(run);
  assert.deepEqual(snapshot.responseAttachments, run.responseAttachments);
  assert.notEqual(snapshot.responseAttachments[0], run.responseAttachments[0]);
});

test("desktopRunSnapshot gives a steer its exact intake time without borrowing root time", () => {
  let receipt = { createdAt: "2026-07-30T10:15:00.000Z", result: {} };
  const { desktopRunSnapshot, run } = fixture({
    receiptForMessage: ({ clientUserMessageId }) => clientUserMessageId === "client-steer" ? receipt : null,
  });
  run.userMessages.push({
    role: "user", clientUserMessageId: "client-steer", text: "Later clarification",
    time: "2026-07-30T10:15:02.000Z",
  });
  const check = (expected) => {
    const steer = desktopRunSnapshot(run).userMessages[1];
    assert.equal(steer.time, expected);
    assert.equal(steer.submittedAt, expected);
  };
  check(receipt.createdAt);
  delete run.userMessages[1].time;
  check(receipt.createdAt);
  receipt = null;
  check(null);
});

test("desktopRunSnapshot leaves a sparse provider steer unbound from a remaining receipt", () => {
  const receipts = [{
    clientUserMessageId: "client-root",
    createdAt: "2026-07-30T10:00:00.000Z",
    result: { attachments: [] },
  }, {
    clientUserMessageId: "client-steer",
    createdAt: "2026-07-30T10:01:00.000Z",
    result: {
      attachments: [{ id: "screen.png", type: "image/png" }],
      responseAnnotations: [{ text: "Цитата", annotation: "Проверь" }],
      responseAnnotationRequest: [
        "Уточнение со скрином",
        '<image name=[Image #1] path="C:/AgentHub/attachments/screen.png">',
        "</image>",
      ].join("\n"),
    },
  }];
  const { desktopRunSnapshot, run } = fixture({
    receiptForMessage: ({ clientUserMessageId }) => (
      receipts.find((receipt) => receipt.clientUserMessageId === clientUserMessageId) ?? null
    ),
    receiptsForTurn: () => receipts,
  });
  run.clientUserMessageId = "client-root";
  run.userMessages = [{
    itemId: "provider-root",
    clientUserMessageId: "client-root",
    role: "user",
    text: "Корневой запрос",
  }, {
    itemId: "provider-steer",
    role: "user",
    text: "Уточнение со скрином",
  }];

  const snapshot = desktopRunSnapshot(run);
  assert.equal(snapshot.userMessages[1].clientUserMessageId, "");
  assert.equal(snapshot.userMessages[1].responseAnnotationRequest, undefined);
  assert.deepEqual(snapshot.userMessages[1].attachments, []);
});

test("desktopRunSnapshot restores omitted citations without reviving an explicit source clear", () => {
  const annotations = [{ text: "Selection", annotation: "Old comment" }];
  const { desktopRunSnapshot, run } = fixture({
    receiptForMessage: ({ provider, threadId, clientUserMessageId }) =>
      provider === "codex" && threadId === "thread-1" && clientUserMessageId === "client-1"
        ? { provider, threadId, clientUserMessageId, result: { responseAnnotations: annotations } }
        : null,
  });
  const raw = "<response-annotations>" + JSON.stringify(annotations) + "</response-annotations>";
  run.userMessages[0].text = raw;
  assert.deepEqual(desktopRunSnapshot(run).userMessages[0].responseAnnotations, annotations);
  run.userMessages[0].responseAnnotations = [];
  assert.deepEqual(desktopRunSnapshot(run).userMessages[0].responseAnnotations, []);
});

test("desktopTaskSnapshot carries structural terminal citations with its body", () => {
  const { desktopTaskSnapshot, entry, state } = fixture({ run: null });
  const references = [{ index: 1, position: { start: 0, end: 8 } }];
  state.lastMessage = { ...state.lastMessage, text: "Цитата 1", turnId: "terminal",
    clientUserMessageId: "original", responseAnnotationReferences: references };
  const full = desktopTaskSnapshot(entry);
  assert.deepEqual([full.lastAnswer, full.lastAnswerTurnId, full.lastAnswerClientUserMessageId,
    full.lastAnswerReferences], ["Цитата 1", "terminal", "original", references]);
  const compact = desktopTaskSnapshot(entry, { compactSnapshot: true });
  assert.equal(compact.lastAnswer, "");
  assert.equal(compact.lastAnswerReferences, undefined);
});

test("desktopTaskSnapshot preserves task fields and run precedence", () => {
  const { desktopTaskSnapshot, entry } = fixture();
  const snapshot = desktopTaskSnapshot(entry);
  assert.deepEqual(Object.keys(snapshot), [
    "workspaceId",
    "workspaceName",
    "workspaceKind",
    "streamId",
    "streamName",
    "streamDisplayName",
    "streamOrdinal",
    "threadPosition",
    "provider",
    "projectRoot",
    "sessionCwd",
    "projectName",
    "threadId",
    "title",
    "displayTitle",
    "threadTitle",
    "model",
    "selected",
    "running",
    "activityUnknown",
    "executionOwner",
    "runtime",
    "startedAt",
    "updatedAtMs",
    "orderingActivityAtMs",
    "lastAnswer",
    "lastAnswerAt",
    "lastAnswerTurnId",
    "unread",
    "maintenance",
    "context",
    "run",
  ]);
  assert.equal(snapshot.projectName, "Проект");
  assert.equal(snapshot.sessionCwd, "D:/work/repository");
  assert.equal(snapshot.streamId, "stream-1");
  assert.equal(snapshot.workspaceName, "Agent HUB");
  assert.equal(snapshot.title, "Agent HUB - Stream 1");
  assert.equal(snapshot.threadTitle, "Задача");
  assert.equal(snapshot.model, "gpt-test");
  assert.equal(snapshot.selected, true);
  assert.equal(snapshot.running, true);
  assert.equal(snapshot.executionOwner, "hub");
  assert.equal(snapshot.runtime, "Agent Hub Server");
  assert.equal(snapshot.startedAt, "2026-07-30T10:00:00.000Z");
  assert.equal(snapshot.updatedAtMs, Date.parse("2026-07-30T10:01:00.000Z"));
  assert.equal(snapshot.orderingActivityAtMs, 300);
  assert.equal(snapshot.lastAnswer, "Последний ответ");
  assert.equal(snapshot.lastAnswerTurnId, "turn-previous");
  assert.equal(snapshot.run.id, "run-1");
  assert.equal(snapshot.run.operationKind, "user-turn");
});

test("desktopTaskSnapshot exposes catalog start time without an observer run", () => {
  const { desktopTaskSnapshot, entry } = fixture({ run: null });
  assert.equal(desktopTaskSnapshot(entry).startedAt, "2026-07-30T09:55:00.000Z");
});

test("desktop snapshot exposes latest completed telemetry for the selected inactive Stream", async () => {
  const telemetry = {
    provider: "codex",
    threadId: "thread-1",
    turnId: "turn-previous",
    completedAtMs: 6_000,
    timeline: [{ atMs: 6_000, type: "completed", phase: "completed" }],
  };
  const { desktopSnapshot, state, entry } = fixture({
    run: null,
    telemetry: [telemetry],
  });
  state.entries = [{ ...entry, running: false }];
  const snapshot = await desktopSnapshot();
  assert.deepEqual(snapshot.tasks[0].providerTurnTelemetry, telemetry);
  assert.deepEqual(state.telemetryCalls, [{ provider: "codex", threadId: "thread-1", limit: 1 }]);
});

test("desktop snapshot binds a transient selected task to its canonical Workspace", async () => {
  const workspaces = [{
    id: "workspace-1",
    name: "AgentHub",
    kind: "user",
    streams: [{
      id: "stream-33",
      name: "Диалоги",
      displayName: "Stream 33",
      ordinal: 33,
      threads: [{ provider: "codex", threadId: "thread-1", position: 2 }],
    }],
  }];
  assert.deepEqual(
    workspaceBindingForTask({ provider: "codex", threadId: "thread-1", streamId: "stream-33" }, workspaces),
    {
      workspaceId: "workspace-1",
      workspaceName: "AgentHub",
      workspaceKind: "user",
      streamId: "stream-33",
      streamName: "Диалоги",
      streamDisplayName: "Stream 33",
      streamOrdinal: 33,
      threadPosition: 2,
    },
  );

  const { desktopSnapshot } = fixture({
    entries: [],
    run: null,
    selected: { streamId: "stream-33" },
    workspaces,
  });
  const snapshot = await desktopSnapshot();
  assert.equal(snapshot.tasks.length, 1);
  assert.equal(snapshot.tasks[0].workspaceId, "workspace-1");
  assert.equal(snapshot.tasks[0].workspaceName, "AgentHub");
  assert.equal(snapshot.tasks[0].streamOrdinal, 33);
  assert.equal(snapshot.tasks[0].threadTitle, "Задача");
  assert.equal(snapshot.tasks[0].startedAt, null);
  assert.equal(snapshot.tasks[0].running, false);
  assert.equal(snapshot.activeCount, 0);
});

test("desktopContextSnapshot falls back to persisted Claude transcript usage", () => {
  const { desktopContextSnapshot, state } = fixture();
  state.usage = null;
  state.compaction = null;
  const context = desktopContextSnapshot("claude-thread", "", {
    provider: "claude",
    turnId: "claude-turn",
    usedTokens: 195_402,
    modelContextWindow: 1_000_000,
    updatedAt: "2026-08-17T10:00:01.000Z",
  });

  assert.equal(context.percent, 19.5402);
  assert.equal(context.usagePending, false);
  assert.match(context.breakdown.note, /сообщает Claude точно/u);
});

test("desktopTaskSnapshot does not expose a retained completed run as active", () => {
  const { desktopTaskSnapshot, entry, state } = fixture();
  state.run.status = "completed";
  entry.running = true;

  const snapshot = desktopTaskSnapshot(entry);

  assert.equal(snapshot.running, false);
  assert.equal(snapshot.run, null);
});

test("desktopTaskSnapshot does not resurrect a catalog run after its final answer", () => {
  const { desktopTaskSnapshot, entry, state } = fixture({ run: null });
  entry.turnId = "turn-1";
  entry.activityUnknown = true;
  state.lastMessage = {
    text: "Финальный ответ",
    updatedAt: "2026-07-30T10:01:30.000Z",
    turnId: "turn-1",
  };

  const snapshot = desktopTaskSnapshot(entry);

  assert.equal(snapshot.running, false);
  assert.equal(snapshot.run, null);
  assert.equal(snapshot.activityUnknown, false);
  entry.running = false;
  assert.equal(desktopTaskSnapshot(entry).activityUnknown, false);
  entry.turnId = "another-turn";
  assert.equal(desktopTaskSnapshot(entry).activityUnknown, true);
  entry.turnId = null;
  assert.equal(desktopTaskSnapshot(entry).activityUnknown, true);
});

test("published catalog activity retires on an exact SQLite terminal without polling terminal rows", async (t) => {
  const { TaskCatalogService } = await import("../../../src/application/task-catalog-service.mjs");
  const { TerminalTurnCommitService } = await import("../../../src/application/terminal-turn-commit-service.mjs");
  const { ProviderTurnTerminalStore } = await import("../../../src/infrastructure/persistence/provider-turn-terminal-store.mjs");
  const { TaskReadStateStore } = await import("../../../src/infrastructure/persistence/task-read-state-store.mjs");
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-catalog-old-turn-"));
  const terminals = new ProviderTurnTerminalStore({ dataDir });
  const store = new TaskReadStateStore({ dataDir });
  t.after(async () => { await store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const identity = { provider: "codex", threadId: "thread-1", turnId: "old-turn" };
  let reads = 0;
  let catalogInput = null;
  const catalog = new TaskCatalogService({
    build: () => [{ ...catalogInput }],
    readTerminalRevisions: identities => {
      reads += identities.length;
      return terminals.catalogTerminalRevisions(identities);
    },
  });
  const commit = new TerminalTurnCommitService({ store: terminals,
    onTerminalCommitted: terminal => catalog.applyCommittedTerminal(terminal) });
  await terminals.commit({ ...identity, status: "completed" }); // Legacy durable fact without a live publication or answer.
  await store.initialize();
  const { entry, state, run, desktopSnapshot, desktopTaskSnapshot } = fixture({
    run: null,
    createFactory: (snapshot, state) => createDesktopReadComposition({
      snapshot: { ...snapshot, catalog: { ...snapshot.catalog, entries: () => catalog.entries },
        revision: () => catalog.snapshotRevision },
      history: {},
      readModel: { readStateStore: store, trustedDeviceUserId: () => "owner", lastTaskMessage: () => state.lastMessage },
    }),
  });
  state.lastMessage.turnId = "later-answer";
  catalogInput = { ...entry, ...identity, running: true, activityUnknown: true };
  await catalog.refresh();
  assert.equal(catalog.entries[0].catalogTerminal.revision, 1);
  const projected = (await desktopSnapshot()).tasks[0];
  assert.equal(projected.run, null);
  assert.equal(projected.activityUnknown, false);
  assert.equal(projected.latestFinal.turnId, "later-answer");

  catalogInput = { ...catalogInput, turnId: "pending-terminal", running: false, activityUnknown: true };
  await catalog.refresh({ force: true });
  assert.equal(reads, 2);
  assert.equal(catalog.entries[0].catalogTerminal, null);
  const polls = [];
  for (const snapshotProtocol of [3, 4]) {
    const options = { snapshotProtocol, compactSnapshot: true };
    const initial = await desktopSnapshot(options);
    const task = initial.tasks?.[0] ?? initial.collectionDeltas.conversations.reset[0];
    assert.equal(task.activityUnknown, true);
    const request = { ...options, knownVersion: initial.version };
    for (const [name, delta] of Object.entries(initial.collectionDeltas ?? {})) {
      request[name + "Version"] = delta.version;
    }
    const poll = await desktopSnapshot(request);
    assert.equal(poll.snapshotTiming.cacheHit, true);
    assert.equal(poll.snapshotTiming.catalogTerminalReads, 0);
    polls.push({ request, task });
  }

  await commit.commit({ ...identity, turnId: catalogInput.turnId, status: "aborted", aggregateOnly: true });
  for (const { request, task } of polls) {
    const next = await desktopSnapshot(request);
    const updated = next.tasks?.[0] ?? next.collectionDeltas.conversations.upserts[0];
    assert.equal(updated.activityUnknown, false);
    assert.equal(updated.run, null);
    assert.equal(updated.unread, task.unread);
    assert.deepEqual(updated.readyAnswers, task.readyAnswers);
    assert.equal(next.snapshotTiming.catalogTerminalReads, 0);
  }
  await catalog.refresh({ force: true });
  assert.equal(reads, 2, "repeated publication reuses proved terminal membership");

  catalogInput = { ...catalogInput, turnId: "new-turn", running: true, activityUnknown: false };
  await catalog.refresh({ force: true });
  const beforeReplay = catalog.snapshotRevision;
  await commit.commit({ ...identity, status: "completed" });
  assert.equal(catalog.snapshotRevision, beforeReplay);
  assert.equal(desktopTaskSnapshot(catalog.entries[0]).run.turnId, "new-turn");
  state.run = run;
  assert.equal(desktopTaskSnapshot(catalog.entries[0]).run.turnId, run.turnId);
});

test("selected snapshot reports its bounded run source and visibility gate", async () => {
  const { desktopSnapshot, state, entry } = fixture();
  const originalRun = state.run;
  const registry = await desktopSnapshot();
  assert.deepEqual(
    [registry.snapshotTiming.selectedProjection.source, registry.snapshotTiming.selectedProjection.gate],
    ["registry-bound", "visible"],
  );
  state.run = null;
  entry.turnId = "turn-1";
  const catalog = await desktopSnapshot();
  assert.deepEqual(
    [catalog.snapshotTiming.selectedProjection.source, catalog.snapshotTiming.selectedProjection.gate],
    ["catalog-fallback", "visible"],
  );
  state.lastMessage = { turnId: "turn-1", text: "Private answer" };
  const noCatalog = await desktopSnapshot();
  assert.deepEqual(
    [noCatalog.snapshotTiming.selectedProjection.source, noCatalog.snapshotTiming.selectedProjection.gate],
    ["none", "inactive"],
  );
  state.run = originalRun;
  const savedAnswer = await desktopSnapshot();
  assert.deepEqual(
    [savedAnswer.snapshotTiming.selectedProjection.source,
      savedAnswer.snapshotTiming.selectedProjection.gate],
    ["registry-bound", "saved-same-turn"],
  );
  assert.doesNotMatch(JSON.stringify(savedAnswer.snapshotTiming.selectedProjection), /Private answer/u);
  originalRun.clientUserMessageId = "Private answer";
  const invalidId = await desktopSnapshot();
  assert.equal(invalidId.snapshotTiming.selectedProjection.clientUserMessageId, "");
});

test("desktopTaskSnapshot rejects a timestamped catalog ghost without a turn id", () => {
  const { desktopTaskSnapshot, entry, state } = fixture({ run: null });
  entry.turnId = null;
  entry.startedAt = "2026-07-30T10:00:00.000Z";
  entry.lastActivityAtMs = Date.parse("2026-07-30T10:01:00.000Z");
  state.lastMessage = {
    text: "Финальный ответ уже показан",
    updatedAt: "2026-07-30T10:01:30.000Z",
    turnId: "turn-1",
  };

  const snapshot = desktopTaskSnapshot(entry);

  assert.equal(snapshot.running, false);
  assert.equal(snapshot.run, null);
});

test("desktop task snapshot exposes the durable provider-start phase", () => {
  const { desktopTaskSnapshot, entry, state } = fixture();
  state.run.providerStart = {
    state: "accepted-awaiting-first-event",
    turnId: "turn-1",
    acceptedAt: "2026-08-15T00:00:00.000Z",
    firstEventAt: null,
    firstEventMethod: null,
  };
  assert.deepEqual(desktopTaskSnapshot(entry).run.providerStart, state.run.providerStart);
});

test("an inactive catalog entry without a run stays inactive", () => {
  const { desktopTaskSnapshot, entry } = fixture({ run: null });
  const snapshot = desktopTaskSnapshot({
    ...entry,
    running: false,
    executionOwner: null,
  });
  assert.equal(snapshot.running, false);
  assert.equal(snapshot.run, null);
});

test("an anonymous Codex catalog activity cannot become a live turn", () => {
  const { desktopTaskSnapshot, entry, state } = fixture({ run: null });
  state.compaction = {
    id: "compact-1",
    origin: "automatic",
    status: "completed",
    turnId: "compaction-turn",
    beforePercent: 41,
    afterPercent: 24,
  };
  state.lastMessage = {
    text: "Предыдущий пользовательский ход завершён",
    updatedAt: "2026-07-30T10:01:30.000Z",
    turnId: "user-turn",
  };
  const snapshot = desktopTaskSnapshot({
    ...entry,
    running: true,
    activityUnknown: true,
    turnId: null,
    lastActivityAtMs: Date.parse("2026-07-30T10:02:00.000Z"),
  });
  assert.equal(snapshot.running, false);
  assert.equal(snapshot.run, null);
  assert.equal(snapshot.context.compaction.afterPercent, 24);
});

test("legacy compaction metadata cannot hide current user content", () => {
  const { desktopTaskSnapshot, entry, state } = fixture();
  state.run.turnId = "probe-turn";
  state.run.promptPreview = "Унаследованный пользовательский текст";
  state.compaction = {
    id: "compact-1",
    origin: "automatic",
    status: "completed",
    turnId: "compaction-turn",
    probeTurnIds: ["probe-turn"],
    beforePercent: 41,
    afterPercent: 24,
  };
  const snapshot = desktopTaskSnapshot(entry);
  assert.equal(snapshot.running, true);
  assert.ok(snapshot.run);
});

test("a user turn equal to the probe text remains visible without the internal client id", () => {
  const { desktopTaskSnapshot, entry, state } = fixture();
  state.run.promptPreview = "Ответь строго: AGENT_HUB_CONTEXT_PROBE_OK_V1";
  state.run.userMessages = [{
    itemId: "manual-probe-text",
    role: "user",
    text: state.run.promptPreview,
  }];
  state.run.clientUserMessageId = null;
  const snapshot = desktopTaskSnapshot(entry);
  assert.equal(snapshot.running, true);
  assert.equal(snapshot.run.operationKind, "user-turn");
  assert.equal(snapshot.run.prompt, state.run.promptPreview);
});

test("desktopTaskSnapshot keeps a manual context compaction out of the live turn", () => {
  const { desktopTaskSnapshot, entry, state } = fixture();
  state.compaction = {
    id: "manual-compact-1",
    origin: "manual",
    status: "running",
    turnId: "turn-1",
    startedAt: "2026-07-30T10:01:30.000Z",
  };

  const snapshot = desktopTaskSnapshot(entry);

  assert.equal(snapshot.running, false);
  assert.equal(snapshot.run, null);
  assert.equal(snapshot.context.compaction.origin, "manual");
  assert.equal(snapshot.context.compacting, true);
});

test("desktopTaskSnapshot does not infer a hidden measurement from a later usage timestamp", () => {
  const { desktopTaskSnapshot, entry, state } = fixture({ run: null });
  entry.turnId = "measurement-turn";
  state.compaction = {
    id: "compact-1",
    origin: "automatic",
    status: "completed",
    turnId: "compaction-turn",
    startedAt: "2026-07-30T10:00:30.000Z",
    completedAt: "2026-07-30T10:00:40.000Z",
  };
  state.usage = {
    usedTokens: 220,
    modelContextWindow: 1_000,
    turnId: "measurement-turn",
    updatedAt: "2026-07-30T10:00:45.000Z",
  };

  const snapshot = desktopTaskSnapshot(entry);

  assert.equal(snapshot.running, true);
  assert.ok(snapshot.run);
  assert.equal(snapshot.context.turnId, "measurement-turn");
});

test("desktopTaskSnapshot keeps a real post-compaction turn when content arrives", () => {
  const { desktopTaskSnapshot, entry, state } = fixture();
  state.run.turnId = "real-turn";
  state.compaction = {
    id: "compact-1",
    origin: "automatic",
    status: "completed",
    turnId: "compaction-turn",
    startedAt: "2026-07-30T10:00:30.000Z",
    completedAt: "2026-07-30T10:00:40.000Z",
  };
  state.usage = {
    usedTokens: 230,
    modelContextWindow: 1_000,
    turnId: "real-turn",
    updatedAt: "2026-07-30T10:00:45.000Z",
  };

  const snapshot = desktopTaskSnapshot({ ...entry, turnId: "real-turn" });

  assert.equal(snapshot.running, true);
  assert.equal(snapshot.run.turnId, "real-turn");
  assert.equal(snapshot.run.prompt, "Вопрос");
});

test("desktopSnapshot preserves top-level settings, queues and restart state", async () => {
  const pending = [{
    id: "pending-1",
    provider: "codex",
    threadId: "thread-1",
    taskTitle: "Задача",
    clientUserMessageId: "client-2",
    input: "Ожидает",
    allowForce: true,
    conflictKind: "active-run",
    createdAt: "2026-07-30T08:00:00.000Z",
  }];
  const queued = [
    {
      id: "queued-1",
      provider: "codex",
      threadId: "thread-1",
      taskTitle: "Задача",
      input: "В очереди",
      createdAt: "2026-07-30T08:01:00.000Z",
    },
    {
      id: "dispatching-1",
      provider: "codex",
      threadId: "thread-1",
      taskTitle: "Задача",
      input: "Уже отправляется",
      createdAt: "2026-07-30T08:02:00.000Z",
      dispatchingAt: "2026-07-30T08:03:00.000Z",
    },
  ];
  const { desktopSnapshot, state } = fixture({
    pending,
    queued,
    restartRequest: blockedRestartOperation(),
  });

  const snapshot = await desktopSnapshot({ refresh: true });
  assert.deepEqual(state.refreshCalls, [{ force: true }]);
  assert.equal(snapshot.apiVersion, 3);
  assert.equal(snapshot.generatedAt, "2026-07-30T10:02:00.000Z");
  assert.deepEqual(snapshot.selected, {
    provider: "codex",
    projectRoot: "D:/work",
    threadId: "thread-1",
    streamId: "stream-1",
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-1",
    streamName: null,
    streamDisplayName: "",
    streamOrdinal: 1,
    title: "Agent HUB - Stream 1",
    projectName: "Проект",
    model: "GPT Test",
    reasoning: "High",
    mode: "Default",
  });
  assert.deepEqual(snapshot.settings, {
    provider: "codex",
    model: "gpt-test",
    reasoning: "high",
    mode: "default",
    approvalMode: "auto",
    includeClaudeUsage: true,
    activityRecentMinutes: 180,
    streamOrderMode: "manual",
    streamCardWidthMode: "fixed",
    streamCardFixedWidth: 237,
    streamCardGapEnabled: true,
    quickMessageActionMode: "send",
    pinnedWorkspaceStreams: {},
    quickMessages: {
      global: [{ label: "Пинг", text: "пинг" }],
      streams: { "stream-1": [{ label: "релизь", text: "релизь" }] },
      workspaces: {},
    },
    models: [{ value: "gpt-test", label: "GPT Test" }],
    modelOptionsByProvider: {
      codex: [{ value: "gpt-test", label: "GPT Test" }],
      claude: [{ value: "opus", label: "Opus (latest)" }],
    },
    reasoningOptions: [
      { value: "medium", label: "Medium" },
      { value: "high", label: "High" },
    ],
    reasoningOptionsByProvider: {
      codex: [
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
      ],
      claude: [
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
      ],
    },
    modeOptions: [
      { value: "default", label: "Default" },
      { value: "plan", label: "Plan" },
    ],
    projects: [{ name: "Проект", path: "d:/WORK", selected: true }],
  });
  assert.deepEqual(snapshot.pendingApprovals, [{ id: "approval-1" }]);
  assert.deepEqual(snapshot.deferredInputs, [
    {
      id: "pending-1",
      state: "pending",
      provider: "codex",
      threadId: "thread-1",
      streamId: null,
      taskTitle: "Agent HUB - Stream 1",
      clientUserMessageId: "client-2",
      text: "Ожидает",
      annotations: [],
      preview: "Ожидает",
      allowForce: true,
      conflictKind: "active-run",
      lastError: null,
      attempts: 0,
      createdAt: "2026-07-30T08:00:00.000Z",
      attachments: [],
    },
    {
      id: "queued-1",
      state: "queued",
      provider: "codex",
      threadId: "thread-1",
      streamId: null,
      taskTitle: "Agent HUB - Stream 1",
      clientUserMessageId: null,
      text: "В очереди",
      annotations: [],
      preview: "В очереди",
      allowForce: false,
      conflictKind: null,
      lastError: null,
      attempts: 0,
      queueOrder: null,
      createdAt: "2026-07-30T08:01:00.000Z",
      attachments: [],
    },
    {
      id: "dispatching-1",
      state: "dispatching",
      provider: "codex",
      threadId: "thread-1",
      streamId: null,
      taskTitle: "Agent HUB - Stream 1",
      clientUserMessageId: null,
      text: "Уже отправляется",
      annotations: [],
      preview: "Уже отправляется",
      allowForce: false,
      conflictKind: null,
      lastError: null,
      attempts: 0,
      queueOrder: null,
      createdAt: "2026-07-30T08:02:00.000Z",
      attachments: [],
    },
  ]);
  assert.equal(snapshot.restartPending, true);
  assert.equal(snapshot.restartWaiting, true);
  // Context-image cleanup is opportunistic and must never deadlock a server
  // restart: stopping the App Server releases the rollout for the next pass.
  assert.equal(snapshot.restartBlockingCount, 6);
  assert.deepEqual(snapshot.exchangeRates, {
    usdRub: 78.4049,
    effectiveDate: "2026-07-30",
    source: "cbr",
  });
  assert.equal(snapshot.activeCount, 1);
  assert.deepEqual(snapshot.server, {
    process: { status: "running", activeCount: 1 },
    restart: { pending: true, waiting: true, blockingCount: 6 },
  });
  assert.equal(snapshot.tasks.length, 1);
});

test("desktopSnapshot derives restart waiting from the persisted operation", async () => {
  const { desktopSnapshot } = fixture({
    restartRequest: blockedRestartOperation(),
  });

  const snapshot = await desktopSnapshot();

  assert.equal(snapshot.restartPending, true);
  assert.equal(snapshot.restartWaiting, true);
  assert.equal(snapshot.restartBlockingCount, 6);
  assert.equal(snapshot.server.restart.waiting, true);
});

test("desktopSnapshot exposes failed pending intake for explicit recovery in its exact Stream", async () => {
  const failed = Object.freeze({
    id: "failed-intake",
    clientUserMessageId: "client-failed-intake",
    provider: "codex",
    threadId: "thread-shared",
    streamId: "stream-2",
    conflictKind: "message-intake",
    input: "Retained input",
    lastError: "Provider start was not confirmed",
    attempts: 15,
  });
  const { desktopSnapshot, state } = fixture({
    pending: [failed],
    queued: [{ ...failed, id: "queued-sibling", streamId: "stream-1", lastError: null }],
  });

  const snapshot = await desktopSnapshot();
  const entry = snapshot.deferredInputs.find((item) => item.id === failed.id);
  assert.deepEqual(snapshot.messageReceipts, []);
  assert.equal(entry.state, "pending");
  assert.equal(entry.attentionRequired, true);
  assert.equal(entry.streamId, "stream-2");
  assert.equal(entry.threadId, failed.threadId);
  assert.equal(entry.clientUserMessageId, failed.clientUserMessageId);
  assert.equal(entry.lastError, failed.lastError);
  assert.equal(entry.attempts, 15);
  assert.equal(entry.text, failed.input);
  assert.equal(snapshot.deferredInputs.find((item) => item.id === "queued-sibling").streamId, "stream-1");
  assert.equal(state.pending[0], failed);
  assert.equal(failed.attentionRequired, undefined);
});

test("desktopSnapshot retains task attachments in restored pending and paused queues", async () => {
  const reference = taskReferenceDescriptor({ id: "task-1", title: "Review", taskNumber: "HUB-176" });
  const persisted = JSON.parse(JSON.stringify({
    id: "retained", provider: "codex", threadId: "thread-1", paused: true,
    input: [{ type: "text", text: messageWithTaskReferences("Review this", [reference]) }],
  }));
  const restored = restoreDeferredInput(persisted).item;
  const { desktopSnapshot } = fixture({
    pending: [restored], queued: [{ ...restored, id: "paused" }],
  });
  const snapshot = await desktopSnapshot();
  for (const queued of snapshot.deferredInputs) {
    assert.deepEqual(queued.attachments, [reference]);
  }
  assert.equal(snapshot.deferredInputs.find((queued) => queued.id === "paused").state, "paused");
});

test("desktopSnapshot keeps normal intake and transient waits out of attention-required projection", async () => {
  const { desktopSnapshot } = fixture({
    pending: [
      { id: "normal", conflictKind: "message-intake", clientProjectionIntent: "conversation" },
      { id: "waiting", lastError: { code: "ERR_CLAUDE_EXTERNAL_OWNER_ACTIVE" } },
      { id: "steering", manualAction: "steer", lastError: "Prior failure" },
    ],
  });
  const snapshot = await desktopSnapshot();
  assert.equal(snapshot.deferredInputs.every((item) => item.attentionRequired !== true), true);
  assert.equal(snapshot.deferredInputs.find((item) => item.id === "normal").state, "pending");
  assert.equal(snapshot.deferredInputs.find((item) => item.id === "waiting").lastError, null);
  assert.equal(snapshot.deferredInputs.find((item) => item.id === "steering").state, "steering");
});

test("desktopSnapshot exposes an in-flight steer as sending rather than a new decision", async () => {
  const { desktopSnapshot } = fixture({
    pending: [{
      id: "steering-1",
      provider: "codex",
      threadId: "thread-1",
      taskTitle: "Задача",
      input: "Уточнение",
      manualAction: "steer",
    }],
  });
  const snapshot = await desktopSnapshot();
  assert.equal(snapshot.deferredInputs[0].state, "steering");
});

test("desktopSnapshot exposes a durable automatic steer as steering", async () => {
  const { desktopSnapshot } = fixture({
    queued: [{
      id: "automatic-steer-1",
      provider: "codex",
      threadId: "thread-1",
      taskTitle: "Задача",
      input: "Уточнение",
      conflictKind: "message-steer",
      steerTargetRunId: "run-1",
      steerTargetTurnId: "turn-1",
    }],
  });
  const snapshot = await desktopSnapshot();
  assert.equal(snapshot.deferredInputs[0].state, "steering");
});

test("desktopSnapshot permits queue conversion only after a definite no-effect steer failure", async () => {
  const { desktopSnapshot } = fixture({
    pending: [
      {
        id: "definite-steer",
        provider: "codex",
        threadId: "thread-1",
        taskTitle: "Задача",
        input: "Уточнение",
        conflictKind: "message-steer",
        lastErrorCode: "ERR_PROVIDER_STEER_NOT_DELIVERED",
        lastError: "Уточнение не доставлено",
      },
      {
        id: "unknown-steer",
        provider: "codex",
        threadId: "thread-1",
        taskTitle: "Задача",
        input: "Уточнение",
        conflictKind: "message-steer",
        lastErrorCode: "ERR_PROVIDER_STEER_UNCONFIRMED",
        lastError: "Результат уточнения неизвестен",
      },
    ],
  });

  const snapshot = await desktopSnapshot();
  assert.equal(snapshot.deferredInputs.find((item) => item.id === "definite-steer").queueAfterTurnAvailable, true);
  assert.equal("queueAfterTurnAvailable" in snapshot.deferredInputs.find((item) => item.id === "unknown-steer"), false);
});

test("desktopSnapshot exposes an inter-Stream queue message without its service envelope", async () => {
  const messageOrigin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-release-manager",
    streamName: "Release Manager",
    provider: "codex",
    requestId: "live-interstream-1",
  };
  const input = [
    "<agent-hub-stream-message>",
    JSON.stringify(messageOrigin),
    "</agent-hub-stream-message>",
    "Finish the theme.",
  ].join("\n");
  const { desktopSnapshot } = fixture({
    queued: [{
      id: "interstream-1",
      provider: "codex",
      threadId: "thread-1",
      taskTitle: "Themes",
      input,
      messageOrigin,
    }],
  });
  const snapshot = await desktopSnapshot();
  assert.equal(snapshot.deferredInputs[0].text, "Finish the theme.");
  assert.equal(snapshot.deferredInputs[0].preview, "Finish the theme.");
  assert.equal(snapshot.deferredInputs[0].author, "Agent HUB - Release Manager (Codex)");
});

for (const provider of ["opencode", "codex"]) {
  test(`${provider} Dashboard Start keeps its author and card in the prompt-only frame`, () => {
    const origin = {
      workspaceId: "workspace-1", workspaceName: "Agent HUB", streamId: "stream-arch",
      streamName: "Arch", provider: "codex", model: "gpt-6.2-sol", sourceThreadId: "arch-thread",
      requestId: `start-${provider}`,
    };
    const clientUserMessageId = `mcp:${origin.requestId}`;
    const reference = { kind: "task", taskId: "task-start", taskNumber: "HUB-1",
      title: "Example", intent: "start", workflowStatus: "new" };
    const request = provider === "codex" ? "Review the implementation." : "";
    const text = messageWithTaskReferences(request, [reference]);
    const envelope = createInterstreamMessage({ ...origin, text });
    const receipt = {
      provider, threadId: "thread-1", clientUserMessageId,
      result: { turnId: "turn-1", runId: "run-1", steered: false,
        displayText: "Task: Example", origin, attachments: [] },
    };
    const { desktopRunSnapshot, run } = fixture({
      receiptForCommand: id => id === clientUserMessageId ? receipt : null,
    });
    Object.assign(run, { provider, id: "run-1", turnId: "turn-1",
      clientUserMessageId: null, promptPreview: envelope, userMessages: [] });

    const first = desktopRunSnapshot(run);
    assert.equal(first.clientUserMessageId, clientUserMessageId);
    assert.equal(first.promptAuthor, "Agent HUB - Arch (Sol)");
    assert.equal(first.prompt, request);
    assert.deepEqual(first.attachments.map(item => item.taskId), ["task-start"]);
    assert.deepEqual(first.userMessages, []);

    Object.assign(run, { clientUserMessageId, messageOrigin: origin, userMessages: [
      { role: "user", itemId: "start-user", clientUserMessageId, text, origin },
      { role: "user", itemId: "manual-user", clientUserMessageId: "manual", text: envelope },
    ] });
    const enriched = desktopRunSnapshot(run);
    assert.equal(enriched.promptOrigin.requestId, origin.requestId);
    assert.equal(enriched.userMessages[0].text, request);
    assert.equal(enriched.userMessages[0].author, first.promptAuthor);
    assert.deepEqual(enriched.userMessages[0].attachments.map(item => item.taskId), ["task-start"]);
    assert.equal(enriched.userMessages[1].text, envelope);
    assert.equal(enriched.userMessages[1].origin, undefined);
    assert.deepEqual(enriched.userMessages[1].attachments, []);

    Object.assign(run, { clientUserMessageId: null, messageOrigin: null, userMessages: [], turnId: "neighbor-turn" });
    const foreign = desktopRunSnapshot(run);
    assert.equal(foreign.prompt, envelope);
    assert.equal(foreign.promptOrigin, undefined);
    Object.assign(run, { clientUserMessageId: "manual", turnId: "turn-1" });
    assert.equal(desktopRunSnapshot(run).prompt, envelope);
    receipt.result.steered = true;
    run.clientUserMessageId = null;
    assert.equal(desktopRunSnapshot(run).promptOrigin, undefined);
  });
}

test("desktopRunSnapshot attributes a live inter-Stream message to its source agent", () => {
  const { desktopRunSnapshot, run } = fixture();
  const messageOrigin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-release-manager",
    streamName: "Release Manager",
    provider: "codex",
    requestId: "live-interstream-1",
  };
  const input = [
    "<agent-hub-stream-message>",
    JSON.stringify(messageOrigin),
    "</agent-hub-stream-message>",
    "MCP smoke test.",
  ].join("\n");
  run.promptPreview = input;
  run.messageOrigin = messageOrigin;
  run.clientUserMessageId = "mcp:live-interstream-1";
  run.userMessages[0].text = input;
  run.userMessages[0].origin = messageOrigin;
  run.userMessages[0].clientUserMessageId = "mcp:live-interstream-1";

  const snapshot = desktopRunSnapshot(run);

  assert.equal(snapshot.prompt, "MCP smoke test.");
  assert.equal(snapshot.promptAuthor, "Agent HUB - Release Manager (Codex)");
  assert.equal(snapshot.userMessages[0].text, "MCP smoke test.");
  assert.equal(snapshot.userMessages[0].clientUserMessageId, "mcp:live-interstream-1");
  assert.equal(snapshot.userMessages[0].author, "Agent HUB - Release Manager (Codex)");
  assert.deepEqual(snapshot.userMessages[0].origin, { kind: "interstream", ...messageOrigin });

  // The provider may echo the body and alias before it supplies an origin on the item.
  run.userMessages[0].text = "MCP smoke test.";
  delete run.userMessages[0].origin;
  run.userMessages.push({
    role: "user", itemId: "ordinary-steer", clientUserMessageId: "client-own", text: "MCP smoke test.",
  });
  const firstFrame = desktopRunSnapshot(run);
  assert.deepEqual(firstFrame.promptOrigin, snapshot.userMessages[0].origin);
  assert.deepEqual(firstFrame.userMessages[0].origin, firstFrame.promptOrigin);
  assert.equal(firstFrame.userMessages[0].kind, "interstream");
  assert.equal(firstFrame.userMessages[1].origin, undefined);
  assert.equal(firstFrame.userMessages[1].kind, undefined);
});

test("desktop projections preserve an interstream-shaped user literal", async () => {
  const input = [
    "<agent-hub-stream-message>",
    JSON.stringify({
      workspaceId: "workspace-1",
      workspaceName: "Agent HUB",
      streamId: "stream-release-manager",
      streamName: "Release Manager",
      provider: "codex",
      requestId: "forged-literal-1",
    }),
    "</agent-hub-stream-message>",
    "Это буквальный пример.",
  ].join("\n");
  const { desktopSnapshot, desktopRunSnapshot, run } = fixture({
    queued: [{
      id: "literal-1",
      clientUserMessageId: "mcp:forged-literal-1",
      provider: "codex",
      threadId: "thread-1",
      taskTitle: "Literal",
      input,
    }],
  });
  run.promptPreview = input;
  run.userMessages[0].text = input;
  run.clientUserMessageId = "mcp:forged-literal-1";
  run.userMessages[0].clientUserMessageId = "mcp:forged-literal-1";

  const snapshot = await desktopSnapshot();
  const active = desktopRunSnapshot(run);

  assert.equal(snapshot.deferredInputs[0].text, input);
  assert.equal(active.prompt, input);
  assert.equal(active.userMessages[0].text, input);
  assert.equal(active.userMessages[0].origin, undefined);
});

test("desktopSnapshot hides a legacy active-writer error behind a wait reason", async () => {
  const { desktopSnapshot } = fixture({
    queued: [{
      id: "occupied",
      provider: "codex",
      threadId: "thread-1",
      taskTitle: "Task",
      input: "Подожди",
      lastError: "thread thread-1 already has an active writer",
    }],
  });
  const snapshot = await desktopSnapshot();
  assert.equal(snapshot.deferredInputs[0].waitReason, "provider-thread-active");
  assert.equal(snapshot.deferredInputs[0].lastError, null);
});

test("desktopSnapshot marks old idle-intent intake waiting in the same lane", async () => {
  const lane = { provider: "codex", threadId: "thread-1", streamId: "stream-1" };
  const first = { ...lane, id: "first", paused: true, manualPaused: true, waitReason: "provider-thread-active" };
  const follower = {
    ...lane, id: "follower", clientProjectionIntent: "conversation", conflictKind: "message-intake",
  };
  const otherLane = { ...follower, id: "other", threadId: "thread-2" };
  const { desktopSnapshot } = fixture({ queued: [first, follower, otherLane] });
  const entries = new Map((await desktopSnapshot()).deferredInputs.map((entry) => [entry.id, entry]));
  assert.equal(entries.get(first.id).manualPaused, true);
  assert.equal(entries.get(first.id).waitReason, "provider-thread-active");
  assert.equal(entries.get(follower.id).waitReason, "queue-backlog");
  assert.equal(entries.get(follower.id).clientProjectionIntent, "conversation");
  assert.equal(entries.get(otherLane.id).waitReason, undefined);
});

test("legacy intake keeps queue controls only behind a pending FIFO blocker", async () => {
  const context = { Date };
  runInNewContext(await readFile(new URL("../../../assets/web-app/messages/lifecycle.js", import.meta.url), "utf8"), context);
  const lane = { provider: "codex", threadId: "thread-1", streamId: "stream-1" };
  const first = { ...lane, id: "older-pending", clientUserMessageId: "older",
    conflictKind: "repository", queueOrder: 1, input: "An older pending command" };
  const follower = { ...lane, id: "follower", clientUserMessageId: "follower-client",
    clientProjectionIntent: "conversation", conflictKind: "message-intake",
    queueOrder: 2, input: "A younger queued command" };
  const receipt = { ...lane, id: follower.id, clientUserMessageId: follower.clientUserMessageId,
    providerAccepted: false, accepted: true, queued: true, deferred: true,
    reason: "message-intake", clientProjectionIntent: "conversation" };
  for (const [pending, blocked] of [
    [[first], true],
    [[{ ...first, queueOrder: follower.queueOrder }], true],
    [[{ ...first, laneReleased: true }], false],
    [[{ ...first, composerTransfer: { token: "held-draft" } }], false],
    [[{ ...first, queueOrder: 3 }], false],
    [[{ ...first, threadId: "another-thread" }], false],
    [[], false],
  ]) {
    const queued = [follower];
    const controller = new DeferredInputController({
      pendingInputs: new Map(pending.map(item => [item.id, item])),
      queuedInputs: new Map([[follower.id, follower]]),
      laneKey: item => taskOccupancyIdentity(item).key,
      start: () => assert.fail("Snapshot cannot dispatch"),
    });
    const older = controller.oldestForTask(follower, { includePending: true, runnableOnly: true });
    assert.equal(older.id !== follower.id, blocked);
    const setup = fixture({ pending, queued,
      queuedBehindPending: items => controller.queuedBehindPending(items) });
    const result = await setup.desktopSnapshot();
    const entry = result.deferredInputs.find(item => item.id === follower.id);
    assert.equal(context.AgentHubMessageLifecycle.queuedCommandUsesQueue(entry, [receipt]), blocked);
    assert.equal(entry.waitReason, blocked ? "queue-backlog" : undefined);
  }
});

test("desktopRunSnapshot preserves a subagent message role and model", () => {
  const { desktopRunSnapshot, run } = fixture();
  run.userMessages.push({
    itemId: "subagent-terra",
    role: "agent",
    kind: "subagent",
    author: "Субагент (Terra)",
    agentThreadId: "child-terra",
    model: "gpt-5.6-terra",
    text: "Проверка завершена",
  });

  const message = desktopRunSnapshot(run).userMessages.at(-1);
  assert.equal(message.role, "agent");
  assert.equal(message.kind, "subagent");
  assert.equal(message.author, "Субагент (Terra)");
  assert.equal(message.model, "gpt-5.6-terra");
});

test("desktopSnapshot returns a compact marker before rebuilding an unchanged revision", async () => {
  const { desktopSnapshot, state } = fixture();
  const snapshot = await desktopSnapshot();
  assert.match(snapshot.version, /^[A-Za-z0-9_-]{22}$/u);
  const builds = state.snapshotBuilds;
  const boardBuilds = [
    state.boardSnapshotBuilds,
    state.boardWorkspaceBuilds,
    state.boardLayoutBuilds,
  ];
  const unchanged = await desktopSnapshot({ knownVersion: snapshot.version });
  assert.deepEqual({ notModified: unchanged.notModified, version: unchanged.version }, {
    notModified: true,
    version: snapshot.version,
  });
  assert.equal(unchanged.snapshotTiming.cacheHit, true);
  assert.equal(Number.isFinite(unchanged.snapshotTiming.totalMs), true);
  assert.equal(state.snapshotBuilds, builds);
  assert.deepEqual([
    state.boardSnapshotBuilds,
    state.boardWorkspaceBuilds,
    state.boardLayoutBuilds,
  ], boardBuilds);
});

test("a transient null revision rebuilds safely without resending unchanged collections", async () => {
  const { desktopSnapshot, state } = fixture({ revisionFn: () => null });
  const first = await desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true });
  const builds = state.snapshotBuilds;
  const next = await desktopSnapshot({
    snapshotProtocol: 4,
    compactSnapshot: true,
    knownVersion: first.version,
    conversationsVersion: first.collectionDeltas.conversations.version,
    workspacesVersion: first.collectionDeltas.workspaces.version,
    boardTasksVersion: first.collectionDeltas.boardTasks.version,
    messageReceiptsVersion: first.collectionDeltas.messageReceipts.version,
    messagePinsVersion: first.collectionDeltas.messagePins.version,
  });
  assert.ok(state.snapshotBuilds > builds, "a transient input prevents the early revision shortcut");
  assert.equal(next.notModified, true, "unchanged versioned collections need no reset transfer");
  assert.equal(next.snapshotTiming.cacheHit, false);
});

test("desktopSnapshot rebuilds when a source revision changes", async () => {
  const { desktopSnapshot, state } = fixture();
  const snapshot = await desktopSnapshot();
  state.lastMessage = { ...state.lastMessage, text: "Новый ответ" };
  state.revision = "after-message";

  const next = await desktopSnapshot({ knownVersion: snapshot.version });

  assert.notEqual(next.notModified, true);
  assert.equal(next.tasks[0].lastAnswer, "Новый ответ");
  assert.notEqual(next.version, snapshot.version);
});

test("a history revision publishes changed pin availability through the cached v4 snapshot", async () => {
  const { desktopSnapshot, state } = fixture();
  state.messagePins = [{ id: "pin-1", streamId: "stream-1", available: true }];
  state.revision = "pins:7/history:1";
  const first = await desktopSnapshot({ snapshotProtocol: 4 });
  const request = {
    snapshotProtocol: 4,
    knownVersion: first.version,
    ...Object.fromEntries(Object.entries(first.collectionDeltas).map(([name, delta]) => [
      `${name}Version`, delta.version,
    ])),
  };
  assert.equal((await desktopSnapshot(request)).notModified, true);

  // The pin row is unchanged; the exact source message is no longer available.
  state.messagePins = [{ ...state.messagePins[0], available: false }];
  state.revision = "pins:7/history:2";
  const next = await desktopSnapshot(request);
  assert.notEqual(next.notModified, true);
  assert.deepEqual(next.collectionDeltas.messagePins.upserts, state.messagePins);
  assert.deepEqual(next.collectionDeltas.messagePins.removed, []);
  assert.notEqual(next.collectionDeltas.messagePins.version, first.collectionDeltas.messagePins.version);
});

test("compact remote snapshot omits answer text when the turn id is sufficient", async () => {
  const { desktopSnapshot } = fixture();
  const snapshot = await desktopSnapshot({ compactSnapshot: true });
  assert.equal(snapshot.tasks[0].lastAnswer, "");
  assert.equal(snapshot.tasks[0].lastAnswerTurnId, "turn-previous");
});

test("compact remote snapshot omits live activity bodies while retaining their count and reasoning", async () => {
  const activities = Array.from({ length: 50 }, (_, index) => ({
    id: `activity-${index}`,
    type: "command",
    label: "Команда выполнена",
    detail: "x".repeat(4_500),
  }));
  const { desktopSnapshot, state } = fixture();
  state.run.activities = structuredClone(activities);
  state.run.activityGroups = [{ id: "group-1", reasoning: "Проверяю", activities }];

  const snapshot = await desktopSnapshot({ compactSnapshot: true });

  assert.equal(snapshot.tasks[0].run.activities, undefined);
  assert.equal(snapshot.tasks[0].run.activityCount, 50);
  assert.equal(snapshot.tasks[0].run.activityGroups[0].activities, undefined);
  assert.equal(snapshot.tasks[0].run.activityGroups[0].activityCount, 50);
  assert.equal(snapshot.tasks[0].run.activityGroups[0].reasoning, "Проверяю");
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot), "utf8") < 100_000);
});

test("snapshot protocol v4 renames conversations and sends collection deltas", async () => {
  const { desktopSnapshot, state } = fixture();
  const first = await desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true });

  assert.equal(first.apiVersion, 4);
  assert.equal(first.tasks, undefined);
  assert.equal(first.conversations, undefined);
  assert.equal(first.collectionDeltas.conversations.reset.length, 1);
  assert.deepEqual(first.collectionDeltas.workspaces.reset.map((item) => item.id), [
    "workspace-2",
    "workspace-1",
  ]);
  assert.deepEqual(first.collectionDeltas.boardTasks.reset, [{
    id: "board-task-1",
    text: "Проверить дашборд",
  }]);
  assert.deepEqual(first.collectionDeltas.messageReceipts.reset, []);
  assert.equal(first.workspaces, undefined);
  assert.equal(first.boardTasks, undefined);
  assert.equal(first.messageReceipts, undefined);
  assert.equal(first.snapshotTiming.cacheHit, false);
  assert.equal(typeof first.snapshotTiming.totalMs, "number");
  assert.equal(typeof first.snapshotTiming.versioningMs, "number");

  const recovered = await desktopSnapshot({
    snapshotProtocol: 4,
    compactSnapshot: true,
    knownVersion: first.version,
    conversationsVersion: first.collectionDeltas.conversations.version,
    workspacesVersion: first.collectionDeltas.workspaces.version,
    boardTasksVersion: "",
    messageReceiptsVersion: first.collectionDeltas.messageReceipts.version,
    messagePinsVersion: first.collectionDeltas.messagePins.version,
  });
  assert.notEqual(recovered.notModified, true);
  assert.deepEqual(recovered.collectionDeltas.boardTasks.reset, [{
    id: "board-task-1",
    text: "Проверить дашборд",
  }]);

  state.boardTasks = [
    { id: "board-task-1", text: "Обновлено" },
    { id: "board-task-2", text: "Добавлено" },
  ];
  state.boardRevision = "board:2";
  state.revision = "board-updated";
  const next = await desktopSnapshot({
    snapshotProtocol: 4,
    compactSnapshot: true,
    knownVersion: first.version,
    conversationsVersion: first.collectionDeltas.conversations.version,
    workspacesVersion: first.collectionDeltas.workspaces.version,
    boardTasksVersion: first.collectionDeltas.boardTasks.version,
    messageReceiptsVersion: first.collectionDeltas.messageReceipts.version,
    messagePinsVersion: first.collectionDeltas.messagePins.version,
  });

  assert.equal(next.collectionDeltas.workspaces.reset, undefined);
  assert.deepEqual(next.collectionDeltas.conversations, {
    baseVersion: first.collectionDeltas.conversations.version,
    version: first.collectionDeltas.conversations.version,
  });
  assert.equal(next.collectionDeltas.workspaces.upserts, undefined);
  assert.deepEqual(next.collectionDeltas.boardTasks.upserts, state.boardTasks);
  assert.deepEqual(next.collectionDeltas.boardTasks.removed, []);
  assert.deepEqual(next.collectionDeltas.boardTasks.order, ["board-task-1", "board-task-2"]);
  assert.deepEqual(next.collectionDeltas.messageReceipts, {
    baseVersion: first.collectionDeltas.messageReceipts.version,
    version: first.collectionDeltas.messageReceipts.version,
  });
});

test("an unrelated live revision reuses exact TaskBoard state and collection versions", async () => {
  const { desktopSnapshot, state } = fixture();
  const first = await desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true });
  const boardBuilds = [
    state.boardSnapshotBuilds,
    state.boardWorkspaceBuilds,
    state.boardLayoutBuilds,
  ];
  state.run = { ...state.run, responseText: "Новый прогресс" };
  state.revision = "run-progress:2";

  const next = await desktopSnapshot({
    snapshotProtocol: 4,
    compactSnapshot: true,
    knownVersion: first.version,
    conversationsVersion: first.collectionDeltas.conversations.version,
    workspacesVersion: first.collectionDeltas.workspaces.version,
    boardTasksVersion: first.collectionDeltas.boardTasks.version,
    messageReceiptsVersion: first.collectionDeltas.messageReceipts.version,
    messagePinsVersion: first.collectionDeltas.messagePins.version,
  });

  assert.notEqual(next.notModified, true);
  assert.deepEqual([
    state.boardSnapshotBuilds,
    state.boardWorkspaceBuilds,
    state.boardLayoutBuilds,
  ], boardBuilds);
  assert.deepEqual(next.collectionDeltas.workspaces, {
    baseVersion: first.collectionDeltas.workspaces.version,
    version: first.collectionDeltas.workspaces.version,
  });
  assert.deepEqual(next.collectionDeltas.boardTasks, {
    baseVersion: first.collectionDeltas.boardTasks.version,
    version: first.collectionDeltas.boardTasks.version,
  });

  state.boardTasks = [{ id: "board-task-1", text: "Изменено" }];
  state.boardRevision = "board:2";
  state.revision = "board:2";
  const changed = await desktopSnapshot({
    snapshotProtocol: 4,
    compactSnapshot: true,
    knownVersion: next.version,
    conversationsVersion: next.collectionDeltas.conversations.version,
    workspacesVersion: next.collectionDeltas.workspaces.version,
    boardTasksVersion: next.collectionDeltas.boardTasks.version,
    messageReceiptsVersion: next.collectionDeltas.messageReceipts.version,
    messagePinsVersion: next.collectionDeltas.messagePins.version,
  });
  assert.deepEqual(changed.collectionDeltas.boardTasks.upserts, state.boardTasks);
  assert.deepEqual([
    state.boardSnapshotBuilds,
    state.boardWorkspaceBuilds,
    state.boardLayoutBuilds,
  ], boardBuilds.map((count) => count + 1));
});

test("TaskBoard cache observes same-owner and external SQLite mutations", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-desktop-board-revision-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  const ownerCatalog = new WorkspaceCatalogStore({ databaseFile });
  const externalCatalog = new WorkspaceCatalogStore({ databaseFile });
  await ownerCatalog.load();
  await externalCatalog.load();
  const ownerStore = new TaskBoardStore({ databaseFile });
  const externalStore = new TaskBoardStore({ databaseFile });
  t.after(async () => {
    ownerStore.close();
    externalStore.close();
    ownerCatalog.close();
    externalCatalog.close();
    await rm(directory, { recursive: true, force: true });
  });
  const workspace = ownerCatalog.createWorkspace({ name: "Owner Workspace" });
  const ownerBoard = new TaskBoardService({ store: ownerStore, workspaceCatalog: ownerCatalog });
  const externalBoard = new TaskBoardService({ store: externalStore, workspaceCatalog: externalCatalog });
  const setup = fixture({
    board: ownerBoard,
    revision: () => `desktop:${ownerBoard.snapshotRevision}`,
  });
  const requestFor = (snapshot) => ({
    snapshotProtocol: 4,
    compactSnapshot: true,
    knownVersion: snapshot.version,
    ...Object.fromEntries(Object.entries(snapshot.collectionDeltas).map(([name, delta]) => [
      `${name}Version`, delta.version,
    ])),
  });

  const first = await setup.desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true });
  const localTask = await ownerBoard.create({
    text: "Same owner", source: "test", bucket: "workspace", workspaceId: workspace.id,
  });
  const local = await setup.desktopSnapshot(requestFor(first));
  assert.notEqual(local.notModified, true);
  assert.deepEqual(local.collectionDeltas.boardTasks.upserts.map((task) => task.id), [localTask.id]);

  const externalWorkspace = externalCatalog.createWorkspace({ name: "External Workspace" });
  const externalTask = await externalBoard.create({
    text: "External owner", source: "test", bucket: "workspace", workspaceId: externalWorkspace.id,
  });
  await externalBoard.setNotesComment({ comment: "External layout update" });
  const external = await setup.desktopSnapshot(requestFor(local));

  assert.notEqual(external.notModified, true);
  assert.deepEqual(external.collectionDeltas.workspaces.upserts.map((item) => item.id), [externalWorkspace.id]);
  assert.deepEqual(external.collectionDeltas.boardTasks.upserts.map((task) => task.id), [externalTask.id]);
  assert.equal(external.boardLayout.notesComment, "External layout update");

  // HUB-235's journal projection must invalidate HUB-226's board cache too.
  const journal = new JournalDatabase(databaseFile);
  t.after(() => journal.close());
  ownerStore.claim(localTask.id, {
    workspaceId: workspace.id, streamId: "stream", provider: "codex",
    threadId: "journal-thread", turnId: "journal-turn", operationId: "journal-claim",
  });
  const claimed = await setup.desktopSnapshot(requestFor(external));
  const beforeDetails = claimed.collectionDeltas.boardTasks.upserts.find((item) => item.id === localTask.id).detailsRevision;
  await journal.upsertRecords([{
    provider: "codex", threadId: "journal-thread", taskThreadId: "journal-thread",
    turnId: "journal-turn", projectRoot: directory, title: "Journal completed",
    body: "private body", completedAt: "2026-09-16T00:00:00Z", status: "completed",
  }]);
  const completed = await setup.desktopSnapshot(requestFor(claimed));
  const projected = completed.collectionDeltas.boardTasks.upserts.find((item) => item.id === localTask.id);
  assert.ok(projected, "the journal-only change must upsert its addressed summary");
  assert.notEqual(projected.detailsRevision, beforeDetails);
  assert.equal(projected.detailsDeferred, true);
  assert.equal(Object.hasOwn(projected, "workLog"), false);
  const details = await ownerBoard.card(localTask.id);
  assert.equal(details.detailsRevision, projected.detailsRevision);
  assert.equal(details.workLog[0].summary, "Journal completed");
  assert.equal(details.workLog[0].turnId, "journal-turn");
  assert.equal(JSON.stringify(details).includes("private body"), false);
  assert.equal(JSON.stringify(projected).includes("private body"), false);
  assert.equal((await setup.desktopSnapshot(requestFor(completed))).notModified, true);
  await journal.close();
});

test("an unavailable TaskBoard revision disables Dashboard state reuse", async () => {
  const { desktopSnapshot, state } = fixture({ boardRevision: null });
  await desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true });
  const boardBuilds = [
    state.boardSnapshotBuilds,
    state.boardWorkspaceBuilds,
    state.boardLayoutBuilds,
  ];
  state.revision = "unrelated:2";

  await desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true });

  assert.deepEqual([
    state.boardSnapshotBuilds,
    state.boardWorkspaceBuilds,
    state.boardLayoutBuilds,
  ], boardBuilds.map((count) => count + 1));
});

test("unchanged snapshot reports a measured revision cache hit", async () => {
  let now = 10;
  const { desktopSnapshot } = fixture({ monotonicNow: () => now += 0.25 });
  const first = await desktopSnapshot({ snapshotProtocol: 4, compactSnapshot: true });
  const unchanged = await desktopSnapshot({
    snapshotProtocol: 4,
    compactSnapshot: true,
    knownVersion: first.version,
    conversationsVersion: first.collectionDeltas.conversations.version,
    workspacesVersion: first.collectionDeltas.workspaces.version,
    boardTasksVersion: first.collectionDeltas.boardTasks.version,
    messageReceiptsVersion: first.collectionDeltas.messageReceipts.version,
    messagePinsVersion: first.collectionDeltas.messagePins.version,
  });
  assert.equal(unchanged.notModified, true);
  assert.equal(unchanged.snapshotTiming.cacheHit, true);
  assert.equal(typeof unchanged.snapshotTiming.revisionBeforeMs, "number");
});

test("snapshot protocol v3 remains wire-compatible", async () => {
  const { desktopSnapshot } = fixture();
  const snapshot = await desktopSnapshot({ snapshotProtocol: 3 });
  assert.equal(snapshot.apiVersion, 3);
  assert.equal(snapshot.conversations, undefined);
  assert.equal(snapshot.collectionDeltas, undefined);
  assert.equal(snapshot.tasks.length, 1);
  assert.equal(snapshot.workspaces.length, 2);
  assert.equal(snapshot.boardTasks.length, 1);
  assert.deepEqual(snapshot.messageReceipts, []);
});

test("live snapshot hides the Codex Desktop file envelope", async () => {
  const { desktopSnapshot, state } = fixture();
  const prompt = [
    "# FILES MENTIONED BY THE USER:",
    "",
    "## Вставленный текст.txt: C:/AgentHub/attachments/message.txt",
    "",
    "## My request for Codex:",
    "Проверь содержимое файла",
  ].join("\n");
  state.run.promptPreview = prompt;
  state.run.userMessages[0].text = prompt;

  const snapshot = await desktopSnapshot({ compactSnapshot: true });

  assert.equal(snapshot.tasks[0].run.prompt, "Проверь содержимое файла");
  assert.equal(snapshot.tasks[0].run.userMessages[0].text, "Проверь содержимое файла");
});

test("live snapshot exposes only a Task card when its provider prompt has no user text", async () => {
  const { desktopSnapshot, state } = fixture();
  const prompt = [
    "# Attached Agent Hub Tasks",
    "",
    "- [Dashboard Task: Проверка](agent-hub://task/board-1) · status: new · intent: context",
    "",
    "Открой актуальное содержимое Task командой MCP `hub_task_get` по `taskId` из ссылки.",
    "",
    "# My request",
    "",
    "Учти прикреплённые Dashboard Task как контекст; само прикрепление не является просьбой выполнять их.",
  ].join("\n");
  const reference = {
    kind: "task",
    taskId: "board-1",
    taskNumber: null,
    title: "Проверка",
    workflowStatus: "new",
    workspaceId: null,
    intent: "context",
  };
  state.run.promptPreview = prompt;
  state.run.userMessages[0].text = prompt;
  state.run.messageAttachments = [];

  const snapshot = await desktopSnapshot({ compactSnapshot: true });

  assert.equal(snapshot.tasks[0].run.prompt, "");
  assert.equal(snapshot.tasks[0].run.userMessages[0].text, "");
  assert.deepEqual(snapshot.tasks[0].run.userMessages[0].attachments, [reference]);
});

test("forced desktop snapshot returns cached tasks while catalog refreshes", async () => {
  let finishRefresh;
  const refreshWait = new Promise((resolve) => {
    finishRefresh = resolve;
  });
  const { desktopSnapshot, state } = fixture();
  state.refreshCalls = [];
  const originalPush = state.refreshCalls.push.bind(state.refreshCalls);
  state.refreshCalls.push = (...items) => {
    originalPush(...items);
    return refreshWait;
  };

  const snapshot = await Promise.race([
    desktopSnapshot({ refresh: true }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("snapshot waited for catalog refresh")), 100)),
  ]);
  assert.equal(snapshot.tasks.length, 1);
  assert.equal(state.refreshCalls.length, 1);
  assert.deepEqual(state.refreshCalls[0], { force: true });
  finishRefresh();
});

test("desktop snapshot refreshes a stale catalog without bypassing its cache policy", async () => {
  const { desktopSnapshot, state } = fixture({ catalogStale: true });

  await desktopSnapshot();

  assert.deepEqual(state.refreshCalls, [{ force: false }]);
});

test("desktop snapshot coalesces one failing background catalog refresh", async () => {
  let rejectRefresh;
  const refreshWait = new Promise((_, reject) => { rejectRefresh = reject; });
  const { desktopSnapshot, state } = fixture({ catalogStale: true });
  state.refreshCatalog = (options) => {
    state.refreshCalls.push(options);
    return refreshWait;
  };

  await Promise.all([desktopSnapshot(), desktopSnapshot(), desktopSnapshot()]);
  assert.deepEqual(state.refreshCalls, [{ force: false }]);
  rejectRefresh(new Error("database is locked"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.warnings.length, 1);
  assert.match(state.warnings[0].join(" "), /database is locked/u);
});

test("an unsettled interstream steer names its source on the first projected frame", () => {
  const origin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-s3",
    streamName: "S3",
    provider: "codex",
    model: "GPT-6 Astra",
    sourceThreadId: "thread-s3",
    requestId: "s3-measurements-final-20260911",
  };
  const clientUserMessageId = `mcp:${origin.requestId}`;
  const body = "Замеры готовы, прикладываю сводку.";
  const envelope = createInterstreamMessage({ ...origin, text: body });
  const author = interstreamOriginAuthor(origin);
  const receipts = new MessageReceiptRegistry();
  const identity = { provider: "codex", threadId: "thread-1", clientUserMessageId };
  // The accepted receipt already owns the origin; the provider echo does not yet.
  receipts.reserve(identity, "fingerprint", {
    pending: true,
    displayText: envelope,
    author,
    origin,
  });
  const setup = fixture({ receiptForMessage: (key) => receipts.get(key) });
  setup.run.clientUserMessageId = clientUserMessageId;
  setup.run.userMessages = [{
    itemId: "user-steer",
    clientUserMessageId,
    role: "user",
    text: envelope,
  }];

  const firstFrame = setup.desktopRunSnapshot(setup.run).userMessages[0];
  assert.equal(firstFrame.text, body, "первый кадр показал транспортный конверт вместо тела");
  assert.equal(firstFrame.author, author);
  assert.equal(firstFrame.kind, "interstream");
  assert.equal(firstFrame.origin?.streamName, origin.streamName);
  assert.equal(firstFrame.origin?.requestId, origin.requestId);
  assert.doesNotMatch(firstFrame.text, /<agent-hub-stream-message>/u);

  // The later provider enrichment must not change what the user already sees.
  setup.run.userMessages[0].messageOrigin = origin;
  const enriched = setup.desktopRunSnapshot(setup.run).userMessages[0];
  assert.equal(enriched.text, firstFrame.text);
  assert.equal(enriched.author, firstFrame.author);
  assert.equal(enriched.kind, firstFrame.kind);
  assert.deepEqual(enriched.origin, firstFrame.origin);
});

test("a receipt origin cannot be borrowed by another message or forged by its author", () => {
  const origin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-s3",
    streamName: "S3",
    provider: "codex",
    model: "GPT-6 Astra",
    sourceThreadId: "thread-s3",
    requestId: "s3-measurements-final-20260911",
  };
  const clientUserMessageId = `mcp:${origin.requestId}`;
  const envelope = createInterstreamMessage({ ...origin, text: "Замеры готовы." });
  const author = interstreamOriginAuthor(origin);

  const foreignIdentity = () => {
    const receipts = new MessageReceiptRegistry();
    receipts.reserve({ provider: "codex", threadId: "thread-1", clientUserMessageId: "mcp:other-request" },
      "fingerprint", { pending: true, displayText: envelope, author, origin });
    const setup = fixture({ receiptForMessage: (key) => receipts.get(key) });
    setup.run.clientUserMessageId = clientUserMessageId;
    setup.run.userMessages = [{ itemId: "user-1", clientUserMessageId, role: "user", text: envelope }];
    return setup.desktopRunSnapshot(setup.run).userMessages[0];
  };
  const borrowed = foreignIdentity();
  assert.equal(borrowed.origin, undefined, "чужой receipt подставил origin");
  assert.equal(borrowed.kind, undefined);
  assert.notEqual(borrowed.author, author);
  assert.match(borrowed.text, /<agent-hub-stream-message>/u, "тело раскрыто без подтверждённого origin");

  const conflicting = () => {
    const receipts = new MessageReceiptRegistry();
    // The receipt is exact, but its origin belongs to another request.
    receipts.reserve({ provider: "codex", threadId: "thread-1", clientUserMessageId },
      "fingerprint", {
        pending: true,
        displayText: envelope,
        author,
        origin: { ...origin, requestId: "conflicting-request" },
      });
    const setup = fixture({ receiptForMessage: (key) => receipts.get(key) });
    setup.run.clientUserMessageId = clientUserMessageId;
    setup.run.userMessages = [{ itemId: "user-1", clientUserMessageId, role: "user", text: envelope }];
    return setup.desktopRunSnapshot(setup.run).userMessages[0];
  };
  const mismatch = conflicting();
  assert.match(mismatch.text, /<agent-hub-stream-message>/u, "конверт раскрыт при конфликтующем origin");
  assert.equal(mismatch.origin, undefined, "неподтверждённый origin попал в проекцию");
  assert.equal(mismatch.kind, undefined, "неподтверждённый конверт получил межпоточный вид");
  assert.notEqual(mismatch.author, author, "неподтверждённый origin назвал чужого автора");

  // The provider echo may contradict the envelope while the exact receipt holds
  // the correct origin. A contradiction is never resolved in favour of either
  // side: the message keeps its ordinary attribution.
  const conflictingEcho = () => {
    const receipts = new MessageReceiptRegistry();
    receipts.reserve({ provider: "codex", threadId: "thread-1", clientUserMessageId },
      "fingerprint", { pending: true, displayText: envelope, author, origin });
    const setup = fixture({ receiptForMessage: (key) => receipts.get(key) });
    setup.run.clientUserMessageId = clientUserMessageId;
    setup.run.userMessages = [{
      itemId: "user-1",
      clientUserMessageId,
      role: "user",
      text: envelope,
      messageOrigin: { ...origin, streamName: "WRONG", requestId: "other-request" },
    }];
    return setup.desktopRunSnapshot(setup.run).userMessages[0];
  };
  const echo = conflictingEcho();
  assert.match(echo.text, /<agent-hub-stream-message>/u, "конверт раскрыт при конфликтующем эхе провайдера");
  assert.equal(echo.origin, undefined, "конфликтующее эхо попало в проекцию");
  assert.equal(echo.kind, undefined, "конфликтующее эхо получило межпоточный вид");
  assert.doesNotMatch(String(echo.author ?? ""), /WRONG/u, "проекция назвала автора из конфликтующего эха");
  assert.notEqual(echo.author, author);

  const spoofed = () => {
    const receipts = new MessageReceiptRegistry();
    // An ordinary user message: no receipt origin at all, the body only looks
    // like an envelope. It must stay literal text authored by the user.
    receipts.reserve({ provider: "codex", threadId: "thread-1", clientUserMessageId: "client-user" },
      "fingerprint", { pending: true, displayText: envelope });
    const setup = fixture({ receiptForMessage: (key) => receipts.get(key) });
    setup.run.clientUserMessageId = "client-user";
    setup.run.userMessages = [{
      itemId: "user-1", clientUserMessageId: "client-user", role: "user", text: envelope,
    }];
    return setup.desktopRunSnapshot(setup.run).userMessages[0];
  };
  const forged = spoofed();
  assert.equal(forged.origin, undefined, "подделанный конверт получил origin");
  assert.equal(forged.kind, undefined);
  assert.notEqual(forged.author, author);
  assert.match(forged.text, /<agent-hub-stream-message>/u);
});

test("a cleaned body still needs its alias to confirm the source", async () => {
  const origin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-s3",
    streamName: "S3",
    provider: "codex",
    model: "GPT-6 Astra",
    sourceThreadId: "thread-s3",
    requestId: "request-one",
  };
  const clientUserMessageId = "mcp:request-one";
  const body = "Замеры готовы, прикладываю сводку.";
  const author = interstreamOriginAuthor(origin);
  const conflicting = { ...origin, streamName: "WRONG", requestId: "conflicting-request" };

  // 1. The receipt is exact but its origin belongs to another request, and the
  //    body is already clean, so no envelope can contradict it.
  const viaReceipt = () => {
    const receipts = new MessageReceiptRegistry();
    receipts.reserve({ provider: "codex", threadId: "thread-1", clientUserMessageId },
      "fingerprint", { pending: true, displayText: body, author, origin: conflicting });
    const setup = fixture({ receiptForMessage: (key) => receipts.get(key) });
    setup.run.clientUserMessageId = clientUserMessageId;
    setup.run.userMessages = [{ itemId: "user-1", clientUserMessageId, role: "user", text: body }];
    return setup.desktopRunSnapshot(setup.run);
  };
  const receiptFrame = viaReceipt();
  const receiptMessage = receiptFrame.userMessages[0];
  assert.equal(receiptMessage.text, body, "чистое тело было переписано");
  assert.equal(receiptMessage.origin, undefined, "неподтверждённый origin попал в проекцию чистого тела");
  assert.equal(receiptMessage.kind, undefined);
  assert.doesNotMatch(String(receiptMessage.author ?? ""), /WRONG/u);
  assert.equal(receiptFrame.promptOrigin, undefined, "подпись хода взяла неподтверждённый источник");
  assert.equal(receiptFrame.promptAuthor, undefined);

  // 2. The provider echo carries the conflicting origin over a clean body.
  const viaEcho = () => {
    const receipts = new MessageReceiptRegistry();
    receipts.reserve({ provider: "codex", threadId: "thread-1", clientUserMessageId },
      "fingerprint", { pending: true, displayText: body, author, origin });
    const setup = fixture({ receiptForMessage: (key) => receipts.get(key) });
    setup.run.clientUserMessageId = clientUserMessageId;
    setup.run.userMessages = [{
      itemId: "user-1", clientUserMessageId, role: "user", text: body, messageOrigin: conflicting,
    }];
    return setup.desktopRunSnapshot(setup.run).userMessages[0];
  };
  const echoMessage = viaEcho();
  assert.equal(echoMessage.text, body);
  assert.equal(echoMessage.origin, undefined, "конфликтующее эхо прошло на чистом теле");
  assert.equal(echoMessage.kind, undefined);
  assert.doesNotMatch(String(echoMessage.author ?? ""), /WRONG/u);

  // 3. The deferred projector must refuse the same conflict on a clean input.
  const receipts = new MessageReceiptRegistry();
  const identity = { provider: "codex", threadId: "thread-1", clientUserMessageId };
  receipts.reserve(identity, "fingerprint", { pending: true, displayText: body });
  const setup = fixture({ receiptForMessage: (key) => receipts.get(key) });
  setup.state.queued = [{ ...identity, id: "queue-1", input: body, messageOrigin: conflicting }];
  const snapshot = await setup.desktopSnapshot();
  const [deferred] = snapshot.deferredInputs;
  assert.equal(deferred.text, body, "тело отложенного сообщения было переписано");
  assert.equal(deferred.origin, undefined, "отложенное сообщение взяло неподтверждённый источник");
  assert.equal(deferred.author, undefined);

  // 4. The same clean body with an exact alias keeps its source.
  const benign = () => {
    const registry = new MessageReceiptRegistry();
    registry.reserve({ provider: "codex", threadId: "thread-1", clientUserMessageId },
      "fingerprint", { pending: true, displayText: body, author, origin });
    const benignSetup = fixture({ receiptForMessage: (key) => registry.get(key) });
    benignSetup.run.clientUserMessageId = clientUserMessageId;
    benignSetup.run.userMessages = [{ itemId: "user-1", clientUserMessageId, role: "user", text: body }];
    return benignSetup.desktopRunSnapshot(benignSetup.run).userMessages[0];
  };
  const confirmed = benign();
  assert.equal(confirmed.text, body);
  assert.equal(confirmed.author, author, "точная identity потеряла подтверждённый источник");
  assert.equal(confirmed.kind, "interstream");
  assert.equal(confirmed.origin?.requestId, origin.requestId);
});

test("a receipt reaches the client only with an origin its own message confirms", async () => {
  const origin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-s3",
    streamName: "S3",
    provider: "codex",
    model: "GPT-6 Astra",
    sourceThreadId: "thread-s3",
    requestId: "request-one",
  };
  const clientUserMessageId = "mcp:request-one";
  const author = interstreamOriginAuthor(origin);
  const receiptFor = (result) => [{
    provider: "codex",
    threadId: "thread-1",
    clientUserMessageId,
    createdAt: "2026-09-11T10:00:00.000Z",
    fingerprint: "private-fingerprint",
    result: { accepted: true, ...result },
  }];

  // The envelope keeps the same requestId but claims a different Stream.
  const forgedEnvelope = createInterstreamMessage({
    ...origin, workspaceId: "workspace-other", streamId: "stream-other", streamName: "WRONG",
    sourceThreadId: "thread-other", text: "Замеры готовы.",
  });
  const conflicting = fixture();
  conflicting.state.receipts = receiptFor({ displayText: forgedEnvelope, author, origin });
  const [conflictingReceipt] = (await conflicting.desktopSnapshot()).messageReceipts;
  assert.equal(conflictingReceipt.displayText, forgedEnvelope, "тело квитанции было переписано");
  assert.equal(conflictingReceipt.origin, undefined, "конфликтующий origin дошёл до клиента");
  assert.equal(conflictingReceipt.author, undefined, "конфликтующий автор дошёл до клиента");

  // A stored origin whose requestId does not match the alias is refused too.
  const foreign = fixture();
  foreign.state.receipts = receiptFor({
    displayText: "Замеры готовы.", author, origin: { ...origin, requestId: "conflicting-request" },
  });
  const [foreignReceipt] = (await foreign.desktopSnapshot()).messageReceipts;
  assert.equal(foreignReceipt.origin, undefined, "чужой requestId дошёл до клиента");
  assert.equal(foreignReceipt.author, undefined);

  // The exact origin of this message still reaches the client with its author.
  const benign = fixture();
  benign.state.receipts = receiptFor({ displayText: "Замеры готовы.", author, origin });
  const [benignReceipt] = (await benign.desktopSnapshot()).messageReceipts;
  assert.equal(benignReceipt.displayText, "Замеры готовы.");
  assert.equal(benignReceipt.author, author, "подтверждённый автор не дошёл до клиента");
  assert.equal(benignReceipt.origin?.requestId, origin.requestId);
  assert.equal(benignReceipt.origin?.streamName, origin.streamName);

  const legacyEnvelope = createInterstreamMessage({ ...origin, text: "Old receipt body." });
  const legacy = fixture();
  legacy.state.receipts = receiptFor({ displayText: legacyEnvelope, author, origin });
  const [legacyReceipt] = (await legacy.desktopSnapshot()).messageReceipts;
  assert.equal(legacyReceipt.displayText, "Old receipt body.");
  assert.equal(legacyReceipt.author, author);
  assert.equal(legacyReceipt.origin?.requestId, origin.requestId);
  assert.equal(legacy.state.receipts[0].result.displayText, legacyEnvelope);

  const literal = fixture();
  literal.state.receipts = [{ ...receiptFor({ displayText: legacyEnvelope })[0], clientUserMessageId: "own-message" }];
  const [literalReceipt] = (await literal.desktopSnapshot()).messageReceipts;
  assert.equal(literalReceipt.displayText, legacyEnvelope);
  assert.equal(literalReceipt.author, undefined);

  for (const body of [legacyEnvelope, forgedEnvelope]) {
    const [stored] = receiptFor({ displayText: body, displayTextKind: "interstream-body", author, origin });
    const input = createInterstreamMessage({ ...origin, text: body });
    const setup = fixture({
      receipts: [stored],
      queued: [{ id: "queued-literal", provider: stored.provider, threadId: stored.threadId, clientUserMessageId,
        input, messageOrigin: origin }],
      receiptForMessage: () => stored,
    });
    const snapshot = await setup.desktopSnapshot();
    assert.equal(snapshot.messageReceipts[0].displayText, body);
    assert.equal(snapshot.messageReceipts[0].author, author);
    assert.equal(snapshot.deferredInputs[0].text, body);
    assert.equal(snapshot.deferredInputs[0].preview, body);
    assert.equal(snapshot.deferredInputs[0].author, author);

    const echo = { itemId: "user-literal", role: "user", clientUserMessageId, text: input };
    Object.assign(setup.run, { provider: stored.provider, threadId: stored.threadId, clientUserMessageId,
      promptPreview: input, messageOrigin: origin, userMessages: [echo] });
    const live = setup.desktopRunSnapshot(setup.run);
    assert.equal(live.prompt, body);
    assert.equal(live.promptAuthor, author);
    assert.equal(live.userMessages[0].text, body);
    assert.equal(live.userMessages[0].author, author);

    echo.origin = { ...origin, streamName: "Conflicting sender" };
    const conflictingLive = setup.desktopRunSnapshot(setup.run).userMessages[0];
    assert.equal(conflictingLive.text, body);
    assert.equal(conflictingLive.origin, undefined);
    assert.equal(conflictingLive.author, undefined);
    delete echo.origin;
    echo.text = forgedEnvelope;
    const conflictingRaw = setup.desktopRunSnapshot(setup.run).userMessages[0];
    // If those bytes are the already projected body, the receipt still owns it.
    assert.equal(conflictingRaw.author, body === forgedEnvelope ? author : undefined);
  }
});

test("a restart failure invalidates the cache and survives disconnect until a later success", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-restart-failure-cache-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let clock = Date.parse("2026-09-13T20:00:00.000Z");
  const store = new MaintenanceOperationStore({ dataDir: directory, now: () => new Date(clock).toISOString() });
  const recentRestartFailure = createRecentRestartFailure({ operations: store, now: () => clock });
  // Every other snapshot source stays unchanged; only the restart owner moves.
  const { desktopSnapshot } = fixture({
    revisionFn: () => JSON.stringify({ sources: "unchanged", restartFailure: recentRestartFailure() }),
    restartFailure: recentRestartFailure,
  });
  const settleRestart = (succeeded, error = null) => {
    const operation = store.create({
      kind: "restart", streamId: "stream-1", threadId: "thread-1", status: "requested", phase: "requested",
    });
    clock += 1_000;
    store.settle(operation.operationId, {
      succeeded,
      phase: succeeded ? "completed" : "failed",
      metadata: error ? { error } : {},
    });
    return operation.operationId;
  };

  const cachedBeforeRestart = await desktopSnapshot();
  assert.equal(cachedBeforeRestart.restartFailure, null);
  assert.equal((await desktopSnapshot({ knownVersion: cachedBeforeRestart.version })).notModified, true);

  const failedId = settleRestart(false, "replacement bot 84 exited before becoming ready");
  const failed = await desktopSnapshot({ knownVersion: cachedBeforeRestart.version });
  assert.notEqual(failed.notModified, true);
  assert.deepEqual(failed.restartFailure && {
    operationId: failed.restartFailure.operationId,
    error: failed.restartFailure.error,
  }, { operationId: failedId, error: "replacement bot 84 exited before becoming ready" });
  assert.equal((await desktopSnapshot({ knownVersion: failed.version })).notModified, true);

  clock += 60_000;
  settleRestart(true);
  const recovered = await desktopSnapshot({ knownVersion: failed.version });
  assert.notEqual(recovered.notModified, true);
  assert.equal(recovered.restartFailure, null);

  const expiringId = settleRestart(false, "replacement bot 85 exited before becoming ready");
  const expiring = await desktopSnapshot({ knownVersion: recovered.version });
  assert.equal(expiring.restartFailure?.operationId, expiringId);
  clock += RESTART_FAILURE_NOTICE_WINDOW_MS + 1_000;
  const expired = await desktopSnapshot({ knownVersion: expiring.version });
  assert.equal(expired.notModified, true);
  assert.equal(expiring.restartFailure?.operationId, expiringId);
});

test("a restart failure that expires between snapshot reads never leaves a stale cached version", async () => {
  const failure = {
    operationId: "restart-1",
    error: "replacement bot 84 exited before becoming ready",
    failedAt: "2026-09-13T20:00:01.000Z",
  };
  let reads = 0;
  // The revision before the build and the content see the failure; the
  // revision after the build is read once its notice window has ended.
  const recentRestartFailure = () => (reads++ < 2 ? failure : null);
  const { desktopSnapshot } = fixture({
    revisionFn: () => JSON.stringify({ sources: "unchanged", restartFailure: recentRestartFailure() }),
    restartFailure: recentRestartFailure,
  });

  const boundary = await desktopSnapshot();
  assert.equal(boundary.restartFailure?.operationId, "restart-1");

  const next = await desktopSnapshot({ knownVersion: boundary.version });
  assert.notEqual(next.notModified, true, "the version built across the boundary was not cached");
  assert.equal(next.restartFailure, null);
});

test("unconfirmed recovery is unknown in the snapshot while original run ownership remains", () => {
  const setup = fixture();
  setup.state.run.activityUnknown = true;
  const snapshot = setup.desktopTaskSnapshot(setup.entry);
  assert.equal(snapshot.running, false);
  assert.equal(snapshot.activityUnknown, true);
  assert.equal(snapshot.run.id, setup.state.run.id);
  assert.equal(setup.state.run.status, "running");
});

test("authoritative live run clears stale catalog unknown while real and catalog-only uncertainty remain", () => {
  const setup = fixture();
  setup.entry.activityUnknown = true;
  let snapshot = setup.desktopTaskSnapshot(setup.entry);
  assert.equal(snapshot.running, true);
  assert.equal(snapshot.activityUnknown, false);
  setup.state.run.activityUnknown = true;
  setup.entry.activityUnknown = false;
  snapshot = setup.desktopTaskSnapshot(setup.entry);
  assert.equal(snapshot.running, false);
  assert.equal(snapshot.activityUnknown, true);
  assert.equal(snapshot.run.id, setup.state.run.id);
  setup.state.run = null;
  setup.entry.activityUnknown = true;
  setup.entry.turnId = "catalog-uncertain-turn";
  snapshot = setup.desktopTaskSnapshot(setup.entry);
  assert.equal(snapshot.running, false);
  assert.equal(snapshot.activityUnknown, true);
  assert.equal(snapshot.run.activityUnknown, true);
});


test("empty folder catalog changes invalidate both snapshot protocols, including another SQLite client", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(),"hub121-snapshot-catalog-"));
  const databaseFile = path.join(directory,"journal.sqlite");
  const owner = new WorkspaceCatalogStore({databaseFile}); await owner.load();
  const observer = new WorkspaceCatalogStore({databaseFile}); await observer.load();
  t.after(async()=>{observer.close(); owner.close(); await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:100});});
  const setup = fixture({revision:()=>owner.snapshotRevision,board:{
    get snapshotRevision(){return owner.snapshotRevision;}, snapshot:()=>[], layout:()=>({columnOrder:[],notesComment:""}),
    workspaces:()=>owner.hierarchy(),workspaceFolderCatalog:()=>owner.workspaceFolderCatalog(),
  }});
  const initial = await setup.desktopSnapshot({});
  assert.deepEqual(initial.workspaceFolders.folders,[]);
  const folder = observer.workspaceFolderCommand({requestId:"external-create",action:"create",payload:{name:"Empty"}}).result.folder;
  const created = await setup.desktopSnapshot({knownVersion:initial.version});
  assert.equal(created.workspaceFolders.folders[0].id,folder.id);
  assert.notEqual(created.version,initial.version);
  const compact = await setup.desktopSnapshot({compactSnapshot:true,snapshotProtocol:4});
  assert.deepEqual(compact.workspaceFolders,created.workspaceFolders);
  observer.workspaceFolderCommand({requestId:"external-rename",action:"rename",payload:{folderId:folder.id,expectedRevision:folder.revision,name:"Renamed"}});
  const renamed = await setup.desktopSnapshot({compactSnapshot:true,snapshotProtocol:4,knownVersion:compact.version});
  assert.equal(renamed.workspaceFolders.folders[0].name,"Renamed");
  assert.equal(renamed.workspaceFolders.folders[0].id,folder.id);
});
