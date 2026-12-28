import { trackHistoryRecoverySource } from "./history-recovery-checks.mjs";
import crypto from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  buildVirtualJournalProjection,
  compactVirtualJournalHtml,
  profileCohortVirtualJournalSummary,
  virtualJournalDaySections,
} from "../../domain/journal-virtual-projection.mjs";
import { usageTurnFactId } from "../../domain/usage-facts.mjs";
import { applyLedgerDelta } from "./incremental-ledger.mjs";
import { readJsonWithBackup } from "./state-store.mjs";
import { configureTaskTurnProjection } from "./task-turn-projection.mjs";
import { claimCustodyNamespaces, withClaimCustodySqlPermit } from "./claim-custody-fence.mjs";
import {
  configureJournalUsageHistory, hasJournalProjectionAccounting, journalProjectionAccountingRows, journalUsageHistoryQuery, journalUsageHistoryReady,
  journalUsageHistoryWriter, saveJournalUsageHistoryBatch, stageJournalUsageHistoryBatch, usageHistoryRecord,
} from "./journal-usage-history-columns.mjs";

const SCHEMA_VERSION = 3;
const LEDGER_VERSION = 9;
const LEGACY_IMPORT_KEY = "work-log-usage-v1";
const ACCOUNT_USAGE_PROJECTION_VERSION_KEY = "account_usage_projection_version";
const JOURNAL_DAY_ORDER = "substr(date, 7, 4), substr(date, 4, 2), substr(date, 1, 2)";

// Only the canonical journal_records INSERT/UPDATE statements use this join.
// Their existing triggers derive Task history from exact bindings, never from
// record JSON. Reuse the transaction-local permit for that derived index; no
// Task mutation, arbitrary SQL, DDL or external callback receives authority.
function journalRecordStatement(database, sql) {
  const statement = database.prepare(sql);
  return { run(...args) {
    const states = claimCustodyNamespaces(database);
    const visit = i => i === states.length ? statement.run(...args)
      : withClaimCustodySqlPermit(database, {
        taskId: states[i].taskId, epoch: states[i].namespace.epoch,
        fenceRequestId: states[i].requestId, operationId: "journal-task-turn-projection",
      }, () => visit(i + 1));
    return visit(0);
  } };
}

