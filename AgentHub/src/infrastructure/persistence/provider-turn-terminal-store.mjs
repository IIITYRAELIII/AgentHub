import { createHash } from "node:crypto";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { setTimeout as wait } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";

import { trackHistoryRecoverySource } from "./history-recovery-checks.mjs";
import { selectPrecedingProjectionCompletedAt } from "./terminal-projection-time.mjs";
import { committedAnswerReferences, configureReadyAnswers, configureTerminalReadIndexes, indexReadyAnswer,
  indexReadyAnswerFields, saveReadyAnswerStatus } from "./ready-answer-index.mjs";
import { createReadyAnswerSnapshotReader } from "./ready-answer-snapshot-reader.mjs";
import { readReadyAnswerRecoveryPage } from "./ready-answer-recovery-page.mjs";
import { terminalCompletionTime } from "../../domain/turn-completion-time.mjs";
import { mergeTerminalResponseAttachments, providerRunTerminalStatusSupported, terminalCoversLegacyCompletion, terminalMessageCommandEvidence } from "../../domain/provider-run-terminal.mjs";
import { consistentInterstreamRecordIdentity } from "../../domain/interstream-message.mjs";
import { withInterprocessLocks } from "../process/interprocess-lock.mjs";
import { sqliteContention } from "./async-sqlite-mutation-queue.mjs";
import { runtimeDatabaseMutations } from "./runtime-database-mutations.mjs";
import { messageCommandLedgerPath } from "./message-command-ledger-store.mjs";
import { openRuntimeDatabase, runtimeDatabasePath } from "./runtime-state-store.mjs";
import { validLocalExecutionRetirement } from "../../domain/task-runs.mjs";
import { legacyCompletionFingerprint, legacyCompletionReference, normalizedCompletion, turnEndKey } from "../../application/turn-end-notifications.mjs";

const OUTBOX_STATES = new Set(["pending", "projecting", "delivered", "superseded"]);
const TELEGRAM_STATES = new Set(["not-requested", "intent", "uncertain", "acked", "failed", "superseded", "superseded-uncertain"]);
const COMMAND_STATES = new Set(["not-required", "intent", "acked", "superseded"]);
const NON_TERMINAL_STATUSES = new Set(["active", "inprogress", "running", "finishing", "progress"]);
const COMPLETION_WRITER_REQUIRES_LOCK = Symbol("completion-writer-requires-lock");
const TERMINAL_PAYLOAD_METADATA_MIGRATION_LIMIT = 200;
const TERMINAL_PAYLOAD_METADATA_SAMPLE_CHARS = (2 * 1024 * 1024) + 1;
const MISSING_JOURNAL_PROJECT_ERROR = "Cannot find journal project for *";
const PENDING_PROJECTION_ELIGIBILITY = `
  state = 'pending'
  AND ($retryBefore IS NULL OR last_error IS NULL OR last_error NOT GLOB $missingProjectError
    OR updated_at <= $retryBefore OR updated_at < $startupBefore)
`;
// The channel already has a separate timestamp. Its acknowledgement must not
// postpone projection retry or move a row out of the startup scan.
const PROJECTION_TIMESTAMP_AFTER_CHANNEL_UPDATE = `
  CASE WHEN state = 'pending' AND last_error GLOB ? THEN updated_at ELSE ? END
`;

function projectionRetryParameters({ missingProjectRetryBefore = null, missingProjectStartupBefore = null }) {
  return {
    retryBefore: missingProjectRetryBefore,
    startupBefore: missingProjectStartupBefore,
    missingProjectError: MISSING_JOURNAL_PROJECT_ERROR,
  };
}

// An empty outbox payload references the current terminal with the exact same
// revision. Older revisions retain their own bytes in the outbox.
const OUTBOX_COLUMNS = `
  outbox.provider, outbox.thread_id, outbox.turn_id, outbox.terminal_revision,
  outbox.state, outbox.attempt_count, outbox.last_error,
  COALESCE(NULLIF(outbox.payload_json, ''), terminal.payload_json) AS payload_json,
  outbox.command_state, outbox.command_client_user_message_id, outbox.command_last_error,
  outbox.command_updated_at, outbox.telegram_state, outbox.telegram_intent_json,
  outbox.telegram_delivery_id, outbox.telegram_last_error, outbox.telegram_updated_at,
  outbox.created_at, outbox.updated_at
`;
const CURRENT_TERMINAL_PAYLOAD = `
  LEFT JOIN provider_turn_terminals AS terminal USING (provider, thread_id, turn_id, terminal_revision)
`;

function text(value) {
  return String(value ?? "").trim();
}

function boundedClientUserMessageId(value) {
  const id = text(value);
  return id && id.length <= 200 && !id.includes("\0") ? id : "";
}

function identity(value) {
  const provider = text(value?.provider).toLowerCase();
  const threadId = text(value?.threadId);
  const turnId = text(value?.turnId);
  if (!provider || !threadId || !turnId) {
    throw new Error("provider turn terminal identity requires provider, threadId and turnId");
  }
  return { provider, threadId, turnId };
}

function jsonValue(value) {
  return JSON.parse(JSON.stringify(value ?? null));
}

function sanitizeMessageIdentity(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const rootMessage = (Array.isArray(value.userMessages) ? value.userMessages : [])
    .find((message) => message?.role === "user") ?? null;
  const identity = consistentInterstreamRecordIdentity({
    clientUserMessageIds: [value.clientUserMessageId, rootMessage?.clientUserMessageId],
    origins: [
      value.messageOrigin ?? value.origin,
      rootMessage?.origin ?? rootMessage?.messageOrigin,
    ],
  });
  if (identity.conflicted) {
    delete value.clientUserMessageId;
    delete value.messageOrigin;
    delete value.origin;
    if (rootMessage) {
      delete rootMessage.clientUserMessageId;
      delete rootMessage.messageOrigin;
      delete rootMessage.origin;
    }
  }
  if (!identity.conflicted && identity.clientUserMessageId) {
    value.clientUserMessageId = identity.clientUserMessageId;
  }
  if (Array.isArray(value.userMessages)) {
    value.userMessages = value.userMessages.map((message) => sanitizeMessageIdentity(message));
  }
  return value;
}

function sanitizedTerminalPayload(value) {
  const payload = jsonValue(value ?? {});
  sanitizeMessageIdentity(payload?.completion);
  sanitizeMessageIdentity(payload?.history);
  return payload;
}

function contentHash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function parseJson(value, fallback = null) {
  try {
    return JSON.parse(String(value ?? ""));
  } catch {
    return fallback;
  }
}

function terminalRow(row) {
  if (!row) return null;
  return {
    provider: String(row.provider),
    threadId: String(row.thread_id),
    turnId: String(row.turn_id),
    terminalRevision: Number(row.terminal_revision),
    status: String(row.status),
    finalAnswer: String(row.final_answer),
    usageIdentity: String(row.usage_identity),
    lastMessage: parseJson(row.last_message_json),
    payload: parseJson(row.payload_json, {}),
    contentHash: String(row.content_hash),
    committedAt: String(row.committed_at),
  };
}

function outboxRow(row) {
  if (!row) return null;
  if (row.payload_json == null) throw new Error("Terminal outbox payload reference has no exact revision");
  const state = String(row.state);
  if (!OUTBOX_STATES.has(state)) throw new Error(`invalid terminal outbox state ${state}`);
  const telegramState = String(row.telegram_state ?? "not-requested");
  const commandState = String(row.command_state ?? "not-required");
  if (!TELEGRAM_STATES.has(telegramState)) throw new Error(`invalid Telegram intent state ${telegramState}`);
  if (!COMMAND_STATES.has(commandState)) throw new Error(`invalid command reconciliation state ${commandState}`);
  return {
    provider: String(row.provider),
    threadId: String(row.thread_id),
    turnId: String(row.turn_id),
    terminalRevision: Number(row.terminal_revision),
    state,
    attempts: Number(row.attempt_count) || 0,
    lastError: String(row.last_error ?? ""),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    payload: parseJson(row.payload_json, {}),
    channels: {
      projection: { state },
      command: {
        state: commandState,
        clientUserMessageId: String(row.command_client_user_message_id ?? "") || null,
        lastError: String(row.command_last_error ?? ""),
        updatedAt: String(row.command_updated_at ?? "") || null,
      },
      telegram: {
        state: telegramState,
        intent: parseJson(row.telegram_intent_json),
        deliveryId: String(row.telegram_delivery_id ?? "") || null,
        lastError: String(row.telegram_last_error ?? ""),
        updatedAt: String(row.telegram_updated_at ?? "") || null,
      },
    },
  };
}

