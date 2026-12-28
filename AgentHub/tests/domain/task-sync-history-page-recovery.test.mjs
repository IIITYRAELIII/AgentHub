import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { zstdCompressSync } from "node:zlib";
import { AsyncSqliteMutationQueue } from "../../src/infrastructure/persistence/async-sqlite-mutation-queue.mjs";
import { trackHistoryRecoverySource } from "../../src/infrastructure/persistence/history-recovery-checks.mjs";
import { JournalDatabase } from "../../src/infrastructure/persistence/journal-database.mjs";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { createDesktopHistoryProjection, createDesktopTaskHistoryFactory, mergeCachedTaskHistory } from "../../src/interfaces/desktop/desktop-task-history.mjs";
import { readCodexRolloutActivityOnCurrentThread } from "../../src/providers/codex/codex-rollout-activity.mjs";
import { readArchivedCodexInputInWorker } from "../../src/providers/codex/codex-rollout-activity-worker-client.mjs";
import { createCodexAssistantAttachmentImporter } from "../../src/providers/codex/codex-assistant-attachments.mjs";
import { createAttachmentStorageName } from "../../src/domain/attachment-files.mjs";
import { createHttpReadTiming } from "../../src/interfaces/web/http-read-timing.mjs";
import { mergeActiveTaskHistory, mergeCompletedTaskHistory } from "../../src/application/task-history.mjs";
import { ManagedRunHistoryService } from "../../src/application/managed-run-history-service.mjs";
import { TurnEndDeliveryService } from "../../src/application/turn-end-delivery-service.mjs";
import { CHAT_HISTORY_VISIBILITY } from "../../src/domain/history-page-visibility.mjs";
import { messageWithTaskReferences } from "../../src/domain/task-board-task.mjs";

const task = { provider: "codex", threadId: "old-page-thread", title: "Old history" };

test("upgrading leaves legacy results empty and new saves page seven links across Threads", async t => {
  const current = { ...task, threadId: "current-result-thread", streamId: "result-stream" };
  const outside = { ...task, threadId: "other-result-stream" };
  const marker = '[Отчёт](/D:/report.txt "hub-result")';
  const older = legacyTurn("old-result", "01");
  older.messages[2].text = "x".repeat(210_000) + "\n" + marker;
  const fallback = legacyTurn("answer-result", "04");
  fallback.messages.pop();
  fallback.answer = marker;
  const newest = legacyTurn("new-result", "05");
  newest.messages[2].text = Array.from({ length: 12 }, (_, index) =>
    `[Файл ${index}](/D:/report-${index}.txt "hub-result")`).join("\n");
  const userOnly = legacyTurn("user-marker", "06");
  userOnly.messages[0].text = marker;
  const unrelated = legacyTurn("other-stream-result", "07");
  unrelated.messages[2].text = marker;
  const noise = Array.from({ length: 60 }, (_, index) => ({
    ...legacyTurn(`ordinary-${index}`, "08"), startedAt: new Date(Date.UTC(2026, 8, 2, 0, index)).toISOString(),
    prompt: `Question ${index}`, messages: [],
  }));
  const f = await fixture(t, [[task, [older, ...noise]]], []);
  assert.equal(f.store.history(task).length, 50);
  assert.equal(f.store.historyTurn({ ...task, turnId: older.id }), null);
  await reopenLegacyResultDatabase(f);
  assert.deepEqual(f.store.chatResultPage([task]).links, []);
  const extra = { ...legacyTurn("ordinary-extra", "09"), startedAt: "2026-09-04T00:00:00.000Z" };
  await f.store.recordHistory(task, [older, ...noise, extra]);
  assert.deepEqual(f.store.chatResultPage([task]).links, [], "saving an unchanged legacy answer with new history does not import it");
  older.messages[2].text += "\n\nИсправленная версия";
  await f.store.recordHistory(task, [older, ...noise, extra]);
  await f.store.recordHistory(current, [fallback, newest, userOnly]);
  await f.store.recordHistory(outside, [unrelated]);
  assert.equal(f.store.historyTurn({ ...task, turnId: older.id }), null);
  const readTimes = [];
  const timing = { sync(stage, run) {
    const started = performance.now();
    const value = run();
    readTimes.push([stage, performance.now() - started]);
    return value;
  } };
  const service = createDesktopTaskHistoryFactory({
    selection: { activeProvider: () => current.provider, threadId: () => current.threadId, chatId: () => null },
    catalog: { entries: () => [current, task], threadsForStream: () => [
      task, { ...outside, detachedAtMs: 1 }, current,
    ] },
    historyReader: {
      readPage: () => assert.fail("Result pages cannot hydrate history"),
      readTurn: () => assert.fail("Result pages cannot recover a turn"),
      readResults: (references, before) => f.store.chatResultPage(references, before),
      indexedResultSource: createDesktopHistoryProjection({ taskSyncStore: f.store }).readIndexedResultSource,
    },
    runs: { forTask: () => null },
    historyMerger: { mergeActive() {}, mergeCompleted() {} },
    responseBudget: { fit: payload => payload },
  });
  const request = { provider: current.provider, threadId: current.threadId, streamId: "result-stream", limit: 30,
    resultSources: true, includeActive: false };
  const context = { historyTiming: { sync: timing.sync, async measure(stage, run) { return timing.sync(stage, run); } } };
  const latest = await service(request, context);
  assert.equal(latest.links.length, 7);
  assert.deepEqual(latest.links.map(link => link.markdown), newest.messages[2].text.split("\n").slice(5));
  const previous = await service({ ...request, before: latest.nextBefore }, context);
  assert.equal(previous.links.length, 7);
  assert.deepEqual(previous.links.map(link => link.turnId), ["old-result", "answer-result", ...Array(5).fill("new-result")]);
  assert.equal(previous.nextBefore, null);
  assert.deepEqual(previous.links[0], {
    provider: task.provider, threadId: task.threadId, turnId: older.id, itemId: older.messages[2].itemId,
    time: null, markdown: marker, attachments: [],
  });
  assert.deepEqual(readTimes.map(([stage]) => stage), ["history-result-index-read", "history-result-index-read"]);
  assert.deepEqual(f.store.chatResultPage([outside]).links.map(link => link.turnId), ["other-stream-result"]);
  await assert.rejects(() => service({ ...request, threadId: outside.threadId }), /Поток не найден/u);
  await f.reopen();
  assert.deepEqual((await service({ ...request, before: latest.nextBefore })).links, previous.links);
});

async function reopenLegacyResultDatabase(f) {
  f.store.close();
  const db = new DatabaseSync(f.options.databaseFile);
  try {
    db.exec(`
      DROP TABLE task_chat_result_links;
      UPDATE task_read_model_meta SET value = '14' WHERE key = 'schema_version';
      DELETE FROM task_read_model_meta WHERE key = 'backfill_task_message_search_version';
    `);
  } finally { db.close(); }
  await f.reopen();
}

test("result history excludes older journal links when the current answer has no link", async t => {
  const short = legacyTurn("revised-report", "01");
  short.messages.pop();
  short.answer = "Готово.";
  const exactLimit = legacyTurn("revised-long-report", "02");
  exactLimit.messages.pop();
  exactLimit.answer = "x".repeat(40_000);
  const turns = [short, exactLimit];
  const f = await fixture(t, [[task, turns]], []);
  const journal = new JournalDatabase(f.options.databaseFile);
  const oldLink = '\n\n[Старый файл](/D:/old.txt "hub-result")';
  try {
    await journal.upsertRecords(turns.map(turn => ({
      ...task, taskThreadId: task.threadId, turnId: turn.id, projectRoot: "D:/repo",
      status: "completed", startedAt: turn.startedAt, completedAt: turn.startedAt, body: turn.answer + oldLink,
    })));
  } finally {
    await journal.close();
  }
  await reopenLegacyResultDatabase(f);
  const db = new DatabaseSync(f.options.databaseFile, { readOnly: true });
  try {
    const rows = db.prepare(`
      SELECT source, message_text FROM task_message_search_documents
      WHERE turn_id = ? AND role = 'agent' ORDER BY source
    `);
    for (const turn of turns) {
      assert.deepEqual(rows.all(turn.id).map(row => [row.source, row.message_text]), [
        ["history", turn.answer], ["journal", turn.answer + oldLink],
      ]);
    }
  } finally {
    db.close();
  }
  const binding = { ...task, streamId: "result-stream" };
  const projection = createDesktopHistoryProjection({ taskSyncStore: f.store });
  const history = createDesktopTaskHistoryFactory({
    selection: { activeProvider: () => task.provider, threadId: () => task.threadId, chatId: () => null },
    catalog: { entries: () => [binding], threadsForStream: () => [binding] },
    historyReader: {
      readPage: (references, options) => f.store.readHistoryPage(references, options),
      indexedResultSource: projection.readIndexedResultSource,
      readResults: projection.readChatResultPage,
    },
    runs: { forTask: () => null },
    historyMerger: { mergeActive() {}, mergeCompleted() {} },
    responseBudget: { fit: payload => payload },
  });
  const params = { ...binding, includeActive: false };
  assert.deepEqual((await history(params)).items.map(turn => turn.answer), turns.map(turn => turn.answer));
  assert.deepEqual((await history({ ...params, resultSources: true })).links, []);
});

test("reopening a stored archive preserves a full result until its actual answer changes", async t => {
  const current = legacyTurn("archive-result");
  current.messages.pop();
  current.answer = "x".repeat(41_016) + '\n\n[Новый файл](/D:/new.txt "hub-result")';
  const f = await fixture(t, [[task, [current]]], []);
  const journal = new JournalDatabase(f.options.databaseFile);
  try {
    await journal.upsertRecords([{
      ...task, taskThreadId: task.threadId, turnId: current.id, projectRoot: "D:/repo",
      status: "completed", startedAt: current.startedAt, completedAt: current.startedAt, body: current.answer,
    }]);
  } finally {
    await journal.close();
  }
  const binding = { ...task, streamId: "result-stream" };
  const openHistory = () => {
    const projection = createDesktopHistoryProjection({ taskSyncStore: f.store });
    return createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => task.provider, threadId: () => task.threadId, chatId: () => null },
      catalog: { entries: () => [binding], threadsForStream: () => [binding] },
      historyReader: {
        readPage: projection.readHistoryPage, readTurn: projection.readExactHistoryTurn,
        indexedResultSource: projection.readIndexedResultSource,
        readResults: projection.readChatResultPage,
      },
      runs: { forTask: () => null },
      historyMerger: { mergeActive() {}, mergeCompleted() {} },
      responseBudget: { fit: payload => payload },
    });
  };
  await reopenLegacyResultDatabase(f);
  const params = { ...binding, includeActive: false };
  const repaired = await openHistory()(params);
  const cappedAnswer = current.answer.slice(0, 40_000);
  assert.equal(repaired.items[0].completedAt, current.startedAt, "the archive repair must run");
  assert.equal(repaired.items[0].answer, cappedAnswer);
  assert.deepEqual((await openHistory()({ ...params, resultSources: true })).links, []);
  current.answer += "\n\nИсправленная версия";
  await f.store.recordHistory(task, [current]);
  await f.reopen();
  const results = await openHistory()({ ...params, resultSources: true });
  assert.equal(results.links.length, 1);
  assert.equal(results.links[0].markdown, '[Новый файл](/D:/new.txt "hub-result")');
  const source = { turnId: current.id, itemId: `${current.id}:answer`, offset: 40_000,
    sha256: createHash("sha256").update(current.answer, "utf16le").digest("hex") };
  assert.equal((await openHistory()({ ...params, resultSource: source })).text, current.answer.slice(40_000));

  const updated = { ...current, answer: '[Исправленный файл](/D:/fixed.txt "hub-result")' };
  await f.store.recordHistory(task, [updated]);
  const updatedRevision = f.store.chatResultRevision(task);
  await f.store.recordHistory(task, [{ ...updated, prompt: "Изменённый вопрос" }]);
  assert.equal(f.store.chatResultRevision(task), updatedRevision);
  const updatedLinks = (await openHistory()({ ...params, resultSources: true })).links;
  assert.deepEqual(updatedLinks.map(link => link.markdown), [updated.answer]);
  await f.store.recordHistory(task, [{ ...current, answer: cappedAnswer }]);
  assert.ok(f.store.chatResultRevision(task) > updatedRevision);
  await f.reopen();
  assert.deepEqual((await openHistory()({ ...params, resultSources: true })).links, []);
  await assert.rejects(() => openHistory()({ ...params, resultSource: source }), /Исходный ответ изменился/u);
});

