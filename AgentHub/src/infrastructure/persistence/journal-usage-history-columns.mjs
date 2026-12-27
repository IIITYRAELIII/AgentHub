import { accountingRecord } from "../../application/incremental-journal-projection.mjs";
import { turnUsageTimeMs } from "../../application/work-log-usage-projection.mjs";
import { durationStartForRecord } from "../../domain/turn-duration-recovery.mjs";
import { usageTurnFactId } from "../../domain/usage-facts.mjs";
import { TOKEN_USAGE_FIELDS, PRICING_USAGE_FIELDS } from "../../domain/token-usage.mjs";

const keys = "provider, thread_id, turn_id";
const timeColumns = { start: "start_ms", middle: "middle_ms", end: "end_ms" };
const tokenColumns = [...TOKEN_USAGE_FIELDS, ...PRICING_USAGE_FIELDS]
  .map(field => [field, field.replace(/[A-Z]/g, letter => "_" + letter.toLowerCase())]);
const compactFields = [
  ["provider", "record_provider", "TEXT"], ["threadId", "record_thread_id", "TEXT"],
  ["turnId", "record_turn_id", "TEXT"], ["taskThreadId", "task_thread_id", "TEXT"],
  ["projectRoot", "project_root", "TEXT"], ["accountKey", "account_key", "TEXT"],
  ["startedAt", "started_at", "TEXT"], ["completedAt", "completed_at", "TEXT"],
  ["model", "model", "TEXT"], ["serviceTier", "service_tier", "TEXT"],
  ["estimatedCredits", "estimated_credits", "REAL"], ["estimateKind", "estimate_kind", "TEXT"],
  ["imageGenerationCount", "image_generation_count", "INTEGER"], ["usageReported", "usage_reported", "INTEGER"],
];
const historyValues = [
  "ledger_version", "event_id", "start_ms", "middle_ms", "end_ms", "measured_token_fields",
  ...compactFields.map(([, col]) => col), ...tokenColumns.map(([, col]) => col),
];
const values = [...historyValues, "projection_account_json"];

export function hasJournalProjectionAccounting(database) {
  return Boolean(database.prepare(`SELECT 1 FROM pragma_table_info('journal_usage_history')
    WHERE name = 'projection_account_json'`).get());
}

