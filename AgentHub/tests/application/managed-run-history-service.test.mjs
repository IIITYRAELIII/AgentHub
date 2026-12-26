import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { CommandTraceService } from "../../src/application/command-trace-service.mjs";
import { ManagedRunHistoryService } from "../../src/application/managed-run-history-service.mjs";
import { TerminalTurnCommitService } from "../../src/application/terminal-turn-commit-service.mjs";
import { TurnEndDeliveryService } from "../../src/application/turn-end-delivery-service.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { TerminalProjectionReader } from "../../src/infrastructure/persistence/terminal-projection-reader.mjs";
import { mergeActiveTaskHistory } from "../../src/application/task-history.mjs";
import { CommandTraceWorkerStore } from "../../src/infrastructure/persistence/command-trace-worker-store.mjs";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { JournalDatabase } from "../../src/infrastructure/persistence/journal-database.mjs";

function fixture({ terminalCommits = null } = {}) {
  const history = [];
  const snapshots = [];
  const telemetry = [];
  const service = new ManagedRunHistoryService({
    taskSyncStore: {
      history: () => history,
      recordHistory: (_run, value, snapshot) => snapshots.push({ value, snapshot }),
      save: async () => {},
    },
    mergeActiveHistory: (target, input) => target.push({
      id: input.turnId,
      active: true,
      completed: false,
      messages: [],
    }),
    hubExecutionOwner: "telegram",
    nowIso: () => "2026-08-05T12:00:00.000Z",
    nowMs: () => 123,
    telemetryStore: { upsert: async (value) => telemetry.push(value) },
    terminalCommits,
    logger: { error() {} },
  });
  return { service, history, snapshots, telemetry };
}

test("managed run history persists one active turn with HUB ownership", async () => {
  const setup = fixture();
  await setup.service.persist({
    threadId: "thread-1",
    turnId: "turn-1",
    responseText: "working",
    activities: [{ id: "a" }],
    activityGroups: [{ id: "commentary-1", reasoning: "Проверяю.", activities: [{ id: "a" }] }],
  });
  assert.equal(setup.history.length, 1);
  assert.equal(setup.history[0].activityGroups[0].reasoning, "Проверяю.");
  assert.deepEqual(setup.snapshots[0].snapshot, {
    active: true,
    turnId: "turn-1",
    activityAtMs: 123,
    stage: undefined,
    answer: "working",
    executionOwner: "telegram",
  });
});

test("terminal history replaces the matching agent item without duplicating it", async () => {
  const setup = fixture();
  setup.history.push({
    id: "turn-1",
    messages: [{ itemId: "answer-1", role: "agent", text: "partial" }],
  });
  // The real merger updates the existing turn; model that contract here.
  setup.service.mergeActiveHistory = () => {};
  await setup.service.persist({
    threadId: "thread-1",
    turnId: "turn-1",
    responseItemId: "answer-1",
    responseText: "partial",
    responseAnnotationReferences: [{ index: 1 }],
    activities: [],
  }, { active: false, status: "completed", answer: "final" });
  assert.equal(setup.history[0].messages.length, 1);
  assert.equal(setup.history[0].messages[0].text, "final");
  assert.deepEqual(setup.history[0].messages[0].responseAnnotationReferences, [{ index: 1 }]);
  assert.equal(setup.history[0].completedAt, "2026-08-05T12:00:00.000Z");
  assert.equal(setup.snapshots[0].snapshot.executionOwner, null);
  assert.equal(setup.telemetry.length, 0);
});

test("terminal history projects generated ideate images on the final agent message", async () => {
  const setup = fixture();
  setup.service.mergeActiveHistory = (target, input) => target.push({
    id: input.turnId,
    messages: [{ itemId: `${input.turnId}:user`, role: "user", text: "Три концепта" }],
  });
  await setup.service.persist({
    provider: "codex",
    threadId: "thread-1",
    turnId: "turn-ideate",
    responseText: "",
    responseAttachments: [
      { id: "codex-generated-one.png", type: "image/png" },
      { id: "codex-generated-two.png", type: "image/png" },
      { id: "codex-generated-three.png", type: "image/png" },
    ],
  }, { active: false, status: "completed", answer: "Три концепта Rain" });

  const agent = setup.history[0].messages.find((message) => message.role === "agent");
  assert.equal(agent.text, "Три концепта Rain");
  assert.deepEqual(agent.attachments.map((attachment) => attachment.id), [
    "codex-generated-one.png",
    "codex-generated-two.png",
    "codex-generated-three.png",
  ]);
});

