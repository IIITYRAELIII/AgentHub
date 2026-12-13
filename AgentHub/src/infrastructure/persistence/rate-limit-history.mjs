import { createReadStream } from "node:fs";
import { randomUUID } from "node:crypto";
import { appendFile, copyFile, mkdir, readFile, rm, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

import { writeTextAtomic } from "./state-store.mjs";
import { AsyncSqliteMutationQueue } from "./async-sqlite-mutation-queue.mjs";
import { codexUsageAccount } from "../../domain/usage-account-identity.mjs";

const RANGE_MILLISECONDS = Object.freeze({
  "6h": 6 * 60 * 60_000,
  "24h": 24 * 60 * 60_000,
  "7d": 7 * 24 * 60 * 60_000,
  "15d": 15 * 24 * 60 * 60_000,
  "30d": 30 * 24 * 60 * 60_000,
  all: null,
});
const SQLITE_BUSY_TIMEOUT_MS = 3_935;

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

const CSV_COLUMNS = [
  "observedAt",
  "provider",
  "accountKey",
  "accountLabel",
  "accountPlan",
  "limitId",
  "limitName",
  "window",
  "usedPercent",
  "remainingPercent",
  "resetsAt",
  "reachedType",
];

export function codexAccountDimension(value) {
  return codexUsageAccount(value) ?? { key: "", label: "", type: "", planType: "" };
}

function storedAccountDimension(value) {
  if (!value || typeof value !== "object") return codexAccountDimension(null);
  const key = String(value.key ?? value.accountKey ?? "").trim();
  if (!key) return codexAccountDimension(value);
  return {
    key,
    label: String(value.label ?? value.accountLabel ?? "").trim(),
    type: String(value.type ?? value.accountType ?? "").trim(),
    planType: String(value.planType ?? value.accountPlan ?? "").trim(),
  };
}

function accountRecordFields(value) {
  const account = storedAccountDimension(value);
  return account.key ? {
    accountKey: account.key,
    accountLabel: account.label,
    accountPlan: account.planType,
  } : {};
}

function accountSnapshot(value) {
  const account = storedAccountDimension(value);
  return account.key ? account : null;
}

function csvRows(rows, { header = false } = {}) {
  const lines = header ? [CSV_COLUMNS.join(",")] : [];
  for (const row of rows) lines.push(CSV_COLUMNS.map((column) => csvCell(row[column])).join(","));
  return lines;
}

function limitBuckets(result) {
  if (result?.rateLimitsByLimitId) return Object.values(result.rateLimitsByLimitId);
  return result?.rateLimits ? [result.rateLimits] : [];
}

function limitName(bucket) {
  const source = String(bucket?.limitName ?? bucket?.limitId ?? "CODEX");
  const id = String(bucket?.limitId ?? source).toLowerCase();
  if (id === "codex") return "CODEX";
  if (id === "spark" || source.toLowerCase().includes("spark")) return "Spark";
  return source;
}

function isoFromEpochSeconds(value) {
  const milliseconds = Number(value) * 1000;
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return null;
  return new Date(milliseconds).toISOString();
}

function downsample(points, maximum) {
  if (points.length <= maximum) return points;
  if (maximum <= 2) return [points[0], points.at(-1)].slice(0, maximum);
  const sampled = [points[0]];
  const interior = maximum - 2;
  const step = (points.length - 2) / interior;
  for (let index = 0; index < interior; index += 1) {
    sampled.push(points[1 + Math.min(points.length - 3, Math.round(index * step))]);
  }
  sampled.push(points.at(-1));
  return sampled;
}

export function normalizeRateLimitRange(value) {
  const range = String(value ?? "24h").trim().toLowerCase();
  return Object.hasOwn(RANGE_MILLISECONDS, range) ? range : "24h";
}

function rateLimitRangeStartMs(range, nowMs) {
  if (range === "15d") {
    const start = new Date(nowMs);
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 14);
    return start.getTime();
  }
  const duration = RANGE_MILLISECONDS[range];
  return duration == null ? null : nowMs - duration;
}

export function rateLimitResetCreditSummary(result, nowMs = Date.now()) {
  const resetCredits = result?.rateLimitResetCredits;
  const credits = Array.isArray(resetCredits?.credits) ? resetCredits.credits : [];
  const available = credits.filter((credit) => (
    String(credit?.status ?? "available").toLowerCase() === "available"
  ));
  const expiries = available
    .map((credit) => Number(credit?.expiresAt) * 1000)
    .filter((expiresAt) => Number.isFinite(expiresAt) && expiresAt > nowMs)
    .sort((left, right) => left - right);
  const explicitCount = Number(resetCredits?.availableCount);
  return {
    availableCount: Number.isFinite(explicitCount) ? explicitCount : available.length || null,
    nearestExpiresAt: expiries.length ? new Date(expiries[0]).toISOString() : null,
  };
}

export function codexRateLimitRows(result, observedAt = new Date().toISOString(), account = null) {
  const rows = [];
  for (const bucket of limitBuckets(result)) {
    for (const [windowName, window] of [["primary", bucket.primary], ["secondary", bucket.secondary]]) {
      if (!window) continue;
      const usedPercent = Number(window.usedPercent);
      rows.push({
        observedAt,
        provider: "codex",
        ...accountRecordFields(account),
        limitId: String(bucket.limitId ?? bucket.limitName ?? "codex"),
        limitName: String(bucket.limitName ?? ""),
        window: windowName,
        usedPercent: Number.isFinite(usedPercent) ? usedPercent : "",
        remainingPercent: Number.isFinite(usedPercent) ? Math.max(0, 100 - usedPercent) : "",
        resetsAt: window.resetsAt ?? "",
        reachedType: bucket.rateLimitReachedType ?? "",
      });
    }
  }
  return rows;
}

