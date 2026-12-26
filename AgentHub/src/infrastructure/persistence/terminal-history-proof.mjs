import { createHash } from "node:crypto";

export function journalHistoryFingerprint(database, { provider, threadId, turnIds, modelThreads }) {
  // Match the history writer's direct and linked turns, and the same newest
  // window used by its model lookups. The fast path reads only row metadata.
  let rows;
  try {
    const hasLinkedTurnIndex = database.prepare(`
      SELECT 1 FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'journal_records'
        AND name = 'journal_records_task_idx'
    `).get();
    // The planner can prefer the provider-only prefix of the primary key
    // for this UNION arm, scanning unrelated histories.
    const linkedTurnIndex = hasLinkedTurnIndex ? "INDEXED BY journal_records_task_idx" : "";
    rows = database.prepare(`
      WITH wanted AS MATERIALIZED (SELECT value FROM json_each(?))
      SELECT 'turn' AS source, thread_id, turn_id, changed_revision, NULL AS model_rows
      FROM journal_records WHERE provider = ? AND thread_id = ?
        AND turn_id IN (SELECT value FROM wanted)
      UNION ALL
      SELECT 'turn', thread_id, turn_id, changed_revision, NULL
      FROM journal_records ${linkedTurnIndex}
      WHERE provider = ? AND task_thread_id = ?
        AND thread_id IS NOT ? AND turn_id IN (SELECT value FROM wanted)
      UNION ALL
      SELECT 'model', models.value, NULL, NULL, (
        SELECT json_group_array(json_array(turn_id, changed_revision, completed_at_ms))
        FROM (
          SELECT turn_id, changed_revision, completed_at_ms FROM journal_records
          WHERE provider = ? AND thread_id = models.value
          ORDER BY completed_at_ms DESC LIMIT 100
        )
      )
      FROM json_each(?) AS models
      ORDER BY source, thread_id, turn_id
    `).all(JSON.stringify(turnIds), provider, threadId, provider, threadId, threadId,
      provider, JSON.stringify(modelThreads));
  } catch (error) {
    // A history-only database can acquire its Journal schema later.
    if (/no such table:\s*journal_records/iu.test(String(error?.message ?? ""))) return "missing";
    throw error;
  }
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

export function readTerminalHistoryReceipt(database, { provider, threadId, turnId, terminalRevision, inputFingerprint }) {
  const row = database.prepare(`
    SELECT display_fingerprint, client_ids_json, journal_proof_json
    FROM task_terminal_history_receipts
    WHERE provider = ? AND thread_id = ? AND turn_id = ?
      AND terminal_revision = ? AND input_fingerprint = ?
  `).get(provider, threadId, turnId, terminalRevision, inputFingerprint);
  if (!row?.journal_proof_json) return null;
  let proof;
  let clientIds;
  try {
    proof = JSON.parse(row.journal_proof_json);
    clientIds = JSON.parse(row.client_ids_json);
  } catch {
    return null;
  }
  if (!Array.isArray(proof?.turnIds) || !Array.isArray(proof.modelThreads) || !Array.isArray(clientIds)) return null;
  const { turnIds, modelThreads, fingerprint } = proof;
  if (journalHistoryFingerprint(database, { provider, threadId, turnIds, modelThreads }) !== fingerprint) return null;
  return { displayFingerprint: row.display_fingerprint, clientIds };
}
