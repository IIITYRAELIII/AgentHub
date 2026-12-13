import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AsyncSqliteMutationQueue } from "./async-sqlite-mutation-queue.mjs";

import {
  normalizeAuthObservation,
  normalizeLimitObservation,
  normalizeUsageFact,
  usageFactIdentity,
  usageFactSummary,
  USAGE_FACT_SCHEMA_VERSION,
  USAGE_FACT_TYPES,
} from "../../domain/usage-facts.mjs";
import {
  mergeUsageSyncEvents,
  normalizeUsageSyncEvent,
  strongerUsageSyncEvent,
  usageSyncSnapshotFromLedger,
  USAGE_SYNC_SNAPSHOT_VERSION,
} from "../../domain/work-log-usage-sync.mjs";
import { mergeUsageLimitSamples } from "../../domain/usage-facts.mjs";

const SQLITE_BUSY_TIMEOUT_MS = 3_935;
const UPSERT_CHUNK = 400;
const PROJECTION_FACT_CACHE_BYTE_LIMIT = 32 * 1024 * 1024;

function factSnapshotBytes(facts) {
  let bytes = 2 + Math.max(0, facts.length - 1);
  for (const fact of facts) {
    bytes += Buffer.byteLength(JSON.stringify(fact));
    if (bytes > PROJECTION_FACT_CACHE_BYTE_LIMIT) break;
  }
  return bytes;
}
const LEGACY_ACCOUNT_CLEANUP = `(lower(trim(account_attribution)) <> 'exact' OR trim(account_key) = '')
  AND (account_key <> '' OR account_label <> '' OR account_type <> ''
    OR account_plan <> '' OR account_attribution <> 'inferred')`;

function configureUsageSyncDatabase(database, measurements) {
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 0;
    CREATE TABLE IF NOT EXISTS usage_sync_events (
      event_id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'sync',
      provider TEXT NOT NULL,
      thread_key TEXT NOT NULL,
      task_key TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      completed_ms INTEGER NOT NULL,
      started_at TEXT NOT NULL DEFAULT '',
      account_key TEXT NOT NULL DEFAULT '',
      account_label TEXT NOT NULL DEFAULT '',
      account_type TEXT NOT NULL DEFAULT '',
      account_plan TEXT NOT NULL DEFAULT '',
      account_attribution TEXT NOT NULL DEFAULT 'inferred',
      estimated_credits REAL NOT NULL DEFAULT 0,
      estimate_kind TEXT NOT NULL DEFAULT '',
      image_generation_count INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cached_input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_input_tokens INTEGER NOT NULL DEFAULT 0,
      long_context_input_tokens INTEGER NOT NULL DEFAULT 0,
      long_context_cached_input_tokens INTEGER NOT NULL DEFAULT 0,
      long_context_cache_write_input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      long_context_output_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
      long_context_reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      measured_token_fields TEXT,
      usage_reported INTEGER NOT NULL DEFAULT 1,
      model TEXT NOT NULL DEFAULT '',
      service_tier TEXT NOT NULL DEFAULT '',
      device_label TEXT NOT NULL DEFAULT '',
      observed_at TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS usage_sync_events_device_idx
      ON usage_sync_events(device_id, completed_ms);
    CREATE INDEX IF NOT EXISTS usage_sync_events_account_idx
      ON usage_sync_events(account_key, completed_ms);
    CREATE TABLE IF NOT EXISTS usage_sync_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS usage_auth_observations (
      observation_id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      installation_instance_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      runtime_home_id TEXT NOT NULL,
      account_key TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      fact_json TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS usage_auth_observations_device_idx
      ON usage_auth_observations(device_id, provider, runtime_home_id, observed_at);
    CREATE TABLE IF NOT EXISTS usage_limit_observations (
      observation_id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      account_key TEXT NOT NULL,
      limit_id TEXT NOT NULL,
      window TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      fact_json TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS usage_limit_observations_series_idx
      ON usage_limit_observations(provider, account_key, limit_id, window, observed_at);
  `);
  const columns = new Set(database.prepare("PRAGMA table_info(usage_sync_events)").all()
    .map((row) => row.name));
  for (const [name, definition] of [
    ["account_label", "TEXT NOT NULL DEFAULT ''"],
    ["account_type", "TEXT NOT NULL DEFAULT ''"],
    ["account_plan", "TEXT NOT NULL DEFAULT ''"],
    ["device_label", "TEXT NOT NULL DEFAULT ''"],
    ["estimate_kind", "TEXT NOT NULL DEFAULT ''"],
    ["image_generation_count", "INTEGER NOT NULL DEFAULT 0"],
    ["measured_token_fields", "TEXT"],
    ["cache_write_input_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["long_context_input_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["long_context_cached_input_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["long_context_cache_write_input_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["long_context_output_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["long_context_reasoning_output_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["schema_version", "INTEGER NOT NULL DEFAULT 1"],
    ["runtime_home_id", "TEXT NOT NULL DEFAULT ''"],
    ["limit_samples_json", "TEXT NOT NULL DEFAULT '[]'"],
  ]) {
    if (!columns.has(name)) database.exec(`ALTER TABLE usage_sync_events ADD COLUMN ${name} ${definition}`);
  }
  database.exec(`
    INSERT OR IGNORE INTO usage_sync_meta (key, value) VALUES ('facts_revision', '0');
  `);
  for (const table of ["usage_sync_events", "usage_auth_observations", "usage_limit_observations"]) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      database.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_facts_${operation.toLowerCase()}
        AFTER ${operation} ON ${table} BEGIN
          UPDATE usage_sync_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'facts_revision';
        END`);
    }
  }
  // Keep the repair compatible with older writers. Once backfilled, the
  // empty partial index avoids revisiting every synchronized turn on open.
  const indexAt = measurements ? performance.now() : 0;
  database.exec(`CREATE INDEX IF NOT EXISTS usage_sync_events_legacy_account_cleanup_idx
    ON usage_sync_events(event_id) WHERE ${LEGACY_ACCOUNT_CLEANUP}`);
  if (measurements) measurements.legacyAccountIndexMs = performance.now() - indexAt;
  const updateAt = measurements ? performance.now() : 0;
  const legacyUpdate = database.prepare(`
    UPDATE usage_sync_events INDEXED BY usage_sync_events_legacy_account_cleanup_idx
    SET account_key = '',
        account_label = '',
        account_type = '',
        account_plan = '',
        account_attribution = 'inferred'
    WHERE ${LEGACY_ACCOUNT_CLEANUP}
  `).run();
  if (measurements) {
    measurements.legacyAccountUpdateMs = performance.now() - updateAt;
    measurements.legacyAccountRowsUpdated = Number(legacyUpdate.changes);
  }
  const generation = database.prepare(`
    SELECT value FROM usage_sync_meta WHERE key = 'local_store_generation'
  `).get()?.value;
  if (!generation) {
    database.prepare(`
      INSERT OR REPLACE INTO usage_sync_meta (key, value) VALUES ('local_store_generation', ?)
    `).run(randomUUID());
  }
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(String(value ?? ""));
  } catch {
    return fallback;
  }
}