test("late active history is absorbed by the committed terminal revision", async () => {
  const setup = fixture({
    terminalCommits: {
      get: async () => ({ terminalRevision: 4, status: "completed" }),
    },
  });

  const result = await setup.service.persist({
    provider: "codex",
    threadId: "thread-1",
    turnId: "turn-1",
    responseText: "late progress",
  });

  assert.deepEqual(result, { absorbed: true, terminalRevision: 4 });
  assert.deepEqual(setup.history, []);
  assert.deepEqual(setup.snapshots, []);
});

test("terminal history writes one provider telemetry snapshot", async () => {
  const setup = fixture();
  await setup.service.persist({
    id: "run-1",
    provider: "codex",
    threadId: "thread-1",
    turnId: "turn-1",
    status: "running",
    providerStart: {
      turnId: "turn-1",
      acceptedAt: "2026-08-05T11:59:50.000Z",
      firstEventAt: "2026-08-05T11:59:52.000Z",
      completedAtMs: 123,
      phase: "completed",
    },
  }, { active: false, status: "completed" });

  assert.equal(setup.telemetry.length, 1);
  assert.equal(setup.telemetry[0].turnId, "turn-1");
  assert.equal(setup.history[0].telemetry.turnId, "turn-1");
});


test("managed run history preserves a real user message equal to probe text", async () => {
  const setup = fixture();
  await setup.service.persist({
    provider: "codex",
    threadId: "thread-1",
    turnId: "user-turn",
    promptPreview: "Ответь строго: AGENT_HUB_CONTEXT_PROBE_OK_V1",
    responseText: "AGENT_HUB_CONTEXT_PROBE_OK_V1",
    userMessages: [{ text: "Ответь строго: AGENT_HUB_CONTEXT_PROBE_OK_V1" }],
  }, { active: false, status: "completed", answer: "AGENT_HUB_CONTEXT_PROBE_OK_V1" });

  assert.equal(setup.history.length, 1);
  assert.equal(setup.snapshots.length, 1);
});

test("managed run history preserves an ordinary Claude turn containing automatic compaction", async () => {
  const setup = fixture();
  await setup.service.persist({
    provider: "claude",
    threadId: "claude-thread",
    turnId: "claude-user-turn",
    promptPreview: "Продолжай работу",
    responseText: "Готово",
    userMessages: [{ clientUserMessageId: "client-claude-1", text: "Продолжай работу" }],
    claudeCompactionBoundary: {
      origin: "automatic",
      preTokens: 180_000,
      postTokens: 42_000,
    },
  }, { active: false, status: "completed", answer: "Готово" });

  assert.equal(setup.history.length, 1);
  assert.equal(setup.history[0].id, "claude-user-turn");
  assert.equal(setup.snapshots.length, 1);
});

test("terminal history keeps the observed date separate from recovery wall time", async () => {
  const setup = fixture();
  const occurredAt = "2026-08-02T12:34:56.789Z";
  const independentlyObservedMs = Date.parse(occurredAt) + 17;
  await setup.service.persist({
    id: "run-1",
    provider: "codex",
    threadId: "thread-1",
    turnId: "turn-1",
    providerStart: { turnId: "turn-1", phase: "completed", completedAtMs: independentlyObservedMs },
  }, { active: false, status: "completed", answer: "final", terminalRevision: 3, completedAt: occurredAt });

  const [turn] = setup.history;
  assert.equal(turn.completedAt, occurredAt);
  assert.equal(turn.terminalRevision, 3);
  assert.equal(turn.messages[0].time, occurredAt);
  assert.equal(setup.snapshots[0].snapshot.activityAtMs, 123);
  assert.equal(setup.telemetry[0].completedAtMs, independentlyObservedMs);
});

async function sqliteHistoryFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-managed-history-"));
  const databaseFile = path.join(root, "task-sync.sqlite");
  const store = new LocalTaskSyncStore({
    filePath: path.join(root, "legacy.json"), databaseFile, writeHistoryInWorker: true,
  });
  await store.load();
  const writer = new DatabaseSync(databaseFile);
  const traceStore = new CommandTraceWorkerStore({ databaseFile: path.join(root, "trace.sqlite") });
  t.after(async () => {
    if (writer.isTransaction) writer.exec("ROLLBACK");
    writer.close();
    await store.close();
    await traceStore.close();
    await rm(root, { recursive: true, force: true });
  });
  await traceStore.initialize();
  const service = new ManagedRunHistoryService({
    taskSyncStore: store,
    mergeActiveHistory: mergeActiveTaskHistory,
    nowIso: () => "2026-08-05T12:00:00.000Z",
    nowMs: () => 123,
    commandTrace: new CommandTraceService({ store: traceStore }),
    logger: { error() {} },
  });
  const run = {
    provider: "codex", projectRoot: root, threadId: "thread-final", turnId: "turn-final",
    clientUserMessageId: "original-final",
  };
  const completion = { active: false, status: "completed", answer: "The exact final", terminalRevision: 1 };
  return { store, writer, service, traceStore, run, completion };
}