function configure(database) {
  configureReadyAnswers(database);
  database.exec(`
    CREATE TABLE IF NOT EXISTS provider_turn_terminals (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      terminal_revision INTEGER NOT NULL,
      status TEXT NOT NULL,
      final_answer TEXT NOT NULL,
      usage_identity TEXT NOT NULL,
      last_message_json TEXT,
      payload_json TEXT NOT NULL,
      payload_bytes INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT NOT NULL,
      committed_at TEXT NOT NULL,
      PRIMARY KEY (provider, thread_id, turn_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS codex_terminal_attachment_recovery (
      provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      details_json TEXT NOT NULL, retry_at_ms INTEGER,
      PRIMARY KEY (provider, thread_id, turn_id)
    );
    CREATE INDEX IF NOT EXISTS codex_terminal_attachment_due_idx
      ON codex_terminal_attachment_recovery(retry_at_ms, provider, thread_id, turn_id) WHERE retry_at_ms IS NOT NULL;
    CREATE TABLE IF NOT EXISTS provider_turn_terminal_outbox (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      terminal_revision INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'projecting', 'delivered', 'superseded')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      payload_json TEXT NOT NULL,
      command_state TEXT NOT NULL DEFAULT 'not-required',
      command_client_user_message_id TEXT,
      command_last_error TEXT,
      command_updated_at TEXT,
      telegram_state TEXT NOT NULL DEFAULT 'not-requested',
      telegram_intent_json TEXT,
      telegram_delivery_id TEXT,
      telegram_last_error TEXT,
      telegram_updated_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (provider, thread_id, turn_id, terminal_revision)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS pending_ready_answer_retired AFTER UPDATE OF state ON provider_turn_terminal_outbox
      WHEN OLD.state IN ('pending','projecting') AND NEW.state NOT IN ('pending','projecting') BEGIN
      DELETE FROM pending_ready_answer WHERE provider=OLD.provider AND thread_id=OLD.thread_id
        AND turn_id=OLD.turn_id AND revision=OLD.terminal_revision;
    END;
    CREATE TRIGGER IF NOT EXISTS pending_ready_answer_deleted AFTER DELETE ON provider_turn_terminal_outbox BEGIN
      DELETE FROM pending_ready_answer WHERE provider=OLD.provider AND thread_id=OLD.thread_id
        AND turn_id=OLD.turn_id AND revision=OLD.terminal_revision;
    END;
    CREATE TRIGGER IF NOT EXISTS pending_ready_answer_corrected
      AFTER UPDATE OF last_message_json,payload_json,terminal_revision ON provider_turn_terminals BEGIN
      DELETE FROM pending_ready_answer WHERE provider=OLD.provider AND thread_id=OLD.thread_id AND turn_id=OLD.turn_id;
    END;
    CREATE INDEX IF NOT EXISTS provider_turn_terminal_outbox_pending_idx
      ON provider_turn_terminal_outbox(state, created_at, provider, thread_id, turn_id, terminal_revision);
    CREATE INDEX IF NOT EXISTS provider_turn_terminal_outbox_projection_retry_idx
      ON provider_turn_terminal_outbox(state, updated_at, created_at, provider, thread_id, turn_id, terminal_revision);
  `);
  configureTerminalReadIndexes(database);
  const terminalColumns = new Set(database.prepare("PRAGMA table_info(provider_turn_terminals)").all()
    .map((column) => String(column.name)));
  if (!terminalColumns.has("payload_bytes")) {
    database.exec("ALTER TABLE provider_turn_terminals ADD COLUMN payload_bytes INTEGER NOT NULL DEFAULT 0;");
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS provider_turn_terminals_recovery_idx
      ON provider_turn_terminals(committed_at DESC, provider, thread_id, turn_id, payload_bytes);
    CREATE INDEX IF NOT EXISTS provider_turn_terminals_history_size_idx
      ON provider_turn_terminals(provider, thread_id, turn_id, payload_bytes);
  `);
  trackHistoryRecoverySource(database, "provider_turn_terminals");
  // Only the newest bounded recovery window is migrated eagerly. substr caps
  // legacy blob inspection while still distinguishing every admissible
  // payload (<= 2 MiB) from an oversized candidate. New writes persist exact
  // byte length without asking SQLite to rescan JSON.
  database.prepare(`
    UPDATE provider_turn_terminals
    SET payload_bytes = length(CAST(substr(payload_json, 1, ?) AS BLOB))
    WHERE (provider, thread_id, turn_id) IN (
      SELECT provider, thread_id, turn_id
      FROM provider_turn_terminals
      WHERE payload_bytes = 0
      ORDER BY committed_at DESC, provider, thread_id, turn_id
      LIMIT ?
    )
  `).run(
    TERMINAL_PAYLOAD_METADATA_SAMPLE_CHARS,
    TERMINAL_PAYLOAD_METADATA_MIGRATION_LIMIT,
  );
  const columns = new Set(database.prepare("PRAGMA table_info(provider_turn_terminal_outbox)").all()
    .map((column) => String(column.name)));
  for (const [name, definition] of [
    ["command_state", "TEXT NOT NULL DEFAULT 'not-required'"],
    ["command_client_user_message_id", "TEXT"],
    ["command_last_error", "TEXT"],
    ["command_updated_at", "TEXT"],
    ["telegram_state", "TEXT NOT NULL DEFAULT 'not-requested'"],
    ["telegram_intent_json", "TEXT"],
    ["telegram_delivery_id", "TEXT"],
    ["telegram_last_error", "TEXT"],
    ["telegram_updated_at", "TEXT"],
  ]) {
    if (!columns.has(name)) database.exec(`ALTER TABLE provider_turn_terminal_outbox ADD COLUMN ${name} ${definition};`);
  }
  // The terminal writer stamps every command decision, including not-required.
  // Only unstamped rows from before the command channel need their payload inspected.
  const legacyCommandId = `COALESCE(
    NULLIF(payload_json -> '$.history.clientUserMessageId', 'null'),
    payload_json -> '$.completion.clientUserMessageId'
  )`;
  const legacyCommandCandidate = `command_state = 'not-required' AND command_updated_at IS NULL
    AND CASE WHEN json_valid(payload_json) THEN ${legacyCommandId} NOT IN ('null', '""') ELSE 0 END`;
  database.exec(`
    CREATE INDEX IF NOT EXISTS provider_turn_terminal_outbox_legacy_command_idx
      ON provider_turn_terminal_outbox(provider, thread_id, turn_id, terminal_revision)
      WHERE ${legacyCommandCandidate};
  `);
  const legacyCommandRows = database.prepare(`
    SELECT provider, thread_id, turn_id, terminal_revision, legacy.command_id_json
    FROM (
      SELECT provider, thread_id, turn_id, terminal_revision, ${legacyCommandId} AS command_id_json
      FROM provider_turn_terminal_outbox INDEXED BY provider_turn_terminal_outbox_legacy_command_idx
      WHERE ${legacyCommandCandidate}
    ) AS legacy
    JOIN provider_turn_terminals USING (provider, thread_id, turn_id, terminal_revision)
  `).all();
  const migrateCommand = database.prepare(`
    UPDATE provider_turn_terminal_outbox AS o
    SET command_state = ?, command_client_user_message_id = ?, command_updated_at = ?
    WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision = ?
      AND command_state = 'not-required' AND command_updated_at IS NULL
      AND EXISTS (SELECT 1 FROM provider_turn_terminals t
        WHERE (t.provider, t.thread_id, t.turn_id, t.terminal_revision) =
          (o.provider, o.thread_id, o.turn_id, o.terminal_revision))
  `);
  const migrationAt = new Date().toISOString();
  for (const row of legacyCommandRows) {
    const id = boundedClientUserMessageId(parseJson(row.command_id_json));
    migrateCommand.run(id ? "intent" : "not-required", id || null, migrationAt,
      row.provider, row.thread_id, row.turn_id, row.terminal_revision);
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS provider_turn_terminal_outbox_command_intent_idx
      ON provider_turn_terminal_outbox(provider, thread_id, turn_id, terminal_revision)
      WHERE command_state = 'intent';
    CREATE INDEX IF NOT EXISTS provider_turn_terminal_outbox_telegram_idx
      ON provider_turn_terminal_outbox(telegram_state, created_at, provider, thread_id, turn_id, terminal_revision);
  `);
}

function selectTerminal(database, key, maximumPayloadBytes = null) {
  return terminalRow(database.prepare(`
    SELECT provider, thread_id, turn_id, terminal_revision, status, final_answer,
      usage_identity, last_message_json, payload_json, content_hash, committed_at
    FROM provider_turn_terminals
    WHERE provider = ? AND thread_id = ? AND turn_id = ?
      AND (? IS NULL OR payload_bytes BETWEEN 1 AND ?)
  `).get(key.provider, key.threadId, key.turnId, maximumPayloadBytes, maximumPayloadBytes));
}

function selectOutbox(database, key) {
  return outboxRow(database.prepare(`
    SELECT ${OUTBOX_COLUMNS}
    FROM provider_turn_terminal_outbox AS outbox
    ${CURRENT_TERMINAL_PAYLOAD}
    WHERE outbox.provider = ? AND outbox.thread_id = ? AND outbox.turn_id = ? AND outbox.terminal_revision = ?
  `).get(key.provider, key.threadId, key.turnId, Number(key.terminalRevision)));
}

