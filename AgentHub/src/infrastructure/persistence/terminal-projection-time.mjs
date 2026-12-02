export function selectPrecedingProjectionCompletedAt(database, key, revision, startedAt) {
  const earlier = database.prepare(`
    SELECT older.payload_json, older.created_at, current.status
    FROM provider_turn_terminals AS current
    JOIN provider_turn_terminal_outbox AS older
      ON older.provider = current.provider AND older.thread_id = current.thread_id
      AND older.turn_id = current.turn_id AND older.terminal_revision = current.terminal_revision - 1
    WHERE current.provider = ? AND current.thread_id = ? AND current.turn_id = ?
      AND current.terminal_revision = ?
  `).get(key.provider, key.threadId, key.turnId, revision);
  if (!earlier) return null;
  let payload;
  try { payload = JSON.parse(earlier.payload_json); } catch { return null; }
  const completion = payload?.completion;
  const ids = payload?.identity;
  if (ids?.terminalRevision !== revision - 1
    || ids.provider !== key.provider || ids.threadId !== key.threadId || ids.turnId !== key.turnId
    || completion?.provider !== key.provider || completion.threadId !== key.threadId
    || completion.turnId !== key.turnId || completion.status !== earlier.status) return null;
  const completedAt = completion.completedAt;
  if (typeof completedAt !== "string") return null;
  const completed = Date.parse(completedAt);
  const started = Date.parse(startedAt ?? "");
  const recorded = Date.parse(earlier.created_at);
  return Number.isFinite(completed) && Number.isFinite(recorded)
    && completed <= recorded && (!Number.isFinite(started) || completed >= started)
    ? completedAt : null;
}
