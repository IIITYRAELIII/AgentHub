import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { HubRuntimeStateCoordinator } from "../../src/application/hub-runtime-state-coordinator.mjs";
import { ManagedRunLifecycleService } from "../../src/application/managed-run-lifecycle-service.mjs";
import { TerminalTurnCommitService } from "../../src/application/terminal-turn-commit-service.mjs";
import { TurnEndDeliveryService } from "../../src/application/turn-end-delivery-service.mjs";
import { TurnEndNotificationRegistry } from "../../src/application/turn-end-notifications.mjs";
import { ProviderRunTerminalStore } from "../../src/infrastructure/persistence/provider-run-terminal-store.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { TaskRunRegistry, persistedLocalExecutionIdentity, serializableTaskRun } from "../../src/domain/task-runs.mjs";
import { restorePersistedTaskRun, createRuntimeStateRestorationComposition } from "../../src/composition/runtime-state-restoration-composition.mjs";
import { CodexEventService } from "../../src/providers/codex/codex-event-service.mjs";
import { RuntimeStateStore, readRuntimeState } from "../../src/infrastructure/persistence/runtime-state-store.mjs";
import { SingleInstanceGuard } from "../../src/infrastructure/process/instance-lock.mjs";

const savedRun = (extra = {}) => ({ id: "saved-run", provider: "codex", threadId: "original-thread",
  turnId: "original-turn", streamId: "stream", clientUserMessageId: "original-client",
  projectRoot: "D:/owned", status: "running", activityUnknown: true, executionOwner: "hub",
  responseText: "Retained partial", startedAt: "2026-11-18T10:00:00.000Z", ...extra });
const proof = () => ({ kind: "previous-hub-local-execution", source: "canonical-runtime-snapshot", restoredAt: new Date().toISOString() });

for (const extra of [{}, { provider: "claude" }, { observer: true, executionOwner: "external" }, { turnId: null, clientUserMessageId: null }]) {
  test(`previous local snapshot is retained without provider completion or admission (${JSON.stringify(extra)})`, async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-local-custody-"));
    try {
      const saved = savedRun(extra);
      const identity = persistedLocalExecutionIdentity(saved);
      const store = new ProviderRunTerminalStore({ dataDir });
      const record = await store.recordLocalExecutionRetirement({ identity, proof: proof() });
      const reopened = new ProviderRunTerminalStore({ dataDir });
      assert.deepEqual(reopened.getLocalExecutionRetirement(identity), record);
      if (saved.turnId) assert.equal(reopened.get(saved), null, "local disposition cannot manufacture provider terminal");
      const registry = new TaskRunRegistry();
      const restored = restorePersistedTaskRun(saved, null, reopened);
      registry.addRestored(restored, saved);
      assert.equal(registry.size, 0);
      assert.equal(registry.forTask(saved), null);
      assert.equal(registry.retainedValues().length, 1);
      assert.equal(restored.responseText, saved.responseText);
      assert.equal(restored.providerTerminalStatus, saved.providerTerminalStatus);
      assert.equal(restored.turnId, saved.turnId);
      const current = savedRun({ provider: saved.provider, id: "fresh-run", turnId: "fresh-turn", clientUserMessageId: "fresh-client" });
      registry.add(current);
      assert.equal(registry.forTask(saved), current);
      assert.equal(registry.forEvent({ turnId: saved.turnId }), saved.turnId ? restored : null);
      assert.equal(registry.releaseLocalAdmission(current, { identity: persistedLocalExecutionIdentity(current), proof: proof() }), false);
      assert.equal(registry.forTask(current), current, "a current process run has no restored custody provenance");
      const again = await reopened.recordLocalExecutionRetirement({ identity, proof: proof() });
      assert.deepEqual(again, record, "cold replay retains exact original disposition");
      assert.throws(() => reopened.getLocalExecutionRetirement({ ...identity, threadId: "foreign" }), /identity changed/u);
    } finally { await rm(dataDir, { recursive: true, force: true }); }
  });
}