function claudeLimitId(limit) {
  const model = String(limit?.model ?? "").trim();
  if (model) {
    const slug = model.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/gu, "");
    return `claude:model:${slug || "unknown"}`;
  }
  return String(limit?.kind ?? "").toLowerCase() === "session"
    ? "claude:session"
    : "claude:week";
}

function claudeWindowName(limit) {
  if (limit?.model) return String(limit.model);
  return String(limit?.kind ?? "").toLowerCase() === "session" ? "session" : "week";
}

export function claudeRateLimitRows(limits, observedAt = new Date().toISOString()) {
  return (Array.isArray(limits) ? limits : []).flatMap((limit) => {
    const usedPercent = Number(limit?.usedPercent);
    if (!Number.isFinite(usedPercent)) return [];
    return [{
      observedAt,
      provider: "claude",
      limitId: claudeLimitId(limit),
      limitName: "CLAUDE",
      window: claudeWindowName(limit),
      usedPercent,
      remainingPercent: Math.max(0, 100 - usedPercent),
      resetsAt: limit?.resetsText ?? "",
      reachedType: "",
    }];
  });
}

export async function appendRateLimitRows(filePath, rows) {
  if (!rows.length) return 0;
  const resolved = path.resolve(filePath);
  await mkdir(path.dirname(resolved), { recursive: true });
  let exists = true;
  try {
    exists = (await stat(resolved)).size > 0;
  } catch (error) {
    if (error?.code === "ENOENT") exists = false;
    else throw error;
  }
  const lines = csvRows(rows, { header: !exists });
  await appendFile(resolved, `${lines.join("\n")}\n`, "utf8");
  return rows.length;
}

export async function appendRawRateLimitSnapshot(
  filePath,
  response,
  observedAt = new Date().toISOString(),
  provider = "codex",
  account = null,
) {
  const resolved = path.resolve(filePath);
  await mkdir(path.dirname(resolved), { recursive: true });
  const record = {
    observedAt,
    provider: String(provider || "codex").toLowerCase(),
    ...(accountSnapshot(account) ? { account: accountSnapshot(account) } : {}),
    response,
  };
  await appendFile(resolved, `${JSON.stringify(record)}\n`, "utf8");
  return record;
}

export async function readRateLimitHistory(
  filePath,
  {
    range = "24h",
    nowMs = Date.now(),
    maxPointsPerSeries = 600,
  } = {},
) {
  const normalizedRange = normalizeRateLimitRange(range);
  const fromMs = rateLimitRangeStartMs(normalizedRange, nowMs);
  const maximum = Math.max(50, Math.min(1_200, Number(maxPointsPerSeries) || 600));
  const series = new Map();
  let resetCredits = { availableCount: null, nearestExpiresAt: null };
  let latestCodexObservedAt = "";
  let currentAccount = null;

  let input;
  try {
    input = createReadStream(path.resolve(filePath), { encoding: "utf8" });
    await new Promise((resolve, reject) => {
      input.once("open", resolve);
      input.once("error", reject);
    });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {
        range: normalizedRange,
        from: fromMs == null ? null : new Date(fromMs).toISOString(),
        to: new Date(nowMs).toISOString(),
        series: [],
        resetCredits,
        currentAccount,
      };
    }
    throw error;
  }

  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const observedMs = Date.parse(record?.observedAt ?? "");
    if (!Number.isFinite(observedMs)) continue;
    const provider = String(record?.provider ?? "codex").toLowerCase();
    const account = accountSnapshot(record?.account);
    if (provider === "codex"
      && (!latestCodexObservedAt || observedMs >= Date.parse(latestCodexObservedAt))) {
      latestCodexObservedAt = new Date(observedMs).toISOString();
      resetCredits = rateLimitResetCreditSummary(record?.response, nowMs);
      currentAccount = account;
    }
    if ((fromMs != null && observedMs < fromMs) || observedMs > nowMs) continue;
    if (provider === "claude") {
      const limits = Array.isArray(record?.response?.limits) ? record.response.limits : [];
      for (const limit of limits) {
        const usedPercent = Number(limit?.usedPercent);
        if (!Number.isFinite(usedPercent)) continue;
        const id = claudeLimitId(limit);
        if (!series.has(id)) {
          series.set(id, {
            id,
            name: "CLAUDE",
            window: claudeWindowName(limit),
            points: [],
          });
        }
        series.get(id).points.push({
          at: new Date(observedMs).toISOString(),
          usedPercent,
          remainingPercent: Math.max(0, 100 - usedPercent),
          resetsText: String(limit?.resetsText ?? ""),
        });
      }
      continue;
    }
    for (const bucket of limitBuckets(record?.response)) {
      for (const [windowName, window] of [["primary", bucket?.primary], ["secondary", bucket?.secondary]]) {
        const usedPercent = Number(window?.usedPercent);
        if (!Number.isFinite(usedPercent)) continue;
        const baseId = `${String(bucket?.limitId ?? bucket?.limitName ?? "codex")}:${windowName}`;
        const id = account?.key ? `${baseId}@${account.key}` : baseId;
        if (!series.has(id)) {
          series.set(id, {
            id,
            baseId,
            name: limitName(bucket),
            window: windowName,
            ...(account ? {
              accountKey: account.key,
              accountLabel: account.label,
              accountPlan: account.planType,
            } : {}),
            points: [],
          });
        }
        series.get(id).points.push({
          at: new Date(observedMs).toISOString(),
          usedPercent,
          remainingPercent: Math.max(0, 100 - usedPercent),
          windowDurationMins: Number(window?.windowDurationMins) || null,
          resetsAt: isoFromEpochSeconds(window?.resetsAt),
        });
      }
    }
  }

  return {
    range: normalizedRange,
    from: fromMs == null ? null : new Date(fromMs).toISOString(),
    to: new Date(nowMs).toISOString(),
    series: [...series.values()]
      .sort((left, right) => (
        left.name === "CODEX" ? -1 : right.name === "CODEX" ? 1 : left.name.localeCompare(right.name)
      ))
      .map((item) => ({
        ...item,
        points: downsample(
          item.points.sort((left, right) => Date.parse(left.at) - Date.parse(right.at)),
          maximum,
        ),
      })),
    resetCredits,
    currentAccount,
  };
}

