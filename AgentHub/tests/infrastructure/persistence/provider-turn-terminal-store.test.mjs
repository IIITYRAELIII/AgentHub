import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { TurnEndDeliveryService } from "../../../src/application/turn-end-delivery-service.mjs";
import { TerminalTurnCommitService } from "../../../src/application/terminal-turn-commit-service.mjs";
import {
  createCodexTerminalAuditScheduler,
} from "../../../src/composition/provider-runtime-wiring-composition.mjs";
import { TaskReadStateStore } from "../../../src/infrastructure/persistence/task-read-state-store.mjs";
import { ProviderTurnTerminalStore } from "../../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { rewriteTerminalOutboxPayloadPage } from "../../../src/infrastructure/persistence/terminal-outbox-payload-maintenance.mjs";
import { MessageCommandLedgerStore } from "../../../src/infrastructure/persistence/message-command-ledger-store.mjs";
import { CodexTerminalAudit } from "../../../src/providers/codex/codex-terminal-audit.mjs";
import { CodexTerminalReconciliationService } from "../../../src/providers/codex/codex-terminal-reconciliation-service.mjs";
import {
  readCodexTurnUsage,
  scanCodexHistoricalRollout,
} from "../../../src/providers/codex/codex-turn-usage.mjs";

import { createInterstreamMessage, interstreamAuditContentHash } from "../../../src/domain/interstream-message.mjs";

function completion(overrides = {}) {
  return {
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-1",
    turnId: "turn-1",
    status: "completed",
    finalAnswer: "Final answer",
    usage: { inputTokens: 3, outputTokens: 5 },
    usageReported: true,
    completedAt: "2026-08-25T12:00:00.000Z",
    ...overrides,
  };
}

test("queued observed Codex answers restore the audited root for new and migrated exact revisions", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-ready-origin-"));
  const origin = { workspaceId: "w", workspaceName: "Hub", streamId: "s", streamName: "Sender",
    provider: "codex", sourceThreadId: "other", requestId: "review" };
  const prompt = createInterstreamMessage({ ...origin, text: "Review this" });
  const clientUserMessageId = "mcp:review";
  const evidence = { origin, toolName: "hub_stream_message_send", argumentsHash: "1".repeat(64),
    contentHash: interstreamAuditContentHash(prompt) };
  const lookupInterstreamOrigin = id => id === clientUserMessageId ? evidence : null;
  const store = new ProviderTurnTerminalStore({ dataDir, lookupInterstreamOrigin, mutationTimeoutMs: 100 });
  const reader = new TaskReadStateStore({ dataDir, lookupInterstreamOrigin });
  await reader.initialize();
  t.after(async () => { await reader.close(); await rm(dataDir, { recursive: true, force: true }); });
  const root = { role: "user", itemId: clientUserMessageId, kind: "interstream", text: "Review this" };
  const save = (turnId, messages, startTurnId = turnId) => store.commit({
    ...completion({ turnId }), lastMessage: { text: "Heading", updatedAt: "2026-08-25T12:00:00Z" },
    payload: { history: { promptPreview: prompt, userMessages: messages,
      providerStart: { turnId: startTurnId, clientUserMessageId } } },
  });
  await save("observed", [root]);
  await save("mixed", [root, { role: "user", text: "Another question" }]);
  await save("foreign", [root], "wrong");
  await save("changed", [{ ...root, text: "Different body" }]);
  const ready = () => reader.readyAnswers("codex", "thread-1", null);
  const labels = () => Object.fromEntries(ready().map(row => [row.turnId, row.interstreamOnly || row.title]));
  const expected = { observed: true, mixed: "Heading", changed: "Heading", foreign: "Heading" };
  assert.deepEqual(labels(), expected);
  assert.equal(reader.committedAnswer({ provider: "codex", threadId: "thread-1", turnId: "observed" }).interstreamOnly, true);
  const db = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
  try {
    db.exec("UPDATE ready_answer_index SET interstream=0; UPDATE ready_answer_title SET prefix=NULL");
    const terminal = new TerminalTurnCommitService({ store });
    const service = new TurnEndDeliveryService({ terminalCommits: terminal, notifications: { values: () => [] },
      taskRuns: { forEvent: () => null }, logger: { error() {} } });
    db.exec("UPDATE provider_turn_terminal_outbox SET state='delivered'");
    let attempts = 0;
    terminal.backfillReadyAnswerTitles = async options => {
      if (++attempts > 1) return store.backfillReadyAnswerTitles(options);
      db.exec("BEGIN IMMEDIATE");
      try { return await store.backfillReadyAnswerTitles(options); }
      finally { db.exec("ROLLBACK"); }
    };
    await assert.rejects(service.retryPendingProjections({ recoverProjecting: true }), /busy|locked/iu);
    await service.retryPendingProjections();
    assert.deepEqual(labels(), expected);
    const version = reader.readyAnswerRevision;
    await service.retryPendingProjections();
    assert.equal(reader.readyAnswerRevision, version);
    assert.equal(attempts, 2);
    const sparse = (turnId, nextPrompt) => store.commit({
      ...completion({ turnId, finalAnswer: "Revised" }), lastMessage: { text: "Revised", updatedAt: completion().completedAt },
      payload: { history: { promptPreview: nextPrompt } },
    });
    await sparse("observed", prompt);
    await sparse("mixed", prompt);
    assert.equal(labels().observed, true);
    assert.equal(labels().mixed, "Revised");
    // A previous writer superseded the compact revision without retaining its body.
    db.exec(`UPDATE provider_turn_terminal_outbox SET payload_json=''
      WHERE turn_id='observed' AND terminal_revision=1;
      UPDATE ready_answer_index SET revision=1 WHERE turn_id='observed'`);
    assert.equal(labels().observed, "Revised");
    assert.equal(reader.committedAnswer({ provider: "codex", threadId: "thread-1", turnId: "observed" }).terminalRevision, 2);
    await terminal.backfillReadyAnswerTitles();
    assert.equal(labels().observed, "Revised");
    await store.commit({ ...completion({ turnId: "observed", finalAnswer: "Other" }),
      lastMessage: { text: "Other", updatedAt: completion().completedAt }, payload: { history: { promptPreview: "Other input" } } });
    assert.equal(labels().observed, "Other");
  } finally { db.close(); }
});

test("terminal outbox deduplicates exact payloads with reversible staged cleanup", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "terminal-payload-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  await mkdir(dataDir);
  const databaseFile = path.join(dataDir, "runtime.sqlite");
  const store = new ProviderTurnTerminalStore({ dataDir });
  const input = {
    ...completion(), payload: { completion: completion(),
      history: { clientUserMessageId: "original-message", promptPreview: "x".repeat(128 * 1024) } },
  };
  const first = await store.commit(input);
  assert.deepEqual(first.outbox.payload, first.terminal.payload);
  assert.deepEqual((await store.startupPendingCommands())[0].payload, first.terminal.payload);
  assert.deepEqual((await store.pendingProjections())[0].payload, first.terminal.payload);
  assert.deepEqual((await store.claim(first.outbox)).payload, first.terminal.payload);
  await store.recoverProjecting();
  const current = await store.commit({ ...input, finalAnswer: "New final" });
  assert.strictEqual(current.terminal.terminalRevision, 2);
  const second = await store.commit({ ...input, turnId: "turn-2" });
  const inspect = (file, operation) => {
    const db = new DatabaseSync(file);
    try { return operation(db); } finally { db.close(); }
  };
  const staged = path.join(root, "staged.sqlite");
  const legacyBytes = inspect(databaseFile, (db) => {
    const rows = db.prepare("SELECT turn_id,terminal_revision,payload_json FROM provider_turn_terminal_outbox ORDER BY turn_id,terminal_revision").all();
    assert.deepEqual(JSON.parse(rows[0].payload_json), first.terminal.payload);
    assert.equal(rows[1].payload_json, "");
    assert.equal(rows[2].payload_json, "");
    db.prepare("VACUUM INTO ?").run(staged);
    return rows[0].payload_json;
  });
  await assert.rejects(rewriteTerminalOutboxPayloadPage(root, { databaseFile, mode: "deduplicate" }), /staged copy/u);
  const restore = await rewriteTerminalOutboxPayloadPage(root, { databaseFile: staged, mode: "restore" });
  assert.equal(restore.changed, 2);
  const legacySizeBefore = inspect(staged, (db) => {
    const got = db.prepare("SELECT payload_json FROM provider_turn_terminal_outbox WHERE turn_id = 'turn-1' AND terminal_revision = 2").get();
    assert.deepEqual(JSON.parse(got.payload_json), current.terminal.payload);
    db.prepare("UPDATE provider_turn_terminal_outbox SET payload_json = json_set(payload_json, '$.legacyOnly', 1) WHERE turn_id = 'turn-2'").run();
    db.exec("VACUUM");
    return db.prepare("PRAGMA page_count").get().page_count;
  });
  inspect(staged, (db) => db.exec(`CREATE TRIGGER reject_terminal_payload_cleanup
    BEFORE UPDATE OF payload_json ON provider_turn_terminal_outbox
    WHEN NEW.turn_id = 'turn-1' AND NEW.terminal_revision = 2
    BEGIN SELECT RAISE(ABORT, 'fixture payload cleanup refusal'); END`));
  await assert.rejects(rewriteTerminalOutboxPayloadPage(root, { databaseFile: staged, mode: "deduplicate" }), /fixture payload cleanup refusal/u);
  inspect(staged, (db) => {
    const got = db.prepare("SELECT payload_json FROM provider_turn_terminal_outbox WHERE turn_id = 'turn-1' AND terminal_revision = 2").get();
    assert.deepEqual(JSON.parse(got.payload_json), current.terminal.payload);
    db.exec("DROP TRIGGER reject_terminal_payload_cleanup");
  });
  const beforeSize = (await stat(staged)).size;
  const compact = await rewriteTerminalOutboxPayloadPage(root, { databaseFile: staged, mode: "deduplicate" });
  assert.deepEqual(compact, { mode: "deduplicate", scanned: 3, changed: 1, next: null });
  assert.equal((await rewriteTerminalOutboxPayloadPage(root, { databaseFile: staged, mode: "deduplicate" })).changed, 0);
  inspect(staged, (db) => {
    const rows = db.prepare("SELECT turn_id,terminal_revision,state,payload_json FROM provider_turn_terminal_outbox ORDER BY turn_id,terminal_revision").all();
    assert.equal(rows[0].payload_json, legacyBytes);
    assert.equal(rows[0].state, "superseded");
    assert.equal(rows[1].payload_json, "");
    assert.equal(rows[1].state, "pending");
    assert.deepEqual(JSON.parse(rows[2].payload_json), { ...second.terminal.payload, legacyOnly: 1 });
    db.exec("VACUUM");
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.ok(db.prepare("PRAGMA page_count").get().page_count < legacySizeBefore);
  });
  assert.ok((await stat(staged)).size < beforeSize);
  assert.equal((await rewriteTerminalOutboxPayloadPage(root, { databaseFile: staged, mode: "restore" })).changed, 1);
  inspect(staged, (db) => {
    const got = db.prepare("SELECT payload_json FROM provider_turn_terminal_outbox WHERE turn_id = 'turn-1' AND terminal_revision = 2").get();
    assert.deepEqual(JSON.parse(got.payload_json), current.terminal.payload);
  });
});