test("the committed final returns while a later history write is still waiting", async (t) => {
  const { store, writer, service, traceStore, run, completion } = await sqliteHistoryFixture(t);
  const later = { ...run, threadId: "thread-later", turnId: "turn-later", clientUserMessageId: "original-later" };
  const recordHistory = store.recordHistory.bind(store);
  const enqueued = Promise.withResolvers();
  let foreignWrite;
  store.recordHistory = async (...args) => {
    const exactWrite = await recordHistory(...args);
    writer.exec("BEGIN IMMEDIATE");
    foreignWrite = recordHistory(later, [{ id: later.turnId, answer: "Later answer", completed: true }]);
    enqueued.resolve();
    return exactWrite;
  };
  const persist = service.persist(run, completion);
  const pending = Symbol("pending history");
  try {
    await Promise.race([enqueued.promise, persist.then(() => assert.fail("no history write was enqueued"))]);
    const result = await Promise.race([persist, nextTurn(pending)]);
    assert.equal(store.historyTurn(run)?.answer, completion.answer);
    assert.equal(store.historyTurn(later), null);
    assert.equal(store.mutationDiagnostics().queued, 1);
    assert.deepEqual(result, { absorbed: false, terminalRevision: 1 });
    const traces = await traceStore.readCommandTimeline(run.clientUserMessageId);
    const [span, extra] = traces.filter((trace) => trace.stage === "terminal-history-phases");
    assert.equal(extra, undefined);
    assert.equal(span.commandId, run.clientUserMessageId);
    assert.equal(span.outcome, "succeeded");
    assert.equal(span.queueDepth, 0);
    assert.equal(span.metadata.terminalRevision, 1);
    const preparation = ["revisionLookupMs", "responsePreparationMs", "historyReadMs",
      "historyMergeMs", "receiptProjectionMs", "historyFinalizeMs"];
    for (const key of [...preparation, "prepareMs", "captureMs", "queueWaitMs",
      "transactionMs", "workerRoundTripMs", "storeWorkOutsideTransactionMs", "postCommitMs"]) {
      const time = span.metadata[key];
      assert.ok(Number.isFinite(time) && time >= 0, key);
    }
    const prepareTotal = preparation.reduce((sum, key) => sum + span.metadata[key], 0);
    assert.ok(Math.abs(prepareTotal - span.metadata.prepareMs) < 0.0001);
    assert.ok(span.metadata.workerRoundTripMs >= span.metadata.transactionMs);
    assert.equal("prepareFailedPhase" in span.metadata, false);
    assert.ok(!JSON.stringify(span).includes(completion.answer));
  } finally {
    if (writer.isTransaction) writer.exec("ROLLBACK");
    await Promise.allSettled([persist, foreignWrite]);
  }
  assert.equal(store.historyTurn(later)?.answer, "Later answer");
});

test("concurrent terminal history writes retain both turns from the same Thread", async t => {
  const { store, service, run, completion } = await sqliteHistoryFixture(t);
  const later = { ...run, turnId: "turn-later", clientUserMessageId: "original-later" };
  const writes = await Promise.all([
    service.persist(run, { ...completion, completedAt: "2026-08-05T11:00:00.000Z" }),
    service.persist(later, { ...completion, answer: "Another final", completedAt: "2026-08-05T11:01:00.000Z" }),
  ]);
  assert.ok(writes.every(result => !result.failed));
  assert.deepEqual(store.history(run).map(turn => [turn.id, turn.answer]),
    [[run.turnId, completion.answer], [later.turnId, "Another final"]]);
});

