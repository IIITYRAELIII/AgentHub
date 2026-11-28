import { readyAnswerTitle } from "../../application/turn-title.mjs";
import { configureReadyAnswers, readyAnswerFields } from "./ready-answer-index.mjs";
import { openRuntimeDatabase } from "./runtime-state-store.mjs";
import { AsyncSqliteMutationQueue, sqliteContention } from "./async-sqlite-mutation-queue.mjs";
import { performance } from "node:perf_hooks";

const ACCOUNT_ID_MAX_CHARS = 160;
const THREAD_ID_MAX_CHARS = 200;
const TURN_ID_MAX_CHARS = 200;

function normalizedText(value, maxChars, name) {
  const result = String(value ?? "").trim();
  if (!result || result.length > maxChars) throw new Error(`invalid ${name}`);
  return result;
}

function normalizedIdentity(value) {
  const provider = String(value?.provider ?? "").trim().toLowerCase();
  if (!['codex', 'claude'].includes(provider)) throw new Error("invalid read-state provider");
  return {
    accountId: normalizedText(value?.accountId, ACCOUNT_ID_MAX_CHARS, "read-state account"),
    provider,
    threadId: normalizedText(value?.threadId, THREAD_ID_MAX_CHARS, "read-state thread"),
  };
}

function marker(value) {
  const atMs = Number(value?.answerAtMs ?? Date.parse(String(value?.answerAt ?? "")));
  if (!Number.isSafeInteger(atMs) || atMs <= 0) return null;
  const turnId = String(value?.answerTurnId ?? "").trim();
  if (turnId.length > TURN_ID_MAX_CHARS) throw new Error("invalid read-state turn");
  const revision = Number(value?.answerRevision ?? value?.revision ?? 0);
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("invalid read-state revision");
  return { atMs, turnId, revision };
}

function compareCanonicalFinal(left, right) {
  // Completion timestamps may be enriched by another projection of the same
  // terminal. Only its revision orders reads within that exact turn.
  if (left.turnId && left.turnId === right.turnId && left.revision > 0 && right.revision > 0) {
    return left.revision === right.revision ? 0 : left.revision > right.revision ? 1 : -1;
  }
  if (left.atMs !== right.atMs) return left.atMs > right.atMs ? 1 : -1;
  const leftExact = Boolean(left.turnId && left.revision > 0);
  const rightExact = Boolean(right.turnId && right.revision > 0);
  if (leftExact !== rightExact) return leftExact ? 1 : -1;
  if (!leftExact) return 0;
  if (left.turnId === right.turnId) {
    return left.revision === right.revision ? 0 : left.revision > right.revision ? 1 : -1;
  }
  return left.turnId > right.turnId ? 1 : -1;
}

function rowValue(row) {
  if (!row) return null;
  return {
    accountId: String(row.account_id),
    provider: String(row.provider),
    threadId: String(row.thread_id),
    answerAtMs: Number(row.answer_at_ms) || 0,
    answerTurnId: String(row.answer_turn_id ?? ""),
    answerRevision: Number(row.answer_revision) || 0,
    readAtMs: Number(row.read_at_ms) || 0,
    updatedAt: String(row.updated_at ?? "") || null,
  };
}

export function taskHasUnreadAnswer(task, cursor) {
  const current = marker(task);
  if (!current) return false;
  if (!cursor) return true;
  const read = marker(cursor);
  if (!read) return true;
  if (
    task?.migrationGuard === "legacy-terminal-revision"
    && current.turnId
    && current.turnId === read.turnId
    && current.revision === 1
    && read.revision === 0
  ) return false;
  return compareCanonicalFinal(current, read) > 0;
}

/**
 * Server-side per-account read cursor. Device IDs are deliberately excluded:
 * a task opened on one trusted phone is read for the same Hub account on every
 * client (Android, local Mini App, VS Code and Desktop).
 */
export class TaskReadStateStore {
  #database;
  #indexRevision;
  #readyStatement;
  #readyWithPending;
  #answerRecord;
  #answerTitleText;
  #answerTitles = new Map();
  #terminalRevision;
  #dataDir;
  #now;
  #revision = 0;
  #mutations = new AsyncSqliteMutationQueue();

