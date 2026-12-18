import { writeChatResultThreadBounds } from "./chat-result-index.mjs";

export function configureChatResultChronology(database) {
  const existed = database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'task_chat_result_chronology'").get();
  database.exec(`
    CREATE TABLE IF NOT EXISTS task_chat_result_chronology (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      position REAL NOT NULL,
      dated_ms INTEGER,
      PRIMARY KEY (provider, thread_id, turn_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS task_chat_result_chronology_order
      ON task_chat_result_chronology(provider, thread_id, position, turn_id);
    CREATE INDEX IF NOT EXISTS task_chat_result_chronology_dated
      ON task_chat_result_chronology(provider, thread_id, position, turn_id)
      WHERE dated_ms IS NOT NULL;
  `);
  // Seed the existing date index on upgrade. No answer bodies or links are imported.
  if (!existed) database.exec(`
    INSERT OR IGNORE INTO task_chat_result_chronology (provider, thread_id, turn_id, position, dated_ms)
    SELECT t.provider, t.thread_id, t.id, o.position, ROUND((o.sort_time - 2440587.5) * 86400000)
    FROM chat_turn_order o
    JOIN task_read_model_turns t USING (provider, thread_id, position)
    WHERE o.sort_time IS NOT NULL AND t.id <> ''
  `);
}

// Merge date observations by turn identity. A turn omitted from a partial
// snapshot or evicted from the chat window still belongs to the chronology.
export function writeChatResultChronology(database, provider, threadId, observations, { insertOnly = false } = {}) {
  const identity = [provider, threadId];
  const read = database.prepare(`
    SELECT position FROM task_chat_result_chronology WHERE provider = ? AND thread_id = ? AND turn_id = ?
  `);
  const entries = [...new Map(observations.filter(({ id }) => id).map(row => [row.id, row])).values()]
    .map(row => ({ ...row, position: read.get(...identity, row.id)?.position }))
    .filter(row => row.position !== undefined || row.datedMs !== null);
  if (!entries.length) return;

  const slots = entries.filter(row => row.position !== undefined).map(row => row.position);
  if (!insertOnly) slots.sort((left, right) => left - right);
  let slot = 0;
  for (const row of entries) if (row.position !== undefined) row.position = slots[slot++];

  const put = database.prepare(`
    INSERT INTO task_chat_result_chronology (provider, thread_id, turn_id, position, dated_ms)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(provider, thread_id, turn_id) DO UPDATE SET
      position = excluded.position, dated_ms = excluded.dated_ms
    WHERE position IS NOT excluded.position OR dated_ms IS NOT excluded.dated_ms
  `);
  const readBefore = database.prepare(`
    SELECT position FROM task_chat_result_chronology WHERE provider = ? AND thread_id = ? AND position < ?
    ORDER BY position DESC LIMIT 1
  `);
  const readAfter = database.prepare(`
    SELECT position FROM task_chat_result_chronology WHERE provider = ? AND thread_id = ? AND position > ?
    ORDER BY position LIMIT 1
  `);
  const readLast = database.prepare(`
    SELECT position FROM task_chat_result_chronology WHERE provider = ? AND thread_id = ?
    ORDER BY position DESC LIMIT 1
  `);
  let left;
  let start = 0;
  let changed = false;
  while (start < entries.length) {
    let end = start;
    while (end < entries.length && entries[end].position === undefined) end += 1;
    const anchor = entries[end];
    if (end > start) {
      const count = end - start;
      const lower = left ?? (anchor
        ? readBefore.get(...identity, anchor.position)?.position
        : readLast.get(...identity)?.position);
      const upper = anchor?.position ?? (left === undefined ? undefined : readAfter.get(...identity, left)?.position);
      const base = lower ?? (upper === undefined ? -1 : upper - count - 1);
      const step = upper > base ? (upper - base) / (count + 1) : 1;
      for (let index = start; index < end; index += 1) {
        const row = entries[index];
        if (put.run(...identity, row.id, base + (index - start + 1) * step, row.datedMs).changes) changed = true;
      }
    }
    if (anchor && !insertOnly && put.run(...identity, anchor.id, anchor.position, anchor.datedMs).changes) changed = true;
    left = anchor?.position;
    start = end + 1;
  }
  if (!changed) return;
  const edge = direction => database.prepare(`
    SELECT dated_ms FROM task_chat_result_chronology
    WHERE provider = ? AND thread_id = ? AND dated_ms IS NOT NULL
    ORDER BY position ${direction}, turn_id ${direction} LIMIT 1
  `).get(...identity)?.dated_ms ?? null;
  writeChatResultThreadBounds(database, ...identity, edge("ASC"), edge("DESC"));
}