test("journal retries reuse the exact history transaction after reopening the writer", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-history-receipt-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const reader = new TerminalProjectionReader(databaseFile);
  let holdProof;
  const terminalProjectionReader = { async read(kind, identity) {
    const saved = await reader.read(kind, identity);
    if (holdProof) {
      const held = holdProof;
      holdProof = null;
      held.read.resolve(saved);
      await held.release.promise;
    }
    return saved;
  } };
  const openHistory = async () => {
    const history = new LocalTaskSyncStore({ filePath: path.join(root, "legacy.json"), databaseFile,
      terminalProjectionReader, writeHistoryInWorker: true });
    await history.load();
    return history;
  };
  let history = await openHistory();
  t.after(async () => { await reader.close(); await history.close(); await rm(root, { recursive: true, force: true }); });
  const terminalStore = new ProviderTurnTerminalStore({ dataDir: root });
  const terminals = new TerminalTurnCommitService({ store: terminalStore });
  let writes = 0;
  let reads = 0;
  let journalAttempts = 0;
  let projectAvailable = false;
  let journalRecord = null;
  let displayText = null;
  let clock = Date.now();
  const trace = [];
  const buildDelivery = () => {
    const readHistory = history.history.bind(history);
    const record = history.recordHistory.bind(history);
    history.history = (...args) => { reads++; return readHistory(...args); };
    history.recordHistory = (...args) => { writes++; return record(...args); };
    const owner = new ManagedRunHistoryService({
      taskSyncStore: history, mergeActiveHistory: mergeActiveTaskHistory, terminalCommits: terminals,
      nowIso: () => new Date(clock).toISOString(), nowMs: () => clock,
      receiptForMessage: identity => ({ ...identity, result: { displayText } }),
      commandTrace: { recordBestEffort: row => trace.push(row) },
    });
    return new TurnEndDeliveryService({
      terminalCommits: terminals, taskRuns: { forEvent: () => null },
      persistHistory: (...args) => owner.persist(...args),
      readHistoryProjection: identity => history.historyTurn(identity),
      readHistoryTerminal: identity => terminalStore.get(identity),
      readTurnProjection: () => ({ record: journalRecord, current: projectAvailable }),
      projectTurn: async (projected, { body }) => {
        journalAttempts++;
        if (!projectAvailable) throw new Error("Cannot find journal project for receipt fixture");
        journalRecord = { ...projected, body, usageReported: projected.usageReported === true };
        return {};
      },
      rememberLastMessage() {}, rememberSeenTurn() {}, saveState: async () => {}, now: () => clock,
    });
  };
  let delivery = buildDelivery();
  const completion = {
    provider: "codex", threadId: "exact-thread", turnId: "exact-turn", projectRoot: root,
    clientUserMessageId: "original-command", prompt: "Provider prompt", finalAnswer: "First final",
    status: "completed", completedAt: "2026-08-05T11:00:00.000Z",
  };
  const retry = async (pending, readerFailure = false) => {
    const failure = readerFailure ? /proof read failed/u : /Cannot find journal project for receipt fixture/u;
    await assert.rejects(delivery.deliverOutbox(pending, { projectionOnly: true }), failure);
    const [next] = await terminals.pendingProjections();
    assert.equal(next.terminalRevision, pending.terminalRevision);
    assert.equal(next.attempts, pending.attempts + 1);
    assert.equal(next.payload.completion.clientUserMessageId, completion.clientUserMessageId);
    if (!readerFailure) {
      clock = Date.parse(next.updatedAt) + 1;
      assert.deepEqual(await delivery.deliverOutbox(next, { projectionOnly: true }),
        { projection: false, telegram: null }, "journal project backoff remains in effect");
      const [held] = await terminals.pendingProjections();
      assert.deepEqual(held, next);
    }
    clock = Date.parse(next.updatedAt) + 5 * 60_000 + 1;
    return next;
  };
  let { outbox } = await terminals.commit(completion);
  outbox = await retry(outbox);
  const first = history.historyTurn(completion);
  assert.equal(first.answer, completion.finalAnswer);
  assert.ok(first.messages.every(message => !message.userDisplay));
  journalRecord = { ...completion, body: "Stale journal body" };
  outbox = await retry(outbox);
  await history.close();
  history = await openHistory();
  delivery = buildDelivery();
  for (let attempt = 0; attempt < 3; attempt++) outbox = await retry(outbox);
  assert.equal(journalAttempts, 5);
  assert.equal(reads, 1);
  assert.equal(writes, 1);
  assert.deepEqual(history.historyTurn(completion), first);
  assert.equal(trace.filter(row => row.metadata.historyReused === true).length, 4);

  const linkedRecord = {
    ...completion, threadId: "linked-thread", taskThreadId: completion.threadId,
    startedAt: "2026-08-05T10:59:00.000Z", prompt: "Journal supplied prompt",
    body: "Independently recorded journal body",
  };
  const journal = new JournalDatabase(databaseFile);
  try {
    const held = holdProof = { read: Promise.withResolvers(), release: Promise.withResolvers() };
    const pending = retry(outbox);
    try {
      assert.ok(await held.read.promise, "the reader found the exact proof before the journal changed");
      assert.equal((await journal.upsertRecords([linkedRecord])).upserted, 1);
      assert.deepEqual(history.historyTurn(completion), first);
    } finally { held.release.resolve(); }
    outbox = await pending;
    assert.equal(writes, 2, "a new linked Journal input invalidates the history receipt");
    const fromJournal = history.historyTurn(completion);
    assert.equal(fromJournal.prompt, linkedRecord.prompt);
    assert.equal(fromJournal.startedAt, linkedRecord.startedAt);
    assert.equal(fromJournal.answer, completion.finalAnswer);
    assert.equal(outbox.terminalRevision, 1);

    assert.equal((await journal.upsertRecords([{
      ...linkedRecord, threadId: "unrelated-thread", taskThreadId: "unrelated-thread",
    }])).upserted, 1);
    outbox = await retry(outbox);
    assert.equal(writes, 2, "an unrelated Journal row does not invalidate the receipt");
    assert.deepEqual(history.historyTurn(completion), fromJournal);

    const legacy = new DatabaseSync(databaseFile);
    try {
      legacy.exec("DROP INDEX journal_records_task_idx");
      outbox = await retry(outbox);
      assert.equal(writes, 2, "a legacy Journal without the index still proves the same receipt");
      assert.deepEqual(history.historyTurn(completion), fromJournal);
      legacy.exec(`CREATE INDEX journal_records_task_idx
        ON journal_records(provider, task_thread_id, completed_at_ms DESC)`);
    } finally { legacy.close(); }

    const updatedPrompt = "Updated prompt from the linked Journal row";
    assert.equal((await journal.upsertRecords([{ ...linkedRecord, prompt: updatedPrompt }])).upserted, 1);
    outbox = await retry(outbox);
    assert.equal(writes, 3, "a changed linked Journal row also invalidates the receipt");
    assert.equal(history.historyTurn(completion).prompt, updatedPrompt);
  } finally { journal.close(); }

  displayText = "Updated receipt display";
  outbox = await retry(outbox);
  assert.equal(writes, 4, "changed display data invalidates proof without changing the terminal revision");
  assert.ok(history.historyTurn(completion).messages.some(message => message.userDisplay?.text === displayText));

  const corrected = await terminals.commit({ ...completion, finalAnswer: "Second final" });
  assert.equal(corrected.terminal.terminalRevision, 2);
  outbox = await retry(corrected.outbox);
  assert.equal(writes, 5);
  assert.equal(history.historyTurn(completion).answer, "Second final");

  const lookup = history.terminalHistoryReceipt.bind(history);
  history.terminalHistoryReceipt = async () => { throw Object.assign(new Error("proof read failed"), { code: "ERR_TERMINAL_PROJECTION_READER_EXITED" }); };
  outbox = await retry(outbox, true);
  assert.equal(writes, 5, "a failed reader leaves the exact revision in the outbox without a fallback write");
  history.terminalHistoryReceipt = lookup;

  const database = new DatabaseSync(databaseFile);
  try {
    database.prepare("DELETE FROM task_read_model_turns WHERE provider=? AND thread_id=? AND id=?")
      .run(completion.provider, completion.threadId, completion.turnId);
  } finally { database.close(); }
  assert.equal(history.historyTurn(completion), null);
  const recovered = await delivery.restoreMissingHistoryTurn(completion);
  assert.equal(recovered.answer, "Second final", "independent recovery is allowed with an existing receipt");
  assert.equal(writes, 6);
  projectAvailable = true;
  assert.deepEqual(await delivery.deliverOutbox(outbox, { projectionOnly: true }), { projection: true, telegram: null });
  assert.equal(writes, 6);
  assert.equal(journalAttempts, 12);
  assert.equal((await terminals.get(completion)).terminalRevision, 2);
  assert.deepEqual(await terminals.pendingProjections(), []);
});

