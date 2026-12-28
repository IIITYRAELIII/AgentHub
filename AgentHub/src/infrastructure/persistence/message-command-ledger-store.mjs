import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { taskOccupancyIdentity, taskRunKey } from "../../domain/task-runs.mjs";
import { MESSAGE_COMMAND_LIFETIME_MS } from "../../domain/message-command-expiry.mjs";
import { deferredInputCanFollowRotation, streamMessageDelivery } from "../../domain/deferred-input.mjs";

const BUSY_TIMEOUT_MS = 0;
// node:sqlite versions including 24.15.0 truncate TEXT at NUL. The ledger
// stores UTF-8 TEXT, so read the key's bytes without changing its storage or index.
const COMMAND_RECORD_COLUMNS = "*, CAST(occupancy_key AS BLOB) AS occupancy_key_bytes";
const RECEIPT_COLUMNS = `client_user_message_id, fingerprint, state, item_json,
  receipt_json, result_json, accepted_at_ms, terminal_at_ms`;
const TERMINAL_STATES = new Set(["completed", "failed", "cancelled"]);
const TERMINAL_STATES_SQL = [...TERMINAL_STATES].map((state) => `'${state}'`).join(", ");
const ACTIVE_STATES = ["accepted", "queued", "attention-required", "dispatching", "started", "unknown"];
const DEFAULT_MAX_ACTIVE_COMMANDS = 500;
const DEFAULT_TERMINAL_HOT_LIMIT = 2_000;
const DEFAULT_TERMINAL_HOT_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const DEFAULT_TERMINAL_ARCHIVE_LIMIT = 10_000;
const DEFAULT_TERMINAL_ARCHIVE_BATCH = 100;
const TRANSITIONS = new Map([
  ["accepted", new Set(["queued", "attention-required", "dispatching", "started", "failed", "cancelled", "unknown"])],
  ["queued", new Set(["attention-required", "dispatching", "started", "failed", "cancelled", "unknown"])],
  ["attention-required", new Set(["queued", "dispatching", "started", "failed", "cancelled", "unknown"])],
  ["dispatching", new Set(["queued", "attention-required", "started", "failed", "cancelled", "unknown"])],
  ["unknown", new Set(["queued", "attention-required", "dispatching", "started", "failed", "cancelled"])],
  ["started", new Set(["completed", "failed", "cancelled", "unknown"])],
]);

const PROVIDER_ACCEPTANCE_SOURCES = ["message_commands", "message_command_terminal_archive"].flatMap(table =>
  [["result_json", "$"], ["receipt_json", "$.result"]].map(([column, root]) => {
    const index = `${table}_${column}_accepted_turn_idx`;
    const field = name => `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '${root}.${name}') END`;
    const turn = ["provider", "threadId", "turnId"].map(field);
    const accepted = `(${field("providerAccepted")}) = 1 AND (${field("steered")}) IS NOT 1`;
    return {
      index: `CREATE INDEX IF NOT EXISTS ${index} ON ${table} (${turn.join(", ")}) WHERE ${accepted};`,
      competing: `SELECT 1 FROM ${table} AS other INDEXED BY ${index}
        WHERE other.client_user_message_id <> message_commands.client_user_message_id
          AND ${accepted} AND ${turn.map(expression => `(${expression}) = ?`).join(" AND ")}`,
    };
  }));
const UNIQUE_PROVIDER_ACCEPTANCE = `AND NOT EXISTS (
  ${PROVIDER_ACCEPTANCE_SOURCES.map(source => source.competing).join(" UNION ALL ")}
)`;

export function messageCommandLedgerPath(dataDir) {
  return path.join(path.resolve(dataDir), "message-command-ledger.sqlite");
}