test("failed local disposition persistence cannot manufacture provider terminal or a release proof", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-local-write-refusal-"));
  let blocker;
  try {
    const saved = savedRun();
    const store = new ProviderRunTerminalStore({ dataDir, mutationTimeoutMs: 100 });
    const identity = persistedLocalExecutionIdentity(saved);
    assert.equal(store.getLocalExecutionRetirement(identity), null);
    blocker = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
    blocker.exec("BEGIN IMMEDIATE");
    await assert.rejects(store.recordLocalExecutionRetirement({ identity, proof: proof() }), /locked|busy|timed out/iu);
    blocker.exec("ROLLBACK");
    assert.equal(store.getLocalExecutionRetirement(identity), null);
    assert.equal(store.get(saved), null);
    assert.equal(saved.responseText, "Retained partial");
  } finally { blocker?.close(); await rm(dataDir, { recursive: true, force: true }); }
});

test("a failed required local disposition aborts restoration without writing empty state", async () => {
  const saved = { activeRuns: [savedRun()], queuedInputs: [{ id: "original-queue", temporaryFiles: ["retained.png"] }] };
  let writes = 0;
  const failure = Object.assign(new Error("local disposition write refused"), { code: "ERR_LOCAL_EXECUTION_RETIREMENT" });
  const owner = new HubRuntimeStateCoordinator({
    store: { load: async () => ({ value: saved }), save: async () => { writes++; } },
    canonicalize: value => value, restoreSnapshot: async () => { throw failure; }, createSnapshot: () => ({}),
  });
  await assert.rejects(owner.restore(), error => error === failure);
  assert.equal(writes, 0);
  assert.equal(saved.activeRuns[0].id, "saved-run");
  assert.deepEqual(saved.queuedInputs[0].temporaryFiles, ["retained.png"]);
});

function eventPorts(registry, saveState) {
  const noop = () => {};
  const names = ["invalidateThreadRead", "applyThreadSettings", "trackTokenUsage", "mutateCompaction",
    "taskKey", "isSelectedRun", "setSelectedDiff", "appendActivity", "noteActivity", "scheduleProgress",
    "appendReasoning", "isCompactionItem", "upsertReasoningBlock", "replaceActivityGroups", "turnActivityGroups",
    "contextUsage", "beginCompaction", "settleCompactionTurn", "rememberRawCompactionItem", "beginCompactionCleanup",
    "setStage", "describeItem", "itemActivity", "requestApproval", "formatCommandApproval", "formatFileApproval",
    "formatPermissionsApproval", "requestMcpElicitation", "discardContextCompaction", "requestUserInput",
    "reduceLiveItemEvent", "startLiveItem", "completeLiveItem", "consumeTracker", "finishObserved", "turnSnapshot",
    "completeManaged", "observeMcpProgress", "observeHubMcpBridge"];
  return { ...Object.fromEntries(names.map(name => [name, noop])),
    forEvent: reference => registry.forEvent(reference), reindexRun: run => registry.reindex(run),
    saveState, getCompaction: () => null, turnTokenUsage: new Map() };
}

function restoreContext(taskRuns) {
  const noop = () => {};
  const owner = { restore: noop };
  return { taskRuns, selectionStore: { snapshot: () => ({ threadIds: {} }), restore: noop },
    findProject: () => null, taskMetadata: owner, preferences: owner,
    statusMediaFileIds: new Map(), runJournal: { restoreLastMessages: noop },
    lastSeenTaskTurnIds: new Map(), codexUsageTracker: owner, contextCompactions: owner,
    codexTurnStarts: new Map(), codexTerminalAudit: owner,
    turnEndNotifications: { restore: () => ({}) }, dismissedExternalTasks: owner,
    cancelledManagedClaudeTasks: new Map(), pendingInputs: new Map(), queuedInputs: new Map(),
    desktopMessageReceipts: owner, updateDeferredDesktopReceipt: noop, forwardBundles: new Map() };
}