export function configureJournalUsageHistory(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS journal_usage_history (
      provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      ledger_version INTEGER NOT NULL, event_id TEXT NOT NULL,
      start_ms INTEGER, middle_ms INTEGER, end_ms INTEGER, measured_token_fields TEXT,
      ${compactFields.map(([, col, type]) => `${col} ${type} NOT NULL`).join(",\n")},
      ${tokenColumns.map(([, col]) => `${col} INTEGER`).join(",\n")},
      projection_account_json TEXT,
      PRIMARY KEY (${keys})
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS journal_usage_history_event_idx ON journal_usage_history(event_id);
    ${Object.values(timeColumns).map(col => `
      CREATE INDEX IF NOT EXISTS journal_usage_history_${col}_idx ON journal_usage_history(${col});
      CREATE INDEX IF NOT EXISTS journal_usage_history_account_${col}_idx
        ON journal_usage_history(record_provider, account_key, ${col});`).join("\n")}
    CREATE TABLE IF NOT EXISTS journal_usage_history_state (
      id INTEGER PRIMARY KEY CHECK (id = 1), complete INTEGER NOT NULL,
      provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL
    );
    INSERT OR IGNORE INTO journal_usage_history_state VALUES (1, 0, '', '', '');
    UPDATE journal_usage_history_state SET complete = 1
      WHERE id = 1 AND complete = 0 AND NOT EXISTS (SELECT 1 FROM journal_records);
    CREATE TABLE IF NOT EXISTS journal_usage_history_dirty (
      provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, PRIMARY KEY (${keys})
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS journal_usage_history_insert AFTER INSERT ON journal_records BEGIN
      INSERT INTO journal_usage_history_dirty VALUES (NEW.provider, NEW.thread_id, NEW.turn_id) ON CONFLICT DO NOTHING;
    END;
    CREATE TRIGGER IF NOT EXISTS journal_usage_history_record_update
    AFTER UPDATE OF provider, thread_id, turn_id, record_json ON journal_records BEGIN
      DELETE FROM journal_usage_history WHERE (${keys}) = (OLD.provider, OLD.thread_id, OLD.turn_id);
      DELETE FROM journal_usage_history_dirty WHERE (${keys}) = (OLD.provider, OLD.thread_id, OLD.turn_id);
      INSERT INTO journal_usage_history_dirty VALUES (NEW.provider, NEW.thread_id, NEW.turn_id) ON CONFLICT DO NOTHING;
    END;
    CREATE TRIGGER IF NOT EXISTS journal_usage_history_delete AFTER DELETE ON journal_records BEGIN
      DELETE FROM journal_usage_history WHERE (${keys}) = (OLD.provider, OLD.thread_id, OLD.turn_id);
      DELETE FROM journal_usage_history_dirty WHERE (${keys}) = (OLD.provider, OLD.thread_id, OLD.turn_id);
    END;
    CREATE TRIGGER IF NOT EXISTS journal_usage_history_version AFTER UPDATE OF value ON journal_store_meta
    WHEN OLD.key = 'ledger_version' AND NEW.value <> OLD.value BEGIN
      UPDATE journal_usage_history_state SET complete = 0, provider = '', thread_id = '', turn_id = '' WHERE id = 1;
    END;
  `);
  if (!hasJournalProjectionAccounting(database)) {
    database.exec("ALTER TABLE journal_usage_history ADD COLUMN projection_account_json TEXT");
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS journal_usage_history_projection_pending
      ON journal_usage_history(${keys}) WHERE projection_account_json IS NULL;
  `);
}

// The canonical write transaction and the resumable migration use the same
// mapper. The columns retain pricing inputs, including measured zeros.
export function journalUsageHistoryWriter(database, version, { includeProjectionAccounting = true } = {}) {
  const columns = includeProjectionAccounting ? values : historyValues;
  const upsert = database.prepare(`
    INSERT INTO journal_usage_history (${keys}, ${columns.join(", ")})
    VALUES (${Array(3 + columns.length).fill("?").join(", ")})
    ON CONFLICT (${keys}) DO UPDATE SET ${columns.map(col => `${col} = excluded.${col}`).join(", ")}
  `);
  const remove = database.prepare(`DELETE FROM journal_usage_history WHERE (${keys}) = (?, ?, ?)`);
  const clear = database.prepare(`DELETE FROM journal_usage_history_dirty WHERE (${keys}) = (?, ?, ?)`);
  const write = (identity, row) => {
    if (row) upsert.run(...identity, ...(includeProjectionAccounting ? row : row.slice(0, -1)));
    else remove.run(...identity);
    clear.run(...identity);
  };
  return { write, save: (provider, threadId, turnId, record) => write(
    [provider, threadId, turnId], projectHistoryColumns(record, version),
  ) };
}

function projectHistoryColumns(record, version) {
  const scalar = record && accountingRecord(record, "", version);
  if (!scalar) return null;
  const projectionAccount = JSON.stringify({
    accountLabel: scalar.accountLabel,
    accountType: scalar.accountType,
    accountPlan: scalar.accountPlan,
    accountAttribution: scalar.accountAttribution,
    startedAt: scalar.startedAt,
    ...(record.projectRoot === scalar.projectRoot ? {} : { projectRoot: record.projectRoot }),
  });
  scalar.startedAt = String(durationStartForRecord(scalar) ?? "");
  delete scalar.durationRecovery;
  return [version, usageTurnFactId(scalar),
    ...Object.keys(timeColumns).map(mode => {
      const ms = turnUsageTimeMs(scalar, mode);
      return Number.isFinite(ms) ? ms : null;
    }),
    scalar.usage.measuredTokenFields ?? null,
    ...compactFields.map(([field]) => field === "usageReported" ? Number(scalar[field]) : scalar[field]),
    ...tokenColumns.map(([field]) => scalar.usage[field] ?? null), projectionAccount];
}

function checkpoint(database) {
  return database.prepare(`SELECT *,
    EXISTS (SELECT 1 FROM journal_usage_history_dirty) AS dirty
    FROM journal_usage_history_state WHERE id = 1`).get();
}

export function journalUsageHistoryReady(database) {
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'journal_usage_history_state' AND type = 'table'").get()) {
    return false;
  }
  const state = checkpoint(database);
  return state.complete === 1 && state.dirty === 0;
}

// A NULL supplement is left by an older writer or by an upgrade before
// backfill. The existing migration repairs it without invalidating Statistics.
function pendingProjectionAccounting(database) {
  return database.prepare(`SELECT ${keys} FROM journal_usage_history
    WHERE projection_account_json IS NULL ORDER BY ${keys} LIMIT ?`);
}

export function journalProjectionAccountingRows(database) {
  if (!journalUsageHistoryReady(database) || pendingProjectionAccounting(database).get(1)) return null;
  const query = database.prepare(`SELECT ${keys}, ${values.join(", ")}
    FROM journal_usage_history ORDER BY ${keys}`);
  // usageHistoryRecord converts counters to their canonical JS numbers.
  query.setReadBigInts(true);
  return query.iterate();
}