  constructor({ dataDir, now = () => Date.now() } = {}) {
    if (!dataDir) throw new Error("TaskReadStateStore dataDir is required");
    this.#dataDir = dataDir;
    this.#now = now;
  }

  initialize() {
    return this.#mutations.run(() => {
      if (this.#database) return this;
      const database = openRuntimeDatabase(this.#dataDir);
      let transaction = false;
      try {
        database.exec("BEGIN IMMEDIATE");
        transaction = true;
        configureReadyAnswers(database);
        database.exec(`
          CREATE TABLE IF NOT EXISTS task_read_state (
            account_id TEXT NOT NULL,
            provider TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            answer_at_ms INTEGER NOT NULL,
            answer_turn_id TEXT NOT NULL DEFAULT '',
            answer_revision INTEGER NOT NULL DEFAULT 0,
            read_at_ms INTEGER NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (account_id, provider, thread_id)
          ) WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS task_read_state_account_updated_idx
            ON task_read_state(account_id, updated_at DESC);
        `);
        const columns = new Set(database.prepare("PRAGMA table_info(task_read_state)").all()
          .map((column) => String(column.name)));
        if (!columns.has("answer_revision")) {
          database.exec("ALTER TABLE task_read_state ADD COLUMN answer_revision INTEGER NOT NULL DEFAULT 0");
        }
        database.exec("COMMIT");
        transaction = false;
        this.#database = database;
        return this;
      } catch (error) {
        if (transaction) database.exec("ROLLBACK");
        database.close();
        throw error;
      }
    }, { requestId: "read-state:initialize" });
  }

