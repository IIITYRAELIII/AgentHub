import { configureReadyAnswers } from "./ready-answer-index.mjs";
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
  #readyStatement;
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

  readyAnswers(provider, threadId, cursor) {
    // Include a corrected revision of the cursor's turn even if its timestamp changed.
    this.#readyStatement ??= this.#database.prepare(`SELECT turn_id, revision, completed_ms, interstream
      FROM ready_answer_index WHERE provider=? AND thread_id=? AND completed_ms >= ?
      UNION ALL SELECT turn_id, revision, completed_ms, interstream FROM ready_answer_index
      WHERE provider=? AND thread_id=? AND turn_id=? AND completed_ms < ? AND revision > ?
      ORDER BY completed_ms, turn_id`);
    const rows = this.#readyStatement.all(provider, threadId, cursor?.answerAtMs ?? 0,
        provider, threadId, cursor?.answerTurnId ?? "", cursor?.answerAtMs ?? 0, cursor?.answerRevision ?? 0);
    return rows.map(row => ({ provider, threadId, turnId: row.turn_id, revision: row.revision,
      completedAt: new Date(row.completed_ms).toISOString(), ...(row.interstream ? { interstreamOnly: true } : {}) }));
  }

  get revision() { return this.#revision; }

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
    if (result.changes > 0) this.#revision += 1;
    return this.get(identity);
  }

  async close() {
    await this.#mutations.idle();
    this.#database?.close();
    this.#database = null;
    this.#readyStatement = null;
  }
}