function collectFacts(statement, normalize, facts) {
  for (const row of statement.iterate()) {
    const fact = normalize(row);
    if (fact) facts.push(fact);
  }
  return facts;
}

function rowToEvent(row) {
  const schemaVersion = Number(row.schema_version ?? 1);
  return normalizeUsageSyncEvent({
    schemaVersion,
    type: "turn",
    eventId: row.event_id,
    deviceId: row.device_id,
    source: row.source,
    provider: row.provider,
    threadKey: row.thread_key,
    taskKey: row.task_key,
    completedAt: row.completed_at,
    startedAt: row.started_at,
    runtimeHomeId: row.runtime_home_id,
    limitSamples: parseJson(row.limit_samples_json, []),
    ...(schemaVersion === USAGE_FACT_SCHEMA_VERSION ? {} : {
      accountKey: row.account_key,
      accountLabel: row.account_label,
      accountType: row.account_type,
      accountPlan: row.account_plan,
      accountAttribution: row.account_attribution,
    }),
    estimatedCredits: row.estimated_credits,
    estimateKind: row.estimate_kind,
    imageGenerationCount: row.image_generation_count,
    usage: {
      inputTokens: row.input_tokens,
      cachedInputTokens: row.cached_input_tokens,
      cacheWriteInputTokens: row.cache_write_input_tokens,
      longContextInputTokens: row.long_context_input_tokens,
      longContextCachedInputTokens: row.long_context_cached_input_tokens,
      longContextCacheWriteInputTokens: row.long_context_cache_write_input_tokens,
      outputTokens: row.output_tokens,
      longContextOutputTokens: row.long_context_output_tokens,
      reasoningOutputTokens: row.reasoning_output_tokens,
      longContextReasoningOutputTokens: row.long_context_reasoning_output_tokens,
      totalTokens: row.total_tokens,
      ...(row.measured_token_fields !== null && row.measured_token_fields !== undefined
        ? { measuredTokenFields: row.measured_token_fields } : {}),
    },
    usageReported: row.usage_reported !== 0,
    model: row.model,
    serviceTier: row.service_tier,
    deviceLabel: row.device_label,
    observedAt: row.observed_at,
  });
}

function eventParameters(event) {
  return [
    event.schemaVersion ?? 1,
    event.eventId,
    event.deviceId,
    event.source,
    event.provider,
    event.threadKey,
    event.taskKey,
    event.completedAt,
    Date.parse(event.completedAt) || 0,
    event.startedAt,
    event.runtimeHomeId ?? "",
    JSON.stringify(event.limitSamples ?? []),
    event.accountKey ?? "",
    event.accountLabel ?? "",
    event.accountType ?? "",
    event.accountPlan ?? "",
    event.accountAttribution ?? "inferred",
    event.estimatedCredits,
    event.estimateKind,
    event.imageGenerationCount,
    event.usage.inputTokens,
    event.usage.cachedInputTokens,
    event.usage.cacheWriteInputTokens ?? 0,
    event.usage.longContextInputTokens ?? 0,
    event.usage.longContextCachedInputTokens ?? 0,
    event.usage.longContextCacheWriteInputTokens ?? 0,
    event.usage.outputTokens,
    event.usage.longContextOutputTokens ?? 0,
    event.usage.reasoningOutputTokens,
    event.usage.longContextReasoningOutputTokens ?? 0,
    event.usage.totalTokens,
    event.usage.measuredTokenFields ?? null,
    event.usageReported ? 1 : 0,
    event.model,
    event.serviceTier,
    event.deviceLabel,
    event.observedAt,
  ];
}