test("restart omits only exact delivered runs and a later projection ACK releases its retained run", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-settled-local-runs-"));
  let runtime = new RuntimeStateStore({ dataDir });
  t.after(async () => { await runtime.close(); await rm(dataDir, { recursive: true, force: true }); });
  await runtime.load();
  const dispositions = new ProviderRunTerminalStore({ dataDir });
  const terminalStore = new ProviderTurnTerminalStore({ dataDir });
  const records = [];
  for (const name of ["settled", "pending", "wrong-revision", "wrong-run", "freshly-retired"]) {
    const saved = savedRun({ id: name, turnId: null, clientUserMessageId: "command-" + name });
    const identity = persistedLocalExecutionIdentity(saved);
    const disposition = name === "freshly-retired" ? null
      : await dispositions.recordLocalExecutionRetirement({ identity, proof: proof() });
    if (disposition) saved.localExecutionRetirement = disposition;
    const completion = {
      provider: saved.provider, threadId: saved.threadId, turnId: "turn-" + name,
      runId: name === "wrong-run" ? "unrelated-run" : saved.id, status: "completed",
      finalAnswer: "original final " + name, completedAt: "2026-11-18T10:01:00.000Z",
    };
    const { terminal, outbox } = await terminalStore.commit({
      ...completion, payload: { completion, history: { ...completion, clientUserMessageId: saved.clientUserMessageId } },
    });
    const result = {
      completed: true, provider: saved.provider, threadId: saved.threadId, streamId: saved.streamId,
      turnId: completion.turnId, runId: saved.id, terminalRevision: name === "wrong-revision" ? 2 : 1,
    };
    const ledger = new DatabaseSync(path.join(dataDir, "message-command-ledger.sqlite"));
    try {
      ledger.prepare(`INSERT INTO message_commands
        (client_user_message_id, state, result_json, accepted_at_ms, updated_at_ms)
        VALUES (?, 'completed', ?, 1, 2)`).run(saved.clientUserMessageId, JSON.stringify(result));
    } finally { ledger.close(); }
    if (name !== "pending") {
      assert.ok(await terminalStore.claim(outbox));
      assert.ok(await terminalStore.acknowledge(outbox));
    }
    records.push({ saved, identity, disposition, terminal, outbox });
  }
  await runtime.save({ activeRuns: records.map(value => value.saved) });
  await runtime.close();
  runtime = new RuntimeStateStore({ dataDir });
  let registry = new TaskRunRegistry();
  const traces = [];
  const commandTrace = { startBestEffortSpan: input => ({ finish: result => traces.push({ ...input, ...result }) }) };
  const restore = () => createRuntimeStateRestorationComposition({
    config: { dataDir, deferredInputTtlHours: 24 }, projects: [], maximumDeferredInputs: 100,
    runtimeStateStore: runtime, canonicalizeProjectRoots: value => value,
    restoreContext: restoreContext(registry), snapshotContext: {}, commandTrace,
  });
  const save = () => runtime.save({ activeRuns: registry.retainedValues().map(serializableTaskRun) });
  const retained = () => registry.retainedValues().map(run => run.id);
  assert.equal((await restore()).stateLoadFailed, false);
  assert.deepEqual(retained(), ["pending", "wrong-revision", "wrong-run"]);
  const fresh = savedRun({ id: "fresh", turnId: "new-turn", clientUserMessageId: "new-command" });
  registry.add(fresh);
  const unused = () => assert.fail("settled snapshot cleanup must not run admission or completion effects");
  const lifecyclePorts = ["currentTarget", "findProject", "codexSettings", "currentPreferences",
    "normalizeCodexModel", "modelLabel", "persistTaskDiff", "syncRun", "invalidateCatalog",
    "scheduleProgressStart", "clearSelectedDiff", "clearApprovals", "pauseObservation", "pauseClaude",
    "stopTyping", "prepareAdmission", "revokeAdmission", "beforeCompletion", "completionAborted", "afterCompletion"];
  const lifecycle = new ManagedRunLifecycleService({
    ...Object.fromEntries(lifecyclePorts.map(name => [name, unused])),
    taskRuns: registry, commandTrace, saveState: save,
    confirmSettledLocalExecutions: values => terminalStore.confirmSettledLocalExecutions(values),
  });
  const pending = records[1];
  assert.equal(await lifecycle.releaseSettledPreviousRun(pending.saved.id, pending.outbox), false);
  const delivery = new TurnEndDeliveryService({
    taskRuns: registry, notifications: new TurnEndNotificationRegistry(),
    terminalCommits: new TerminalTurnCommitService({ store: terminalStore }),
    releaseSettledPreviousRun: (...args) => lifecycle.releaseSettledPreviousRun(...args),
    rememberLastMessage() {}, rememberSeenTurn() {}, projectTurn: async () => ({}), saveState: save,
  });
  await delivery.deliverOutbox(pending.outbox, { projectionOnly: true });
  assert.deepEqual(retained(), ["wrong-revision", "wrong-run", "fresh"]);
  assert.equal(registry.forTask(fresh), fresh);
  assert.deepEqual((await readRuntimeState(dataDir)).activeRuns.map(run => run.id), retained());

  // An unreadable terminal payload fails the proof page, without preventing ordinary restoration.
  const database = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
  try {
    database.prepare("UPDATE provider_turn_terminals SET payload_json = 'broken' WHERE turn_id = ?")
      .run(records[0].terminal.turnId);
  } finally { database.close(); }
  await runtime.save({ activeRuns: [records[0].saved, ...registry.retainedValues().map(serializableTaskRun)] });
  await runtime.close();
  runtime = new RuntimeStateStore({ dataDir });
  registry = new TaskRunRegistry();
  assert.equal((await restore()).stateLoadFailed, false);
  assert.ok(retained().includes("settled"));
  assert.ok(traces.some(span => span.stage === "startup-settled-local-executions" && span.outcome === "failed"));
  assert.deepEqual(dispositions.getLocalExecutionRetirement(pending.identity), pending.disposition);
  assert.equal(runtime.messageCommand(pending.saved.clientUserMessageId).result.runId, pending.saved.id);
  assert.deepEqual(await terminalStore.get(pending.terminal), pending.terminal);
});

