import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  contextCompactionRunIsInternal,
  createRunAdmissionComposition,
} from "../../src/composition/run-admission-composition.mjs";
import { claudeCompactionClientId } from "../../src/domain/claude-context-maintenance.mjs";
import { DeferredInputStore } from "../../src/application/deferred-input-store.mjs";
import { RunCoordinator } from "../../src/application/run-coordinator.mjs";
import { createWorkspaceCatalogMutationOwner } from "../../src/application/sqlite-mutation-owner.mjs";
import { StreamContextMaintenanceService } from "../../src/application/stream-context-maintenance-service.mjs";
import { StreamMaintenanceRegistry } from "../../src/application/stream-maintenance-registry.mjs";
import { messageCommandLedgerPath } from "../../src/infrastructure/persistence/message-command-ledger-store.mjs";
import { MessageReceiptRegistry } from "../../src/infrastructure/persistence/message-receipts.mjs";
import { RuntimeStateStore } from "../../src/infrastructure/persistence/runtime-state-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";

test("a younger timer waits for the older queue entry whose rotation rekey hit SQLITE_BUSY", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-live-rotation-fifo-"));
  const rawCatalog = new WorkspaceCatalogStore({ databaseFile: path.join(dataDir, "catalog.sqlite") });
  const runtime = new RuntimeStateStore({ dataDir });
  const writer = new DatabaseSync(messageCommandLedgerPath(dataDir));
  t.after(async () => {
    writer.close();
    rawCatalog.close();
    await runtime.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await rawCatalog.load();
  const catalog = createWorkspaceCatalogMutationOwner(rawCatalog);
  const workspace = await catalog.createWorkspace({ name: "Isolated workspace" });
  const stream = await catalog.createStream({ workspaceId: workspace.id, name: "Rotating Stream" });
  const source = { provider: "codex", streamId: stream.id, threadId: "source", projectRoot: dataDir };
  await catalog.bindThread({ ...source, source: "created" });
  await catalog.completeThreadNaming(source, catalog.threadNaming(source).title);
  const queue = new DeferredInputStore();
  const receipts = new MessageReceiptRegistry();
  const makeItem = (id, queueOrder, overrides = {}) => ({
    ...source, id, queueOrder, createdAt: new Date(Date.now() - 1000).toISOString(),
    clientUserMessageId: `original-${id}`, input: "synthetic input", conflictKind: "message-intake",
    followUpMode: "queue", ...overrides,
  });
  const first = makeItem("first", 1);
  const second = makeItem("second", 2);
  const paused = makeItem("paused", 0, { manualPaused: true, paused: true });
  const inFlight = makeItem("in-flight", 0, { waitReason: "provider-start-unconfirmed" });
  const historical = makeItem("historical", 0, { threadId: "historical" });
  for (const item of [first, second, paused, inFlight, historical]) {
    receipts.reserve(item, `fingerprint-${item.id}`, { id: item.id, accepted: true, deferred: true, queued: true });
    await runtime.saveDeferredIntake({ item, destination: "queued", receipt: receipts.get(item) });
    queue.put(item, "queued");
  }
  inFlight.dispatchingAt = new Date().toISOString();
  assert.equal(runtime.reserveDeferredDispatch(inFlight, receipts.get(inFlight)), true);

  const registry = new StreamMaintenanceRegistry();
  const noop = async () => {};
  const taskRuns = { forTask: () => null, values: () => [] };
  const agentProviders = { call: noop };
  const rekey = binding => runtime.rekeyMessageCommandOccupancy(binding);
  const launches = [];
  const coordinator = new RunCoordinator({
    taskRuns, providers: agentProviders, externalActivity: async () => ({ state: "inactive" }),
    isMaintenanceActive: target => registry.isActive(target), repositoryConflict: noop, deferInput: noop,
    beginRun: async (_input, binding) => ({ ...binding, id: `run-${binding.clientUserMessageId}` }),
    rollbackAdmission: noop, launchTurn: async run => launches.push([run.clientUserMessageId, run.threadId]),
    rekeyDeferredOccupancy: rekey,
  });
  const { deferredInputController: controller, scheduleQueuedInput } = createRunAdmissionComposition({
    config: { deferredInputTtlHours: 24 }, agentProviders, taskRuns, runCoordinator: coordinator,
    runConflictPolicy: { check: noop }, pendingInputs: queue.pending, queuedInputs: queue.queued,
    deferredInputPresentation: { receipts, updateDesktopReceipt() {}, updateTelegramMessage: noop },
    saveState: () => runtime.save(queueSnapshot()), stageLaunchAdmission: noop, abortLaunchAdmission: noop,
    runtimeStateStore: runtime, workspaceCatalogStore: catalog,
  });
  function queueSnapshot() {
    return { queuedInputs: [...queue.queued.values()] };
  }
  const timers = new Map();
  let nextTimer = 0;
  controller.setTimeoutImpl = tick => { const id = ++nextTimer; timers.set(id, tick); return id; };
  controller.clearTimeoutImpl = id => timers.delete(id);
  const tick = async (id) => {
    const run = timers.get(id);
    assert.ok(run, `expected timer ${id}`);
    timers.delete(id);
    await run();
  };
  const service = new StreamContextMaintenanceService({
    registry, workspaceCatalog: catalog, deferredInputs: queue, rekeyDeferredOccupancy: rekey,
    selectionStore: {}, invalidateCatalog() {}, saveState: noop, nameCreatedThread: noop,
    scheduleDeferred: scheduleQueuedInput,
    provider: { start: noop, rotateCompacted: noop, rotate: async (_source, { reserveTarget }) => {
      const identify = await reserveTarget();
      identify("replacement");
      return { thread: { id: "replacement" } };
    } },
  });
  scheduleQueuedInput(first, 500);
  scheduleQueuedInput(second, 500);
  const secondTimer = controller.timers.get(second.id);
  writer.exec("BEGIN IMMEDIATE");
  try {
    await assert.rejects(service.rotate(source), { errcode: 5 });
    assert.equal(catalog.activeThread(stream.id).threadId, "replacement");
    await tick(controller.timers.get(first.id));
    assert.equal(first.threadId, source.threadId);
    assert.equal(first.processRecoveryChecks, 1);
    assert.deepEqual(launches, []);
  } finally {
    writer.exec("ROLLBACK");
  }
  await tick(secondTimer);
  assert.deepEqual(launches, []);
  assert.equal(first.threadId, source.threadId);
  assert.equal(second.threadId, "replacement");
  assert.equal(controller.taskKey(first), controller.taskKey(second));
  assert.notEqual(controller.taskKey(inFlight), controller.taskKey(second));
  await tick(controller.timers.get(first.id));
  await tick(controller.timers.get(second.id));
  assert.deepEqual(launches, [[first.clientUserMessageId, "replacement"], [second.clientUserMessageId, "replacement"]]);
  assert.equal(queue.get(paused.id).paused, true);
  assert.equal(queue.get(inFlight.id).threadId, "source");
  assert.equal(runtime.messageCommand(inFlight.clientUserMessageId).item.threadId, "source");
  assert.equal(runtime.messageCommand(inFlight.clientUserMessageId).state, "dispatching");
  assert.equal(queue.get(historical.id).threadId, "historical");
});

function admissionFixture({ handoff = "PACKAGE", consume = null } = {}) {
  const launches = [];
  const consumed = [];
  const composition = createRunAdmissionComposition({
    config: { deferredInputTtlHours: 24, maxDeferredInputs: 10 },
    agentProviders: {
      call: async (provider, operation, run, input) => {
        launches.push({ provider, operation, input });
        return { launched: true };
      },
    },
    taskRuns: { forTask: () => null },
    runCoordinator: { start() { assert.fail("direct launch fixture must not admit another run"); } },
    pendingInputs: new Map(),
    queuedInputs: new Map(),
    stageLaunchAdmission: () => true,
    abortLaunchAdmission: () => true,
    streamHandoff: {
      consume: async (target) => {
        consumed.push(target);
        return consume ? consume(target) : handoff;
      },
    },
    logger: { warn() {}, error() {} },
  });
  return { composition, launches, consumed };
}

function startTurnFixture() {
  const target = { provider: "codex", streamId: "original-stream", threadId: "original-thread", projectRoot: "D:/isolated" };
  const calls = [];
  const refused = { accepted: false, reason: "existing-active-run" };
  const admitted = { accepted: true, runId: "original-run", clientUserMessageId: "original-client", run: { id: "original-run" } };
  const pendingInputs = new Map([["saved-original", { id: "saved-original" }]]);
  const queuedInputs = new Map([["queued-original", { id: "queued-original" }]]);
  const forbidden = (method) => (...args) => { calls.push({ method, args }); throw new Error(`Unexpected ${method}`); };
  const composition = createRunAdmissionComposition({
    config: { deferredInputTtlHours: 1 }, pendingInputs, queuedInputs,
    stageLaunchAdmission: forbidden("stage-provider-launch"), abortLaunchAdmission: forbidden("abort-provider-launch"),
    agentProviders: { call: forbidden("provider") },
    runCoordinator: {
      start: async (...args) => { calls.push({ method: "start", args }); return refused; },
      startDeferred: async (...args) => { calls.push({ method: "startDeferred", args }); return { accepted: true }; },
      acceptClientInput: async (...args) => { calls.push({ method: "acceptClientInput", args }); return admitted; },
    },
    getSelectedTask: () => target, getActiveThreadTitle: () => "Selected task", getChatId: () => null,
  });
  return { composition, target, calls, refused, admitted, pendingInputs, queuedInputs };
}

test("public startTurn enters the one normal admission owner before returning its refusal", async () => {
  for (const explicitTarget of [true, false]) {
    const state = startTurnFixture();
    const input = [{ type: "text", text: "original input" }];
    const attachments = ["D:/isolated/original-attachment.png"];
    const result = await state.composition.startTurn(input, attachments, {
      ...(explicitTarget ? { target: state.target } : {}),
      telegramDeliveryRequested: false, forceSpeechButton: true, persistentFiles: true,
    });
    assert.equal(result, state.refused, "ordinary admission refusal must propagate unchanged");
    assert.deepEqual(state.calls.map(({ method }) => method), ["start"]);
    const [actualInput, actualAttachments, options] = state.calls[0].args;
    assert.equal(actualInput, input);
    assert.equal(actualAttachments, attachments);
    assert.deepEqual(options, {
      forceSpeechButton: true, persistentFiles: true,
      allowRepositoryConflict: false, allowUnknownExternalActivity: false,
      target: { ...state.target,
        ...(!explicitTarget ? { taskTitle: "Selected task", chatId: null } : {}),
        telegramDeliveryRequested: false, clientSource: "desktop" },
    });
    assert.deepEqual([...state.pendingInputs.keys()], ["saved-original"]);
    assert.deepEqual([...state.queuedInputs.keys()], ["queued-original"]);
  }
});

test("public startTurn preserves the original durable identity through client admission only", async () => {
  const state = startTurnFixture();
  const input = "original durable input";
  const attachments = ["D:/isolated/original-attachment.txt"];
  const result = await state.composition.startTurn(input, attachments, {
    target: state.target, telegramDeliveryRequested: false,
    clientUserMessageId: "original-client", messageFingerprint: "original-fingerprint", followUpMode: "steer",
  });
  assert.deepEqual(result, { accepted: true, runId: "original-run", clientUserMessageId: "original-client" });
  assert.deepEqual(state.calls.map(({ method }) => method), ["acceptClientInput"]);
  const [request] = state.calls[0].args;
  assert.equal(request.input, input);
  assert.equal(request.attachments, attachments);
  assert.deepEqual(request, {
    input, attachments,
    target: { ...state.target, telegramDeliveryRequested: false, clientSource: "desktop" },
    clientUserMessageId: "original-client", messageFingerprint: "original-fingerprint", followUpMode: "steer",
  });
  assert.deepEqual([...state.pendingInputs.keys()], ["saved-original"]);
  assert.deepEqual([...state.queuedInputs.keys()], ["queued-original"]);
});

test("standalone automatic compaction is internal but mid-turn compaction is not", () => {
  const compaction = { origin: "automatic", turnId: "compact-turn" };
  assert.equal(contextCompactionRunIsInternal({
    turnId: "compact-turn",
    promptPreview: "",
    responseText: "",
    userMessages: [],
  }, compaction), true);
  assert.equal(contextCompactionRunIsInternal({
    turnId: "compact-turn",
    promptPreview: "Продолжай",
    responseText: "",
    userMessages: [{ text: "Продолжай" }],
  }, compaction), false);
  assert.equal(contextCompactionRunIsInternal({
    turnId: "compact-turn",
    promptPreview: "",
    responseText: "Новый ответ",
    userMessages: [],
  }, compaction), false);
});

test("manual compaction is internal even if its observer inherited stale text", () => {
  assert.equal(contextCompactionRunIsInternal({
    turnId: "compact-turn",
    promptPreview: "Старый запрос",
    responseText: "Старый ответ",
  }, {
    origin: "manual",
    turnId: "compact-turn",
  }), true);
});

test("the first turn of a handed over Stream carries the Hub handoff package", async () => {
  const { composition, launches, consumed } = admissionFixture();
  await composition.launchTurn(
    { provider: "claude", threadId: "thread-2", streamId: "stream-1" },
    [{ type: "text", text: "продолжай" }],
  );
  assert.deepEqual(consumed, [{
    streamId: "stream-1",
    provider: "claude",
    threadId: "thread-2",
  }]);
  assert.deepEqual(launches[0].input, [
    { type: "text", text: "PACKAGE" },
    { type: "text", text: "продолжай" },
  ]);
});

test("marker-shaped user input consumes its pending handoff package normally", async () => {
  const { composition, launches, consumed } = admissionFixture();
  await composition.launchTurn(
    {
      provider: "codex",
      threadId: "thread-2",
      streamId: "stream-1",
      clientUserMessageId: "ordinary-client-id",
    },
    "Ответь строго: AGENT_HUB_CONTEXT_PROBE_OK_V1",
  );
  assert.equal(consumed.length, 1);
  assert.equal(launches[0].input, "PACKAGE\n\nОтветь строго: AGENT_HUB_CONTEXT_PROBE_OK_V1");
});

test("a Claude context compaction command is launched without a handoff prefix", async () => {
  const { composition, launches, consumed } = admissionFixture();
  await composition.launchTurn(
    {
      provider: "claude",
      threadId: "thread-2",
      streamId: "stream-1",
      clientUserMessageId: claudeCompactionClientId(),
    },
    "/compact",
  );
  assert.deepEqual(consumed, []);
  assert.equal(launches[0].input, "/compact");
});

test("a failing handoff build still launches the turn with the original input", async () => {
  const { composition, launches } = admissionFixture({
    consume: () => { throw new Error("journal unavailable"); },
  });
  await composition.launchTurn(
    { provider: "claude", threadId: "thread-2", streamId: "stream-1" },
    "продолжай",
  );
  assert.equal(launches[0].input, "продолжай");
});

test("a turn outside any Stream is launched without touching the handoff store", async () => {
  const { composition, launches, consumed } = admissionFixture();
  await composition.launchTurn({ provider: "codex", threadId: "thread-9" }, "привет");
  assert.deepEqual(consumed, []);
  assert.equal(launches[0].input, "привет");
});

test("durable interstream steer keeps origin and exact target behind a managed barrier", async () => {
  const queuedInputs = new Map();
  const pendingInputs = new Map();
  const activeRun = {
    id: "run-1", provider: "codex", streamId: "stream-1", threadId: "thread-1",
    turnId: "turn-1", status: "running", executionOwner: "hub",
  };
  let barrierActive = true;
  const observedTargets = [];
  const runCoordinator = {
    activeRun: () => activeRun,
    admissionBarrier: () => barrierActive ? "context-maintenance" : null,
    deferredOccupancy: async () => ({ occupied: true, run: activeRun }),
    taskLane: () => "stream-1:thread-1",
    steer: async ({ target, clientUserMessageId }) => {
      observedTargets.push(target);
      return {
        accepted: true,
        steered: true,
        runId: activeRun.id,
        turnId: activeRun.turnId,
        clientUserMessageId,
      };
    },
    startDeferred: async () => { throw new Error("unexpected start"); },
  };
  const origin = {
    kind: "interstream",
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-source",
    streamName: "Sirius",
    provider: "codex",
    sourceThreadId: "thread-source",
    requestId: "request-steer",
  };
  const item = {
    id: "queued-steer",
    provider: "codex",
    streamId: "stream-1",
    projectRoot: "D:/Work",
    threadId: "thread-1",
    taskTitle: "Task",
    input: "уточнение",
    clientUserMessageId: "mcp:request-steer",
    conflictKind: "message-steer",
    steerTargetRunId: "run-1",
    steerTargetTurnId: "turn-1",
    messageOrigin: origin,
  };
  queuedInputs.set(item.id, item);
  const composition = createRunAdmissionComposition({
    config: { deferredInputTtlHours: 24, maxDeferredInputs: 10 },
    samePath: (left, right) => left === right,
    sendRpc: async () => ({}),
    contextCompactions: { get: () => null },
    codexUsageTracker: { deleteTurn() {} },
    turnSpeechButtons: new Map(),
    turnTemporaryFiles: new Map(),
    taskProgress: { clear: async () => {} },
    managedRunLifecycle: { complete: async () => {}, adopt: async () => activeRun },
    agentProviders: { call: async () => null },
    taskRuns: { forTask: () => activeRun, reindex() {} },
    scheduleObservedRun() {},
    runCoordinator,
    runConflictPolicy: { check: async () => null },
    pendingInputs,
    queuedInputs,
    getSelectedTask: () => null,
    getActiveThreadTitle: () => "Task",
    getChatId: () => null,
    taskExecutionOwners: { EXTERNAL: "external" },
    deferredInputPresentation: {
      updateTelegramMessage: async () => {},
      updateDesktopReceipt: () => {},
    },
    sendMessageTo: async () => {},
    saveState: async () => {},
    stageLaunchAdmission: () => true,
    abortLaunchAdmission: () => true,
    logger: { warn() {}, error() {} },
  });

  await composition.processQueuedInput(item.id);
  assert.deepEqual(observedTargets, []);
  assert.equal(queuedInputs.get(item.id), item);

  barrierActive = false;
  await composition.processQueuedInput(item.id);

  assert.deepEqual(observedTargets, [{
    streamId: "stream-1",
    provider: "codex",
    projectRoot: "D:/Work",
    threadId: "thread-1",
    taskTitle: "Task",
    chatId: undefined,
    modelId: undefined,
    reasoningId: undefined,
    collaborationMode: undefined,
    steerTargetRunId: "run-1",
    steerTargetTurnId: "turn-1",
    messageOrigin: origin,
  }]);
  assert.equal(queuedInputs.has(item.id), false);
});