test("result pages keep canonical order for equal timestamps across saves and eviction", async t => {
  const ids = ["turn-z", "turn-y", "turn-x", "turn-d", "turn-c", "turn-b", "turn-a", "turn-k", "turn-v"];
  const marked = id => {
    const turn = legacyTurn(id);
    turn.messages[2].text = `[Result](/D:/${id}.txt "hub-result")`;
    return turn;
  };
  const f = await fixture(t, [[task, ids.map(marked)]], [], { historyLimit: 9 });
  const canonical = await f.store.readHistoryPage([task], { limit: 9, deferRecovery: true });
  assert.deepEqual(canonical.items.map(item => item.turn.id), ids);
  function checkPages(expected) {
    const first = f.store.chatResultPage([task]);
    const second = f.store.chatResultPage([task], first.nextBefore);
    assert.deepEqual(first.links.map(row => row.turnId), expected.slice(-7));
    assert.deepEqual(second.links.map(row => row.turnId), expected.slice(0, -7));
    assert.equal(second.nextBefore, null);
  }
  checkPages(ids);
  const next = [...ids.slice(4), "turn-aa"];
  await f.store.recordHistory(task, next.map(marked));
  assert.equal(f.store.historyTurn({ ...task, turnId: ids[0] }), null);
  checkPages([...ids, "turn-aa"]);
  await f.reopen();
  checkPages([...ids, "turn-aa"]);
});

test("undated results keep their canonical neighbors and leave the displayed time empty", async t => {
  const turns = [
    { id: "first", minute: "00" },
    { id: "undated-middle" },
    { id: "dated-without-result", minute: "40" },
    { id: "earlier-dated", minute: "20" },
    { id: "undated-tail" },
  ].map(({ id, minute }) => {
    const turn = legacyTurn(id, minute);
    if (minute === undefined) delete turn.startedAt;
    if (id !== "dated-without-result") turn.messages[2].text = `[Result](/D:/${id}.txt "hub-result")`;
    return turn;
  });
  const f = await fixture(t, [[task, turns]], []);
  const history = await f.store.readHistoryPage([task], { limit: 30, deferRecovery: true });
  const canonical = history.items.map(entry => entry.turn.id).filter(id => id !== "dated-without-result");
  assert.deepEqual(canonical, ["first", "earlier-dated", "undated-tail", "undated-middle"]);
  const links = f.store.chatResultPage([task]).links;
  assert.deepEqual(links.map(row => row.turnId), canonical);
  assert.deepEqual(links.filter(row => row.turnId.startsWith("undated")).map(row => row.time), [null, null]);
  await f.reopen();
  assert.deepEqual(f.store.chatResultPage([task]).links, links);
});

test("undated results follow the ordered Thread boundaries even when the anchor has no link", async t => {
  const [old, gap, anchor, current] = ["old", "gap", "anchor", "current"].map(threadId =>
    ({ ...task, threadId, streamId: "undated-with-empty-anchor" }));
  function turn(id, minute, result = true) {
    const value = legacyTurn(id, minute);
    if (minute === undefined) delete value.startedAt;
    if (result) value.messages[2].text = `[Result](/D:/${id}.txt "hub-result")`;
    return value;
  }
  const references = [old, gap, anchor, current];
  const f = await fixture(t, [
    [old, [turn("old-1", "01"), turn("old-2", "02"), turn("undated-end-of-old")]],
    [gap, [turn("undated-gap")]],
    [anchor, [turn("date-without-link", "40", false)]],
    [current, [turn("current-1", "20"), turn("current-2", "21"), turn("current-3", "22"),
      turn("current-4", "23"), turn("undated-tail")]],
  ], []);
  const history = await f.store.readHistoryPage(references, { limit: 30, deferRecovery: true });
  const expected = history.items.map(entry => entry.turn.id).filter(id => id !== "date-without-link");
  assert.deepEqual(expected, ["old-1", "old-2", "current-1", "current-2", "current-3", "current-4",
    "undated-tail", "undated-end-of-old", "undated-gap"]);
  const newest = f.store.chatResultPage(references);
  const older = f.store.chatResultPage(references, newest.nextBefore);
  assert.deepEqual(newest.links.map(link => link.turnId), expected.slice(-7));
  assert.deepEqual(older.links.map(link => link.turnId), expected.slice(0, -7));
  assert.deepEqual(newest.links.filter(link => link.turnId.startsWith("undated")).map(link => link.time), [null, null, null]);
  assert.equal(older.nextBefore, null);
  await f.reopen();
  assert.deepEqual(f.store.chatResultPage(references), newest);
});

test("the results cursor resumes within a Thread's undated tail when its anchor ties across Threads", async t => {
  const first = { ...task, threadId: "first-dated" };
  const last = { ...task, threadId: "last-dated" };
  const marked = (id, dated) => {
    const turn = legacyTurn(id);
    if (!dated) delete turn.startedAt;
    turn.messages[2].text = `[Result](/D:/${id}.txt "hub-result")`;
    return turn;
  };
  const ids = Array.from({ length: 10 }, (_, index) => `undated-${index}`);
  const references = [first, task, last];
  const f = await fixture(t, [
    [first, [marked("previous", true)]],
    [task, [marked("same-thread", true), ...ids.map(id => marked(id, false))]],
    [last, [marked("next", true)]],
  ], []);
  const canonical = await f.store.readHistoryPage(references, { limit: 30, deferRecovery: true });
  const expected = ["previous", "same-thread", ...ids, "next"];
  assert.deepEqual(canonical.items.map(item => item.turn.id), expected);
  const newest = f.store.chatResultPage(references);
  const older = f.store.chatResultPage(references, newest.nextBefore);
  assert.deepEqual(newest.links.map(link => link.turnId), expected.slice(-7));
  assert.deepEqual(older.links.map(link => link.turnId), expected.slice(0, -7));
  assert.equal(older.nextBefore, null);
});

test("the results keep dated anchors after eviction and update them on authoritative saves", async t => {
  function marked(id, minute) {
    const turn = legacyTurn(id, minute);
    if (minute === undefined) delete turn.startedAt;
    turn.messages[2].text = `[Result](/D:/${id}.txt "hub-result")`;
    return turn;
  }
  const first = marked("first-dated", "10");
  const last = marked("last-dated", "20");
  const tail = Array.from({ length: 8 }, (_, index) => marked(`undated-${index}`));
  const f = await fixture(t, [[task, [first, last, ...tail]]], [], { historyLimit: 3 });
  assert.equal(f.store.historyTurn({ ...task, turnId: first.id }), null);
  assert.equal(f.store.historyTurn({ ...task, turnId: last.id }), null);
  const firstPage = () => f.store.chatResultPage([task]).links.map(link => link.turnId);
  assert.deepEqual(firstPage(), tail.slice(-7).map(turn => turn.id));
  const correctedFirst = marked(first.id, "30");
  await f.store.recordHistory(task, [correctedFirst, ...tail]);
  // Updating the first anchor must not replace the later anchor's date.
  assert.deepEqual(firstPage(), [...tail.slice(-6).map(turn => turn.id), first.id]);
  await f.store.recordHistory(task, [correctedFirst, marked(last.id), ...tail]);
  // The explicitly cleared last date falls back to the corrected first date.
  assert.deepEqual(firstPage(), tail.slice(-7).map(turn => turn.id));
  await f.reopen();
  assert.deepEqual(firstPage(), tail.slice(-7).map(turn => turn.id));
});

function legacyTurn(id, minute = "00") {
  return {
    id,
    prompt: "Повторённое сообщение",
    answer: "Ответ",
    status: "completed",
    completed: true,
    active: false,
    startedAt: `2026-09-01T12:${minute}:00.000Z`,
    messages: [
      { role: "user", itemId: `${id}:rollout-user:0`, text: "Повторённое сообщение" },
      { role: "user", itemId: `${id}:rollout-user:0`, text: "Повторённое сообщение" },
      { role: "agent", itemId: `${id}:final`, text: "Ответ" },
    ],
  };
}