function selectCompletionTime(database, terminal, startedAt = terminal?.payload?.completion?.startedAt) {
  if (!terminal) return null;
  const completedAt = terminalCompletionTime(terminal.payload?.completion?.completedAt, startedAt);
  if (completedAt) return { completedAt, revision: terminal.terminalRevision };
  const earlier = database.prepare(`
    SELECT terminal_revision AS revision, json_extract(payload_json, '$.completion.completedAt') AS completedAt
    FROM provider_turn_terminal_outbox
    WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision < ?
      AND json_type(payload_json, '$.completion.completedAt') = 'text'
    ORDER BY terminal_revision DESC
  `).iterate(terminal.provider, terminal.threadId, terminal.turnId, terminal.terminalRevision);
  for (const row of earlier) {
    const time = terminalCompletionTime(row.completedAt, startedAt);
    if (time) return { completedAt: time, revision: Number(row.revision) };
  }
  return null;
}

export class ProviderTurnTerminalStore {
  #dataDir;
  #mutations;
  #mutationTimeoutMs;
  #configured = false;
  #readOnly;
  #catalogDatabaseFile;
  #legacyCitationReads = new Map();

  constructor({ dataDir, mutationTimeoutMs = 5_000, lookupInterstreamOrigin, catalogDatabaseFile, readOnly = false }) {
    this.lookupInterstreamOrigin = lookupInterstreamOrigin;
    if (!dataDir) throw new Error("ProviderTurnTerminalStore dataDir is required");
    this.#dataDir = dataDir;
    this.#readOnly = readOnly;
    this.#catalogDatabaseFile = catalogDatabaseFile;
    if (!readOnly) this.#mutations = runtimeDatabaseMutations(this.#dataDir);
    this.#mutationTimeoutMs = Math.max(1, Number(mutationTimeoutMs) || 5_000);
  }

