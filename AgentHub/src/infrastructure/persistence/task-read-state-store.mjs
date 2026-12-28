import { readyAnswerTitle } from "../../application/turn-title.mjs";
import { normalizeTerminalFailureCode } from "../../domain/provider-terminal-failure.mjs";
import { committedAnswerReferences, configureReadyAnswers, configureTerminalReadIndexes,
  legacyReadyFailureCodeSql, readyAnswerFields } from "./ready-answer-index.mjs";
import { configureDesktopSnapshotRevision } from "./desktop-snapshot-source-revision.mjs";
import { createReadyAnswerSnapshotReader } from "./ready-answer-snapshot-reader.mjs";
import { openRuntimeDatabase } from "./runtime-state-store.mjs";
import { sqliteContention } from "./async-sqlite-mutation-queue.mjs";
import { runtimeDatabaseMutations } from "./runtime-database-mutations.mjs";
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
  if (!["codex", "claude", "opencode"].includes(provider)) throw new Error("invalid read-state provider");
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

const compactAnswerProjection = `SELECT i.turn_id, i.revision, i.completed_ms, i.interstream, h.prefix,
    h.status_revision, h.terminal_status, h.failure_code
  FROM ready_answer_index i LEFT JOIN ready_answer_title h USING(provider,thread_id,turn_id,revision)
  WHERE i.provider=$provider AND i.thread_id=$threadId`;

function compactAnswer(identity, row) {
  if (!row || row.status_revision !== row.revision || row.terminal_status == null) return null;
  const prefix = row.prefix instanceof Uint8Array ? Buffer.from(row.prefix).toString("utf16le") : row.prefix;
  const title = row.interstream ? "" : readyAnswerTitle(prefix);
  return { ...identity, turnId: row.turn_id, revision: row.revision,
    completedAt: new Date(row.completed_ms).toISOString(),
    ...(row.interstream ? { interstreamOnly: true } : {}),
    ...(title ? { title } : {}),
    ...(row.terminal_status === "failed" ? { status: "failed",
      ...(row.failure_code ? { terminalFailureCode: row.failure_code } : {}) } : {}),
  };
}

