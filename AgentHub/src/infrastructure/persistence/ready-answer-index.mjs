import { configureDesktopSnapshotRevision } from "./desktop-snapshot-source-revision.mjs";
import { selectPrecedingProjectionCompletedAt } from "./terminal-projection-time.mjs";
import { isInterstreamOnlyTurn, sameInterstreamOrigin, trustedAuditedInterstreamBodyDetails, trustedInterstreamMessageDetails } from "../../domain/interstream-message.mjs";
import { normalizeTerminalFailureCode, TERMINAL_FAILURE_CODES } from "../../domain/provider-terminal-failure.mjs";
import { normalizeProviderRunTerminalStatus } from "../../domain/provider-run-terminal.mjs";

export const READY_ANSWER_STATUS_MIGRATION_KEY = "ready-answer-terminal-status-v1";

// Released writers already persist these terminal statuses. Older interrupted
// records use the predecessor spelling.
const legacyReadyStatusSql = alias => `CASE ${alias}.status
  WHEN 'completed' THEN 'completed' WHEN 'failed' THEN 'failed'
  WHEN 'aborted' THEN 'aborted' WHEN 'interrupted' THEN 'aborted' ELSE '' END`;

// Only legacy rows need this expression. Guard malformed historical JSON.
const legacyReadyFailureCodes = TERMINAL_FAILURE_CODES.map(code => `'${code}'`).join(", ");
export const legacyReadyFailureCodeSql = alias => `CASE WHEN ${alias}.status='failed' AND json_valid(${alias}.last_message_json)
  THEN CASE WHEN json_extract(${alias}.last_message_json,'$.terminalFailureCode') IN (${legacyReadyFailureCodes})
    THEN json_extract(${alias}.last_message_json,'$.terminalFailureCode') END END`;

// WITHOUT ROWID primary keys here contain the message and terminal payload.
// Snapshot queries only need pending membership and the current revision.
export function configureTerminalReadIndexes(database) {
  database.exec(`
    CREATE INDEX IF NOT EXISTS terminal_current_revision
      ON provider_turn_terminals(provider,thread_id,turn_id,terminal_revision);
    CREATE INDEX IF NOT EXISTS terminal_failed_ready_keys
      ON provider_turn_terminals(provider,thread_id,turn_id,terminal_revision) WHERE status='failed';
    CREATE INDEX IF NOT EXISTS terminal_pending_read_keys_by_turn
      ON provider_turn_terminal_outbox(provider,thread_id,turn_id,terminal_revision,state)
      WHERE state IN ('pending','projecting');
    CREATE TRIGGER IF NOT EXISTS ready_answer_citation_deleted AFTER DELETE ON provider_turn_terminals BEGIN
      DELETE FROM ready_answer_citation WHERE provider=OLD.provider AND thread_id=OLD.thread_id AND turn_id=OLD.turn_id;
    END;
  `);
  configureLegacyReadyStatusTriggers(database);
  configureStaleReadyAnswers(database);
  configureDesktopSnapshotRevision(database, "ready_answer_terminals", [
    { table: "provider_turn_terminals", columns: ["provider", "thread_id", "turn_id", "terminal_revision"] },
    { table: "provider_turn_terminal_outbox", columns: ["provider", "thread_id", "turn_id", "terminal_revision", "state"],
      includes: row => `${row}.state IN ('pending','projecting')` },
    { table: "stale_ready_answer" },
  ]);
}