test("legacy notification snapshot reads the exact outbox revision after restart and retries an unreadable reference", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-legacy-snapshot-reference-"));
  let runtime = new RuntimeStateStore({ dataDir });
  t.after(async () => { await runtime.close(); await rm(dataDir, { recursive: true, force: true }); });
  await runtime.load();
  const terminalStore = new ProviderTurnTerminalStore({ dataDir });
  const terminal = new TerminalTurnCommitService({ store: terminalStore });
  let notifications = new TurnEndNotificationRegistry();
  const service = () => new TurnEndDeliveryService({
    terminalCommits: terminal, notifications, taskRuns: { forEvent: () => null },
    saveState: async () => {}, rememberLastMessage() {}, rememberSeenTurn() {},
    projectTurn: async () => assert.fail("snapshot restoration must not deliver the outbox"),
  });
  const input = {
    provider: "codex", threadId: "source-thread", turnId: "source-turn", projectRoot: dataDir,
    clientUserMessageId: "original-command", chatId: 7, status: "completed", finalAnswer: "First body",
    completedAt: "2026-11-18T10:01:00.000Z",
  };
  const first = notifications.recordCompletion(input);
  const legacyRestored = new TurnEndNotificationRegistry(JSON.parse(JSON.stringify(notifications.snapshot()))).get(input);
  const { outbox } = await terminal.commit(first);
  const commandResult = { completed: true, provider: input.provider, threadId: input.threadId,
    turnId: input.turnId, terminalRevision: outbox.terminalRevision };
  const ledger = new DatabaseSync(path.join(dataDir, "message-command-ledger.sqlite"));
  try {
    ledger.prepare(`INSERT INTO message_commands
      (client_user_message_id, state, result_json, accepted_at_ms, updated_at_ms)
      VALUES (?, 'completed', ?, 1, 2)`).run(input.clientUserMessageId, JSON.stringify(commandResult));
  } finally { ledger.close(); }
  await terminalStore.acknowledgeCommand(outbox);
  const original = await terminal.retry(await terminal.claim(outbox),
    new Error("Cannot find journal project for original source"));
  const saved = () => notifications.snapshot({ forRuntimeStore: true });
  assert.equal(saved().completions[0].finalAnswer, first.finalAnswer);
  const delivery = service();
  delivery.now = () => Date.parse(original.updatedAt) + 1_000;
  assert.deepEqual(await delivery.retryPendingProjections(), { processed: 0 });
  const compact = saved();
  assert.deepEqual(compact.completions, [null]);
  assert.equal(compact.completionReferences[0].terminalRevision, original.terminalRevision);
  notifications.recordCompletion(input);
  assert.deepEqual(saved(), compact, "an identical late notification keeps its confirmed reference");

  const traces = [];
  const commandTrace = { startBestEffortSpan: input => ({ finish: result => traces.push({ ...input, ...result }) }) };
  const restart = async () => {
    await runtime.close();
    runtime = new RuntimeStateStore({ dataDir });
    notifications = new TurnEndNotificationRegistry();
    return createRuntimeStateRestorationComposition({
      config: { dataDir, deferredInputTtlHours: 24 }, projects: [], maximumDeferredInputs: 100,
      runtimeStateStore: runtime, canonicalizeProjectRoots: value => value, commandTrace,
      restoreContext: { ...restoreContext(new TaskRunRegistry()), turnEndNotifications: notifications },
      snapshotContext: {},
    });
  };
  await runtime.save({ turnEndNotifications: compact });
  const restored = await restart();
  assert.equal(restored.stateLoadFailed, false);
  assert.deepEqual(notifications.get(input), legacyRestored);
  assert.ok(restored.restoredState.restoredTurnEndSnapshot.completions.includes(notifications.get(input)));
  assert.deepEqual(saved(), compact);
  const [pending] = await terminal.pendingProjections();
  assert.deepEqual(pending, original, "restart must preserve the pending revision, state, retry time and original ID");
  assert.deepEqual(runtime.messageCommand(input.clientUserMessageId).result, commandResult);

  // A new durable revision must not replace the exact old body used by a late consumer.
  const second = await terminal.commit({ ...first, finalAnswer: "Second body" });
  assert.equal(second.terminal.terminalRevision, 2);
  await restart();
  assert.deepEqual(notifications.get(input), legacyRestored);
  const stale = await service().commit(notifications.get(input));
  assert.equal(stale.conflict, true);
  assert.equal((await terminal.get(input)).terminalRevision, 2);

  const database = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
  try {
    const readPayload = database.prepare("SELECT payload_json FROM provider_turn_terminal_outbox WHERE turn_id = ? AND terminal_revision = 1");
    const updatePayload = database.prepare("UPDATE provider_turn_terminal_outbox SET payload_json = ? WHERE turn_id = ? AND terminal_revision = 1");
    const { payload_json: payload } = readPayload.get(input.turnId);
    const [currentOutbox] = await terminal.pendingProjections();
    for (const recoverBeforeCommit of [false, true]) {
      updatePayload.run("", input.turnId);
      await restart();
      assert.equal(notifications.get(input), null);
      assert.deepEqual(notifications.recordCompletion(legacyRestored), legacyRestored);
      assert.deepEqual(saved(), compact, "an identical repeat keeps the exact reference while unreadable");
      if (recoverBeforeCommit) {
        updatePayload.run(payload, input.turnId);
        const restored = await notifications.recoverCompletionReferences(
          (references, signal) => terminal.readLegacyCompletionReferences(references, signal), commandTrace);
        assert.deepEqual(restored, [legacyRestored]);
      }
      const replay = await service().commit(notifications.get(input));
      assert.equal(replay.conflict, true);
      assert.equal((await terminal.get(input)).terminalRevision, 2);
      assert.equal((await terminal.get(input)).finalAnswer, "Second body");
      assert.deepEqual(await terminal.pendingProjections(), [currentOutbox]);
    }
    updatePayload.run("", input.turnId);
    await restart();
    assert.equal(notifications.get(input), null);
    assert.deepEqual(saved(), compact, "an unreadable outbox revision stays in the next snapshot");
    assert.ok(traces.some(span => span.stage === "terminal-legacy-snapshot-read" && span.outcome === "failed"));
    notifications.recordCompletion({ ...input, finalAnswer: "Late changed notification" });
    assert.equal(saved().completions[0].finalAnswer, "Late changed notification");
    assert.deepEqual(saved().completionReferences, compact.completionReferences);
    updatePayload.run(payload, input.turnId);
    await notifications.recoverCompletionReferences(
      (references, signal) => terminal.readLegacyCompletionReferences(references, signal), commandTrace);
    assert.equal(notifications.get(input).finalAnswer, "Late changed notification");
    assert.equal(saved().completionReferences, undefined, "a changed body stays full until its own handoff");
    const changed = await service().commit(notifications.get(input));
    assert.equal(changed.created, true);
    assert.equal(changed.terminal.terminalRevision, 3);
    assert.equal(changed.terminal.finalAnswer, "Late changed notification");
  } finally { database.close(); }
});