function historyFromRecords(records, {
  range = "24h",
  nowMs = Date.now(),
  maxPointsPerSeries = 600,
} = {}) {
  const normalizedRange = normalizeRateLimitRange(range);
  const fromMs = rateLimitRangeStartMs(normalizedRange, nowMs);
  const maximum = Math.max(50, Math.min(1_200, Number(maxPointsPerSeries) || 600));
  const series = new Map();
  let resetCredits = { availableCount: null, nearestExpiresAt: null };
  let latestCodexObservedMs = -Infinity;
  let currentAccount = null;

  for (const record of records) {
    const observedMs = Date.parse(record?.observedAt ?? "");
    if (!Number.isFinite(observedMs)) continue;
    const provider = String(record?.provider ?? "codex").toLowerCase();
    const account = accountSnapshot(record?.account);
    if (provider === "codex" && observedMs >= latestCodexObservedMs) {
      latestCodexObservedMs = observedMs;
      resetCredits = rateLimitResetCreditSummary(record?.response, nowMs);
      currentAccount = account;
    }
    if ((fromMs != null && observedMs < fromMs) || observedMs > nowMs) continue;
    if (provider === "claude") {
      const limits = Array.isArray(record?.response?.limits) ? record.response.limits : [];
      for (const limit of limits) {
        const usedPercent = Number(limit?.usedPercent);
        if (!Number.isFinite(usedPercent)) continue;
        const id = claudeLimitId(limit);
        if (!series.has(id)) {
          series.set(id, { id, name: "CLAUDE", window: claudeWindowName(limit), points: [] });
        }
        series.get(id).points.push({
          at: new Date(observedMs).toISOString(),
          usedPercent,
          remainingPercent: Math.max(0, 100 - usedPercent),
          resetsText: String(limit?.resetsText ?? ""),
        });
      }
      continue;
    }
    for (const bucket of limitBuckets(record?.response)) {
      for (const [windowName, window] of [["primary", bucket?.primary], ["secondary", bucket?.secondary]]) {
        const usedPercent = Number(window?.usedPercent);
        if (!Number.isFinite(usedPercent)) continue;
        const baseId = `${String(bucket?.limitId ?? bucket?.limitName ?? "codex")}:${windowName}`;
        if (!series.has(baseId)) {
          series.set(baseId, {
            id: baseId,
            baseId,
            name: limitName(bucket),
            window: windowName,
            points: [],
          });
        }
        series.get(baseId).points.push({
          at: new Date(observedMs).toISOString(),
          usedPercent,
          remainingPercent: Math.max(0, 100 - usedPercent),
          windowDurationMins: Number(window?.windowDurationMins) || null,
          resetsAt: isoFromEpochSeconds(window?.resetsAt),
          ...(account ? {
            accountKey: account.key,
            accountLabel: account.label,
            accountPlan: account.planType,
          } : {}),
        });
      }
    }
  }
  return {
    range: normalizedRange,
    from: fromMs == null ? null : new Date(fromMs).toISOString(),
    to: new Date(nowMs).toISOString(),
    series: [...series.values()]
      .sort((left, right) => (
        left.name === "CODEX" ? -1 : right.name === "CODEX" ? 1 : left.name.localeCompare(right.name)
      ))
      .map((item) => ({
        ...item,
        points: downsample(
          item.points.sort((left, right) => Date.parse(left.at) - Date.parse(right.at)),
          maximum,
        ),
      })),
    resetCredits,
    currentAccount,
  };
}

