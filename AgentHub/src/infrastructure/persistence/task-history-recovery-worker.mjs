import { historyRecoveryChecks } from "./history-recovery-checks.mjs";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

const { databaseFile, terminalDatabaseFile, historyLimit } = workerData;
const database = new DatabaseSync(databaseFile, { readOnly: true });

function find(references, maximumPayloadBytes, result) {
  if (!existsSync(terminalDatabaseFile)) return [];
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'journal_records' AND type = 'table'").get()) {
    return [];
  }
  // Position is part of the compact turn-ID index. Find the boundary there
  // before fetching timestamps from the one row that owns them.
  const retainedWindow = database.prepare(`
    SELECT started_at, completed_at FROM task_read_model_turns
    WHERE provider = ? AND thread_id = ? AND position = (
      SELECT position FROM task_read_model_turns INDEXED BY task_read_model_turns_id
      WHERE provider = ? AND thread_id = ? ORDER BY position DESC LIMIT 1 OFFSET ?
    )
  `);
  const missing = database.prepare(`
    WITH recent AS MATERIALIZED (
      SELECT turn_id FROM journal_records INDEXED BY journal_records_task_idx
      WHERE provider = ? AND task_thread_id = ? AND thread_id = ? AND completed_at_ms >= ?
      ORDER BY completed_at_ms DESC LIMIT ?
    )
    SELECT recent.turn_id AS turnId FROM recent
    WHERE NOT EXISTS (
      SELECT 1 FROM task_read_model_turns INDEXED BY task_read_model_turns_id
      WHERE provider = ? AND thread_id = ? AND id = recent.turn_id
    )
  `);
  const terminals = new DatabaseSync(terminalDatabaseFile, { readOnly: true });
  try {
    if (!terminals.prepare("SELECT 1 FROM pragma_table_info('provider_turn_terminals') WHERE name = 'payload_bytes'").get()) {
      return [];
    }
    // The WITHOUT ROWID primary key also holds the entire answer. SQLite
    // prefers it for unique probes even when all we need is the payload size.
    const sizeIndex = terminals.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='provider_turn_terminals_history_size_idx'").get()
      ? "INDEXED BY provider_turn_terminals_history_size_idx" : "";
    const eligible = terminals.prepare(`
      SELECT 1 FROM provider_turn_terminals ${sizeIndex}
      WHERE provider = ? AND thread_id = ? AND turn_id = ?
        AND payload_bytes BETWEEN 1 AND ?
    `);
    const identities = [];
    const checks = historyRecoveryChecks(database, terminals, references, historyLimit, maximumPayloadBytes);
    for (const [index, { provider, threadId }] of references.entries()) {
      if (checks?.[index] === null) {
        result.skipped++;
        continue;
      }
      const before = identities.length;
      // Replay inserts before the first later position, then keeps the
      // tail. With a full window, a turn that ended before the first retained
      // turn began would be inserted and immediately evicted.
      const firstRetained = retainedWindow.get(provider, threadId, provider, threadId, historyLimit - 1);
      const firstStart = Date.parse(firstRetained?.started_at || firstRetained?.completed_at);
      for (const { turnId } of missing.iterate(provider, threadId, threadId,
        Number.isFinite(firstStart) ? firstStart : Number.MIN_SAFE_INTEGER,
        historyLimit, provider, threadId)) {
        if (!eligible.get(provider, threadId, turnId, maximumPayloadBytes)) continue;
        identities.push({ provider, threadId, turnId });
        if (identities.length === 4) return identities;
      }
      if (checks && identities.length === before) result.checks.push(checks[index]);
    }
    return identities;
  } finally {
    terminals.close();
  }
}

parentPort.on("message", ({ id, references, maximumPayloadBytes }) => {
  const startedAtMs = Date.now();
  try {
    const result = { checks: [], skipped: 0 };
    const candidates = find(references, maximumPayloadBytes, result);
    parentPort.postMessage({ id, candidates, ...result, startedAtMs, finishedAtMs: Date.now() });
  } catch (error) {
    parentPort.postMessage({ id, error: { message: error.message, code: error.code },
      startedAtMs, finishedAtMs: Date.now() });
  }
});