test("missing terminal recovery merges in the writer without rewriting unchanged rows", async t => {
  const { store, writer, service, run, completion } = await sqliteHistoryFixture(t);
  const before = { ...run, turnId: "first" };
  const after = { ...run, turnId: "last" };
  await service.persist(before, { ...completion, answer: "First result", completedAt: "2026-08-05T11:00:00.000Z" });
  await service.persist(after, { ...completion, answer: "Last result", completedAt: "2026-08-05T11:02:00.000Z" });
  for (const [table, column] of [["task_read_model_turns", "id"], ["task_message_search_documents", "turn_id"]]) {
    for (const event of ["INSERT", "UPDATE", "DELETE"]) {
      const row = event === "DELETE" ? "OLD" : "NEW";
      writer.exec(`CREATE TRIGGER forbid_${table}_${event} AFTER ${event} ON ${table}
        WHEN ${row}.${column} = 'first'
        BEGIN SELECT RAISE(ABORT, 'unchanged projection rewritten'); END`);
    }
  }
  const readHistory = store.history.bind(store);
  store.history = () => assert.fail("Recovery must not read the entire Thread in the caller");
  const recovery = { ...completion, answer: "Recovered result", completedAt: "2026-08-05T11:01:00.000Z",
    historyOnly: true, missingTurnOnly: true };
  const writes = await Promise.all([
    service.persist(run, recovery),
    service.persist(run, { ...recovery, answer: "Stale retry" }),
  ]);
  assert.ok(writes.every(result => !result.failed));
  assert.deepEqual(readHistory(run).map(turn => [turn.id, turn.answer]),
    [["first", "First result"], [run.turnId, "Recovered result"], ["last", "Last result"]]);
  const search = store.searchMessages({ references: [run], query: "Recovered", role: "agent" });
  assert.deepEqual(new Set(search.results.map(row => row.turnId)), new Set([run.turnId]));
  assert.equal(store.searchMessages({ references: [run], query: "Stale" }).total, 0);
});