async function fixture(t, histories, terminals, { recent = false, ...storeOptions } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-history-page-recovery-"));
  const options = {
    filePath: path.join(directory, "task-sync.json"),
    databaseFile: path.join(directory, "journal.sqlite"),
    terminalDatabaseFile: path.join(directory, "runtime.sqlite"),
    messageCommandDatabaseFile: path.join(directory, "message-command-ledger.sqlite"),
    ...storeOptions,
  };
  let store = new LocalTaskSyncStore(options);
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await store.load();
  for (const [reference, turns] of histories) await store.recordHistory(reference, turns);
  await store.close();

  const terminalDb = new DatabaseSync(options.terminalDatabaseFile);
  const ledgerDb = new DatabaseSync(options.messageCommandDatabaseFile);
  try {
    terminalDb.exec(`
      CREATE TABLE provider_turn_terminals (
        provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        payload_json TEXT NOT NULL, payload_bytes INTEGER NOT NULL, committed_at TEXT NOT NULL,
        PRIMARY KEY (provider, thread_id, turn_id)
      ) WITHOUT ROWID;
      CREATE INDEX provider_turn_terminals_recovery_idx
        ON provider_turn_terminals(committed_at DESC, provider, thread_id, turn_id, payload_bytes);
    `);
    ledgerDb.exec(`
      CREATE TABLE message_commands (
        client_user_message_id TEXT PRIMARY KEY, state TEXT NOT NULL,
        item_json TEXT, receipt_json TEXT, result_json TEXT
      ) WITHOUT ROWID;
    `);
    const insertTerminal = terminalDb.prepare("INSERT INTO provider_turn_terminals VALUES (?, ?, ?, ?, ?, ?)");
    const insertLedger = ledgerDb.prepare("INSERT INTO message_commands VALUES (?, ?, ?, ?, ?)");
    for (const terminal of terminals) {
      const { reference = task, turnId, users, invalid, padding = "" } = terminal;
      const runId = `run-${turnId}`;
      const payload = JSON.stringify({
        history: {
          id: runId, provider: reference.provider, threadId: reference.threadId,
          turnId, promptPreview: "Канонический вопрос", userMessages: users,
          ...(terminal.rootClientUserMessageId ? { clientUserMessageId: terminal.rootClientUserMessageId } : {}),
          ...(terminal.rootAttachments ? { messageAttachments: terminal.rootAttachments } : {}),
        },
        padding,
      });
      insertTerminal.run(reference.provider, reference.threadId, turnId, payload,
        Buffer.byteLength(payload), "2026-09-01T13:00:00.000Z");
      for (const user of users) {
        if (!user.clientUserMessageId || invalid === "missing") continue;
        const exact = {
          provider: reference.provider, threadId: reference.threadId, turnId, runId,
          clientUserMessageId: user.clientUserMessageId,
        };
        const result = invalid === "conflict" ? { ...exact, runId: "another-run" } : exact;
        const attachments = terminal.attachmentsByCommand?.[user.clientUserMessageId];
        insertLedger.run(user.clientUserMessageId, terminal.commandState ?? "completed", JSON.stringify(exact),
          JSON.stringify({ ...exact, result: { ...result,
            ...(attachments ? { attachments } : {}) } }), JSON.stringify(result));
      }
    }
    // The requested turn is older than the bounded startup recovery window.
    for (let index = 0; !recent && index < 201; index += 1) {
      insertTerminal.run("codex", "unrelated-new-thread", `new-${index}`, "{}", 2,
        "2026-09-09T00:00:00.000Z");
    }
  } finally {
    terminalDb.close();
    ledgerDb.close();
  }
  store = new LocalTaskSyncStore(options);
  await store.load();
  return {
    get store() { return store; },
    options,
    async reopen() {
      await store.close();
      store = new LocalTaskSyncStore(options);
      await store.load();
      return store;
    },
  };
}

test("startup preserves restored files on the exact failed command and respects an explicit receipt list", async (t) => {
  const file = (id) => ({ id, name: id, type: "image/png" });
  const user = { role: "user", itemId: "original-user", clientUserMessageId: "original-command", text: "Screenshot" };
  const accepted = { ...user, itemId: "accepted-user", clientUserMessageId: "accepted-command" };
  const failedTurn = { ...legacyTurn("retained-image"), status: "failed", messages: [user, { role: "agent", text: "Final" }] };
  const acceptedTurn = { ...legacyTurn("receipt-image"), messages: [accepted, { role: "agent", text: "Final" }] };
  const f = await fixture(t, [[task, [failedTurn, acceptedTurn]]], [
    { turnId: failedTurn.id, users: [user], commandState: "failed" },
    { turnId: acceptedTurn.id, users: [accepted], attachmentsByCommand: { [accepted.clientUserMessageId]: [] } },
  ], { recent: true });
  const receiptRows = () => {
    const db = new DatabaseSync(f.options.messageCommandDatabaseFile, { readOnly: true });
    try { return db.prepare("SELECT * FROM message_commands ORDER BY client_user_message_id").all(); }
    finally { db.close(); }
  };
  const initialReceipts = receiptRows();
  const retainedFile = file("original.png");
  const observed = (turn) => ({ ...turn, messages: [{ ...turn.messages[0], attachments: [retainedFile] }, turn.messages[1]] });
  await f.store.recordHistory(task, [observed(failedTurn), observed(acceptedTurn)]);
  const verify = () => {
    const turns = f.store.history(task);
    const failed = turns.find((turn) => turn.id === failedTurn.id);
    const retainedAccepted = turns.find((turn) => turn.id === acceptedTurn.id);
    assert.equal(failed.userMessageAuthority, "terminal-ledger");
    assert.equal(failed.status, "failed");
    assert.equal(failed.messages[0].itemId, user.itemId);
    assert.deepEqual(failed.messages[0].attachments, [retainedFile]);
    assert.deepEqual(retainedAccepted.messages[0].attachments, []);
  };
  verify();
  await f.reopen();
  verify();
  assert.deepEqual(receiptRows(), initialReceipts);
});