function configure(database) {
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 0;
  `);
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(`
    CREATE TABLE IF NOT EXISTS journal_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      schema_version INTEGER NOT NULL,
      source_version TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      html TEXT NOT NULL,
      summary_json TEXT NOT NULL DEFAULT '{"version":1,"buckets":[]}'
    );
    CREATE TABLE IF NOT EXISTS journal_days (
      date TEXT PRIMARY KEY,
      html TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS journal_turns (
      id TEXT PRIMARY KEY,
      html TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS journal_turn_index (
      turn_ref TEXT PRIMARY KEY,
      date TEXT NOT NULL,
      day_ms INTEGER NOT NULL,
      workspace_id TEXT NOT NULL,
      stream_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      completed_at_ms INTEGER NOT NULL,
      html TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS journal_turn_index_scope_idx
      ON journal_turn_index(workspace_id, stream_id, completed_at_ms DESC, turn_ref);
    CREATE INDEX IF NOT EXISTS journal_turn_index_workspace_idx
      ON journal_turn_index(workspace_id, completed_at_ms DESC, turn_ref);
    CREATE INDEX IF NOT EXISTS journal_turn_index_provider_idx
      ON journal_turn_index(provider, completed_at_ms DESC, turn_ref);
    CREATE INDEX IF NOT EXISTS journal_turn_index_identity_idx
      ON journal_turn_index(provider, thread_id, turn_id, completed_at_ms DESC, turn_ref);
    CREATE TABLE IF NOT EXISTS journal_records (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      project_root TEXT NOT NULL,
      task_thread_id TEXT NOT NULL,
      completed_at_ms INTEGER,
      observed_at_ms INTEGER,
      changed_revision INTEGER NOT NULL DEFAULT 0,
      record_json TEXT NOT NULL,
      PRIMARY KEY (provider, thread_id, turn_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS journal_records_project_idx
      ON journal_records(project_root, completed_at_ms DESC);
    CREATE INDEX IF NOT EXISTS journal_records_task_idx
      ON journal_records(provider, task_thread_id, completed_at_ms DESC);
    CREATE TABLE IF NOT EXISTS journal_store_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS journal_imports (
      key TEXT PRIMARY KEY,
      imported_at TEXT NOT NULL,
      source TEXT,
      record_count INTEGER NOT NULL,
      details_json TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS journal_import_records (
      import_key TEXT NOT NULL,
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      record_hash TEXT NOT NULL,
      PRIMARY KEY (import_key, provider, thread_id, turn_id)
    ) WITHOUT ROWID;
    INSERT OR IGNORE INTO journal_store_meta (key, value) VALUES ('revision', '0');
    INSERT OR IGNORE INTO journal_store_meta (key, value) VALUES ('ledger_version', '9');
    INSERT OR IGNORE INTO journal_store_meta (key, value)
      VALUES ('account_usage_projection_version', '');
    `);
    trackHistoryRecoverySource(database, "journal_records");
    const journalMetaColumns = new Set(database.prepare("PRAGMA table_info(journal_meta)")
      .all().map((row) => row.name));
    const missingVirtualProjectionColumn = !journalMetaColumns.has("summary_json");
    if (missingVirtualProjectionColumn) {
      database.exec(`
        ALTER TABLE journal_meta
        ADD COLUMN summary_json TEXT NOT NULL DEFAULT '{"version":1,"buckets":[]}'
      `);
    }
    const virtualProjectionMigration = missingVirtualProjectionColumn
      || Number(database.prepare("SELECT schema_version FROM journal_meta WHERE id = 1")
        .get()?.schema_version ?? SCHEMA_VERSION) < SCHEMA_VERSION;
    const journalRecordColumns = new Set(database.prepare("PRAGMA table_info(journal_records)")
      .all().map((row) => row.name));
    if (!journalRecordColumns.has("observed_at_ms")) {
      database.exec("ALTER TABLE journal_records ADD COLUMN observed_at_ms INTEGER");
    }
    if (!journalRecordColumns.has("changed_revision")) {
      database.exec("ALTER TABLE journal_records ADD COLUMN changed_revision INTEGER NOT NULL DEFAULT 0");
      const migrationRevision = Math.max(1, Number(database.prepare(
        "SELECT value FROM journal_store_meta WHERE key = 'revision'",
      ).get()?.value) || 0);
      journalRecordStatement(database, "UPDATE journal_records SET changed_revision = ?").run(migrationRevision);
      database.prepare("UPDATE journal_store_meta SET value = ? WHERE key = 'revision'")
        .run(String(migrationRevision));
    }
    journalRecordStatement(database, `
      UPDATE journal_records
      SET observed_at_ms = completed_at_ms
      WHERE observed_at_ms IS NULL AND completed_at_ms IS NOT NULL
    `).run();
    database.exec(`
      CREATE INDEX IF NOT EXISTS journal_records_observed_idx
        ON journal_records(observed_at_ms, provider, thread_id, turn_id);
      CREATE INDEX IF NOT EXISTS journal_records_changed_idx
        ON journal_records(changed_revision, provider, thread_id, turn_id);
    `);
    if (virtualProjectionMigration) migrateStoredVirtualProjection(database);
    database.exec(`
      CREATE TABLE IF NOT EXISTS journal_projection_dirty (
        completed_at_ms INTEGER PRIMARY KEY
      );
      CREATE INDEX IF NOT EXISTS journal_records_completed_idx ON journal_records(completed_at_ms);
      CREATE TRIGGER IF NOT EXISTS journal_projection_insert AFTER INSERT ON journal_records BEGIN
        INSERT INTO journal_projection_dirty VALUES (COALESCE(NEW.completed_at_ms, -9007199254740991)) ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER IF NOT EXISTS journal_projection_update AFTER UPDATE ON journal_records BEGIN
        INSERT INTO journal_projection_dirty VALUES (COALESCE(OLD.completed_at_ms, -9007199254740991)) ON CONFLICT DO NOTHING;
        INSERT INTO journal_projection_dirty VALUES (COALESCE(NEW.completed_at_ms, -9007199254740991)) ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER IF NOT EXISTS journal_projection_delete AFTER DELETE ON journal_records BEGIN
        INSERT INTO journal_projection_dirty VALUES (COALESCE(OLD.completed_at_ms, -9007199254740991)) ON CONFLICT DO NOTHING;
      END;
    `);
    // A changed_revision range cannot describe deletions or writes that bypass
    // the revision convention. Invalidate retained accounting in their transaction.
    database.exec(`
      INSERT OR IGNORE INTO journal_store_meta (key, value) VALUES ('journal_accounting_reset', '0');
      CREATE TRIGGER IF NOT EXISTS journal_accounting_reset_delete AFTER DELETE ON journal_records BEGIN
        UPDATE journal_store_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'journal_accounting_reset';
      END;
      CREATE TRIGGER IF NOT EXISTS journal_accounting_reset_insert AFTER INSERT ON journal_records
      WHEN NEW.changed_revision != (SELECT CAST(value AS INTEGER) + 1 FROM journal_store_meta WHERE key = 'revision')
      BEGIN
        UPDATE journal_store_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'journal_accounting_reset';
      END;
      CREATE TRIGGER IF NOT EXISTS journal_accounting_reset_update
      AFTER UPDATE OF record_json, changed_revision, provider, thread_id, turn_id ON journal_records
      WHEN NEW.changed_revision != (SELECT CAST(value AS INTEGER) + 1 FROM journal_store_meta WHERE key = 'revision')
        OR NEW.provider != OLD.provider OR NEW.thread_id != OLD.thread_id OR NEW.turn_id != OLD.turn_id
      BEGIN
        UPDATE journal_store_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'journal_accounting_reset';
      END;
    `);
    configureTaskTurnProjection(database);
    configureJournalUsageHistory(database);
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the migration failure when SQLite already rolled back the transaction.
    }
    throw error;
  }
}

function tableExists(database, name) {
  return Boolean(database.prepare(`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?
  `).get(name));
}

// Seek to the next provider and the next nonempty account in each provider.
const newestCatalogSnapshotsSql = `SELECT * FROM (
  WITH RECURSIVE providers(provider) AS (
    SELECT MIN(provider) FROM rate_limit_snapshots INDEXED BY rate_limit_snapshots_account_latest_idx
    UNION ALL SELECT (
      SELECT MIN(provider) FROM rate_limit_snapshots INDEXED BY rate_limit_snapshots_account_latest_idx
      WHERE provider > p.provider
    ) FROM providers p WHERE p.provider IS NOT NULL
  ), pairs(provider, account_key) AS (
    SELECT p.provider, (
      SELECT MIN(account_key) FROM rate_limit_snapshots INDEXED BY rate_limit_snapshots_account_latest_idx
      WHERE provider = p.provider AND account_key > ''
    ) FROM providers p WHERE p.provider IS NOT NULL
    UNION ALL SELECT p.provider, (
      SELECT MIN(account_key) FROM rate_limit_snapshots INDEXED BY rate_limit_snapshots_account_latest_idx
      WHERE provider = p.provider AND account_key > p.account_key
    ) FROM pairs p WHERE p.account_key IS NOT NULL
  )
  SELECT snapshot.observed_ms, snapshot.account_key, 0 AS event_priority, snapshot.id AS stable_order
  FROM pairs p CROSS JOIN rate_limit_snapshots snapshot ON snapshot.id = (
    SELECT id FROM rate_limit_snapshots INDEXED BY rate_limit_snapshots_account_latest_idx
    WHERE provider = p.provider AND account_key = p.account_key
    ORDER BY observed_ms DESC, id DESC LIMIT 1
  ) WHERE p.account_key IS NOT NULL
)`;

function publicIndex(row, revision = 0) {
  if (!row) return null;
  let summary = { version: 1, buckets: [] };
  try {
    const parsed = JSON.parse(String(row.summary_json ?? ""));
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.buckets)) summary = parsed;
  } catch {
    // A damaged optional projection cannot make the durable journal unreadable.
  }
  return {
    html: String(row.html ?? ""),
    summary,
    updatedAt: String(row.updated_at ?? ""),
    version: String(row.source_version ?? ""),
    revision: Number(revision) || 0,
  };
}

function sha256Version(value) {
  return `sha256:${crypto.createHash("sha256").update(String(value), "utf8").digest("hex")}`;
}

function sha256(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

async function legacyFilesIdentity(target) {
  const values = [];
  for (const candidate of [target, `${target}.bak`, `${target}.delta.jsonl`]) {
    try {
      const info = await stat(candidate);
      values.push([
        path.basename(candidate),
        info.dev,
        info.ino,
        info.size,
        info.mtimeMs,
        info.ctimeMs,
      ].join(":"));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      values.push(`${path.basename(candidate)}:missing`);
    }
  }
  return values.join("|");
}

function ledgerKey({ provider, threadId, turnId }) {
  return `${provider}\0${threadId}\0${turnId}`;
}

function normalizedIdentity(record, key = "", { legacyFallback = false } = {}) {
  const keyParts = String(key).split("\0");
  const provider = String(record?.provider ?? (keyParts.length >= 3 ? keyParts[0] : "codex"))
    .trim().toLowerCase();
  const turnId = String(
    record?.turnId ?? (keyParts.length >= 3 ? keyParts[2] : legacyFallback ? key : ""),
  ).trim();
  let threadId = String(record?.threadId ?? (keyParts.length >= 3 ? keyParts[1] : "")).trim();
  if (!threadId && legacyFallback && turnId) {
    threadId = `legacy:${String(record?.workLogId ?? turnId).trim() || turnId}`;
  }
  if (!provider || !threadId || !turnId || provider.includes("\0")
    || threadId.includes("\0") || turnId.includes("\0")) {
    return null;
  }
  return { provider, threadId, turnId };
}

function normalizedRecord(record, key = "", options = {}) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const identity = normalizedIdentity(record, key, options);
  if (!identity) return null;
  return {
    ...record,
    ...identity,
    projectRoot: String(record.projectRoot ?? "").trim(),
    taskThreadId: String(record.taskThreadId ?? identity.threadId).trim() || identity.threadId,
  };
}

function recordRow(record, key = "", options = {}) {
  const normalized = normalizedRecord(record, key, options);
  if (!normalized) return null;
  const undated = normalized.provider === "codex" && normalized.completedAt === "";
  const completedAtMs = undated ? NaN : Date.parse(normalized.completedAt || normalized.startedAt || "");
  const observedAtMs = Date.parse(normalized.observedAt || normalized.completedAt || normalized.startedAt || "");
  return {
    record: normalized,
    provider: normalized.provider,
    threadId: normalized.threadId,
    turnId: normalized.turnId,
    projectRoot: normalized.projectRoot,
    taskThreadId: normalized.taskThreadId,
    completedAtMs: Number.isFinite(completedAtMs) ? completedAtMs : null,
    observedAtMs: Number.isFinite(observedAtMs) ? observedAtMs : null,
    json: JSON.stringify(normalized),
  };
}

const USAGE_RECORD_JSON = "CASE WHEN json_valid(record_json) THEN json_remove(record_json, '$.diff') ELSE record_json END";

function readLedgerRecords(rows) {
  const turns = {};
  for (const row of rows) {
    const record = parseLedgerRecord(row);
    if (record) turns[ledgerKey(record)] = record;
  }
  return turns;
}

function parseLedgerRecord(row) {
  try {
    return normalizedRecord(JSON.parse(row.record_json),
      ledgerKey({ provider: row.provider, threadId: row.thread_id, turnId: row.turn_id }));
  } catch {
    // SQLite keeps malformed source rows available for explicit repair.
    return null;
  }
}

function ledgerVersion(database) {
  return Number(database.prepare(
    "SELECT value FROM journal_store_meta WHERE key = 'ledger_version'",
  ).get()?.value ?? LEDGER_VERSION) || LEDGER_VERSION;
}

export function journalUsageHistoryRepairWriter(database) {
  if (!tableExists(database, "journal_usage_history")) return () => {};
  const { save } = journalUsageHistoryWriter(database, ledgerVersion(database), {
    includeProjectionAccounting: hasJournalProjectionAccounting(database),
  });
  return (provider, threadId, turnId, json) => save(provider, threadId, turnId, parseLedgerRecord({
    provider, thread_id: threadId, turn_id: turnId, record_json: json,
  }));
}

function revisionOf(database) {
  return Number(database.prepare(
    "SELECT value FROM journal_store_meta WHERE key = 'revision'",
  ).get()?.value ?? 0) || 0;
}

function advanceRevision(database) {
  database.prepare(`
    UPDATE journal_store_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision'
  `).run();
  return revisionOf(database);
}

function storeMetadataValue(database, key) {
  return String(database.prepare(
    "SELECT value FROM journal_store_meta WHERE key = ?",
  ).get(key)?.value ?? "");
}

function writeStoreMetadataValue(database, key, value) {
  database.prepare(`
    INSERT INTO journal_store_meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value ?? ""));
}

function projectionVersion(payload) {
  return sha256Version(JSON.stringify({
    html: payload.html,
    days: payload.days,
    turns: payload.turns,
    summary: payload.summary,
    entries: payload.entries,
    virtualDates: payload.virtualDates,
    virtualComplete: payload.virtualComplete,
  }));
}

function upsertVirtualEntries(database, entries, { replaceAll = false } = {}) {
  const retained = replaceAll ? [] : null;
  const insertTurnIndex = database.prepare(`
    INSERT INTO journal_turn_index
      (turn_ref, date, day_ms, workspace_id, stream_id, provider, thread_id, turn_id,
       completed_at_ms, html)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(turn_ref) DO UPDATE SET
      date = excluded.date,
      day_ms = excluded.day_ms,
      workspace_id = excluded.workspace_id,
      stream_id = excluded.stream_id,
      provider = excluded.provider,
      thread_id = excluded.thread_id,
      turn_id = excluded.turn_id,
      completed_at_ms = excluded.completed_at_ms,
      html = excluded.html
    WHERE (date, day_ms, workspace_id, stream_id, provider, thread_id, turn_id, completed_at_ms, html)
       IS NOT (excluded.date, excluded.day_ms, excluded.workspace_id, excluded.stream_id, excluded.provider,
               excluded.thread_id, excluded.turn_id, excluded.completed_at_ms, excluded.html)
  `);
  for (const entry of Array.isArray(entries) ? entries : []) {
    const turnRef = String(entry?.turnRef ?? "").trim().slice(0, 1024);
    const workspaceId = String(entry?.workspaceId ?? "").trim().slice(0, 256);
    const streamId = String(entry?.streamId ?? "").trim().slice(0, 256);
    const provider = String(entry?.provider ?? "").trim().slice(0, 32);
    const threadId = String(entry?.threadId ?? "").trim().slice(0, 256);
    const turnId = String(entry?.turnId ?? "").trim().slice(0, 256);
    if (!turnRef || !workspaceId || !streamId || !provider || !threadId || !turnId) continue;
    retained?.push(turnRef);
    insertTurnIndex.run(
      turnRef,
      String(entry.date ?? "").trim().slice(0, 10),
      Math.max(0, Number(entry.dayMs) || 0),
      workspaceId,
      streamId,
      provider,
      threadId,
      turnId,
      Math.max(0, Number(entry.completedAtMs) || 0),
      String(entry.html ?? ""),
    );
  }
  if (retained) {
    database.prepare("DELETE FROM journal_turn_index WHERE turn_ref NOT IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(retained));
  }
}

function migrateStoredVirtualProjection(database) {
  const meta = database.prepare(
    "SELECT html, source_version FROM journal_meta WHERE id = 1",
  ).get();
  if (!meta) return;
  const storedDays = new Map(database.prepare("SELECT date, html FROM journal_days")
    .all().map((row) => [String(row.date), String(row.html)]));
  const sections = [];
  const seenDates = new Set();
  for (const section of virtualJournalDaySections(meta.html)) {
    const html = /<div\b[^>]*data-work-log-row/iu.test(section.html)
      ? section.html
      : storedDays.get(section.date);
    if (!html) throw new Error(`Stored journal day cannot be migrated: ${section.date}`);
    sections.push({ ...section, html });
    seenDates.add(section.date);
  }
  for (const [date, html] of storedDays) {
    if (!seenDates.has(date)) sections.push({ date, html });
  }
  const virtual = buildVirtualJournalProjection(sections);
  const compactHtml = compactVirtualJournalHtml(meta.html);
  const migratedVersion = sha256Version(JSON.stringify({
    sourceVersion: String(meta.source_version ?? ""),
    virtualProjectionVersion: 1,
  }));
  database.exec("DELETE FROM journal_turn_index;");
  upsertVirtualEntries(database, virtual.entries);
  database.prepare(`
    UPDATE journal_meta
    SET schema_version = ?, source_version = ?, html = ?, summary_json = ?
    WHERE id = 1
  `).run(SCHEMA_VERSION, migratedVersion, compactHtml, JSON.stringify(virtual.summary));
}

function writeProjection(database, payload, {
  updatedAt = new Date().toISOString(),
  version = "",
  accountUsageProjectionVersion = null,
} = {}) {
  const html = String(payload.html ?? "");
  const days = payload.days ?? {};
  const turns = payload.turns ?? {};
  let summary = payload.summary && typeof payload.summary === "object"
    ? payload.summary
    : { version: 1, buckets: [] };
  const entries = Array.isArray(payload.entries) ? payload.entries : [];
  const virtualDates = [...new Set((Array.isArray(payload.virtualDates)
    ? payload.virtualDates
    : []).map((date) => String(date ?? "").trim().slice(0, 10)).filter(Boolean))];
  const virtualComplete = payload.virtualComplete !== false;
  if (!virtualComplete) {
    let currentSummary = { version: 1, buckets: [] };
    try {
      const parsed = JSON.parse(String(database.prepare(
        "SELECT summary_json FROM journal_meta WHERE id = 1",
      ).get()?.summary_json ?? ""));
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.buckets)) {
        currentSummary = parsed;
      }
    } catch {
      // Corrupt optional totals are replaced only for exact dates present in this projection.
    }
    const replacedDates = new Set(virtualDates);
    summary = {
      version: 1,
      buckets: [
        ...currentSummary.buckets.filter((bucket) => !replacedDates.has(String(bucket?.date ?? ""))),
        ...(Array.isArray(summary.buckets) ? summary.buckets : []),
      ].sort((left, right) => right.dayMs - left.dayMs),
    };
  }
  /* Ленивая оболочка не несёт содержимого: фрагмент дня уже лежит в базе.
     Если проекция пришла без замены для такого дня, стирать его нельзя —
     иначе день откроется пустым и клиент зациклится на его догрузке. */
  const preserved = new Set(
    [...html.matchAll(/data-lazy-day="([^"]+)"/giu)]
      .map((match) => match[1])
      .filter((date) => !Object.hasOwn(days, date)),
  );
  if (!virtualComplete && virtualDates.length) {
    // Older unbound turns may have no virtual index row. Include their IDs
    // from the old shallow day before replacing it. Keep moved turns intact.
    const retained = new Set(Object.keys(turns));
    const lazyIds = day => day.matchAll(/data-lazy-turn-id="([^"]+)"/gu);
    for (const day of Object.values(days)) {
      for (const match of lazyIds(day)) retained.add(match[1]);
    }
    const dates = JSON.stringify(virtualDates);
    if (preserved.size) {
      const readDay = database.prepare("SELECT html FROM journal_days WHERE date = ?");
      const drop = database.prepare("DELETE FROM journal_turns WHERE id = ?");
      for (const date of virtualDates) {
        for (const match of lazyIds(readDay.get(date)?.html ?? "")) {
          if (!retained.has(match[1])) drop.run(match[1]);
        }
      }
      database.prepare(`DELETE FROM journal_turns WHERE id IN (
        SELECT turn_ref FROM journal_turn_index WHERE date IN (SELECT value FROM json_each(?)))
        AND id NOT IN (SELECT value FROM json_each(?))`).run(dates, JSON.stringify([...retained]));
    } else {
      database.prepare("DELETE FROM journal_turns WHERE id NOT IN (SELECT value FROM json_each(?))")
        .run(JSON.stringify([...retained]));
    }
    database.prepare(`DELETE FROM journal_turn_index WHERE date IN (SELECT value FROM json_each(?))
      AND turn_ref NOT IN (SELECT value FROM json_each(?))`)
      .run(dates, JSON.stringify(entries.map(entry => entry.turnRef)));
  }
  if (preserved.size) {
    const keep = [...preserved].map(() => "?").join(", ");
    database.prepare(`DELETE FROM journal_days WHERE date NOT IN (${keep})`).run(...preserved);
  } else {
    database.prepare("DELETE FROM journal_days WHERE date NOT IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(Object.keys(days)));
    if (virtualComplete || !virtualDates.length) {
      database.prepare("DELETE FROM journal_turns WHERE id NOT IN (SELECT value FROM json_each(?))")
        .run(JSON.stringify(Object.keys(turns)));
    }
  }
  const insertDay = database.prepare(
    `INSERT INTO journal_days (date, html) VALUES (?, ?) ON CONFLICT(date) DO UPDATE SET html = excluded.html
     WHERE html IS NOT excluded.html`,
  );
  for (const [date, dayHtml] of Object.entries(days)) insertDay.run(date, dayHtml);
  const insertTurn = database.prepare(
    `INSERT INTO journal_turns (id, html) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET html = excluded.html
     WHERE html IS NOT excluded.html`,
  );
  for (const [id, turnHtml] of Object.entries(turns)) insertTurn.run(id, turnHtml);
  upsertVirtualEntries(database, entries, { replaceAll: virtualComplete });
  const resolvedVersion = String(version || projectionVersion(payload));
  database.prepare(`
    INSERT INTO journal_meta (id, schema_version, source_version, updated_at, html, summary_json)
    VALUES (1, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      schema_version = excluded.schema_version,
      source_version = excluded.source_version,
      updated_at = excluded.updated_at,
      html = excluded.html,
      summary_json = excluded.summary_json
  `).run(
    SCHEMA_VERSION,
    resolvedVersion,
    String(updatedAt),
    String(payload.html ?? ""),
    JSON.stringify(summary),
  );
  if (accountUsageProjectionVersion != null) {
    writeStoreMetadataValue(
      database,
      ACCOUNT_USAGE_PROJECTION_VERSION_KEY,
      accountUsageProjectionVersion,
    );
  }
  return resolvedVersion;
}

function insertRecordStatement(database) {
  const insert = journalRecordStatement(database, `
    INSERT INTO journal_records
      (provider, thread_id, turn_id, project_root, task_thread_id, completed_at_ms, observed_at_ms,
       changed_revision, record_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider, thread_id, turn_id) DO UPDATE SET
      project_root = excluded.project_root,
      task_thread_id = excluded.task_thread_id,
      completed_at_ms = excluded.completed_at_ms,
      observed_at_ms = excluded.observed_at_ms,
      changed_revision = excluded.changed_revision,
      record_json = excluded.record_json
  `);
  const { save: writeHistory } = journalUsageHistoryWriter(database, ledgerVersion(database));
  return (row, changedRevision) => {
    const result = insert.run(
      row.provider, row.threadId, row.turnId, row.projectRoot, row.taskThreadId,
      row.completedAtMs, row.observedAtMs, changedRevision, row.json,
    );
    writeHistory(row.provider, row.threadId, row.turnId, row.record);
    return result;
  };
}

async function readStableLegacyLedger(target) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const beforeIdentity = await legacyFilesIdentity(target);
    const loaded = await readJsonWithBackup(target, { backupFile: `${target}.bak` });
    const delta = await applyLedgerDelta(loaded.value ?? {}, `${target}.delta.jsonl`);
    const afterIdentity = await legacyFilesIdentity(target);
    if (beforeIdentity !== afterIdentity) continue;
    if (!loaded.value && !delta.applied) {
      return {
        missing: true,
        sourceIdentity: afterIdentity,
        loaded,
        delta,
        rows: [],
        skipped: 0,
        fingerprint: "",
      };
    }
    const entries = Object.entries(delta.value?.turns ?? {})
      .map(([key, record]) => [key, recordRow(record, key, { legacyFallback: true })])
      .filter(([, row]) => Boolean(row))
      .sort(([left], [right]) => left.localeCompare(right));
    const rows = entries.map(([, row]) => row);
    const skipped = Object.keys(delta.value?.turns ?? {}).length - rows.length;
    const fingerprint = sha256(entries.map(([key, row]) => `${key}\n${row.json}`).join("\n"));
    return {
      missing: false,
      sourceIdentity: afterIdentity,
      loaded,
      delta,
      rows,
      skipped,
      fingerprint,
    };
  }
  throw new Error(`Legacy journal changed repeatedly while importing: ${target}`);
}