export function accountActivityFromSnapshots(snapshots = [], {
  fromMs = null,
  toMs = Date.now(),
} = {}) {
  const lowerBound = Number.isFinite(Number(fromMs)) ? Number(fromMs) : -Infinity;
  const upperBound = Number.isFinite(Number(toMs)) ? Number(toMs) : Date.now();
  const ordered = snapshots
    .map((snapshot) => ({
      atMs: Number.isFinite(Number(snapshot?.observedMs))
        ? Number(snapshot.observedMs)
        : Date.parse(snapshot?.observedAt ?? ""),
      account: accountSnapshot(snapshot?.account),
    }))
    .filter((snapshot) => Number.isFinite(snapshot.atMs) && snapshot.atMs <= upperBound)
    .sort((left, right) => left.atMs - right.atMs);
  const accounts = new Map();
  const activity = new Map();
  let active = null;
  let activeFrom = null;

  const closeActive = (atMs) => {
    if (!active || activeFrom == null) return;
    const from = Math.max(activeFrom, lowerBound);
    const to = Math.min(atMs, upperBound);
    if (to > from) {
      if (!activity.has(active.key)) activity.set(active.key, []);
      activity.get(active.key).push({
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
      });
    }
  };

  for (const snapshot of ordered) {
    const nextKey = snapshot.account?.key ?? "";
    const activeKey = active?.key ?? "";
    if (nextKey === activeKey) {
      if (snapshot.account) accounts.set(snapshot.account.key, snapshot.account);
      continue;
    }
    closeActive(snapshot.atMs);
    active = snapshot.account;
    activeFrom = snapshot.atMs;
    if (active) accounts.set(active.key, active);
  }
  closeActive(upperBound);

  return {
    accounts: [...accounts.values()].map((account) => ({
      key: account.key,
      label: account.label,
      type: account.type,
      planType: account.planType,
    })),
    activity: [...activity.entries()].map(([accountKey, intervals]) => ({
      accountKey,
      intervals,
    })),
  };
}