test("terminal recovery completes the partial row admitted before it", async t => {
  const { store, writer, service, run, completion } = await sqliteHistoryFixture(t);
  const completedAt = "2026-08-05T11:01:00.000Z";
  const history = { ...run, promptPreview: "Recovered question", startedAt: "2026-08-05T11:00:00.000Z" };
  const projector = new TurnEndDeliveryService({
    notifications: {},
    readHistoryProjection: identity => store.historyTurn(identity),
    readHistoryTerminal: () => ({ ...run, terminalRevision: 1, payload: {
      completion: { ...history, status: completion.status, finalAnswer: completion.answer, completedAt },
      history,
    } }),
    persistHistory: service.persist.bind(service),
  });
  const queued = Promise.withResolvers();
  const actualWrite = store.recordHistory.bind(store);
  store.recordHistory = (task, turns, snapshot, ...args) => {
    const operation = actualWrite(task, turns, snapshot, ...args);
    if (snapshot?.historyOnly) queued.resolve();
    return operation;
  };
  let active, recovery;
  try {
    writer.exec("BEGIN IMMEDIATE");
    // Previously admitted provider history, not a new turn or a stale terminal.
    active = store.recordHistory(run, [{ id: run.turnId, prompt: "Recovered question", answer: "Partial response",
      active: true, completed: false, status: "inProgress", startedAt: history.startedAt,
      messages: [
        { role: "user", itemId: "root", clientUserMessageId: run.clientUserMessageId, text: "Recovered question" },
        { role: "user", itemId: "follow-up", clientUserMessageId: "follow-up-command", text: "An admitted follow-up" },
      ] }]);
    assert.equal(store.historyTurn(run), null);
    recovery = projector.restoreMissingHistoryTurn(run);
    await Promise.race([queued.promise, recovery.then(() => assert.fail("Recovery never reached the writer"))]);
    writer.exec("ROLLBACK");
    await Promise.all([active, recovery]);
    const exact = store.historyTurn(run);
    assert.equal(store.history(run).length, 1);
    assert.equal(exact?.completed, true);
    assert.equal(exact?.active, false);
    assert.equal(exact?.answer, completion.answer);
    assert.equal(exact?.completedAtRevision, 1);
    assert.deepEqual(exact.messages.filter(message => message.role === "user").map(message => message.clientUserMessageId),
      [run.clientUserMessageId, "follow-up-command"]);
    const recoveryOptions = { ...completion, historyOnly: true, missingTurnOnly: true, completedAt };
    const advanced = await service.persist(run, { ...recoveryOptions, terminalRevision: 2, answer: "Corrected final" });
    assert.equal(advanced.failed, undefined);
    const stale = await service.persist(run, { ...recoveryOptions, terminalRevision: 1, answer: "Stale retry" });
    assert.equal(stale.failed, undefined);
    assert.deepEqual(store.history(run).map(turn => [turn.id, turn.answer, turn.completedAtRevision]),
      [[run.turnId, "Corrected final", 2]]);
  } finally {
    if (writer.isTransaction) writer.exec("ROLLBACK");
    await Promise.allSettled([active, recovery]);
  }
});