  get(value) {
    if (!this.#database) throw new Error("TaskReadStateStore is not initialized");
    const identity = normalizedIdentity(value);
    return rowValue(this.#database.prepare(`
      SELECT account_id, provider, thread_id, answer_at_ms, answer_turn_id, answer_revision, read_at_ms, updated_at
      FROM task_read_state
      WHERE account_id = ? AND provider = ? AND thread_id = ?
    `).get(identity.accountId, identity.provider, identity.threadId));
  }

  #hasTerminalStore() {
    return this.#database.prepare("SELECT 1 FROM sqlite_schema WHERE name='provider_turn_terminal_outbox'").get();
  }

  supersedes({ provider, threadId, turnId, revision }) {
    if (!this.#terminalRevision && !this.#hasTerminalStore()) return false;
    this.#terminalRevision ??= this.#database.prepare(`SELECT terminal_revision FROM provider_turn_terminals
      WHERE provider=? AND thread_id=? AND turn_id=?`);
    return this.#terminalRevision.get(provider, threadId, turnId)?.terminal_revision > revision;
  }

  committedAnswer({ provider, threadId, turnId }) {
    if (!this.#answerRecord && !this.#hasTerminalStore()) return null;
    this.#answerRecord ??= this.#database.prepare(`SELECT terminal_revision AS revision,
      payload_json, last_message_json FROM provider_turn_terminals
      WHERE provider=? AND thread_id=? AND turn_id=?`);
    const row = this.#answerRecord.get(provider, threadId, turnId);
    if (!row) return null;
    const payload = JSON.parse(row.payload_json);
    const message = JSON.parse(row.last_message_json);
    const fields = readyAnswerFields(this.#database, { provider, threadId, turnId, terminalRevision: row.revision }, message, payload);
    if (!fields) return null;
    const completion = payload.completion ?? {};
    const history = payload.history ?? {};
    return { ...message, provider, threadId, turnId, terminalRevision: row.revision, updatedAt: new Date(fields.completed_ms).toISOString(),
      taskThreadId: completion.taskThreadId || threadId, projectRoot: history.projectRoot || completion.projectRoot,
      prompt: history.promptPreview || completion.prompt, clientUserMessageId: history.clientUserMessageId,
      messageOrigin: history.messageOrigin, userMessages: history.userMessages, startedAt: completion.startedAt };
  }

  #indexedAnswerTitle(key) {
    const address = [key.provider, key.threadId, key.turnId, key.terminalRevision];
    const cacheKey = JSON.stringify(address);
    if (this.#answerTitles.has(cacheKey)) return this.#answerTitles.get(cacheKey);
    this.#answerTitleText ??= this.#database.prepare(`SELECT substr(json_extract(last_message_json,'$.text'),1,512) AS prefix
      FROM provider_turn_terminals WHERE provider=? AND thread_id=? AND turn_id=? AND terminal_revision=?`);
    const row = this.#answerTitleText.get(...address);
    if (!row) return "";
    const title = readyAnswerTitle(row.prefix);
    this.#answerTitles.set(cacheKey, title);
    if (this.#answerTitles.size > 1024) this.#answerTitles.delete(this.#answerTitles.keys().next().value);
    return title;
  }

  readyAnswers(provider, threadId, cursor) {
    const indexed = `SELECT turn_id, revision, completed_ms, interstream, NULL AS last_message_json, NULL AS payload_json
      FROM ready_answer_index WHERE provider=$provider AND thread_id=$threadId AND completed_ms >= $at
      UNION ALL SELECT turn_id, revision, completed_ms, interstream, NULL, NULL FROM ready_answer_index
      WHERE provider=$provider AND thread_id=$threadId AND turn_id=$turnId AND completed_ms < $at AND revision > $revision`;
    // Upgrades can leave an exact terminal in the old outbox without an index entry.
    // Both sources use one SQLite snapshot. Only unresolved, unindexed payloads are decoded.
    let statement = this.#readyWithPending;
    if (!statement && this.#hasTerminalStore()) {
      statement = this.#readyWithPending = this.#database.prepare(`${indexed}
        UNION ALL SELECT t.turn_id, t.terminal_revision, NULL, NULL, t.last_message_json, t.payload_json
        FROM provider_turn_terminal_outbox AS o JOIN provider_turn_terminals AS t
          USING(provider, thread_id, turn_id, terminal_revision)
        LEFT JOIN ready_answer_index AS i USING(provider, thread_id, turn_id)
        WHERE o.provider=$provider AND o.thread_id=$threadId AND o.state IN ('pending','projecting')
          AND i.turn_id IS NULL`);
    }
    statement ??= this.#readyStatement ??= this.#database.prepare(indexed);
    const rows = statement.all({ provider, threadId, at: cursor?.answerAtMs ?? 0,
      turnId: cursor?.answerTurnId ?? "", revision: cursor?.answerRevision ?? 0 });
    const answers = [];
    for (const row of rows) {
      const key = { provider, threadId, turnId: row.turn_id, terminalRevision: row.revision };
      const message = row.last_message_json ? JSON.parse(row.last_message_json) : null;
      const fields = row.completed_ms == null ? readyAnswerFields(this.#database, key,
        message, JSON.parse(row.payload_json)) : row;
      if (!fields) continue;
      let title = "";
      if (!fields.interstream) {
        if (message) title = readyAnswerTitle(message.text);
        else if (this.#readyWithPending) title = this.#indexedAnswerTitle(key);
      }
      answers.push({ provider, threadId, turnId: row.turn_id, revision: row.revision,
        completedAt: new Date(fields.completed_ms).toISOString(), ...(title ? { title } : {}),
        ...(fields.interstream ? { interstreamOnly: true } : {}) });
    }
    return answers;
  }

  get revision() { return this.#revision; }

  get readyAnswerRevision() {
    if (!this.#database) return 0;
    this.#indexRevision ??= this.#database.prepare("SELECT revision FROM ready_answer_revision WHERE singleton=1");
    return this.#indexRevision.get().revision;
  }

  async markRead(value, { commandId = "", commandTrace = null } = {}) {
    const retained = { ...value };
    const entered = performance.now();
    let queueWait = null;
    let workMs = 0;
    let attempts = 0;
    let settledOutcome = "failed";
    const metadata = { provider: retained.provider, threadId: retained.threadId,
      turnId: retained.answerTurnId, terminalRevision: retained.answerRevision };
    const record = (stage, duration, outcome = "succeeded", details = {}) => commandTrace?.recordBestEffort?.({
      commandId, stage, transport: "server", outcome, monotonicDurationMs: Math.max(0, duration),
      metadata: { ...metadata, ...details },
    });
    try {
      const result = await this.#mutations.run(() => {
        if (queueWait === null) {
          queueWait = performance.now() - entered;
          record("read-cursor-queue-wait", queueWait);
        }
        attempts += 1;
        const started = performance.now();
        let outcome = "succeeded";
        let contention = false;
        try { return this.#markRead(retained); }
        catch (error) { outcome = "failed"; contention = sqliteContention(error); throw error; }
        finally {
          const duration = performance.now() - started;
          workMs += duration;
          record("read-cursor-write", duration, outcome, { attempt: attempts, contention });
        }
      }, {
      requestId: `read:${retained.accountId}:${retained.provider}:${retained.threadId}:${retained.answerTurnId}:${retained.answerRevision}`,
      });
      settledOutcome = "succeeded";
      return result;
    } finally {
      if (attempts > 1) record("read-cursor-contention-wait",
        performance.now() - entered - (queueWait ?? 0) - workMs, settledOutcome, { attempts });
    }
  }

  #markRead(value) {
    const identity = normalizedIdentity(value);
    const next = marker(value);
    if (!next) return this.get(identity);
    const nowMs = Number(this.#now());
    const readAtMs = Number.isSafeInteger(nowMs) && nowMs > 0 ? nowMs : Date.now();
    const updatedAt = new Date(readAtMs).toISOString();
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      if (next.turnId && next.revision > 0 && this.supersedes({ ...identity, turnId: next.turnId, revision: next.revision })) {
        this.#database.exec("ROLLBACK");
        return null;
      }
      const result = this.#database.prepare(`
        INSERT INTO task_read_state
          (account_id, provider, thread_id, answer_at_ms, answer_turn_id, answer_revision, read_at_ms, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, provider, thread_id) DO UPDATE SET
          answer_at_ms = excluded.answer_at_ms,
          answer_turn_id = excluded.answer_turn_id,
          answer_revision = excluded.answer_revision,
          read_at_ms = excluded.read_at_ms,
          updated_at = excluded.updated_at
        WHERE NOT (
          excluded.answer_turn_id = task_read_state.answer_turn_id
          AND excluded.answer_revision = task_read_state.answer_revision
        ) AND (
          (
            excluded.answer_turn_id <> ''
            AND excluded.answer_turn_id = task_read_state.answer_turn_id
            AND excluded.answer_revision > task_read_state.answer_revision
          )
          OR (
            (excluded.answer_turn_id = '' OR excluded.answer_turn_id <> task_read_state.answer_turn_id)
            AND (
              excluded.answer_at_ms > task_read_state.answer_at_ms
              OR (
                excluded.answer_at_ms = task_read_state.answer_at_ms
                AND excluded.answer_turn_id <> '' AND excluded.answer_revision > 0
                AND (
                  task_read_state.answer_turn_id = ''
                  OR task_read_state.answer_revision <= 0
                  OR excluded.answer_turn_id > task_read_state.answer_turn_id
                )
              )
            )
          )
        )
      `).run(
        identity.accountId,
        identity.provider,
        identity.threadId,
        next.atMs,
        next.turnId,
        next.revision,
        readAtMs,
        updatedAt,
      );
      const cursor = this.get(identity);
      this.#database.exec("COMMIT");
      if (result.changes > 0) this.#revision += 1;
      return cursor;
    } catch (error) {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  async close() {
    await this.#mutations.idle();
    this.#database?.close();
    this.#database = null;
    this.#indexRevision = null;
    this.#readyStatement = null;
    this.#readyWithPending = null;
    this.#answerRecord = null;
    this.#answerTitleText = null;
    this.#answerTitles.clear();
    this.#terminalRevision = null;
  }
}