function configureStaleReadyAnswers(database) {
  if (database.prepare("SELECT 1 FROM sqlite_schema WHERE name='stale_ready_answer'").get()) return;
  database.exec("SAVEPOINT stale_ready_schema");
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS stale_ready_answer (
        provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        PRIMARY KEY(provider,thread_id,turn_id)
      ) WITHOUT ROWID;
      INSERT OR IGNORE INTO stale_ready_answer
        SELECT i.provider,i.thread_id,i.turn_id FROM ready_answer_index i
        CROSS JOIN provider_turn_terminals t INDEXED BY terminal_current_revision
        WHERE t.provider=i.provider AND t.thread_id=i.thread_id AND t.turn_id=i.turn_id
          AND t.terminal_revision>i.revision;
      CREATE TRIGGER IF NOT EXISTS stale_ready_terminal_update AFTER UPDATE OF terminal_revision ON provider_turn_terminals
        WHEN NEW.terminal_revision>OLD.terminal_revision AND EXISTS (SELECT 1 FROM ready_answer_index
          WHERE provider=NEW.provider AND thread_id=NEW.thread_id AND turn_id=NEW.turn_id AND revision<NEW.terminal_revision)
        BEGIN
          INSERT OR IGNORE INTO stale_ready_answer VALUES (NEW.provider,NEW.thread_id,NEW.turn_id);
          UPDATE ready_answer_revision SET revision=revision+1 WHERE singleton=1;
        END;
      CREATE TRIGGER IF NOT EXISTS stale_ready_index_delete AFTER DELETE ON ready_answer_index BEGIN
        DELETE FROM stale_ready_answer WHERE provider=OLD.provider AND thread_id=OLD.thread_id AND turn_id=OLD.turn_id;
      END;
    `);
    for (const [name, event] of [["insert", "INSERT"], ["update", "UPDATE OF revision"]]) {
      database.exec(`CREATE TRIGGER IF NOT EXISTS stale_ready_index_${name} AFTER ${event} ON ready_answer_index BEGIN
        DELETE FROM stale_ready_answer WHERE provider=NEW.provider AND thread_id=NEW.thread_id AND turn_id=NEW.turn_id;
        INSERT INTO stale_ready_answer SELECT NEW.provider,NEW.thread_id,NEW.turn_id
          FROM provider_turn_terminals INDEXED BY terminal_current_revision WHERE provider=NEW.provider
            AND thread_id=NEW.thread_id AND turn_id=NEW.turn_id AND terminal_revision>NEW.revision;
      END;`);
    }
    database.exec("RELEASE stale_ready_schema");
  } catch (error) {
    database.exec("ROLLBACK TO stale_ready_schema; RELEASE stale_ready_schema");
    throw error;
  }
}

// Scalar projection of a committed terminal. Written in the terminal transaction.
export function configureReadyAnswers(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ready_answer_index (
      provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      revision INTEGER NOT NULL, completed_ms INTEGER NOT NULL, interstream INTEGER NOT NULL,
      PRIMARY KEY (provider, thread_id, turn_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS pending_ready_answer (
      provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, revision INTEGER NOT NULL,
      completed_ms INTEGER, interstream INTEGER, prefix TEXT,
      PRIMARY KEY (provider, thread_id, turn_id, revision)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ready_answer_revision (
      singleton INTEGER PRIMARY KEY CHECK (singleton=1), revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ready_answer_citation (
      provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      revision INTEGER NOT NULL, cited INTEGER NOT NULL,
      PRIMARY KEY (provider, thread_id, turn_id)
    ) WITHOUT ROWID;
    INSERT OR IGNORE INTO ready_answer_revision VALUES (1,0);
    CREATE INDEX IF NOT EXISTS ready_answer_order
      ON ready_answer_index(provider, thread_id, completed_ms, turn_id);
  `);
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='ready_answer_title_pending_origin'").get()) {
    configureReadyAnswerTitles(database);
  }
  const columns = new Set(database.prepare("PRAGMA table_info(ready_answer_title)").all().map(column => column.name));
  if (!columns.has("terminal_status")) {
    // Both rollback writers use positional inserts into the ready and pending
    // tables. The exact-revision companion already owns their compact metadata.
    database.exec(`
      ALTER TABLE ready_answer_title ADD COLUMN terminal_status TEXT;
      ALTER TABLE ready_answer_title ADD COLUMN failure_code TEXT;
    `);
  }
  if (!columns.has("status_revision")) {
    // The rollback writer can advance revision while updating only the prefix.
    database.exec("ALTER TABLE ready_answer_title ADD COLUMN status_revision INTEGER");
  }
  configurePreparedTitleTriggers(database);
  configureDesktopSnapshotRevision(database, "ready_answer_index", [
    { table: "ready_answer_index" },
    // The title companion can be downgraded by removing optional columns.
    { table: "ready_answer_title", columns: [] },
  ]);
}