const JOURNAL_ACCOUNTING_ORDER = "provider, thread_id, turn_id";

// REPLACE may silently remove another identity with recursive triggers off.
// Only the canonical primary key of a WITHOUT ROWID table can conflict.
function supportsAccountingRevisionRange(database) {
  const table = database.prepare(`SELECT wr FROM pragma_table_list('journal_records')
    WHERE schema = 'main'`).get();
  if (table?.wr !== 1 || database.prepare("PRAGMA encoding").get().encoding !== "UTF-8") return false;
  const unique = database.prepare(`SELECT name, origin FROM pragma_index_list('journal_records', 'main')
    WHERE "unique"`).all();
  if (unique.length !== 1 || unique[0].origin !== "pk") return false;
  const key = database.prepare(`SELECT name, coll FROM pragma_index_xinfo(?, 'main')
    WHERE key ORDER BY seqno`).all(unique[0].name);
  const identity = ["provider", "thread_id", "turn_id"];
  if (key.length !== identity.length || !key.every(({ name, coll }, i) => name === identity[i] && coll === "BINARY")) {
    return false;
  }
  // The column can declare a different collation from the primary key. Use
  // the existing ORDER BY and require SQLite to prove the PK scan supplies it.
  const primary = unique[0].name.replaceAll('"', '""');
  const plan = database.prepare(`EXPLAIN QUERY PLAN SELECT provider, thread_id, turn_id
    FROM main.journal_records INDEXED BY "${primary}" ORDER BY ${JOURNAL_ACCOUNTING_ORDER}`).all();
  return plan.length === 1 && plan[0].detail === "SCAN main.journal_records";
}

// Inserts arrive in SQLite BINARY order. Find their positions in the stable
// UTF-8 key array, then copy that array once, even for a batch of new records.
function mergeAccountingOrder(existing, inserted) {
  if (!inserted.length) return existing;
  const ordered = [];
  let copied = 0;
  for (const key of inserted) {
    const bytes = Buffer.from(key);
    let low = copied;
    let high = existing.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (Buffer.compare(Buffer.from(existing[middle]), bytes) < 0) low = middle + 1;
      else high = middle;
    }
    while (copied < low) ordered.push(existing[copied++]);
    ordered.push(key);
  }
  while (copied < existing.length) ordered.push(existing[copied++]);
  return ordered;
}

export class JournalDatabase {
  #database = null;
  #projectionAccounting = null;
  #file;
  #opening = null;
  #listeners = new Set();
  #subscribers = new Set();
  #subscriptionTimer = null;
  #observedRevision = null;
  #pollingRevision = false;
  #turnPageSnapshotHook;
  #readOnly;

  constructor(file, { turnPageSnapshotHook = null, readOnly = false } = {}) {
    this.#file = path.resolve(file);
    this.#readOnly = readOnly === true;
    this.#turnPageSnapshotHook = typeof turnPageSnapshotHook === "function"
      ? turnPageSnapshotHook
      : null;
  }