function configureDatabase(database, now = Date.now) {
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};
    CREATE TABLE IF NOT EXISTS message_commands (
      client_user_message_id TEXT PRIMARY KEY,
      fingerprint TEXT,
      state TEXT NOT NULL CHECK (state IN (
        'accepted', 'queued', 'attention-required', 'dispatching',
        'started', 'completed', 'failed', 'cancelled', 'unknown'
      )),
      destination TEXT CHECK (destination IN ('pending', 'queued')),
      item_json TEXT,
      receipt_json TEXT,
      result_json TEXT,
      dispatch_run_json TEXT,
      withdrawn_run_id TEXT,
      occupancy_key TEXT,
      occupancy_binding TEXT CHECK (occupancy_binding IN ('provisional', 'exact')),
      queue_order INTEGER,
      accepted_at_ms INTEGER NOT NULL,
      terminal_at_ms INTEGER,
      archived_at_ms INTEGER,
      updated_at_ms INTEGER NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS message_commands_state_idx
      ON message_commands(state, accepted_at_ms, client_user_message_id);
    CREATE TABLE IF NOT EXISTS message_command_composer_grants (
      token TEXT PRIMARY KEY NOT NULL,
      grant_json TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS message_command_terminal_archive (
      client_user_message_id TEXT PRIMARY KEY,
      fingerprint TEXT,
      state TEXT NOT NULL,
      destination TEXT,
      item_json TEXT,
      receipt_json TEXT,
      result_json TEXT,
      accepted_at_ms INTEGER NOT NULL,
      terminal_at_ms INTEGER NOT NULL,
      archived_at_ms INTEGER NOT NULL,
      revision INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS message_command_terminal_archive_age_idx
      ON message_command_terminal_archive(archived_at_ms, client_user_message_id);
  `);
  const columns = new Set(database.prepare("PRAGMA table_info(message_commands)").all()
    .map((column) => String(column.name)));
  for (const [name, definition] of [
    ["result_json", "TEXT"],
    ["dispatch_run_json", "TEXT"],
    ["withdrawn_run_id", "TEXT"],
    ["terminal_at_ms", "INTEGER"],
    ["archived_at_ms", "INTEGER"],
    ["occupancy_key", "TEXT"],
    ["occupancy_binding", "TEXT"],
    ["queue_order", "INTEGER"],
  ]) {
    if (!columns.has(name)) database.exec(`ALTER TABLE message_commands ADD COLUMN ${name} ${definition};`);
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS message_commands_terminal_idx
      ON message_commands(state, archived_at_ms, terminal_at_ms, client_user_message_id);
    CREATE INDEX IF NOT EXISTS message_commands_missing_terminal_time_idx
      ON message_commands(updated_at_ms, client_user_message_id)
      WHERE terminal_at_ms IS NULL AND state IN (${TERMINAL_STATES_SQL});
    CREATE INDEX IF NOT EXISTS message_commands_occupancy_idx
      ON message_commands(state, occupancy_key, queue_order, accepted_at_ms, client_user_message_id);
    ${PROVIDER_ACCEPTANCE_SOURCES.map(source => source.index).join("\n")}
  `);
  repairOrphanedLegacyCommands(database, now);
  repairPreAcceptanceStartedCommands(database, now);
  const activePlaceholders = ACTIVE_STATES.map(() => "?").join(", ");
  const legacyActive = database.prepare(`
    SELECT client_user_message_id, item_json, accepted_at_ms
    FROM message_commands
    WHERE state IN (${activePlaceholders}) AND occupancy_key IS NULL
  `).all(...ACTIVE_STATES);
  if (legacyActive.length) {
    const backfill = database.prepare(`
      UPDATE message_commands
      SET occupancy_key = ?, occupancy_binding = ?, queue_order = ?, revision = revision + 1
      WHERE client_user_message_id = ? AND occupancy_key IS NULL
    `);
    database.exec("BEGIN IMMEDIATE;");
    try {
      for (const row of legacyActive) {
        const item = parseJson(row.item_json);
        const occupancy = taskOccupancyIdentity(item);
        if (!occupancy) continue;
        const explicitOrder = Number(item?.queueOrder);
        backfill.run(
          occupancy.key,
          occupancy.binding,
          Number.isFinite(explicitOrder) ? explicitOrder : row.accepted_at_ms,
          row.client_user_message_id,
        );
      }
      database.exec("COMMIT;");
    } catch (error) {
      database.exec("ROLLBACK;");
      throw error;
    }
  }
}

function parseJson(value) {
  return value == null ? null : JSON.parse(value);
}

function parseJsonOrNull(value) {
  try {
    return parseJson(value);
  } catch {
    return null;
  }
}

function legacyOrphanTerminalState(result) {
  if (result?.cancelled === true) return "cancelled";
  if (result?.rejected === true || result?.failed === true) return "failed";
  if (result?.accepted === true && (
    result?.started === true
    || result?.dispatching === true
    || result?.runId
    || result?.turnId
  )) return "completed";
  return "failed";
}

function legacyOrphanTerminalResult(result, state) {
  const source = result && typeof result === "object" ? result : {};
  const terminal = {
    ...source,
    pending: false,
    deferred: false,
    queued: false,
    dispatching: false,
    unknown: false,
  };
  if (state === "completed") {
    return {
      ...terminal,
      accepted: true,
      started: true,
      completed: true,
      failed: false,
      cancelled: false,
      rejected: false,
    };
  }
  if (state === "cancelled") {
    return {
      ...terminal,
      accepted: false,
      started: false,
      completed: false,
      failed: false,
      cancelled: true,
      rejected: false,
    };
  }
  return {
    ...terminal,
    accepted: false,
    started: false,
    completed: false,
    failed: true,
    cancelled: false,
    rejected: true,
    error: String(source.error ?? "Legacy command payload is unavailable after migration"),
  };
}

function repairOrphanedLegacyCommands(database, now) {
  const activePlaceholders = ACTIVE_STATES.map(() => "?").join(", ");
  const orphaned = database.prepare(`
    SELECT client_user_message_id, state, receipt_json, result_json,
      accepted_at_ms, revision
    FROM message_commands
    WHERE item_json IS NULL AND state IN (${activePlaceholders})
  `).all(...ACTIVE_STATES);
  if (!orphaned.length) return 0;
  const update = database.prepare(`
    UPDATE message_commands
    SET state = ?, destination = NULL, result_json = ?,
        occupancy_key = NULL, occupancy_binding = NULL, queue_order = NULL,
        terminal_at_ms = COALESCE(terminal_at_ms, accepted_at_ms),
        updated_at_ms = ?, revision = revision + 1
    WHERE client_user_message_id = ? AND state = ? AND revision = ?
      AND item_json IS NULL
  `);
  const updatedAtMs = now();
  let repaired = 0;
  database.exec("BEGIN IMMEDIATE;");
  try {
    for (const row of orphaned) {
      const receipt = parseJsonOrNull(row.receipt_json);
      const result = parseJsonOrNull(row.result_json) ?? receipt?.result ?? null;
      const state = legacyOrphanTerminalState(result);
      const updateResult = update.run(
        state,
        JSON.stringify(legacyOrphanTerminalResult(result, state)),
        updatedAtMs,
        row.client_user_message_id,
        row.state,
        row.revision,
      );
      repaired += Number(updateResult.changes ?? 0);
    }
    database.exec("COMMIT;");
  } catch (error) {
    database.exec("ROLLBACK;");
    throw error;
  }
  return repaired;
}

function repairPreAcceptanceStartedCommands(database, now) {
  const candidates = database.prepare(`
    SELECT client_user_message_id, item_json, receipt_json, result_json, revision
    FROM message_commands
    WHERE state = 'started' AND destination = 'queued' AND item_json IS NOT NULL
  `).all();
  if (!candidates.length) return 0;
  const update = database.prepare(`
    UPDATE message_commands
    SET state = 'attention-required', destination = 'pending', item_json = ?,
        receipt_json = ?, result_json = ?, updated_at_ms = ?, revision = revision + 1
    WHERE client_user_message_id = ? AND state = 'started' AND revision = ?
  `);
  const updatedAtMs = now();
  let repaired = 0;
  database.exec("BEGIN IMMEDIATE;");
  try {
    for (const row of candidates) {
      const item = parseJsonOrNull(row.item_json);
      const receipt = parseJsonOrNull(row.receipt_json);
      const result = parseJsonOrNull(row.result_json) ?? receipt?.result ?? null;
      if (
        !item?.dispatchingAt
        || !item?.dispatchingRunId
        || result?.started !== true
        || result?.runId
        || result?.turnId
      ) continue;
      const pendingItem = { ...item };
      delete pendingItem.dispatchingAt;
      delete pendingItem.dispatchingRunId;
      pendingItem.waitReason = "provider-start-unconfirmed";
      pendingItem.lastError = "Запуск провайдера не был подтверждён; автоматический повтор не выполнялся.";
      const pendingResult = {
        ...(result && typeof result === "object" ? result : {}),
        accepted: false,
        pending: false,
        deferred: true,
        queued: false,
        dispatching: false,
        started: false,
        completed: false,
        failed: false,
        cancelled: false,
        rejected: false,
        reason: "provider-start-unconfirmed",
        message: "Запуск провайдера не подтверждён; требуется выбрать дальнейшее действие.",
      };
      const pendingReceipt = receipt && typeof receipt === "object"
        ? { ...receipt, result: pendingResult }
        : null;
      const outcome = update.run(
        JSON.stringify(pendingItem),
        pendingReceipt ? JSON.stringify(pendingReceipt) : null,
        JSON.stringify(pendingResult),
        updatedAtMs,
        row.client_user_message_id,
        row.revision,
      );
      repaired += Number(outcome.changes ?? 0);
    }
    database.exec("COMMIT;");
  } catch (error) {
    database.exec("ROLLBACK;");
    throw error;
  }
  return repaired;
}

function recordFromRow(row) {
  if (!row) return null;
  const parsedItem = parseJson(row.item_json);
  const occupancyKey = row.occupancy_key_bytes == null ? null : Buffer.from(row.occupancy_key_bytes).toString("utf8");
  const item = parsedItem && occupancyKey
    ? {
        ...parsedItem,
        occupancyKey,
        occupancyBinding: row.occupancy_binding,
        queueOrder: row.queue_order != null && Number.isFinite(Number(row.queue_order))
          ? Number(row.queue_order)
          : parsedItem.queueOrder,
      }
    : parsedItem;
  return {
    clientUserMessageId: row.client_user_message_id,
    fingerprint: row.fingerprint,
    state: row.state,
    destination: row.destination,
    item,
    receipt: parseJson(row.receipt_json),
    result: parseJson(row.result_json),
    ...(row.dispatch_run_json ? { dispatchRun: parseJson(row.dispatch_run_json) } : {}),
    ...(row.withdrawn_run_id ? { withdrawnRunId: row.withdrawn_run_id } : {}),
    occupancyKey,
    occupancyBinding: row.occupancy_binding ?? null,
    queueOrder: row.queue_order != null && Number.isFinite(Number(row.queue_order))
      ? Number(row.queue_order)
      : null,
    acceptedAtMs: row.accepted_at_ms,
    terminalAtMs: row.terminal_at_ms,
    archivedAtMs: row.archived_at_ms,
    updatedAtMs: row.updated_at_ms,
    revision: row.revision,
  };
}

function clientMessageId(value) {
  return String(value?.clientUserMessageId ?? "").trim();
}

function sameComposerItem(left, right) {
  const identity = taskOccupancyIdentity(left);
  return identity?.binding === "exact" && left.id === right.id
    && identity.key === taskOccupancyIdentity(right)?.key;
}

function receiptByClientId(value) {
  return new Map((Array.isArray(value?.desktopMessageReceipts)
    ? value.desktopMessageReceipts
    : []).flatMap((receipt) => {
    const id = clientMessageId(receipt);
    return id ? [[id, receipt]] : [];
  }));
}

function inputByClientId(value, key) {
  return new Map((Array.isArray(value?.[key]) ? value[key] : []).flatMap((item) => {
    const id = clientMessageId(item);
    return id ? [[id, item]] : [];
  }));
}

function runByClientId(value) {
  const runs = Array.isArray(value?.activeRuns)
    ? value.activeRuns
    : value?.activeRun && typeof value.activeRun === "object"
      ? [value.activeRun]
      : [];
  return new Map(runs.flatMap((run) => {
    const id = clientMessageId(run);
    return id ? [[id, run]] : [];
  }));
}

function stateFromEvidence({ pending, queued, run, receipt }) {
  const result = receipt?.result;
  if (result?.cancelled === true) return "cancelled";
  if (result?.rejected === true) return "failed";
  if (result?.steered === true) return "completed";
  const runTurnId = String(run?.turnId ?? "").trim();
  const acceptedTurnId = String(run?.providerStart?.turnId ?? "").trim();
  if (
    runTurnId
    && acceptedTurnId === runTurnId
    && ["accepted-awaiting-first-event", "observed"].includes(run?.providerStart?.state)
  ) return "started";
  if (queued) return queued.dispatchingAt ? "dispatching" : "queued";
  if (pending) return "attention-required";
  if (result?.dispatching === true) return "dispatching";
  if (result?.deferred === true) return result?.queued === true ? "queued" : "attention-required";
  return null;
}

function legacyStateFromEvidence(evidence) {
  const result = evidence.receipt?.result;
  if (!evidence.pending && !evidence.queued && !evidence.run) {
    return legacyOrphanTerminalState(result);
  }
  const state = stateFromEvidence(evidence);
  if (state) return state;
  if (result?.cancelled === true) return "cancelled";
  if (result?.rejected === true) return "failed";
  return "unknown";
}

function mayTransition(current, next) {
  return current === next
    || (ACTIVE_STATES.includes(current) && TERMINAL_STATES.has(next))
    || (!TERMINAL_STATES.has(current) && TRANSITIONS.get(current)?.has(next));
}

function projectedReceipt(record) {
  if (!record.fingerprint) return null;
  const identity = {
    provider: String(record.receipt?.provider ?? record.item?.provider ?? record.result?.provider ?? "").trim(),
    threadId: String(record.receipt?.threadId ?? record.item?.threadId ?? record.result?.threadId ?? "").trim(),
    clientUserMessageId: record.clientUserMessageId,
    fingerprint: record.fingerprint,
    createdAt: String(
      record.receipt?.createdAt
      ?? record.item?.createdAt
      ?? new Date(record.acceptedAtMs).toISOString(),
    ),
  };
  const result = {
    ...(record.receipt?.result ?? {}),
    ...(record.result ?? {}),
  };
  result.commandState = record.state;
  result.provider ??= identity.provider;
  result.submittedAt = identity.createdAt;
  if (Object.hasOwn(result, "providerAcceptedAt")) {
    result.startedAt = result.providerAcceptedAt;
    result.deliveredAt = result.providerAcceptedAt;
  } else result.startedAt ??= result.deliveredAt ?? null;
  result.completedAt = record.terminalAtMs == null ? null : new Date(record.terminalAtMs).toISOString();
  result.terminalRevision = Number(record.result?.terminalRevision) || 0;
  result.pending = false;
  if (["queued", "dispatching"].includes(record.state)) {
    result.accepted = record.item?.conflictKind === "message-intake" || result.accepted === true;
    result.deferred = true;
    result.queued = true;
    result.dispatching = record.state === "dispatching";
    if (record.item?.paused === true) result.paused = true;
  } else if (record.state === "attention-required" || record.state === "accepted") {
    result.accepted = false;
    result.deferred = true;
    result.queued = false;
    result.dispatching = false;
    result.attentionRequired = record.state === "attention-required";
  } else if (record.state === "started" || record.state === "completed") {
    result.accepted = true;
    result.deferred = false;
    result.queued = false;
    result.dispatching = false;
    result.started = true;
    if (record.state === "completed") result.completed = true;
  } else if (record.state === "cancelled") {
    if (result.expired !== true) result.accepted = false;
    result.deferred = false;
    result.queued = false;
    result.dispatching = false;
    result.cancelled = true;
  } else if (record.state === "failed") {
    result.accepted = false;
    result.pending = false;
    result.rejected = true;
    result.failed = true;
  } else if (record.state === "unknown") {
    result.accepted = false;
    result.deferred = true;
    result.queued = false;
    result.unknown = true;
  }
  if (TERMINAL_STATES.has(record.state) || record.state === "unknown") {
    result.deferred = record.state === "unknown";
    result.queued = false;
    result.dispatching = false;
    result.attentionRequired = false;
    result.paused = false;
    result.completed = record.state === "completed";
    result.failed = record.state === "failed";
    result.cancelled = record.state === "cancelled";
    result.unknown = record.state === "unknown";
  }
  return { ...identity, result };
}

function terminalRetryTombstone(record) {
  const receipt = projectedReceipt(record);
  const source = receipt?.result ?? record.result ?? {};
  const result = {};
  for (const key of [
    "accepted", "pending", "deferred", "queued", "dispatching", "started",
    "completed", "failed", "cancelled", "rejected", "unknown", "steered", "expired",
  ]) {
    if (typeof source[key] === "boolean") result[key] = source[key];
  }
  for (const [key, limit] of [
    ["provider", 40], ["threadId", 500], ["streamId", 500], ["turnId", 500], ["runId", 500],
    ["id", 500], ["status", 100], ["error", 2_000], ["message", 2_000],
    ["reason", 100], ["providerEffectOutcome", 100], ["cancellationScope", 100], ["expiredAt", 100],
  ]) {
    const value = String(source[key] ?? "").trim();
    if (value) result[key] = value.slice(0, limit);
  }
  if (!result.provider && receipt?.provider) result.provider = receipt.provider.slice(0, 40);
  if (!result.threadId && receipt?.threadId) result.threadId = receipt.threadId.slice(0, 500);
  // Only the new captured-time protocol owns this distinction. Keep explicit
  // unknowns through compaction without inventing fields on legacy tombstones.
  if (Object.hasOwn(source, "providerAcceptedAt")) {
    for (const key of ["providerAcceptedAt", "admittedAt"]) {
      if (Object.hasOwn(source, key)) {
        result[key] = typeof source[key] === "string" ? source[key].slice(0, 100) : null;
      }
    }
  }
  const terminalRevision = Number(source.terminalRevision);
  if (Number.isSafeInteger(terminalRevision) && terminalRevision > 0) {
    result.terminalRevision = terminalRevision;
  }
  return result;
}

function overlayRecords(value, records) {
  if (!records.length) return value;
  const state = value && typeof value === "object" ? value : {};
  const ids = new Set(records.map((record) => record.clientUserMessageId));
  const pendingInputs = (Array.isArray(state.pendingInputs) ? state.pendingInputs : [])
    .filter((item) => !ids.has(clientMessageId(item)));
  const queuedInputs = (Array.isArray(state.queuedInputs) ? state.queuedInputs : [])
    .filter((item) => !ids.has(clientMessageId(item)));
  const receipts = (Array.isArray(state.desktopMessageReceipts) ? state.desktopMessageReceipts : [])
    .filter((receipt) => !ids.has(clientMessageId(receipt)));
  let activeRuns = null;
  for (const record of records) {
    if (record.dispatchRun || record.withdrawnRunId) {
      activeRuns ??= Array.isArray(state.activeRuns) ? [...state.activeRuns]
        : state.activeRun ? [state.activeRun] : [];
    }
    if (record.withdrawnRunId) {
      activeRuns = activeRuns.filter((run) => run?.id !== record.withdrawnRunId
        || clientMessageId(run) !== record.clientUserMessageId || run.turnId || run.providerStart);
    }
    if (record.dispatchRun && ["dispatching", "started"].includes(record.state)) {
      const checkpoint = record.dispatchRun;
      const index = activeRuns.findIndex((run) => run?.id === checkpoint.id);
      if (index < 0) activeRuns.push(checkpoint);
      else if (clientMessageId(activeRuns[index]) === record.clientUserMessageId
        && !activeRuns[index].providerStart && checkpoint.providerStart?.state === "requesting") {
        activeRuns[index] = { ...activeRuns[index], providerStart: checkpoint.providerStart };
      }
    }
    if (record.item && ["attention-required", "unknown"].includes(record.state)) pendingInputs.push(record.item);
    if (record.item && ["accepted", "queued", "dispatching"].includes(record.state)) {
      queuedInputs.push(record.item);
    }
    const receipt = projectedReceipt(record);
    if (receipt) receipts.push(receipt);
  }
  state.pendingInputs = pendingInputs;
  state.queuedInputs = queuedInputs;
  state.desktopMessageReceipts = receipts;
  if (activeRuns) state.activeRuns = activeRuns;
  return state;
}

export class MessageCommandLedgerStore {
  #database;
  #projectionBatches = new Map();
  #now;
  #restoredSteerRetries = new WeakMap();
  #maxActiveCommands;
  #terminalHotLimit;
  #terminalHotRetentionMs;
  #terminalArchiveLimit;
  #terminalArchiveBatch;

  constructor({
    dataDir,
    readOnly = false,
    now = Date.now,
    maxActiveCommands = DEFAULT_MAX_ACTIVE_COMMANDS,
    terminalHotLimit = DEFAULT_TERMINAL_HOT_LIMIT,
    terminalHotRetentionMs = DEFAULT_TERMINAL_HOT_RETENTION_MS,
    terminalArchiveLimit = DEFAULT_TERMINAL_ARCHIVE_LIMIT,
    terminalArchiveBatch = DEFAULT_TERMINAL_ARCHIVE_BATCH,
  }) {
    this.#now = now;
    this.#maxActiveCommands = Math.max(1, Math.trunc(maxActiveCommands));
    this.#terminalHotLimit = Math.max(0, Math.trunc(terminalHotLimit));
    this.#terminalHotRetentionMs = Math.max(1, Math.trunc(terminalHotRetentionMs));
    this.#terminalArchiveLimit = Math.max(0, Math.trunc(terminalArchiveLimit));
    this.#terminalArchiveBatch = Math.max(1, Math.trunc(terminalArchiveBatch));
    this.#database = new DatabaseSync(
      messageCommandLedgerPath(dataDir),
      readOnly ? { readOnly: true } : {},
    );
    if (readOnly) this.#database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    else {
      configureDatabase(this.#database, this.#now);
      this.#archiveTerminalPayloads();
    }
  }

  accept({ item, destination = "pending", receipt = null }) {
    const itemId = clientMessageId(item);
    const receiptId = clientMessageId(receipt);
    const id = itemId || receiptId;
    const fingerprint = String(receipt?.fingerprint ?? "").trim();
    if (!id) throw new TypeError("clientUserMessageId is required for durable message intake");
    if (itemId && receiptId && itemId !== receiptId) {
      throw new TypeError("durable message intake identity mismatch");
    }
    if (!fingerprint) throw new TypeError("message fingerprint is required for durable message intake");
    const normalizedDestination = destination === "queued" ? "queued" : "pending";
    const state = normalizedDestination === "queued" ? "queued" : "attention-required";
    const existing = this.get(id);
    if (existing) {
      if (existing.fingerprint && existing.fingerprint !== fingerprint) {
        const error = new Error("Идентификатор сообщения уже используется для другого содержимого");
        error.code = "MESSAGE_RECEIPT_FINGERPRINT_MISMATCH";
        throw error;
      }
      if (!existing.fingerprint) {
        this.#database.prepare(`
          UPDATE message_commands
          SET fingerprint = ?, receipt_json = ?, updated_at_ms = ?, revision = revision + 1
          WHERE client_user_message_id = ? AND fingerprint IS NULL
        `).run(fingerprint, JSON.stringify(receipt), this.#now(), id);
      }
      const record = this.get(id);
      return { record, duplicate: true, retryResult: projectedReceipt(record)?.result ?? record.result };
    }
    if (this.activeCount() >= this.#maxActiveCommands) {
      const error = new Error(`durable message command capacity is exhausted (${this.#maxActiveCommands})`);
      error.code = "MESSAGE_COMMAND_CAPACITY_EXHAUSTED";
      throw error;
    }
    const acceptedAtMs = this.#now();
    const occupancy = taskOccupancyIdentity(item);
    const explicitQueueOrder = Number(item?.queueOrder);
    const queueOrder = Number.isFinite(explicitQueueOrder) ? explicitQueueOrder : acceptedAtMs;
    const durableItem = occupancy
      ? {
          ...item,
          occupancyKey: occupancy.key,
          occupancyBinding: occupancy.binding,
          queueOrder,
        }
      : item;
    const result = this.#database.prepare(`
      INSERT OR IGNORE INTO message_commands (
        client_user_message_id, fingerprint, state, destination,
        item_json, receipt_json, occupancy_key, occupancy_binding, queue_order,
        accepted_at_ms, updated_at_ms, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(
      id,
      fingerprint,
      state,
      normalizedDestination,
      JSON.stringify(durableItem),
      JSON.stringify(receipt),
      occupancy?.key ?? null,
      occupancy?.binding ?? null,
      occupancy ? queueOrder : null,
      acceptedAtMs,
      acceptedAtMs,
    );
    const record = this.get(id);
    if (record.fingerprint && record.fingerprint !== fingerprint) {
      const error = new Error("Идентификатор сообщения уже используется для другого содержимого");
      error.code = "MESSAGE_RECEIPT_FINGERPRINT_MISMATCH";
      throw error;
    }
    return {
      record,
      duplicate: result.changes === 0,
      retryResult: result.changes === 0
        ? projectedReceipt(record)?.result ?? record.result
        : null,
    };
  }

  migrateLegacy(value) {
    const receipts = receiptByClientId(value);
    const pending = inputByClientId(value, "pendingInputs");
    const queued = inputByClientId(value, "queuedInputs");
    const runs = runByClientId(value);
    const ids = new Set([...receipts.keys(), ...pending.keys(), ...queued.keys(), ...runs.keys()]);
    if (!ids.size) return 0;
    const now = this.#now();
    const insert = this.#database.prepare(`
      INSERT OR IGNORE INTO message_commands (
        client_user_message_id, fingerprint, state, destination,
        item_json, receipt_json, result_json, occupancy_key, occupancy_binding,
        queue_order, accepted_at_ms, terminal_at_ms, updated_at_ms, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `);
    let migrated = 0;
    this.#database.exec("BEGIN IMMEDIATE;");
    try {
      for (const id of ids) {
        const pendingItem = pending.get(id);
        const queuedItem = queued.get(id);
        const item = queuedItem ?? pendingItem ?? null;
        const receipt = receipts.get(id) ?? null;
        const run = runs.get(id) ?? null;
        const state = legacyStateFromEvidence({ pending: pendingItem, queued: queuedItem, run, receipt });
        const resultPayload = !pendingItem && !queuedItem && !run
          ? legacyOrphanTerminalResult(receipt?.result, state)
          : receipt?.result ?? null;
        const destination = queuedItem ? "queued" : pendingItem ? "pending" : null;
        const acceptedAtMs = Date.parse(String(item?.createdAt ?? receipt?.createdAt ?? "")) || now;
        const occupancy = taskOccupancyIdentity(item);
        const explicitQueueOrder = Number(item?.queueOrder);
        const queueOrder = Number.isFinite(explicitQueueOrder) ? explicitQueueOrder : acceptedAtMs;
        const durableItem = item && occupancy
          ? {
              ...item,
              occupancyKey: occupancy.key,
              occupancyBinding: occupancy.binding,
              queueOrder,
            }
          : item;
        const insertResult = insert.run(
          id,
          String(receipt?.fingerprint ?? "").trim() || null,
          state,
          destination,
          durableItem ? JSON.stringify(durableItem) : null,
          receipt ? JSON.stringify(receipt) : null,
          resultPayload ? JSON.stringify(resultPayload) : null,
          occupancy?.key ?? null,
          occupancy?.binding ?? null,
          occupancy ? queueOrder : null,
          acceptedAtMs,
          TERMINAL_STATES.has(state) ? acceptedAtMs : null,
          now,
        );
        migrated += Number(insertResult.changes ?? 0);
      }
      this.#database.exec("COMMIT;");
    } catch (error) {
      this.#database.exec("ROLLBACK;");
      throw error;
    }
    this.#archiveTerminalPayloads();
    return migrated;
  }

  projectSnapshot(value, timing = null) {
    return this.#projectSnapshot(value, null, timing);
  }

  restoreSteerRetry(item) {
    const record = this.get(item.clientUserMessageId);
    if (record?.item?.id === item.id && record.item.manualAction === "steer") {
      this.#restoredSteerRetries.set(item, record.revision);
    }
  }

  reserveSteer(item) {
    const record = this.get(item?.clientUserMessageId);
    if (!record) return false;
    const occupancy = taskOccupancyIdentity(item);
    const original = record.item;
    const originalProvider = String(original?.provider ?? "").trim().toLowerCase();
    const originalThread = String(original?.threadId ?? "").trim();
    const originalStream = String(original?.streamId ?? "").trim();
    const bindingChanged = record.occupancyBinding === "exact"
      ? occupancy?.key !== record.occupancyKey
      : (record.occupancyBinding === "provisional" && taskRunKey({ streamId: item.streamId }) !== record.occupancyKey)
        || (originalStream && String(item.streamId ?? "").trim() !== originalStream)
        || (originalProvider && String(item.provider ?? "").trim().toLowerCase() !== originalProvider)
        || (originalThread && String(item.threadId ?? "").trim() !== originalThread)
        || (original?.projectRoot && (!item.projectRoot || taskRunKey({ projectRoot: original.projectRoot })
          !== taskRunKey({ projectRoot: item.projectRoot })));
    if (item.manualAction !== "steer" || item.id !== record.item?.id
      || !["accepted", "queued", "attention-required"].includes(record.state)
      || record.dispatchRun || original.composerTransfer?.ledgerOwned === true
      || record.result?.providerAccepted === true
      || record.receipt?.result?.providerAccepted === true
      || bindingChanged
      || (original.manualAction === "steer" && this.#restoredSteerRetries.get(item) !== record.revision)) {
      throw Object.assign(new Error("Deferred command changed before steer reservation"), {
        code: "ERR_DEFERRED_STEER_CONFLICT",
      });
    }
    const { changed } = this.#projectSnapshot(item.manualOpenCodeSteer
      ? { queuedInputs: [item] } : { pendingInputs: [item] }, record);
    if (changed !== 1) throw Object.assign(new Error("Deferred steer reservation was not committed"), {
      code: "ERR_DEFERRED_STEER_CONFLICT",
    });
    this.#restoredSteerRetries.delete(item);
    return true;
  }

  completeCodexSteer(item, result, timing) {
    const record = this.get(item.clientUserMessageId);
    if (record?.state === "completed" && record.result?.steered === true
      && record.result.id === item.id && record.result.threadId === item.threadId
      && record.result.turnId === result?.turnId) return;
    if (item.provider !== "codex" || result?.providerAccepted !== true
      || result.clientUserMessageId !== item.clientUserMessageId || result.id !== item.id
      || result.threadId !== item.threadId || !result.turnId
      || record?.item?.id !== item.id || record.item.threadId !== item.threadId
      || record.item.manualAction !== "steer" || !record.item.codexSteerReadback
      || record.occupancyKey !== taskOccupancyIdentity(item)?.key) {
      throw Object.assign(new Error("Codex steer result does not match the durable reservation"), {
        code: "ERR_DEFERRED_STEER_CONFLICT",
      });
    }
    const receipt = projectedReceipt(record);
    receipt.result = { ...receipt.result, ...result };
    const outcome = this.#projectSnapshot({ desktopMessageReceipts: [receipt] }, record, timing);
    if (outcome.changed !== 1) throw Object.assign(new Error("Codex steer outcome was not committed"), {
      code: "ERR_DEFERRED_STEER_CONFLICT",
    });
  }

  reserveDispatch(item, receipt, timing = {}) {
    const started = performance.now();
    const record = this.get(item?.clientUserMessageId);
    timing.lookupMs = performance.now() - started;
    if (!record) return false;

    const identity = taskOccupancyIdentity(item);
    const validReceipt = !receipt || (receipt.clientUserMessageId === record.clientUserMessageId
      && receipt.fingerprint === record.fingerprint && receipt.result?.providerAccepted !== true);
    const nextState = stateFromEvidence({ queued: item, receipt });
    if (nextState !== "dispatching" || record.result?.providerAccepted === true
      || item.manualPaused === true || record.item?.manualPaused === true
      || record.item?.composerTransfer?.ledgerOwned === true
      || item.id !== record.item?.id || !validReceipt
      || !["accepted", "queued", "attention-required"].includes(record.state)
      || (record.occupancyBinding === "exact" && identity?.key !== record.occupancyKey)) {
      throw Object.assign(new Error("Deferred dispatch command changed before reservation"), {
        code: "ERR_DEFERRED_DISPATCH_CONFLICT",
      });
    }
    const outcome = this.#projectSnapshot({
      queuedInputs: [item],
      desktopMessageReceipts: receipt ? [receipt] : [],
    }, record, timing);
    if (outcome.changed !== 1) throw Object.assign(new Error("Deferred dispatch reservation was not committed"), {
      code: "ERR_DEFERRED_DISPATCH_CONFLICT",
    });
    return true;
  }

  checkpointDispatchRun(run, deferredInput = null) {
    if (run?.provider !== "codex" || !clientMessageId(run)) return false;
    const record = this.get(run.clientUserMessageId);
    const initial = Boolean(deferredInput);
    if (initial && (!record || record.occupancyBinding === "provisional")) return false;
    const item = record?.item;
    const lane = taskOccupancyIdentity(run);
    const matches = initial
      ? (!record.dispatchRun && record.withdrawnRunId !== run.id && item?.id === deferredInput.id
        && deferredInput.manualPaused !== true
        && deferredInput.dispatchingRunId === run.id && !run.providerStart)
      : record?.dispatchRun?.id === run.id && !record.dispatchRun.providerStart
        && run.providerStart?.state === "requesting"
        && run.providerStart.clientUserMessageId === record.clientUserMessageId;
    if (!matches || !run.id || run.turnId || run.status !== "running"
      || record?.state !== "dispatching" || !item?.dispatchingAt || item.manualPaused === true
      || lane?.binding !== "exact" || lane.key !== record.occupancyKey) {
      throw Object.assign(new Error("Deferred run changed before its checkpoint"), {
        code: "ERR_DEFERRED_DISPATCH_CONFLICT",
      });
    }
    const result = this.#database.prepare(`
      UPDATE message_commands
      SET item_json = ?, dispatch_run_json = ?, updated_at_ms = ?, revision = revision + 1
      WHERE client_user_message_id = ? AND state = 'dispatching' AND revision = ?
    `).run(JSON.stringify({ ...item, dispatchingRunId: run.id }), JSON.stringify(run),
      this.#now(), record.clientUserMessageId, record.revision);
    if (result.changes !== 1) throw Object.assign(new Error("Deferred run checkpoint was not committed"), {
      code: "ERR_DEFERRED_DISPATCH_CONFLICT",
    });
    return true;
  }

  revokeUnrequestedDispatchRun(run) {
    if (run?.provider !== "codex" || run.turnId || run.providerStart || !clientMessageId(run)) return false;
    const record = this.get(run.clientUserMessageId);
    const checkpoint = record?.dispatchRun;
    const item = record?.item;
    if (record?.state !== "dispatching" || !checkpoint || checkpoint.providerStart || checkpoint.turnId
      || run.id !== checkpoint.id || item?.dispatchingRunId !== run.id
      || taskOccupancyIdentity(run)?.key !== record.occupancyKey) return false;

    // Only an admitted run that never crossed the provider-request fence can
    // be withdrawn here. The original queue reservation remains recoverable.
    const { dispatchingRunId: _withdrawn, ...retainedItem } = item;
    const result = this.#database.prepare(`
      UPDATE message_commands
      SET item_json = ?, dispatch_run_json = NULL, withdrawn_run_id = ?, updated_at_ms = ?,
          revision = revision + 1
      WHERE client_user_message_id = ? AND state = 'dispatching' AND revision = ?
    `).run(JSON.stringify(retainedItem), run.id, this.#now(), record.clientUserMessageId, record.revision);
    if (result.changes !== 1) throw Object.assign(new Error("Deferred run changed before withdrawal"), {
      code: "ERR_DEFERRED_DISPATCH_CONFLICT",
    });
    return true;
  }

  #projectSnapshot(value, exactRecord = null, timing = null) {
    const prepareStarted = timing ? performance.now() : 0;
    const receipts = receiptByClientId(value);
    const pending = inputByClientId(value, "pendingInputs");
    const queued = inputByClientId(value, "queuedInputs");
    const runs = runByClientId(value);
    let records = [exactRecord];
    if (!exactRecord) {
      const evidenceIds = new Set([...receipts.keys(), ...pending.keys(), ...queued.keys(), ...runs.keys()]);
      if (timing) timing.evidenceIds = evidenceIds.size;
      if (!evidenceIds.size) return { scanned: 0, changed: 0 };
      // Retired runs can outnumber live commands by hundreds. Read the covering
      // index once, keeping evidence order and the exact state check at lookup.
      const placeholders = ACTIVE_STATES.map(() => "?").join(", ");
      let candidates = [...evidenceIds];
      // CAST AS BLOB uses the database encoding. For UTF-16 keep the original
      // bound lookups, including SQLite's handling of arbitrary string IDs.
      if (candidates.length > 1 && this.#database.prepare("PRAGMA encoding").get().encoding === "UTF-8") {
        // SQLite TEXT returned by Node can truncate at NUL. Compare full UTF-8
        // keys, normalizing lone surrogates as SQLite parameter binding does.
        const rows = this.#database.prepare(`
          SELECT CAST(client_user_message_id AS BLOB) AS id FROM message_commands
          INDEXED BY message_commands_state_idx WHERE state IN (${placeholders})
        `).all(...ACTIVE_STATES);
        const active = new Set(rows.map(row => Buffer.from(row.id).toString("utf8")));
        candidates = candidates.filter(id => active.has(id.toWellFormed()));
      }
      const find = this.#database.prepare(`
        SELECT ${COMMAND_RECORD_COLUMNS} FROM message_commands WHERE client_user_message_id = ? AND state IN (${placeholders})
      `);
      records = candidates.map(id => recordFromRow(find.get(id, ...ACTIVE_STATES))).filter(Boolean);
    }
    if (timing) timing.matchingRecords = records.length;
    if (!records.length) return { scanned: 0, changed: 0 };
    // A snapshot can confirm the same running command on every save. Compare
    // stored values in SQLite so an unchanged run does not invalidate readers.
    // Addressed writes still return their original affected-row result.
    const update = this.#database.prepare(`
      UPDATE message_commands
      SET state = :nextState, destination = :destination, item_json = :item,
          receipt_json = :receipt, result_json = :result,
          dispatch_run_json = CASE WHEN :nextState IN ('dispatching', 'started') THEN dispatch_run_json ELSE NULL END,
          occupancy_key = :occupancyKey, occupancy_binding = :binding, queue_order = :queueOrder,
          terminal_at_ms = :terminalAt, updated_at_ms = :now, revision = revision + 1
      WHERE client_user_message_id = :id AND state = :state AND revision = :revision
        AND NOT (
          :snapshot = 1 AND state = 'started' AND :nextState = 'started'
          AND destination IS :destination AND item_json IS :item
          AND receipt_json IS :receipt AND result_json IS :result
          AND occupancy_key IS :occupancyKey AND occupancy_binding IS :binding
          AND queue_order IS :queueOrder AND terminal_at_ms IS :terminalAt
        )
    `);
    const now = this.#now();
    let changed = 0;
    let terminalChanged = false;
    const sqliteStarted = timing ? performance.now() : 0;
    if (timing) timing.prepareMs = sqliteStarted - prepareStarted;
    let transactionStarted = false;
    try {
      this.#database.exec("BEGIN IMMEDIATE;");
      transactionStarted = true;
      if (timing) timing.beginMs = performance.now() - sqliteStarted;
      for (const record of records) {
        const id = record.clientUserMessageId;
        const pendingItem = pending.get(id);
        const queuedItem = queued.get(id);
        const run = runs.get(id);
        const receipt = receipts.get(id);
        // Full snapshots can be captured before a reserve or release. Only
        // the addressed composer transaction can change a ledger reservation.
        if (record.item?.composerTransfer?.ledgerOwned === true
          || (queuedItem ?? pendingItem)?.composerTransfer?.ledgerOwned === true) continue;
        const nextState = stateFromEvidence({
          pending: pendingItem,
          queued: queuedItem,
          run,
          receipt,
        });
        if (!nextState || !mayTransition(record.state, nextState)) continue;
        const evidenceItem = queuedItem ?? pendingItem ?? record.item;
        const destination = queuedItem ? "queued" : pendingItem ? "pending" : record.destination;
        const inferredOccupancy = taskOccupancyIdentity(run ?? evidenceItem);
        const preserveExactBinding = record.occupancyBinding === "exact"
          && (
            inferredOccupancy?.binding !== "exact"
            || inferredOccupancy.key !== record.occupancyKey
          );
        // A queued snapshot can have been captured before an addressed rekey.
        // Its old lane cannot change the command's binding or dispatch state.
        if (preserveExactBinding && (queuedItem || pendingItem) && !run && !TERMINAL_STATES.has(nextState)) continue;
        const inferredItem = run && inferredOccupancy?.binding === "exact"
          ? {
              ...evidenceItem,
              ...Object.fromEntries([
                "streamId", "provider", "projectRoot", "threadId", "taskTitle",
              ].flatMap((key) => run[key] == null ? [] : [[key, run[key]]])),
            }
          : evidenceItem;
        let item = preserveExactBinding ? record.item : inferredItem;
        if (record.withdrawnRunId && item?.dispatchingRunId === record.withdrawnRunId) {
          const { dispatchingRunId: _withdrawn, ...retained } = item;
          item = retained;
        }
        const occupancy = preserveExactBinding
          ? { key: record.occupancyKey, binding: record.occupancyBinding }
          : inferredOccupancy ?? (record.occupancyKey
            ? { key: record.occupancyKey, binding: record.occupancyBinding }
            : null);
        const explicitQueueOrder = Number(item?.queueOrder);
        const queueOrder = Number.isFinite(explicitQueueOrder)
          ? explicitQueueOrder
          : record.queueOrder ?? record.acceptedAtMs;
        const durableItem = item && occupancy
          ? {
              ...item,
              occupancyKey: occupancy.key,
              occupancyBinding: occupancy.binding,
              queueOrder,
            }
          : item;
        const terminal = TERMINAL_STATES.has(nextState);
        const encodeStarted = timing ? performance.now() : 0;
        const durableItemJson = durableItem ? JSON.stringify(durableItem) : null;
        const receiptValue = receipt ?? record.receipt;
        const receiptJson = receiptValue ? JSON.stringify(receiptValue) : null;
        const resultValue = receipt?.result ?? record.result;
        const resultJson = resultValue ? JSON.stringify(resultValue) : null;
        if (timing) timing.encodeMs = performance.now() - encodeStarted;
        const writeStarted = timing ? performance.now() : 0;
        const updated = update.run({
          snapshot: exactRecord ? 0 : 1,
          nextState,
          destination,
          item: durableItemJson,
          receipt: receiptJson,
          result: resultJson,
          occupancyKey: occupancy?.key ?? null,
          binding: occupancy?.binding ?? null,
          queueOrder: occupancy ? queueOrder : null,
          terminalAt: terminal ? now : record.terminalAtMs,
          now,
          id,
          state: record.state,
          revision: record.revision,
        });
        if (timing) timing.writeMs = performance.now() - writeStarted;
        terminalChanged ||= terminal && updated.changes > 0;
        changed += Number(updated.changes ?? 0);
      }
      const commitStarted = timing ? performance.now() : 0;
      this.#database.exec("COMMIT;");
      if (timing) timing.commitMs = performance.now() - commitStarted;
    } catch (error) {
      if (transactionStarted) this.#database.exec("ROLLBACK;");
      throw error;
    } finally {
      if (timing) timing.sqliteMs = performance.now() - sqliteStarted;
    }
    if (terminalChanged) {
      const archiveStarted = performance.now();
      try { this.#archiveTerminalPayloads(); }
      finally { if (timing) timing.archiveMs = performance.now() - archiveStarted; }
    }
    return { scanned: records.length, changed };
  }

  transition({
    clientUserMessageId,
    expectedStates = ACTIVE_STATES,
    expectedRevision = null,
    state,
    result = null,
    authoritativeTerminal = false,
    requireUniqueProviderAcceptance = false,
  }) {
    const id = String(clientUserMessageId ?? "").trim();
    const nextState = String(state ?? "").trim();
    if (!id) throw new TypeError("clientUserMessageId is required for command transition");
    if (![...ACTIVE_STATES, ...TERMINAL_STATES].includes(nextState)) {
      throw new TypeError(`invalid message command state ${nextState}`);
    }
    const current = this.get(id);
    if (!current) return { changed: false, idempotent: false, conflict: false, record: null };
    if (expectedRevision != null && current.revision !== expectedRevision) {
      return { changed: false, idempotent: false, conflict: true, record: current };
    }
    const incomingTerminalRevision = Number(result?.terminalRevision) || 0;
    const currentTerminalRevision = Number(current.result?.terminalRevision) || 0;
    const authoritativeUpdate = authoritativeTerminal === true
      && TERMINAL_STATES.has(nextState)
      && incomingTerminalRevision >= currentTerminalRevision
      && (
        current.state !== nextState
        || currentTerminalRevision === 0
        || incomingTerminalRevision > currentTerminalRevision
      );
    if (current.state === nextState && !authoritativeUpdate) {
      return { changed: false, idempotent: true, conflict: false, record: current };
    }
    const expected = new Set((Array.isArray(expectedStates) ? expectedStates : [expectedStates])
      .map((value) => String(value ?? "").trim()));
    if ((!expected.has(current.state) || !mayTransition(current.state, nextState)) && !authoritativeUpdate) {
      return { changed: false, idempotent: false, conflict: true, record: current };
    }
    const now = this.#now();
    const terminal = TERMINAL_STATES.has(nextState);
    const serializedResult = result == null
      ? current.result == null ? null : JSON.stringify(current.result)
      : JSON.stringify(result);
    // Expiry releases capacity, but a retained acceptance still competes for
    // the same provider turn. Check both receipt locations inside the CAS.
    const update = this.#database.prepare(`
      UPDATE message_commands
      SET state = ?, result_json = ?, terminal_at_ms = ?, updated_at_ms = ?,
          revision = revision + 1
      WHERE client_user_message_id = ? AND state = ? AND revision = ?
      ${requireUniqueProviderAcceptance ? UNIQUE_PROVIDER_ACCEPTANCE : ""}
    `).run(
      nextState,
      serializedResult,
      terminal ? now : current.terminalAtMs,
      now,
      id,
      current.state,
      current.revision,
      ...(requireUniqueProviderAcceptance
        ? PROVIDER_ACCEPTANCE_SOURCES.flatMap(() => [result.provider, result.threadId, result.turnId])
        : []),
    );
    if (update.changes === 0) {
      const record = this.get(id);
      return {
        changed: false,
        idempotent: record?.state === nextState,
        conflict: record?.state !== nextState,
        record,
      };
    }
    if (terminal) this.#archiveTerminalPayloads();
    return { changed: true, idempotent: false, conflict: false, record: this.get(id) };
  }

  get revision() {
    const row = this.#database.prepare(`
      SELECT data_version, total_changes() AS local_changes FROM pragma_data_version
    `).get();
    return `${row.data_version}:${row.local_changes}`;
  }

  deferredInputForCancellation({ id, clientUserMessageId = "" }) {
    const commandId = String(clientUserMessageId).trim();
    const records = commandId ? [this.get(commandId)].filter(Boolean) : this.#database.prepare(`
      SELECT ${COMMAND_RECORD_COLUMNS} FROM message_commands
      WHERE state IN ('accepted', 'queued', 'attention-required')
        AND CASE WHEN json_valid(item_json) THEN json_extract(item_json, '$.id') END = ?
      LIMIT 2
    `).all(String(id)).map(recordFromRow);
    if (records.length !== 1) return null;
    const record = records[0];
    const itemId = record.item?.id ?? record.result?.id ?? record.receipt?.result?.id;
    if (itemId !== id) return null;
    return record.item ?? { id: itemId, clientUserMessageId: record.clientUserMessageId };
  }

  writeComposerReservation(item, expectedToken, next) {
    const record = this.get(item?.clientUserMessageId);
    if (!record) return false;
    this.cancelQueuedInput(item, { checkComposer: true, composerToken: expectedToken });
    const updated = { ...record.item };
    if (next) {
      updated.composerTransfer = next;
      updated.paused = true;
    } else {
      delete updated.composerTransfer;
      if (record.item.composerTransfer.paused) updated.paused = true;
      else delete updated.paused;
    }
    const result = this.#database.prepare(`
      UPDATE message_commands SET item_json = ?, updated_at_ms = ?, revision = revision + 1
      WHERE client_user_message_id = ? AND state = ? AND revision = ?
    `).run(JSON.stringify(updated), this.#now(), record.clientUserMessageId, record.state, record.revision);
    if (result.changes !== 1) throw Object.assign(new Error("Владение сообщением изменилось"), {
      code: "ERR_DEFERRED_CANCEL_UNCONFIRMED",
    });
    return true;
  }

  #composerGrant(token) {
    return parseJson(this.#database.prepare(`
      SELECT grant_json FROM message_command_composer_grants WHERE token = ?
    `).get(token)?.grant_json);
  }

  updateComposerGrant(grant, { remove = false } = {}) {
    const stored = this.#composerGrant(grant.token);
    if (!stored || stored.id !== grant.id || clientMessageId(stored.item) !== clientMessageId(grant.item)) {
      throw new Error("Сохранённый перенос черновика не найден");
    }
    if (remove) {
      // Mask the old snapshot token until startup sees a snapshot without it.
      if (stored.fromRuntimeSnapshot === true) {
        this.#database.prepare("UPDATE message_command_composer_grants SET grant_json = 'null' WHERE token = ?")
          .run(grant.token);
      } else {
        this.#database.prepare("DELETE FROM message_command_composer_grants WHERE token = ?").run(grant.token);
      }
    } else {
      const updated = { ...stored, claimedBy: grant.claimedBy,
        effectAccepted: grant.effectAccepted, cleanupCompleted: grant.cleanupCompleted };
      this.#database.prepare("UPDATE message_command_composer_grants SET grant_json = ? WHERE token = ?")
        .run(JSON.stringify(updated), grant.token);
    }
  }

  overlayComposerGrants(value) {
    const rows = this.#database.prepare("SELECT token, grant_json FROM message_command_composer_grants").all();
    if (!rows.length) return value;
    const tokens = new Set(rows.map(row => row.token));
    const grants = rows.map(row => parseJson(row.grant_json)).filter(Boolean);
    return {
      ...value,
      deferredComposerTransfers: [
        ...(Array.isArray(value?.deferredComposerTransfers) ? value.deferredComposerTransfers : [])
          .filter(grant => !tokens.has(grant?.token)),
        ...grants,
      ],
    };
  }

  #commitComposerGrant(record, grant, result) {
    const { ownershipPending: _pending, ...confirmed } = grant;
    const now = this.#now();
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const updated = this.#database.prepare(`
        UPDATE message_commands
        SET state = 'cancelled', result_json = ?, terminal_at_ms = ?, updated_at_ms = ?, revision = revision + 1
        WHERE client_user_message_id = ? AND state = ? AND revision = ?
      `).run(JSON.stringify(result), now, now, record.clientUserMessageId, record.state, record.revision);
      if (updated.changes !== 1) throw Object.assign(new Error("Владение сообщением изменилось"), {
        code: "ERR_DEFERRED_CANCEL_UNCONFIRMED",
      });
      this.#database.prepare("INSERT INTO message_command_composer_grants (token, grant_json) VALUES (?, ?)")
        .run(grant.token, JSON.stringify(confirmed));
      this.#database.exec("COMMIT");
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
    return { owned: true };
  }

  cancelQueuedInput(item, {
    composerToken, checkComposer = false, legacyComposerGrant = false, composerGrant = null,
  } = {}) {
    const record = this.get(item?.clientUserMessageId);
    if (!record) return { owned: false }; // Existing raw legacy snapshot owner.
    const storedItemId = (owner) => owner.item?.id ?? owner.result?.id ?? owner.receipt?.result?.id;
    const hasProviderAcceptance = (owner) => [owner.result, owner.receipt?.result]
      .some(result => result?.providerAccepted === true || result?.steered === true);
    const refuse = (message = "Сообщение уже отправляется; отмена не подтверждена", owner = record) => {
      const error = Object.assign(new Error(message), {
        code: "ERR_DEFERRED_CANCEL_UNCONFIRMED",
      });
      if (composerToken && !checkComposer && owner && owner.clientUserMessageId === record.clientUserMessageId
        && storedItemId(owner) === item.id && hasProviderAcceptance(owner)) {
        const identity = taskOccupancyIdentity(item);
        if (sameComposerItem(owner.item, item) || (!owner.item && identity?.binding === "exact"
          && owner.occupancyBinding === "exact" && owner.occupancyKey === identity.key)) {
          error.composerOwnershipLost = true;
        }
      }
      throw error;
    };
    if (storedItemId(record) !== item.id) return refuse();
    const providerAccepted = hasProviderAcceptance(record);
    if (record.state === "cancelled" && !checkComposer) {
      if (composerToken) {
        if (providerAccepted || record.result?.turnId || record.receipt?.result?.turnId
          || record.result?.expired === true) return refuse();
        if (item.composerTransfer?.ledgerOwned === true) {
          const durableGrant = this.#composerGrant(composerToken);
          if (!durableGrant || clientMessageId(durableGrant.item) !== record.clientUserMessageId
            || !sameComposerItem(durableGrant.item, item)) return refuse();
          return { owned: true, duplicate: true, record };
        }
        if (!legacyComposerGrant) {
          const reserved = record.item ?? (record.archivedAtMs == null ? null : parseJsonOrNull(this.#database.prepare(`
            SELECT item_json FROM message_command_terminal_archive WHERE client_user_message_id = ? AND state = 'cancelled'
          `).get(record.clientUserMessageId)?.item_json));
          if (record.result?.cancellationScope !== "future-hub-dispatch" || !sameComposerItem(reserved, item)
            || reserved.composerTransfer?.token !== composerToken) return refuse();
        }
      }
      return { owned: true, duplicate: true, record };
    }
    if ((checkComposer || composerToken) && (!sameComposerItem(record.item, item)
      || (composerToken !== undefined && (record.item.composerTransfer?.token ?? null) !== composerToken))) return refuse();
    if (checkComposer && providerAccepted) return refuse("Сообщение уже принято провайдером");
    if (!["accepted", "queued", "attention-required"].includes(record.state)
      || providerAccepted) return refuse();
    if (checkComposer) {
      if (record.dispatchRun || record.item?.manualAction) return refuse();
      return { owned: true };
    }
    const result = { ...record.result, id: item.id, clientUserMessageId: record.clientUserMessageId,
      cancelled: true, deferred: false, queued: false, dispatching: false,
      cancellationScope: "future-hub-dispatch", providerEffectOutcome: "unknown" };
    if (record.item?.composerTransfer?.ledgerOwned === true) {
      if (!composerToken || composerGrant?.storage !== "ledger" || composerGrant.token !== composerToken
        || composerGrant.id !== item.id || clientMessageId(composerGrant.item) !== record.clientUserMessageId
        || !sameComposerItem(composerGrant.item, item)) return refuse();
      return this.#commitComposerGrant(record, composerGrant, result);
    }
    const outcome = this.transition({
      clientUserMessageId: record.clientUserMessageId, expectedStates: [record.state],
      expectedRevision: record.revision, state: "cancelled", result,
    });
    if (outcome.conflict || (!outcome.changed && !outcome.idempotent)) return refuse(undefined, outcome.record);
    return { owned: true, record: outcome.record };
  }

  recoverComposerCancellations(value) {
    this.#database.prepare(`
      UPDATE message_commands
      SET item_json = CASE WHEN json_extract(item_json, '$.composerTransfer.paused') = 1
        THEN json_remove(item_json, '$.composerTransfer')
        ELSE json_remove(item_json, '$.composerTransfer', '$.paused') END,
        updated_at_ms = ?, revision = revision + 1
      WHERE state IN ('accepted', 'queued', 'attention-required')
        AND CASE WHEN json_valid(item_json) THEN json_extract(item_json, '$.composerTransfer.ledgerOwned') END = 1
    `).run(this.#now());
    const savedGrants = Array.isArray(value?.deferredComposerTransfers) ? value.deferredComposerTransfers : [];
    const savedTokens = new Set(savedGrants.map(grant => grant?.token));
    const retired = this.#database.prepare(
      "SELECT token FROM message_command_composer_grants WHERE grant_json = 'null'",
    ).all();
    const removeRetired = this.#database.prepare("DELETE FROM message_command_composer_grants WHERE token = ?");
    for (const { token } of retired) if (!savedTokens.has(token)) removeRetired.run(token);
    if (!savedGrants.length) return;
    const existing = this.#database.prepare("SELECT 1 FROM message_command_composer_grants WHERE token = ?");
    const importGrant = this.#database.prepare(
      "INSERT INTO message_command_composer_grants (token, grant_json) VALUES (?, ?)",
    );
    const queued = new Set([value.queuedInputs, value.pendingInputs]
      .flatMap(items => Array.isArray(items) ? items.map(item => item?.id) : []));
    for (const grant of savedGrants) {
      const item = grant?.item;
      if (!item || grant.blocked) continue;
      if (!grant.token || grant.id !== item.id || queued.has(item.id) || item.composerTransfer?.token !== grant.token
        || !sameComposerItem(item, { ...grant.identity, id: grant.id })) {
        grant.blocked = true;
        continue;
      }
      if (existing.get(grant.token)) continue;
      try {
        const outcome = item.clientUserMessageId ? this.cancelQueuedInput(item, {
          composerToken: grant.token, legacyComposerGrant: grant.ownershipPending !== true,
        }) : null;
        delete grant.ownershipPending;
        if (outcome?.owned && Number.isFinite(Date.parse(grant.expiresAt))) {
          importGrant.run(grant.token, JSON.stringify({
            ...grant,
            storage: "ledger",
            fromRuntimeSnapshot: true,
            item: { ...item, composerTransfer: { ...item.composerTransfer, ledgerOwned: true } },
          }));
        }
      } catch (error) {
        if (error?.code !== "ERR_DEFERRED_CANCEL_UNCONFIRMED") throw error;
        grant.blocked = true;
      }
    }
  }

  expire({ isProtected, onExpired = () => {} } = {}) {
    // The runtime must supply its live ownership view. Opening a database alone
    // is never authority to expire a command belonging to a live provider run.
    if (typeof isProtected !== "function") throw new TypeError("expiry ownership guard is required");
    const now = this.#now();
    const placeholders = ACTIVE_STATES.map(() => "?").join(", ");
    const candidates = this.#database.prepare(`
      SELECT ${COMMAND_RECORD_COLUMNS} FROM message_commands
      WHERE state IN (${placeholders}) AND accepted_at_ms <= ?
      ORDER BY accepted_at_ms, client_user_message_id
    `).all(...ACTIVE_STATES, now - MESSAGE_COMMAND_LIFETIME_MS).map(recordFromRow);
    const expired = [];
    if (!candidates.length) return { scanned: 0, expired: 0 };
    const update = this.#database.prepare(`
      UPDATE message_commands SET state = 'cancelled', result_json = ?,
        terminal_at_ms = ?, updated_at_ms = ?, revision = revision + 1
      WHERE client_user_message_id = ? AND state = ? AND revision = ?
    `);
    this.#database.exec("BEGIN IMMEDIATE;");
    try {
      for (const record of candidates) {
        if (isProtected(record)) continue;
        const prior = projectedReceipt(record)?.result ?? record.result ?? {};
        const result = {
          ...prior,
          pending: false, deferred: false, queued: false, dispatching: false,
          completed: false, failed: false, cancelled: true, expired: true,
          reason: "message-command-expired",
          providerEffectOutcome: "unknown",
          expiredAt: new Date(now).toISOString(),
          message: "Срок жизни команды истёк (72 часа). Повторная отправка не выполнялась; исход у провайдера не установлен.",
        };
        const outcome = update.run(JSON.stringify(result), now, now,
          record.clientUserMessageId, record.state, record.revision);
        if (outcome.changes) expired.push({ ...record, state: "cancelled", result,
          terminalAtMs: now, updatedAtMs: now, revision: record.revision + 1 });
      }
      this.#database.exec("COMMIT;");
    } catch (error) {
      this.#database.exec("ROLLBACK;");
      throw error;
    }
    // Projection removal follows the one durable commit, never precedes it.
    for (const record of expired) onExpired(record);
    return { scanned: candidates.length, expired: expired.length };
  }

  rekeyOccupancy({ clientUserMessageId, expectedOccupancyKey = null, target, rotationSourceThreadId = null }) {
    const id = String(clientUserMessageId ?? "").trim();
    if (!id) throw new TypeError("clientUserMessageId is required for occupancy rekey");
    const next = taskOccupancyIdentity(target);
    if (!next || next.binding !== "exact") {
      throw new TypeError("exact streamId/provider/threadId occupancy binding is required");
    }
    const current = this.get(id);
    if (!current) return { changed: false, idempotent: false, conflict: false, record: null };
    const expected = String(expectedOccupancyKey ?? "").trim();
    const rotating = Boolean(rotationSourceThreadId);
    const exact = current.occupancyBinding === "exact";
    const retarget = exact && current.occupancyKey !== next.key;
    if (rotating || retarget) {
      const item = current.item;
      const accepted = [current.result, current.receipt?.result].some((result) => (
        result?.providerAccepted === true || result?.steered === true
      ));
      const uncertain = /UNCONFIRMED/i.test(String(item?.lastErrorCode ?? ""))
        || /unconfirmed/.test(String(item?.waitReason ?? ""));
      const sameCommand = item?.streamId === target.streamId && item.id === target.id
        && item.clientUserMessageId === id && target.clientUserMessageId === id;
      const allowed = rotating
        ? sameCommand && !accepted && !current.dispatchRun
          && ["accepted", "queued", "attention-required"].includes(current.state)
          && deferredInputCanFollowRotation(item, { ...target, sourceThreadId: rotationSourceThreadId })
          && (!exact || expected === current.occupancyKey)
        : streamMessageDelivery(item) && streamMessageDelivery(target)
        && ["queued", "attention-required", "dispatching"].includes(current.state)
        && !accepted && !uncertain && item.manualPaused !== true && target.manualPaused !== true
        && sameCommand
        && expected === current.occupancyKey
        && taskOccupancyIdentity(item.deliveryTarget)?.key === next.key
        && (current.state !== "dispatching" || (item.dispatchingAt
          && item.dispatchingAt === target.dispatchingAt));
      if (!allowed) return { changed: false, idempotent: false, conflict: true, record: current };
    }
    if (exact && !retarget && !rotating) {
      return {
        changed: false,
        idempotent: current.occupancyKey === next.key,
        conflict: current.occupancyKey !== next.key,
        record: current,
      };
    }
    if (expected && current.occupancyKey && expected !== current.occupancyKey) {
      return { changed: false, idempotent: false, conflict: true, record: current };
    }
    if (!ACTIVE_STATES.includes(current.state)) {
      return { changed: false, idempotent: false, conflict: true, record: current };
    }
    const nextItem = {
      ...(current.item ?? {}),
      ...Object.fromEntries([
        "streamId", "provider", "projectRoot", "threadId", "taskTitle",
      ].flatMap((key) => target?.[key] == null ? [] : [[key, target[key]]])),
      occupancyKey: next.key,
      occupancyBinding: next.binding,
      queueOrder: current.queueOrder ?? current.acceptedAtMs,
    };
    if (rotating) delete nextItem.deliveryTarget;
    const now = this.#now();
    const update = this.#database.prepare(`
      UPDATE message_commands
      SET occupancy_key = ?, occupancy_binding = 'exact', item_json = ?,
          queue_order = ?, updated_at_ms = ?, revision = revision + 1
      WHERE client_user_message_id = ? AND revision = ?
        AND state = ? AND ${exact
          ? "occupancy_binding = 'exact' AND occupancy_key = ?"
          : "(occupancy_binding IS NULL OR occupancy_binding = 'provisional')"}
    `).run(
      next.key,
      JSON.stringify(nextItem),
      nextItem.queueOrder,
      now,
      id,
      current.revision,
      current.state,
      ...(exact ? [current.occupancyKey] : []),
    );
    if (update.changes === 0) {
      const record = this.get(id);
      return {
        changed: false,
        idempotent: record?.occupancyBinding === "exact" && record.occupancyKey === next.key,
        conflict: record?.occupancyBinding === "exact" && record.occupancyKey !== next.key,
        record,
      };
    }
    return { changed: true, idempotent: false, conflict: false, record: this.get(id) };
  }

  activeCount() {
    const placeholders = ACTIVE_STATES.map(() => "?").join(", ");
    return Number(this.#database.prepare(`
      SELECT COUNT(*) AS count FROM message_commands WHERE state IN (${placeholders})
    `).get(...ACTIVE_STATES).count);
  }

  activeRecords() {
    const placeholders = ACTIVE_STATES.map(() => "?").join(", ");
    return this.#database.prepare(`
      SELECT ${COMMAND_RECORD_COLUMNS} FROM message_commands
      WHERE state IN (${placeholders})
      ORDER BY accepted_at_ms, client_user_message_id
    `).all(...ACTIVE_STATES).map(recordFromRow);
  }

  projectionRecords() {
    const terminalStates = [...TERMINAL_STATES];
    const placeholders = terminalStates.map(() => "?").join(", ");
    const terminal = this.#terminalHotLimit > 0
      ? this.#database.prepare(`
          SELECT ${COMMAND_RECORD_COLUMNS} FROM message_commands
          WHERE state IN (${placeholders}) AND archived_at_ms IS NULL
          ORDER BY terminal_at_ms DESC, client_user_message_id
          LIMIT ?
        `).all(...terminalStates, this.#terminalHotLimit).map(recordFromRow)
      : [];
    return [...this.activeRecords(), ...terminal];
  }

  retentionStats() {
    const active = this.activeCount();
    const terminalStates = [...TERMINAL_STATES];
    const placeholders = terminalStates.map(() => "?").join(", ");
    const terminal = this.#database.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN archived_at_ms IS NULL THEN 1 ELSE 0 END) AS hot,
        SUM(CASE WHEN archived_at_ms IS NOT NULL THEN 1 ELSE 0 END) AS tombstones
      FROM message_commands WHERE state IN (${placeholders})
    `).get(...terminalStates);
    const archive = this.#database.prepare(`
      SELECT COUNT(*) AS count FROM message_command_terminal_archive
    `).get();
    return {
      active,
      terminal: Number(terminal.total ?? 0),
      hotTerminal: Number(terminal.hot ?? 0),
      terminalTombstones: Number(terminal.tombstones ?? 0),
      archivedPayloads: Number(archive.count ?? 0),
    };
  }

  acceptedTerminalCommands(identity = null) {
    const rows = identity
      ? this.#database.prepare(`
        SELECT client_user_message_id, revision, receipt_json, result_json, occupancy_binding,
          CAST(occupancy_key AS BLOB) AS occupancy_key_bytes
        FROM message_commands
        WHERE state = 'started'
          AND (CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.turnId') END = ?
            OR CASE WHEN json_valid(receipt_json) THEN json_extract(receipt_json, '$.result.turnId') END = ?)
      `).all(identity.turnId, identity.turnId)
      : this.#database.prepare(`
        SELECT client_user_message_id, revision, receipt_json, result_json, occupancy_binding,
          CAST(occupancy_key AS BLOB) AS occupancy_key_bytes
        FROM message_commands WHERE state = 'started'
      `).all();
    return rows.flatMap(row => {
      const receipt = parseJson(row.receipt_json);
      if (receipt?.clientUserMessageId && receipt.clientUserMessageId !== row.client_user_message_id) return [];
      const result = parseJson(row.result_json);
      const accepted = [result, receipt?.result].filter(candidate => candidate?.providerAccepted === true);
      const evidence = accepted[0];
      if (!evidence || accepted.some(other => other.steered === true
        || !other.provider || !other.threadId || !other.turnId || other.provider !== evidence.provider
        || other.threadId !== evidence.threadId || other.turnId !== evidence.turnId
        || (other.runId && evidence.runId && other.runId !== evidence.runId))) return [];
      if (identity && (evidence.provider !== identity.provider || evidence.threadId !== identity.threadId
        || evidence.turnId !== identity.turnId)) return [];
      const receiptBinding = receipt?.result?.providerAccepted === true ? {
        ...receipt.result, streamId: receipt.result.streamId ?? receipt.streamId,
        projectRoot: receipt.result.projectRoot ?? receipt.projectRoot,
      } : null;
      const resultBinding = result?.providerAccepted === true ? result : null;
      const bindings = [resultBinding, receiptBinding].filter(Boolean);
      const exactOccupancy = row.occupancy_binding === "exact";
      const occupancyKey = row.occupancy_key_bytes == null ? null : Buffer.from(row.occupancy_key_bytes).toString("utf8");
      if ((receiptBinding && receipt.streamId && receiptBinding.streamId !== receipt.streamId)
        || (exactOccupancy && bindings.some(binding => (binding.streamId || binding.projectRoot)
          && taskOccupancyIdentity(binding)?.key !== occupancyKey))) return [];
      const exactReceipt = accepted.length === 2 && receipt.clientUserMessageId === row.client_user_message_id
        && evidence.runId && evidence.runId === receipt.result.runId && exactOccupancy
        && bindings.every(binding => taskOccupancyIdentity(binding)?.key === occupancyKey);
      return [{
        clientUserMessageId: row.client_user_message_id,
        revision: row.revision,
        exactReceipt: Boolean(exactReceipt),
        provider: evidence.provider,
        threadId: evidence.threadId,
        turnId: evidence.turnId,
        runId: evidence.runId ?? null,
        providerAcceptedAt: Object.hasOwn(evidence, "providerAcceptedAt")
          ? evidence.providerAcceptedAt : evidence.deliveredAt ?? null,
      }];
    });
  }

  get(id) {
    return recordFromRow(this.#database.prepare(`
      SELECT ${COMMAND_RECORD_COLUMNS} FROM message_commands WHERE client_user_message_id = ?
    `).get(String(id ?? "").trim()));
  }

  withCurrentCommand(clientUserMessageId, operation) {
    // Recovery may settle a separate database synchronously. Reserve the ledger
    // writer until that transaction completes so refusal cannot change underneath it.
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation(this.get(clientUserMessageId));
      if (result?.then) throw new TypeError("Message command proof callback must be synchronous");
      return result;
    } finally {
      this.#database.exec("ROLLBACK");
    }
  }

  projectReceipt(receipt) {
    const row = this.#database.prepare(`
      SELECT ${RECEIPT_COLUMNS} FROM message_commands WHERE client_user_message_id = ?
    `).get(clientMessageId(receipt));
    const record = recordFromRow(row);
    return record ? projectedReceipt(record) ?? receipt : receipt;
  }

  #projectionBatch(kind, ids, read) {
    // Keep only the latest batch per reader. total_changes covers this
    // connection and data_version covers commits on other connections.
    // Never let an uncommitted view survive a rollback.
    if (this.#database.isTransaction) return read();
    const revision = this.revision;
    const prior = this.#projectionBatches.get(kind);
    if (prior?.revision === revision && ids.length === prior.ids.length
      && ids.every((id, index) => id === prior.ids[index])) return prior.value;
    const value = read();
    this.#projectionBatches.set(kind, { revision, ids, value });
    return value;
  }

  #readReceiptBatch(ids) {
    const positions = ids.map((_, index) => `(${index}, ?)`).join(", ");
    // Let SQLite match each bound ID exactly as get() does. Decoding the stored
    // TEXT key in JS cannot round-trip every accepted JSON string.
    const rows = this.#database.prepare(`
      WITH requested(receipt_position, requested_id) AS (VALUES ${positions})
      SELECT receipt_position, ${RECEIPT_COLUMNS} FROM requested
      JOIN message_commands ON client_user_message_id = requested_id
    `).all(...ids);
    const projected = [];
    for (const row of rows) projected[row.receipt_position] = projectedReceipt(recordFromRow(row));
    return projected;
  }

  projectReceipts(receipts) {
    if (!receipts.length) return [];
    const ids = receipts.map(clientMessageId);
    const projected = this.#projectionBatch("receipts", ids, () => this.#readReceiptBatch(ids));
    // Runtime-only values belong to this caller, even on a cache hit.
    const copies = structuredClone(projected);
    return receipts.map((receipt, index) => copies[index] ?? receipt);
  }

  records() {
    return this.#database.prepare(`
      SELECT ${COMMAND_RECORD_COLUMNS} FROM message_commands ORDER BY accepted_at_ms, client_user_message_id
    `).all().map(recordFromRow);
  }

  overlay(value) {
    return overlayRecords(value, this.#recordsForSnapshot(value));
  }

  withoutOwnedProjections(value) {
    if (!value || typeof value !== "object") return value;
    const projectionKeys = ["pendingInputs", "queuedInputs", "desktopMessageReceipts"];
    const ids = new Set(projectionKeys.flatMap(key => (
      Array.isArray(value[key]) ? value[key].map(clientMessageId).filter(Boolean) : []
    )));
    if (!ids.size) return value;
    const keys = [...ids];
    const owned = this.#projectionBatch("ownership", keys, () => {
      const owns = this.#database.prepare("SELECT 1 FROM message_commands WHERE client_user_message_id = ?");
      return new Set(keys.filter(id => owns.get(id)));
    });
    if (!owned.size) return value;
    const compacted = { ...value };
    for (const key of projectionKeys) {
      compacted[key] = Array.isArray(value[key])
        ? value[key].filter(item => !owned.has(clientMessageId(item))) : value[key];
    }
    return compacted;
  }

  #recordsForSnapshot(value) {
    const records = new Map(this.projectionRecords()
      .map((record) => [record.clientUserMessageId, record]));
    // A stale snapshot can still reference a command whose payload was archived.
    // Resolve only those exact IDs; tombstones remain authority beyond hot retention.
    for (const item of [
      ...(Array.isArray(value?.pendingInputs) ? value.pendingInputs : []),
      ...(Array.isArray(value?.queuedInputs) ? value.queuedInputs : []),
      ...(Array.isArray(value?.desktopMessageReceipts) ? value.desktopMessageReceipts : []),
      ...(Array.isArray(value?.activeRuns) ? value.activeRuns : []),
      ...(value?.activeRun ? [value.activeRun] : []),
    ]) {
      const id = clientMessageId(item);
      if (!id || records.has(id)) continue;
      const record = this.get(id);
      if (record) records.set(id, record);
    }
    return [...records.values()];
  }

  #archiveTerminalPayloads() {
    const terminalStates = [...TERMINAL_STATES];
    const placeholders = terminalStates.map(() => "?").join(", ");
    const now = this.#now();
    const cutoff = now - this.#terminalHotRetentionMs;
    this.#database.prepare(`
      UPDATE message_commands
      SET terminal_at_ms = COALESCE(updated_at_ms, accepted_at_ms)
      WHERE client_user_message_id IN (
        SELECT client_user_message_id
        FROM message_commands INDEXED BY message_commands_missing_terminal_time_idx
        WHERE terminal_at_ms IS NULL AND state IN (${TERMINAL_STATES_SQL})
        ORDER BY updated_at_ms, client_user_message_id
        LIMIT ?
      )
    `).run(this.#terminalArchiveBatch);
    const hotCount = Number(this.#database.prepare(`
      SELECT COUNT(*) AS count FROM message_commands
      WHERE state IN (${placeholders}) AND archived_at_ms IS NULL
    `).get(...terminalStates).count);
    const hasExcess = hotCount > this.#terminalHotLimit;
    // Keep the age predicate indexable and load payloads only after the ordered limit.
    const candidates = this.#database.prepare(`
      WITH candidate_ids AS MATERIALIZED (
        SELECT client_user_message_id FROM message_commands
        WHERE state IN (${placeholders}) AND archived_at_ms IS NULL
        ${hasExcess ? "" : "AND terminal_at_ms <= ?"}
        ORDER BY terminal_at_ms, client_user_message_id
        LIMIT ?
      )
      SELECT commands.*, CAST(commands.occupancy_key AS BLOB) AS occupancy_key_bytes
      FROM candidate_ids
      JOIN message_commands AS commands USING (client_user_message_id)
      ORDER BY commands.terminal_at_ms, commands.client_user_message_id
    `).all(...terminalStates, ...(hasExcess ? [] : [cutoff]), this.#terminalArchiveBatch);
    if (!candidates.length) return { archived: 0, pruned: 0 };
    const archive = this.#database.prepare(`
      INSERT OR REPLACE INTO message_command_terminal_archive (
        client_user_message_id, fingerprint, state, destination,
        item_json, receipt_json, result_json, accepted_at_ms,
        terminal_at_ms, archived_at_ms, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const compact = this.#database.prepare(`
      UPDATE message_commands
      SET item_json = NULL, receipt_json = NULL, dispatch_run_json = NULL, result_json = ?, archived_at_ms = ?,
          updated_at_ms = ?, revision = revision + 1
      WHERE client_user_message_id = ? AND archived_at_ms IS NULL
    `);
    this.#database.exec("BEGIN IMMEDIATE;");
    try {
      for (const row of candidates) {
        const record = recordFromRow(row);
        archive.run(
          row.client_user_message_id,
          row.fingerprint,
          row.state,
          row.destination,
          row.item_json,
          row.receipt_json,
          row.result_json,
          row.accepted_at_ms,
          row.terminal_at_ms ?? now,
          now,
          row.revision,
        );
        compact.run(
          JSON.stringify(terminalRetryTombstone(record)),
          now,
          now,
          row.client_user_message_id,
        );
      }
      this.#database.prepare(`
        DELETE FROM message_command_terminal_archive
        WHERE client_user_message_id IN (
          SELECT client_user_message_id
          FROM message_command_terminal_archive
          ORDER BY archived_at_ms DESC, client_user_message_id DESC
          LIMIT -1 OFFSET ?
        )
      `).run(this.#terminalArchiveLimit);
      this.#database.exec("COMMIT;");
    } catch (error) {
      this.#database.exec("ROLLBACK;");
      throw error;
    }
    return { archived: candidates.length, pruned: Math.max(0, candidates.length - this.#terminalArchiveLimit) };
  }

  close() {
    this.#database.close();
  }
}

export function overlayMessageCommandLedgerSync(dataDir, value) {
  let ledger;
  try {
    ledger = new MessageCommandLedgerStore({ dataDir, readOnly: true });
    return ledger.overlay(value);
  } catch (error) {
    if (/unable to open database file|no such (?:table|column)/iu.test(String(error?.message ?? error))) return value;
    throw error;
  } finally {
    ledger?.close();
  }
}