// Stage one batch from a single read snapshot. The caller verifies that this
// connection's data_version still matches after taking the write lock.
export function stageJournalUsageHistoryBatch(database, version, parseRecord, batchSize) {
  const state = checkpoint(database);
  let batch;
  if (!state.complete) {
    batch = database.prepare(`SELECT ${keys} FROM journal_records
      WHERE (${keys}) > (?, ?, ?) ORDER BY ${keys} LIMIT ?`).all(
        state.provider, state.thread_id, state.turn_id, batchSize);
  } else if (state.dirty) {
    batch = database.prepare(`SELECT ${keys} FROM journal_usage_history_dirty ORDER BY ${keys} LIMIT ?`).all(batchSize);
  } else {
    batch = pendingProjectionAccounting(database).all(batchSize);
    if (!batch.length) return null;
  }
  const materialized = database.prepare(`
    SELECT 1 FROM journal_usage_history WHERE (${keys}) = (?, ?, ?) AND ledger_version = ?
      AND projection_account_json IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM journal_usage_history_dirty WHERE (${keys}) = (?, ?, ?))`);
  const read = database.prepare(`SELECT record_json FROM journal_records WHERE (${keys}) = (?, ?, ?)`);
  const projected = [];
  let payloadReads = 0;
  for (const key of batch) {
    const identity = [key.provider, key.thread_id, key.turn_id];
    if (!state.complete && materialized.get(...identity, version, ...identity)) continue;
    const row = read.get(...identity);
    payloadReads += Number(Boolean(row));
    const record = row ? parseRecord({ ...key, ...row }) : null;
    projected.push([identity, projectHistoryColumns(record, version)]);
  }
  return { state, last: batch.at(-1) ?? state, scanComplete: batch.length < batchSize, projected, payloadReads };
}

export function saveJournalUsageHistoryBatch(database, version, { state, last, scanComplete, projected }) {
  const { write } = journalUsageHistoryWriter(database, version);
  for (const [identity, columns] of projected) write(identity, columns);
  if (!state.complete) {
    database.prepare(`UPDATE journal_usage_history_state SET complete = ?, provider = ?, thread_id = ?, turn_id = ?
      WHERE id = 1`).run(Number(scanComplete), last.provider, last.thread_id, last.turn_id);
  }
  const next = checkpoint(database);
  return next.complete === 1 && next.dirty === 0 && !pendingProjectionAccounting(database).get(1);
}

export function journalUsageHistoryQuery({ fromMs, toMs, turnTimeMode, provider, accountKey }) {
  const time = Object.hasOwn(timeColumns, turnTimeMode) ? timeColumns[turnTimeMode] : timeColumns.end;
  const filters = [];
  const args = [];
  const requestedProvider = String(provider ?? "").trim().toLowerCase();
  const requestedAccount = String(accountKey ?? "").trim();
  if (requestedProvider) { filters.push("record_provider = ?"); args.push(requestedProvider); }
  if (requestedAccount) { filters.push("account_key = ?"); args.push(requestedAccount); }
  const order = ` ORDER BY ${keys}`;
  const select = `SELECT ${keys}, ${historyValues.join(", ")} FROM journal_usage_history`;
  if (fromMs === null) {
    if (toMs === null) return { sql: select + (filters.length ? " WHERE " + filters.join(" AND ") : "") + order, args };
    // Only the all-time range admits undated records. UNION keeps both arms
    // indexable, and identity order preserves floating-point summation order.
    const where = filters.length ? filters.join(" AND ") + " AND " : "";
    return { sql: `${select} WHERE ${where}${time} <= ? UNION ALL
      ${select} WHERE ${where}${time} IS NULL${order}`, args: [...args, toMs, ...args] };
  }
  filters.push(toMs === null ? `${time} >= ?` : `${time} BETWEEN ? AND ?`);
  return { sql: `${select} WHERE ${filters.join(" AND ")}${order}`, args: toMs === null
    ? [...args, fromMs] : [...args, fromMs, toMs] };
}

export function usageHistoryRecord(row) {
  const record = {};
  for (const [field, col] of compactFields) record[field] = row[col];
  record.usageReported = Boolean(record.usageReported);
  record.estimatedCredits = Number(record.estimatedCredits);
  record.imageGenerationCount = Number(record.imageGenerationCount);
  record.usage = {};
  for (const [field, col] of tokenColumns) {
    if (row[col] !== null) record.usage[field] = Number(row[col]);
  }
  if (row.measured_token_fields !== null) record.usage.measuredTokenFields = row.measured_token_fields;
  return record;
}