test("only the original item restored by the next Hub can explicitly retry an interrupted steer", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-steer-restoration-"));
  const previousOwner = new SingleInstanceGuard({ dataDir });
  const nextOwner = new SingleInstanceGuard({ dataDir });
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await nextOwner.release();
    await previousOwner.release();
    await rm(dataDir, { recursive: true, force: true });
  });
  const item = { id: "input", clientUserMessageId: "original", provider: "codex",
    streamId: "stream", threadId: "thread", projectRoot: dataDir, input: "synthetic" };
  const receipt = { clientUserMessageId: item.clientUserMessageId, fingerprint: "fixed" };
  await previousOwner.acquire();
  runtime = new RuntimeStateStore({ dataDir });
  await runtime.saveDeferredIntake({ item, destination: "queued", receipt });
  assert.equal(runtime.reserveDeferredSteer({ ...item, manualAction: "steer" }), true);
  const reserved = runtime.messageCommand(item.clientUserMessageId);
  await runtime.close();
  runtime = null;
  await previousOwner.release();

  await nextOwner.acquire();
  runtime = new RuntimeStateStore({ dataDir });
  const { value } = await runtime.load();
  assert.throws(() => runtime.reserveDeferredSteer(value.pendingInputs[0]),
    { code: "ERR_DEFERRED_STEER_CONFLICT" });
  const context = restoreContext(new TaskRunRegistry());
  const restored = await createRuntimeStateRestorationComposition({
    config: { dataDir, deferredInputTtlHours: 24 }, projects: [], maximumDeferredInputs: 100,
    runtimeStateStore: runtime, canonicalizeProjectRoots: (snapshot) => snapshot,
    restoreContext: context, snapshotContext: {},
  });
  assert.equal(restored.stateLoadFailed, false);
  const original = context.pendingInputs.get(item.id);
  assert.equal(original.clientUserMessageId, item.clientUserMessageId);
  assert.equal(original.manualAction, undefined);
  assert.deepEqual(runtime.messageCommand(item.clientUserMessageId), reserved);
  assert.throws(() => runtime.reserveDeferredSteer({ ...original, manualAction: "steer" }),
    { code: "ERR_DEFERRED_STEER_CONFLICT" });
  original.manualAction = "steer";
  assert.equal(runtime.reserveDeferredSteer(original), true);
  assert.equal(runtime.messageCommand(item.clientUserMessageId).revision, reserved.revision + 1);
  assert.throws(() => runtime.reserveDeferredSteer(original), { code: "ERR_DEFERRED_STEER_CONFLICT" });
});