function configureRateLimitDatabase(database) {
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 0;
    CREATE TABLE IF NOT EXISTS rate_limit_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      observed_at TEXT NOT NULL,
      observed_ms INTEGER NOT NULL,
      provider TEXT NOT NULL,
      account_key TEXT NOT NULL DEFAULT '',
      account_label TEXT NOT NULL DEFAULT '',
      account_type TEXT NOT NULL DEFAULT '',
      account_plan TEXT NOT NULL DEFAULT '',
      response_json TEXT NOT NULL,
      rows_json TEXT NOT NULL,
      UNIQUE(provider, account_key, observed_at, response_json)
    );
    CREATE TABLE IF NOT EXISTS rate_limit_store_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS rate_limit_account_events (
      observed_ms INTEGER PRIMARY KEY,
      observed_at TEXT NOT NULL,
      account_key TEXT NOT NULL,
      account_label TEXT NOT NULL,
      account_type TEXT NOT NULL,
      account_plan TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual'
    ) WITHOUT ROWID;
  `);
  const schema = database.prepare(`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'rate_limit_snapshots'
  `).get();
  const columns = new Set(database.prepare("PRAGMA table_info(rate_limit_snapshots)")
    .all().map((column) => String(column.name)));
  const compactSchema = String(schema?.sql ?? "").replaceAll(/\s+/gu, "");
  const currentAccountSchema = ["account_key", "account_label", "account_type", "account_plan"]
    .every((column) => columns.has(column))
    && /UNIQUE\(provider,account_key,observed_at,response_json\)/u.test(compactSchema);
  if (!currentAccountSchema) {
    const accountKey = columns.has("account_key") ? "account_key" : "''";
    const accountLabel = columns.has("account_label") ? "account_label" : "''";
    const accountType = columns.has("account_type") ? "account_type" : "''";
    const accountPlan = columns.has("account_plan") ? "account_plan" : "''";
    database.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE rate_limit_snapshots_rebuilt (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        observed_at TEXT NOT NULL,
        observed_ms INTEGER NOT NULL,
        provider TEXT NOT NULL,
        account_key TEXT NOT NULL DEFAULT '',
        account_label TEXT NOT NULL DEFAULT '',
        account_type TEXT NOT NULL DEFAULT '',
        account_plan TEXT NOT NULL DEFAULT '',
        response_json TEXT NOT NULL,
        rows_json TEXT NOT NULL,
        UNIQUE(provider, account_key, observed_at, response_json)
      );
      INSERT OR IGNORE INTO rate_limit_snapshots_rebuilt
        (id, observed_at, observed_ms, provider, account_key, account_label,
         account_type, account_plan, response_json, rows_json)
      SELECT id, observed_at, observed_ms, provider, ${accountKey}, ${accountLabel},
        ${accountType}, ${accountPlan}, response_json, rows_json
      FROM rate_limit_snapshots;
      DROP TABLE rate_limit_snapshots;
      ALTER TABLE rate_limit_snapshots_rebuilt RENAME TO rate_limit_snapshots;
      CREATE INDEX rate_limit_snapshots_observed_idx
        ON rate_limit_snapshots(observed_ms, provider, account_key);
      COMMIT;
    `);
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS rate_limit_snapshots_observed_idx
      ON rate_limit_snapshots(observed_ms, provider, account_key);
    CREATE INDEX IF NOT EXISTS rate_limit_snapshots_account_latest_idx
      ON rate_limit_snapshots(provider, account_key, observed_ms DESC, id DESC);
  `);
}

export function readRateLimitHistoryFromDatabase(database, options = {}) {
  const normalizedRange = normalizeRateLimitRange(options.range);
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const fromMs = rateLimitRangeStartMs(normalizedRange, nowMs);
  const maximum = Math.max(50, Math.min(1_200, Number(options.maxPointsPerSeries) || 600));
  const timeClause = fromMs == null
    ? "observed_ms <= ?"
    : "observed_ms BETWEEN ? AND ?";
  const timeParameters = fromMs == null ? [nowMs] : [fromMs, nowMs];
  // Each snapshot contains all series for its provider. Sample each
  // provider independently in SQL, retaining the first and last sample
  // and at most `maximum` snapshots per provider/account. Read the full
  // payload only after the SQL windows have selected representative IDs.
  const rows = options.activityOnly ? null : database.prepare(`
    WITH filtered AS (
      SELECT id, observed_ms, provider, account_key
      FROM rate_limit_snapshots INDEXED BY rate_limit_snapshots_observed_idx
      WHERE ${timeClause}
    ), numbered AS (
      SELECT *,
        ROW_NUMBER() OVER (
          PARTITION BY provider, account_key ORDER BY observed_ms, id
        ) AS sequence_number,
        COUNT(*) OVER (PARTITION BY provider, account_key) AS total_count
      FROM filtered
    ), representatives AS (
      SELECT id, observed_ms FROM numbered
      WHERE total_count <= ? OR sequence_number = 1
        OR CAST(((sequence_number - 1) * (? - 1)) / NULLIF(total_count - 1, 0) AS INTEGER)
          > CAST(((sequence_number - 2) * (? - 1)) / NULLIF(total_count - 1, 0) AS INTEGER)
    )
    SELECT snapshot.id, snapshot.observed_at, snapshot.provider, snapshot.account_key,
      snapshot.account_label, snapshot.account_type, snapshot.account_plan, snapshot.response_json
    FROM representatives
    CROSS JOIN rate_limit_snapshots AS snapshot ON snapshot.id = representatives.id
    ORDER BY representatives.observed_ms, representatives.id
  `).all(...timeParameters, maximum, maximum, maximum);
  const latestCodex = options.activityOnly ? null : database.prepare(`
    SELECT id, observed_at, provider, account_key, account_label, account_type,
      account_plan, response_json FROM rate_limit_snapshots
    WHERE id = (
      SELECT id FROM rate_limit_snapshots INDEXED BY rate_limit_snapshots_observed_idx
      WHERE provider = 'codex' AND observed_ms <= ?
      ORDER BY observed_ms DESC, id DESC LIMIT 1
    )
  `).get(nowMs);
  let history;
  if (rows) {
    if (latestCodex && !rows.some((row) => row.id === latestCodex.id)) rows.unshift(latestCodex);
    history = historyFromRecords(rows.map((row) => ({
      observedAt: row.observed_at,
      provider: row.provider,
      account: row.account_key ? {
        key: row.account_key,
        label: row.account_label,
        type: row.account_type,
        planType: row.account_plan,
      } : null,
      response: JSON.parse(row.response_json),
    })), { ...options, range: normalizedRange, nowMs });
    if (options.currentOnly) {
      return { ...history, series: history.series.map(series => ({
        ...series,
        points: [...new Map(series.points.map(point => [point.accountKey ?? "", point])).values()]
          .sort((left, right) => left.at.localeCompare(right.at)),
      })) };
    }
  }
  // For a bounded range, only the last event at/before its start can
  // influence the first transition. Keep the historical -1 cutoff for all.
  const cutoff = fromMs ?? -1;
  const boundary = database.prepare(`
    WITH snapshot_seed AS (
      SELECT observed_ms, id AS stable_order, 0 AS event_priority
      FROM rate_limit_snapshots INDEXED BY rate_limit_snapshots_observed_idx
      WHERE provider = 'codex' AND observed_ms <= :cutoff
      ORDER BY observed_ms DESC, id DESC LIMIT 1
    ), manual_seed AS (
      SELECT observed_ms, observed_ms AS stable_order, 1 AS event_priority
      FROM rate_limit_account_events WHERE observed_ms <= :cutoff
      ORDER BY observed_ms DESC LIMIT 1
    ), seed AS (
      SELECT * FROM snapshot_seed UNION ALL SELECT * FROM manual_seed
      ORDER BY observed_ms DESC, event_priority DESC, stable_order DESC LIMIT 1
    )
    SELECT seed.observed_ms,
      COALESCE(snapshot.account_key, manual.account_key) AS account_key
    FROM seed
    LEFT JOIN rate_limit_snapshots AS snapshot
      ON seed.event_priority = 0 AND snapshot.id = seed.stable_order
    LEFT JOIN rate_limit_account_events AS manual
      ON seed.event_priority = 1 AND manual.observed_ms = seed.stable_order
  `).get({ cutoff });
  const seed = fromMs == null ? null : boundary;

  // The time index covers the window inputs, including snapshot rowid.
  // Fetch display metadata only for changes and the latest row per account.
  const accountTimeline = (timeFilter) => `
    SELECT observed_ms, account_key, 0 AS event_priority, id AS stable_order
    FROM rate_limit_snapshots INDEXED BY rate_limit_snapshots_observed_idx
    WHERE provider = 'codex' AND ${timeFilter}
    UNION ALL
    SELECT observed_ms, account_key, 1 AS event_priority, observed_ms AS stable_order
    FROM rate_limit_account_events WHERE ${timeFilter}
  `;
  const transitions = database.prepare(`
    WITH timeline AS (${accountTimeline("observed_ms > :cutoff AND observed_ms <= :now")}),
    ordered AS (
      SELECT *,
        LAG(account_key, 1, :boundaryKey) OVER (
          ORDER BY observed_ms, event_priority, stable_order
        ) AS previous_account_key
      FROM timeline
    )
    SELECT observed_ms, account_key
    FROM ordered
    WHERE previous_account_key IS NULL OR account_key <> previous_account_key
    ORDER BY observed_ms, event_priority, stable_order
  `).all({ cutoff, now: nowMs, boundaryKey: boundary?.account_key ?? null });
  const accountActivity = accountActivityFromSnapshots((seed ? [seed, ...transitions] : transitions).map((row) => ({
    observedMs: row.observed_ms,
    account: row.account_key ? { key: row.account_key } : null,
  })), { fromMs, toMs: nowMs }).activity;
  if (options.activityOnly) return { range: normalizedRange, accountActivity };
  const knownAccounts = database.prepare(`
    WITH snapshot_accounts AS (
      SELECT DISTINCT account_key FROM rate_limit_snapshots INDEXED BY rate_limit_snapshots_account_latest_idx
      WHERE provider = 'codex' AND account_key <> ''
    ), latest_ids AS (
      SELECT (
        SELECT id FROM rate_limit_snapshots INDEXED BY rate_limit_snapshots_account_latest_idx
        WHERE provider = 'codex' AND account_key = snapshot_accounts.account_key AND observed_ms <= :now
        ORDER BY observed_ms DESC, id DESC LIMIT 1
      ) AS id FROM snapshot_accounts
    ), timeline AS (
      SELECT snapshot.observed_ms, snapshot.account_key, 0 AS event_priority, snapshot.id AS stable_order
      FROM latest_ids CROSS JOIN rate_limit_snapshots AS snapshot ON snapshot.id = latest_ids.id
      UNION ALL
      SELECT observed_ms, account_key, 1, observed_ms FROM rate_limit_account_events
      WHERE observed_ms <= :now AND account_key <> ''
    ),
    ranked AS (
      SELECT *,
        ROW_NUMBER() OVER (
          PARTITION BY account_key
          ORDER BY observed_ms DESC, event_priority DESC, stable_order DESC
        ) AS account_sequence
      FROM timeline
    )
    SELECT ranked.account_key,
      COALESCE(snapshot.account_label, manual.account_label) AS account_label,
      COALESCE(snapshot.account_type, manual.account_type) AS account_type,
      COALESCE(snapshot.account_plan, manual.account_plan) AS account_plan
    FROM ranked
    LEFT JOIN rate_limit_snapshots AS snapshot
      ON ranked.event_priority = 0 AND snapshot.id = ranked.stable_order
    LEFT JOIN rate_limit_account_events AS manual
      ON ranked.event_priority = 1 AND manual.observed_ms = ranked.stable_order
    WHERE ranked.account_sequence = 1
    ORDER BY account_label, ranked.account_key
  `).all({ now: nowMs });
  return {
    ...history,
    accounts: knownAccounts.map((row) => ({
      key: row.account_key,
      label: row.account_label,
      type: row.account_type,
      planType: row.account_plan,
    })),
    accountActivity,
  };
}

function readRateLimitHistoryOffThread(databaseFile, options, timing) {
  return new Promise((resolve, reject) => {
    const dispatchedAt = timing ? performance.now() : 0;
    const worker = new Worker(new URL("./rate-limit-history-reader-worker.mjs", import.meta.url), {
      workerData: { databaseFile, options, trace: Boolean(timing) },
    });
    let reply;
    let messageAt;
    worker.once("message", (message) => {
      reply = message;
      if (!timing || !message.timing) return;
      messageAt = performance.now();
      const { startedAt, replyAt } = message.timing;
      // Sum attempts; the outer queue supplies retry time separately.
      timing.workerStartMs = (timing.workerStartMs ?? 0) + Math.max(0, startedAt - dispatchedAt);
      timing.workerReadMs = (timing.workerReadMs ?? 0) + Math.max(0, replyAt - startedAt);
      timing.workerReplyTransitMs = (timing.workerReplyTransitMs ?? 0) + Math.max(0, messageAt - replyAt);
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (messageAt !== undefined) {
        timing.workerExitAfterMessageMs = (timing.workerExitAfterMessageMs ?? 0) + performance.now() - messageAt;
      }
      if (code !== 0 || !reply) {
        reject(new Error(`Rate-limit history worker exited without a result (code ${code})`));
      } else if (reply.error) {
        reject(Object.assign(new Error(reply.error.message), {
          code: reply.error.code, errcode: reply.error.errcode,
        }));
      } else {
        resolve(reply.result);
      }
    });
  });
}

export class RateLimitHistoryStore {
  #database = null;
  #databaseFile;
  #rawFile;
  #csvFile;
  #afterRawExport;
  #tail = Promise.resolve();
  #mutations = new AsyncSqliteMutationQueue();
  #closed = false;
  #closing = null;

  constructor({ databaseFile, rawFile, csvFile, afterRawExport = null }) {
    this.#databaseFile = path.resolve(databaseFile);
    this.#rawFile = path.resolve(rawFile);
    this.#csvFile = path.resolve(csvFile);
    this.#afterRawExport = afterRawExport;
  }

  async #open() {
    if (this.#closed) throw new Error("Rate-limit history store is closed");
    if (this.#database) return this.#database;
    await mkdir(path.dirname(this.#databaseFile), { recursive: true });
    const database = new DatabaseSync(this.#databaseFile);
    this.#database = database;
    try {
      await this.#retryBusy(() => configureRateLimitDatabase(database));
      await this.#importLegacy();
      if (await this.#compatibilityExportsExist()
        && await this.#compatibilityExportRequired()) await this.#rebuildCompatibilityExports();
      return database;
    } catch (error) {
      this.#database = null;
      database.close();
      throw error;
    }
  }

  #retryBusy(operation, onTiming) {
    return this.#mutations.run(operation, { timeoutMs: SQLITE_BUSY_TIMEOUT_MS, onTiming });
  }

  async #importLegacy() {
    const database = this.#database;
    const imported = await this.#retryBusy(() => database.prepare(
      "SELECT value FROM rate_limit_store_meta WHERE key = 'legacy_imported'",
    ).get());
    if (imported) return false;
    const source = await readFile(this.#rawFile, "utf8").catch((error) => {
      if (error?.code === "ENOENT") return "";
      throw error;
    });
    return this.#retryBusy(() => {
      database.exec("BEGIN IMMEDIATE");
      try {
        const alreadyImported = database.prepare(
          "SELECT value FROM rate_limit_store_meta WHERE key = 'legacy_imported'",
        ).get();
        if (alreadyImported) {
          database.exec("COMMIT");
          return false;
        }
        const insert = database.prepare(`
          INSERT OR IGNORE INTO rate_limit_snapshots
            (observed_at, observed_ms, provider, account_key, account_label,
             account_type, account_plan, response_json, rows_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const line of source.split(/\r?\n/u).filter(Boolean)) {
          let record;
          try {
            record = JSON.parse(line);
          } catch {
            continue;
          }
          const observedAt = String(record?.observedAt ?? "");
          const observedMs = Date.parse(observedAt);
          if (!Number.isFinite(observedMs)) continue;
          const provider = String(record?.provider ?? "codex").toLowerCase();
          const response = record?.response ?? {};
          const account = accountSnapshot(record?.account);
          const rows = provider === "claude"
            ? claudeRateLimitRows(response?.limits, observedAt)
            : codexRateLimitRows(response, observedAt, account);
          insert.run(
            observedAt,
            observedMs,
            provider,
            account?.key ?? "",
            account?.label ?? "",
            account?.type ?? "",
            account?.planType ?? "",
            JSON.stringify(response),
            JSON.stringify(rows),
          );
        }
        database.prepare(`
          INSERT INTO rate_limit_store_meta (key, value) VALUES ('legacy_imported', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `).run(new Date().toISOString());
        database.prepare(`
          INSERT INTO rate_limit_store_meta (key, value) VALUES ('export_generation', '1')
          ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
        `).run();
        database.exec("COMMIT");
        return true;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  async #compatibilityExportRequired() {
    return this.#retryBusy(() => {
      const get = this.#database.prepare("SELECT value FROM rate_limit_store_meta WHERE key = ?");
      const current = String(get.get("export_generation")?.value ?? "0");
      const exported = String(get.get("compatibility_export_generation")?.value ?? "");
      return current !== exported;
    });
  }

  async #compatibilityExportsExist() {
    for (const file of [this.#rawFile, this.#csvFile]) {
      try {
        if ((await stat(file)).isFile()) return true;
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
    return false;
  }

  async #rebuildCompatibilityExports() {
    for (;;) {
      const { generation, snapshots } = await this.#retryBusy(() => {
        const generation = String(this.#database.prepare(
          "SELECT value FROM rate_limit_store_meta WHERE key = 'export_generation'",
        ).get()?.value ?? "0");
        const snapshots = this.#database.prepare(`
          SELECT observed_at, provider, account_key, account_label, account_type,
            account_plan, response_json, rows_json
          FROM rate_limit_snapshots ORDER BY observed_ms, id
        `).all();
        return { generation, snapshots };
      });
      const raw = snapshots.map((snapshot) => JSON.stringify({
        observedAt: snapshot.observed_at,
        provider: snapshot.provider,
        ...(snapshot.account_key ? { account: {
          key: snapshot.account_key,
          label: snapshot.account_label,
          type: snapshot.account_type,
          planType: snapshot.account_plan,
        } } : {}),
        response: JSON.parse(snapshot.response_json),
      }));
      const rows = snapshots.flatMap((snapshot) => JSON.parse(snapshot.rows_json));
      await mkdir(path.dirname(this.#rawFile), { recursive: true });
      await writeTextAtomic(this.#rawFile, raw.length ? `${raw.join("\n")}\n` : "", {
        temporaryFile: `${this.#rawFile}.${process.pid}.${randomUUID()}.tmp`,
      });
      await this.#afterRawExport?.();
      const csv = csvRows(rows, { header: true });
      await writeTextAtomic(this.#csvFile, `${csv.join("\n")}\n`, {
        temporaryFile: `${this.#csvFile}.${process.pid}.${randomUUID()}.tmp`,
      });
      const currentGeneration = await this.#retryBusy(() => String(this.#database.prepare(
        "SELECT value FROM rate_limit_store_meta WHERE key = 'export_generation'",
      ).get()?.value ?? "0"));
      if (generation !== currentGeneration) continue;
      await this.#retryBusy(() => this.#database.prepare(`
        INSERT INTO rate_limit_store_meta (key, value) VALUES ('compatibility_export_generation', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(generation));
      return;
    }
  }

  #enqueue(operation) {
    if (this.#closed || this.#closing) return Promise.reject(new Error("Rate-limit history store is closing or closed"));
    const queued = this.#tail.catch(() => {}).then(operation);
    this.#tail = queued;
    return queued;
  }

  record(response, observedAt = new Date().toISOString(), provider = "codex", accountSource = null) {
    return this.#enqueue(async () => {
      const database = await this.#open();
      const normalizedProvider = String(provider || "codex").toLowerCase();
      const account = normalizedProvider === "codex" ? accountSnapshot(accountSource) : null;
      const observedMs = Date.parse(observedAt);
      if (!Number.isFinite(observedMs)) throw new Error(`Invalid rate-limit timestamp: ${observedAt}`);
      const rows = normalizedProvider === "claude"
        ? claudeRateLimitRows(response?.limits, observedAt)
        : codexRateLimitRows(response, observedAt, account);
      const result = await this.#retryBusy(() => {
        database.exec("BEGIN IMMEDIATE");
        try {
          const result = database.prepare(`
            INSERT OR IGNORE INTO rate_limit_snapshots
              (observed_at, observed_ms, provider, account_key, account_label,
               account_type, account_plan, response_json, rows_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            observedAt,
            observedMs,
            normalizedProvider,
            account?.key ?? "",
            account?.label ?? "",
            account?.type ?? "",
            account?.planType ?? "",
            JSON.stringify(response),
            JSON.stringify(rows),
          );
          if (Number(result.changes) > 0) {
            database.prepare(`
              INSERT INTO rate_limit_store_meta (key, value) VALUES ('export_generation', '1')
              ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
            `).run();
          }
          database.exec("COMMIT");
          return result;
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
      });
      return { recorded: Number(result.changes) > 0, rows: rows.length };
    });
  }

  recordAccountEvent(accountSource, observedAt, source = "manual") {
    return this.#enqueue(async () => {
      const database = await this.#open();
      const account = accountSnapshot(accountSource);
      const observedMs = Date.parse(observedAt);
      if (!account) throw new Error("Codex account event requires a recognized account");
      if (!Number.isFinite(observedMs)) throw new Error(`Invalid account event timestamp: ${observedAt}`);
      const result = await this.#retryBusy(() => database.prepare(`
        INSERT INTO rate_limit_account_events
          (observed_ms, observed_at, account_key, account_label, account_type, account_plan, source)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(observed_ms) DO UPDATE SET
          observed_at = excluded.observed_at,
          account_key = excluded.account_key,
          account_label = excluded.account_label,
          account_type = excluded.account_type,
          account_plan = excluded.account_plan,
          source = excluded.source
      `).run(
        observedMs,
        new Date(observedMs).toISOString(),
        account.key,
        account.label,
        account.type,
        account.planType,
        String(source || "manual"),
      ));
      return { recorded: Number(result.changes) > 0, account };
    });
  }

  read(options = {}, onTiming) {
    const timing = onTiming ? {} : null;
    const enqueuedAt = timing ? performance.now() : 0;
    const result = this.#enqueue(async () => {
      const admittedAt = timing ? performance.now() : 0;
      if (timing) timing.storeQueueWaitMs = admittedAt - enqueuedAt;
      try {
        await this.#open();
      } finally {
        if (timing) timing.storeOpenMs = performance.now() - admittedAt;
      }
      const nowMs = Number(options.nowMs);
      const request = {
        range: normalizeRateLimitRange(options.range),
        nowMs: Number.isFinite(nowMs) ? nowMs : Date.now(),
        maxPointsPerSeries: Number(options.maxPointsPerSeries) || 600,
        activityOnly: options.activityOnly === true,
        currentOnly: options.currentOnly === true,
      };
      // Keep the existing store ordering while the read runs off the Hub event loop.
      return this.#retryBusy(
        () => readRateLimitHistoryOffThread(this.#databaseFile, request, timing),
        timing && (({ queueWaitMs, persistenceMs, contentionWaitMs, attempts }) => {
          timing.sqliteQueueWaitMs = queueWaitMs;
          timing.workerRoundTripMs = persistenceMs;
          timing.sqliteBusyWaitMs = contentionWaitMs;
          timing.attempts = attempts;
        }),
      );
    });
    if (!timing) return result;
    return result.finally(() => {
      try { onTiming(timing)?.catch?.(() => {}); }
      catch { /* Diagnostics cannot change the read result. */ }
    });
  }

  rebuildCompatibilityExports() {
    return this.#enqueue(async () => {
      await this.#open();
      await this.#rebuildCompatibilityExports();
    });
  }

  retireCompatibilityExports({
    backupRoot = path.join(path.dirname(this.#databaseFile), "migrations"),
    now = new Date(),
  } = {}) {
    return this.#enqueue(async () => {
      await this.#open();
      const files = [];
      for (const source of [this.#rawFile, this.#csvFile]) {
        try {
          const info = await stat(source);
          if (info.isFile()) files.push({ source, size: info.size });
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
      }
      if (!files.length) return { retired: false, removed: [], archived: [] };
      const timestamp = now.toISOString().replace(/[:.]/gu, "-");
      const backupDirectory = path.join(path.resolve(backupRoot), `rate-limits-sqlite-${timestamp}`);
      await mkdir(backupDirectory, { recursive: true });
      const archived = [];
      for (const item of files) {
        const backupFile = path.join(backupDirectory, path.basename(item.source));
        await copyFile(item.source, backupFile);
        archived.push({ ...item, backupFile });
      }
      for (const item of files) await rm(item.source, { force: true });
      return {
        retired: true,
        backupDirectory,
        archived,
        removed: files.map((item) => item.source),
      };
    });
  }

  async close() {
    if (this.#closing) return this.#closing;
    this.#closing = (async () => {
      await this.#tail.catch(() => {});
      this.#database?.close();
      this.#database = null;
      this.#closed = true;
    })();
    return this.#closing;
  }
}