function comparableEventPayload(event) {
  const {
    deviceId,
    deviceLabel,
    observedAt,
    source,
    ...payload
  } = event ?? {};
  return JSON.stringify(payload);
}

function strongerStoreEvent(current, incoming, localDeviceId) {
  let winner = strongerUsageSyncEvent(current, incoming);
  if (
    localDeviceId
    && incoming.deviceId === localDeviceId
    && current.deviceId !== localDeviceId
    && comparableEventPayload(current) === comparableEventPayload(incoming)
  ) {
    winner = { ...winner, deviceId: localDeviceId, deviceLabel: incoming.deviceLabel || winner.deviceLabel };
  }
  return winner;
}

function authoritativeLocalEvent(current, incoming, localDeviceId) {
  if (!current || !localDeviceId
    || current.deviceId !== localDeviceId || incoming.deviceId !== localDeviceId) return null;
  return normalizeUsageSyncEvent({
    ...incoming,
    source: incoming.source || current.source,
    deviceLabel: incoming.deviceLabel || current.deviceLabel,
    observedAt: [current.observedAt, incoming.observedAt]
      .filter(Boolean).sort((left, right) => (Date.parse(left) || 0) - (Date.parse(right) || 0))[0],
    limitSamples: mergeUsageLimitSamples(current.limitSamples, incoming.limitSamples),
  });
}

/**
 * Durable store of usage sync events, local and remote. Events are addressed by
 * their turn identity, so an event that arrives twice updates the existing row
 * through the domain merge rule instead of accumulating a second copy.
 */
export class WorkLogUsageSyncStore {
  #databaseFile;
  #legacyFile;
  #deviceId;
  #defaultRuntimeHomeIds;
  #database = null;
  #projectionFactsCache = null;
  #historyFactsCache = null;
  #closed = false;
  #tail = Promise.resolve();
  #mutations = new AsyncSqliteMutationQueue();

