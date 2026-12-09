import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { committedAnswerReferences } from "./ready-answer-index.mjs";

const database = new DatabaseSync(workerData.file, { readOnly: true, timeout: workerData.timeout });
try {
  // Walk the skinny identity index, then read at most one old payload at
  // a time. The worker returns only exact identities and their citation bit.
  const keys = database.prepare(`
    SELECT t.provider,t.thread_id AS threadId,t.turn_id AS turnId,t.terminal_revision AS revision
    FROM provider_turn_terminals t INDEXED BY terminal_current_revision
    WHERE t.provider='codex' AND (t.thread_id,t.turn_id) > (?,?)
      AND NOT EXISTS (SELECT 1 FROM ready_answer_citation c
        WHERE c.provider=t.provider AND c.thread_id=t.thread_id AND c.turn_id=t.turn_id AND c.revision=t.terminal_revision)
    ORDER BY t.thread_id,t.turn_id LIMIT 32
  `).all(...workerData.after);
  const read = database.prepare(`
    SELECT last_message_json,payload_json FROM provider_turn_terminals
    WHERE provider=? AND thread_id=? AND turn_id=? AND terminal_revision=?
  `);
  const records = [];
  for (const key of keys) {
    const row = read.get(key.provider, key.threadId, key.turnId, key.revision);
    if (!row) continue;
    try {
      const refs = committedAnswerReferences(JSON.parse(row.last_message_json), JSON.parse(row.payload_json));
      records.push({ ...key, cited: Number(Boolean(refs?.length)) });
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const last = keys.at(-1);
  parentPort.postMessage({ records, next: keys.length === 32 ? [last.threadId, last.turnId] : null });
} finally {
  database.close();
}