for (const [partition, extra] of [
  ["legacy", {}],
  ["observer", { observer: true, executionOwner: "external" }],
  ["pre-ACK", { providerStart: { state: "requesting", turnId: null,
    clientUserMessageId: "original-client", requestedAt: "2026-11-18T10:00:00.000Z", acceptedAt: null } }],
  ["pre-ACK without turn", { turnId: null, providerStart: { state: "requesting", turnId: null,
    clientUserMessageId: "original-client", requestedAt: "2026-11-18T10:00:00.000Z", acceptedAt: null } }],
  ["modern", { providerStart: { state: "observed", turnId: "original-turn",
    clientUserMessageId: "original-client", requestedAt: "2026-11-18T10:00:00.000Z",
    acceptedAt: "2026-11-18T10:00:00.000Z" } }],
]) {
  test(`late exact ${partition} acceptance preserves full local custody through SQLite snapshot and reopen`, async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-local-late-"));
    const runtime = new RuntimeStateStore({ dataDir });
    try {
      await runtime.load();
      const saved = savedRun(extra);
      const original = persistedLocalExecutionIdentity(saved);
      const store = new ProviderRunTerminalStore({ dataDir });
      const disposition = await store.recordLocalExecutionRetirement({ identity: original, proof: proof() });
      const old = restorePersistedTaskRun(saved, null, store);
      const registry = new TaskRunRegistry();
      registry.addRestored(old, saved);
      const current = savedRun({ id: "fresh-run", turnId: null, clientUserMessageId: "fresh-client",
        providerStart: { state: "requesting", turnId: null, clientUserMessageId: "fresh-client",
          requestedAt: "2026-11-19T10:00:00.000Z", acceptedAt: null } });
      registry.add(current);
      const writes = [];
      const events = new CodexEventService(eventPorts(registry, () => {
        const write = runtime.save({ activeProvider: "codex", activeRuns: registry.retainedValues().map(serializableTaskRun),
          queuedInputs: [{ id: "retained-queue", clientUserMessageId: "same-original", temporaryFiles: ["retained.png"] }] });
        writes.push(write);
        return write;
      }));
      await events.handle({ method: "turn/started", params: { threadId: saved.threadId,
        turn: { id: saved.turnId ?? "late-unbound-old-turn" }, clientUserMessageId: saved.clientUserMessageId,
        startedAtMs: Date.parse("2026-11-18T10:00:00.000Z") } });
      await Promise.all(writes);
      assert.equal(registry.forTask(saved), current);
      assert.equal(current.turnId, null);
      assert.equal(old.localAdmissionReleased, true);
      assert.equal(old.providerStart.acceptedAt, saved.turnId ? "2026-11-18T10:00:00.000Z" : null,
        "retain exact late telemetry; an unbound old callback cannot acquire a turn");
      assert.deepEqual(persistedLocalExecutionIdentity(old), original);
      // The provider can refine the recorded start time after local retirement.
      old.startedAt = "2026-11-18T10:00:03.457Z";
      await runtime.save({ activeRuns: registry.retainedValues().map(serializableTaskRun),
        queuedInputs: [{ id: "retained-queue", clientUserMessageId: "same-original", temporaryFiles: ["retained.png"] }] });
      const snapshot = await readRuntimeState(dataDir);
      const captured = snapshot.activeRuns.find(run => run.id === old.id);
      assert.equal(captured.providerStart.acceptedAt, old.providerStart.acceptedAt);
      assert.deepEqual(snapshot.queuedInputs[0].temporaryFiles, ["retained.png"]);
      for (let reopen = 0; reopen < 2; reopen++) {
        const reopened = new ProviderRunTerminalStore({ dataDir });
        const identity = persistedLocalExecutionIdentity(captured);
        assert.deepEqual(identity, original);
        assert.deepEqual(await reopened.recordLocalExecutionRetirement({ identity, proof: proof() }), disposition);
        const restored = restorePersistedTaskRun(captured, null, reopened);
        const nextRegistry = new TaskRunRegistry();
        const composition = await createRuntimeStateRestorationComposition({
          config: { dataDir, deferredInputTtlHours: 24 }, projects: [], maximumDeferredInputs: 100,
          runtimeStateStore: runtime, canonicalizeProjectRoots: value => value,
          restoreContext: restoreContext(nextRegistry), snapshotContext: {},
        });
        assert.equal(composition.stateLoadFailed, false, "actual restoration accepts late snapshot");
        assert.equal(nextRegistry.size, 0);
        assert.ok(nextRegistry.retainedValues().some(run => run.id === old.id));
        assert.equal(nextRegistry.retainedValues().find(run => run.id === old.id).startedAt, old.startedAt);
        assert.equal(restored.responseText, "Retained partial");
        assert.equal(reopened.get({ ...saved, turnId: saved.turnId ?? "late-unbound-old-turn" }), null,
          "late start is not a provider terminal");
      }
      for (const key of ["id", "provider", "threadId", "turnId", "clientUserMessageId", "streamId"]) {
        const foreign = structuredClone(captured);
        foreign[key] = key === "provider" ? "claude" : "changed-binding";
        assert.throws(() => persistedLocalExecutionIdentity(foreign), /identity changed/u);
      }
      const forgedTimes = structuredClone(captured);
      forgedTimes.localExecutionRetirement.identity.startedAt = captured.startedAt;
      assert.throws(() => store.getLocalExecutionRetirement(persistedLocalExecutionIdentity(forgedTimes)), /identity changed/u);
      assert.deepEqual(store.getLocalExecutionRetirement(original), disposition);
      await runtime.save({ activeRuns: [{ ...captured, streamId: "changed-binding" }] });
      await assert.rejects(createRuntimeStateRestorationComposition({
        config: { dataDir, deferredInputTtlHours: 24 }, projects: [], maximumDeferredInputs: 100,
        runtimeStateStore: runtime, canonicalizeProjectRoots: value => value,
        restoreContext: restoreContext(new TaskRunRegistry()), snapshotContext: {},
      }), error => error.code === "ERR_LOCAL_EXECUTION_RETIREMENT");
      assert.equal((await readRuntimeState(dataDir)).activeRuns[0].streamId, "changed-binding",
        "identity refusal cannot silently overwrite the saved snapshot");

      await events.handle({ method: "turn/started", params: { threadId: current.threadId,
        turn: { id: "unknown-foreign-turn" }, clientUserMessageId: "unrelated-command" } });
      assert.equal(current.turnId, null, "an unrelated late callback cannot adopt current input");
      await events.handle({ method: "turn/started", params: { threadId: current.threadId,
        turn: { id: "fresh-turn" }, clientUserMessageId: current.clientUserMessageId,
        startedAtMs: Date.parse("2026-11-19T10:00:01.000Z") } });
      await Promise.all(writes);
      assert.equal(current.turnId, "fresh-turn");
      assert.equal(current.providerStart.acceptedAt, "2026-11-19T10:00:01.000Z");
      assert.equal(current.localAdmissionReleased, false);
      assert.equal(registry.forTask(saved), current);
      assert.equal(registry.releaseLocalAdmission(current, { identity: persistedLocalExecutionIdentity(current), proof: proof() }), false);
    } finally { await runtime.close(); await rm(dataDir, { recursive: true, force: true }); }
  });
}