  #enqueue(operation, requestId = null, { yieldBeforeExecute = false } = {}) {
    return this.#mutations.run(operation, {
      timeoutMs: this.#mutationTimeoutMs,
      requestId,
      yieldBeforeExecute,
    });
  }

  #database() {
    const database = openRuntimeDatabase(this.#dataDir);
    try {
      if (!this.#configured) {
        configure(database);
        this.#configured = true;
      }
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  async #read(operation) {
    // At cold start this instance may still own a legacy schema migration.
    if (!this.#configured && !this.#readOnly) await this.#enqueue(() => this.#database().close());
    const read = () => {
      const database = openRuntimeDatabase(this.#dataDir, { readOnly: true,
        ...(this.#readOnly ? { readTimeoutMs: Math.ceil(this.#mutationTimeoutMs) } : {}) });
      try { return operation(database); } finally { database.close(); }
    };
    if (this.#readOnly) return read();
    // Opening or closing a reader can briefly contend on the WAL. Keep the
    // main-thread connection nonblocking and wait outside the mutation owner.
    const deadline = performance.now() + this.#mutationTimeoutMs;
    for (let delay = 10; ; delay = Math.min(100, delay * 2)) {
      try { return read(); }
      catch (error) {
        const remaining = deadline - performance.now();
        if (!sqliteContention(error) || remaining <= 0) throw error;
        await wait(Math.min(delay, remaining));
      }
    }
  }

  static readRecoveryPage({ dataDir, operation, options }) {
    const store = new ProviderTurnTerminalStore({ dataDir, readOnly: true });
    switch (operation) {
      case "startup-commands": return store.startupPendingCommands(options);
      case "outbox": return store.pending(options);
      case "projections": return store.pendingProjections(options);
      case "catalog-terminals": return store.catalogTerminalRevisions(options);
      case "legacy-handoffs": return Array.isArray(options) ? store.confirmLegacyHandoffs(options)
        : store.confirmLegacyHandoffs(options.completions, undefined, { withReferences: true });
      case "legacy-snapshot-references": return store.readLegacyCompletionReferences(options);
      case "settled-local-executions": return store.confirmSettledLocalExecutions(options);
      case "settled-local-execution-pages": return store.confirmSettledLocalExecutionPages(options);
      default: throw new Error("Unknown terminal recovery read");
    }
  }

  async #readRecoveryPage(operation, options, read, signal, { prepare = true } = {}) {
    if (this.#readOnly) return this.#read(read);
    signal?.throwIfAborted();
    if (prepare && !this.#configured) await this.#enqueue(() => this.#database().close());
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./terminal-recovery-reader-worker.mjs", import.meta.url), {
        workerData: { dataDir: this.#dataDir, operation, options },
      });
      const abort = () => { void worker.terminate(); };
      let reply, failure;
      signal?.addEventListener("abort", abort, { once: true });
      worker.once("message", value => { reply = value; });
      worker.once("error", error => { failure = error; });
      worker.once("exit", code => {
        signal?.removeEventListener("abort", abort);
        if (signal?.aborted) reject(signal.reason);
        else if (failure || code !== 0 || !reply) reject(failure ?? new Error(`Terminal recovery reader exited (${code})`));
        else if (reply.error) reject(Object.assign(new Error(reply.error.message), { code: reply.error.code }));
        else resolve(reply.page);
      });
      if (signal?.aborted) abort();
    });
  }

  async backfillReadyAnswerTitles({ signal } = {}) {
    signal?.throwIfAborted();
    if (!this.#configured) await this.#enqueue(() => this.#database().close());
    // An injected origin reader is also supported by the standalone owner.
    // The runtime uses the read-only catalog in the worker.
    const reader = this.lookupInterstreamOrigin && !this.#catalogDatabaseFile ? null
      : createReadyAnswerSnapshotReader({ dataDir: this.#dataDir,
        catalogDatabaseFile: this.#catalogDatabaseFile, kind: "recovery" });
    const abort = () => { void reader?.close(); };
    signal?.addEventListener("abort", abort, { once: true });
    const readPage = async (step, after) => {
      signal?.throwIfAborted();
      const request = { step, after };
      if (!reader) return this.#read(db => readReadyAnswerRecoveryPage(db, request, this.lookupInterstreamOrigin));
      try {
        return (await reader.read({ key: JSON.stringify(request), recoveryPage: request })).page;
      } catch (error) {
        signal?.throwIfAborted();
        throw error;
      }
    };
    try {
      await this.#repairStaleReadyAnswers(readPage, signal);
      let more;
      do {
        const { rows, next } = await readPage("titles");
        if (rows.length) await this.#saveReadyAnswerRecoveryPage(signal, db => {
          const title = db.prepare(`UPDATE ready_answer_title AS h SET prefix=?
            WHERE provider=? AND thread_id=? AND turn_id=? AND revision=? AND prefix IS NULL
              AND EXISTS (SELECT 1 FROM ready_answer_index i
                WHERE (i.provider,i.thread_id,i.turn_id,i.revision)=(h.provider,h.thread_id,h.turn_id,h.revision))`);
          const classify = db.prepare(`UPDATE ready_answer_index SET interstream=1
            WHERE provider=? AND thread_id=? AND turn_id=? AND revision=? AND interstream=0`);
          let changed = 0;
          for (const { key, prefix, interstream } of rows) {
            const identity = [key.provider, key.threadId, key.turnId, key.terminalRevision];
            const updated = title.run(prefix, ...identity).changes;
            if (updated && interstream) classify.run(...identity);
            changed += Number(updated);
          }
          if (changed) db.exec("UPDATE ready_answer_revision SET revision=revision+1 WHERE singleton=1");
        });
        more = next;
      } while (more);
      await this.#backfillPendingAnswers(readPage, signal);
      await this.#backfillReadyAnswerStatus(readPage, signal, "indexed-status", "ready_answer_index");
      await this.#backfillReadyAnswerStatus(readPage, signal, "pending-status", "pending_ready_answer");
    } finally {
      signal?.removeEventListener("abort", abort);
      await reader?.close();
    }
    await this.#backfillCitationPresence(signal);
  }

  #saveReadyAnswerRecoveryPage(signal, save) {
    return this.#enqueue(() => {
      signal?.throwIfAborted();
      const db = this.#database();
      try {
        db.exec("BEGIN IMMEDIATE");
        save(db);
        db.exec("COMMIT");
      } finally {
        db.close();
      }
    });
  }

  async #backfillReadyAnswerStatus(readPage, signal, step, table) {
    let page;
    while ((page = await readPage(step))) {
      await this.#saveReadyAnswerRecoveryPage(signal, db => {
        const { marker, previous, next, rows } = page;
        const readMarker = db.prepare("SELECT value FROM runtime_store_meta WHERE key=?");
        if ((readMarker.get(marker)?.value ?? null) !== previous) return;
        const unresolved = db.prepare(`SELECT 1 FROM ${table} p
          LEFT JOIN ready_answer_title h USING(provider,thread_id,turn_id,revision)
          WHERE (p.provider,p.thread_id,p.turn_id,p.revision)=(?,?,?,?)
            AND (h.status_revision IS NOT p.revision OR h.terminal_status IS NULL)`);
        let changed = false;
        for (const { key, status, failureCode } of rows) {
          if (!unresolved.get(key.provider, key.threadId, key.turnId, key.terminalRevision)) continue;
          saveReadyAnswerStatus(db, key, status, failureCode);
          changed = true;
        }
        db.prepare(`INSERT INTO runtime_store_meta(key,value) VALUES (?,?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(marker, next);
        if (changed) db.exec("UPDATE ready_answer_revision SET revision=revision+1 WHERE singleton=1");
      });
    }
  }

  recoverLegacyCitation(value) {
    const key = { ...identity(value), revision: value.revision };
    if (key.provider !== "codex" || !Number.isSafeInteger(key.revision) || key.revision <= 0) return;
    const id = JSON.stringify([key.provider, key.threadId, key.turnId, key.revision]);
    const pending = this.#legacyCitationReads.get(id);
    if (pending) return pending;
    const operation = this.#readCitationPage({ key }).then(async ({ records }) => {
      const [record] = records;
      if (!record) return undefined;
      // Another reader can have indexed this revision in the meantime. The
      // caller still validates the current revision and bit before reusing it.
      await this.#saveCitationPresence(records);
      return record.projection ?? null;
    }).finally(() => this.#legacyCitationReads.delete(id));
    this.#legacyCitationReads.set(id, operation);
    return operation;
  }

  async #backfillCitationPresence(signal) {
    let after = ["", ""];
    while (after) {
      const page = await this.#readCitationPage({ after, signal });
      if (page.records.length) await this.#saveCitationPresence(page.records, signal);
      after = page.next;
    }
  }

  #readCitationPage({ after, key, signal }) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./terminal-citation-backfill-worker.mjs", import.meta.url), {
        workerData: { file: runtimeDatabasePath(this.#dataDir), after, key, timeout: Math.ceil(this.#mutationTimeoutMs) },
        execArgv: [],
      });
      let result, failure;
      const abort = () => { void worker.terminate(); };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      worker.once("message", value => { result = value; });
      worker.once("error", error => { failure = error; });
      worker.once("exit", code => {
        signal?.removeEventListener("abort", abort);
        if (signal?.aborted) reject(signal.reason);
        else if (failure || code !== 0 || !result) reject(failure ?? new Error(`Terminal citation reader exited (${code})`));
        else resolve(result);
      });
    });
  }

  #saveCitationPresence(records, signal) {
    return this.#enqueue(() => {
      signal?.throwIfAborted();
      const db = this.#database();
      try {
        db.exec("BEGIN IMMEDIATE");
        const insert = db.prepare(`
          INSERT INTO ready_answer_citation(provider,thread_id,turn_id,revision,cited)
          SELECT provider,thread_id,turn_id,terminal_revision,?
          FROM provider_turn_terminals INDEXED BY terminal_current_revision
          WHERE provider=? AND thread_id=? AND turn_id=? AND terminal_revision=?
          ON CONFLICT(provider,thread_id,turn_id) DO UPDATE SET revision=excluded.revision,cited=excluded.cited
          WHERE ready_answer_citation.revision<excluded.revision
        `);
        for (const { cited, provider, threadId, turnId, revision } of records) {
          insert.run(cited, provider, threadId, turnId, revision);
        }
        db.exec("COMMIT");
      } finally { db.close(); }
    });
  }

  async #repairStaleReadyAnswers(readPage, signal) {
    let after = ["", "", ""];
    while (after) {
      const { rows, next } = await readPage("stale", after);
      if (rows.length) await this.#saveReadyAnswerRecoveryPage(signal, db => {
        const current = db.prepare(`SELECT 1 FROM stale_ready_answer s CROSS JOIN provider_turn_terminals t
          WHERE (s.provider,s.thread_id,s.turn_id) = (?,?,?)
            AND (t.provider,t.thread_id,t.turn_id) = (s.provider,s.thread_id,s.turn_id) AND t.terminal_revision=?`);
        for (const { key, fields, prefix, status, failureCode } of rows) {
          if (current.get(key.provider, key.threadId, key.turnId, key.terminalRevision)) {
            indexReadyAnswerFields(db, key, fields, { preparedPrefix: prefix, status, failureCode });
          }
        }
      });
      after = next;
    }
  }

  async #backfillPendingAnswers(readPage, signal) {
    let after = ["", "", "", 0];
    while (after) {
      const { rows, next } = await readPage("pending", after);
      if (rows.length) await this.#saveReadyAnswerRecoveryPage(signal, db => {
        const eligible = db.prepare(`SELECT 1 FROM provider_turn_terminal_outbox o INDEXED BY terminal_pending_read_keys_by_turn
          JOIN provider_turn_terminals t INDEXED BY terminal_current_revision
            USING(provider,thread_id,turn_id,terminal_revision)
          WHERE o.provider=$provider AND o.thread_id=$threadId AND o.turn_id=$turnId
            AND o.terminal_revision=$terminalRevision AND o.state IN ('pending','projecting')
            AND NOT EXISTS (SELECT 1 FROM ready_answer_index i WHERE i.provider=o.provider
              AND i.thread_id=o.thread_id AND i.turn_id=o.turn_id)
            AND NOT EXISTS (SELECT 1 FROM pending_ready_answer p WHERE p.provider=o.provider
              AND p.thread_id=o.thread_id AND p.turn_id=o.turn_id AND p.revision=o.terminal_revision)`);
        const insert = db.prepare("INSERT INTO pending_ready_answer VALUES (?,?,?,?,?,?,?)");
        for (const { key, completed, interstream, prefix, status, failureCode } of rows) {
          if (!eligible.get(key)) continue;
          saveReadyAnswerStatus(db, key, status, failureCode);
          insert.run(key.provider, key.threadId, key.turnId, key.terminalRevision, completed, interstream, prefix);
        }
      });
      after = next;
    }
  }

  #withCompletionLock(key, operation) {
    const digest = contentHash([key.provider, key.threadId, key.turnId]);
    const lockPath = path.join(path.resolve(this.#dataDir), `turn-completion-${digest}`);
    return withInterprocessLocks([lockPath], operation);
  }

  async withCurrentCompletionRevision(value, operation) {
    const key = identity(value);
    if (key.provider !== "codex") return null;
    return this.#withCompletionLock(key, async (lease) => {
      if (!this.completionTime(value)) return null;
      await lease.assertOwned();
      const result = await operation();
      await lease.assertOwned();
      if (!this.completionTime(value)) throw new Error("Codex terminal revision changed during journal repair");
      return result;
    });
  }

  commit(value) {
    const key = identity(value);
    const expectedTerminalRevision = value.expectedTerminalRevision == null
      ? null
      : Number(value.expectedTerminalRevision);
    if (expectedTerminalRevision != null
      && (!Number.isSafeInteger(expectedTerminalRevision) || expectedTerminalRevision < 1)) {
      throw new Error("expected terminal revision must be a positive safe integer");
    }
    const terminalStatusCorrection = value.terminalStatusCorrection === true;
    if (terminalStatusCorrection && expectedTerminalRevision == null) {
      throw new Error("terminal status correction requires the exact prior revision");
    }
    const basePayload = sanitizedTerminalPayload(value.payload);
    const status = text(value.status) || "completed";
    const finalAnswer = String(value.finalAnswer ?? "").trim();
    const usageIdentity = text(value.usageIdentity);
    const lastMessage = value.lastMessage == null ? null : jsonValue(value.lastMessage);
    const requestedTelegramIntent = value.channels?.telegram?.requested === true
      ? jsonValue(value.channels.telegram)
      : null;
    const commit = (completionLockHeld = false) => this.#enqueue(() => {
      const database = this.#database();
      try {
        database.exec("BEGIN IMMEDIATE");
        const current = selectTerminal(database, key);
        if (key.provider === "codex" && current && !completionLockHeld
          && !terminalCompletionTime(current.payload?.completion?.completedAt, current.payload?.completion?.startedAt)) {
          // Only a revision with an absent or invalid time can be under
          // historical repair. Release the SQLite writer before taking its lock.
          database.exec("ROLLBACK");
          return COMPLETION_WRITER_REQUIRES_LOCK;
        }
        const currentOutbox = current ? selectOutbox(database, current) : null;
        const completion = basePayload.completion;
        // A later observation may lack the already captured project binding.
        const retainedJournalProject = current?.payload?.completion?.journalProjectRoot;
        if (retainedJournalProject && completion && !Array.isArray(completion) && typeof completion === "object") {
          completion.journalProjectRoot = retainedJournalProject;
        }
        if (key.provider === "codex" && completion && !Array.isArray(completion)
          && typeof completion === "object") {
          const incomingTime = terminalCompletionTime(completion.completedAt, completion.startedAt);
          const previous = selectCompletionTime(database, current);
          const retainedTime = terminalCompletionTime(previous?.completedAt, completion.startedAt);
          // A repeat after restart can obtain a fresh observation from the
          // in-memory registry. Only a new turn or an exact correction owns it.
          const exactTime = terminalStatusCorrection || !current ? incomingTime : retainedTime;
          completion.completedAt = exactTime || (completion.completedAt === null ? null : "");
          if (lastMessage) lastMessage.updatedAt = completion.completedAt;
        }
        const storedTelegramIntent = ["intent", "uncertain"].includes(
          currentOutbox?.channels?.telegram?.state,
        ) ? currentOutbox.channels.telegram.intent : null;
        const inheritedTelegramIntent = storedTelegramIntent
          ? (({ id: _id, identity: _identity, channel: _channel, ...intent }) => {
              const previousAnswer = String(current?.finalAnswer ?? "").trim();
              const previousMessage = String(intent.message ?? "");
              if (Object.hasOwn(intent, "answer")) intent.answer = finalAnswer;
              if (Object.hasOwn(intent, "speechText")) intent.speechText = finalAnswer;
              if (!previousMessage || previousMessage === previousAnswer) intent.message = finalAnswer;
              else if (previousAnswer && previousMessage.startsWith(previousAnswer)) {
                intent.message = `${finalAnswer}${previousMessage.slice(previousAnswer.length)}`;
              }
              return intent;
            })(storedTelegramIntent)
          : null;
        // A later projection of the same provider turn may be silent, but it
        // cannot revoke a delivery intent already committed for that turn.
        // A status correction reprojects the exact turn; it is not a new
        // Telegram delivery. Keep an already uncertain older intent under its
        // original revision/identity for supported same-ID reconciliation.
        const telegramIntent = terminalStatusCorrection
          ? null : requestedTelegramIntent ?? inheritedTelegramIntent;
        if (expectedTerminalRevision != null
          && current?.terminalRevision !== expectedTerminalRevision) {
          database.exec("COMMIT");
          return {
            terminal: current,
            outbox: currentOutbox,
            created: false,
            conflict: true,
          };
        }
        if (terminalStatusCorrection && (!current || current.status === status)) {
          database.exec("COMMIT");
          return { terminal: current, outbox: currentOutbox, created: false, conflict: true };
        }
        if (NON_TERMINAL_STATUSES.has(status.toLowerCase())) {
          if (!current) throw new Error(`cannot commit non-terminal provider turn status ${status}`);
          database.exec("COMMIT");
          return {
            terminal: current,
            outbox: selectOutbox(database, current),
            created: false,
            absorbed: true,
          };
        }
        if (current && value.preserveResponseAttachments) {
          const known = mergeTerminalResponseAttachments(current.payload?.completion?.responseAttachments,
            current.payload?.history?.responseAttachments);
          for (const part of [basePayload?.completion, basePayload?.history]) {
            if (part && typeof part === "object" && !Array.isArray(part)) {
              part.responseAttachments = mergeTerminalResponseAttachments(known, part.responseAttachments);
            }
          }
        }
        // A managed observation can follow an earlier terminal commit or be a
        // content duplicate. A settled row prevents reopening the same scan.
        if (key.provider === "codex" && value.attachmentRecovery) {
          database.prepare(`
            INSERT INTO codex_terminal_attachment_recovery
              (provider, thread_id, turn_id, details_json, retry_at_ms) VALUES (?, ?, ?, ?, 0)
            ON CONFLICT(provider, thread_id, turn_id) DO NOTHING
          `).run(key.provider, key.threadId, key.turnId, JSON.stringify(value.attachmentRecovery));
        }
        const terminalContentHash = (failureCode, failureDetail) => contentHash({
          status,
          finalAnswer,
          usageIdentity,
          lastMessageText: String(lastMessage?.text ?? "").trim(),
          responseAttachments: basePayload?.completion?.responseAttachments ?? [],
          ...(failureCode ? { terminalFailureCode: failureCode } : {}),
          ...(failureDetail ? { terminalFailureDetail: failureDetail } : {}),
          telegramIntent,
          ...([basePayload?.completion, basePayload?.history].some((part) => (
            text(part?.operationKind) && text(part.operationKind) !== "user-turn"
          )) ? {
              classification: [basePayload?.completion, basePayload?.history].map((part) => ({
                operationKind: text(part?.operationKind) || "user-turn",
              })),
            } : {}),
        });
        const { terminalFailureCode: failureCode, terminalFailureDetail: failureDetail } = basePayload?.completion ?? {};
        const hash = terminalContentHash(failureCode, failureDetail);
        // Omitted reason is compatible with an otherwise identical retry.
        // A new revision gets its reason exclusively from the new terminal.
        const previous = status === "failed" ? current?.payload?.completion : null;
        const sparseDuplicate = previous && current.contentHash === terminalContentHash(
          failureCode ?? previous.terminalFailureCode, failureDetail ?? previous.terminalFailureDetail,
        );
        if (current?.contentHash === hash || sparseDuplicate) {
          const journalProjectRoot = completion?.journalProjectRoot;
          if (!retainedJournalProject && journalProjectRoot && current.payload?.completion) {
            // Complete the saved routing evidence without replaying any channel.
            const payload = {
              ...current.payload,
              completion: { ...current.payload.completion, journalProjectRoot },
            };
            const payloadJson = JSON.stringify(payload);
            const revision = [key.provider, key.threadId, key.turnId, current.terminalRevision];
            database.prepare(`
              UPDATE provider_turn_terminals SET payload_json = ?, payload_bytes = ?
              WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision = ?
            `).run(payloadJson, Buffer.byteLength(payloadJson, "utf8"), ...revision);
            // Older outboxes can still hold their own copy of this exact payload.
            database.prepare(`
              UPDATE provider_turn_terminal_outbox
              SET payload_json = json_set(payload_json, '$.completion.journalProjectRoot', ?)
              WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision = ?
                AND payload_json <> ''
            `).run(journalProjectRoot, ...revision);
            const outbox = selectOutbox(database, current);
            database.exec("COMMIT");
            return { terminal: { ...current, payload }, outbox, created: false };
          }
          database.exec("COMMIT");
          return { terminal: current, outbox: currentOutbox, created: false };
        }
        const terminalRevision = (current?.terminalRevision ?? 0) + 1;
        const committedAt = new Date().toISOString();
        const revisionIdentity = { ...key, terminalRevision };
        const revisionLastMessage = lastMessage ? {
          ...lastMessage,
          ...revisionIdentity,
          identity: `${key.provider}\0${key.threadId}\0${key.turnId}\0${terminalRevision}`,
        } : null;
        const incomingCommand = terminalMessageCommandEvidence(basePayload, key);
        const previousCommand = terminalMessageCommandEvidence(current?.payload, key);
        const earlierRunId = current?.payload?.history?.id ?? current?.payload?.completion?.runId;
        const incomingRunId = basePayload?.history?.id ?? basePayload?.completion?.runId;
        const kind = basePayload?.history?.operationKind ?? basePayload?.completion?.operationKind;
        const priorKind = current?.payload?.history?.operationKind ?? current?.payload?.completion?.operationKind;
        const incompatibleCommand = previousCommand.id && (
          (incomingCommand.id && incomingCommand.id !== previousCommand.id)
          || (incomingRunId && earlierRunId && incomingRunId !== earlierRunId)
          || (kind && priorKind && kind !== priorKind));
        const retainStart = !incomingCommand.conflicted && !previousCommand.conflicted && !incompatibleCommand
          && !basePayload?.history?.providerStart && previousCommand.start
          && (!incomingCommand.id || incomingCommand.id === previousCommand.id)
          && (!incomingRunId || incomingRunId === earlierRunId)
          && (!kind || kind === "user-turn") && (!priorKind || priorKind === "user-turn");
        const payload = {
          ...basePayload,
          ...(incompatibleCommand ? { commandIdentityConflicted: true } : {}),
          ...(retainStart ? { history: { ...basePayload.history, provider: key.provider,
            threadId: key.threadId, turnId: key.turnId, providerStart: previousCommand.start,
            ...(earlierRunId ? { id: earlierRunId } : {}) } } : {}),
          identity: revisionIdentity,
          terminalRevision,
          lastMessage: revisionLastMessage,
        };
        const revisionTelegramIntent = telegramIntent ? {
          ...telegramIntent,
          id: `${key.provider}\0${key.threadId}\0${key.turnId}\0${terminalRevision}\0telegram`,
          identity: revisionIdentity,
          channel: "telegram",
        } : null;
        const commandClientUserMessageId = terminalMessageCommandEvidence(payload, key).id;
        const payloadJson = JSON.stringify(payload);
        if (current) {
          // Preserve the prior revision's raw bytes before replacing its owner.
          // A full legacy outbox payload is already an independent revision.
          database.prepare(`
            UPDATE provider_turn_terminal_outbox AS outbox
            SET payload_json = (
              SELECT terminal.payload_json FROM provider_turn_terminals AS terminal
              WHERE terminal.provider = outbox.provider AND terminal.thread_id = outbox.thread_id
                AND terminal.turn_id = outbox.turn_id AND terminal.terminal_revision = outbox.terminal_revision
            )
            WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision = ?
              AND payload_json = ''
          `).run(key.provider, key.threadId, key.turnId, current.terminalRevision);
        }
        database.prepare(`
          INSERT INTO provider_turn_terminals (
            provider, thread_id, turn_id, terminal_revision, status, final_answer,
            usage_identity, last_message_json, payload_json, payload_bytes, content_hash, committed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(provider, thread_id, turn_id) DO UPDATE SET
            terminal_revision = excluded.terminal_revision,
            status = excluded.status,
            final_answer = excluded.final_answer,
            usage_identity = excluded.usage_identity,
            last_message_json = excluded.last_message_json,
            payload_json = excluded.payload_json,
            payload_bytes = excluded.payload_bytes,
            content_hash = excluded.content_hash,
            committed_at = excluded.committed_at
        `).run(
          key.provider, key.threadId, key.turnId, terminalRevision, status, finalAnswer,
          usageIdentity, revisionLastMessage ? JSON.stringify(revisionLastMessage) : null,
          payloadJson, Buffer.byteLength(payloadJson, "utf8"), hash, committedAt,
        );
        if (key.provider === "codex") {
          const cited = Number(Boolean(committedAnswerReferences(revisionLastMessage, payload)?.length));
          database.prepare(`INSERT INTO ready_answer_citation(provider,thread_id,turn_id,revision,cited) VALUES (?,?,?,?,?)
            ON CONFLICT(provider,thread_id,turn_id) DO UPDATE SET revision=excluded.revision,cited=excluded.cited`)
            .run(key.provider, key.threadId, key.turnId, terminalRevision, cited);
        }
        indexReadyAnswer(database, revisionIdentity, revisionLastMessage, payload, {
          newRevision: true, lookupOrigin: this.lookupInterstreamOrigin, status,
        });
        database.prepare(`
          UPDATE provider_turn_terminal_outbox
          SET state = CASE
                WHEN state IN ('pending', 'projecting') THEN 'superseded'
                ELSE state
              END,
              command_state = CASE
                WHEN command_state = 'intent' THEN 'superseded'
                ELSE command_state
              END,
              telegram_state = CASE
                 WHEN telegram_state = 'intent' THEN 'superseded'
                 WHEN telegram_state = 'uncertain' AND ? = 1 THEN 'superseded-uncertain'
                 WHEN telegram_state = 'uncertain' THEN 'superseded'
                ELSE telegram_state
              END,
              updated_at = ?, telegram_updated_at = ?
          WHERE provider = ? AND thread_id = ? AND turn_id = ?
            AND (
              state IN ('pending', 'projecting')
              OR command_state = 'intent'
              OR telegram_state IN ('intent', 'uncertain')
            )
        `).run(terminalStatusCorrection ? 1 : 0,
          committedAt, committedAt, key.provider, key.threadId, key.turnId);
        database.prepare(`
          INSERT INTO provider_turn_terminal_outbox (
            provider, thread_id, turn_id, terminal_revision, state, attempt_count,
            last_error, payload_json, command_state, command_client_user_message_id,
            command_updated_at, telegram_state, telegram_intent_json,
            telegram_updated_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'pending', 0, NULL, '', ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          key.provider, key.threadId, key.turnId, terminalRevision,
          commandClientUserMessageId ? "intent" : "not-required",
          commandClientUserMessageId || null,
          committedAt,
          revisionTelegramIntent ? "intent" : "not-requested",
          revisionTelegramIntent ? JSON.stringify(revisionTelegramIntent) : null,
          committedAt, committedAt, committedAt,
        );
        database.exec("COMMIT");
        return {
          terminal: selectTerminal(database, revisionIdentity),
          outbox: selectOutbox(database, revisionIdentity),
          created: true,
        };
      } catch (error) {
        try { database.exec("ROLLBACK"); } catch {}
        throw error;
      } finally {
        database.close();
      }
    }, `${key.provider}\0${key.threadId}\0${key.turnId}`, { yieldBeforeExecute: true });
    return commit().then((result) => result === COMPLETION_WRITER_REQUIRES_LOCK
      ? this.#withCompletionLock(key, () => commit(true)) : result);
  }

  catalogTerminalRevisions(identities) {
    return this.#readRecoveryPage("catalog-terminals", identities, database => {
      database.exec("BEGIN");
      try {
        const statement = database.prepare(`SELECT terminal_revision, status FROM provider_turn_terminals
          WHERE provider=? AND thread_id=? AND turn_id=?`);
        return identities.map(({ provider, threadId, turnId }) => {
          const row = statement.get(provider, threadId, turnId);
          return providerRunTerminalStatusSupported(row?.status) ? row.terminal_revision : null;
        });
      } finally {
        database.exec("ROLLBACK");
      }
    });
  }

  readStatuses({ provider, threadId, turnIds }) {
    const statuses = new Map();
    if (!turnIds.length) return statuses;
    let database;
    try {
      database = openRuntimeDatabase(this.#dataDir, { readOnly: true });
      const select = database.prepare(`SELECT status FROM provider_turn_terminals
        WHERE provider = ? AND thread_id = ? AND turn_id = ?`);
      for (const turnId of turnIds) {
        const key = identity({ provider, threadId, turnId });
        const row = select.get(key.provider, key.threadId, key.turnId);
        if (row) statuses.set(key.turnId, row.status);
      }
    } catch (error) {
      // An unopened or transiently unavailable ledger proves no terminal.
      if (error?.code !== "ERR_SQLITE_ERROR") throw error;
    } finally {
      database?.close();
    }
    return statuses;
  }

  get(value, { maximumPayloadBytes = null } = {}) {
    const key = identity(value);
    return this.#read(database => {
      return selectTerminal(database, key, maximumPayloadBytes);
    });
  }
  readRevision(value, { includeCommandId = false, includeStatus = false } = {}) {
    const key = identity(value);
    return this.#read(database => {
      const row = database.prepare(`
        SELECT terminal.terminal_revision AS revision, terminal.status, outbox.command_state, outbox.command_last_error,
               outbox.command_client_user_message_id AS command_id
        FROM provider_turn_terminals AS terminal
        LEFT JOIN provider_turn_terminal_outbox AS outbox
          ON outbox.provider = terminal.provider AND outbox.thread_id = terminal.thread_id
          AND outbox.turn_id = terminal.turn_id AND outbox.terminal_revision = terminal.terminal_revision
        WHERE terminal.provider = ? AND terminal.thread_id = ? AND terminal.turn_id = ?
      `).get(key.provider, key.threadId, key.turnId);
      return row ? {
        terminalRevision: Number(row.revision),
        ...(includeStatus ? { status: row.status } : {}),
        commandAcknowledged: row.command_state === "acked" && !row.command_last_error,
        ...(includeCommandId ? { commandId: row.command_id ?? "" } : {}),
      } : null;
    });
  }

  withCurrentCommandRevision(value, commandId, operation, { requireNoCommandIntent = false } = {}) {
    const key = identity(value);
    return this.#enqueue(async () => {
      const database = this.#database();
      try {
        // The ledger uses a separate SQLite file. Hold the terminal writer
        // through its command CAS so a new revision cannot invalidate the proof.
        database.exec("BEGIN IMMEDIATE");
        const row = database.prepare(`
          SELECT terminal.terminal_revision AS revision, outbox.command_client_user_message_id AS command_id,
            outbox.command_state
          FROM provider_turn_terminals AS terminal
          LEFT JOIN provider_turn_terminal_outbox AS outbox
            ON outbox.provider = terminal.provider AND outbox.thread_id = terminal.thread_id
            AND outbox.turn_id = terminal.turn_id AND outbox.terminal_revision = terminal.terminal_revision
          WHERE terminal.provider = ? AND terminal.thread_id = ? AND terminal.turn_id = ?
        `).get(key.provider, key.threadId, key.turnId);
        const current = row?.revision === value.terminalRevision && (!row.command_id || row.command_id === commandId)
          && (!requireNoCommandIntent || (row.command_state === "not-required" && !row.command_id));
        const outcome = current ? await operation() : null;
        database.exec("COMMIT");
        return outcome;
      } catch (error) {
        try { database.exec("ROLLBACK"); } catch {}
        throw error;
      } finally {
        database.close();
      }
    }, commandId);
  }

  commandRecoveryEvidence(value, terminalRevision) {
    const key = identity(value);
    return this.#read(database => {
      const row = database.prepare(`
        SELECT
          json_extract(payload_json, '$.commandIdentityConflicted') AS conflict,
          json_extract(payload_json, '$.identity.provider') AS provider,
          json_extract(payload_json, '$.identity.threadId') AS thread_id,
          json_extract(payload_json, '$.identity.turnId') AS turn_id,
          json_extract(payload_json, '$.terminalRevision') AS revision,
          json_extract(payload_json, '$.completion.clientUserMessageId') AS completion_id,
          json_extract(payload_json, '$.completion.runId') AS run_id,
          json_extract(payload_json, '$.history.commandIdentityConflicted') AS history_conflict,
          json_extract(payload_json, '$.history.clientUserMessageId') AS history_id,
          json_extract(payload_json, '$.history.id') AS history_run_id,
          json_extract(payload_json, '$.history.provider') AS history_provider,
          json_extract(payload_json, '$.history.threadId') AS history_thread_id,
          json_extract(payload_json, '$.history.turnId') AS history_turn_id,
          json_extract(payload_json, '$.history.providerStart') AS provider_start
        FROM provider_turn_terminal_outbox
        WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision = ?
          AND json_valid(payload_json)
      `).get(key.provider, key.threadId, key.turnId, terminalRevision);
      if (!row) return null;
      if (row.provider !== key.provider || row.thread_id !== key.threadId || row.turn_id !== key.turnId
        || row.revision !== terminalRevision || (row.run_id && row.history_run_id && row.run_id !== row.history_run_id)) {
        return { conflicted: true };
      }
      const { id, conflicted } = terminalMessageCommandEvidence({
        commandIdentityConflicted: row.conflict === 1,
        completion: { clientUserMessageId: row.completion_id },
        history: {
          commandIdentityConflicted: row.history_conflict === 1,
          clientUserMessageId: row.history_id, provider: row.history_provider,
          threadId: row.history_thread_id, turnId: row.history_turn_id, providerStart: parseJson(row.provider_start),
        },
      }, key);
      return { id, conflicted, runId: row.run_id ?? row.history_run_id };

    });
  }

  completionTime(value) {
    const key = identity(value);
    const revision = Number(value?.terminalRevision);
    if (key.provider !== "codex" || !Number.isSafeInteger(revision) || revision < 1) return null;
    const database = openRuntimeDatabase(this.#dataDir, { readOnly: true });
    try {
      // The terminal and previous revision are read under the same SQLite snapshot.
      database.exec("BEGIN");
      const terminal = selectTerminal(database, key);
      if (terminal?.terminalRevision !== revision) return null;
      const storedTime = selectCompletionTime(database, terminal);
      return {
        ...key,
        terminalRevision: revision,
        startedAt: terminal.payload?.completion?.startedAt ?? "",
        runId: terminal.payload?.completion?.runId ?? "",
        status: terminal.status,
        completedAt: storedTime?.completedAt ?? "",
        sourceRevision: storedTime?.revision ?? null,
      };
    } finally {
      database.close();
    }
  }

  precedingProjectionCompletedAt(value) {
    const key = identity(value);
    const revision = Number(value?.terminalRevision);
    if (!Number.isSafeInteger(revision) || revision < 2) return Promise.resolve(null);
    return this.#read(database => {
      return selectPrecedingProjectionCompletedAt(database, key, revision, value.payload?.completion?.startedAt);
    });
  }

  confirmLegacyHandoffs(completions, signal, { withReferences = false } = {}) {
    const options = withReferences ? { completions } : completions;
    return this.#readRecoveryPage("legacy-handoffs", options, database => {
      database.exec("BEGIN");
      try {
        return completions.flatMap((completion, index) => {
          const terminal = selectTerminal(database, identity(completion));
          const outbox = terminal && selectOutbox(database, terminal);
          if (!terminalCoversLegacyCompletion(completion, terminal, outbox)) return [];
          return withReferences ? [{ index, reference: legacyCompletionReference(completion, outbox) }] : [index];
        });
      } finally { database.exec("ROLLBACK"); }
    }, signal);
  }

  readLegacyCompletionReferences(references, signal) {
    return this.#readRecoveryPage("legacy-snapshot-references", references, database => {
      const completions = [];
      let errorCode = null;
      const pageSize = 128;
      for (let offset = 0; offset < references.length; offset += pageSize) {
        database.exec("BEGIN");
        try {
          for (const [index, reference] of references.slice(offset, offset + pageSize).entries()) {
            try {
              const outbox = selectOutbox(database, reference);
              const completion = normalizedCompletion(outbox?.payload?.completion);
              if (completion && turnEndKey(completion) === turnEndKey(reference)
                && legacyCompletionFingerprint(completion) === reference.bodyFingerprint) {
                completions.push([offset + index, completion]);
              } else errorCode ??= "LEGACY_SNAPSHOT_REVISION_UNAVAILABLE";
            } catch (error) {
              errorCode ??= error?.code ?? "LEGACY_SNAPSHOT_READ_FAILED";
            }
          }
        } finally { database.exec("ROLLBACK"); }
      }
      return { completions, errorCode };
    }, signal, { prepare: false });
  }

  confirmSettledLocalExecutions(candidates) {
    if (!candidates.length) return Promise.resolve([]);
    return this.#readRecoveryPage("settled-local-executions", candidates, database => {
      const hasTable = database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
      if (!["provider_run_local_retirements", "provider_turn_terminals", "provider_turn_terminal_outbox"]
        .every(table => hasTable.get(table))) return [];
      const retirement = database.prepare(
        "SELECT identity_json, proof_json FROM provider_run_local_retirements WHERE run_id = ?");
      // The projection ACK belongs to one revision of the current final.
      // Separate command/Telegram channels keep their own retry owners.
      const delivered = database.prepare(`
        SELECT 1
        FROM provider_turn_terminals AS terminal
        JOIN provider_turn_terminal_outbox AS outbox USING (provider, thread_id, turn_id, terminal_revision)
        WHERE (terminal.provider, terminal.thread_id, terminal.turn_id, terminal.terminal_revision) = (?, ?, ?, ?)
          AND terminal.status = 'completed' AND outbox.state = 'delivered'
          AND json_extract(terminal.payload_json, '$.completion.runId') = ?
          AND json_extract(terminal.payload_json, '$.completion.aggregateOnly') IS NOT 1
      `);
      const ledger = new DatabaseSync(messageCommandLedgerPath(this.#dataDir), { readOnly: true });
      try {
        const command = table => ledger.prepare(
          "SELECT state, result_json FROM " + table + " WHERE client_user_message_id = ?");
        const live = command("message_commands");
        const archive = ledger.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'message_command_terminal_archive'")
          .get() ? command("message_command_terminal_archive") : null;
        ledger.exec("BEGIN");
        database.exec("BEGIN");
        return candidates.flatMap(({ identity: key, delivery }, index) => {
          if (!key.commandId || !key.threadId || !key.streamId) return [];
          const row = retirement.get(key.runId);
          if (row?.identity_json !== JSON.stringify(key)) return [];
          const proof = JSON.parse(row.proof_json);
          if (proof.kind !== "previous-hub-local-execution" || !validLocalExecutionRetirement({ identity: key, proof })) return [];
          const receipt = live.get(key.commandId) ?? archive?.get(key.commandId);
          if (receipt?.state !== "completed") return [];
          const result = JSON.parse(receipt.result_json);
          if (result?.completed !== true || result.provider !== key.provider || result.threadId !== key.threadId
            || result.streamId !== key.streamId || result.runId !== key.runId || !result.turnId
            || (key.turnId && result.turnId !== key.turnId)
            || !Number.isSafeInteger(result.terminalRevision) || result.terminalRevision < 1) return [];
          if (delivery && (delivery.provider !== key.provider || delivery.threadId !== key.threadId
            || delivery.turnId !== result.turnId || delivery.terminalRevision !== result.terminalRevision)) return [];
          return delivered.get(key.provider, key.threadId, result.turnId, result.terminalRevision, key.runId) ? [index] : [];
        });
      } finally {
        ledger.close();
      }
    }, undefined, { prepare: false });
  }

  async confirmSettledLocalExecutionPages(pages) {
    if (!this.#readOnly) {
      return this.#readRecoveryPage("settled-local-execution-pages", pages, null, undefined, { prepare: false });
    }
    const results = [];
    for (const page of pages) {
      try {
        results.push({ confirmed: await this.confirmSettledLocalExecutions(page) });
      } catch (error) {
        results.push({ errorCode: error?.code ?? "LOCAL_SETTLEMENT_READ_FAILED" });
      }
    }
    return results;
  }

  committedProjectionKeys(values) {
    if (!values.length) return Promise.resolve([]);
    const inputs = values.map(identity);
    return this.#read(database => {
      return database.prepare(`
        SELECT current.provider, current.thread_id AS threadId, current.turn_id AS turnId
        FROM json_each(?) AS requested
        JOIN provider_turn_terminals AS current
          ON current.provider = json_extract(requested.value, '$.provider')
          AND current.thread_id = json_extract(requested.value, '$.threadId')
          AND current.turn_id = json_extract(requested.value, '$.turnId')
      `).all(JSON.stringify(inputs));
    });
  }

  startupPendingCommands({ after = null, signal } = {}) {
    return this.#readRecoveryPage("startup-commands", { after }, database => {
      return database.prepare(`
        SELECT ${OUTBOX_COLUMNS} FROM provider_turn_terminal_outbox AS outbox
        JOIN provider_turn_terminals AS terminal USING (provider, thread_id, turn_id, terminal_revision)
        WHERE command_state = 'intent'
          ${after ? "AND (outbox.provider, outbox.thread_id, outbox.turn_id) > (?, ?, ?)" : ""}
        ORDER BY provider, thread_id, turn_id, terminal_revision
        LIMIT 100
      `).all(...(after ? [after.provider, after.threadId, after.turnId] : [])).map(outboxRow);
    }, signal);
  }

  nextAttachmentRecoveries() {
    return this.#read(database => {
      return database.prepare(`
        SELECT provider, thread_id AS threadId, turn_id AS turnId, details_json, retry_at_ms AS retryAtMs
        FROM codex_terminal_attachment_recovery WHERE retry_at_ms IS NOT NULL
        ORDER BY retry_at_ms, provider, thread_id, turn_id LIMIT 8
      `).all().map(({ details_json, ...job }) => ({ ...job, details: JSON.parse(details_json) }));
    });
  }

  updateAttachmentRecovery(value, retryAtMs, quietAttempts = 0) {
    const { provider, threadId, turnId } = identity(value);
    return this.#enqueue(() => {
      const database = this.#database();
      try {
        database.prepare(`
          UPDATE codex_terminal_attachment_recovery
          SET retry_at_ms = ?, details_json = CASE WHEN ? IS NULL THEN '{}'
            ELSE json_set(details_json, '$.quietAttempts', ?) END
          WHERE provider = ? AND thread_id = ? AND turn_id = ? AND retry_at_ms IS NOT NULL
        `).run(retryAtMs, retryAtMs, quietAttempts, provider, threadId, turnId);
      } finally {
        database.close();
      }
    });
  }

  pending({ limit = 100, channel = null, signal } = {}) {
    const filter = channel === "telegram" ? "telegram_state IN ('intent', 'uncertain')"
        : "state = 'pending' OR command_state = 'intent' OR telegram_state IN ('intent', 'uncertain')";
    return this.#readRecoveryPage("outbox", { limit, channel }, database => {
      return database.prepare(`
        SELECT ${OUTBOX_COLUMNS}
        FROM provider_turn_terminal_outbox AS outbox
        ${CURRENT_TERMINAL_PAYLOAD}
        WHERE ${filter}
        ORDER BY created_at, provider, thread_id, turn_id, terminal_revision
        LIMIT ?
      `).all(Math.max(1, Math.min(1_000, Number(limit) || 100))).map(outboxRow);
    }, signal);
  }

  pendingProjections({ limit = 100, signal, ...retry } = {}) {
    return this.#readRecoveryPage("projections", { limit, ...retry }, database => {
      return database.prepare(`
        SELECT ${OUTBOX_COLUMNS}
        FROM provider_turn_terminal_outbox AS outbox INDEXED BY provider_turn_terminal_outbox_projection_retry_idx
        ${CURRENT_TERMINAL_PAYLOAD}
        WHERE ${PENDING_PROJECTION_ELIGIBILITY}
        ORDER BY updated_at, created_at, provider, thread_id, turn_id, terminal_revision
        LIMIT ?
      `).all(projectionRetryParameters(retry),
        Math.max(1, Math.min(1_000, Number(limit) || 100))).map(outboxRow);
    }, signal);
  }

  recoverProjecting() {
    return this.#enqueue(() => {
      const database = this.#database();
      try {
        const now = new Date().toISOString();
        const result = database.prepare(`
          UPDATE provider_turn_terminal_outbox
          SET state = 'pending',
              updated_at = CASE WHEN last_error GLOB ? THEN updated_at ELSE ? END
          WHERE state = 'projecting'
        `).run(MISSING_JOURNAL_PROJECT_ERROR, now);
        return Number(result.changes) || 0;
      } finally {
        database.close();
      }
    });
  }

  claim(value, retry = {}) {
    const key = { ...identity(value), terminalRevision: Number(value?.terminalRevision) };
    if (!Number.isSafeInteger(key.terminalRevision) || key.terminalRevision < 1) {
      throw new Error("terminal outbox claim requires terminalRevision");
    }
    return this.#enqueue(() => {
      const database = this.#database();
      try {
        const now = new Date().toISOString();
        const result = database.prepare(`
          UPDATE provider_turn_terminal_outbox
          SET state = 'projecting', attempt_count = attempt_count + 1, updated_at = ?
          WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision = ?
            AND ${PENDING_PROJECTION_ELIGIBILITY}
        `).run(projectionRetryParameters(retry), now, key.provider, key.threadId, key.turnId, key.terminalRevision);
        return Number(result.changes) === 1 ? selectOutbox(database, key) : null;
      } finally {
        database.close();
      }
    });
  }

  acknowledge(value) {
    return this.#transition(value, "delivered", "");
  }

  retry(value, error) {
    return this.#transition(value, "pending", String(error?.message ?? error ?? "projection failed"));
  }

  updateChannel(value, channel, state, { deliveryId = null, error = "" } = {}) {
    if (channel !== "telegram") throw new Error(`unsupported terminal delivery channel ${channel}`);
    if (!["uncertain", "acked", "failed"].includes(state)) {
      throw new Error(`invalid terminal Telegram transition ${state}`);
    }
    const key = { ...identity(value), terminalRevision: Number(value?.terminalRevision) };
    if (!Number.isSafeInteger(key.terminalRevision) || key.terminalRevision < 1) {
      throw new Error("terminal channel transition requires terminalRevision");
    }
    return this.#enqueue(() => {
      const database = this.#database();
      try {
        const now = new Date().toISOString();
        const allowed = state === "uncertain"
          ? ["intent", "uncertain"]
          : state === "acked" ? ["intent", "uncertain", "superseded-uncertain", "acked"]
            : ["intent", "uncertain", "superseded-uncertain"];
        const placeholders = allowed.map(() => "?").join(", ");
        database.prepare(`
          UPDATE provider_turn_terminal_outbox
          SET telegram_state = ?, telegram_delivery_id = COALESCE(?, telegram_delivery_id),
              telegram_last_error = ?, telegram_updated_at = ?, updated_at = ${PROJECTION_TIMESTAMP_AFTER_CHANNEL_UPDATE}
          WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision = ?
            AND telegram_state IN (${placeholders})
        `).run(
          state, deliveryId || null, error || null, now, MISSING_JOURNAL_PROJECT_ERROR, now,
          key.provider, key.threadId, key.turnId, key.terminalRevision,
          ...allowed,
        );
        return selectOutbox(database, key);
      } finally {
        database.close();
      }
    });
  }

  acknowledgeCommand(value, { error = "", recoveredClientUserMessageId = "", readback = true } = {}) {
    const key = { ...identity(value), terminalRevision: Number(value?.terminalRevision) };
    if (!Number.isSafeInteger(key.terminalRevision) || key.terminalRevision < 1) {
      throw new Error("terminal command acknowledgement requires terminalRevision");
    }
    return this.#enqueue(() => {
      const database = this.#database();
      try {
        const now = new Date().toISOString();
        database.prepare(`
          UPDATE provider_turn_terminal_outbox
          SET command_state = 'acked', command_last_error = ?, command_updated_at = ?,
              updated_at = ${PROJECTION_TIMESTAMP_AFTER_CHANNEL_UPDATE},
              command_client_user_message_id = COALESCE(command_client_user_message_id, NULLIF(?, ''))
          WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision = ?
            AND (command_state IN ('intent', 'acked') OR (command_state = 'not-required' AND ? <> ''))
        `).run(
          error || null, now, MISSING_JOURNAL_PROJECT_ERROR, now, recoveredClientUserMessageId,
          key.provider, key.threadId, key.turnId, key.terminalRevision, recoveredClientUserMessageId,
        );
        return readback ? selectOutbox(database, key) : null;
      } finally {
        database.close();
      }
    });
  }

  #transition(value, state, lastError) {
    const key = { ...identity(value), terminalRevision: Number(value?.terminalRevision) };
    if (!Number.isSafeInteger(key.terminalRevision) || key.terminalRevision < 1) {
      throw new Error("terminal outbox transition requires terminalRevision");
    }
    const resolvedCompletedAt = state === "delivered" && key.provider === "codex"
      ? terminalCompletionTime(value.resolvedCompletedAt) : "";
    return this.#enqueue(() => {
      const database = this.#database();
      try {
        let terminal = null;
        let indexCompletedAt = "";
        if (state === "delivered") database.exec("BEGIN IMMEDIATE");
        if (resolvedCompletedAt) {
          terminal = selectTerminal(database, key);
          const completion = terminal?.payload?.completion;
          indexCompletedAt = terminalCompletionTime(completion?.completedAt, completion?.startedAt)
            || terminalCompletionTime(resolvedCompletedAt, completion?.startedAt);
          if (terminal?.terminalRevision !== key.terminalRevision || !indexCompletedAt) {
            database.exec("ROLLBACK");
            return null;
          }
        }
        const now = new Date().toISOString();
        const result = database.prepare(`
          UPDATE provider_turn_terminal_outbox
          SET state = ?,
              last_error = ?,
              updated_at = ?
          WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision = ?
            AND state = 'projecting'
        `).run(
          state, lastError || null, now,
          key.provider, key.threadId, key.turnId, key.terminalRevision,
        );
        const changed = Number(result.changes) === 1;
        const outbox = changed ? selectOutbox(database, key) : null;
        if (state === "delivered") {
          if (resolvedCompletedAt && outbox && terminal.lastMessage) {
            const lastMessage = { ...terminal.lastMessage, updatedAt: indexCompletedAt };
            database.prepare(`
              UPDATE provider_turn_terminals SET last_message_json = ?
              WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision = ?
            `).run(JSON.stringify(lastMessage), key.provider, key.threadId, key.turnId, key.terminalRevision);
            indexReadyAnswer(database, key, lastMessage, terminal.payload, {
              lookupOrigin: this.lookupInterstreamOrigin, status: terminal.status,
            });
          } else if (outbox && !database.prepare(`SELECT 1 FROM ready_answer_index
            WHERE provider=? AND thread_id=? AND turn_id=? AND revision=?`)
            .get(key.provider, key.threadId, key.turnId, key.terminalRevision)) {
            const current = database.prepare(`SELECT status FROM provider_turn_terminals
              WHERE (provider,thread_id,turn_id,terminal_revision)=(?,?,?,?)`)
              .get(key.provider, key.threadId, key.turnId, key.terminalRevision);
            if (current) indexReadyAnswer(database, key, outbox.payload.lastMessage, outbox.payload, {
              lookupOrigin: this.lookupInterstreamOrigin, status: current.status,
            });
          }
          database.exec("COMMIT");
        }
        return changed ? selectOutbox(database, key) : null;
      } catch (error) {
        if (database.isTransaction) {
          try { database.exec("ROLLBACK"); } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], "Terminal acknowledgement rollback failed", { cause: error });
          }
        }
        throw error;
      } finally {
        database.close();
      }
    });
  }
}