  constructor({ databaseFile, legacyFile = "", deviceId = "", defaultRuntimeHomeIds = {} } = {}) {
    if (!databaseFile) throw new TypeError("WorkLogUsageSyncStore requires a databaseFile");
    this.#databaseFile = path.resolve(databaseFile);
    this.#legacyFile = legacyFile ? path.resolve(legacyFile) : "";
    this.#deviceId = String(deviceId ?? "").trim();
    this.#defaultRuntimeHomeIds = Object.fromEntries(
      Object.entries(defaultRuntimeHomeIds ?? {})
        .map(([key, value]) => [String(key ?? "").trim().toLowerCase(), String(value ?? "").trim()])
        .filter(([key, value]) => key && value),
    );
  }

  get databaseFile() {
    return this.#databaseFile;
  }

  get file() {
    return this.#databaseFile;
  }

  #retryBusy(operation) {
    return this.#mutations.run(operation, { timeoutMs: SQLITE_BUSY_TIMEOUT_MS });
  }

  async #open(measurements) {
    if (this.#closed) throw new Error("Usage sync store is closed");
    if (this.#database) return this.#database;
    await mkdir(path.dirname(this.#databaseFile), { recursive: true });
    const database = new DatabaseSync(this.#databaseFile);
    this.#database = database;
    try {
      await this.#retryBusy(() => configureUsageSyncDatabase(database, measurements));
      await this.#importLegacyFile(database);
      return database;
    } catch (error) {
      this.#database = null;
      database.close();
      throw error;
    }
  }

  /**
   * One-way import of the retired JSON cache. The source file is archived, not
   * deleted, and the import is recorded so a restored copy of the JSON cannot
   * silently reintroduce stale events.
   */
  async #importLegacyFile(database) {
    if (!this.#legacyFile) return;
    const recorded = database.prepare(`
      SELECT value FROM usage_sync_meta WHERE key = 'legacy_json_import'
    `).get();
    if (recorded) return;
    let parsed = null;
    try {
      parsed = JSON.parse(await readFile(this.#legacyFile, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return;
      console.error(
        `Ignored unreadable usage sync cache ${this.#legacyFile}: ${String(error?.message ?? error)}`,
      );
      return;
    }
    const events = mergeUsageSyncEvents(parsed?.events ?? []);
    this.#upsert(database, events);
    const archive = `${this.#legacyFile}.migrated-${new Date().toISOString().replaceAll(/[:.]/gu, "-")}`;
    try {
      await rename(this.#legacyFile, archive);
    } catch {
      // Keeping the source in place is safe: the import is already recorded.
    }
    database.prepare(`
      INSERT OR REPLACE INTO usage_sync_meta (key, value) VALUES ('legacy_json_import', ?)
    `).run(JSON.stringify({
      importedAt: new Date().toISOString(),
      source: this.#legacyFile,
      archive,
      events: events.length,
    }));
    if (events.length) {
      console.log(`Imported ${events.length} usage sync event(s) from ${this.#legacyFile}`);
    }
  }

  #readAll(database, excludedDeviceId = "", excludeJournalCopies = false) {
    const filters = [];
    if (excludedDeviceId) filters.push("(device_id < ? OR device_id > ?)");
    if (excludeJournalCopies) filters.push(`NOT EXISTS (
      SELECT 1 FROM journal_usage_history WHERE event_id = usage_sync_events.event_id
    )`);
    const rows = database.prepare(`
      SELECT * FROM usage_sync_events ${filters.length ? "WHERE " + filters.join(" AND ") : ""}
      ORDER BY completed_ms, device_id, event_id
    `).iterate(...(excludedDeviceId ? [excludedDeviceId, excludedDeviceId] : []));
    const facts = [];
    for (const row of rows) {
      const fact = rowToEvent(row);
      if (fact) facts.push(fact);
    }
    return facts;
  }

  #readAuthObservations(database, facts = []) {
    return collectFacts(database.prepare(`
      SELECT fact_json FROM usage_auth_observations
      ORDER BY observed_at, device_id, provider, runtime_home_id, observation_id
    `), row => normalizeAuthObservation(parseJson(row.fact_json, null)), facts);
  }

  #readLimitObservations(database, facts = []) {
    return collectFacts(database.prepare(`
      SELECT fact_json FROM usage_limit_observations
      ORDER BY observed_at, provider, account_key, limit_id, window, observation_id
    `), row => normalizeLimitObservation(parseJson(row.fact_json, null)), facts);
  }

  #readFacts(database) {
    const facts = this.#readAll(database);
    this.#readAuthObservations(database, facts);
    this.#readLimitObservations(database, facts);
    return facts;
  }

  #journalDelta(database, {
    projectRoots = [],
    afterObservedAt = "",
    afterJournalRevision = 0,
    usageOnly = false,
  } = {}) {
    const exists = database.prepare(`
      SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'journal_records'
    `).get();
    if (!exists) return { turns: {}, journalRevision: 0, revisionCursor: false,
      ...(usageOnly ? { selectedJournalRecords: 0, materializedRecordJsonBytes: 0, journalSelectionMode: 3 } : {}) };
    const roots = [...new Set((Array.isArray(projectRoots) ? projectRoots : [])
      .map((value) => path.resolve(String(value ?? "").trim()))
      .filter(Boolean))];
    const afterObservedMs = Date.parse(afterObservedAt) || 0;
    const journalRevision = Math.max(0, Number(database.prepare(`
      SELECT value FROM journal_store_meta WHERE key = 'revision'
    `).get()?.value) || 0);
    const columns = new Set(database.prepare("PRAGMA table_info(journal_records)")
      .all().map((row) => row.name));
    const revisionCursor = columns.has("changed_revision");
    const where = [];
    const parameters = [];
    if (revisionCursor) {
      where.push("changed_revision > ? AND changed_revision <= ?");
      parameters.push(Math.max(0, Number(afterJournalRevision) || 0), journalRevision);
    } else if (afterObservedMs > 0) {
      where.push("observed_at_ms >= ?");
      parameters.push(afterObservedMs);
    }
    if (roots.length) {
      where.push(`project_root IN (${roots.map(() => "?").join(", ")})`);
      parameters.push(...roots);
    }
    const rows = database.prepare(`
      SELECT provider, thread_id, turn_id,
        ${usageOnly ? `CASE WHEN json_valid(record_json) THEN json_remove(record_json,
          '$.body', '$.text', '$.prompt', '$.diff', '$.changedFiles', '$.skillsUsed', '$.mcpCalls')
          ELSE record_json END` : "record_json"} AS record_json
      FROM journal_records
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY ${revisionCursor ? "changed_revision" : "observed_at_ms"}, provider, thread_id, turn_id
    `).all(...parameters);
    const turns = {};
    let materializedRecordJsonBytes = 0;
    for (const row of rows) {
      if (usageOnly) {
        // Count existing returned UTF8 strings without creating an encoded copy.
        materializedRecordJsonBytes = materializedRecordJsonBytes !== null && typeof row.record_json === "string"
          ? materializedRecordJsonBytes + Buffer.byteLength(row.record_json, "utf8") : null;
      }
      try {
        const record = JSON.parse(row.record_json);
        turns[`${row.provider}\0${row.thread_id}\0${row.turn_id}`] = record;
      } catch {
        // Corrupt journal rows stay available for the Journal repair path.
      }
    }
    return { turns, journalRevision, revisionCursor,
      ...(usageOnly ? { selectedJournalRecords: rows.length, materializedRecordJsonBytes,
        journalSelectionMode: revisionCursor
          ? (Math.max(0, Number(afterJournalRevision) || 0) > 0 ? 1 : 0) : (afterObservedMs > 0 ? 2 : 0) } : {}) };
  }

  #existing(database, eventIds) {
    const found = new Map();
    const ids = [...eventIds];
    for (let index = 0; index < ids.length; index += UPSERT_CHUNK) {
      const slice = ids.slice(index, index + UPSERT_CHUNK);
      const placeholders = slice.map(() => "?").join(",");
      const rows = database.prepare(`
        SELECT * FROM usage_sync_events WHERE event_id IN (${placeholders})
      `).all(...slice);
      for (const row of rows) {
        const event = rowToEvent(row);
        if (event) found.set(event.eventId, event);
      }
    }
    return found;
  }

  /** Applies the domain merge rule and writes only rows that actually change. */
  #upsert(database, events, { transaction = true, authoritativeLocal = false } = {}) {
    const byId = new Map();
    for (const value of Array.isArray(events) ? events : []) {
      const event = normalizeUsageSyncEvent(value);
      if (!event) continue;
      const current = byId.get(event.eventId);
      byId.set(event.eventId, current
        ? strongerStoreEvent(current, event, this.#deviceId)
        : event);
    }
    const incoming = [...byId.values()];
    if (!incoming.length) return { added: 0, updated: 0 };
    const existing = this.#existing(database, incoming.map((event) => event.eventId));
    const changes = [];
    let added = 0;
    for (const event of incoming) {
      const current = existing.get(event.eventId);
      if (!current) {
        added += 1;
        changes.push(event);
        continue;
      }
      const winner = authoritativeLocal
        ? authoritativeLocalEvent(current, event, this.#deviceId)
          ?? strongerStoreEvent(current, event, this.#deviceId)
        : strongerStoreEvent(current, event, this.#deviceId);
      if (JSON.stringify(winner) !== JSON.stringify(current)) changes.push(winner);
    }
    if (!changes.length) return { added: 0, updated: 0 };
    const statement = database.prepare(`
      INSERT INTO usage_sync_events (
        schema_version, event_id, device_id, source, provider, thread_key, task_key,
        completed_at, completed_ms, started_at, runtime_home_id, limit_samples_json, account_key,
        account_label, account_type, account_plan, account_attribution,
        estimated_credits, estimate_kind, image_generation_count,
        input_tokens, cached_input_tokens, cache_write_input_tokens,
        long_context_input_tokens, long_context_cached_input_tokens,
        long_context_cache_write_input_tokens, output_tokens, long_context_output_tokens,
        reasoning_output_tokens, long_context_reasoning_output_tokens,
        total_tokens, measured_token_fields, usage_reported, model, service_tier,
        device_label, observed_at
      ) VALUES (${new Array(37).fill("?").join(", ")})
      ON CONFLICT(event_id) DO UPDATE SET
        schema_version = excluded.schema_version,
        device_id = excluded.device_id,
        source = excluded.source,
        provider = excluded.provider,
        thread_key = excluded.thread_key,
        task_key = excluded.task_key,
        completed_at = excluded.completed_at,
        completed_ms = excluded.completed_ms,
        started_at = excluded.started_at,
        runtime_home_id = excluded.runtime_home_id,
        limit_samples_json = excluded.limit_samples_json,
        account_key = excluded.account_key,
        account_label = excluded.account_label,
        account_type = excluded.account_type,
        account_plan = excluded.account_plan,
        account_attribution = excluded.account_attribution,
        estimated_credits = excluded.estimated_credits,
        estimate_kind = excluded.estimate_kind,
        image_generation_count = excluded.image_generation_count,
        input_tokens = excluded.input_tokens,
        cached_input_tokens = excluded.cached_input_tokens,
        cache_write_input_tokens = excluded.cache_write_input_tokens,
        long_context_input_tokens = excluded.long_context_input_tokens,
        long_context_cached_input_tokens = excluded.long_context_cached_input_tokens,
        long_context_cache_write_input_tokens = excluded.long_context_cache_write_input_tokens,
        output_tokens = excluded.output_tokens,
        long_context_output_tokens = excluded.long_context_output_tokens,
        reasoning_output_tokens = excluded.reasoning_output_tokens,
        long_context_reasoning_output_tokens = excluded.long_context_reasoning_output_tokens,
        total_tokens = excluded.total_tokens,
        measured_token_fields = excluded.measured_token_fields,
        usage_reported = excluded.usage_reported,
        model = excluded.model,
        service_tier = excluded.service_tier,
        device_label = excluded.device_label,
        observed_at = excluded.observed_at
    `);
    if (transaction) database.exec("BEGIN IMMEDIATE");
    try {
      for (const event of changes) statement.run(...eventParameters(event));
      if (transaction) database.exec("COMMIT");
    } catch (error) {
      if (transaction) database.exec("ROLLBACK");
      throw error;
    }
    return { added, updated: changes.length - added };
  }

  #upsertAuthObservations(database, facts) {
    const observations = (Array.isArray(facts) ? facts : [])
      .map(normalizeAuthObservation)
      .filter(Boolean);
    if (!observations.length) return { added: 0, updated: 0 };
    const statement = database.prepare(`
      INSERT INTO usage_auth_observations (
        observation_id, device_id, installation_instance_id, provider,
        runtime_home_id, account_key, observed_at, fact_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(observation_id) DO UPDATE SET
        device_id = excluded.device_id,
        installation_instance_id = excluded.installation_instance_id,
        provider = excluded.provider,
        runtime_home_id = excluded.runtime_home_id,
        account_key = excluded.account_key,
        observed_at = excluded.observed_at,
        fact_json = excluded.fact_json
    `);
    let added = 0;
    let updated = 0;
    for (const fact of observations) {
      const existing = database.prepare(`
        SELECT fact_json FROM usage_auth_observations WHERE observation_id = ?
      `).get(fact.observationId);
      if (!existing) added += 1;
      else if (existing.fact_json !== JSON.stringify(fact)) updated += 1;
      else continue;
      statement.run(
        fact.observationId,
        fact.deviceId,
        fact.installationInstanceId,
        fact.provider,
        fact.runtimeHomeId,
        fact.accountKey,
        fact.observedAt,
        JSON.stringify(fact),
      );
    }
    return { added, updated };
  }

  #upsertLimitObservations(database, facts) {
    const observations = (Array.isArray(facts) ? facts : [])
      .map(normalizeLimitObservation)
      .filter(Boolean);
    if (!observations.length) return { added: 0, updated: 0 };
    const statement = database.prepare(`
      INSERT INTO usage_limit_observations (
        observation_id, device_id, provider, account_key,
        limit_id, window, observed_at, fact_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(observation_id) DO UPDATE SET
        device_id = excluded.device_id,
        provider = excluded.provider,
        account_key = excluded.account_key,
        limit_id = excluded.limit_id,
        window = excluded.window,
        observed_at = excluded.observed_at,
        fact_json = excluded.fact_json
    `);
    let added = 0;
    let updated = 0;
    for (const fact of observations) {
      const existing = database.prepare(`
        SELECT fact_json FROM usage_limit_observations WHERE observation_id = ?
      `).get(fact.observationId);
      if (!existing) added += 1;
      else if (existing.fact_json !== JSON.stringify(fact)) updated += 1;
      else continue;
      statement.run(
        fact.observationId,
        fact.deviceId,
        fact.provider,
        fact.accountKey,
        fact.limitId,
        fact.window,
        fact.observedAt,
        JSON.stringify(fact),
      );
    }
    return { added, updated };
  }

  #upsertFacts(database, facts, { transaction = true } = {}) {
    const turns = [];
    const auth = [];
    const limits = [];
    for (const value of Array.isArray(facts) ? facts : []) {
      const fact = normalizeUsageFact(value);
      if (!fact) continue;
      if (fact.type === USAGE_FACT_TYPES.AUTH_OBSERVATION) auth.push(fact);
      else if (fact.type === USAGE_FACT_TYPES.LIMIT_OBSERVATION) limits.push(fact);
      else turns.push(fact);
    }
    const operation = () => {
      const turnResult = this.#upsert(database, turns, { transaction: false });
      const authResult = this.#upsertAuthObservations(database, auth);
      const limitResult = this.#upsertLimitObservations(database, limits);
      return {
        added: turnResult.added + authResult.added + limitResult.added,
        updated: turnResult.updated + authResult.updated + limitResult.updated,
        turns: turnResult,
        authObservations: authResult,
        limitObservations: limitResult,
      };
    };
    if (!transaction) return operation();
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  #enqueue(operation, measurements) {
    const next = this.#tail.catch(() => {}).then(async () => {
      const database = await this.#open(measurements);
      return this.#retryBusy(() => operation(database));
    });
    this.#tail = next;
    return next;
  }

  #count(database) {
    return Number(database.prepare("SELECT COUNT(*) AS count FROM usage_sync_events")
      .get()?.count ?? 0);
  }

  #countFacts(database) {
    return this.#count(database)
      + Number(database.prepare("SELECT COUNT(*) AS count FROM usage_auth_observations").get()?.count ?? 0)
      + Number(database.prepare("SELECT COUNT(*) AS count FROM usage_limit_observations").get()?.count ?? 0);
  }

  #localStoreGeneration(database) {
    return String(database.prepare(`
      SELECT value FROM usage_sync_meta WHERE key = 'local_store_generation'
    `).get()?.value ?? "").trim();
  }

  events() {
    return this.#enqueue((database) => this.#readAll(database));
  }

  facts() {
    return this.#enqueue(database => this.#readFacts(database));
  }

  prepareHistoryRead(measurements) {
    return this.#enqueue(() => undefined, measurements);
  }

  readHistoryFacts(database, localDeviceId, excludeJournalCopies = false, measurements = null) {
    // History attribution uses authentication observations. Limit observations
    // have their own reader, and turns from this device come from the ledger.
    const excluded = String(localDeviceId ?? "").trim();
    // The journal readiness query has already pinned the WAL snapshot. The
    // connection's data_version covers both facts and any duplicate owner
    // change, including writes by an older Hub or direct journal repair.
    const identity = excludeJournalCopies && measurements
      ? database.prepare("SELECT data_version, total_changes() AS changes FROM pragma_data_version").get() : null;
    const version = identity ? `${identity.data_version}:${identity.changes}` : null;
    const cached = this.#historyFactsCache;
    if (version !== null && cached?.database === database && cached.version === version
      && cached.excluded === excluded) {
      measurements.historyFactCacheHit = 1;
      return cached.facts;
    }
    const facts = this.#readAuthObservations(database, this.#readAll(database, excluded, excludeJournalCopies));
    this.#historyFactsCache = version !== null && factSnapshotBytes(facts) <= PROJECTION_FACT_CACHE_BYTE_LIMIT
      ? { database, version, excluded, facts } : null;
    if (measurements) measurements.historyFactCacheHit = 0;
    return facts;
  }

  // Disposable read model for repeated journal projections. The revision is
  // maintained by SQLite triggers, so writes from another connection are
  // observed without rereading every fact after an unrelated journal edit.
  projectionFactsIdentity() {
    return this.#enqueue(database => {
      const values = Object.fromEntries(database.prepare(`
        SELECT key, value FROM usage_sync_meta
        WHERE key IN ('facts_revision', 'local_store_generation')
      `).all().map(row => [row.key, String(row.value ?? "")]));
      return { revision: values.facts_revision ?? "", generation: values.local_store_generation ?? "" };
    });
  }

  #projectionFactsRevision(database) {
    return String(database.prepare("SELECT value FROM usage_sync_meta WHERE key = 'facts_revision'")
      .get()?.value ?? "");
  }

  projectionFacts({ excludedDeviceId = "" } = {}) {
    const excluded = String(excludedDeviceId ?? "").trim();
    return this.#enqueue((database) => {
      database.exec("BEGIN");
      try {
        const revision = this.#projectionFactsRevision(database);
        const generation = this.#localStoreGeneration(database);
        if (revision && this.#projectionFactsCache?.revision === revision
          && this.#projectionFactsCache?.generation === generation
          && this.#projectionFactsCache.excluded === excluded) {
          database.exec("COMMIT");
          return { facts: this.#projectionFactsCache.facts, sourceRead: false,
            cacheBytes: this.#projectionFactsCache.cacheBytes, cacheRetained: true, revision, generation };
        }
        const facts = this.#readAll(database, excluded);
        this.#readAuthObservations(database, facts);
        this.#readLimitObservations(database, facts);
        // Count the JSON array brackets and separators without allocating a second copy of the snapshot.
        let cacheBytes = 2 + Math.max(0, facts.length - 1);
        for (const fact of facts) cacheBytes += Buffer.byteLength(JSON.stringify(fact));
        const cacheRetained = cacheBytes <= PROJECTION_FACT_CACHE_BYTE_LIMIT;
        database.exec("COMMIT");
        this.#projectionFactsCache = cacheRetained ? { revision, generation, excluded, facts, cacheBytes } : null;
        return { facts, sourceRead: true, cacheBytes, cacheRetained, revision, generation };
      } catch (error) {
        if (database.isTransaction) database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  usageSyncState() {
    return this.#enqueue((database) => {
      const facts = this.#readFacts(database);
      return {
        localStoreGeneration: this.#localStoreGeneration(database),
        factSummary: usageFactSummary(facts),
      };
    });
  }

  journalTurns(options = {}) {
    return this.#enqueue((database) => this.#journalDelta(database, options).turns);
  }

  usageSyncSnapshot({
    deviceLabel = "",
    afterObservedAt = "",
    afterJournalRevision = 0,
    ownFactsOnly = false,
  } = {}) {
    return this.#enqueue((database) => {
      // Usage facts never consume message/diff/tool content. Keep that content
      // in SQLite instead of materializing it for every full export/recovery.
      const delta = this.#journalDelta(database, { afterObservedAt, afterJournalRevision, usageOnly: true });
      const snapshot = usageSyncSnapshotFromLedger(delta.turns, {
        deviceId: this.#deviceId,
        deviceLabel,
        afterObservedAt: delta.revisionCursor ? "" : afterObservedAt,
        defaultRuntimeHomeIds: this.#defaultRuntimeHomeIds,
      });
      // A cursor snapshot exports only its journal delta, so stored sync events are
      // not read for it; auth and limit facts are exported in every snapshot.
      const storeTurns = (afterObservedAt || afterJournalRevision) ? [] : this.#readAll(database)
        .filter((event) => !ownFactsOnly || event.deviceId === this.#deviceId);
      const authObservations = this.#readAuthObservations(database)
        .filter((fact) => !ownFactsOnly || fact.deviceId === this.#deviceId);
      const limitObservations = this.#readLimitObservations(database)
        .filter((fact) => !ownFactsOnly || fact.deviceId === this.#deviceId);
      return {
        ...snapshot,
        events: [
          ...mergeUsageSyncEvents(storeTurns, snapshot.events),
          ...authObservations,
          ...limitObservations,
        ],
        journalRevision: delta.journalRevision,
        selectedJournalRecords: delta.selectedJournalRecords,
        materializedRecordJsonBytes: delta.materializedRecordJsonBytes,
        journalSelectionMode: delta.journalSelectionMode,
      };
    });
  }

  importSnapshot(remoteSnapshot) {
    return this.#enqueue((database) => {
      const before = this.#countFacts(database);
      const events = Array.isArray(remoteSnapshot)
        ? remoteSnapshot
        : remoteSnapshot?.events ?? [];
      const normalized = events.map(normalizeUsageFact).filter(Boolean);
      const result = this.#upsertFacts(database, normalized);
      return {
        imported: true,
        before,
        after: this.#countFacts(database),
        added: result.added,
        updated: result.updated,
        file: this.#databaseFile,
      };
    });
  }

  ensureTurnFact(value) {
    const event = normalizeUsageSyncEvent(value);
    if (!event || !this.#deviceId || event.deviceId !== this.#deviceId) {
      throw new Error("local usage turn fact identity is required");
    }
    return this.#enqueue((database) => {
      const cache = this.#projectionFactsCache;
      const result = cache?.excluded === event.deviceId
        ? this.#upsertExcludedLocalTurnFact(database, event, cache)
        : this.#upsert(database, [event], { authoritativeLocal: true });
      return { ensured: true, added: result.added, updated: result.updated, file: this.#databaseFile };
    });
  }

  #upsertExcludedLocalTurnFact(database, event, cache) {
    database.exec("BEGIN IMMEDIATE");
    try {
      // Other connections still use the global trigger revision. Advance the
      // cached receipt only across this writer's own excluded change.
      const oldDevice = database.prepare("SELECT device_id FROM usage_sync_events WHERE event_id = ?")
        .get(event.eventId)?.device_id;
      const retain = (oldDevice === undefined || oldDevice === event.deviceId)
        && cache.revision === this.#projectionFactsRevision(database)
        && cache.generation === this.#localStoreGeneration(database);
      const result = this.#upsert(database, [event], { transaction: false, authoritativeLocal: true });
      const revision = retain ? this.#projectionFactsRevision(database) : null;
      database.exec("COMMIT");
      this.#projectionFactsCache = revision ? { ...cache, revision } : null;
      return result;
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    }
  }

  reconcileSnapshot(remoteSnapshot) {
    return this.#enqueue((database) => {
      const before = this.#countFacts(database);
      const events = Array.isArray(remoteSnapshot)
        ? remoteSnapshot
        : remoteSnapshot?.events ?? [];
      const normalized = events.map(normalizeUsageFact).filter(Boolean);
      const remoteIds = new Set(normalized.map(usageFactIdentity).filter(Boolean));
      let pruned = 0;
      let result = { added: 0, updated: 0 };
      database.exec("BEGIN IMMEDIATE");
      try {
        result = this.#upsertFacts(database, normalized, { transaction: false });
        for (const [table, idColumn] of [
          ["usage_sync_events", "event_id"],
          ["usage_auth_observations", "observation_id"],
          ["usage_limit_observations", "observation_id"],
        ]) {
          const rows = database.prepare(`
            SELECT ${idColumn} AS id
            FROM ${table}
            WHERE device_id <> ?
          `).all(this.#deviceId);
          const stale = rows.map((row) => row.id).filter((id) => !remoteIds.has(id));
          for (let index = 0; index < stale.length; index += UPSERT_CHUNK) {
            const slice = stale.slice(index, index + UPSERT_CHUNK);
            if (!slice.length) continue;
            const placeholders = slice.map(() => "?").join(",");
            pruned += Number(database.prepare(`
              DELETE FROM ${table} WHERE ${idColumn} IN (${placeholders})
            `).run(...slice)?.changes ?? 0);
          }
        }
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
      return {
        imported: true,
        reconciled: true,
        before,
        after: this.#countFacts(database),
        added: result.added,
        updated: result.updated,
        pruned,
        file: this.#databaseFile,
      };
    });
  }

  replaceEvents(events) {
    return this.#enqueue((database) => {
      database.exec("BEGIN IMMEDIATE");
      try {
        database.exec("DELETE FROM usage_sync_events");
        database.exec("DELETE FROM usage_auth_observations");
        database.exec("DELETE FROM usage_limit_observations");
        this.#upsertFacts(database, events, { transaction: false });
        database.exec("COMMIT");
        return { replaced: this.#count(database), file: this.#databaseFile };
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  /**
   * Re-homes locally recorded events from a superseded device id onto the
   * durable identity. The event id identifies the turn, not the device, so it
   * survives the move and a turn already present under the new identity
   * collapses into a single event instead of being counted twice.
   */
  adoptDeviceIds(legacyDeviceIds = []) {
    return this.#enqueue((database) => {
      const legacy = [...new Set(
        (Array.isArray(legacyDeviceIds) ? legacyDeviceIds : [])
          .map((value) => String(value ?? "").trim())
          .filter((value) => value && value !== this.#deviceId),
      )];
      const before = this.#count(database);
      if (!legacy.length || !this.#deviceId) {
        return { migrated: 0, before, after: before, file: this.#databaseFile };
      }
      const placeholders = legacy.map(() => "?").join(",");
      const statement = database.prepare(`
        UPDATE usage_sync_events SET device_id = ? WHERE device_id IN (${placeholders})
      `);
      database.exec("BEGIN IMMEDIATE");
      let migrated = 0;
      try {
        migrated = Number(statement.run(this.#deviceId, ...legacy)?.changes ?? 0);
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
      return { migrated, before, after: this.#count(database), file: this.#databaseFile };
    });
  }

  exportSnapshot(turns = {}, { exportedAt = new Date().toISOString(), deviceLabel = "" } = {}) {
    return usageSyncSnapshotFromLedger(turns, {
      deviceId: this.#deviceId,
      deviceLabel,
      exportedAt,
    });
  }

  async close() {
    this.#closed = true;
    await this.#tail.catch(() => {});
    this.#database?.close();
    this.#database = null;
  }
}

export { USAGE_SYNC_SNAPSHOT_VERSION };