test("prepare trace retains the revision wait and the failing history read under the original ID", async (t) => {
  const { store, service, traceStore, run, completion } = await sqliteHistoryFixture(t);
  const revision = Promise.withResolvers();
  const entered = Promise.withResolvers();
  service.terminalCommits = {
    getRevision: async () => {
      entered.resolve(performance.now());
      return revision.promise;
    },
  };
  let reads = 0;
  store.history = () => {
    reads += 1;
    throw new Error("fixture private history read failure");
  };
  const persist = service.persist(run, completion);
  const waitingSince = await entered.promise;
  await nextTurn();
  assert.equal(reads, 0);
  const waitedMs = performance.now() - waitingSince;
  revision.resolve(1);
  assert.equal((await persist).failed, true);
  assert.equal(reads, 1);
  assert.equal(store.historyTurn(run), null);
  const [span] = await traceStore.readCommandTimeline(run.clientUserMessageId);
  assert.equal(span.commandId, run.clientUserMessageId);
  assert.equal(span.stage, "terminal-history-phases");
  assert.equal(span.outcome, "failed");
  assert.ok(span.metadata.revisionLookupMs >= waitedMs);
  assert.equal(span.metadata.prepareFailedPhase, "historyReadMs");
  assert.ok(Number.isFinite(span.metadata.historyReadMs));
  assert.equal("historyMergeMs" in span.metadata, false);
  assert.equal("queueWaitMs" in span.metadata, false);
  assert.ok(!JSON.stringify(span).includes("fixture private"));
});

test("terminal trace persists the number of preceding writes at enqueue", async (t) => {
  const { store, writer, service, traceStore, run, completion } = await sqliteHistoryFixture(t);
  const recordHistory = store.recordHistory.bind(store);
  const enqueued = Promise.withResolvers();
  store.recordHistory = (...args) => {
    const pending = recordHistory(...args);
    enqueued.resolve();
    return pending;
  };
  writer.exec("BEGIN IMMEDIATE");
  const earlier = recordHistory({ ...run, threadId: "thread-earlier" }, [
    { id: "turn-earlier", answer: "Earlier answer", completed: true },
  ]);
  const persist = service.persist(run, completion);
  try {
    await Promise.race([enqueued.promise, persist.then(() => assert.fail("no history write was enqueued"))]);
    assert.equal(store.mutationDiagnostics().queued, 2);
    assert.equal(store.historyTurn(run), null);
    writer.exec("ROLLBACK");
    await earlier;
    assert.deepEqual(await persist, { absorbed: false, terminalRevision: 1 });
    assert.equal(store.historyTurn(run)?.answer, completion.answer);
    const traces = await traceStore.readCommandTimeline(run.clientUserMessageId);
    const span = traces.find((trace) => trace.stage === "terminal-history-phases");
    assert.equal(span.outcome, "succeeded");
    assert.equal(span.queueDepth, 1);
    assert.ok(span.metadata.queueWaitMs > 0);
  } finally {
    if (writer.isTransaction) writer.exec("ROLLBACK");
    await Promise.allSettled([earlier, persist]);
  }
});

test("a rolled-back history write reports failure without a commit or a success marker", async (t) => {
  const { store, writer, service, traceStore, run, completion } = await sqliteHistoryFixture(t);
  writer.exec(`
    CREATE TRIGGER reject_final BEFORE INSERT ON task_read_model_turns
    WHEN NEW.id = 'turn-final'
    BEGIN SELECT RAISE(ABORT, 'fixture write rejected'); END;
  `);
  const result = await service.persist(run, completion);
  assert.equal(result.failed, true);
  assert.match(result.error, /fixture write rejected/u);
  assert.equal(store.historyTurn(run), null);
  const traces = await traceStore.readCommandTimeline(run.clientUserMessageId);
  assert.deepEqual(traces.map((trace) => trace.stage), ["terminal-history-phases"]);
  const [span] = traces;
  assert.equal(span.commandId, run.clientUserMessageId);
  assert.equal(span.outcome, "failed");
  assert.equal(span.queueDepth, 0);
  assert.equal(span.metadata.attempts, 1);
  assert.ok(Number.isFinite(span.metadata.transactionMs));
  assert.equal("postCommitMs" in span.metadata, false);
  assert.ok(!JSON.stringify(span).includes(result.error));

  writer.exec("DROP TRIGGER reject_final");
  assert.deepEqual(await service.persist(run, completion), { absorbed: false, terminalRevision: 1 });
  assert.equal(store.historyTurn(run)?.answer, completion.answer);
});