test("terminal store strips oversized client identity before serializing payload", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-bounded-id-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new ProviderTurnTerminalStore({ dataDir });
  const oversized = "x".repeat(201);

  const result = await store.commit({
    provider: "codex",
    threadId: "thread-bounded",
    turnId: "turn-bounded",
    status: "completed",
    finalAnswer: "Done",
    usageIdentity: "usage",
    payload: {
      completion: { clientUserMessageId: oversized },
      history: {
        clientUserMessageId: oversized,
        userMessages: [{ role: "user", text: "Body", clientUserMessageId: oversized }],
      },
    },
  });

  assert.equal(result.terminal.payload.completion.clientUserMessageId, undefined);
  assert.equal(result.terminal.payload.history.clientUserMessageId, undefined);
  assert.equal(result.terminal.payload.history.userMessages[0].clientUserMessageId, undefined);
  assert.equal(result.outbox.channels.command.clientUserMessageId, null);
});

test("terminal store strips conflicting top-level and root identity", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-conflicting-id-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new ProviderTurnTerminalStore({ dataDir });
  const origin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-1",
    streamName: "Release Manager",
    provider: "codex",
    sourceThreadId: "thread-source",
    requestId: "request-a",
  };

  const result = await store.commit({
    provider: "codex",
    threadId: "thread-conflict",
    turnId: "turn-conflict",
    status: "completed",
    finalAnswer: "Done",
    usageIdentity: "usage",
    payload: {
      completion: {
        clientUserMessageId: "mcp:request-a",
        messageOrigin: origin,
        userMessages: [{
          role: "user",
          text: "raw",
          clientUserMessageId: "mcp:request-b",
          origin: { ...origin, requestId: "request-b" },
        }],
      },
      history: {},
    },
  });

  assert.equal(result.terminal.payload.completion.clientUserMessageId, undefined);
  assert.equal(result.terminal.payload.completion.messageOrigin, undefined);
  assert.equal(result.terminal.payload.completion.userMessages[0].clientUserMessageId, undefined);
  assert.equal(result.terminal.payload.completion.userMessages[0].origin, undefined);
  assert.equal(result.outbox.channels.command.clientUserMessageId, null);
});

test("terminal commit is idempotent and revisions supersede pending projections", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const terminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });

  const first = await terminal.commit(completion());
  const duplicate = await terminal.commit(completion());
  assert.equal(first.created, true);
  assert.equal(first.terminal.terminalRevision, 1);
  assert.equal(first.outbox.state, "pending");
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.terminal.terminalRevision, 1);
  const replayedAfterRestart = await terminal.commit(completion({
    completedAt: "2026-08-25T12:00:01.000Z",
  }));
  assert.equal(replayedAfterRestart.terminal.terminalRevision, 1);

  const claimed = await terminal.claim(first.outbox);
  assert.equal(claimed.state, "projecting");
  assert.equal(claimed.attempts, 1);
  assert.equal(await terminal.recoverProjecting(), 1);
  assert.equal((await terminal.pending())[0].terminalRevision, 1);

  const lateActive = await terminal.commit(completion({
    status: "inProgress",
    finalAnswer: "late progress",
  }));
  assert.equal(lateActive.absorbed, true);
  assert.equal(lateActive.terminal.terminalRevision, 1);

  const revised = await terminal.commit(completion({ finalAnswer: "Corrected final answer" }));
  assert.equal(revised.terminal.terminalRevision, 2);
  assert.deepEqual((await terminal.pending()).map((item) => item.terminalRevision), [2]);
});

test("an independent read can run between queued terminal commits", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-commit-yield-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new ProviderTurnTerminalStore({ dataDir });
  const first = { provider: "codex", threadId: "independent", turnId: "readable",
    status: "completed", finalAnswer: "Already readable" };
  await store.commit(first);

  const observed = [];
  const turns = Array.from({ length: 12 }, (_, index) => ({
    ...first, threadId: "series", turnId: `write-${index}`, finalAnswer: `Answer ${index}`,
  }));
  const commits = turns.map(turn => store.commit(turn).then(result => {
    observed.push(result.terminal.turnId);
    return result;
  }));
  try {
    await commits[0];
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await store.get(first)).finalAnswer, first.finalAnswer);
    assert.ok(observed.length < turns.length, "an independent read must run before the queue drains");
  } finally {
    await Promise.allSettled(commits);
  }
  assert.deepEqual(observed, turns.map(turn => turn.turnId));
});

test("terminal owner waits asynchronously for a transient runtime database writer", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-contention-"));
  const store = new ProviderTurnTerminalStore({ dataDir, mutationTimeoutMs: 1_000 });
  await store.get({ provider: "codex", threadId: "thread-lock", turnId: "turn-lock" });
  const blocker = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
  context.after(async () => {
    blocker.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  blocker.exec("BEGIN IMMEDIATE;");

  const committed = store.commit({
    provider: "codex",
    threadId: "thread-lock",
    turnId: "turn-lock",
    status: "completed",
    finalAnswer: "Done after contention",
    usageIdentity: "usage-lock",
    payload: { completion: {}, history: {} },
  });
  setTimeout(() => blocker.exec("COMMIT;"), 75);

  const result = await committed;
  assert.equal(result.created, true);
  assert.equal(result.terminal.finalAnswer, "Done after contention");
  assert.equal(result.outbox.state, "pending");
});

test("a busy terminal revision read yields to an independent runtime write", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-read-contention-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new ProviderTurnTerminalStore({ dataDir, mutationTimeoutMs: 1_000 });
  const terminal = new TerminalTurnCommitService({ store });
  const target = completion();
  await terminal.commit(target);

  const firstBusy = Promise.withResolvers();
  let hold = true;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    if (hold && sql.includes("SELECT terminal.terminal_revision AS revision")) {
      firstBusy.resolve();
      throw Object.assign(new Error("database is locked"), { errcode: 5 });
    }
    return prepare.call(this, sql);
  });
  const read = store.readRevision(target);
  read.catch(() => {});
  await firstBusy.promise;
  try {
    const independent = await terminal.commit({ ...target, turnId: "independent" });
    assert.equal(independent.terminal.terminalRevision, 1);
  } finally { hold = false; }
  assert.equal((await read).terminalRevision, 1);
});

