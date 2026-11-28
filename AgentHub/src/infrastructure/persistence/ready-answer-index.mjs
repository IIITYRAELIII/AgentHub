import { selectPrecedingProjectionCompletedAt } from "./terminal-projection-time.mjs";
import { isInterstreamOnlyTurn } from "../../domain/interstream-message.mjs";

// Scalar projection of a committed terminal. Written in the terminal transaction.
export function configureReadyAnswers(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ready_answer_index (
      provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      revision INTEGER NOT NULL, completed_ms INTEGER NOT NULL, interstream INTEGER NOT NULL,
      PRIMARY KEY (provider, thread_id, turn_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ready_answer_revision (
      singleton INTEGER PRIMARY KEY CHECK (singleton=1), revision INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO ready_answer_revision VALUES (1,0);
    CREATE INDEX IF NOT EXISTS ready_answer_order
      ON ready_answer_index(provider, thread_id, completed_ms, turn_id);
  `);
  if (database.prepare("SELECT 1 FROM sqlite_schema WHERE name='ready_answer_title'").get()) return;
  // Keep the original ready index writable by releases that insert all six columns.
  database.exec("SAVEPOINT ready_title_schema");
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS ready_answer_title (
        provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        revision INTEGER NOT NULL, prefix TEXT,
        PRIMARY KEY (provider, thread_id, turn_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS ready_answer_title_pending
        ON ready_answer_title(provider,thread_id,turn_id) WHERE prefix IS NULL;
      INSERT OR IGNORE INTO ready_answer_title(provider,thread_id,turn_id,revision)
        SELECT provider,thread_id,turn_id,revision FROM ready_answer_index WHERE interstream=0;
      CREATE TRIGGER IF NOT EXISTS ready_answer_title_delete AFTER DELETE ON ready_answer_index BEGIN
        DELETE FROM ready_answer_title WHERE provider=OLD.provider AND thread_id=OLD.thread_id AND turn_id=OLD.turn_id;
      END;
    `);
    for (const event of ["INSERT", "UPDATE"]) {
      database.exec(`CREATE TRIGGER IF NOT EXISTS ready_answer_title_${event} AFTER ${event} ON ready_answer_index BEGIN
        INSERT INTO ready_answer_title(provider,thread_id,turn_id,revision,prefix)
          VALUES (NEW.provider,NEW.thread_id,NEW.turn_id,NEW.revision,CASE WHEN NEW.interstream=0 THEN
            COALESCE((SELECT substr(json_extract(last_message_json,'$.text'),1,512) FROM provider_turn_terminals
              WHERE provider=NEW.provider AND thread_id=NEW.thread_id AND turn_id=NEW.turn_id
                AND terminal_revision=NEW.revision),'') ELSE '' END)
          ON CONFLICT(provider,thread_id,turn_id) DO UPDATE SET revision=excluded.revision,prefix=excluded.prefix;
      END;`);
    }
    database.exec("RELEASE ready_title_schema");
  } catch (error) {
    database.exec("ROLLBACK TO ready_title_schema; RELEASE ready_title_schema");
    throw error;
  }
}

export function readyAnswerFields(database, key, lastMessage, payload) {
  const history = payload.history ?? {};
  const completion = payload.completion ?? {};
  const time = lastMessage?.updatedAt || (lastMessage?.text && completion.completedAt == null && key.terminalRevision > 1
    ? selectPrecedingProjectionCompletedAt(database, key, key.terminalRevision, completion.startedAt) : null);
  const completed = Date.parse(time);
  if (!lastMessage?.text || !Number.isFinite(completed)
    || (history.operationKind ?? completion.operationKind ?? "user-turn") !== "user-turn"
    || completion.aggregateOnly || completion.serviceUsageKind) {
    return null;
  }
  const interstream = isInterstreamOnlyTurn({
    prompt: history.promptPreview || completion.prompt,
    clientUserMessageId: history.clientUserMessageId ?? completion.clientUserMessageId,
    messageOrigin: history.messageOrigin ?? completion.messageOrigin,
    userMessages: [...(completion.userMessages ?? []), ...(history.userMessages ?? [])],
  });
  return { completed_ms: completed, interstream: Number(interstream) };
}

export function indexReadyAnswer(database, key, lastMessage, payload, { newRevision = false } = {}) {
  const fields = readyAnswerFields(database, key, lastMessage, payload);
  const args = [key.provider, key.threadId, key.turnId];
  const result = fields
    ? database.prepare(`INSERT INTO ready_answer_index VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, thread_id, turn_id) DO UPDATE SET revision=excluded.revision,
          completed_ms=excluded.completed_ms, interstream=excluded.interstream
        WHERE revision != excluded.revision OR completed_ms != excluded.completed_ms
          OR interstream != excluded.interstream`).run(...args, key.terminalRevision, fields.completed_ms, fields.interstream)
    : database.prepare("DELETE FROM ready_answer_index WHERE provider=? AND thread_id=? AND turn_id=?").run(...args);
  // A correction can also withdraw a pre-index answer still held by the saved projection.
  if (result.changes || (newRevision && key.terminalRevision > 1 && !fields)) {
    database.prepare("UPDATE ready_answer_revision SET revision=revision+1 WHERE singleton=1").run();
  }
}