function compactAnswers(identity, rows) {
  const answers = rows.map(row => compactAnswer(identity, row));
  return answers.includes(null) ? null : answers;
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
  #dataVersion;
  #compactRevisionStatement;
  #threadChanges;
  #threadEpoch = 0;
  #readyStatement;
  #readyWithPending;
  #legacyReadyFailure;
  #answerRecord;
  #citedAnswerRecord;
  #citationPresence;
  #terminalRevision;
  #compactReader;
  #compactGuard;
  #compactPending;
  #compactWindow;
  #compactExact;
  #compactLatest;
  #dataDir;
  #snapshotCatalogDatabaseFile;
  #now;
  #revision = 0;
  #mutations;

  constructor({ dataDir, now = () => Date.now(), lookupInterstreamOrigin, snapshotCatalogDatabaseFile } = {}) {
    this.lookupInterstreamOrigin = lookupInterstreamOrigin;
    if (!dataDir) throw new Error("TaskReadStateStore dataDir is required");
    this.#dataDir = dataDir;
    this.#mutations = runtimeDatabaseMutations(this.#dataDir);
    this.#now = now;
    this.#snapshotCatalogDatabaseFile = snapshotCatalogDatabaseFile;
  }

  static openSnapshotReadOnly(options, readTimeoutMs = 5_000) {
    const store = new TaskReadStateStore(options);
    store.#database = openRuntimeDatabase(options.dataDir, { readOnly: true, readTimeoutMs });
    return store;
  }

  withReadSnapshot(read) {
    this.#database.exec("BEGIN");
    try {
      const result = read();
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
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
        if (database.prepare("SELECT 1 FROM sqlite_schema WHERE name='provider_turn_terminal_outbox'").get()) {
          configureTerminalReadIndexes(database);
        }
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
        configureDesktopSnapshotRevision(database, "ready_answer_cursors", [{
          table: "task_read_state",
          columns: ["account_id", "provider", "thread_id", "answer_at_ms", "answer_turn_id", "answer_revision"],
        }]);
        database.exec("COMMIT");
        transaction = false;
        this.#database = database;
        if (this.#snapshotCatalogDatabaseFile) {
          const options = { dataDir: this.#dataDir, catalogDatabaseFile: this.#snapshotCatalogDatabaseFile };
          this.snapshotAnswerReader = createReadyAnswerSnapshotReader({ ...options, kind: "snapshot" });
          this.addressedAnswerReader = createReadyAnswerSnapshotReader({ ...options, kind: "addressed" });
        }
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
    this.#terminalRevision ??= this.#database.prepare(`SELECT terminal_revision FROM provider_turn_terminals INDEXED BY terminal_current_revision
      WHERE provider=? AND thread_id=? AND turn_id=?`);
    return this.#terminalRevision.get(provider, threadId, turnId)?.terminal_revision > revision;
  }

  citationPresence({ provider, threadId, turnId, revision }) {
    if (!this.#citationPresence && !this.#hasTerminalStore()) return undefined;
    this.#citationPresence ??= this.#database.prepare(`SELECT c.cited
      FROM provider_turn_terminals t INDEXED BY terminal_current_revision
      LEFT JOIN ready_answer_citation c ON c.provider=t.provider AND c.thread_id=t.thread_id
        AND c.turn_id=t.turn_id AND c.revision=t.terminal_revision
      WHERE t.provider=? AND t.thread_id=? AND t.turn_id=? AND t.terminal_revision=?`);
    const row = this.#citationPresence.get(provider, threadId, turnId, revision);
    if (!row) return undefined;
    return row.cited === null ? null : Boolean(row.cited);
  }

  committedAnswer({ provider, threadId, turnId, revision, citedOnly = false }) {
    if (!(citedOnly ? this.#citedAnswerRecord : this.#answerRecord) && !this.#hasTerminalStore()) return null;
    let row;
    if (citedOnly) {
      // Start from the compact projection so a negative or unmigrated revision
      // never opens the terminal row. Retained records are indexed after Ready.
      this.#citedAnswerRecord ??= this.#database.prepare(`SELECT c.revision, t.payload_json, t.last_message_json
        FROM ready_answer_citation c CROSS JOIN provider_turn_terminals t INDEXED BY terminal_current_revision
        WHERE c.provider=? AND c.thread_id=? AND c.turn_id=? AND c.revision=? AND c.cited=1
          AND t.provider=c.provider AND t.thread_id=c.thread_id AND t.turn_id=c.turn_id AND t.terminal_revision=c.revision`);
      row = this.#citedAnswerRecord.get(provider, threadId, turnId, revision);
    } else {
      this.#answerRecord ??= this.#database.prepare(`SELECT terminal_revision AS revision,
        payload_json, last_message_json FROM provider_turn_terminals WHERE provider=? AND thread_id=? AND turn_id=?`);
      row = this.#answerRecord.get(provider, threadId, turnId);
    }
    if (!row) return null;
    const payload = JSON.parse(row.payload_json);
    const message = JSON.parse(row.last_message_json);
    const fields = readyAnswerFields(this.#database, { provider, threadId, turnId, terminalRevision: row.revision }, message, payload, this.lookupInterstreamOrigin);
    if (!fields) return null;
    const completion = payload.completion ?? {};
    const history = payload.history ?? {};
    const text = String(message.text).trim();
    const sameBody = body => typeof body === "string" && body.trim() === text;
    const references = committedAnswerReferences(message, payload);
    return { ...message, ...(fields.interstream ? { interstreamOnly: true } : {}), provider, threadId, turnId, terminalRevision: row.revision, updatedAt: new Date(fields.completed_ms).toISOString(),
      taskThreadId: completion.taskThreadId || threadId, projectRoot: history.projectRoot || completion.projectRoot,
      prompt: history.promptPreview || completion.prompt, clientUserMessageId: history.clientUserMessageId,
      messageOrigin: history.messageOrigin, userMessages: history.userMessages, startedAt: completion.startedAt,
      ...(provider === "opencode" ? { openCodeHistory: {
        activities: history.activities, activityGroups: history.activityGroups, attachments: history.messageAttachments,
      } } : {}),
      ...(references ? { responseAnnotationReferences: references } : {}),
      ...(history.responseItemId && sameBody(history.responseText) ? { responseItemId: history.responseItemId } : {}) };
  }

  readyAnswers(provider, threadId, cursor) {
    const projection = `SELECT i.turn_id, i.revision, i.completed_ms, i.interstream, h.prefix,
        NULL AS last_message_json, NULL AS payload_json,
        CASE WHEN h.status_revision=i.revision THEN h.terminal_status END AS status,
        CASE WHEN h.status_revision=i.revision THEN h.failure_code END AS failure_code
      FROM ready_answer_index i LEFT JOIN ready_answer_title h USING(provider,thread_id,turn_id,revision)
      WHERE i.provider=$provider AND i.thread_id=$threadId`;
    const indexed = select => `${select} AND i.completed_ms >= $at
      UNION ALL ${select} AND i.turn_id=$turnId AND i.completed_ms < $at AND i.revision > $revision`;
    // Upgrades can leave an exact terminal in the old outbox without an index entry.
    // Both sources use one SQLite snapshot. Only unresolved, unindexed answer bodies are decoded.
    let statement = this.#readyWithPending;
    if (!statement && this.#hasTerminalStore()) {
      const current = `${projection} AND NOT EXISTS (SELECT 1 FROM stale_ready_answer s
        WHERE s.provider=i.provider AND s.thread_id=i.thread_id AND s.turn_id=i.turn_id)`;
      // Older writers could deliver a newer terminal without updating its ready entry.
      // Serve its canonical projection until the post-Ready migration repairs the index.
      // Start pending reads from the compact keys or the pending outbox, then seek the exact terminal.
      // Letting SQLite start at the terminal table can read the entire Thread to find those keys.
      statement = this.#readyWithPending = this.#database.prepare(`${indexed(current)}
        UNION ALL SELECT t.turn_id,t.terminal_revision,NULL,NULL,NULL,t.last_message_json,t.payload_json,t.status,NULL
        FROM stale_ready_answer s CROSS JOIN provider_turn_terminals t
        WHERE s.provider=$provider AND s.thread_id=$threadId AND t.provider=s.provider
          AND t.thread_id=s.thread_id AND t.turn_id=s.turn_id
        UNION ALL SELECT p.turn_id,p.revision,p.completed_ms,p.interstream,p.prefix,NULL,NULL,h.terminal_status,h.failure_code
        FROM pending_ready_answer p CROSS JOIN provider_turn_terminal_outbox o INDEXED BY terminal_pending_read_keys_by_turn
          ON o.provider=p.provider AND o.thread_id=p.thread_id AND o.turn_id=p.turn_id AND o.terminal_revision=p.revision
        LEFT JOIN ready_answer_title h
          ON (h.provider,h.thread_id,h.turn_id,h.revision,h.status_revision)=(p.provider,p.thread_id,p.turn_id,p.revision,p.revision)
        WHERE p.provider=$provider AND p.thread_id=$threadId AND p.completed_ms IS NOT NULL
          AND o.state IN ('pending','projecting')
          AND (COALESCE(h.terminal_status,'')<>'' OR EXISTS (
            SELECT 1 FROM provider_turn_terminals t INDEXED BY terminal_current_revision
            WHERE (t.provider,t.thread_id,t.turn_id,t.terminal_revision)=(p.provider,p.thread_id,p.turn_id,p.revision)))
          AND NOT EXISTS (SELECT 1 FROM ready_answer_index i WHERE i.provider=p.provider
            AND i.thread_id=p.thread_id AND i.turn_id=p.turn_id)
        UNION ALL SELECT t.turn_id, t.terminal_revision, NULL, NULL, NULL, t.last_message_json, t.payload_json, t.status, NULL
        FROM provider_turn_terminal_outbox AS o INDEXED BY terminal_pending_read_keys_by_turn
        CROSS JOIN provider_turn_terminals AS t INDEXED BY terminal_current_revision
          USING(provider, thread_id, turn_id, terminal_revision)
        WHERE o.provider=$provider AND o.thread_id=$threadId AND o.state IN ('pending','projecting')
          AND NOT EXISTS (SELECT 1 FROM ready_answer_index i WHERE i.provider=o.provider
            AND i.thread_id=o.thread_id AND i.turn_id=o.turn_id)
          AND NOT EXISTS (SELECT 1 FROM pending_ready_answer p WHERE p.provider=o.provider
            AND p.thread_id=o.thread_id AND p.turn_id=o.turn_id AND p.revision=o.terminal_revision)`);
    }
    statement ??= this.#readyStatement ??= this.#database.prepare(indexed(projection));
    const rows = statement.all({ provider, threadId, at: cursor?.answerAtMs ?? 0,
      turnId: cursor?.answerTurnId ?? "", revision: cursor?.answerRevision ?? 0 });
    const answers = [];
    for (const row of rows) {
      const key = { provider, threadId, turnId: row.turn_id, terminalRevision: row.revision };
      const message = row.last_message_json ? JSON.parse(row.last_message_json) : null;
      const fields = row.completed_ms == null ? readyAnswerFields(this.#database, key,
        message, JSON.parse(row.payload_json), this.lookupInterstreamOrigin) : row;
      if (!fields) continue;
      const prefix = row.prefix instanceof Uint8Array ? Buffer.from(row.prefix).toString("utf16le") : row.prefix;
      const title = fields.interstream ? "" : readyAnswerTitle(prefix ?? message?.text);
      let status = row.status;
      let failureCode = message?.terminalFailureCode ?? row.failure_code;
      if (status == null && statement === this.#readyWithPending) {
        // Historical compact rows are repaired after Ready. This exact failed
        // lookup is entered only until the durable metadata has been written.
        this.#legacyReadyFailure ??= this.#database.prepare(`SELECT t.status,
          ${legacyReadyFailureCodeSql("t")} AS failure_code
          FROM provider_turn_terminals t INDEXED BY terminal_failed_ready_keys
          WHERE (t.provider,t.thread_id,t.turn_id,t.terminal_revision)=(?,?,?,?) AND t.status='failed'`);
        const legacy = this.#legacyReadyFailure.get(provider, threadId, row.turn_id, row.revision);
        status = legacy?.status;
        failureCode = legacy?.failure_code;
      }
      failureCode = normalizeTerminalFailureCode(failureCode, status);
      answers.push({ provider, threadId, turnId: row.turn_id, revision: row.revision,
        completedAt: new Date(fields.completed_ms).toISOString(), ...(title ? { title } : {}),
        ...(status === "failed" ? { status: "failed", ...(failureCode ? { terminalFailureCode: failureCode } : {}) } : {}),
        ...(fields.interstream ? { interstreamOnly: true } : {}) });
    }
    return answers;
  }

  tryCompactRead(read) {
    try {
      this.#compactReader ??= TaskReadStateStore.openSnapshotReadOnly({ dataDir: this.#dataDir }, 0);
      return this.#compactReader.withReadSnapshot(() => read(this.#compactReader));
    } catch (error) {
      if (sqliteContention(error)) return null;
      throw error;
    }
  }

  #canReadCompactAnswers(provider, threadId) {
    if (this.#hasTerminalStore()) {
      this.#compactGuard ??= this.#database.prepare(`
        SELECT 1 FROM stale_ready_answer WHERE provider=$provider AND thread_id=$threadId
        LIMIT 1`);
      if (this.#compactGuard.get({ provider, threadId })) return false;
      this.#compactPending ??= this.#database.prepare(`
        SELECT o.terminal_revision AS committed_revision,i.revision AS indexed_revision
        FROM provider_turn_terminal_outbox o INDEXED BY terminal_pending_read_keys_by_turn
        LEFT JOIN ready_answer_index i USING(provider,thread_id,turn_id)
        WHERE o.provider=$provider AND o.thread_id=$threadId AND o.state IN ('pending','projecting')
        LIMIT 5`);
      // Current commits are already indexed while delivery is pending. A
      // missing or mismatched revision needs the compatible projection.
      const pending = this.#compactPending.all({ provider, threadId });
      if (pending.length === 5 || pending.some(row => row.indexed_revision !== row.committed_revision)) return false;
    }
    return true;
  }

  #compactAnswerRow(identity, turnId) {
    this.#compactExact ??= this.#database.prepare(`${compactAnswerProjection} AND i.turn_id=$turnId`);
    return this.#compactExact.get({ ...identity, turnId });
  }

  #compactAnswerRows(identity, at, turnId, limit) {
    this.#compactWindow ??= this.#database.prepare(`${compactAnswerProjection}
      AND (i.completed_ms,i.turn_id)>=($at,$turnId) ORDER BY i.completed_ms,i.turn_id LIMIT $limit`);
    return this.#compactWindow.all({ ...identity, at, turnId, limit });
  }

  #compactCorrection(identity, cursor, at) {
    if (!cursor?.answerTurnId) return null;
    const row = this.#compactAnswerRow(identity, cursor.answerTurnId);
    return row && row.revision > cursor.answerRevision && row.completed_ms < at ? row : null;
  }

  compactReadyAnswer(provider, threadId, cursor, turnId) {
    if (!this.#canReadCompactAnswers(provider, threadId)) return null;
    const identity = { provider, threadId };
    const row = this.#compactAnswerRow(identity, turnId);
    // The full index projection includes older timestamps only for corrections
    // of the exact turn saved in the cursor.
    if (row && cursor && row.completed_ms < cursor.answerAtMs
      && (row.turn_id !== cursor.answerTurnId || row.revision <= cursor.answerRevision)) return null;
    return compactAnswer(identity, row);
  }

  compactMarkerAnswers(provider, threadId, cursor, limit) {
    if (!this.#canReadCompactAnswers(provider, threadId)) return null;
    const identity = { provider, threadId };
    const at = cursor?.answerAtMs ?? 0;
    // Match the addressed worker's window, including answers tied with the
    // cursor timestamp and excluding already-read history before it.
    const rows = this.#compactAnswerRows(identity, at, "", limit + 1);
    if (rows.length > limit) return null;
    const corrected = this.#compactCorrection(identity, cursor, at);
    if (corrected) rows.push(corrected);
    return compactAnswers(identity, rows);
  }

  compactReadyAnswers(provider, threadId, cursor, limit, page = null) {
    if (!this.#canReadCompactAnswers(provider, threadId)) return null;
    this.#compactLatest ??= this.#database.prepare(`${compactAnswerProjection} ORDER BY i.completed_ms DESC,i.turn_id DESC LIMIT 1`);
    const identity = { provider, threadId };
    const after = page?.after;
    const afterAt = after ? Date.parse(after.completedAt) : 0;
    const at = Math.max(cursor?.answerAtMs ?? 0, afterAt, page?.since ?? 0);
    // At an equal timestamp every exact answer follows a legacy cursor with
    // revision zero, regardless of the ID saved with that cursor.
    const cursorTurnId = at === cursor?.answerAtMs && cursor.answerRevision > 0 ? cursor.answerTurnId : "";
    const afterTurnId = at === afterAt ? after?.turnId ?? "" : "";
    const turnId = cursorTurnId > afterTurnId ? cursorTurnId : afterTurnId;
    // Include the boundary and space for the seen cursor while selecting one extra
    // item for the next-page signal. The correction may precede the range.
    const rows = this.#compactAnswerRows(identity, at, turnId, limit + (page ? 3 : 1));
    if (!page && rows.length > limit) return null;
    const corrected = this.#compactCorrection(identity, cursor, at);
    if (corrected && (!page || corrected.completed_ms >= Math.max(afterAt, page.since))) rows.push(corrected);
    const anchor = after ? this.#compactAnswerRow(identity, after.turnId) : null;
    if (after && (!anchor || anchor.revision !== after.revision || anchor.completed_ms !== afterAt)) return null;
    const latest = page ? anchor : this.#compactLatest.get(identity);
    if (latest && !rows.some(row => row.turn_id === latest.turn_id)) rows.push(latest);
    return compactAnswers(identity, rows);
  }

  get revision() { return this.#revision; }

  // The read connection's data version also observes legacy writers that
  // change pending terminals without updating the ready-answer revision.
  get projectionRevision() {
    if (!this.#database) return null;
    this.#dataVersion ??= this.#database.prepare("PRAGMA data_version");
    return `${this.#revision}:${this.#dataVersion.get().data_version}`;
  }

  // Indexed summaries only use these inputs. The general reader can still
  // consult legacy terminal bodies and their originating Workspace.
  get compactProjectionRevision() {
    if (!this.#database) return null;
    try {
      this.#compactRevisionStatement ??= this.#database.prepare(`
        SELECT
          (SELECT revision FROM hub_desktop_snapshot_revisions WHERE scope='ready_answer_index') AS answers,
          (SELECT revision FROM hub_desktop_snapshot_revisions WHERE scope='ready_answer_cursors') AS cursors,
          (SELECT revision FROM hub_desktop_snapshot_revisions WHERE scope='ready_answer_terminals') AS terminals
      `);
      const { answers, cursors, terminals } = this.#compactRevisionStatement.get();
      return answers == null || cursors == null || terminals == null
        ? null : `compact:${this.#revision}:${answers}:${cursors}:${terminals}`;
    } catch (error) {
      if (!/no such table: hub_desktop_snapshot_revisions$/u.test(error.message)) throw error;
      return null;
    }
  }

  compactThreadRevisions(version) {
    if (!version || !this.#database) return null;
    const previous = this.#threadChanges;
    if (previous?.version === version) return previous.values;
    const schema = this.#database.prepare("PRAGMA schema_version").get().schema_version;
    if (schema !== previous?.schema) {
      // Older and partially upgraded readers still use the global revision.
      const count = this.#database.prepare(`SELECT count(*) AS n FROM sqlite_schema
        WHERE type='trigger' AND name GLOB 'hub_ready_thread_*'`).get().n;
      // Index, title, terminal, outbox, stale record and cursor each have three triggers.
      if (count !== 6 * 3) {
        this.#threadChanges = null;
        return null;
      }
    }
    if (schema !== previous?.schema) this.#threadEpoch += 1;
    const changes = schema === previous?.schema ? previous
      : { schema, latest: 0, values: new Map(), read: this.#database.prepare(
        "SELECT revision, provider, thread_id FROM hub_ready_thread_revisions WHERE revision > ? ORDER BY revision",
      ) };
    for (const row of changes.read.all(changes.latest)) {
      changes.latest = row.revision;
      changes.values.set(row.provider + "\0" + row.thread_id, row.revision);
    }
    changes.version = version;
    this.#threadChanges = changes;
    return changes.values;
  }

  get compactThreadEpoch() { return this.#threadEpoch; }

  get readyAnswerRevision() {
    if (!this.#database) return 0;
    this.#indexRevision ??= this.#database.prepare("SELECT revision FROM ready_answer_revision WHERE singleton=1");
    return this.#indexRevision.get().revision;
  }

  async markRead(value, { commandId = "", commandTrace = null, assertReader, preserveUnreadFailures = false } = {}) {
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
        try {
          assertReader?.();
          return this.#markRead(retained, preserveUnreadFailures);
        }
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

  #hasUnreadFailure(identity) {
    const { provider, threadId } = identity;
    const cursor = this.get(identity);
    const answers = this.compactMarkerAnswers(provider, threadId, cursor, 32)
      ?? this.readyAnswers(provider, threadId, cursor);
    return answers.some(answer => answer.status === "failed" && taskHasUnreadAnswer({
      answerAt: answer.completedAt, answerTurnId: answer.turnId, answerRevision: answer.revision,
    }, cursor));
  }

  #markRead(value, preserveUnreadFailures) {
    const identity = normalizedIdentity(value);
    const next = marker(value);
    if (!next) return this.get(identity);
    const nowMs = Number(this.#now());
    const readAtMs = Number.isSafeInteger(nowMs) && nowMs > 0 ? nowMs : Date.now();
    const updatedAt = new Date(readAtMs).toISOString();
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      if ((next.turnId && next.revision > 0 && this.supersedes({ ...identity, turnId: next.turnId, revision: next.revision }))
        || (preserveUnreadFailures && this.#hasUnreadFailure(identity))) {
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
    await Promise.all([this.snapshotAnswerReader?.close(), this.addressedAnswerReader?.close()]);
    this.#compactReader?.#database.close();
    this.#compactReader = null;
    await this.#mutations.idle();
    this.#database?.close();
    this.#database = null;
    this.#indexRevision = null;
    this.#dataVersion = null;
    this.#compactRevisionStatement = null;
    this.#threadChanges = null;
    this.#threadEpoch += 1;
    this.#revision += 1;
    this.#readyStatement = null;
    this.#readyWithPending = null;
    this.#legacyReadyFailure = null;
    this.#answerRecord = null;
    this.#citedAnswerRecord = null;
    this.#citationPresence = null;
    this.#terminalRevision = null;
  }
}