test("terminal outbox mutations survive contention without duplicating effects", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-outbox-contention-"));
  const store = new ProviderTurnTerminalStore({ dataDir, mutationTimeoutMs: 1_000 });
  const committed = await store.commit({
    ...completion(),
    payload: { completion: { clientUserMessageId: "command-1" } },
    channels: { telegram: { requested: true } },
  });
  const blocker = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
  context.after(async () => {
    blocker.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const contended = async (operation) => {
    blocker.exec("BEGIN IMMEDIATE;");
    const release = setTimeout(() => blocker.exec("COMMIT;"), 50);
    try {
      return await operation();
    } finally {
      clearTimeout(release);
      if (blocker.isTransaction) blocker.exec("ROLLBACK;");
    }
  };

  const claimed = await contended(() => store.claim(committed.outbox));
  assert.equal(claimed.state, "projecting");
  assert.equal(claimed.attempts, 1);
  assert.equal(await store.claim(committed.outbox), null);
  assert.equal((await contended(() => store.retry(claimed, new Error("projection failed")))).state, "pending");
  await store.claim(committed.outbox);
  assert.equal(await contended(() => store.recoverProjecting()), 1);
  const recovered = await store.claim(committed.outbox);
  assert.equal(recovered.attempts, 3);
  assert.equal((await contended(() => store.acknowledge(recovered))).state, "delivered");
  assert.equal((await contended(() => store.acknowledgeCommand(recovered))).channels.command.state, "acked");
  const delivered = await contended(() => store.updateChannel(recovered, "telegram", "acked", {
    deliveryId: "delivery-1",
  }));
  assert.equal(delivered.channels.telegram.state, "acked");
  assert.equal(delivered.channels.telegram.deliveryId, "delivery-1");
  assert.equal((await store.get(committed.terminal)).terminalRevision, 1);
  assert.deepEqual(await store.pending(), []);
});

test("terminal owner migrates bounded payload metadata and provides indexed recovery order", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-metadata-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const databaseFile = path.join(dataDir, "runtime.sqlite");
  let database = new DatabaseSync(databaseFile);
  database.exec(`
    CREATE TABLE provider_turn_terminals (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      terminal_revision INTEGER NOT NULL,
      status TEXT NOT NULL,
      final_answer TEXT NOT NULL,
      usage_identity TEXT NOT NULL,
      last_message_json TEXT,
      payload_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      committed_at TEXT NOT NULL,
      PRIMARY KEY (provider, thread_id, turn_id)
    ) WITHOUT ROWID
  `);
  const insert = database.prepare(`
    INSERT INTO provider_turn_terminals (
      provider, thread_id, turn_id, terminal_revision, status, final_answer,
      usage_identity, payload_json, content_hash, committed_at
    ) VALUES ('codex', ?, ?, 1, 'completed', '', '', ?, ?, ?)
  `);
  database.exec("BEGIN");
  for (let index = 0; index < 205; index += 1) {
    const payloadJson = JSON.stringify({ index, marker: "я".repeat(index % 5) });
    insert.run(
      `legacy-thread-${index}`,
      `legacy-turn-${index}`,
      payloadJson,
      `hash-${index}`,
      new Date(Date.UTC(2026, 8, 5, 0, 0, index)).toISOString(),
    );
  }
  database.exec("COMMIT");
  database.close();

  const store = new ProviderTurnTerminalStore({ dataDir });
  assert.ok(await store.get({
    provider: "codex",
    threadId: "legacy-thread-204",
    turnId: "legacy-turn-204",
  }));

  database = new DatabaseSync(databaseFile);
  const columns = database.prepare("PRAGMA table_info(provider_turn_terminals)").all();
  assert.ok(columns.some((column) => column.name === "payload_bytes"));
  const lookup = database.prepare(`
    EXPLAIN QUERY PLAN SELECT 1 FROM provider_turn_terminals INDEXED BY provider_turn_terminals_history_size_idx
    WHERE provider = ? AND thread_id = ? AND turn_id = ? AND payload_bytes BETWEEN 1 AND ?
  `).all("codex", "legacy-thread-204", "legacy-turn-204", 1024);
  assert.match(lookup[0].detail, /COVERING INDEX provider_turn_terminals_history_size_idx/u);
  assert.equal(database.prepare(`
    SELECT count(*) AS count FROM provider_turn_terminals WHERE payload_bytes > 0
  `).get().count, 200);
  const plan = database.prepare(`
    EXPLAIN QUERY PLAN
    SELECT provider, thread_id, turn_id, committed_at, payload_bytes
    FROM provider_turn_terminals INDEXED BY provider_turn_terminals_recovery_idx
    ORDER BY committed_at DESC, provider, thread_id, turn_id
    LIMIT ?
  `).all(200).map((row) => String(row.detail));
  assert.ok(plan.some((detail) => /provider_turn_terminals_recovery_idx/u.test(detail)), plan.join("\n"));
  assert.ok(plan.every((detail) => !/USE TEMP B-TREE/u.test(detail)), plan.join("\n"));
  database.close();

  await store.commit(completion({
    threadId: "new-thread",
    turnId: "new-turn",
    payload: { marker: "кириллица" },
  }));
  database = new DatabaseSync(databaseFile);
  const created = database.prepare(`
    SELECT payload_json, payload_bytes FROM provider_turn_terminals
    WHERE provider = 'codex' AND thread_id = 'new-thread' AND turn_id = 'new-turn'
  `).get();
  assert.equal(created.payload_bytes, Buffer.byteLength(created.payload_json, "utf8"));
  database.close();
});

test("terminal attachment changes create a new durable revision", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-images-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const terminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });

  const first = await terminal.commit(completion({
    responseAttachments: [{ id: "codex-generated-one.png", type: "image/png" }],
  }));
  const revised = await terminal.commit(completion({
    responseAttachments: [
      { id: "codex-generated-one.png", type: "image/png" },
      { id: "codex-generated-two.png", type: "image/png" },
    ],
  }));

  assert.equal(first.terminal.terminalRevision, 1);
  assert.equal(revised.terminal.terminalRevision, 2);
  assert.deepEqual(revised.terminal.payload.completion.responseAttachments.map((item) => item.id), [
    "codex-generated-one.png",
    "codex-generated-two.png",
  ]);
});

test("delivered terminal repairs generated outputs durably after restart without duplicate replay", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-image-repair-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const firstTerminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  const first = await firstTerminal.commit(completion({
    imageGenerationCount: 3,
    responseAttachments: [],
  }), {
    run: {
      id: "run-image",
      streamId: "stream-image",
      clientUserMessageId: "message-image",
      responseItemId: "response-image",
      userMessages: [{ role: "user", text: "Три варианта" }],
      activities: [{ id: "imagegen-1", status: "completed" }],
    },
  });
  const projected = [];
  const deliveryDependencies = {
    notifications: { values: () => [], markDelivered() {} },
    taskRuns: { forEvent: () => null },
    persistHistory: async (history) => { projected.push(structuredClone(history)); },
    projectTurn: async () => null,
    rememberLastMessage() {},
    rememberSeenTurn() {},
    saveState: async () => {},
    logger: { error() {} },
  };
  const firstDelivery = new TurnEndDeliveryService({
    ...deliveryDependencies,
    terminalCommits: firstTerminal,
  });
  await firstDelivery.deliverOutbox(first.outbox);

  const restartedTerminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  const restartedDelivery = new TurnEndDeliveryService({
    ...deliveryDependencies,
    terminalCommits: restartedTerminal,
  });
  const attachments = [
    { id: "codex-generated-one.png", name: "Изображение", type: "image/png" },
    { id: "codex-generated-two.png", name: "Изображение", type: "image/png" },
    { id: "codex-generated-three.png", name: "Изображение", type: "image/png", missing: true },
  ];
  let resolutions = 0;
  const repair = () => restartedDelivery.reconcileResponseAttachments(completion(), {
    expectedCount: 3,
    resolveAttachments: async () => {
      resolutions += 1;
      return attachments;
    },
  });

  const repaired = await repair();
  const replay = await repair();
  const reopened = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  const durable = await reopened.get(completion());

  assert.equal(repaired.enriched, true);
  assert.equal(repaired.delivered, true);
  assert.equal(repaired.terminal.terminalRevision, 2);
  assert.equal(replay.enriched, false);
  assert.equal(resolutions, 1);
  assert.equal(projected.length, 2);
  assert.deepEqual(projected[1].responseAttachments, attachments);
  assert.equal(projected[1].id, "run-image");
  assert.equal(projected[1].clientUserMessageId, "message-image");
  assert.deepEqual(projected[1].userMessages, [{ role: "user", text: "Три варианта" }]);
  assert.deepEqual(projected[1].activities, [{ id: "imagegen-1", status: "completed" }]);
  assert.deepEqual(durable.payload.completion.responseAttachments, attachments);
  assert.deepEqual(durable.payload.history.responseAttachments, attachments);
  assert.equal(durable.terminalRevision, 2);
  assert.deepEqual(
    (await reopened.pending()).filter((item) => item.channels.projection.state === "pending"),
    [],
  );
});

