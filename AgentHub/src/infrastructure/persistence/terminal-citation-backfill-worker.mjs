import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { committedAnswerReferences } from "./ready-answer-index.mjs";

const database = new DatabaseSync(workerData.file, { readOnly: true, timeout: workerData.timeout });
try {
  const { key, after } = workerData;
  // The optional exact read is independent of the background page cursor.
  const keys = database.prepare(`
    SELECT t.provider,t.thread_id AS threadId,t.turn_id AS turnId,t.terminal_revision AS revision
    FROM provider_turn_terminals t INDEXED BY terminal_current_revision
    WHERE t.provider='codex' AND ${key
      ? "t.thread_id=? AND t.turn_id=? AND t.terminal_revision=?"
      : `(t.thread_id,t.turn_id) > (?,?)
        AND NOT EXISTS (SELECT 1 FROM ready_answer_citation c
          WHERE c.provider=t.provider AND c.thread_id=t.thread_id AND c.turn_id=t.turn_id AND c.revision=t.terminal_revision)`}
    ORDER BY t.thread_id,t.turn_id LIMIT 32
  `).all(...(key ? [key.threadId, key.turnId, key.revision] : after));
  const read = database.prepare(`
    SELECT last_message_json,payload_json FROM provider_turn_terminals
    WHERE provider=? AND thread_id=? AND turn_id=? AND terminal_revision=?
  `);
  const records = [];
  for (const terminal of keys) {
    const row = read.get(terminal.provider, terminal.threadId, terminal.turnId, terminal.revision);
    if (!row) continue;
    try {
      const message = JSON.parse(row.last_message_json);
      const payload = JSON.parse(row.payload_json);
      const refs = committedAnswerReferences(message, payload);
      const cited = Number(Boolean(refs?.length));
      const record = { ...terminal, cited };
      if (key && cited) {
        const history = payload.history ?? {};
        const text = message.text.trim();
        const targets = new Set(refs.filter(ref => ref.target?.explicitBatch)
          .map(ref => ref.target.clientUserMessageId).filter(Boolean));
        if (targets.size && history.clientUserMessageId) targets.add(history.clientUserMessageId);
        record.projection = {
          provider: terminal.provider,
          threadId: terminal.threadId,
          turnId: terminal.turnId,
          terminalRevision: terminal.revision,
          text: message.text,
          responseAnnotationReferences: refs,
          clientUserMessageId: history.clientUserMessageId,
          userMessages: Array.isArray(history.userMessages)
            ? history.userMessages.filter(user => targets.has(user?.clientUserMessageId)) : [],
          ...(history.responseItemId && String(history.responseText ?? "").trim() === text
            ? { responseItemId: history.responseItemId } : {}),
        };
      }
      records.push(record);
    } catch (error) {
      if (key || !(error instanceof SyntaxError)) throw error;
    }
  }
  const last = keys.at(-1);
  parentPort.postMessage({ records, next: !key && keys.length === 32 ? [last.threadId, last.turnId] : null });
} finally {
  database.close();
}
