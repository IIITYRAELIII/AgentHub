import { isInterstreamOnlyTurn } from "../../domain/interstream-message.mjs";

// Scalar projection of a committed terminal. Written in the terminal transaction.
export function configureReadyAnswers(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ready_answer_index (
      provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      revision INTEGER NOT NULL, completed_ms INTEGER NOT NULL, interstream INTEGER NOT NULL,
      PRIMARY KEY (provider, thread_id, turn_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS ready_answer_order
      ON ready_answer_index(provider, thread_id, completed_ms, turn_id);
  `);
}

export function indexReadyAnswer(database, key, lastMessage, payload) {
  const history = payload.history ?? {};
  const completion = payload.completion ?? {};
  const completed = Date.parse(lastMessage?.updatedAt);
  if (!lastMessage?.text || !Number.isFinite(completed)
    || (history.operationKind ?? completion.operationKind ?? "user-turn") !== "user-turn"
    || completion.aggregateOnly || completion.serviceUsageKind) {
    database.prepare("DELETE FROM ready_answer_index WHERE provider=? AND thread_id=? AND turn_id=?")
      .run(key.provider, key.threadId, key.turnId);
    return;
  }
  const interstream = isInterstreamOnlyTurn({
    prompt: history.promptPreview || completion.prompt,
    clientUserMessageId: history.clientUserMessageId ?? completion.clientUserMessageId,
    messageOrigin: history.messageOrigin ?? completion.messageOrigin,
    userMessages: [...(completion.userMessages ?? []), ...(history.userMessages ?? [])],
  });
  database.prepare(`INSERT INTO ready_answer_index VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider, thread_id, turn_id) DO UPDATE SET revision=excluded.revision,
      completed_ms=excluded.completed_ms, interstream=excluded.interstream`)
    .run(key.provider, key.threadId, key.turnId, key.terminalRevision, completed, Number(interstream));
}