test("current-shape delayed output repairs one exact count-less terminal after reopen", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-current-image-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const rollout = path.join(dataDir, "rollout.jsonl");
  const origin = completion({ threadId: "thread-origin", turnId: "turn-origin" });
  const unrelated = completion({ threadId: origin.threadId, turnId: "turn-intervening" });
  const initial = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  await initial.commit(origin);
  await initial.commit(unrelated);
  assert.equal(Object.hasOwn(origin, "imageGenerationCount"), false);

  const generatedPaths = ["C:/generated/one.png", "C:/generated/two.png", "C:/generated/three.png"];
  await writeFile(rollout, [
    {
      timestamp: "2026-08-25T12:00:00.000Z",
      type: "event_msg",
      payload: { type: "task_started", turn_id: origin.turnId },
    },
    {
      timestamp: "2026-08-25T12:00:01.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        call_id: "call-image-current",
        input: "await tools.image_gen__imagegen({prompt: 'three variants'})",
        internal_chat_message_metadata_passthrough: { turn_id: origin.turnId },
      },
    },
    {
      timestamp: "2026-08-25T12:00:02.000Z",
      type: "event_msg",
      payload: { type: "task_complete", turn_id: origin.turnId, last_agent_message: "Готово" },
    },
  ].map((entry) => JSON.stringify(entry)).join("\n"), "utf8");

  const thread = {
    id: origin.threadId,
    cwd: "C:/workspace",
    path: rollout,
    updatedAt: "2026-08-25T12:00:00.000Z",
  };
  const auditOptions = (reconcile) => ({
    now: () => Date.parse("2026-08-25T12:05:00.000Z"),
    listPage: async () => ({ data: [], nextCursor: null }),
    discoverHistoricalThreads: async () => [thread],
    readThread: async () => null,
    resolveProject: async () => ({ path: "C:/workspace" }),
    reconcile,
    liveScanBytes: 1024 * 1024,
    auditBytesPerRun: 1024 * 1024,
    auditTimeMs: 10_000,
  });
  const beforeOutput = [];
  const initialAudit = new CodexTerminalAudit(auditOptions(async (_thread, _project, terminal) => {
    beforeOutput.push(terminal);
    return true;
  }));
  await initialAudit.run();
  const checkpointBeforeOutput = initialAudit.snapshot();
  assert.equal(beforeOutput.length, 1);
  assert.equal(beforeOutput[0].turnId, origin.turnId);
  assert.equal(beforeOutput[0].attachmentRepairOnly, undefined);
  assert.deepEqual(checkpointBeforeOutput.positions[0][1].resumeState.imageGenerationCalls, [
    ["call-image-current", origin.turnId],
  ]);

  await appendFile(rollout, `\n${[
    { type: "compacted", payload: { replacement_history: [] } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn-intervening" } },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "Поздний ответ" }],
        internal_chat_message_metadata_passthrough: { turn_id: "turn-intervening" },
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call-image-current",
        output: [
          { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" },
          ...generatedPaths.map((savedPath) => ({
            type: "input_text",
            text: `Generated images are saved to C:/generated as ${savedPath} by default.`,
          })),
        ],
      },
    },
    {
      type: "event_msg",
      payload: {
        type: "image_generation_end",
        status: "completed",
        saved_path: "C:/generated/unkeyed-must-not-migrate.png",
      },
    },
  ].map((entry) => JSON.stringify(entry)).join("\n")}`, "utf8");

  const scan = await scanCodexHistoricalRollout(rollout);
  const originUsage = scan.turns.find((turn) => turn.turnId === origin.turnId);
  const laterUsage = scan.turns.find((turn) => turn.turnId === unrelated.turnId);
  const candidate = scan.attachmentCandidates.find((item) => item.turnId === origin.turnId);
  assert.equal(originUsage.imageGenerationCount, 0);
  assert.equal(laterUsage.imageGenerationCount, 0);
  assert.deepEqual(candidate.generatedImageSources.map((source) => source.value), generatedPaths);
  assert.equal(scan.attachmentCandidates.some((item) => item.turnId === unrelated.turnId), false);
  assert.equal(scan.attachmentCandidates.some((item) => (
    item.generatedImageSources.some((source) => source.value.includes("unkeyed-must-not-migrate"))
  )), false);

  const reopened = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  let imports = 0;
  const reconciliation = new CodexTerminalReconciliationService({
    notifications: { hasDelivered: () => true, get: () => null },
    turnStarts: new Map(),
    workLogStore: {},
    accountingThread: async () => ({}),
    subagentParentTurnId: async () => "",
    readTurnUsage: async () => { throw new Error("repair-only provenance must not reread usage"); },
    taskGitDiff: async () => "",
    dataDir,
    projectTurn: async () => null,
    taskTitle: async () => "",
    defaultChatId: () => 0,
    fallbackMessage: () => "",
    rememberLastMessage() {},
    rememberSeenTurn() {},
    saveState: async () => {},
    deliverNotification: async () => {},
    repairTerminalAttachments: (identity, options) => reopened.enrichResponseAttachments(identity, options),
    resolveTerminalAttachments: async ({ generatedImageSources }) => {
      imports += 1;
      return generatedImageSources.map((source) => ({
        id: `codex-generated-${path.basename(source.value)}`,
        name: "Изображение",
        type: "image/png",
      }));
    },
  });
  const observedCandidates = [];
  const reopenedAudit = new CodexTerminalAudit(auditOptions(async (...args) => {
    const terminal = args[2];
    observedCandidates.push(terminal);
    return await reconciliation.reconcile(...args);
  }));
  reopenedAudit.restore(checkpointBeforeOutput);
  await reopenedAudit.run();
  const afterRepair = reopenedAudit.snapshot();
  const replayedAudit = new CodexTerminalAudit(auditOptions((...args) => reconciliation.reconcile(...args)));
  replayedAudit.restore(afterRepair);
  await replayedAudit.run();

  const finalStore = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  const repaired = await finalStore.get(origin);
  const untouched = await finalStore.get(unrelated);
  assert.equal(imports, 1);
  assert.equal(observedCandidates.length, 1);
  assert.equal(observedCandidates[0].turnId, origin.turnId);
  assert.equal(observedCandidates[0].attachmentRepairOnly, true);
  assert.equal(Object.hasOwn(observedCandidates[0], "expectedCount"), false);
  assert.equal(repaired.terminalRevision, 2);
  assert.deepEqual(repaired.payload.completion.responseAttachments.map((item) => item.id), [
    "codex-generated-one.png",
    "codex-generated-two.png",
    "codex-generated-three.png",
  ]);
  assert.deepEqual(repaired.payload.history.responseAttachments, repaired.payload.completion.responseAttachments);
  assert.equal(untouched.terminalRevision, 1);
  assert.deepEqual(untouched.payload.completion.responseAttachments ?? [], []);
});