test("a real SQLite lock on OpenCode history pulls forward the durable projection retry", async (t) => {
  const { store, writer, service, run, completion } = await sqliteHistoryFixture(t);
  const identity = { provider: "opencode", threadId: run.threadId, turnId: run.turnId };
  const nativeItemId = "msg_native_assistant";
  const opencodeRun = { ...run, ...identity, responseItemId: nativeItemId };
  const terminalStore = new ProviderTurnTerminalStore({ dataDir: run.projectRoot });
  const terminalCommits = new TerminalTurnCommitService({ store: terminalStore });
  const timers = new Map();
  let projected = 0;
  let telegram = 0;
  const delivery = new TurnEndDeliveryService({
    terminalCommits,
    taskRuns: { forEvent: () => null },
    persistHistory: (...args) => service.persist(...args),
    projectTurn: async () => { projected += 1; },
    finalizeRunDelivery: async () => { telegram += 1; },
    rememberLastMessage() {},
    rememberSeenTurn() {},
    saveState: async () => {},
    logger: { error() {} },
    setTimer(callback, delay) {
      const timer = { callback, delay };
      timers.set(timer, timer);
      return timer;
    },
    clearTimer: timer => timers.delete(timer),
    projectionRetryBaseMs: 25,
  });
  const fire = timer => {
    timers.delete(timer);
    return timer.callback();
  };
  t.after(() => delivery.stopProjectionRecovery());
  delivery.startProjectionRecovery();
  fire([...timers.values()][0]);
  await delivery.retryPendingProjections();
  assert.deepEqual([...timers.values()].map(timer => timer.delay), [30_000]);

  const listProjections = terminalCommits.pendingProjections.bind(terminalCommits);
  const listed = Promise.withResolvers();
  const releaseDrain = Promise.withResolvers();
  t.after(() => releaseDrain.resolve());
  terminalCommits.pendingProjections = async options => {
    const rows = await listProjections(options);
    listed.resolve();
    await releaseDrain.promise;
    return rows;
  };
  let titleAttempts = 0;
  terminalCommits.backfillReadyAnswerTitles = async () => {
    if (++titleAttempts <= 2) throw Object.assign(new Error("Fixture title lock"), { errcode: 5 });
  };
  const earlierDrain = delivery.retryPendingProjections({ recoverProjecting: true }).catch(error => error);
  await listed.promise;
  assert.equal(titleAttempts, 1);

  const { outbox } = await terminalCommits.commit({
    ...identity, projectRoot: run.projectRoot, status: completion.status, finalAnswer: completion.answer,
    completedAt: "2026-08-05T12:00:00.000Z",
  }, { run: opencodeRun });
  writer.exec("BEGIN IMMEDIATE");
  try {
    await assert.rejects(delivery.deliverOutbox(outbox, { projectionOnly: true }),
      /history projection failed: database is locked/u);
    assert.equal(store.historyTurn(identity), null);
  } finally {
    writer.exec("ROLLBACK");
  }

  assert.equal((await terminalCommits.get(identity)).terminalRevision, 1);
  assert.equal((await listProjections())[0]?.attempts, 1);
  assert.deepEqual([...timers.values()].map(timer => timer.delay), [25]);
  const retry = fire([...timers.values()][0]);
  await nextTurn();
  assert.equal(store.historyTurn(identity), null);
  assert.equal(titleAttempts, 2, "the fast wake also leaves title recovery runnable");
  assert.deepEqual([...timers.values()].map(timer => timer.delay), [30_000]);
  const titleRetry = fire([...timers.values()][0]);
  await nextTurn();
  assert.equal(titleAttempts, 3, "a second title failure must arm its own next attempt");
  assert.equal(store.historyTurn(identity), null);
  releaseDrain.resolve();
  await Promise.all([earlierDrain, retry, titleRetry]);

  const page = await store.readHistoryPage([identity], { limit: 10 });
  assert.equal(page.items.length, 1);
  const [turn] = page.items.map(item => item.turn);
  assert.equal(turn.id, identity.turnId);
  assert.equal(turn.completed, true);
  assert.deepEqual(turn.messages.filter(message => message.role === "agent")
    .map(message => [message.itemId, message.text]), [[nativeItemId, completion.answer]]);
  assert.equal((await terminalCommits.get(identity)).terminalRevision, 1);
  assert.deepEqual(await terminalCommits.pendingProjections(), []);
  assert.equal(projected, 1);
  assert.equal(telegram, 0);
});