for (const retainedFileCount of [0, 1]) test(`opening an exact archived Codex turn restores input from ${retainedFileCount} retained files`, async (t) => {
  const binding = { ...task, streamId: "archive-stream" };
  const user = { role: "user", itemId: "original-item", clientUserMessageId: "archived-command", text: "A screenshot" };
  const protectedUser = { ...user, itemId: "protected-item", clientUserMessageId: "protected-command" };
  const turn = { ...legacyTurn("archive-turn"), status: "failed", messages: [user, protectedUser] };
  const latest = legacyTurn("latest", "01");
  const f = await fixture(t, [[binding, [turn, latest]]], [
    { reference: binding, turnId: turn.id, users: [user, protectedUser], commandState: "failed",
      attachmentsByCommand: { [protectedUser.clientUserMessageId]: [] } },
  ], { recent: true });
  const directory = path.dirname(f.options.filePath);
  const filename = createAttachmentStorageName("screenshot.png", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  const attachment = path.join(directory, filename);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQ0AAAAASUVORK5CYII=", "base64");
  await writeFile(attachment, png);
  const secondFilename = createAttachmentStorageName("second.png", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  const secondAttachment = path.join(directory, secondFilename);
  await writeFile(secondAttachment, png);
  if (retainedFileCount) {
    await f.store.recordHistory(binding, [{ ...turn, messages: [
      { ...user, attachments: [{ id: filename, name: "screenshot.png", type: "image/png" }] },
      protectedUser,
    ] }, latest]);
  }
  const archive = path.join(directory, "rollout.jsonl.zst");
  const event = (type, extra = {}) => ({ type: "event_msg", payload: { type, turn_id: turn.id, ...extra } });
  const entries = [
    { type: "session_meta", payload: { id: binding.threadId } }, event("task_started"),
    ...[user, protectedUser].map((message) => event("item_completed", { item: {
      type: "UserMessage", client_id: message.clientUserMessageId,
      content: [attachment, secondAttachment].map((file) => ({ type: "local_image", path: file })),
    } })),
    event("turn_aborted"),
  ];
  const source = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  const bytes = Buffer.from(source);
  await writeFile(archive, Buffer.concat([zstdCompressSync(bytes.subarray(0, 20)), zstdCompressSync(bytes.subarray(20))]));
  const importAttachments = createCodexAssistantAttachmentImporter({ attachmentRoot: directory, temporaryRoot: directory, generatedImageRoot: directory });
  const readReceipts = () => {
    const db = new DatabaseSync(f.options.messageCommandDatabaseFile, { readOnly: true });
    try { return db.prepare("SELECT * FROM message_commands ORDER BY client_user_message_id").all(); }
    finally { db.close(); }
  };
  const initialReceipts = readReceipts();
  let archiveReads = 0;
  const reader = createDesktopHistoryProjection({
    taskSyncStore: f.store,
    async readArchivedInputAttachments(identity) {
      archiveReads += 1;
      assert.deepEqual(identity.clientUserMessageIds, [user.clientUserMessageId]);
      const users = await readArchivedCodexInputInWorker(archive, identity);
      return Promise.all(users.map(async (message) => ({ ...message, role: "user",
        attachments: await importAttachments(message.attachmentSources) })));
    },
  });
  const factory = createDesktopTaskHistoryFactory({
    selection: { activeProvider: () => "codex", threadId: () => binding.threadId, chatId: () => 42 },
    catalog: { entries: () => [binding], threadsForStream: () => [binding] },
    runs: { forTask: () => null },
    historyReader: { readPage: reader.readHistoryPage, readTurn: reader.readExactHistoryTurn },
    responseBudget: { fit: (payload) => payload },
  });
  const request = { ...binding, refreshSource: false, focusTurnId: turn.id };
  const before = f.store.historyTurn({ ...binding, turnId: turn.id });
  const beforeIds = retainedFileCount ? [filename] : [];
  const expectedIds = [filename, secondFilename];
  const attachmentIds = (message) => message.attachments.map((file) => file.id);
  assert.deepEqual(before.messages.map(attachmentIds), [beforeIds, []]);
  await factory({ ...request, focusTurnId: undefined, limit: 1 });
  assert.equal(archiveReads, 0);
  const after = await factory({ ...request, limit: 1 });
  assert.equal(after.focusedItem.id, turn.id);
  assert.deepEqual({
    archiveReads,
    ids: attachmentIds(after.focusedItem.messages[0]),
  }, { archiveReads: 1, ids: expectedIds });
  assert.deepEqual(after.focusedItem.messages[1].attachments, []);
  const onPage = await factory({ ...request, limit: 3 });
  assert.deepEqual(onPage.items.find((item) => item.id === turn.id).messages.map(attachmentIds), [expectedIds, []]);
  assert.equal(archiveReads, 1);
  await f.reopen();
  const durable = f.store.historyTurn({ ...binding, turnId: turn.id });
  assert.equal(durable.status, "failed");
  assert.equal(durable.messages[0].itemId, user.itemId);
  assert.equal(durable.messages[0].clientUserMessageId, user.clientUserMessageId);
  assert.deepEqual(durable.messages.map(attachmentIds), [expectedIds, []]);
  assert.deepEqual(readReceipts(), initialReceipts);
});

test("reopening a retained terminal retires only the Codex echo proven by the rollout", async (t) => {
  const turn = legacyTurn("retained-rollout");
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-retained-rollout-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const rollout = path.join(directory, "rollout.jsonl");
  const clientUserMessageId = "retained-command";
  const itemId = "reused-native-id";
  const text = "An independent submission can have the same text.";
  let ordinal = 2572;
  const record = (type, payload) => JSON.stringify({ ordinal: ordinal++, type, payload }) + "\n";
  const event = (type, fields = {}) => record("event_msg", { type, thread_id: task.threadId, turn_id: turn.id, ...fields });
  const user = () => record("response_item", { type: "message", role: "user", id: itemId,
    internal_chat_message_metadata_passthrough: { turn_id: turn.id },
    content: [{ type: "input_text", text }] });
  const readRollout = () => readCodexRolloutActivityOnCurrentThread(rollout, {
    freshnessMs: Infinity, includeHistoricalImages: false, exactTerminalTurnId: turn.id,
  });
  const first = record("session_meta", { id: task.threadId }) + event("task_started")
    + user() + event("item_completed", { item: { type: "CommandExecution", id: "action", status: "completed" } });
  await writeFile(rollout, first);
  const [unkeyed] = (await readRollout()).userMessages[turn.id];
  assert.ok(unkeyed.sourceOccurrenceId);
  await writeFile(rollout, first + event("item_completed", {
    item: { type: "UserMessage", id: "provider-command", client_id: clientUserMessageId,
      content: [{ type: "text", text }] },
  }) + user() + event("task_complete", { last_agent_message: "Ответ" }));
  const [matched, independent] = (await readRollout()).userMessages[turn.id];
  assert.equal(matched.clientUserMessageId, clientUserMessageId);
  assert.equal(matched.sourceOccurrenceId, unkeyed.sourceOccurrenceId);
  assert.notEqual(independent.sourceOccurrenceId, unkeyed.sourceOccurrenceId);
  assert.equal(independent.itemId, unkeyed.itemId);
  const managed = { role: "user", itemId: clientUserMessageId, clientUserMessageId, text };
  const users = [managed, unkeyed, independent];
  turn.messages = [...users, turn.messages.at(-1)];
  let readCount = 0;
  let observed = null;
  const retained = await fixture(t, [[task, [turn]]], [{ turnId: turn.id, users }], {
    async readCodexRolloutUsers({ provider, threadId, turnId }) {
      assert.deepEqual({ provider, threadId, turnId }, {
        provider: task.provider, threadId: task.threadId, turnId: turn.id,
      });
      if (!observed) return null;
      readCount += 1;
      return observed;
    },
  });
  const historyUsers = (value) => value.messages.filter(message => message.role === "user");
  const before = await retained.store.readHistoryPage([task]);
  assert.equal(historyUsers(before.items[0].turn).length, 3);
  assert.equal(before.items[0].turn.userMessageAuthority, "terminal-ledger");
  await retained.reopen();
  const identity = { provider: task.provider, threadId: task.threadId, turnId: turn.id, requireUnique: true };
  const readExact = () => createDesktopHistoryProjection({ taskSyncStore: retained.store })
    .readExactHistoryTurn(identity);
  observed = [matched, { ...matched, clientUserMessageId: "another-command" }, independent];
  assert.equal(historyUsers(await readExact()).length, 3);
  assert.equal(historyUsers(await readExact()).length, 3);
  assert.equal(readCount, 1);
  await retained.reopen();
  observed = (await readRollout()).userMessages[turn.id];
  const ledger = new DatabaseSync(retained.options.messageCommandDatabaseFile);
  const changeLedgerState = (state) => ledger.prepare(
    "UPDATE message_commands SET state = ? WHERE client_user_message_id = ?",
  ).run(state, clientUserMessageId);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    changeLedgerState("pending");
    const writesBefore = retained.store.mutationDiagnostics().completed;
    const concurrent = await Promise.all([readExact(), readExact()]);
    assert.ok(concurrent.every(value => historyUsers(value).length === 3));
    assert.equal(historyUsers(await readExact()).length, 3);
    assert.equal(readCount, 2);
    assert.equal(retained.store.mutationDiagnostics().completed - writesBefore, 1);
    changeLedgerState("completed");
    t.mock.timers.tick(60_001);
  } finally {
    ledger.close();
  }
  const locker = new DatabaseSync(retained.options.databaseFile);
  try {
    locker.exec("BEGIN IMMEDIATE");
    assert.equal(historyUsers(await readExact()).length, 3);
    assert.equal(readCount, 3);
  } finally {
    locker.exec("ROLLBACK");
    locker.close();
  }
  const repaired = historyUsers(await readExact());
  t.mock.timers.reset();
  assert.equal(repaired.length, 2);
  assert.deepEqual(repaired.map(message => message.sourceOccurrenceId), [
    matched.sourceOccurrenceId, independent.sourceOccurrenceId,
  ]);
  assert.equal(repaired[0].clientUserMessageId, clientUserMessageId);
  assert.equal(repaired[0].itemId, clientUserMessageId);
  assert.equal(readCount, 4);
  const startup = new DatabaseSync(retained.options.terminalDatabaseFile);
  try {
    startup.prepare("UPDATE provider_turn_terminals SET committed_at = ? WHERE turn_id = ?")
      .run("2026-09-10T00:00:00.000Z", turn.id);
  } finally {
    startup.close();
  }
  await retained.reopen();
  const after = await retained.store.readHistoryPage([task]);
  assert.deepEqual(historyUsers(after.items[0].turn), repaired);
  assert.equal(readCount, 4);
  const runtime = new DatabaseSync(retained.options.terminalDatabaseFile, { readOnly: true });
  try {
    const original = JSON.parse(runtime.prepare(
      "SELECT payload_json FROM provider_turn_terminals WHERE thread_id = ? AND turn_id = ?",
    ).get(task.threadId, turn.id).payload_json);
    assert.deepEqual(original.history.userMessages, users);
  } finally {
    runtime.close();
  }
});

test("a full chat window does not replay older completed turns it would immediately evict", async (t) => {
  const prior = legacyTurn("outside", "03");
  const inWindow = legacyTurn("gap", "05");
  // A backdated retained turn must not move the writer's positional boundary.
  const history = [legacyTurn("first", "04"), legacyTurn("backdated", "01")];
  const { store, options } = await fixture(t, [[task, history]], [
    { turnId: prior.id, users: [] }, { turnId: inWindow.id, users: [] },
  ], { historyLimit: 2 });
  const journal = new JournalDatabase(options.databaseFile);
  try {
    await journal.upsertRecords([prior, inWindow].map(turn => ({
      ...task, turnId: turn.id, taskThreadId: task.threadId, status: "completed",
      startedAt: turn.startedAt, completedAt: turn.startedAt, prompt: turn.prompt, body: turn.answer,
    })));
  } finally {
    await journal.close();
  }
  const measured = [];
  const timing = { worker: stage => sample => measured.push({ stage, ...sample }) };
  const find = () => store.missingRecentHistoryTurns([task], { maximumPayloadBytes: 1024 * 1024, timing });
  assert.deepEqual((await find()).map(candidate => candidate.turnId), [inWindow.id]);
  assert.equal(store.historyTurn({ ...task, turnId: prior.id }), null);
  assert.deepEqual((await find()).map(candidate => candidate.turnId), [inWindow.id]);
  assert.equal(measured.length, 2);
  assert.ok(measured.every(sample => sample.stage === "history-missing-turn-candidates-worker"
    && sample.outcome === "succeeded" && sample.finishedAtMs >= sample.startedAtMs));
});

test("negative history checks survive restart and invalidate only changed threads", async t => {
  const other = { ...task, threadId: "second" };
  let terminal, journal;
  t.after(async () => {
    terminal?.close();
    await journal?.close();
  });
  const f = await fixture(t, [], []);
  terminal = new DatabaseSync(f.options.terminalDatabaseFile);
  trackHistoryRecoverySource(terminal, "provider_turn_terminals");
  journal = new JournalDatabase(f.options.databaseFile);
  const gap = legacyTurn("late");
  const record = ref => ({ ...ref, turnId: gap.id, taskThreadId: ref.threadId,
    status: "completed", startedAt: gap.startedAt, completedAt: gap.startedAt,
    prompt: gap.prompt, body: gap.answer });
  await journal.upsertRecords([record(task)]);
  const skipped = [];
  const timing = { worker: () => sample => skipped.push(sample.skipped) };
  const find = (maximumPayloadBytes = 1024) =>
    f.store.missingRecentHistoryTurns([task, other], { maximumPayloadBytes, timing });
  assert.deepEqual(await find(), []);
  assert.deepEqual(await find(), []);
  await f.reopen();
  assert.deepEqual(await find(), []);
  await journal.upsertRecords([record(other)]);
  assert.deepEqual(await find(), []);
  assert.deepEqual(skipped, [0, 2, 2, 1]);
  terminal.prepare("INSERT INTO provider_turn_terminals VALUES (?,?,?,?,?,?)")
    .run(task.provider, task.threadId, gap.id, "{}", 2, gap.startedAt);
  const expected = [{ provider: task.provider, threadId: task.threadId, turnId: gap.id }];
  assert.deepEqual(await find(), expected);
  assert.deepEqual(await find(), expected);
  assert.deepEqual(await find(1), []);
  assert.deepEqual(await find(), expected);
  await f.store.recordHistory(task, [gap]);
  assert.deepEqual(await find(), []);
  assert.deepEqual(await find(), []);
  assert.deepEqual(skipped.slice(4), [1, 1, 0, 0, 1, 2]);
});

test("a cold first page is independent of another history recovery lookup", async () => {
  const discovery = Promise.withResolvers();
  const started = Promise.withResolvers();
  const replayed = [];
  const references = [task];
  const committed = { items: [{ turn: { id: "retained" } }] };
  const candidate = { ...task, turnId: "missing" };
  let lookups = 0;
  const projection = createDesktopHistoryProjection({
    taskSyncStore: {
      readHistoryPage: async () => committed,
      missingRecentHistoryTurns: async () => {
        lookups++;
        started.resolve();
        return discovery.promise;
      },
    },
    turnEndDelivery: { async restoreMissingHistoryTurn(identity) { replayed.push(identity); } },
  });
  const refresh = projection.readHistoryPage(references);
  try {
    await started.promise;
    const anotherRefresh = projection.readHistoryPage(references);
    assert.equal(await projection.readHistoryPage(references, { deferRecovery: true }), committed);
    assert.equal(lookups, 1);
    discovery.resolve([candidate]);
    assert.equal((await refresh).recoveryDeferred, true);
    assert.equal((await anotherRefresh).recoveryDeferred, true);
    assert.equal(await projection.waitForHistoryRecovery(references), false);
    assert.deepEqual(replayed, [candidate]);
  } finally {
    discovery.resolve([]);
    await refresh;
  }
});

test("closing the store discards a queued recovery response and prevents replay", async t => {
  const missing = legacyTurn("close-gap");
  const { store, options } = await fixture(t, [], [{ turnId: missing.id, users: [] }]);
  const journal = new JournalDatabase(options.databaseFile);
  try {
    await journal.upsertRecords([{
      ...task, turnId: missing.id, taskThreadId: task.threadId, status: "completed",
      startedAt: missing.startedAt, completedAt: missing.startedAt, prompt: missing.prompt, body: missing.answer,
    }]);
  } finally {
    await journal.close();
  }
  const find = () => store.missingRecentHistoryTurns([task], { maximumPayloadBytes: 1024 * 1024 });
  assert.deepEqual((await find()).map(candidate => candidate.turnId), [missing.id]);
  const replayed = [];
  const projection = createDesktopHistoryProjection({
    taskSyncStore: store,
    turnEndDelivery: { async restoreMissingHistoryTurn(identity) { replayed.push(identity); } },
  });
  let closing;
  const emit = Worker.prototype.emit;
  const receive = t.mock.method(Worker.prototype, "emit", function(event, ...args) {
    if (event === "message" && args[0]?.candidates?.[0]?.turnId === missing.id) closing = store.close();
    return emit.call(this, event, ...args);
  });
  const closed = { code: "ERR_TASK_HISTORY_RECOVERY_READER_CLOSED" };
  await assert.rejects(projection.readHistoryPage([task]), closed);
  assert.ok(closing);
  assert.throws(find, closed);
  assert.equal(await projection.waitForHistoryRecovery([task]), false);
  assert.deepEqual(replayed, []);
  await closing;
  receive.mock.restore();

  await store.load();
  assert.deepEqual((await find()).map(candidate => candidate.turnId), [missing.id]);
  const timing = {
    sync: (_, operation) => operation(),
    measure: (_, operation) => operation(),
    worker: () => () => { closing = store.close(); },
  };
  // Closing after the promise resolves still prevents its waiting page from starting replay.
  await assert.rejects(projection.readHistoryPage([task], { timing }), closed);
  await closing;
  assert.deepEqual(replayed, []);
});

test("reopening during replay recovers the remaining history in the new page batch", async t => {
  const first = legacyTurn("reload-first", "02");
  const second = legacyTurn("reload-second", "01");
  const { store, options } = await fixture(t, [], [first, second].map(turn => ({ turnId: turn.id, users: [] })));
  const journal = new JournalDatabase(options.databaseFile);
  try {
    await journal.upsertRecords([first, second].map(turn => ({
      ...task, turnId: turn.id, taskThreadId: task.threadId, status: "completed",
      startedAt: turn.startedAt, completedAt: turn.startedAt, prompt: turn.prompt, body: turn.answer,
    })));
  } finally {
    await journal.close();
  }
  const firstEntered = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const replayed = [];
  const projection = createDesktopHistoryProjection({
    taskSyncStore: store,
    turnEndDelivery: { async restoreMissingHistoryTurn({ turnId }) {
      replayed.push(turnId);
      if (turnId === first.id) {
        firstEntered.resolve();
        await releaseFirst.promise;
      }
      const history = turnId === first.id ? [first] : [second, first];
      await store.recordHistory(task, history);
    } },
  });
  try {
    assert.equal((await projection.readHistoryPage([task])).recoveryDeferred, true);
    await firstEntered.promise;
    await store.close();
    await store.load();
    assert.equal((await projection.readHistoryPage([task])).recoveryDeferred, true);
    const pending = projection.waitForHistoryRecovery([task]);
    releaseFirst.resolve();
    assert.equal(await pending, false);
    const readback = await projection.readHistoryPage([task], { recoveryReadback: true });
    assert.deepEqual(replayed, [first.id, second.id]);
    assert.deepEqual(readback.items.map(({ turn }) => turn.id), [second.id, first.id]);
  } finally {
    releaseFirst.resolve();
    await projection.waitForHistoryRecovery([task]);
  }
});

test("cold read returns before exact terminal identity recovery enters the writer", async (t) => {
  const turn = legacyTurn("unrepaired");
  const users = [{ itemId: "exact-user", role: "user", text: "Canonical question", clientUserMessageId: "exact-user" }];
  const { store } = await fixture(t, [[task, [turn]]], [{ turnId: turn.id, users }]);
  const stages = [];
  const timing = {
    sync: (stage, operation) => { stages.push(stage); return operation(); },
    measure: async (stage, operation) => { stages.push(stage); return operation(); },
    sqliteMutation: stage => () => stages.push(stage),
  };
  const cold = await store.readHistoryPage([task], { ...CHAT_HISTORY_VISIBILITY, timing, deferRecovery: true });
  assert.equal(cold.recoveryDeferred, true);
  assert.ok(cold.items[0].turn.messages.every(message => message.clientUserMessageId !== "exact-user"));
  assert.ok(stages.includes("history-sqlite-page"));
  assert.ok(!stages.includes("history-terminal-identity-repair-sqlite"));
  const settled = await store.readHistoryPage([task], { ...CHAT_HISTORY_VISIBILITY, timing });
  assert.equal(settled.recoveryDeferred, undefined);
  assert.ok(settled.items[0].turn.messages.some(message => message.clientUserMessageId === "exact-user"));
  assert.ok(stages.includes("history-terminal-identity-repair-sqlite"));
});

test("the open chat replays and repairs ahead of independent queued terminal retries", { timeout: 15_000 }, async (t) => {
  const releaseFirst = Promise.withResolvers();
  let journal, background;
  t.after(async () => {
    releaseFirst.resolve();
    await background?.catch(() => {});
    await journal?.close();
  });
  const retained = legacyTurn("retained", "05");
  const missing = legacyTurn("missing", "04");
  const users = [{ role: "user", itemId: "repaired-user", clientUserMessageId: "repaired-user", text: "Exact input" }];
  const { store, options } = await fixture(t, [[task, [retained]]], [
    { turnId: retained.id, users }, { turnId: missing.id, users: [] },
  ], { writeHistoryInWorker: true });
  journal = new JournalDatabase(options.databaseFile);
  const terminal = (reference, turnId, startedAt) => {
    const completion = { ...reference, turnId, startedAt, status: "completed",
      completedAt: new Date(Date.parse(startedAt) + 2000).toISOString(), finalAnswer: `Final ${turnId}` };
    return { ...completion, terminalRevision: 1, state: "pending", attempts: 2, payload: {
      completion, history: { ...completion, clientUserMessageId: `original-${turnId}`, promptPreview: "Synthetic input" },
    } };
  };
  const replay = terminal(task, missing.id, missing.startedAt);
  await journal.upsertRecords([{ ...replay.payload.completion, taskThreadId: replay.threadId, body: replay.finalAnswer }]);
  const pending = Array.from({ length: 16 }, (_, i) => terminal({
    provider: i % 2 ? "opencode" : "codex", threadId: `retry-thread-${i}`, title: "Background",
  }, `retry-${i}`, "2026-08-20T12:00:00.000Z"));
  const acknowledged = [];
  const spans = [];
  const managed = new ManagedRunHistoryService({
    taskSyncStore: store, mergeActiveHistory: mergeActiveTaskHistory, nowMs: Date.now, nowIso: () => new Date().toISOString(),
    commandTrace: { recordBestEffort: span => spans.push(span) },
  });
  const delivery = new TurnEndDeliveryService({
    notifications: { values: () => [] },
    terminalCommits: {
      pendingProjections: () => pending, claim: item => item, getRevision: () => 1,
      acknowledge: item => acknowledged.push(item.turnId),
    },
    persistHistory: (...args) => managed.persist(...args),
    readHistoryProjection: identity => store.historyTurn(identity),
    readHistoryTerminal: () => replay,
    projectTurn: completion => journal.upsertRecords([{
      ...completion, taskThreadId: completion.threadId, body: completion.finalAnswer,
    }]),
    flushTurnProjections: async () => ({ projected: true }),
    rememberLastMessage() {}, rememberSeenTurn() {}, saveState: async () => {},
  });
  const projection = createDesktopHistoryProjection({ taskSyncStore: store, turnEndDelivery: delivery });
  const response = Object.assign(new EventEmitter(), { setHeader() {} });
  const commandId = "open-selected-chat";
  const timing = createHttpReadTiming({ commandId, route: "task-history", response, record: span => spans.push(span) });

  // Reproduce a loaded queue without a SQLite lock. The first retry stays
  // executing until all other retries and the open chat's replay are admitted.
  const firstExecuting = Promise.withResolvers();
  const allRetriesQueued = Promise.withResolvers();
  const replayQueued = Promise.withResolvers();
  const order = [];
  let submitted = 0;
  let executing = 0;
  const enqueue = AsyncSqliteMutationQueue.prototype.run;
  t.mock.method(AsyncSqliteMutationQueue.prototype, "run", function (operation, options) {
    const id = options?.requestId ?? "";
    if (id.includes("retry-thread-")) {
      if (++submitted === pending.length) allRetriesQueued.resolve();
      return enqueue.call(this, async () => {
        const first = executing++ === 0;
        order.push("retry");
        if (first) {
          firstExecuting.resolve();
          await releaseFirst.promise;
        }
        await delay(40);
        return operation();
      }, options);
    }
    if (id.includes(`history:${task.provider}`) && id.endsWith(task.threadId)) {
      replayQueued.resolve();
      return enqueue.call(this, () => { order.push("replay"); return operation(); }, options);
    }
    if (id === "task-sync:page-terminal-recovery") {
      return enqueue.call(this, () => { order.push("repair"); return operation(); }, options);
    }
    return enqueue.call(this, operation, options);
  });
  const backgroundAt = performance.now();
  background = delivery.retryPendingProjections();
  await Promise.all([firstExecuting.promise, allRetriesQueued.promise]);
  const coldAt = performance.now();
  const firstPage = await projection.readHistoryPage([task], { timing, deferRecovery: true });
  const firstMs = performance.now() - coldAt;
  assert.deepEqual(firstPage.items.map(({ turn }) => turn.id), [retained.id]);
  const recoveryAt = performance.now();
  assert.equal((await projection.readHistoryPage([task], { timing })).recoveryDeferred, true);
  await replayQueued.promise;
  const wait = timing.measure("history-recovery-wait", () => projection.waitForHistoryRecovery([task]));
  releaseFirst.resolve();
  assert.equal(await wait, false);
  const readback = await projection.readHistoryPage([task], { timing, recoveryReadback: true });
  const recoveryMs = performance.now() - recoveryAt;
  const retriesRunningAtReadback = executing;
  assert.deepEqual(readback.items.map(({ turn }) => turn.id), [missing.id, retained.id]);
  assert.equal(readback.items[1].turn.userMessageAuthority, "terminal-ledger");
  assert.deepEqual(await background, { processed: pending.length });
  const backgroundMs = performance.now() - backgroundAt;
  assert.deepEqual(acknowledged.toSorted(), pending.map(item => item.turnId).toSorted());
  assert.ok(pending.every(item => store.historyTurn(item)?.answer === item.finalAnswer));
  const database = new DatabaseSync(options.databaseFile, { readOnly: true });
  try {
    assert.equal(database.prepare("PRAGMA quick_check").get().quick_check, "ok");
    assert.equal(database.prepare("SELECT count(*) AS count FROM journal_records").get().count, pending.length + 1);
  } finally {
    database.close();
  }
  const retries = spans.filter(({ stage, commandId }) =>
    stage === "terminal-history-phases" && commandId.startsWith("original-retry-"));
  const mutations = ["replay", "identity-repair"].map(kind => spans.find(span => span.commandId === commandId
    && span.stage.endsWith(`${kind}-sqlite`)));
  t.diagnostic(JSON.stringify({
    firstMs, recoveryMs, retriesRunningAtReadback, order,
    chat: mutations.map(span => span?.metadata),
    background: { count: retries.length, durationMs: backgroundMs,
      maxQueueWaitMs: Math.max(...retries.map(span => span.metadata.queueWaitMs)) },
  }));
  assert.deepEqual(order.slice(0, 2), ["retry", "replay"]);
  assert.ok(retriesRunningAtReadback < pending.length);
  assert.equal(retries.length, pending.length);
  for (const span of mutations) {
    assert.equal(span?.outcome, "succeeded");
    assert.equal(span.metadata.mutationPriority, "interactive");
    assert.equal(span.metadata.contentionWaitMs, 0);
    assert.ok(span.metadata.overtook > 0);
  }
});

test("opening an old page recovers exact terminal users without repairing unopened turns or replaying aliases", async (t) => {
  const origin = {
    kind: "interstream", workspaceId: "source", workspaceName: "Source",
    streamId: "review", streamName: "Review", provider: "codex", requestId: "request",
  };
  const users = [
    { role: "user", itemId: "accepted-a", clientUserMessageId: "accepted-a", text: "Одинаково", origin },
    { role: "user", itemId: "accepted-b", clientUserMessageId: "accepted-b", text: "Одинаково" },
    { role: "user", itemId: "external-a", text: "Одинаково" },
    { role: "user", itemId: "external-b", text: "Одинаково" },
  ];
  const unopened = legacyTurn("unopened");
  const target = legacyTurn("requested", "01");
  const f = await fixture(t, [[task, [unopened, target]]], [
    { turnId: target.id, users },
    { turnId: unopened.id, users: [{ role: "user", clientUserMessageId: "unopened-command", text: "Не открывали" }] },
  ]);
  const before = f.store.history(task);
  assert.equal(before.every((turn) => !turn.userMessageAuthority), true);
  const untouched = structuredClone(before.find((turn) => turn.id === unopened.id));
  const cached = structuredClone(before.find((turn) => turn.id === target.id));
  const page = await f.store.readHistoryPage([task], { limit: 1 });
  assert.equal(page.total, 2);
  assert.equal(page.items.length, 1);
  const repaired = page.items[0].turn;
  assert.equal(repaired.id, target.id);
  assert.equal(repaired.userMessageAuthority, "terminal-ledger");
  assert.deepEqual(repaired.messages.filter((message) => message.role === "user")
    .map((message) => message.clientUserMessageId ?? message.itemId),
  ["accepted-a", "accepted-b", "external-a", "external-b"]);
  assert.deepEqual(repaired.messages[0].origin, origin);
  assert.equal(repaired.messages.filter((message) => message.role === "agent").length, 1);
  assert.deepEqual(f.store.history(task).find((turn) => turn.id === unopened.id), untouched);
  assert.equal(page.messageTotal, 8);

  const search = new DatabaseSync(f.options.databaseFile, { readOnly: true });
  try {
    const documents = search.prepare(`
      SELECT item_id FROM task_message_search_documents
      WHERE provider = ? AND thread_id = ? AND turn_id = ? AND role = 'user' AND source = 'history'
      ORDER BY item_id
    `).all(task.provider, task.threadId, target.id);
    assert.deepEqual(documents.map((row) => row.item_id), ["accepted-a", "accepted-b", "external-a", "external-b"]);
  } finally {
    search.close();
  }
  assert.deepEqual(await f.store.readHistoryPage([task], { limit: 1 }), page);
  const merged = mergeCachedTaskHistory([cached], [repaired]);
  assert.deepEqual(merged[0].messages.filter((message) => message.role === "user"),
    repaired.messages.filter((message) => message.role === "user"));

  await f.store.recordHistory(task, [unopened, target]);
  const refreshed = await f.store.readHistoryPage([task], { limit: 1 });
  assert.deepEqual(refreshed.items[0].turn.messages.filter((message) => message.role === "user"),
    repaired.messages.filter((message) => message.role === "user"));
  await f.reopen();
  assert.deepEqual(await f.store.readHistoryPage([task], { limit: 1 }), refreshed);
  assert.deepEqual(f.store.history(task).find((turn) => turn.id === unopened.id), untouched);
});

for (const invalid of ["missing", "conflict", "oversized"]) {
  test(`old history page remains unchanged with ${invalid} terminal evidence`, async (t) => {
    const turn = legacyTurn(`invalid-${invalid}`);
    const f = await fixture(t, [[task, [turn]]], [{
      turnId: turn.id,
      users: [{ role: "user", clientUserMessageId: `${invalid}-command`, text: "Не заменять" }],
      invalid,
      ...(invalid === "oversized" ? { padding: "x".repeat(2 * 1024 * 1024) } : {}),
    }]);
    const before = f.store.historyPage([task], { limit: 1 });
    assert.equal(before.items[0].turn.userMessageAuthority, undefined);
    const stages = [];
    const mutationTimings = [];
    const timing = {
      sync(stage, run) { stages.push(stage); return run(); },
      measure(stage, run) { stages.push(stage); return run(); },
      sqliteMutation: stage => metrics => mutationTimings.push({ stage, ...metrics }),
    };
    assert.deepEqual(await f.store.readHistoryPage([task], { limit: 1, timing }), before);
    assert.ok(stages.includes("history-terminal-identity-repair"));
    assert.ok(!stages.includes("history-sqlite-reread"));
    assert.equal(mutationTimings.length, 1);
    assert.equal(mutationTimings[0].stage, "history-terminal-identity-repair-sqlite");
    assert.equal(mutationTimings[0].outcome, "ok");
    assert.equal(mutationTimings[0].attempts, 1);
    assert.equal(mutationTimings[0].contentionWaitMs, 0);
    assert.deepEqual(await f.store.readHistoryPage([task], { limit: 1 }), before);
    await f.reopen();
    assert.deepEqual(await f.store.readHistoryPage([task], { limit: 1 }), before);
  });
}

test("page recovery skips an ambiguous turn without masking the same ID in another Thread", async (t) => {
  const first = legacyTurn("shared");
  const second = legacyTurn("different-position", "01");
  const other = { ...task, threadId: "other-thread" };
  const f = await fixture(t, [[task, [first, second]], [other, [first]]], [
    { turnId: first.id, users: [{ role: "user", clientUserMessageId: "ambiguous", text: "Не заменять" }] },
    { reference: other, turnId: first.id,
      users: [{ role: "user", clientUserMessageId: "exact", text: "Заменить" }] },
  ]);
  const writer = new DatabaseSync(f.options.databaseFile);
  try {
    writer.prepare("UPDATE task_read_model_turns SET id = ? WHERE provider = ? AND thread_id = ? AND id = ?")
      .run(first.id, task.provider, task.threadId, second.id);
  } finally {
    writer.close();
  }
  const ambiguous = f.store.historyPage([task], { limit: 2 });
  assert.equal(ambiguous.items.length, 2);
  assert.ok(ambiguous.items.every(({ turn }) => turn.id === first.id && !turn.userMessageAuthority));
  const page = await f.store.readHistoryPage([task, other], { limit: 3 });
  assert.deepEqual(page.items.filter(item => item.threadId === task.threadId), ambiguous.items);
  const recovered = page.items.find(item => item.threadId === other.threadId)?.turn;
  assert.equal(recovered?.userMessageAuthority, "terminal-ledger");
  assert.deepEqual(recovered.messages.filter(message => message.role === "user")
    .map(message => message.clientUserMessageId), ["exact"]);
});

test("repairing multiple positions in a page rebuilds the Thread summary once", async (t) => {
  const turns = [legacyTurn("unopened", "00"), legacyTurn("repair-a", "01"),
    legacyTurn("repair-b", "02"), legacyTurn("repair-no-proof", "03")];
  const f = await fixture(t, [[task, turns]], turns.slice(0, 3).map(turn => ({
    turnId: turn.id,
    users: [{ role: "user", clientUserMessageId: `${turn.id}-command`, text: `Уникальный токен ${turn.id}` }],
  })));
  const unopened = f.store.history(task).find(turn => turn.id === "unopened");
  const observer = new DatabaseSync(f.options.databaseFile);
  try {
    observer.exec(`
      CREATE TABLE repair_summary_writes (thread_id TEXT NOT NULL);
      CREATE TRIGGER observe_repair_totals AFTER INSERT ON chat_thread_totals
      BEGIN INSERT INTO repair_summary_writes (thread_id) VALUES (NEW.thread_id); END;
      CREATE TABLE repair_search_writes (thread_id TEXT NOT NULL);
      CREATE TRIGGER observe_repair_search AFTER UPDATE ON task_message_search_inputs
      BEGIN INSERT INTO repair_search_writes (thread_id) VALUES (NEW.thread_id); END;
    `);
    const phases = [];
    const options = { ...CHAT_HISTORY_VISIBILITY, limit: 3 };
    const page = await f.store.readHistoryPage([task], { ...options, timing: {
      sync(stage, operation) { phases.push(stage); return operation(); },
      measure(_stage, operation) { return operation(); },
      start(stage) { phases.push(stage); return () => { throw new Error("unavailable trace sink"); }; },
    } });
    assert.deepEqual(page.items.map(({ turn }) => [turn.id, turn.userMessageAuthority ?? null]), [
      ["repair-a", "terminal-ledger"], ["repair-b", "terminal-ledger"], ["repair-no-proof", null],
    ]);
    assert.equal(page.total, 4);
    assert.deepEqual(f.store.history(task).find(turn => turn.id === "unopened"), unopened);
    assert.deepEqual(f.store.historyPage([task], options), page);
    assert.deepEqual(observer.prepare("SELECT thread_id AS threadId FROM repair_summary_writes").all()
      .map(row => row.threadId), [task.threadId]);
    assert.deepEqual(observer.prepare("SELECT thread_id AS threadId FROM repair_search_writes").all()
      .map(row => row.threadId), [task.threadId]);
    assert.deepEqual(f.store.searchMessages({ references: [task], query: "токен" }).results
      .map(result => result.turnId).sort(), ["repair-a", "repair-b"]);
    assert.deepEqual(phases.filter(stage => stage.startsWith("history-terminal-repair-")), [
      "history-terminal-repair-rows", "history-terminal-repair-search", "history-terminal-repair-order",
      "history-terminal-repair-commit",
    ]);
    await f.reopen();
    assert.deepEqual(f.store.historyPage([task], options), page);
  } finally {
    observer.close();
  }
});

test("history repair reports synchronous COMMIT on both failure and success", async (t) => {
  const turn = legacyTurn("commit-timing");
  const f = await fixture(t, [[task, [turn]]], [{
    turnId: turn.id,
    users: [{ role: "user", clientUserMessageId: "commit-command", text: "commitproof" }],
  }]);
  const observer = new DatabaseSync(f.options.databaseFile);
  const options = { ...CHAT_HISTORY_VISIBILITY, limit: 1 };
  const before = f.store.historyPage([task], options);
  const spans = [];
  const commitStage = "history-terminal-repair-commit";
  const timingFor = (commandId, failTrace = false) => createHttpReadTiming({
    commandId, route: "task-history",
    response: Object.assign(new EventEmitter(), { setHeader() {} }),
    record(span) {
      spans.push(span);
      if (failTrace && span.stage === commitStage) throw new Error("unavailable trace sink");
    },
  });

  try {
    observer.exec(`
      CREATE TABLE repair_commit_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE repair_commit_child (
        id INTEGER REFERENCES repair_commit_parent(id) DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TRIGGER reject_repair_commit AFTER INSERT ON task_message_search_documents
      WHEN NEW.message_text = 'commitproof'
      BEGIN INSERT INTO repair_commit_child VALUES (1); END;
    `);
    await assert.rejects(
      f.store.readHistoryPage([task], { ...options, timing: timingFor("commit-failure") }),
      /FOREIGN KEY constraint failed/,
    );
    assert.deepEqual(f.store.historyPage([task], options), before);
    assert.equal(f.store.searchMessages({ references: [task], query: "commitproof" }).total, 0);
    assert.equal(observer.prepare("SELECT COUNT(*) AS count FROM repair_commit_child").get().count, 0);

    observer.exec("DROP TRIGGER reject_repair_commit");
    const after = await f.store.readHistoryPage([task], { ...options, timing: timingFor("commit-retry", true) });
    assert.equal(after.items[0].turn.userMessageAuthority, "terminal-ledger");
    await f.reopen();
    assert.deepEqual(f.store.historyPage([task], options), after);

    const commits = spans.filter(span => span.stage === commitStage && span.outcome !== "started");
    assert.deepEqual(commits.map(span => [span.commandId, span.outcome, span.metadata.synchronous]), [
      ["commit-failure", "failed", true],
      ["commit-retry", "succeeded", true],
    ]);
    for (const commit of commits) {
      const boundary = spans.find(span => span.stage === "http-read" && span.commandId === commit.commandId);
      assert.equal(commit.metadata.operationSpanId, boundary.metadata.operationSpanId);
    }
  } finally {
    observer.close();
  }
});

test("history rereads after a concurrent connection writes during a no-op repair", async (t) => {
  const original = legacyTurn("concurrent-legacy");
  const f = await fixture(t, [[task, [original]]], []);
  const stages = [];
  const timing = {
    sync(stage, run) { stages.push(stage); return run(); },
    async measure(stage, run) {
      const repaired = await run();
      assert.equal(repaired, 0);
      const writer = new DatabaseSync(f.options.databaseFile);
      try {
        writer.prepare("UPDATE task_read_model_turns SET answer = ? WHERE id = ?")
          .run("Ответ обновлён другим соединением", original.id);
      } finally { writer.close(); }
      return repaired;
    },
  };
  const page = await f.store.readHistoryPage([task], { limit: 1, timing });
  assert.ok(stages.includes("history-sqlite-reread"));
  assert.equal(page.items[0].turn.answer, "Ответ обновлён другим соединением");
});

test("history rereads after the same store writes during a no-op repair", async (t) => {
  const original = legacyTurn("queued-write");
  const f = await fixture(t, [[task, [original]]], []);
  const stages = [];
  const timing = {
    sync(stage, run) { stages.push(stage); return run(); },
    async measure(stage, run) {
      const repaired = await run();
      assert.equal(repaired, 0);
      const newer = { ...legacyTurn("new-turn", "01"), answer: "Новый финал" };
      await f.store.recordHistory(task, [original, newer]);
      return repaired;
    },
  };
  const page = await f.store.readHistoryPage([task], { limit: 1, timing });
  assert.ok(stages.includes("history-sqlite-reread"));
  assert.equal(page.items[0].turn.id, "new-turn");
});

test("history rereads after same-connection chat totals backfill during a no-op repair", async (t) => {
  const original = legacyTurn("backfill");
  const f = await fixture(t, [[task, [original]]], []);
  const observer = new DatabaseSync(f.options.databaseFile);
  try {
    observer.prepare("DELETE FROM chat_thread_totals WHERE provider = ? AND thread_id = ?")
      .run(task.provider, task.threadId);
    const totals = observer.prepare("SELECT turns FROM chat_thread_totals WHERE provider = ? AND thread_id = ?");
    const count = () => totals.get(task.provider, task.threadId)?.turns ?? null;
    assert.equal(count(), null);
    const stages = [];
    const revision = f.store.revision;
    const timing = {
      sync(stage, run) { stages.push(stage); return run(); },
      async measure(stage, run) {
        assert.equal(await run(), 0);
        for (let i = 0; i < 30 && count() == null; i += 1) await nextTurn();
        assert.equal(count(), 1);
        assert.equal(f.store.revision, revision);
      },
    };
    const page = await f.store.readHistoryPage([task], { ...CHAT_HISTORY_VISIBILITY, limit: 1, timing });
    assert.equal(page.items[0].turn.id, original.id);
    assert.ok(stages.includes("history-fallback-query"));
    assert.ok(stages.includes("history-sqlite-reread"));
  } finally { observer.close(); }
});

test("terminal recovery preserves accepted attachments and repairs the prior recovery version once", async (t) => {
  const image = { id: "original-screen.png", name: "image.png", type: "image/png" };
  const turns = [legacyTurn("intact"), { ...legacyTurn("previously-recovered", "01"),
    userMessageAuthority: "terminal-ledger" }];
  turns[0].messages[0] = { role: "user", clientUserMessageId: "intact-command", text: "Screenshot", attachments: [image] };
  const f = await fixture(t, [[task, turns]], turns.map((turn) => ({
    turnId: turn.id,
    users: [{ role: "user", clientUserMessageId: `${turn.id}-command`, text: "Screenshot" }],
    attachmentsByCommand: { [`${turn.id}-command`]: [image] },
  })));
  const first = await f.store.readHistoryPage([task], { limit: 2 });
  for (const { turn } of first.items) {
    assert.equal(turn.userMessageAuthority, "terminal-ledger");
    assert.equal(turn.userMessageRecoveryVersion, 3);
    assert.deepEqual(turn.messages.find((message) => message.role === "user").attachments, [image]);
  }
  const observer = new DatabaseSync(f.options.databaseFile, { readOnly: true });
  try {
    const beforeVersion = observer.prepare("PRAGMA data_version").get();
    assert.deepEqual(await f.store.readHistoryPage([task], { limit: 2 }), first);
    assert.deepEqual(observer.prepare("PRAGMA data_version").get(), beforeVersion);
  } finally { observer.close(); }
  await f.reopen();
  assert.deepEqual(await f.store.readHistoryPage([task], { limit: 2 }), first);
  await f.store.recordHistory(task, turns);
  assert.deepEqual(await f.store.readHistoryPage([task], { limit: 2 }), first);
  // A fresh Desktop owner has no receipt/cache fallback after reopening.
  const projected = await desktopHistoryForStore(f);
  for (const turn of projected.items) {
    assert.deepEqual(turn.messages.find((message) => message.role === "user").attachments, [image]);
  }
});

test("exact command receipts keep root, steer and external attachments separate", async (t) => {
  const rootImage = { id: "root.png", name: "same.png", type: "image/png" };
  const steerImage = { id: "steer.png", name: "same.png", type: "image/png" };
  const externalImage = { id: "external.png", name: "same.png", type: "image/png" };
  const turn = legacyTurn("mixed-attachments");
  const f = await fixture(t, [[task, [turn]]], [{
    turnId: turn.id, rootClientUserMessageId: "root-command", rootAttachments: [rootImage],
    users: [
      { role: "user", clientUserMessageId: "root-command", text: "Same" },
      { role: "user", clientUserMessageId: "steer-command", text: "Same" },
      { role: "user", clientUserMessageId: "text-command", text: "Same" },
      { role: "user", itemId: "external", text: "Same", attachments: [externalImage] },
    ],
    attachmentsByCommand: { "steer-command": [steerImage], "text-command": [] },
  }]);
  const page = await f.store.readHistoryPage([task], { limit: 1 });
  const users = page.items[0].turn.messages.filter((message) => message.role === "user");
  assert.deepEqual(users.map((message) => message.attachments), [[rootImage], [steerImage], [], [externalImage]]);
});

test("attachment recovery fails closed for a receipt bound to a different run", async (t) => {
  const turn = { ...legacyTurn("foreign-attachment"), userMessageAuthority: "terminal-ledger" };
  const image = { id: "foreign.png", name: "image.png", type: "image/png" };
  const f = await fixture(t, [[task, [turn]]], [{ turnId: turn.id, invalid: "conflict",
    users: [{ role: "user", clientUserMessageId: "foreign-command", text: "Screenshot" }],
    attachmentsByCommand: { "foreign-command": [image] } }]);
  const before = f.store.historyPage([task], { limit: 1 });
  assert.deepEqual(await f.store.readHistoryPage([task], { limit: 1 }), before);
});

test("legacy root attachments require the exact root command identity", async (t) => {
  const image = { id: "root-only.png", name: "image.png", type: "image/png" };
  const turn = legacyTurn("unknown-root");
  const f = await fixture(t, [[task, [turn]]], [{
    turnId: turn.id, rootAttachments: [image],
    users: [{ role: "user", clientUserMessageId: "known-command", text: "Screenshot" }],
  }]);
  const page = await f.store.readHistoryPage([task], { limit: 1 });
  assert.deepEqual(page.items[0].turn.messages.find((message) => message.role === "user").attachments, []);
});

function desktopHistoryForStore(f) {
  return createDesktopTaskHistoryFactory({
    selection: { activeProvider: () => task.provider, threadId: () => task.threadId, chatId: () => null },
    catalog: { entries: () => [{ ...task, streamId: "attachment-stream" }] },
    historyReader: { readPage: (references, options) => f.store.readHistoryPage(references, options) },
    runs: { forTask: () => null },
    historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
    receipts: { forMessage: () => null, forTurn: () => [] },
    responseBudget: { fit: (payload) => payload },
    attachmentImporter: async () => { assert.fail("accepted attachments need no provider reimport"); },
  })({ ...task, streamId: "attachment-stream", includeActive: false });
}

test("legacy turn files stay on the opening message after SQLite reopen", async (t) => {
  const image = { id: "legacy-screen.png", name: "screen.png", type: "image/png" };
  const card = { kind: "task", taskId: "unbound-card", title: "Unbound card" };
  const turns = ["without-id", "with-id"].map((id, index) => {
    const turn = legacyTurn(id, `0${index}`);
    const rootId = index ? "legacy-root-command" : "";
    return {
      ...turn,
      ...(rootId ? { clientUserMessageId: rootId } : {}),
      attachments: [image, card],
      messages: [
        { role: "user", itemId: `${id}-root`, text: "Check the image", ...(rootId ? { clientUserMessageId: rootId } : {}) },
        { role: "user", itemId: `${id}-steer`, text: "Clarification", clientUserMessageId: `${id}-steer-command` },
        turn.messages.at(-1),
      ],
    };
  });
  const f = await fixture(t, [[task, turns]], []);
  await f.reopen();
  const projected = await desktopHistoryForStore(f);
  assert.equal(projected.items.length, turns.length);
  for (const turn of projected.items) {
    assert.deepEqual(turn.messages.filter(({ role }) => role === "user").map(({ attachments }) => attachments), [[image], []]);
  }
});

test("SQLite repairs omitted Task references and keeps explicit attachment lists", async (t) => {
  const files = Array.from({ length: 8 }, (_, index) => ({
    id: `original-${index}.png`, name: `original-${index}.png`, type: "image/png",
  }));
  const card = {
    kind: "task", taskId: "root-card", title: "Root card", workflowStatus: "new", workspaceId: null, intent: "context",
  };
  const raw = messageWithTaskReferences("Check the screenshots.", [card]);
  const cases = [
    { id: "omission", before: files, expected: [...files, card] },
    { id: "empty", accepted: [], before: [], expected: [] },
    { id: "mixed", accepted: [files[0], card], before: [files[0], card], expected: [files[0], card] },
    { id: "no-proof", before: [], expected: [] },
  ];
  const turns = cases.map(({ id, before }, index) => {
    const turn = legacyTurn(id, `0${index}`);
    return {
      ...turn,
      userMessageAuthority: "terminal-ledger",
      userMessageRecoveryVersion: 2,
      messages: [
        { role: "user", clientUserMessageId: `${id}-root-command`, text: raw, attachments: before },
        turn.messages.at(-1),
      ],
    };
  });
  const terminals = cases.filter(({ id }) => id !== "no-proof").map(({ id, accepted }) => {
    const clientUserMessageId = `${id}-root-command`;
    return {
      turnId: id,
      rootClientUserMessageId: clientUserMessageId,
      users: [{ role: "user", clientUserMessageId, text: raw, attachments: files }],
      ...(accepted ? { attachmentsByCommand: { [clientUserMessageId]: accepted } } : {}),
    };
  });
  const f = await fixture(t, [[task, turns]], terminals);
  const version = (id) => f.store.historyTurn({ ...task, turnId: id }).userMessageRecoveryVersion;
  assert.equal(version("omission"), 2);
  const first = await desktopHistoryForStore(f);
  const observed = (history, id) => history.items.find((turn) => turn.id === id).messages
    .find((message) => message.role === "user").attachments;
  for (const { id, expected } of cases) {
    assert.deepEqual(observed(first, id), expected, id);
    assert.equal(version(id), id === "no-proof" ? 2 : 3);
  }

  const ledger = new DatabaseSync(f.options.messageCommandDatabaseFile);
  try { ledger.exec("DELETE FROM message_commands"); }
  finally { ledger.close(); }
  await f.reopen();
  const reopened = await desktopHistoryForStore(f);
  for (const { id, expected } of cases) assert.deepEqual(observed(reopened, id), expected, id);
});

test("attachment upgrade repairs recent custody without repeating the completed global journal backfill", async (t) => {
  const image = { id: "recent.png", name: "image.png", type: "image/png" };
  const unrelated = { ...task, threadId: "unopened-journal-thread" };
  const old = legacyTurn("unopened-journal-turn");
  const target = { ...legacyTurn("recent-custody"), userMessageAuthority: "terminal-ledger" };
  const f = await fixture(t, [[task, [target]], [unrelated, [old]]], [{
    turnId: target.id,
    users: [{ role: "user", clientUserMessageId: "recent-command", text: "Screenshot" }],
    attachmentsByCommand: { "recent-command": [image] },
  }]);
  const before = f.store.history(unrelated);
  f.store.close();
  const terminal = new DatabaseSync(f.options.terminalDatabaseFile);
  try { terminal.prepare("DELETE FROM provider_turn_terminals WHERE thread_id = ?").run("unrelated-new-thread"); }
  finally { terminal.close(); }
  const database = new DatabaseSync(f.options.databaseFile);
  try {
    database.exec(`
      CREATE TABLE journal_records (provider TEXT, thread_id TEXT, task_thread_id TEXT,
        turn_id TEXT, record_json TEXT, PRIMARY KEY(provider, thread_id, turn_id));
      CREATE TABLE journal_store_meta (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO journal_store_meta VALUES ('revision', '1');
      CREATE TABLE unrelated_history_write_audit (event TEXT);
      CREATE TRIGGER audit_unopened_history_delete BEFORE DELETE ON task_read_model_turns
        WHEN old.thread_id = 'unopened-journal-thread'
        BEGIN INSERT INTO unrelated_history_write_audit VALUES ('delete'); END;
    `);
    database.prepare("INSERT INTO journal_records VALUES (?, ?, ?, ?, ?)").run(
      unrelated.provider, unrelated.threadId, unrelated.threadId, old.id,
      JSON.stringify({ status: "completed", prompt: "Unrelated canonical journal prompt", body: "Answer" }),
    );
    const meta = database.prepare("INSERT OR REPLACE INTO task_read_model_meta VALUES (?, ?)");
    meta.run("backfill_terminal_task_history_version", "4");
    meta.run("backfill_models_from_journal_version", "1:revision:1");
    meta.run("backfill_subagent_models_from_journal_version", "1:revision:1");
    meta.run("backfill_journal_message_search_version", "5:revision:1");
  } finally { database.close(); }
  await f.reopen();
  const observer = new DatabaseSync(f.options.databaseFile, { readOnly: true });
  try {
    assert.equal(observer.prepare("SELECT COUNT(*) AS count FROM unrelated_history_write_audit").get().count, 0);
    assert.equal(observer.prepare("SELECT value FROM task_read_model_meta WHERE key = ?")
      .get("backfill_terminal_task_history_version").value, "4");
  } finally { observer.close(); }
  assert.deepEqual(f.store.history(unrelated), before);
  const recovered = f.store.history(task)[0];
  assert.equal(recovered.userMessageRecoveryVersion, 3);
  assert.deepEqual(recovered.messages.find((message) => message.clientUserMessageId === "recent-command").attachments, [image]);
});

test("failed history keeps the reason only for the same terminal revision", () => {
  const earlier = {
    id: "turn", status: "failed", completed: true, active: false,
    answer: "Commentary", completedAtRevision: 1, terminalFailureCode: "cyber_policy",
  };
  for (const revision of [1, 3]) {
    const newer = {
      id: earlier.id, status: "failed", completed: true, active: false,
      answer: earlier.answer, terminalRevision: revision,
    };
    for (const [result] of [
      mergeCompletedTaskHistory([structuredClone(earlier)], newer),
      mergeCachedTaskHistory([earlier], [newer]),
    ]) {
      assert.equal(result.terminalRevision, revision);
      assert.equal(result.terminalFailureCode, revision === 1 ? "cyber_policy" : undefined);
    }
  }
});

test("addressed page repairs only the exact Thread and turn and reports remaining recovery", async t => {
  const turn = legacyTurn("shared-focus");
  const other = { ...task, threadId: "other-focus-thread" };
  const users = id => [{ itemId: id, role: "user", text: "Canonical question", clientUserMessageId: id }];
  const { store } = await fixture(t, [[task, [turn]], [other, [turn]]], [
    { reference: task, turnId: turn.id, users: users("addressed-user") },
    { reference: other, turnId: turn.id, users: users("unrelated-user") },
  ]);
  const messageIds = page => Object.fromEntries(page.items.map(({ threadId, turn }) =>
    [threadId, turn.messages.flatMap(message => message.clientUserMessageId ?? [])]));
  const first = await store.readHistoryPage([task, other], { recoveryFocus: { ...task, turnId: turn.id } });
  assert.equal(first.recoveryDeferred, true);
  assert.deepEqual(messageIds(first), { [task.threadId]: ["addressed-user"], [other.threadId]: [] });
  const settled = await store.readHistoryPage([task, other]);
  assert.equal(settled.recoveryDeferred, undefined);
  assert.deepEqual(messageIds(settled), { [task.threadId]: ["addressed-user"], [other.threadId]: ["unrelated-user"] });
});

test("opening an older addressed turn waits for its own proven input repair", { timeout: 10_000 }, async t => {
  const { DesktopTaskService } = await import("../../src/interfaces/desktop/desktop-task-service.mjs");
  const addressed = legacyTurn("addressed", "01");
  const recent = legacyTurn("recent", "02");
  const canonical = { itemId: "exact-input", role: "user", text: "Canonical question", clientUserMessageId: "exact-input" };
  const entry = { ...task, streamId: "stream", projectRoot: "D:/repo" };
  const { store } = await fixture(t, [[entry, [addressed, recent]]], [
    { turnId: addressed.id, users: [canonical] },
    { turnId: recent.id, users: [{ ...canonical, itemId: "recent-input", clientUserMessageId: "recent-input" }] },
  ]);
  const projection = createDesktopHistoryProjection({ taskSyncStore: store });
  const taskHistory = createDesktopTaskHistoryFactory({
    selection: { activeProvider: () => entry.provider, threadId: () => entry.threadId, chatId: () => 1 },
    catalog: { entries: () => [entry], threadsForStream: () => [entry] },
    historyReader: {
      readPage: projection.readHistoryPage, readTurn: projection.readExactHistoryTurn,
      read: binding => ({ history: store.history(binding) }),
    },
    runs: { forTask: () => null },
    historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
    responseBudget: { fit: payload => payload },
  });
  const service = new DesktopTaskService({
    catalog: () => [entry], currentThread: () => entry, threadsForStream: () => [entry], taskHistory,
    readTurn: async () => ({ ...entry, turnId: addressed.id, taskThreadId: entry.threadId, completedAt: addressed.startedAt }),
    dispatchCommand: async () => ({ snapshotDeferred: true }), commandTaskTarget: value => value,
    samePath: (left, right) => left === right,
  });

  const writerEntered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const recoveryQueued = Promise.withResolvers();
  const enqueue = AsyncSqliteMutationQueue.prototype.run;
  t.mock.method(AsyncSqliteMutationQueue.prototype, "run", function (operation, options) {
    if (options?.requestId === "task-sync:page-terminal-recovery") recoveryQueued.resolve(true);
    if (!options?.requestId?.startsWith("task-sync:history:") || !options.requestId.endsWith("\0review-writer")) {
      return enqueue.call(this, operation, options);
    }
    return enqueue.call(this, async () => {
      writerEntered.resolve();
      await release.promise;
      return operation();
    }, options);
  });
  const writer = store.recordHistory({ ...task, streamId: "review-writer", threadId: "review-writer" }, [legacyTurn("writer")]);
  let opening;
  try {
    await writerEntered.promise;
    opening = service.openTurn({
      streamId: entry.streamId, provider: entry.provider, taskThreadId: entry.threadId,
      turnThreadId: entry.threadId, turnId: addressed.id, preferFastFocus: true,
    });
    assert.equal(await Promise.race([recoveryQueued.promise, opening.then(() => false)]), true,
      "the first response must await the exact repair");
    release.resolve();
    const opened = await opening;
    assert.equal(opened.history.focusedItem.id, addressed.id);
    assert.deepEqual(opened.history.focusedItem.messages.filter(message => message.role === "user")
      .map(({ itemId, clientUserMessageId, text }) => ({ itemId, clientUserMessageId, text })),
    [{ itemId: canonical.itemId, clientUserMessageId: canonical.clientUserMessageId, text: canonical.text }]);
    assert.deepEqual(opened.history.items.map(turn => turn.id), [recent.id]);
    assert.equal(opened.history.recoveryDeferred, true);
    assert.ok(opened.history.items[0].messages.every(message => message.clientUserMessageId !== "recent-input"));
  } finally {
    release.resolve();
    await Promise.allSettled([writer, opening]);
  }
});