test("current exec ImageGen result repairs exact empty terminal and survives reopen", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-current-imagegen-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const rollout = path.join(dataDir, "rollout-current-imagegen.jsonl");
  const identity = {
    provider: "codex",
    threadId: "thread-current-imagegen",
    turnId: "turn-current-imagegen",
  };
  const generatedPath = "C:/generated/dragon.png";
  const exact = (payload) => ({
    ...payload,
    internal_chat_message_metadata_passthrough: { turn_id: identity.turnId },
  });
  await writeFile(rollout, `${[
    { type: "event_msg", payload: { type: "task_started", turn_id: identity.turnId } },
    {
      type: "response_item",
      payload: exact({
        type: "custom_tool_call",
        name: "exec",
        call_id: "call-current-imagegen",
        input: "const output = await tools.image_gen__imagegen({prompt: 'dragon'}); generatedImage(output);",
      }),
    },
    {
      type: "response_item",
      payload: exact({
        type: "custom_tool_call_output",
        call_id: "call-current-imagegen",
        output: [
          { type: "input_text", text: "Script completed" },
          { type: "input_image", image_url: "data:image/png;base64,b3V0cHV0" },
          {
            type: "input_text",
            text: `Generated images are saved to C:/generated as ${generatedPath} by default.`,
          },
        ],
      }),
    },
    {
      type: "response_item",
      payload: exact({
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "Вот дракон." }],
      }),
    },
    {
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: identity.turnId,
        last_agent_message: "Вот дракон.",
      },
    },
  ].map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");

  const emptyTerminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  await emptyTerminal.commit(completion({
    ...identity,
    finalAnswer: "Вот дракон.",
    imageGenerationCount: null,
    responseAttachments: [],
  }), {
    run: { id: "run-current-imagegen", userMessages: [{ role: "user", text: "нарисуй дракона" }] },
  });

  const usageResult = await readCodexTurnUsage(rollout, identity.turnId, { attempts: 1 });
  assert.equal(usageResult.imageGenerationCount, 0);
  assert.deepEqual(usageResult.generatedImageSources, [
    { type: "generated-path", value: generatedPath },
  ]);

  const repairOwner = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  let imports = 0;
  const reconciliation = new CodexTerminalReconciliationService({
    notifications: {
      hasDelivered: () => true,
      get: () => null,
      takePendingMessage: () => null,
    },
    turnStarts: new Map(),
    workLogStore: { getTurn: async () => null },
    accountingThread: async (thread) => ({
      threadId: thread.id,
      parentThreadId: "",
      thread,
      isSubagent: false,
    }),
    subagentParentTurnId: async () => "",
    readTurnUsage: async () => usageResult,
    taskGitDiff: async () => "",
    dataDir,
    changedFilesForRun: () => [],
    projectTurn: async () => null,
    taskTitle: async () => "",
    defaultChatId: () => 0,
    fallbackMessage: () => "",
    rememberLastMessage() {},
    rememberSeenTurn() {},
    saveState: async () => {},
    deliverNotification: async () => {},
    repairTerminalAttachments: (target, options) => (
      repairOwner.enrichResponseAttachments(target, options)
    ),
    resolveTerminalAttachments: async ({ generatedImageSources }) => {
      imports += 1;
      return generatedImageSources.map((source) => ({
        id: `codex-generated-${path.basename(source.value)}`,
        name: "Изображение",
        type: "image/png",
      }));
    },
  });
  assert.equal(await reconciliation.reconcile(
    { id: identity.threadId, path: rollout },
    { path: "C:/workspace" },
    {
      turnId: identity.turnId,
      status: "completed",
      completedAt: "2026-08-25T12:00:00.000Z",
      authoritative: true,
      usageResult,
    },
  ), true);

  const reopened = await new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  }).get(identity);
  assert.equal(imports, 1);
  assert.equal(reopened.terminalRevision, 2);
  assert.deepEqual(reopened.payload.completion.responseAttachments, [{
    id: "codex-generated-dragon.png",
    name: "Изображение",
    type: "image/png",
  }]);
  assert.deepEqual(
    reopened.payload.history.responseAttachments,
    reopened.payload.completion.responseAttachments,
  );
});

test("v15 EOF audit migrates once and repairs delivered current ImageGen output", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-v15-image-migration-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const rollout = path.join(dataDir, "rollout-v15.jsonl");
  const origin = completion({ threadId: "thread-v15", turnId: "turn-v15" });
  const generatedPath = "C:/generated/v15-output.png";
  const rolloutText = [
    {
      timestamp: "2026-08-25T12:00:00.000Z",
      type: "event_msg",
      payload: { type: "task_started", turn_id: origin.turnId },
    },
    {
      timestamp: "2026-08-25T12:00:01.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        call_id: "call-image-v15",
        input: "await tools.image_gen__imagegen({prompt: 'one output'})",
        internal_chat_message_metadata_passthrough: { turn_id: origin.turnId },
      },
    },
    {
      timestamp: "2026-08-25T12:00:02.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call-image-v15",
        output: [
          { type: "input_image", image_url: "data:image/png;base64,aW5wdXQ=" },
          {
            type: "input_text",
            text: `Generated images are saved to C:/generated as ${generatedPath} by default.`,
          },
        ],
        internal_chat_message_metadata_passthrough: { turn_id: origin.turnId },
      },
    },
    {
      timestamp: "2026-08-25T12:00:03.000Z",
      type: "event_msg",
      payload: { type: "task_complete", turn_id: origin.turnId, last_agent_message: "Готово" },
    },
  ].map((entry) => JSON.stringify(entry)).join("\n");
  await writeFile(rollout, rolloutText, "utf8");

  const initialTerminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  const initialCommit = await initialTerminal.commit(origin, {
    run: {
      id: "run-v15",
      streamId: "stream-v15",
      clientUserMessageId: "message-v15",
      responseItemId: "response-v15",
      userMessages: [{ role: "user", text: "Нарисуй изображение" }],
    },
  });
  const historyProjections = [];
  const deliveryDependencies = {
    notifications: { values: () => [], markDelivered() {} },
    taskRuns: { forEvent: () => null },
    persistHistory: async (history) => { historyProjections.push(structuredClone(history)); },
    projectTurn: async () => null,
    rememberLastMessage() {},
    rememberSeenTurn() {},
    saveState: async () => {},
    logger: { error() {} },
  };
  const initialDelivery = new TurnEndDeliveryService({
    ...deliveryDependencies,
    terminalCommits: initialTerminal,
  });
  await initialDelivery.deliverOutbox(initialCommit.outbox);

  const reopenedTerminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  const reopenedDelivery = new TurnEndDeliveryService({
    ...deliveryDependencies,
    terminalCommits: reopenedTerminal,
  });
  let imports = 0;
  let historicalScans = 0;
  let historicalUsage = null;
  const reconciliation = new CodexTerminalReconciliationService({
    notifications: { hasDelivered: () => true, get: () => null },
    turnStarts: new Map(),
    workLogStore: {
      getTurn: async () => historicalUsage && ({
        provisional: false,
        usageReported: historicalUsage.reported === true,
        usage: historicalUsage.usage,
        estimatedCredits: historicalUsage.estimatedCredits,
        estimateKind: historicalUsage.estimateKind,
        imageGenerationCount: historicalUsage.imageGenerationCount,
        model: historicalUsage.model,
        serviceTier: historicalUsage.serviceTier,
        contextProbe: false,
      }),
    },
    accountingThread: async () => ({}),
    subagentParentTurnId: async () => "",
    readTurnUsage: async () => { throw new Error("v15 migration must use scanned exact-turn usage"); },
    taskGitDiff: async () => "",
    dataDir,
    projectTurn: async () => null,
    taskTitle: async () => "",
    defaultChatId: () => 0,
    fallbackMessage: () => "",
    rememberLastMessage() {},
    rememberSeenTurn() {},
    saveState: async () => {},
    deliverNotification: async () => {},
    repairTerminalAttachments: (identity, options) => (
      reopenedDelivery.reconcileResponseAttachments(identity, options)
    ),
    resolveTerminalAttachments: async ({ generatedImageSources }) => {
      imports += 1;
      assert.deepEqual(generatedImageSources, [
        { type: "generated-path", value: generatedPath },
      ]);
      return [{
        id: "codex-generated-v15-output.png",
        name: "Изображение",
        type: "image/png",
      }];
    },
    logger: { log() {}, error() {} },
  });
  const discoveredThread = {
    id: origin.threadId,
    cwd: "C:/workspace",
    path: rollout,
    updatedAt: "2026-08-25T12:00:03.000Z",
  };
  const auditOptions = {
    now: () => Date.parse("2026-08-25T12:05:00.000Z"),
    listPage: async () => ({ data: [], nextCursor: null }),
    discoverHistoricalThreads: async () => [discoveredThread],
    resolveProject: async () => ({ path: "C:/workspace" }),
    reconcile: (...args) => reconciliation.reconcile(...args),
    scanHistoricalFile: async (thread) => {
      historicalScans += 1;
      const scan = await scanCodexHistoricalRollout(thread.path);
      historicalUsage = scan.turns.find((turn) => turn.turnId === origin.turnId) ?? null;
      return scan;
    },
    shouldRunAudit: () => true,
    shouldRunHistoricalBackfill: () => true,
    prepareHistoricalBackfill: async () => ({ backupFile: "v15-migration.sqlite" }),
    flushHistoricalProjection: async () => {},
    liveScanBytes: 16 * 1024,
    auditBytesPerRun: 16 * 1024,
    auditTimeMs: 10_000,
  };
  const eofOffset = Buffer.byteLength(rolloutText, "utf8");
  const preFixV15Snapshot = {
    version: 15,
    completedThrough: "2026-08-25T12:04:00.000Z",
    positions: [[origin.threadId, {
      path: rollout,
      offset: eofOffset,
      resumeState: { turns: [], activeTurnIds: [], imageGenerationCalls: [] },
    }]],
    pendingTurns: [],
    historicalSubagentBackfill: {
      pending: false,
      initialized: true,
      prepared: true,
      backupFile: "pre-fix-v15.sqlite",
      totalFiles: 1,
      completedFiles: 1,
      processedTurns: 1,
      projectionPending: false,
      queue: [],
      processedTurnIdentities: [`${origin.threadId}\0${origin.turnId}`],
    },
  };

  const migratedAudit = new CodexTerminalAudit(auditOptions);
  migratedAudit.restore(preFixV15Snapshot);
  assert.equal(migratedAudit.snapshot().historicalSubagentBackfill.pending, true);
  const persistedAuditSnapshots = [];
  const scheduler = createCodexTerminalAuditScheduler({
    codexTerminalAudit: migratedAudit,
    codexTransport: { running: false },
    saveState: async () => persistedAuditSnapshots.push(migratedAudit.snapshot()),
    isStopping: () => false,
    runtimeTimers: { schedule: () => true },
  });
  await scheduler.auditNow();
  const migratedSnapshot = migratedAudit.snapshot();

  const currentAuditVersion = new CodexTerminalAudit({}).snapshot().version;
  assert.equal(migratedSnapshot.version, currentAuditVersion);
  assert.equal(migratedSnapshot.historicalSubagentBackfill.pending, false);
  assert.equal(migratedSnapshot.historicalSubagentBackfill.completedFiles, 1);
  assert.equal(historicalScans, 1);
  assert.equal(historicalUsage.imageGenerationCount, 0);
  assert.equal(imports, 1);
  assert.equal(historyProjections.length, 2);
  assert.equal(persistedAuditSnapshots.length, 1);
  assert.equal(persistedAuditSnapshots[0].version, currentAuditVersion);
  assert.equal(persistedAuditSnapshots[0].historicalSubagentBackfill.pending, false);
  assert.deepEqual(historyProjections[1].responseAttachments.map((item) => item.id), [
    "codex-generated-v15-output.png",
  ]);

  const rebornAudit = new CodexTerminalAudit(auditOptions);
  rebornAudit.restore(migratedSnapshot);
  await rebornAudit.run();
  await rebornAudit.run();
  assert.equal(historicalScans, 1);
  assert.equal(imports, 1);
  assert.equal(historyProjections.length, 2);

  const hydrated = await new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  }).get(origin);
  assert.equal(hydrated.terminalRevision, 2);
  assert.deepEqual(hydrated.payload.completion.responseAttachments.map((item) => item.id), [
    "codex-generated-v15-output.png",
  ]);
  assert.deepEqual(
    hydrated.payload.history.responseAttachments,
    hydrated.payload.completion.responseAttachments,
  );
});

test("attachment repair retries CAS and preserves a newer terminal completion", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-image-race-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const terminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  const racingTerminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  await terminal.commit(completion({ responseAttachments: [] }), {
    run: { id: "run-before", userMessages: [{ role: "user", text: "До гонки" }] },
  });
  let releaseResolver;
  let resolverStarted;
  const started = new Promise((resolve) => { resolverStarted = resolve; });
  const gate = new Promise((resolve) => { releaseResolver = resolve; });
  const repairing = terminal.enrichResponseAttachments(completion(), {
    expectedCount: 1,
    resolveAttachments: async () => {
      resolverStarted();
      await gate;
      return [{ id: "codex-generated-late.png", type: "image/png" }];
    },
  });
  await started;
  await racingTerminal.commit(completion({ finalAnswer: "Newer final answer" }), {
    run: { id: "run-after", userMessages: [{ role: "user", text: "После гонки" }] },
  });
  releaseResolver();

  const result = await repairing;
  const durable = await terminal.get(completion());
  assert.equal(result.enriched, true);
  assert.equal(durable.terminalRevision, 3);
  assert.equal(durable.payload.completion.finalAnswer, "Newer final answer");
  assert.equal(durable.payload.history.id, "run-after");
  assert.deepEqual(durable.payload.history.userMessages, [{ role: "user", text: "После гонки" }]);
  assert.deepEqual(durable.payload.history.responseAttachments, [
    { id: "codex-generated-late.png", type: "image/png" },
  ]);
});

test("late attachment repair revises only the exact originating terminal", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-image-owner-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const terminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  const origin = completion({
    turnId: "turn-origin",
    finalAnswer: "Original final",
    imageGenerationCount: 2,
    responseAttachments: [],
  });
  const intervening = completion({
    turnId: "turn-intervening",
    finalAnswer: "Intervening final",
    responseAttachments: [],
  });
  await terminal.commit(origin, {
    run: { id: "run-origin", userMessages: [{ role: "user", text: "Generate" }] },
  });
  await terminal.commit(intervening, {
    run: { id: "run-intervening", userMessages: [{ role: "user", text: "Next" }] },
  });
  const generated = [
    { id: "codex-generated-origin-one.png", type: "image/png" },
    { id: "codex-generated-origin-two.png", type: "image/png" },
  ];

  const repaired = await terminal.enrichResponseAttachments(origin, {
    expectedCount: 2,
    resolveAttachments: async () => generated,
  });
  const reopened = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  const durableOrigin = await reopened.get(origin);
  const durableIntervening = await reopened.get(intervening);

  assert.equal(repaired.enriched, true);
  assert.equal(durableOrigin.terminalRevision, 2);
  assert.deepEqual(durableOrigin.payload.completion.responseAttachments, generated);
  assert.deepEqual(durableOrigin.payload.history.responseAttachments, generated);
  assert.equal(durableIntervening.terminalRevision, 1);
  assert.equal(durableIntervening.finalAnswer, "Intervening final");
  assert.deepEqual(durableIntervening.payload.completion.responseAttachments, []);
  assert.deepEqual(durableIntervening.payload.history.responseAttachments, []);
});

test("authoritative output repair replaces input and view image descriptors", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-image-scope-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const terminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  await terminal.commit(completion({
    imageGenerationCount: 2,
    responseAttachments: [
      { id: "codex-viewed-reference.png", type: "image/png" },
      { id: "codex-displayed-input.png", type: "image/png" },
    ],
  }));

  await terminal.enrichResponseAttachments(completion(), {
    expectedCount: 2,
    resolveAttachments: async () => [
      { id: "codex-generated-one.png", type: "image/png" },
      { id: "codex-generated-two.png", type: "image/png" },
    ],
  });

  const durable = await terminal.get(completion());
  assert.deepEqual(durable.payload.completion.responseAttachments.map((item) => item.id), [
    "codex-generated-one.png",
    "codex-generated-two.png",
  ]);
});

test("missing projection ACK repeats one revision without repeating provider effect", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-outbox-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const terminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  let providerEffects = 0;
  let projections = 0;
  const providerCompletion = async () => {
    providerEffects += 1;
    return terminal.commit(completion());
  };
  const committed = await providerCompletion();

  const dependencies = {
    notifications: { values: () => [], markDelivered() {} },
    terminalCommits: terminal,
    taskRuns: { forEvent: () => null },
    persistHistory: async (_run, options) => {
      assert.equal(options.terminalRevision, 1);
    },
    projectTurn: async (value) => {
      projections += 1;
      assert.equal(value.terminalRevision, 1);
    },
    rememberLastMessage() {},
    rememberSeenTurn() {},
    logger: { error() {} },
  };
  const interrupted = new TurnEndDeliveryService({
    ...dependencies,
    saveState: async () => { throw new Error("crash before ACK"); },
  });
  await assert.rejects(interrupted.deliverOutbox(committed.outbox), /crash before ACK/u);
  assert.equal((await terminal.pending())[0].attempts, 1);

  const restarted = new TurnEndDeliveryService({
    ...dependencies,
    saveState: async () => {},
  });
  await restarted.retryPending();

  assert.equal(providerEffects, 1);
  assert.equal(projections, 2);
  assert.deepEqual(await terminal.pending(), []);
});

test("startup pending reconciliation repairs a command left started after terminal commit", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-command-"));
  const ledger = new MessageCommandLedgerStore({ dataDir });
  context.after(async () => {
    ledger.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  ledger.accept({
    item: { clientUserMessageId: "message-1", createdAt: "2026-08-25T12:00:00.000Z" },
    destination: "queued",
    receipt: { clientUserMessageId: "message-1", fingerprint: "fingerprint-1" },
  });
  ledger.transition({ clientUserMessageId: "message-1", state: "started" });
  let transitionUnavailable = true;
  const terminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
    messageCommands: {
      transitionMessageCommand: (value) => {
        if (transitionUnavailable) throw new Error("simulated cross-database crash");
        return ledger.transition(value);
      },
    },
    logger: { error() {} },
  });

  const committed = await terminal.commit(completion(), {
    run: { id: "run-1", clientUserMessageId: "message-1" },
  });
  assert.equal(committed.commandReconciled, false);
  assert.equal(ledger.get("message-1").state, "started");

  transitionUnavailable = false;
  assert.equal((await terminal.pendingProjections()).length, 1);
  assert.equal(ledger.get("message-1").state, "started", "projection-only enumeration cannot reconcile commands");
  await terminal.pending();
  assert.equal(ledger.get("message-1").state, "completed");
  assert.equal(ledger.get("message-1").result.terminalRevision, 1);
});

test("Telegram channel intent survives projection ACK and records uncertain then acked", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-channel-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const terminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  const committed = await terminal.commit(completion(), {
    channelIntents: {
      telegram: {
        requested: true,
        run: { provider: "codex", threadId: "thread-1", turnId: "turn-1", chatId: 7 },
        message: "Final answer",
      },
    },
  });
  assert.equal(committed.outbox.channels.telegram.state, "intent");

  const projection = await terminal.claim(committed.outbox);
  await terminal.acknowledge(projection);
  assert.equal((await terminal.pending())[0].channels.projection.state, "delivered");
  assert.equal((await terminal.pending())[0].channels.telegram.state, "intent");
  assert.deepEqual(await terminal.pendingProjections(), []);

  const materialized = [];
  const restarted = new TurnEndDeliveryService({
    notifications: { values: () => [], markDelivered() {} },
    terminalCommits: terminal,
    taskRuns: { forEvent: () => null },
    persistHistory: async () => assert.fail("delivered projection must not repeat"),
    projectTurn: async () => assert.fail("delivered projection must not repeat"),
    finalizeRunDelivery: async (run, options) => materialized.push({ run, options }),
    rememberLastMessage() {},
    rememberSeenTurn() {},
    saveState: async () => {},
    logger: { error() {} },
  });
  await restarted.retryPending();
  assert.equal(materialized.length, 1);
  assert.equal(materialized[0].options.terminalIntent.terminalRevision, 1);

  const uncertain = await terminal.markChannelUncertain(committed.outbox, { deliveryId: "delivery-1" });
  assert.equal(uncertain.channels.telegram.state, "uncertain");
  const acked = await terminal.acknowledgeChannel(committed.outbox, { deliveryId: "delivery-1" });
  assert.equal(acked.channels.telegram.state, "acked");
  assert.deepEqual(await terminal.pending(), []);
});

test("a silent correction cannot revoke a pending Telegram terminal intent", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-intent-correction-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const terminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
  });
  const first = await terminal.commit(completion(), {
    channelIntents: {
      telegram: {
        requested: true,
        run: { provider: "codex", threadId: "thread-1", turnId: "turn-1", chatId: 7 },
        message: "Final answer",
      },
    },
  });

  const duplicate = await terminal.commit(completion());
  assert.equal(duplicate.terminal.terminalRevision, 1);
  assert.equal(duplicate.outbox.channels.telegram.state, "intent");

  const corrected = await terminal.commit(completion({ finalAnswer: "Corrected final answer" }));
  assert.equal(corrected.terminal.terminalRevision, 2);
  assert.equal(corrected.outbox.channels.telegram.state, "intent");
  assert.equal(corrected.outbox.channels.telegram.intent.message, "Corrected final answer");
});

test("preceding completion time is limited to the same current terminal and chronological bounds", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "agent-hub-terminal-preceding-date-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const terminal = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) });
  const first = completion({ startedAt: "2026-08-25T11:59:00.000Z" });
  await terminal.commit(first);
  const { outbox } = await terminal.commit({
    ...first, finalAnswer: "reconciled", completedAt: null,
  });
  assert.equal(await terminal.precedingProjectionCompletedAt(outbox), first.completedAt);
  assert.equal(await terminal.precedingProjectionCompletedAt({ ...outbox, threadId: "foreign" }), null);

  const changedStatus = await terminal.commit({
    ...first, status: "failed", finalAnswer: "later failure", completedAt: null,
  });
  assert.equal(await terminal.precedingProjectionCompletedAt(outbox), null);
  assert.equal(await terminal.precedingProjectionCompletedAt(changedStatus.outbox), null);

  const lateStartBase = { ...first, turnId: "another-turn" };
  await terminal.commit(lateStartBase);
  const lateStart = await terminal.commit({
    ...lateStartBase, finalAnswer: "reconciled", completedAt: null, startedAt: "2026-08-25T12:01:00.000Z",
  });
  assert.equal(await terminal.precedingProjectionCompletedAt(lateStart.outbox), null);
});

test("startup admits only the current command revision before and after legacy channel migration", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-legacy-command-revisions-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const seed = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) });
  const turn = completion({ clientUserMessageId: "legacy-command" });
  const first = await seed.commit(turn);
  await seed.acknowledge(await seed.claim(first.outbox));
  await seed.commit({ ...turn, finalAnswer: "Intermediate" });
  await seed.commit({ ...turn, finalAnswer: "Current" });

  const database = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
  try {
    database.exec(`
      UPDATE provider_turn_terminal_outbox AS outbox SET payload_json = (
        SELECT terminal.payload_json FROM provider_turn_terminals AS terminal
        WHERE (terminal.provider, terminal.thread_id, terminal.turn_id, terminal.terminal_revision) =
          (outbox.provider, outbox.thread_id, outbox.turn_id, outbox.terminal_revision)
      ) WHERE payload_json = '';
      DROP INDEX provider_turn_terminal_outbox_command_intent_idx;
      DROP INDEX IF EXISTS provider_turn_terminal_outbox_legacy_command_idx;
      ALTER TABLE provider_turn_terminal_outbox DROP COLUMN command_state;
      ALTER TABLE provider_turn_terminal_outbox DROP COLUMN command_client_user_message_id;
      ALTER TABLE provider_turn_terminal_outbox DROP COLUMN command_last_error;
      ALTER TABLE provider_turn_terminal_outbox DROP COLUMN command_updated_at;
    `);
    const store = new ProviderTurnTerminalStore({ dataDir });
    const page = await store.startupPendingCommands();
    assert.deepEqual(page.map(item => [item.terminalRevision, item.channels.command.state]), [[3, "intent"]]);
    const oldStates = () => database.prepare(`
      SELECT state, command_state FROM provider_turn_terminal_outbox WHERE terminal_revision < 3 ORDER BY terminal_revision
    `).all().map(row => [row.state, row.command_state]);
    assert.deepEqual(oldStates(), [["delivered", "not-required"], ["superseded", "not-required"]]);

    // Earlier migrations also assigned a command intent to obsolete revisions.
    database.exec("UPDATE provider_turn_terminal_outbox SET command_state = 'intent' WHERE terminal_revision < 3");
    const reconciled = [];
    const terminal = new TerminalTurnCommitService({ store, messageCommands: {
      transitionMessageCommand(command) {
        reconciled.push(command.result.terminalRevision);
        return { changed: true, record: { state: "completed" } };
      },
    } });
    assert.deepEqual(await terminal.reconcileStartupCommands(), { reconciled: 1 });
    assert.deepEqual(await store.startupPendingCommands(), []);
    assert.deepEqual(reconciled, [3]);
    assert.deepEqual(oldStates(), [["delivered", "intent"], ["superseded", "intent"]]);
    const [pending] = await store.pendingProjections();
    assert.equal(pending.terminalRevision, 3);
    assert.equal(pending.channels.command.state, "acked");
    assert.equal(pending.state, "pending");
  } finally {
    database.close();
  }
});

test("opening the terminal owner reads only legacy command identities and retains exact channel decisions", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-legacy-command-"));
  let database;
  t.after(async () => {
    database?.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const seed = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) });
  const cases = [
    ["preferred", "  history  ", "completion", "history"],
    ["fallback", null, "  completion  ", "completion"],
    ["empty", "", "unused", null],
    ["nul", "bad\0id", "unused", null],
    ["wide", "😀".repeat(101), "unused", null],
    ["ordinary", null, null, null],
    ["malformed", null, null, null],
    ["acked", null, null, null],
  ];
  for (const [turnId] of cases) await seed.commit(completion({ turnId }));
  database = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
  database.exec("DROP INDEX IF EXISTS provider_turn_terminal_outbox_legacy_command_idx");
  const update = database.prepare(`UPDATE provider_turn_terminal_outbox SET command_state=?,
    command_updated_at=NULL, command_client_user_message_id=NULL, payload_json=? WHERE turn_id=?`);
  const sentinel = "unrelated-legacy-body-".repeat(2048);
  for (const [turnId, history, completionId] of cases) {
    const payload = JSON.stringify({ history: { clientUserMessageId: history },
      completion: { clientUserMessageId: completionId }, finalAnswer: sentinel });
    update.run(turnId === "acked" ? "acked" : "not-required",
      turnId === "malformed" ? "{invalid" : payload, turnId);
  }
  const originalParse = JSON.parse;
  const parses = [];
  t.mock.method(JSON, "parse", (value, ...args) => {
    if (typeof value === "string" && value.includes(sentinel)) parses.push(value.length);
    return originalParse(value, ...args);
  });
  for (let pass = 0; pass < 2; pass++) {
    const store = new ProviderTurnTerminalStore({ dataDir });
    await store.committedProjectionKeys([completion({ turnId: "preferred" })]);
    for (const [turnId, , , id] of cases) {
      const row = database.prepare(`SELECT command_state, command_client_user_message_id
        FROM provider_turn_terminal_outbox WHERE turn_id=?`).get(turnId);
      assert.equal(row.command_state, id ? "intent" : turnId === "acked" ? "acked" : "not-required", turnId);
      assert.equal(row.command_client_user_message_id, id, turnId);
    }
    assert.deepEqual(parses, []);
  }
});

test("startup reconciles every page of command intents without touching pending history", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-startup-pages-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let available = false;
  const store = new ProviderTurnTerminalStore({ dataDir });
  const terminal = new TerminalTurnCommitService({ store, logger: { error() {} },
    messageCommands: { transitionMessageCommand: async () => {
      if (!available) throw new Error("ledger unavailable");
      return { changed: true, record: { state: "completed" } };
    } },
  });
  const owner = new TurnEndDeliveryService({
    terminalCommits: terminal, taskRuns: { forEvent: () => null },
    persistHistory: async () => assert.fail("history must stay in the background"),
  });
  for (let i = 0; i < 101; i++) {
    await terminal.commit(completion({ turnId: String(i).padStart(3, "0"), clientUserMessageId: `original-${i}` }));
  }
  await assert.rejects(owner.prepareStartupCommandAdmission(), /Cannot reconcile startup command/);
  available = true;
  assert.equal((await owner.prepareStartupCommandAdmission()).reconciled, 101);
  assert.equal((await store.pendingProjections({ limit: 101 })).length, 101);
});

test("pre-title ready entries retain their addresses until background recovery fills their titles", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-ready-title-upgrade-"));
  const terminal = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) });
  const reader = new TaskReadStateStore({ dataDir });
  try {
    for (let i = 0; i < 10; i++) await terminal.commit(completion({ turnId: "old-" + i, finalAnswer: "Title " + i }));
    const db = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
    try {
      db.exec("DROP TRIGGER ready_answer_title_prepared_insert; DROP TRIGGER ready_answer_title_prepared_update; DROP TRIGGER ready_answer_title_delete; DROP TABLE ready_answer_title");
    } finally { db.close(); }
    await reader.initialize();
    const queue = () => reader.readyAnswers("codex", "thread-1", null);
    const old = queue();
    assert.equal(old.length, 10);
    assert.ok(old.every(entry => entry.title === undefined));
    const initial = reader.readyAnswerRevision;
    await terminal.backfillReadyAnswerTitles();
    const filled = queue();
    assert.deepEqual(filled.map(({title, ...address}) => address), old);
    assert.deepEqual(filled.map(entry => entry.title), old.map(entry => "Title " + entry.turnId.slice(4)));
    const version = reader.readyAnswerRevision;
    assert.ok(version > initial);
    await terminal.backfillReadyAnswerTitles();
    assert.equal(reader.readyAnswerRevision, version);
  } finally {
    await reader.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a delivered replacement opens and acknowledges the same revision even when an older writer left a stale ready entry", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-stale-ready-"));
  const reader = new TaskReadStateStore({ dataDir });
  const terminal = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) });
  await reader.initialize();
  const db = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
  t.after(async () => { db.close(); await reader.close(); await rm(dataDir, { recursive: true, force: true }); });
  const original = completion();
  const account = { accountId: "owner", provider: original.provider, threadId: original.threadId };
  await terminal.commit(original);
  const marker = { ...account, answerAt: original.completedAt, answerTurnId: original.turnId };
  const previous = await reader.markRead({ ...marker, answerRevision: 1 });
  const replacement = await terminal.commit({ ...original, finalAnswer: "Replacement" });
  await terminal.acknowledge(await terminal.claim(replacement.outbox));
  const withdrawn = { ...original, turnId: "withdrawn" };
  await terminal.commit(withdrawn);
  const empty = await terminal.commit({ ...withdrawn, finalAnswer: "" });
  await terminal.acknowledge(await terminal.claim(empty.outbox));
  db.prepare("INSERT INTO ready_answer_index VALUES (?, ?, ?, 1, ?, 0)")
    .run(original.provider, original.threadId, withdrawn.turnId, Date.parse(original.completedAt));
  db.exec("UPDATE ready_answer_index SET revision=1");
  // Reopen a database produced before the discrepancy index existed. The obsolete
  // time is before this cursor even though the replacement belongs after it.
  await reader.close();
  db.exec(`DROP TRIGGER stale_ready_terminal_update; DROP TRIGGER stale_ready_index_delete;
    DROP TRIGGER stale_ready_index_insert; DROP TRIGGER stale_ready_index_update; DROP TABLE stale_ready_answer;
    UPDATE ready_answer_index SET completed_ms=1`);
  await reader.initialize();
  const queue = () => reader.readyAnswers(account.provider, account.threadId, previous);
  const current = reader.committedAnswer(original);
  assert.equal(current.terminalRevision, 2);
  assert.deepEqual(queue().map(item => [item.revision, item.title]), [[2, current.text]]);
  const otherCursor = { ...previous, answerTurnId: "earlier", answerAtMs: previous.answerAtMs - 1 };
  assert.deepEqual(reader.readyAnswers(account.provider, account.threadId, otherCursor).map(item => item.turnId), [original.turnId]);
  assert.equal(await reader.markRead({ ...marker, answerRevision: 1 }), null);
  const exec = DatabaseSync.prototype.exec;
  const trap = t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    if (sql === "BEGIN IMMEDIATE") {
      this.function("json_extract", { varargs: true }, () => { throw new Error("Ready-answer repair decoded JSON under the writer"); });
    }
    return exec.call(this, sql);
  });
  try {
    await terminal.backfillReadyAnswerTitles();
  } finally { trap.mock.restore(); }
  assert.equal(db.prepare("SELECT prefix FROM ready_answer_title WHERE turn_id=? AND revision=2")
    .get(original.turnId)?.prefix, "Replacement");
  assert.deepEqual(db.prepare("SELECT turn_id,revision FROM ready_answer_index").all().map(row => [row.turn_id, row.revision]),
    [[original.turnId, current.terminalRevision]]);
  assert.deepEqual(reader.get(account), previous);
  assert.equal((await reader.markRead({ ...marker, answerRevision: current.terminalRevision })).answerRevision, 2);
});

test("legacy sparse revision opens at its proven time before recovery and survives exact ACK", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-sparse-answer-"));
  const reader = new TaskReadStateStore({ dataDir });
  await reader.initialize();
  const terminal = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) });
  const prior = completion({ startedAt: "2026-08-25T11:59:00.000Z" });
  const emptyVersion = reader.readyAnswerRevision;
  await terminal.commit(prior);
  assert.ok(reader.readyAnswerRevision > emptyVersion);
  const corrected = await terminal.commit({ ...prior, finalAnswer: "Corrected", completedAt: null });
  const db = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
  try {
    // Older builds retained the undated correction while the prior outbox kept its exact time.
    db.exec(`UPDATE provider_turn_terminals SET payload_json=json_set(payload_json,
      '$.completion.completedAt',NULL,'$.lastMessage.updatedAt',NULL),
      last_message_json=json_set(last_message_json,'$.updatedAt',NULL);
      UPDATE provider_turn_terminal_outbox AS outbox SET payload_json=CASE WHEN payload_json='' THEN (
        SELECT terminal.payload_json FROM provider_turn_terminals AS terminal
        WHERE (terminal.provider, terminal.thread_id, terminal.turn_id, terminal.terminal_revision) =
          (outbox.provider, outbox.thread_id, outbox.turn_id, outbox.terminal_revision)
      ) ELSE json_set(payload_json,'$.completion.completedAt',NULL,'$.lastMessage.updatedAt',NULL) END
      WHERE terminal_revision=2;
      DELETE FROM ready_answer_index`);
    const payload = () => db.prepare("SELECT payload_json FROM provider_turn_terminals").get().payload_json;
    const original = payload();
    const ready = () => reader.readyAnswers(prior.provider, prior.threadId, null);
    const expected = { provider: prior.provider, threadId: prior.threadId, turnId: prior.turnId,
      revision: 2, completedAt: prior.completedAt, title: "Corrected" };
    assert.deepEqual(ready(), [expected]);
    assert.equal(reader.committedAnswer(prior).text, "Corrected");
    const claimed = await terminal.claim(corrected.outbox);
    assert.deepEqual(ready(), [expected]);
    await terminal.acknowledge(claimed);
    assert.deepEqual(ready(), [expected]);
    assert.equal(payload(), original);
    const visibleVersion = reader.readyAnswerRevision;
    assert.equal((await terminal.commit({ ...prior, finalAnswer: "Corrected", completedAt: null })).created, false);
    assert.equal(reader.readyAnswerRevision, visibleVersion);
    const replacement = await terminal.commit({ ...prior, finalAnswer: "New revision" });
    assert.equal(await terminal.acknowledge(claimed), null);
    assert.equal(ready()[0].revision, replacement.terminal.terminalRevision);
    assert.equal(ready()[0].title, "New revision");
    const undated = { ...prior, turnId: "no-time", completedAt: null };
    await terminal.commit(undated);
    assert.equal(reader.committedAnswer(undated), null);
    assert.equal(ready().length, 1);
  } finally {
    db.close();
    await reader.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("ready status survives old schema, old writer, exact corrections and reopen", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-ready-status-upgrade-"));
  const owner = new ProviderTurnTerminalStore({ dataDir });
  const terminal = new TerminalTurnCommitService({ store: owner });
  const reader = new TaskReadStateStore({ dataDir });
  t.after(async () => { await reader.close(); await rm(dataDir, { recursive: true, force: true }); });
  const before = completion({ turnId: "status-revision", finalAnswer: "First answer" });
  await terminal.commit(before);
  const failed = await terminal.commit({ ...before, status: "failed", terminalFailureCode: "cyber_policy", finalAnswer: "Failed revision" });
  const legacy = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
  try {
    // Predecessor schema has seven positional pending columns and six indexed
    // columns. Reinstall the compact title shape it can write.
    legacy.exec(`
      DROP TRIGGER ready_status_legacy_indexed; DROP TRIGGER ready_status_legacy_corrected;
      DROP TRIGGER ready_status_legacy_pending; DROP TRIGGER ready_status_pending_retired;
      DROP TRIGGER ready_answer_title_prepared_insert; DROP TRIGGER ready_answer_title_prepared_update;
      ALTER TABLE ready_answer_title DROP COLUMN terminal_status;
      ALTER TABLE ready_answer_title DROP COLUMN failure_code;
      ALTER TABLE ready_answer_title DROP COLUMN status_revision;
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<65)
      INSERT INTO ready_answer_index
      SELECT 'codex','historical',printf('filler-%02d',n),1,1700000000000,1 FROM seq;
    `);
    await reader.initialize();
    const identity = { accountId: "owner", provider: before.provider, threadId: before.threadId };
    const cursor = { answerAtMs: Date.parse(before.completedAt) + 1, answerTurnId: before.turnId, answerRevision: 1 };
    const visible = () => reader.readyAnswers(before.provider, before.threadId, cursor);
    const expected = [{ provider: before.provider, threadId: before.threadId, turnId: before.turnId,
      revision: 2, completedAt: before.completedAt, title: "Failed revision", status: "failed", terminalFailureCode: "cyber_policy" }];
    assert.deepEqual(visible(), expected);
    // Reopen from the durable state left by an interrupted page sequence.
    legacy.prepare("INSERT INTO ready_answer_title(provider,thread_id,turn_id,revision,status_revision,terminal_status) VALUES (?,?,?,?,?,?)")
      .run("codex", "historical", "filler-01", 1, 1, "");
    legacy.prepare("INSERT INTO runtime_store_meta(key,value) VALUES (?,?)")
      .run("ready-answer-terminal-status-v1:ready_answer_index", JSON.stringify(["codex", "historical", "filler-01", 1]));
    await terminal.backfillReadyAnswerTitles();
    assert.deepEqual(legacy.prepare("SELECT value FROM runtime_store_meta WHERE key LIKE 'ready-answer-terminal-status-v1:%'").all()
      .map(row => row.value), ["done", "done"]);
    assert.equal(legacy.prepare("SELECT count(*) AS n FROM ready_answer_title WHERE terminal_status IS NOT NULL").get().n, 66);

    // An actual predecessor can still insert all six ready-index values.
    // If its transaction publishes a later terminal and index, the compatibility
    // trigger captures the same revision and never carries an older reason.
    legacy.exec(`BEGIN IMMEDIATE;
      UPDATE provider_turn_terminals SET terminal_revision=3,
        last_message_json=json_set(last_message_json,'$.terminalFailureCode','private-provider-detail')
        WHERE turn_id='status-revision';
      INSERT INTO ready_answer_title(provider,thread_id,turn_id,revision,prefix)
        VALUES ('codex','thread-1','status-revision',3,'Legacy repaired prefix')
        ON CONFLICT(provider,thread_id,turn_id) DO UPDATE SET revision=excluded.revision,prefix=excluded.prefix;
      INSERT INTO ready_answer_index
        SELECT provider,thread_id,turn_id,3,completed_ms,interstream FROM ready_answer_index WHERE turn_id='status-revision'
        ON CONFLICT(provider,thread_id,turn_id) DO UPDATE SET revision=excluded.revision;
      COMMIT;`);
    await reader.close();
    await reader.initialize();
    const [{ terminalFailureCode: reason, ...replacement }] = visible();
    assert.equal(replacement.revision, 3);
    assert.equal(replacement.status, "failed");
    assert.equal(reason, undefined);
    assert.equal(await terminal.acknowledge(failed.outbox), null);
    assert.equal(await reader.markRead({ ...identity, ...cursor, answerRevision: 2 }), null);
    assert.equal((await reader.markRead({ ...identity, ...cursor, answerRevision: 3 })).answerRevision, 3);
  } finally { legacy.close(); }
});

test("pending legacy answers keep exact labels and cursors without decoding terminal bodies on each read", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-pending-summary-"));
  const store = new ProviderTurnTerminalStore({ dataDir });
  const terminal = new TerminalTurnCommitService({ store });
  const reader = new TaskReadStateStore({ dataDir });
  await reader.initialize();
  t.after(async () => { await reader.close(); await rm(dataDir, { recursive: true, force: true }); });
  const body = "pending-body-sentinel".repeat(4000);
  for (let i = 0; i < 10; i++) {
    const heading = i === 0 ? "a".repeat(511) + String.fromCodePoint(0x1f600) : "Title " + i;
    await terminal.commit(completion({ turnId: "old-" + i, finalAnswer: heading + "\n" + body,
      ...(i === 2 || i === 3 ? { status: "failed", terminalFailureCode: "cyber_policy" } : {}) }));
  }
  const empty = await terminal.commit(completion({ turnId: "empty", finalAnswer: "" }));
  const db = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
  try {
    db.exec(`DELETE FROM ready_answer_index;
      UPDATE provider_turn_terminal_outbox SET state='projecting' WHERE turn_id='old-2';
      DELETE FROM pending_ready_answer WHERE turn_id='old-3';
      UPDATE provider_turn_terminals SET payload_json='unavailable legacy body' WHERE turn_id='old-2'`);
    db.prepare(`INSERT INTO pending_ready_answer VALUES (?,?,?,?,?,?,?)`)
      .run("codex", "thread-1", "old-2", 1, Date.parse(completion().completedAt), 0, "Title 2");
    const id = { accountId: "owner", provider: "codex", threadId: "thread-1" };
    const cursor = await reader.markRead({ ...id, answerAtMs: Date.parse(completion().completedAt),
      answerTurnId: "old-4", answerRevision: 1 });
    const visible = () => reader.readyAnswers(id.provider, id.threadId, cursor).sort((a,b) => a.turnId.localeCompare(b.turnId));
    const before = visible();
    assert.equal(before.length, 10);
    assert.deepEqual(before.filter(answer => answer.status === "failed")
      .map(answer => [answer.turnId, answer.revision, answer.terminalFailureCode]),
      [["old-2", 1, "cyber_policy"], ["old-3", 1, "cyber_policy"]]);
    const states = () => db.prepare("SELECT turn_id,state FROM provider_turn_terminal_outbox ORDER BY turn_id").all();
    const pending = states();
    await terminal.backfillReadyAnswerTitles();
    assert.deepEqual(states(), pending);
    assert.equal(db.prepare("SELECT count(*) AS n FROM runtime_store_meta WHERE key LIKE 'ready-answer-terminal-status-v1:%' AND value='done'").get().n, 2);
    await reader.close();
    await reader.initialize();
    const parse = JSON.parse;
    const spy = t.mock.method(JSON, "parse", (value, ...args) => {
      if (typeof value === "string") assert.equal(value.includes("pending-body-sentinel"), false);
      return parse(value, ...args);
    });
    assert.deepEqual(visible(), before);
    assert.deepEqual(visible(), before);
    assert.deepEqual(reader.get(id), cursor);
    spy.mock.restore();
    const corrected = await terminal.commit(completion({ turnId: "old-3", finalAnswer: "" }));
    assert.equal(corrected.terminal.terminalRevision, 2);
    assert.equal(visible().some(a => a.turnId === "old-3"), false);
    assert.equal(await reader.markRead({ ...id, answerAtMs: cursor.answerAtMs, answerTurnId: "old-3", answerRevision: 1 }), null);
    assert.deepEqual(reader.get(id), cursor);
    const delivered = await terminal.claim(empty.outbox);
    await terminal.acknowledge(delivered);
    assert.equal(visible().some(a => a.turnId === "empty"), false);
  } finally { db.close(); }
});