  async #open() {
    if (this.#database) return this.#database;
    if (this.#opening) return this.#opening;
    this.#opening = (async () => {
      if (!this.#readOnly) await mkdir(path.dirname(this.#file), { recursive: true });
      let database;
      try {
        database = new DatabaseSync(this.#file, { readOnly: this.#readOnly });
        if (this.#readOnly) database.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 0");
        else configure(database);
      } catch (error) {
        database?.close();
        throw error;
      }
      this.#database = database;
      return database;
    })();
    try {
      return await this.#opening;
    } finally {
      this.#opening = null;
    }
  }

  #changed(change) {
    if (Number.isFinite(Number(change?.revision))) {
      this.#observedRevision = Number(change.revision);
    }
    for (const listener of new Set([...this.#listeners, ...this.#subscribers])) {
      try {
        listener(change);
      } catch {
        // A consumer notification must not roll back an already committed write.
      }
    }
  }

  onChange(listener) {
    if (typeof listener !== "function") throw new TypeError("Journal change listener must be a function");
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async #pollRevision() {
    if (this.#pollingRevision || !this.#subscribers.size) return;
    this.#pollingRevision = true;
    try {
      const revision = await this.currentRevision();
      const initial = this.#observedRevision === null;
      if (initial || revision !== this.#observedRevision) {
        this.#observedRevision = revision;
        for (const listener of this.#subscribers) {
          try {
            listener({ type: "revision", revision, initial });
          } catch {
            // Subscribers are isolated from the polling loop.
          }
        }
      }
    } finally {
      this.#pollingRevision = false;
    }
  }

  subscribe(listener, { pollMs = 500 } = {}) {
    if (typeof listener !== "function") throw new TypeError("Journal subscriber must be a function");
    this.#subscribers.add(listener);
    if (!this.#subscriptionTimer) {
      this.#subscriptionTimer = setInterval(
        () => void this.#pollRevision().catch(() => {}),
        Math.max(100, Number(pollMs) || 500),
      );
      this.#subscriptionTimer.unref?.();
    }
    void this.#pollRevision().catch(() => {});
    return () => {
      this.#subscribers.delete(listener);
      if (!this.#subscribers.size) {
        clearInterval(this.#subscriptionTimer);
        this.#subscriptionTimer = null;
        this.#observedRevision = null;
      }
    };
  }

  async currentRevision() {
    return revisionOf(await this.#open());
  }

  async hasPendingProjection() {
    const database = await this.#open();
    return Boolean(database.prepare("SELECT 1 FROM journal_projection_dirty LIMIT 1").get());
  }

  // One SQLite snapshot fences all inputs after the asynchronous Workspace
  // callbacks. Facts or version-marker writes need not advance journal revision.
  async projectionReuseFence({ revision, factsRevision, factsGeneration,
    pricingProjectionVersion }) {
    const database = await this.#open();
    database.exec("BEGIN");
    try {
      const matches = revisionOf(database) === revision
        && String(database.prepare("SELECT value FROM usage_sync_meta WHERE key = 'facts_revision'").get()?.value ?? "") === factsRevision
        && String(database.prepare("SELECT value FROM usage_sync_meta WHERE key = 'local_store_generation'").get()?.value ?? "") === factsGeneration
        && storeMetadataValue(database, "pricing_projection_version") === pricingProjectionVersion
        && !database.prepare("SELECT 1 FROM journal_projection_dirty LIMIT 1").get();
      database.exec("COMMIT");
      return matches;
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    }
  }

  async ledgerStatus() {
    const database = await this.#open();
    return {
      revision: revisionOf(database),
      version: Math.max(0, Number(database.prepare(
        "SELECT value FROM journal_store_meta WHERE key = 'ledger_version'",
      ).get()?.value) || 0),
      records: Math.max(0, Number(database.prepare(
        "SELECT COUNT(*) AS count FROM journal_records",
      ).get()?.count) || 0),
    };
  }

  async loadLedger() {
    const database = await this.#open();
    const turns = readLedgerRecords(database.prepare(`
      SELECT provider, thread_id, turn_id, record_json
      FROM journal_records ORDER BY provider, thread_id, turn_id
    `).iterate());
    return { version: ledgerVersion(database), turns };
  }

  async loadProjectionTurns({ expectedRevision, selectProjectRoot, measurements }) {
    const database = await this.#open();
    database.exec("BEGIN");
    try {
      const revision = revisionOf(database);
      if (revision !== expectedRevision) {
        database.exec("COMMIT");
        return { conflict: true, revision };
      }

      const started = performance.now();
      const roots = selectProjectRoot && database.prepare(
        "SELECT DISTINCT project_root FROM journal_records",
      ).all().map(row => row.project_root).filter(selectProjectRoot);
      const order = "ORDER BY provider, thread_id, turn_id";
      const select = "SELECT provider, thread_id, turn_id, record_json FROM journal_records";
      const rows = roots
        ? database.prepare(`${select} WHERE project_root IN (SELECT value FROM json_each(?)) ${order}`)
          .iterate(JSON.stringify(roots))
        : database.prepare(`${select} ${order}`).iterate();
      const turns = {};
      let decodeMs = 0;
      let rowCount = 0;
      try {
        for (const row of rows) {
          rowCount += 1;
          const decoding = performance.now();
          const record = parseLedgerRecord(row);
          if (record) turns[ledgerKey(record)] = record;
          decodeMs += performance.now() - decoding;
        }
      } finally {
        measurements.fullTurnRowsRead = rowCount;
        measurements.fullTurnDecodeMs = decodeMs;
        measurements.fullTurnSqlMs = performance.now() - started - decodeMs;
      }
      database.exec("COMMIT");
      return { revision, turns };
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    }
  }

  async prepareUsageHistoryRead() {
    await this.#open();
  }

  #usageHistoryMigrationConflict = false;

  async migrateUsageHistoryBatch(batchSize = 12) {
    const database = await this.#open();
    const dataVersion = database.prepare("PRAGMA data_version");
    const snapshot = dataVersion.get().data_version;
    // Normally read and parse large bodies without a write lock. After a
    // concurrent commit, advance a single row under the lock so continuous
    // writes to the same database cannot starve migration.
    const serializeOne = this.#usageHistoryMigrationConflict;
    database.exec(serializeOne ? "BEGIN IMMEDIATE" : "BEGIN");
    let lockedAt = serializeOne ? performance.now() : null;
    try {
      const readAt = performance.now();
      const version = ledgerVersion(database);
      const batch = stageJournalUsageHistoryBatch(database, version, parseLedgerRecord, serializeOne ? 1 : batchSize);
      const readMs = performance.now() - readAt;
      const payloadReads = batch?.payloadReads ?? 0;
      if (batch && !serializeOne) {
        database.exec("COMMIT");
        database.exec("BEGIN IMMEDIATE");
        lockedAt = performance.now();
        if (dataVersion.get().data_version !== snapshot) {
          database.exec("ROLLBACK");
          this.#usageHistoryMigrationConflict = true;
          return { complete: false, conflict: true, payloadReads, readMs, transactionMs: performance.now() - lockedAt };
        }
      }
      const complete = !batch || saveJournalUsageHistoryBatch(database, version, batch);
      database.exec("COMMIT");
      this.#usageHistoryMigrationConflict = false;
      return { complete, payloadReads, readMs, transactionMs: lockedAt === null ? 0 : performance.now() - lockedAt };
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    }
  }

  #usageHistoryAccounting = null;

  async loadUsageHistory({ fromMs, toMs, columns = null, readFacts, projectRecord, projectScope = "", measurements }) {
    const openingAt = performance.now();
    let database;
    try { database = await this.#open(); }
    finally { measurements.journalOpenMs = performance.now() - openingAt; }
    database.exec("BEGIN");
    try {
      const useColumns = Boolean(columns && journalUsageHistoryReady(database));
      measurements.indexedHistory = Number(useColumns);
      const factsAt = performance.now();
      let facts;
      try { facts = readFacts(database, useColumns); }
      finally { measurements.factsReadMs = performance.now() - factsAt; }
      const ledgerAt = performance.now();
      try {
        measurements.ledgerPayloadReads = 0;
        measurements.duplicateRecordCount = 0;
        measurements.normalizeMs = 0;
        measurements.invalidRecordCount = 0;
        if (useColumns) {
          const { sql, args } = journalUsageHistoryQuery({ fromMs, ...columns });
          const query = database.prepare(sql);
          // Preserve SQLite integers outside the safe-number range until
          // reconstruction converts them back to the original JS counters.
          query.setReadBigInts(true);
          const turns = {};
          let rows = 0;
          for (const row of query.iterate(...args)) {
            const record = usageHistoryRecord(row);
            turns[ledgerKey(record)] = record;
            rows += 1;
          }
          measurements.historyColumnRows = rows;
          database.exec("COMMIT");
          this.#usageHistoryAccounting = null;
          return { turns, duplicates: {}, facts };
        }
        // An upgrade can serve history while its checkpoint is incomplete.
        // A snapshot with a complete scan and an empty dirty queue skips this path.
        // Start/middle accounting may use an earlier point than completion.
        // A missing indexed date is kept for the canonical parser and undated totals.
        const dated = toMs === null ? "completed_at_ms >= ?" : "completed_at_ms BETWEEN ? AND ?";
        const bounds = fromMs === null ? [] : toMs === null ? [fromMs] : [fromMs, toMs];
        const all = `
          SELECT provider, thread_id, turn_id, ${USAGE_RECORD_JSON} AS record_json
          FROM journal_records`;
        const point = database.prepare(`${all} WHERE provider = ? AND thread_id = ? AND turn_id = ?`);
        const keys = fromMs === null ? null : database.prepare(`
          SELECT provider, thread_id, turn_id FROM journal_records INDEXED BY journal_records_completed_idx
          WHERE ${dated}
          UNION ALL
          SELECT provider, thread_id, turn_id FROM journal_records INDEXED BY journal_records_completed_idx
          WHERE completed_at_ms IS NULL
          ORDER BY provider, thread_id, turn_id
        `).iterate(...bounds);
        const version = ledgerVersion(database);
        const revision = revisionOf(database);
        const retain = keys && projectRecord;
        const dataVersion = retain ? database.prepare("PRAGMA data_version").get().data_version : null;
        const previous = this.#usageHistoryAccounting;
        // Historical account repair advances the ledger revision even when it
        // leaves individual row revisions alone. Reuse only the exact snapshot.
        const reusable = retain && previous?.scope === projectScope && previous.version === version
          && previous.revision === revision && previous.dataVersion === dataVersion ? previous.records : null;
        const retained = new Map();
        const projectInto = (target, key, getRow) => {
          let entry = reusable?.get(key);
          if (!entry) {
            measurements.ledgerPayloadReads += 1;
            const parsed = parseLedgerRecord(getRow());
            const normalizeAt = performance.now();
            const record = parsed && projectRecord ? projectRecord(parsed, version) : parsed;
            measurements.normalizeMs += performance.now() - normalizeAt;
            entry = { record, invalid: Boolean(parsed && !record) };
          }
          if (retain) retained.set(key, entry);
          if (entry.record) target[ledgerKey(entry.record)] = entry.record;
          if (entry.invalid) measurements.invalidRecordCount += 1;
        };
        const turns = {};
        const duplicates = {};
        // Sort covering-index keys before fetching bodies. Sorting the JSON
        // would materialize it in SQLite's sorter.
        const selected = keys ?? database.prepare(`${all} ORDER BY provider, thread_id, turn_id`).iterate();
        for (const row of selected) {
          const identity = { provider: row.provider, threadId: row.thread_id, turnId: row.turn_id };
          projectInto(turns, ledgerKey(identity), () => keys
            ? point.get(identity.provider, identity.threadId, identity.turnId) : row);
        }
        const remoteIds = new Set(facts.flatMap(fact => fact.type === "turn" ? [fact.eventId] : []));
        if (keys && remoteIds.size) {
          // A copy on a different device can carry a different completion time.
          // Read omitted keys from the covering index and open JSON only for matches.
          const omitted = database.prepare(`
            SELECT provider, thread_id, turn_id FROM journal_records
            INDEXED BY journal_records_completed_idx WHERE NOT (${dated})
          `);
          for (const { provider, thread_id: threadId, turn_id: turnId } of omitted.iterate(...bounds)) {
            const identity = { provider, threadId, turnId };
            if (!remoteIds.has(usageTurnFactId(identity))) continue;
            measurements.duplicateRecordCount += 1;
            projectInto(duplicates, ledgerKey(identity), () => point.get(provider, threadId, turnId));
          }
        }
        database.exec("COMMIT");
        if (retain) this.#usageHistoryAccounting = { scope: projectScope, version, revision, dataVersion, records: retained };
        return { turns, duplicates, facts };
      } finally {
        measurements.ledgerReadMs = Math.max(0, performance.now() - ledgerAt - (measurements.normalizeMs ?? 0));
      }
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    }
  }

  // Snapshot the dirty dates and scalar accounting input together. Retained
  // content is read for dirty dates and accounting cache misses, never on each
  // warm projection for all retained records.
  async projectionInput({
    full = false, scope = null, accountingScope = scope, deferFullTurns = false, selectRecord = () => true,
    accountingProjector = record => record, compactAccountingProjector = null, expectedRevision = null,
    publishedDay = null,
  } = {}) {
    const database = await this.#open();
    database.exec("BEGIN");
    try {
      const revision = revisionOf(database);
      const source = JSON.parse(storeMetadataValue(database, "journal_projection_source") || "null");
      if (expectedRevision != null && revision !== expectedRevision) {
        database.exec("COMMIT");
        return { conflict: true, revision, source };
      }
      const index = database.prepare("SELECT source_version FROM journal_meta WHERE id = 1").get();
      const current = index ? { version: String(index.source_version ?? "") } : null;
      full ||= scope !== null && (source?.incrementalVersion !== 1 || source?.scope !== scope);
      const dirtyDates = new Set();
      for (const row of database.prepare("SELECT completed_at_ms FROM journal_projection_dirty").all()) {
        const date = new Date(row.completed_at_ms);
        if (Number.isFinite(date.getTime())) dirtyDates.add(date.toLocaleDateString("ru-RU"));
      }
      const turns = {};
      let reusedTurnCount = 0;
      const insert = (row, target) => {
        try {
          const record = normalizedRecord(JSON.parse(row.record_json), ledgerKey({
            provider: row.provider, threadId: row.thread_id, turnId: row.turn_id,
          }));
          if (record) target[ledgerKey(record)] = record;
        } catch { /* Invalid source bytes remain available for repair. */ }
      };
      const reset = storeMetadataValue(database, "journal_accounting_reset");
      const prior = this.#projectionAccounting;
      const schemaVersion = database.prepare("PRAGMA main.schema_version").get().schema_version;
      const sameSchema = prior?.schemaVersion === schemaVersion;
      const supportsDelta = sameSchema ? prior.supportsDelta : supportsAccountingRevisionRange(database);
      const sameAccounting = sameSchema && Boolean(reset) && prior.reset === reset
        && prior.scope === accountingScope && prior.revision <= revision;
      const reuseAccounting = sameAccounting && prior.revision === revision;
      const readDelta = sameAccounting && !reuseAccounting && supportsDelta;
      const accountingBulkRead = !reuseAccounting && !readDelta;
      const records = sameAccounting && !accountingBulkRead ? prior.records : new Map();
      const updates = accountingBulkRead ? records : new Map();
      const inserted = [];
      let accountingRecordsRead = 0;
      const accountingPointReads = 0;
      let accountingCompactRows = 0;
      const compact = accountingBulkRead && !full && compactAccountingProjector
        && supportsDelta && ledgerVersion(database) === LEDGER_VERSION && journalProjectionAccountingRows(database);
      if (compact) {
        for (const row of compact) {
          const key = ledgerKey({ provider: row.provider, threadId: row.thread_id, turnId: row.turn_id });
          const record = usageHistoryRecord(row);
          if (ledgerKey(record) !== key) continue;
          inserted.push(key);
          updates.set(key, compactAccountingProjector(record, JSON.parse(row.projection_account_json)));
          accountingCompactRows += 1;
        }
        accountingRecordsRead = accountingCompactRows;
      } else if (!reuseAccounting) {
        const rows = readDelta
          ? database.prepare(`SELECT provider, thread_id, turn_id, record_json
            FROM journal_records INDEXED BY journal_records_changed_idx
            WHERE changed_revision > ? AND changed_revision <= ?
            ORDER BY ${JOURNAL_ACCOUNTING_ORDER}`).iterate(prior.revision, revision)
          : database.prepare(`SELECT provider, thread_id, turn_id, record_json FROM journal_records
            ORDER BY ${JOURNAL_ACCOUNTING_ORDER}`).iterate();
        for (const row of rows) {
          const key = ledgerKey({ provider: row.provider, threadId: row.thread_id, turnId: row.turn_id });
          const parsed = {};
          insert(row, parsed);
          if (!records.has(key)) inserted.push(key);
          updates.set(key, parsed[key] ? accountingProjector(parsed[key]) : null);
          accountingRecordsRead += 1;
          if (full && accountingBulkRead && parsed[key]) turns[key] = parsed[key];
        }
      }
      const order = accountingBulkRead ? inserted : mergeAccountingOrder(prior.order, inserted);
      const accounting = {};
      for (const key of order) {
        const record = readDelta && updates.has(key) ? updates.get(key) : records.get(key);
        if (record) accounting[key] = record;
      }
      const dates = [...new Set(Object.values(accounting).filter(selectRecord).map(record => {
        const value = new Date(String(record.completedAt ?? ''));
        return Number.isFinite(value.getTime()) ? value.toLocaleDateString("ru-RU") : null;
      }).filter(Boolean))].sort((a, b) => {
        const time = date => { const [d, m, y] = date.split('.').map(Number); return Date.UTC(y,m-1,d); };
        return time(b)-time(a);
      });
      const today = new Date().toLocaleDateString("ru-RU");
      const openDate = dates.includes(today) ? today : dates[0] ?? '';
      if (source?.openDate !== openDate) {
        if (source?.openDate) dirtyDates.add(source.openDate);
        if (openDate) dirtyDates.add(openDate);
      }
      const fullTurnsDeferred = full && !accountingBulkRead && deferFullTurns;
      if (full && !accountingBulkRead && !fullTurnsDeferred) {
        for (const row of database.prepare("SELECT * FROM journal_records ORDER BY provider, thread_id, turn_id").iterate()) insert(row, turns);
      } else if (!full) {
        const readDay = database.prepare(`SELECT * FROM journal_records
          WHERE completed_at_ms >= ? AND completed_at_ms < ? ORDER BY provider, thread_id, turn_id`);
        for (const date of dirtyDates) {
          const [day, month, year] = date.split(".").map(Number);
          const bounds = [new Date(year, month - 1, day).getTime(), new Date(year, month - 1, day + 1).getTime()];
          if (!readDelta || publishedDay?.revision !== prior.revision || publishedDay.date !== date
            || publishedDay.version !== current?.version) {
            for (const row of readDay.iterate(...bounds)) insert(row, turns);
            continue;
          }
          // The completed-time index covers the primary key. Seek a body only
          // when its ledger input changed or no published fragment is available.
          const keys = database.prepare(`SELECT provider, thread_id, turn_id FROM journal_records
            INDEXED BY journal_records_completed_idx WHERE completed_at_ms >= ? AND completed_at_ms < ?
            ORDER BY provider, thread_id, turn_id`);
          const read = database.prepare(`SELECT record_json FROM journal_records
            WHERE provider=? AND thread_id=? AND turn_id=?`);
          const parents = new Set([...updates.values()].map(row => row?.parentThreadId).filter(Boolean));
          for (const row of keys.iterate(...bounds)) {
            const key = ledgerKey({ provider: row.provider, threadId: row.thread_id, turnId: row.turn_id });
            const header = publishedDay.leaves.get(key);
            if (header && !updates.has(key) && !parents.has(row.thread_id)) {
              turns[key] = header;
              reusedTurnCount++;
            } else {
              insert({ ...row, ...read.get(row.provider, row.thread_id, row.turn_id) }, turns);
            }
          }
        }
      }
      database.exec("COMMIT");
      if (readDelta) {
        for (const [key, record] of updates) records.set(key, record);
      }
      this.#projectionAccounting = { records, order, scope: accountingScope, revision, reset, schemaVersion, supportsDelta };
      return { revision, dirtyDates: [...dirtyDates], reusedTurnCount, turns: fullTurnsDeferred ? null : turns, accounting, accountingRecordsRead,
        accountingPointReads, accountingBulkRead, accountingIdentityScans: Number(accountingBulkRead),
        accountingDeltaReads: Number(readDelta), accountingCompactRows, source, current, full, openDate };
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  async getRecord({ provider = "codex", threadId, turnId } = {}) {
    const identity = normalizedIdentity({ provider, threadId, turnId });
    if (!identity) return null;
    const row = (await this.#open()).prepare(`
      SELECT record_json FROM journal_records
      WHERE provider = ? AND thread_id = ? AND turn_id = ?
    `).get(identity.provider, identity.threadId, identity.turnId);
    if (!row) return null;
    try {
      return normalizedRecord(JSON.parse(row.record_json), ledgerKey(identity));
    } catch {
      return null;
    }
  }

  async recordedProjectRoots() {
    const database = await this.#open();
    database.exec("BEGIN");
    try {
      const revision = revisionOf(database);
      // Seek between distinct keys without scanning or decoding turn rows.
      const roots = database.prepare(`
        WITH RECURSIVE roots(project_root) AS (
          SELECT min(project_root) FROM journal_records WHERE project_root > ''
          UNION ALL
          SELECT (SELECT min(j.project_root) FROM journal_records j
            WHERE j.project_root > roots.project_root)
          FROM roots WHERE project_root IS NOT NULL
        )
        SELECT project_root FROM roots WHERE project_root IS NOT NULL
      `).all().map(row => row.project_root);
      database.exec("COMMIT");
      return { roots, revision };
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  async turnProjectionStatus({ provider = "codex", threadId, turnId } = {}) {
    const identity = normalizedIdentity({ provider, threadId, turnId });
    if (!identity) return { record: null, recordRevision: null, indexed: false, usageFact: false, projectionSource: null };
    const database = await this.#open();
    database.exec("BEGIN");
    try {
      const row = database.prepare(`
        SELECT record_json, changed_revision FROM journal_records
        WHERE provider = ? AND thread_id = ? AND turn_id = ?
      `).get(identity.provider, identity.threadId, identity.turnId);
      let record = null;
      try {
        record = row ? normalizedRecord(JSON.parse(row.record_json), ledgerKey(identity)) : null;
      } catch {}
      const indexRow = database.prepare(`
        SELECT turn_ref AS turnRef, completed_at_ms AS completedAtMs
        FROM journal_turn_index
        WHERE provider = ? AND thread_id = ? AND turn_id = ?
        ORDER BY completed_at_ms DESC, turn_ref LIMIT 1
      `).get(identity.provider, identity.threadId, identity.turnId);
      const usageRow = tableExists(database, "usage_sync_events") ? database.prepare(`
        SELECT * FROM usage_sync_events WHERE event_id = ? LIMIT 1
      `).get(usageTurnFactId(identity)) : null;
      let limitSamples = [];
      try { limitSamples = JSON.parse(usageRow?.limit_samples_json ?? "[]"); } catch {}
      const usageFact = usageRow ? {
        schemaVersion: Number(usageRow.schema_version ?? 1),
        type: "turn",
        eventId: usageRow.event_id,
        deviceId: usageRow.device_id,
        source: usageRow.source,
        provider: usageRow.provider,
        threadKey: usageRow.thread_key,
        taskKey: usageRow.task_key,
        completedAt: usageRow.completed_at,
        startedAt: usageRow.started_at,
        runtimeHomeId: usageRow.runtime_home_id,
        limitSamples,
        estimatedCredits: Number(usageRow.estimated_credits) || 0,
        estimateKind: usageRow.estimate_kind,
        imageGenerationCount: Number(usageRow.image_generation_count) || 0,
        usage: {
          inputTokens: Number(usageRow.input_tokens) || 0,
          cachedInputTokens: Number(usageRow.cached_input_tokens) || 0,
          cacheWriteInputTokens: Number(usageRow.cache_write_input_tokens) || 0,
          longContextInputTokens: Number(usageRow.long_context_input_tokens) || 0,
          longContextCachedInputTokens: Number(usageRow.long_context_cached_input_tokens) || 0,
          longContextCacheWriteInputTokens:
            Number(usageRow.long_context_cache_write_input_tokens) || 0,
          outputTokens: Number(usageRow.output_tokens) || 0,
          longContextOutputTokens: Number(usageRow.long_context_output_tokens) || 0,
          reasoningOutputTokens: Number(usageRow.reasoning_output_tokens) || 0,
          longContextReasoningOutputTokens:
            Number(usageRow.long_context_reasoning_output_tokens) || 0,
          totalTokens: Number(usageRow.total_tokens) || 0,
          ...(typeof usageRow.measured_token_fields === "string"
            ? { measuredTokenFields: usageRow.measured_token_fields } : {}),
        },
        usageReported: Number(usageRow.usage_reported) !== 0,
        model: usageRow.model,
        serviceTier: usageRow.service_tier,
        deviceLabel: usageRow.device_label,
        observedAt: usageRow.observed_at,
      } : null;
      const sourceValue = database.prepare(
        "SELECT value FROM journal_store_meta WHERE key = 'journal_projection_source'",
      ).get()?.value;
      let projectionSource = null;
      try { projectionSource = sourceValue ? JSON.parse(sourceValue) : null; } catch {}
      database.exec("COMMIT");
      return {
        record,
        recordRevision: row ? Number(row.changed_revision) : null,
        indexed: Boolean(indexRow),
        index: indexRow ? { ...indexRow, completedAtMs: Number(indexRow.completedAtMs) } : null,
        usageFact,
        projectionSource,
      };
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  async threadRecords(identities = [], { limit = 20 } = {}) {
    const requested = (Array.isArray(identities) ? identities : [])
      .map((value) => normalizedIdentity({ ...value, turnId: value?.turnId || "_" }))
      .filter(Boolean)
      .slice(0, 100);
    if (!requested.length) return [];
    const boundedLimit = Math.max(1, Math.min(50, Number(limit) || 20));
    const clauses = requested.map(() => "(provider = ? AND thread_id = ?)").join(" OR ");
    const parameters = requested.flatMap((value) => [value.provider, value.threadId]);
    const rows = (await this.#open()).prepare(`
      WITH recent AS MATERIALIZED (
        SELECT provider, thread_id, turn_id, completed_at_ms
        FROM journal_records
        WHERE ${clauses}
        ORDER BY completed_at_ms DESC LIMIT ?
      )
      SELECT recent.provider, recent.thread_id, recent.turn_id, record.record_json FROM recent
      CROSS JOIN journal_records AS record
      WHERE record.provider = recent.provider AND record.thread_id = recent.thread_id AND record.turn_id = recent.turn_id
      ORDER BY recent.completed_at_ms DESC
    `).all(...parameters, boundedLimit);
    return rows.map((row) => {
      try {
        return normalizedRecord(JSON.parse(row.record_json), ledgerKey({
          provider: row.provider,
          threadId: row.thread_id,
          turnId: row.turn_id,
        }));
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  async replaceLedger(ledger, { expectedRevision = null } = {}) {
    const database = await this.#open();
    const rows = Object.entries(ledger?.turns ?? {})
      .map(([key, record]) => recordRow(record, key))
      .filter(Boolean);
    database.exec("BEGIN IMMEDIATE");
    let revision;
    try {
      const current = revisionOf(database);
      if (expectedRevision !== null && Number(expectedRevision) !== current) {
        throw new Error(`Journal revision conflict: expected ${expectedRevision}, found ${current}`);
      }
      database.exec("DELETE FROM journal_records");
      const nextRevision = current + 1;
      database.prepare(`
        INSERT INTO journal_store_meta (key, value) VALUES ('ledger_version', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(String(Number(ledger?.version) || LEDGER_VERSION));
      const insert = insertRecordStatement(database);
      for (const row of rows) insert(row, nextRevision);
      database.exec("UPDATE journal_usage_history_state SET complete = 1 WHERE id = 1 AND complete = 0");
      revision = advanceRevision(database);
      writeStoreMetadataValue(database, "journal_ingest_reset_revision", revision);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    const result = { replaced: rows.length, revision };
    this.#changed({ type: "ledger", ...result });
    return result;
  }

  async *metadataRecords({ provider }) {
    const database = await this.#open();
    for (const row of database.prepare(`
      SELECT provider, thread_id, turn_id,
        CASE WHEN json_valid(record_json) THEN json_remove(record_json, '$.diff') END AS record_json
      FROM journal_records WHERE provider = ? ORDER BY thread_id, turn_id
    `).iterate(provider)) {
      try {
        const record = normalizedRecord(JSON.parse(row.record_json), ledgerKey({
          provider: row.provider, threadId: row.thread_id, turnId: row.turn_id,
        }));
        if (record) yield record;
      } catch {
        // Preserve malformed persisted rows for explicit repair, as loadLedger does.
      }
    }
  }

  async changedRecordProjectRoots({ afterRevision = -1, throughRevision }) {
    return (await this.#open()).prepare(`
      SELECT DISTINCT project_root AS projectRoot FROM journal_records
      WHERE changed_revision > ? AND changed_revision <= ?
    `).all(afterRevision, throughRevision).map((row) => row.projectRoot);
  }

  async recordRevision({ provider, threadId, turnId }) {
    return (await this.#open()).prepare(`
      SELECT changed_revision FROM journal_records WHERE provider = ? AND thread_id = ? AND turn_id = ?
    `).get(provider, threadId, turnId)?.changed_revision ?? null;
  }

  async taskTitleMetadataForCatalog(titles) {
    if (!titles.length) return [];
    // JSON1 encodes lone surrogates differently from bound SQLite text.
    // Keep the original title paired with its point read for these identities.
    if (titles.some(({ provider, threadId }) => !provider.isWellFormed() || !threadId.isWellFormed())) return null;
    const database = await this.#open();
    const pairs = JSON.stringify(titles.map(({ provider, threadId }) => [provider, threadId]));
    const { matches } = database.prepare(`SELECT count(*) AS matches
      FROM json_each(?) AS requested
      CROSS JOIN journal_records AS r INDEXED BY journal_records_task_idx
      WHERE r.provider = json_extract(requested.value, '$[0]')
        AND r.task_thread_id = json_extract(requested.value, '$[1]')`).get(pairs);
    if (!matches) return [];
    // When the catalog covers at least half the ledger, one sequential scan
    // avoids a random primary-key seek for every large JSON record. Bound the
    // coverage check itself to twice the matched rows, using a compact index.
    const sparse = database.prepare(`SELECT 1 FROM journal_records INDEXED BY journal_records_task_idx
      LIMIT 1 OFFSET ?`).get(2 * matches);
    if (sparse) return null;
    // Unary + prevents the IN predicate from reintroducing task-index point seeks.
    return database.prepare(`SELECT provider, thread_id AS threadId, turn_id AS turnId,
        task_thread_id AS taskThreadId, project_root AS projectRoot, changed_revision AS changedRevision,
        CASE WHEN json_valid(record_json) THEN json_extract(record_json, '$.taskTitle') END AS taskTitle
        FROM journal_records NOT INDEXED
        WHERE (+provider, +task_thread_id) IN (
          SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
        )
        ORDER BY provider, thread_id, turn_id`).all(pairs);
  }

  async taskTitleMetadata({ provider, threadId }) {
    // Without an explicit task seek SQLite may choose the WITHOUT ROWID
    // provider prefix, rereading every provider record for each catalog title.
    return (await this.#open()).prepare(`
      SELECT provider, thread_id AS threadId, turn_id AS turnId,
        project_root AS projectRoot, changed_revision AS changedRevision,
        CASE WHEN json_valid(record_json) THEN json_extract(record_json, '$.taskTitle') END AS taskTitle
      FROM journal_records INDEXED BY journal_records_task_idx
      WHERE provider = ? AND task_thread_id = ?
    `).all(provider, threadId);
  }

  async taskTitleMetadataSince(afterRevision, throughRevision) {
    return (await this.#open()).prepare(`
      SELECT provider, thread_id AS threadId, turn_id AS turnId, task_thread_id AS taskThreadId,
        project_root AS projectRoot, changed_revision AS changedRevision,
        CASE WHEN json_valid(record_json) THEN json_extract(record_json, '$.taskTitle') END AS taskTitle
      FROM journal_records INDEXED BY journal_records_changed_idx
      WHERE changed_revision > ? AND changed_revision <= ?
    `).all(afterRevision, throughRevision);
  }

  async projectionSource() {
    const value = (await this.#open()).prepare(
      "SELECT value FROM journal_store_meta WHERE key = 'journal_projection_source'",
    ).get()?.value;
    return value ? JSON.parse(value) : null;
  }

  async upsertRecords(records, { expectedRevision = null, recordMutationTiming = null } = {}) {
    const timing = { operation: "journal-record-upsert", rows: 0, rowPreparationMs: 0, beginMs: 0,
      transactionMs: 0, lockAcquiredAtMs: null, lockReleasedAtMs: null, outcome: "preparation-refused" };
    const preparationStarted = performance.now();
    let transactionStarted = null;
    try {
      const values = Array.isArray(records)
        ? records.map((record) => ["", record])
        : Object.entries(records ?? {});
      const rows = values.map(([key, record]) => recordRow(record, key)).filter(Boolean);
      timing.rows = rows.length;
      timing.rowPreparationMs = performance.now() - preparationStarted;
      if (!rows.length) {
        timing.outcome = "unchanged";
        return { upserted: 0, revision: await this.currentRevision() };
      }
      const database = await this.#open();
      timing.outcome = "begin-refused";
      const beginStarted = performance.now();
      try { database.exec("BEGIN IMMEDIATE"); }
      finally { timing.beginMs = performance.now() - beginStarted; }
      transactionStarted = performance.now();
      timing.lockAcquiredAtMs = Date.now();
      let revision;
      try {
        const currentRevision = revisionOf(database);
        if (expectedRevision !== null && currentRevision !== Number(expectedRevision)) {
          const error = new Error("Journal records changed before the metadata update");
          error.code = "JOURNAL_REVISION_CONFLICT";
          throw error;
        }
        const nextRevision = currentRevision + 1;
        const insert = insertRecordStatement(database);
        for (const row of rows) insert(row, nextRevision);
        revision = advanceRevision(database);
        database.exec("COMMIT");
        timing.lockReleasedAtMs = Date.now();
        timing.outcome = "committed";
      } catch (error) {
        timing.outcome = "rollback-refused";
        database.exec("ROLLBACK");
        timing.lockReleasedAtMs = Date.now();
        timing.outcome = "rolled-back";
        throw error;
      } finally {
        timing.transactionMs = performance.now() - transactionStarted;
        transactionStarted = null;
      }
      const result = { upserted: rows.length, revision };
      this.#changed({ type: "ledger", ...result });
      return result;
    } finally {
      if (typeof recordMutationTiming === "function") {
        try { recordMutationTiming({ ...timing, finishedAtMs: Date.now() }); }
        catch { /* Measurement failure cannot change SQL results or errors. */ }
      }
    }
  }

  async deleteRecords(identities) {
    const values = (Array.isArray(identities) ? identities : [identities])
      .map((value) => normalizedIdentity(value, typeof value === "string" ? value : ""))
      .filter(Boolean);
    if (!values.length) return { deleted: 0, revision: await this.currentRevision() };
    const database = await this.#open();
    database.exec("BEGIN IMMEDIATE");
    let deleted = 0;
    let revision;
    try {
      const remove = database.prepare(`
        DELETE FROM journal_records WHERE provider = ? AND thread_id = ? AND turn_id = ?
      `);
      for (const value of values) {
        deleted += Number(remove.run(value.provider, value.threadId, value.turnId).changes) || 0;
      }
      revision = deleted ? advanceRevision(database) : revisionOf(database);
      if (deleted) writeStoreMetadataValue(database, "journal_ingest_reset_revision", revision);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    const result = { deleted, revision };
    if (deleted) this.#changed({ type: "ledger", ...result });
    return result;
  }

  async importLegacyLedger(ledgerFile) {
    const target = path.resolve(ledgerFile);
    const database = await this.#open();
    const sourceIdentity = await legacyFilesIdentity(target);
    const imported = database.prepare(
      "SELECT record_count, details_json FROM journal_imports WHERE key = ?",
    ).get(LEGACY_IMPORT_KEY);
    let importedDetails = {};
    try {
      importedDetails = JSON.parse(imported?.details_json ?? "{}");
    } catch {
      importedDetails = {};
    }
    if (imported && importedDetails.sourceIdentity === sourceIdentity) {
      return {
        imported: false,
        reason: "unchanged",
        records: Number(imported.record_count) || 0,
        invalid: 0,
        fingerprint: String(importedDetails.fingerprint ?? ""),
        revision: revisionOf(database),
      };
    }
    const snapshot = await readStableLegacyLedger(target);
    if (snapshot.missing) {
      return { imported: false, reason: "missing", records: 0, invalid: snapshot.delta.invalid };
    }
    database.exec("BEGIN IMMEDIATE");
    let revision;
    let upserted = 0;
    let deleted = 0;
    try {
      const nextRevision = revisionOf(database) + 1;
      const previous = database.prepare(
        "SELECT record_count, details_json FROM journal_imports WHERE key = ?",
      ).get(LEGACY_IMPORT_KEY);
      let previousDetails = {};
      try {
        previousDetails = JSON.parse(previous?.details_json ?? "{}");
      } catch {
        previousDetails = {};
      }
      if (previous && previousDetails.sourceIdentity === snapshot.sourceIdentity) {
        database.exec("COMMIT");
        return {
          imported: false,
          reason: "unchanged",
          records: Number(previous.record_count) || 0,
          invalid: snapshot.delta.invalid + snapshot.skipped,
          fingerprint: String(previousDetails.fingerprint ?? ""),
          revision: revisionOf(database),
        };
      }
      const nextKeys = new Set(snapshot.rows.map((row) => ledgerKey(row)));
      const remove = database.prepare(`
        DELETE FROM journal_records WHERE provider = ? AND thread_id = ? AND turn_id = ?
      `);
      for (const old of database.prepare(`
        SELECT provider, thread_id, turn_id FROM journal_import_records WHERE import_key = ?
      `).all(LEGACY_IMPORT_KEY)) {
        const identity = { provider: old.provider, threadId: old.thread_id, turnId: old.turn_id };
        if (nextKeys.has(ledgerKey(identity))) continue;
        deleted += Number(remove.run(identity.provider, identity.threadId, identity.turnId).changes) || 0;
      }
      database.prepare(`
        INSERT INTO journal_store_meta (key, value) VALUES ('ledger_version', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(String(Number(snapshot.delta.value?.version) || LEDGER_VERSION));
      const insert = insertRecordStatement(database);
      for (const row of snapshot.rows) upserted += Number(insert(row, nextRevision).changes) || 0;
      database.prepare("DELETE FROM journal_import_records WHERE import_key = ?")
        .run(LEGACY_IMPORT_KEY);
      const track = database.prepare(`
        INSERT INTO journal_import_records
          (import_key, provider, thread_id, turn_id, record_hash)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const row of snapshot.rows) {
        track.run(LEGACY_IMPORT_KEY, row.provider, row.threadId, row.turnId, sha256(row.json));
      }
      const importedAt = new Date().toISOString();
      database.prepare(`
        INSERT INTO journal_imports
          (key, imported_at, source, record_count, details_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          imported_at = excluded.imported_at,
          source = excluded.source,
          record_count = excluded.record_count,
          details_json = excluded.details_json
      `).run(LEGACY_IMPORT_KEY, importedAt, snapshot.loaded.source, snapshot.rows.length, JSON.stringify({
        sourceIdentity: snapshot.sourceIdentity,
        fingerprint: snapshot.fingerprint,
        sourceRecords: snapshot.rows.length,
        upserted,
        deleted,
        recovered: snapshot.loaded.recovered,
        deltaApplied: snapshot.delta.applied,
        invalid: snapshot.delta.invalid,
        skipped: snapshot.skipped,
      }));
      revision = advanceRevision(database);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    const result = {
      imported: true,
      records: snapshot.rows.length,
      upserted,
      deleted,
      invalid: snapshot.delta.invalid + snapshot.skipped,
      recovered: snapshot.loaded.recovered,
      deltaApplied: snapshot.delta.applied,
      fingerprint: snapshot.fingerprint,
      revision,
    };
    this.#changed({ type: "ledger-import", ...result });
    return result;
  }

  async verifyLegacyLedger(ledgerFile) {
    const target = path.resolve(ledgerFile);
    const snapshot = await readStableLegacyLedger(target);
    if (snapshot.missing) {
      return {
        verified: false,
        reason: "missing",
        sourceRecords: 0,
        databaseRecords: 0,
        missing: [],
        mismatched: [],
        extra: [],
      };
    }
    const database = await this.#open();
    const expected = new Map(snapshot.rows.map((row) => [ledgerKey(row), row.json]));
    const actual = new Map(database.prepare(`
      SELECT provider, thread_id, turn_id, record_json FROM journal_records
    `).all().map((row) => [ledgerKey({
      provider: row.provider,
      threadId: row.thread_id,
      turnId: row.turn_id,
    }), row.record_json]));
    const missing = [];
    const mismatched = [];
    const extra = [];
    for (const [key, json] of expected) {
      if (!actual.has(key)) missing.push(key);
      else if (actual.get(key) !== json) mismatched.push(key);
    }
    for (const key of actual.keys()) {
      if (!expected.has(key)) extra.push(key);
    }
    const invalid = snapshot.delta.invalid + snapshot.skipped;
    return {
      verified: !invalid && !missing.length && !mismatched.length && !extra.length,
      fingerprint: snapshot.fingerprint,
      sourceIdentity: snapshot.sourceIdentity,
      sourceRecords: expected.size,
      databaseRecords: actual.size,
      invalid,
      missing,
      mismatched,
      extra,
    };
  }

  #accountingAfterPublication(database, previousRevision, revision) {
    const accounting = this.#projectionAccounting;
    if (accounting?.revision !== previousRevision) return accounting;
    // Publication advances the journal cursor without touching ledger rows.
    // Revalidate storage along with the cursor, including schema initialized
    // by the usage store while this projection was being prepared.
    const schemaVersion = database.prepare("PRAGMA main.schema_version").get().schema_version;
    const supportsDelta = schemaVersion === accounting.schemaVersion
      ? accounting.supportsDelta : supportsAccountingRevisionRange(database);
    return { ...accounting, schemaVersion, supportsDelta, revision };
  }

  async replaceProjection(payload, options = {}) {
    const database = await this.#open();
    const normalized = {
      html: String(payload?.html ?? ""),
      days: payload?.days && typeof payload.days === "object" ? payload.days : {},
      turns: payload?.turns && typeof payload.turns === "object" ? payload.turns : {},
      summary: payload?.summary && typeof payload.summary === "object"
        ? payload.summary
        : { version: 1, buckets: [] },
      entries: Array.isArray(payload?.entries) ? payload.entries : [],
      virtualDates: Array.isArray(payload?.virtualDates) ? payload.virtualDates : [],
      virtualComplete: payload?.virtualComplete !== false,
    };
    database.exec("BEGIN IMMEDIATE");
    let revision;
    let version;
    try {
      const currentRevision = revisionOf(database);
      if (options.expectedRevision != null
        && currentRevision !== Number(options.expectedRevision)) {
        database.exec("ROLLBACK");
        return {
          projected: false,
          conflict: true,
          expectedRevision: Number(options.expectedRevision),
          revision: currentRevision,
        };
      }
      version = writeProjection(database, normalized, options);
      if (options.incrementalSource) {
        database.exec("DELETE FROM journal_projection_dirty");
      }
      writeStoreMetadataValue(database, "journal_projection_source", options.projectionSource
        ? JSON.stringify(options.projectionSource) : "");
      if (options.pricingProjectionVersion != null) {
        writeStoreMetadataValue(database, "pricing_projection_version", options.pricingProjectionVersion);
      }
      revision = advanceRevision(database);
      const accounting = this.#accountingAfterPublication(database, currentRevision, revision);
      database.exec("COMMIT");
      this.#projectionAccounting = accounting;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    const result = { projected: true, version, revision };
    this.#changed({ type: "projection", ...result });
    return result;
  }

  async replaceIndexProjection(html, {
    expectedRevision,
    updatedAt = new Date().toISOString(),
    version = "",
    accountUsageProjectionVersion = null,
  } = {}) {
    const database = await this.#open();
    database.exec("BEGIN IMMEDIATE");
    let revision;
    let resolvedVersion;
    try {
      const currentRevision = revisionOf(database);
      if (Number.isFinite(Number(expectedRevision))
        && currentRevision !== Number(expectedRevision)) {
        database.exec("ROLLBACK");
        return {
          projected: false,
          conflict: true,
          expectedRevision: Number(expectedRevision),
          revision: currentRevision,
        };
      }
      resolvedVersion = String(version || sha256Version(html));
      database.prepare(`
        INSERT INTO journal_meta (id, schema_version, source_version, updated_at, html)
        VALUES (1, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          schema_version = excluded.schema_version,
          source_version = excluded.source_version,
          updated_at = excluded.updated_at,
          html = excluded.html
      `).run(SCHEMA_VERSION, resolvedVersion, String(updatedAt), String(html ?? ""));
      if (accountUsageProjectionVersion != null) {
        writeStoreMetadataValue(
          database,
          ACCOUNT_USAGE_PROJECTION_VERSION_KEY,
          accountUsageProjectionVersion,
        );
      }
      revision = advanceRevision(database);
      const accounting = this.#accountingAfterPublication(database, currentRevision, revision);
      database.exec("COMMIT");
      this.#projectionAccounting = accounting;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    const result = { projected: true, version: resolvedVersion, revision };
    this.#changed({ type: "projection-index", ...result });
    return result;
  }

  async payload() {
    const database = await this.#open();
    const row = database.prepare(
      "SELECT source_version, updated_at, html, summary_json FROM journal_meta WHERE id = 1",
    ).get();
    return publicIndex(row, revisionOf(database));
  }

  async loadProjectionIndexHtml(expectedRevision) {
    const database = await this.#open();
    database.exec("BEGIN");
    try {
      const revision = revisionOf(database);
      const result = revision === expectedRevision
        ? { revision, html: database.prepare("SELECT html FROM journal_meta WHERE id = 1").get()?.html }
        : { conflict: true, revision };
      database.exec("COMMIT");
      return result;
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    }
  }

  async indexHtml() {
    const database = await this.#open();
    const row = database.prepare(`SELECT source_version, updated_at, html FROM journal_meta WHERE id = 1`).get();
    return row ? { version: row.source_version, updatedAt: row.updated_at, html: row.html } : null;
  }

  async metadata() {
    const database = await this.#open();
    const row = database.prepare(
      "SELECT source_version, updated_at FROM journal_meta WHERE id = 1",
    ).get();
    if (!row) return null;
    return {
      updatedAt: String(row.updated_at ?? ""),
      version: String(row.source_version ?? ""),
      revision: revisionOf(database),
    };
  }

  async accountUsageProjectionVersion() {
    return storeMetadataValue(
      await this.#open(),
      ACCOUNT_USAGE_PROJECTION_VERSION_KEY,
    );
  }

  async pricingProjectionVersion() {
    return storeMetadataValue(await this.#open(), "pricing_projection_version");
  }

  async snapshot() {
    const database = await this.#open();
    // No await inside this read transaction: one generation owns metadata,
    // day fragments and the turn index, including through a publication worker.
    database.exec("BEGIN");
    try {
      const row = database.prepare(
        "SELECT source_version, updated_at, html, summary_json FROM journal_meta WHERE id = 1",
      ).get();
      const payload = publicIndex(row, revisionOf(database));
      if (!payload) return null;
      return {
        ...payload,
        days: Object.fromEntries(database.prepare(
          `SELECT date, html FROM journal_days ORDER BY ${JOURNAL_DAY_ORDER}`,
        ).all().map((entry) => [entry.date, entry.html])),
        turns: Object.fromEntries(database.prepare(
          "SELECT id, html FROM journal_turns ORDER BY id",
        ).all().map((entry) => [entry.id, entry.html])),
        turnEntries: database.prepare(`
          SELECT turn_ref AS turnRef, date, day_ms AS dayMs, workspace_id AS workspaceId,
            stream_id AS streamId, provider, thread_id AS threadId, turn_id AS turnId,
            completed_at_ms AS completedAtMs, html
          FROM journal_turn_index
          ORDER BY completed_at_ms DESC, turn_ref
        `).all(),
      };
    } finally {
      database.exec("ROLLBACK");
    }
  }

  async accountCatalog() {
    const database = await this.#open();
    const timeline = [];
    const metadata = [];
    for (const [table, orderColumn, priority] of [
      ["rate_limit_snapshots", "id", 0],
      ["rate_limit_account_events", "observed_ms", 1],
    ]) {
      if (!tableExists(database, table)) continue;
      const columns = new Map(database.prepare(`PRAGMA table_info(${table})`).all().map(column => [column.name, column]));
      // Older snapshots without account identity cannot contribute to the catalog.
      if (!columns.has("account_key")) continue;
      const fields = ["account_label", "account_type", "account_plan"]
        .map((column) => columns.has(column) ? `entry.${column}` : `NULL AS ${column}`);
      const indexedSnapshots = table === "rate_limit_snapshots" && columns.get("provider")?.notnull
        && database.prepare(`
          SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'rate_limit_snapshots'
            AND name = 'rate_limit_snapshots_account_latest_idx'
        `).get();
      timeline.push(indexedSnapshots ? newestCatalogSnapshotsSql : `
        SELECT observed_ms, account_key, ${priority} AS event_priority, ${orderColumn} AS stable_order
        FROM ${table} WHERE account_key <> ''
      `);
      metadata.push(`
        SELECT entry.account_key, ${fields.join(", ")}
        FROM winners CROSS JOIN ${table} AS entry
          ON winners.event_priority = ${priority} AND entry.${orderColumn} = winners.stable_order
      `);
    }
    if (!timeline.length) return [];
    // Keep the canonical winner and output order after reducing the snapshots.
    // Legacy schemas without the canonical index retain their existing query.
    return database.prepare(`
      WITH timeline AS (${timeline.join(" UNION ALL ")}), winners AS MATERIALIZED (
        SELECT event_priority, stable_order
        FROM (
          SELECT event_priority, stable_order, ROW_NUMBER() OVER (
            PARTITION BY account_key
            ORDER BY observed_ms DESC, event_priority DESC, stable_order DESC
          ) AS account_sequence
          FROM timeline
        )
        WHERE account_sequence = 1
      )
      ${metadata.join(" UNION ALL ")}
      ORDER BY account_label, account_key
    `).all().map((row) => ({
      key: String(row.account_key ?? "").trim(),
      label: String(row.account_label ?? "").trim(),
      type: String(row.account_type ?? "").trim(),
      planType: String(row.account_plan ?? "").trim(),
    })).filter((account) => account.key);
  }

  exportPayload() {
    return this.snapshot();
  }

  async fragment(kind, key) {
    const database = await this.#open();
    const table = kind === "day" ? "journal_days" : "journal_turns";
    const column = kind === "day" ? "date" : "id";
    const row = database.prepare(`SELECT html FROM ${table} WHERE ${column} = ?`).get(String(key));
    return typeof row?.html === "string" ? row.html : null;
  }

  async fragments(kind) {
    const database = await this.#open();
    const table = kind === "day" ? "journal_days" : "journal_turns";
    const column = kind === "day" ? "date" : "id";
    const order = kind === "day" ? JOURNAL_DAY_ORDER : column;
    return Object.fromEntries(database.prepare(
      `SELECT ${column} AS key, html FROM ${table} ORDER BY ${order}`,
    ).all().map((row) => [row.key, row.html]));
  }

  async fragmentPage(kind, { offset = 0, limit = 7 } = {}) {
    const database = await this.#open();
    const table = kind === "day" ? "journal_days" : "journal_turns";
    const column = kind === "day" ? "date" : "id";
    const order = kind === "day" ? JOURNAL_DAY_ORDER : column;
    const boundedOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const boundedLimit = Math.max(1, Math.min(20, Math.floor(Number(limit) || 7)));
    const rows = database.prepare(
      `SELECT ${column} AS key, html FROM ${table} ORDER BY ${order} LIMIT ? OFFSET ?`,
    ).all(boundedLimit + 1, boundedOffset);
    const page = rows.slice(0, boundedLimit);
    return {
      fragments: Object.fromEntries(page.map((row) => [row.key, row.html])),
      nextOffset: rows.length > boundedLimit ? boundedOffset + page.length : null,
    };
  }

  async turnPage({
    expectedVersion = "",
    profileMode = "",
    workspaceId = "",
    streamId = "",
    provider = "",
    threadId = "",
    fromMs = 0,
    toMs = 0,
    offset = 0,
    limit = 20,
  } = {}) {
    const database = await this.#open();
    const requestedVersion = String(expectedVersion ?? "").trim().slice(0, 128);
    const requestedProfileMode = String(profileMode ?? "").trim() === "stream" ? "stream" : "";
    const workspace = String(workspaceId ?? "").trim().slice(0, 256);
    const stream = String(streamId ?? "").trim().slice(0, 256);
    const providerName = String(provider ?? "").trim().slice(0, 32);
    const thread = String(threadId ?? "").trim().slice(0, 256);
    const boundedNumber = (value, maximum = Number.MAX_SAFE_INTEGER) => {
      const number = Number(value);
      return Number.isSafeInteger(number) && number > 0 ? Math.min(number, maximum) : 0;
    };
    const rangeStart = boundedNumber(fromMs);
    const rangeEnd = boundedNumber(toMs);
    const boundedOffset = boundedNumber(offset, 1_000_000);
    const boundedLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
    const clauses = [];
    const parameters = [];
    const constrain = (column, value) => {
      if (!value) return;
      clauses.push(`${column} = ?`);
      parameters.push(value);
    };
    constrain("workspace_id", workspace);
    constrain("stream_id", stream);
    constrain("provider", providerName);
    constrain("thread_id", thread);
    if (rangeStart) {
      clauses.push("completed_at_ms >= ?");
      parameters.push(rangeStart);
    }
    if (rangeEnd) {
      clauses.push("completed_at_ms < ?");
      parameters.push(rangeEnd);
    }
    database.exec("BEGIN");
    try {
      const meta = database.prepare(
        "SELECT source_version, summary_json FROM journal_meta WHERE id = 1",
      ).get();
      const actualVersion = String(meta?.source_version ?? "");
      await this.#turnPageSnapshotHook?.({ version: actualVersion });
      if (requestedVersion && requestedVersion !== actualVersion) {
        database.exec("COMMIT");
        return { conflict: true, version: actualVersion, turns: [], nextOffset: null };
      }
      const rows = database.prepare(`
        SELECT turn_ref AS turnRef, date, html
        FROM journal_turn_index
        ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
        ORDER BY completed_at_ms DESC, turn_ref
        LIMIT ? OFFSET ?
      `).all(
        ...parameters,
        boundedLimit + 1,
        boundedOffset,
      );
      const page = rows.slice(0, boundedLimit);
      let profileSummary = null;
      if (requestedProfileMode) {
        try {
          const parsed = JSON.parse(String(meta?.summary_json ?? ""));
          if (parsed && Number(parsed.version) === 1 && Array.isArray(parsed.buckets)) {
            profileSummary = profileCohortVirtualJournalSummary(parsed, {
              requiredWorkspaceId: workspace,
              requiredStreamId: stream,
            });
          }
        } catch {
          profileSummary = { version: 1, buckets: [] };
        }
      }
      database.exec("COMMIT");
      return {
        conflict: false,
        version: actualVersion,
        turns: page.map((row) => ({ turnRef: row.turnRef, date: row.date, html: row.html })),
        nextOffset: rows.length > boundedLimit ? boundedOffset + page.length : null,
        ...(profileSummary ? { profileSummary } : {}),
      };
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the read failure when SQLite already ended the transaction.
      }
      throw error;
    }
  }

  close() {
    clearInterval(this.#subscriptionTimer);
    this.#subscriptionTimer = null;
    this.#listeners.clear();
    this.#subscribers.clear();
    this.#database?.close();
    this.#database = null;
    this.#projectionAccounting = null;
  }
}