function configureLegacyReadyStatusTriggers(database) {
  for (const [table, name, event] of [
    ["ready_answer_index", "indexed", "INSERT"],
    ["ready_answer_index", "corrected", "UPDATE OF revision"],
    ["pending_ready_answer", "pending", "INSERT"],
  ]) {
    database.exec(`
      CREATE TRIGGER IF NOT EXISTS ready_status_legacy_${name} AFTER ${event} ON ${table}
      WHEN NOT EXISTS (SELECT 1 FROM ready_answer_title h WHERE h.provider=NEW.provider
        AND h.thread_id=NEW.thread_id AND h.turn_id=NEW.turn_id AND h.revision=NEW.revision
        AND h.status_revision=NEW.revision AND h.terminal_status IS NOT NULL)
      BEGIN
        INSERT INTO ready_answer_title(provider,thread_id,turn_id,revision,status_revision,terminal_status,failure_code)
        SELECT NEW.provider,NEW.thread_id,NEW.turn_id,NEW.revision,NEW.revision,
          ${legacyReadyStatusSql("t")},${legacyReadyFailureCodeSql("t")}
        FROM (SELECT 1) LEFT JOIN provider_turn_terminals t INDEXED BY terminal_current_revision
          ON (t.provider,t.thread_id,t.turn_id,t.terminal_revision)=(NEW.provider,NEW.thread_id,NEW.turn_id,NEW.revision)
        WHERE true
        ON CONFLICT(provider,thread_id,turn_id) DO UPDATE SET
          prefix=CASE WHEN ready_answer_title.revision=excluded.revision THEN ready_answer_title.prefix END,
          revision=excluded.revision, status_revision=excluded.status_revision,
          terminal_status=excluded.terminal_status, failure_code=excluded.failure_code
        WHERE ready_answer_title.revision<=excluded.revision;
      END;
    `);
  }
  database.exec(`
    CREATE TRIGGER IF NOT EXISTS ready_status_pending_retired AFTER DELETE ON pending_ready_answer
    WHEN NOT EXISTS (SELECT 1 FROM ready_answer_index i WHERE i.provider=OLD.provider
      AND i.thread_id=OLD.thread_id AND i.turn_id=OLD.turn_id AND i.revision=OLD.revision)
    BEGIN
      DELETE FROM ready_answer_title WHERE provider=OLD.provider AND thread_id=OLD.thread_id
        AND turn_id=OLD.turn_id AND revision=OLD.revision;
    END;
  `);
}

export function saveReadyAnswerStatus(database, key, status, code, prefix = null) {
  const normalized = normalizeProviderRunTerminalStatus(status) ?? "";
  database.prepare(`INSERT INTO ready_answer_title
    (provider,thread_id,turn_id,revision,prefix,status_revision,terminal_status,failure_code) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(provider,thread_id,turn_id) DO UPDATE SET
      prefix=COALESCE(excluded.prefix,CASE WHEN ready_answer_title.revision=excluded.revision THEN ready_answer_title.prefix END),
      revision=excluded.revision, status_revision=excluded.status_revision,
      terminal_status=excluded.terminal_status, failure_code=excluded.failure_code
    WHERE ready_answer_title.revision<=excluded.revision`)
    .run(key.provider, key.threadId, key.turnId, key.terminalRevision, prefix, key.terminalRevision,
      normalized, normalizeTerminalFailureCode(code, normalized));
}

function configureReadyAnswerTitles(database) {
  // Keep the original ready index writable by releases that insert all six columns.
  database.exec("SAVEPOINT ready_title_schema");
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS ready_answer_title (
        provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        revision INTEGER NOT NULL, prefix TEXT,
        PRIMARY KEY (provider, thread_id, turn_id)
      ) WITHOUT ROWID;
      DROP INDEX IF EXISTS ready_answer_title_pending;
      CREATE INDEX IF NOT EXISTS ready_answer_title_pending_origin
        ON ready_answer_title(provider,thread_id,turn_id) WHERE prefix IS NULL;
      UPDATE ready_answer_title SET prefix=NULL WHERE EXISTS (
        SELECT 1 FROM ready_answer_index i WHERE i.provider=ready_answer_title.provider
          AND i.thread_id=ready_answer_title.thread_id AND i.turn_id=ready_answer_title.turn_id AND i.interstream=0
      );
      INSERT OR IGNORE INTO ready_answer_title(provider,thread_id,turn_id,revision)
        SELECT provider,thread_id,turn_id,revision FROM ready_answer_index WHERE interstream=0;
      CREATE TRIGGER IF NOT EXISTS ready_answer_title_delete AFTER DELETE ON ready_answer_index BEGIN
        DELETE FROM ready_answer_title WHERE provider=OLD.provider AND thread_id=OLD.thread_id AND turn_id=OLD.turn_id;
      END;
    `);
    database.exec("RELEASE ready_title_schema");
  } catch (error) {
    database.exec("ROLLBACK TO ready_title_schema; RELEASE ready_title_schema");
    throw error;
  }
}

// Older producers still write the six-column index. For a revised answer the
// current owner can stage its exact title, otherwise preserve the legacy lookup.
function configurePreparedTitleTriggers(database) {
  if (database.prepare("SELECT 1 FROM sqlite_schema WHERE name='ready_answer_title_prepared_update'").get()) return;
  database.exec("SAVEPOINT ready_title_triggers");
  try {
    database.exec("DROP TRIGGER IF EXISTS ready_answer_title_INSERT; DROP TRIGGER IF EXISTS ready_answer_title_UPDATE");
    for (const event of ["INSERT", "UPDATE"]) {
      const prepared = event === "UPDATE" ? "AND OLD.revision <> NEW.revision" : "";
      database.exec(`CREATE TRIGGER IF NOT EXISTS ready_answer_title_prepared_${event.toLowerCase()}
        AFTER ${event} ON ready_answer_index BEGIN
        INSERT INTO ready_answer_title(provider,thread_id,turn_id,revision,prefix)
          VALUES (NEW.provider,NEW.thread_id,NEW.turn_id,NEW.revision,CASE WHEN NEW.interstream=0 THEN
            COALESCE((SELECT prefix FROM ready_answer_title WHERE provider=NEW.provider
              AND thread_id=NEW.thread_id AND turn_id=NEW.turn_id AND revision=NEW.revision ${prepared}),
              (SELECT substr(json_extract(last_message_json,'$.text'),1,512) FROM provider_turn_terminals
                WHERE provider=NEW.provider AND thread_id=NEW.thread_id AND turn_id=NEW.turn_id
                  AND terminal_revision=NEW.revision),'') ELSE '' END)
          ON CONFLICT(provider,thread_id,turn_id) DO UPDATE SET revision=excluded.revision,prefix=excluded.prefix;
      END;`);
    }
    database.exec("RELEASE ready_title_triggers");
  } catch (error) {
    database.exec("ROLLBACK TO ready_title_triggers; RELEASE ready_title_triggers");
    throw error;
  }
}

export function committedAnswerReferences(message, payload) {
  const completion = payload?.completion;
  const history = payload?.history;
  const text = String(message?.text ?? "").trim();
  if (!text) return undefined;
  const sameBodyReferences = (references, body) => Array.isArray(references) && typeof body === "string"
    && body.trim() === text ? references : undefined;
  return sameBodyReferences(completion?.responseAnnotationReferences, completion?.finalAnswer)
    ?? sameBodyReferences(history?.responseAnnotationReferences, history?.responseText);
}

export function readyAnswerIsInterstream(key, payload, lookupOrigin) {
  const history = payload.history ?? {};
  const completion = payload.completion ?? {};
  const run = {
    prompt: history.promptPreview || completion.prompt,
    clientUserMessageId: history.clientUserMessageId ?? completion.clientUserMessageId,
    messageOrigin: history.messageOrigin ?? completion.messageOrigin,
    userMessages: [...(completion.userMessages ?? []), ...(history.userMessages ?? [])],
  };
  if (isInterstreamOnlyTurn(run)) return true;

  // A restored Codex turn can retain the accepted command only in providerStart
  // and the canonical history item. Require both bindings and the audited send.
  const start = history.providerStart;
  const id = start?.clientUserMessageId;
  if (!lookupOrigin || key.provider !== "codex" || start?.turnId !== key.turnId
    || typeof id !== "string" || !id.startsWith("mcp:")) return false;
  const root = history.userMessages?.find(message => message.role === "user");
  if (root?.itemId !== id || [history.clientUserMessageId, completion.clientUserMessageId,
    root.clientUserMessageId].some(alias => alias && alias !== id)) return false;
  const evidence = lookupOrigin(id);
  const identity = { origin: evidence, clientUserMessageId: id, audited: true };
  const verified = trustedInterstreamMessageDetails(run.prompt, identity);
  if (!verified || [history.messageOrigin, completion.messageOrigin, root.origin, root.messageOrigin]
    .some(origin => origin && !sameInterstreamOrigin(origin, verified.origin))) return false;
  const body = trustedInterstreamMessageDetails(root.text, identity) ?? trustedAuditedInterstreamBodyDetails(root.text, identity);
  if (!body) return false;
  return isInterstreamOnlyTurn({ ...run, messageOrigin: verified.origin, clientUserMessageId: id,
    userMessages: run.userMessages.map(message => message === root
      ? { ...root, origin: verified.origin, clientUserMessageId: id } : message) });
}

export function readyAnswerFields(database, key, lastMessage, payload, lookupOrigin) {
  const history = payload.history ?? {};
  const completion = payload.completion ?? {};
  const hasAnswer = Boolean(lastMessage?.text)
    || (lastMessage?.text === "" && completion.status === "failed");
  const time = lastMessage?.updatedAt || (hasAnswer && completion.completedAt == null && key.terminalRevision > 1
    ? selectPrecedingProjectionCompletedAt(database, key, key.terminalRevision, completion.startedAt) : null);
  const completed = Date.parse(time);
  if (!hasAnswer || !Number.isFinite(completed)
    || (history.operationKind ?? completion.operationKind ?? "user-turn") !== "user-turn"
    || completion.aggregateOnly || completion.serviceUsageKind) {
    return null;
  }
  const interstream = readyAnswerIsInterstream(key, payload, lookupOrigin)
    || retainedInterstreamOrigin(database, key, payload, lookupOrigin);
  return { completed_ms: completed, interstream: Number(interstream) };
}

// A sparse correction can drop the accepted inputs of a previously classified turn.
// Keep that classification only with the same prompt and its original verified inputs.
function retainedInterstreamOrigin(database, key, payload, lookupOrigin) {
  const prompt = payload.history?.promptPreview || payload.completion?.prompt;
  const hasInput = value => [value.history, value.completion].some(part => part?.providerStart?.clientUserMessageId
    || part?.clientUserMessageId || part?.messageOrigin || part?.userMessages?.length);
  if (!lookupOrigin || key.provider !== "codex" || key.terminalRevision <= 1 || !prompt || hasInput(payload)) return false;
  const address = [key.provider, key.threadId, key.turnId];
  if (!database.prepare(`SELECT 1 FROM ready_answer_index WHERE provider=? AND thread_id=? AND turn_id=?
    AND interstream=1 AND revision<=?`).get(...address, key.terminalRevision)) return false;
  const earlier = database.prepare(`SELECT terminal_revision,payload_json FROM provider_turn_terminal_outbox
    WHERE provider=? AND thread_id=? AND turn_id=? AND terminal_revision<? ORDER BY terminal_revision DESC`);
  let expected = key.terminalRevision - 1;
  for (const row of earlier.iterate(...address, key.terminalRevision)) {
    // A compact outbox row only owns a payload while it matches the current terminal.
    // Older writers can leave an empty superseded row, which ends the origin proof.
    if (row.terminal_revision !== expected || row.payload_json === "") break;
    const previous = JSON.parse(row.payload_json);
    if ((previous.history?.promptPreview || previous.completion?.prompt) !== prompt) break;
    if (hasInput(previous)) return readyAnswerIsInterstream(key, previous, lookupOrigin);
    expected -= 1;
  }
  return false;
}

export function indexReadyAnswer(database, key, lastMessage, payload, { newRevision = false, lookupOrigin, status } = {}) {
  const fields = readyAnswerFields(database, key, lastMessage, payload, lookupOrigin);
  return indexReadyAnswerFields(database, key, fields, {
    newRevision, status, failureCode: lastMessage?.terminalFailureCode,
  });
}

export function indexReadyAnswerFields(database, key, fields, { newRevision = false, preparedPrefix, status, failureCode } = {}) {
  const args = [key.provider, key.threadId, key.turnId];
  if (fields) saveReadyAnswerStatus(database, key, status, failureCode, preparedPrefix);
  const result = fields
    ? database.prepare(`INSERT INTO ready_answer_index VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, thread_id, turn_id) DO UPDATE SET revision=excluded.revision,
          completed_ms=excluded.completed_ms, interstream=excluded.interstream
        WHERE revision != excluded.revision OR completed_ms != excluded.completed_ms
          OR interstream != excluded.interstream`).run(...args, key.terminalRevision, fields.completed_ms, fields.interstream)
    : database.prepare("DELETE FROM ready_answer_index WHERE provider=? AND thread_id=? AND turn_id=?").run(...args);
  if (newRevision && !fields) {
    saveReadyAnswerStatus(database, key, status, failureCode);
    database.prepare(`INSERT OR REPLACE INTO pending_ready_answer
      (provider,thread_id,turn_id,revision,completed_ms,interstream,prefix)
      VALUES (?,?,?,?,NULL,NULL,NULL)`).run(...args, key.terminalRevision);
  }
  // A correction can also withdraw a pre-index answer still held by the saved projection.
  if (result.changes || (newRevision && key.terminalRevision > 1 && !fields)) {
    database.prepare("UPDATE ready_answer_revision SET revision=revision+1 WHERE singleton=1").run();
  }
}
