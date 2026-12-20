import { observeRuntimeWorkerMemory } from "../../domain/runtime-worker-memory.mjs";
import { serializableTaskRun } from "../../domain/task-runs.mjs";
import { existsSync, renameSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

import { readJsonWithBackup } from "./state-store.mjs";
import { AsyncSqliteMutationQueue } from "./async-sqlite-mutation-queue.mjs";
import { runtimeDatabaseMutations } from "./runtime-database-mutations.mjs";
import {
  MessageCommandLedgerStore,
  overlayMessageCommandLedgerSync,
} from "./message-command-ledger-store.mjs";

const BUSY_TIMEOUT_MS = 0;
export const TASK_SELECTION_STATE_KEY = "task-selection";
const PROVIDER_MODEL_DEFAULT_KEY_PREFIX = "provider-model-default:";
const PROVIDER_MODEL_DEFAULT_RECEIPT_LIMIT = 256;
const PROVIDER_MODEL_DEFAULT_COMMAND_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u;

function recoverableDatabaseError(error) {
  return /(?:file is not a database|database disk image is malformed|malformed database schema)/iu
    .test(String(error?.message ?? ""));
}

function preserveCorruptRuntimeDatabase(dataDir) {
  const file = runtimeDatabasePath(dataDir);
  const suffix = `.corrupt-${new Date().toISOString().replaceAll(/[:.]/gu, "-")}`;
  let preserved = false;
  for (const candidate of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      renameSync(candidate, `${candidate}${suffix}`);
      preserved = true;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return preserved;
}

export function readRuntimeTable(dataDir, table, read) {
  let database;
  try {
    database = openRuntimeDatabase(dataDir, { readOnly: true });
    const schema = database.prepare("SELECT type FROM sqlite_schema WHERE name = ?").get(table);
    if (!schema) return null;
    if (schema.type !== "table") throw new Error("Invalid runtime table schema type");
    return read(database);
  } catch (error) {
    // SQLite reports CANTOPEN for a missing read-only file.
    if (!database && (Number(error.errcode) & 0xff) === 14 && !existsSync(runtimeDatabasePath(dataDir))) return null;
    throw error;
  } finally { database?.close(); }
}

export function runtimeDatabasePath(dataDir) {
  return path.join(path.resolve(dataDir), "runtime.sqlite");
}

export function configureRuntimeDatabase(database) {
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};
    CREATE TABLE IF NOT EXISTS runtime_state (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS runtime_provider_model_default_receipts (
      command_id TEXT NOT NULL UNIQUE,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS telegram_message_bindings (
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      project_root TEXT NOT NULL,
      task_title TEXT,
      created_at TEXT,
      created_ms INTEGER,
      updated_ms INTEGER NOT NULL,
      binding_json TEXT NOT NULL,
      PRIMARY KEY (chat_id, message_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS telegram_message_bindings_recent_idx
      ON telegram_message_bindings(updated_ms DESC, chat_id, message_id);
    CREATE TABLE IF NOT EXISTS runtime_store_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS runtime_deferred_intake (
      id TEXT PRIMARY KEY,
      destination TEXT NOT NULL CHECK (destination IN ('pending', 'queued')),
      item_json TEXT NOT NULL,
      receipt_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS runtime_message_no_intake_fences (
      command_id TEXT PRIMARY KEY,
      proof_json TEXT NOT NULL,
      fenced_at_ms INTEGER NOT NULL
    ) WITHOUT ROWID;
  `);
}

export function openRuntimeDatabase(dataDir, { readOnly = false } = {}) {
  const database = new DatabaseSync(runtimeDatabasePath(dataDir), readOnly ? { readOnly: true } : {});
  try {
    if (!readOnly) configureRuntimeDatabase(database);
    else database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function parseStateRow(row) {
  if (!row?.value_json) return null;
  return JSON.parse(row.value_json);
}

function readDeferredIntakeRows(database) {
  try {
    return database.prepare(`
      SELECT id, destination, item_json, receipt_json
      FROM runtime_deferred_intake
      ORDER BY created_at, id
    `).all();
  } catch (error) {
    if (/no such table/iu.test(String(error?.message ?? error))) return [];
    throw error;
  }
}

function mergeDeferredIntake(value, rows) {
  if (!rows.length) return value;
  const state = value && typeof value === "object" ? value : {};
  const pendingInputs = Array.isArray(state.pendingInputs) ? state.pendingInputs : [];
  const queuedInputs = Array.isArray(state.queuedInputs) ? state.queuedInputs : [];
  const receipts = Array.isArray(state.desktopMessageReceipts) ? state.desktopMessageReceipts : [];
  const inputIds = new Set([...pendingInputs, ...queuedInputs].map((item) => String(item?.id ?? "")));
  const receiptIds = new Set(receipts.map((receipt) => String(receipt?.clientUserMessageId ?? "")));
  for (const row of rows) {
    const item = JSON.parse(row.item_json);
    const itemId = String(item?.id ?? row.id ?? "");
    if (itemId && !inputIds.has(itemId)) {
      (row.destination === "queued" ? queuedInputs : pendingInputs).push(item);
      inputIds.add(itemId);
    }
    if (!row.receipt_json) continue;
    const receipt = JSON.parse(row.receipt_json);
    const receiptId = String(receipt?.clientUserMessageId ?? "");
    if (receiptId && !receiptIds.has(receiptId)) {
      receipts.push(receipt);
      receiptIds.add(receiptId);
    }
  }
  state.pendingInputs = pendingInputs;
  state.queuedInputs = queuedInputs;
  state.desktopMessageReceipts = receipts;
  return state;
}

function readMergedRuntimeState(database) {
  const rows = database.prepare(
    "SELECT key, value_json, updated_at FROM runtime_state WHERE key IN ('main', ?)",
  ).all(TASK_SELECTION_STATE_KEY);
  const main = rows.find(row => row.key === "main");
  const selection = rows.find(row => row.key === TASK_SELECTION_STATE_KEY);
  const state = parseStateRow(main);
  // A full save by an older installed runtime does not consume this key.
  // Its newer checkpoint then owns the selection as well as the rest of the state.
  const value = selection && (!main || selection.updated_at >= main.updated_at)
    ? { ...state, ...parseStateRow(selection) } : state;
  return mergeDeferredIntake(value, readDeferredIntakeRows(database));
}

function runtimeCommandReferences(value, commandId) {
  if (!value || typeof value !== "object") return [];
  const groups = [
    ["pendingInputs", value.pendingInputs],
    ["queuedInputs", value.queuedInputs],
    ["desktopMessageReceipts", value.desktopMessageReceipts],
    ["activeRuns", Array.isArray(value.activeRuns) ? value.activeRuns : value.activeRun ? [value.activeRun] : []],
  ];
  return groups.flatMap(([kind, entries]) => (Array.isArray(entries) ? entries : [])
    .filter(entry => String(entry?.clientUserMessageId ?? entry?.id ?? "").trim() === commandId)
    .map(() => kind));
}

function runtimeTableColumns(database, table) {
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table)) {
    return new Set();
  }
  return new Set(database.prepare(`PRAGMA table_info("${table}")`).all().map(column => String(column.name)));
}

function payloadCommandReference(database, table, payloadExpression, commandId, join = "") {
  return database.prepare(`
    SELECT 1 FROM ${table} AS record ${join}
    WHERE CASE WHEN json_valid(${payloadExpression}) THEN ? IN (
      json_extract(${payloadExpression}, '$.history.clientUserMessageId'),
      json_extract(${payloadExpression}, '$.completion.clientUserMessageId'),
      json_extract(${payloadExpression}, '$.history.providerStart.clientUserMessageId')
    ) ELSE 0 END
    LIMIT 1
  `).get(commandId);
}

function assertNoProviderCommandReference(database, commandId) {
  const outboxColumns = runtimeTableColumns(database, "provider_turn_terminal_outbox");
  const terminalColumns = runtimeTableColumns(database, "provider_turn_terminals");
  if (outboxColumns.size) {
    if (outboxColumns.has("command_client_user_message_id") && database.prepare(`
      SELECT 1 FROM provider_turn_terminal_outbox
      WHERE command_client_user_message_id = ? LIMIT 1
    `).get(commandId)) throw new Error("Runtime provider outbox retains admitted Start command evidence");
    if (outboxColumns.has("payload_json")) {
      const hasTerminalPayload = terminalColumns.has("payload_json");
      const payload = hasTerminalPayload
        ? "COALESCE(NULLIF(record.payload_json, ''), terminal.payload_json)" : "record.payload_json";
      const join = hasTerminalPayload ? `LEFT JOIN provider_turn_terminals AS terminal
        ON terminal.provider = record.provider AND terminal.thread_id = record.thread_id
          AND terminal.turn_id = record.turn_id AND terminal.terminal_revision = record.terminal_revision` : "";
      if (payloadCommandReference(database, "provider_turn_terminal_outbox", payload, commandId, join)) {
        throw new Error("Runtime provider outbox payload retains admitted Start command evidence");
      }
    }
  }
  if (terminalColumns.has("payload_json")
      && payloadCommandReference(database, "provider_turn_terminals", "record.payload_json", commandId)) {
    throw new Error("Runtime provider terminal retains admitted Start command evidence");
  }
}

function fenceRuntimeNoIntake(database, identity, now) {
  const proofJson = JSON.stringify(identity);
  const existing = database.prepare(`
    SELECT proof_json, fenced_at_ms FROM runtime_message_no_intake_fences WHERE command_id = ?
  `).get(identity.commandId);
  if (existing) {
    if (existing.proof_json !== proofJson) throw new Error("Runtime no-intake fence identity changed");
    return { identity, fencedAtMs: Number(existing.fenced_at_ms), same: true };
  }
  const fencedAtMs = now();
  database.prepare(`
    INSERT INTO runtime_message_no_intake_fences (command_id, proof_json, fenced_at_ms)
    VALUES (?, ?, ?)
  `).run(identity.commandId, proofJson, fencedAtMs);
  return { identity, fencedAtMs, same: false };
}

class RuntimeStateWriter {
  constructor(dataDir) {
    this.sequence = 0;
    this.pending = new Map();
    this.closed = false;
    this.failure = null;
    this.worker = new Worker(new URL("./runtime-state-writer-worker.mjs", import.meta.url), {
      workerData: { dataDir },
    });
    observeRuntimeWorkerMemory("runtimeState", this.worker);
    this.exit = new Promise((resolve) => {
      this.worker.once("exit", (code) => {
        this.closed = true;
        if (code !== 0) this.failure ??= new Error(`runtime state writer exited with code ${code}`);
        else if (this.pending.size) this.failure ??= new Error("runtime state writer exited before completing requests");
        if (this.failure) this.#rejectPending(this.failure);
        resolve(code);
      });
    });
    this.worker.on("message", (message) => {
      const request = this.pending.get(message?.id);
      if (!request) return;
      this.pending.delete(message.id);
      request.finishReply?.(message.timing);
      if (message.error) {
        const error = new Error(message.error.message);
        error.code = message.error.code;
        error.stack = message.error.stack ?? error.stack;
        request.reject(error);
      } else {
        request.resolve(message.value);
      }
    });
    this.worker.on("error", (error) => {
      this.failure ??= error;
      this.closed = true;
      this.#rejectPending(error);
    });
  }

  request(type, payload = {}, timing = null) {
    if (this.closed) return Promise.reject(this.failure ?? new Error("runtime state writer is closed"));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const request = { resolve, reject };
      this.pending.set(id, request);
      try {
        const requestPayload = timing ? { ...payload, traceTiming: true } : payload;
        const post = () => this.worker.postMessage({ id, type, payload: requestPayload });
        if (timing) {
          timing.sync("writerDispatch", post);
          request.finishReply = timing.writerPosted();
        } else post();
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async close() {
    if (this.closed) {
      await this.exit;
      if (this.failure) throw this.failure;
      return;
    }
    const closing = this.request("close");
    this.closed = true;
    await closing;
    await this.exit;
  }

  #rejectPending(error) {
    for (const request of this.pending.values()) {
      request.finishReply?.();
      request.reject(error);
    }
    this.pending.clear();
  }
}

export function readRuntimeStateSync(dataDir) {
  let database;
  let current = null;
  try {
    database = openRuntimeDatabase(dataDir, { readOnly: true });
    current = readMergedRuntimeState(database);
  } catch (error) {
    if (!/unable to open database file|no such table/iu.test(String(error?.message ?? error))) throw error;
  } finally {
    database?.close();
  }
  return overlayMessageCommandLedgerSync(dataDir, current);
}

export async function readRuntimeState(dataDir, {
  legacyFile = path.join(dataDir, "state.json"),
  legacyBackupFile = `${legacyFile}.bak`,
} = {}) {
  const current = readRuntimeStateSync(dataDir);
  if (current) return current;
  return (await readJsonWithBackup(legacyFile, { backupFile: legacyBackupFile })).value;
}

async function existingFiles(files) {
  const result = [];
  for (const file of files) {
    try {
      if ((await stat(file)).isFile()) result.push(file);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return result;
}

async function archiveLegacyFiles(dataDir, files, label) {
  const present = await existingFiles(files);
  if (!present.length) return [];
  const directory = path.join(path.resolve(dataDir), "migrations", "runtime-sqlite", label);
  await mkdir(directory, { recursive: true });
  const archived = [];
  for (const source of present) {
    let target = path.join(directory, path.basename(source));
    if (await stat(target).then(() => true, () => false)) {
      target = path.join(directory, `${Date.now()}-${path.basename(source)}`);
    }
    try {
      await rename(source, target);
    } catch (error) {
      if (error?.code === "EXDEV") {
        await copyFile(source, target);
        await rm(source, { force: true });
      } else if (error?.code === "ENOENT") {
        continue;
      } else {
        throw error;
      }
    }
    archived.push(target);
  }
  return archived;
}

export class RuntimeStateStore {
  #database;
  #messageCommands;
  #snapshotWrites = new AsyncSqliteMutationQueue();
  #scopedDeferredRuns = new WeakSet();
  #messageCommandExpiry = null;
  #writer;
  #writerMutations;
  #dataDir;
  #legacyFile;
  #legacyBackupFile;
  #recoveredDatabase = false;
  #commandTrace;

  constructor({
    dataDir,
    legacyFile = path.join(dataDir, "state.json"),
    legacyBackupFile = `${legacyFile}.bak`,
    messageCommandOptions = {},
    commandTrace = null,
  }) {
    this.#dataDir = path.resolve(dataDir);
    this.#legacyFile = path.resolve(legacyFile);
    this.#legacyBackupFile = path.resolve(legacyBackupFile);
    try {
      this.#database = openRuntimeDatabase(this.#dataDir);
    } catch (error) {
      if (!recoverableDatabaseError(error) || !preserveCorruptRuntimeDatabase(this.#dataDir)) throw error;
      this.#database = openRuntimeDatabase(this.#dataDir);
      this.#recoveredDatabase = true;
    }
    this.#messageCommands = new MessageCommandLedgerStore({
      dataDir: this.#dataDir,
      ...messageCommandOptions,
    });
    this.#commandTrace = commandTrace;
    this.#writerMutations = runtimeDatabaseMutations(this.#dataDir);
  }

  async load() {
    const legacyCurrent = readMergedRuntimeState(this.#database);
    this.#messageCommands.migrateLegacy(legacyCurrent);
    await this.#snapshotWrites.run(() => this.#messageCommands.recoverComposerCancellations(legacyCurrent),
      { timeoutMs: 5_000 });
    const current = this.#messageCommands.overlayComposerGrants(this.#messageCommands.overlay(legacyCurrent));
    if (current) {
      await archiveLegacyFiles(
        this.#dataDir,
        [this.#legacyFile, this.#legacyBackupFile],
        "state",
      );
      return {
        value: current,
        source: runtimeDatabasePath(this.#dataDir),
        recovered: this.#recoveredDatabase,
      };
    }

    const legacy = await readJsonWithBackup(this.#legacyFile, { backupFile: this.#legacyBackupFile });
    if (!legacy.value) return { value: null, source: null, recovered: this.#recoveredDatabase };
    this.#messageCommands.migrateLegacy(legacy.value);
    await this.save(legacy.value);
    await this.#snapshotWrites.run(() => this.#messageCommands.recoverComposerCancellations(legacy.value),
      { timeoutMs: 5_000 });
    await archiveLegacyFiles(
      this.#dataDir,
      [this.#legacyFile, this.#legacyBackupFile],
      "state",
    );
    return {
      value: this.#messageCommands.overlayComposerGrants(this.#messageCommands.overlay(legacy.value)),
      source: legacy.source,
      recovered: legacy.recovered,
      migrated: true,
    };
  }

  read() {
    return this.#messageCommands.overlayComposerGrants(this.#messageCommands.overlay(readMergedRuntimeState(this.#database)));
  }

  providerModelDefaults() {
    const rows = this.#database.prepare(`
      SELECT key, value_json FROM runtime_state
      WHERE key BETWEEN 'provider-model-default:' AND 'provider-model-default;'
      ORDER BY key
    `).all();
    return Object.fromEntries(rows.map(row => [
      row.key.slice(PROVIDER_MODEL_DEFAULT_KEY_PREFIX.length), parseStateRow(row),
    ]));
  }

  saveProviderModelDefault(provider, model, options) {
    const write = () => {
      const row = this.#database.prepare(`
        INSERT INTO runtime_state (key, value_json, updated_at)
        VALUES (?, json_object('model', ?, 'revision', 1), ?)
        ON CONFLICT(key) DO UPDATE SET
          value_json = json_object(
            'model', json_extract(excluded.value_json, '$.model'),
            'revision', json_extract(runtime_state.value_json, '$.revision')
              + (json_extract(runtime_state.value_json, '$.model') <> json_extract(excluded.value_json, '$.model'))
          ),
          updated_at = excluded.updated_at
        RETURNING value_json
      `).get(PROVIDER_MODEL_DEFAULT_KEY_PREFIX + provider, model, new Date().toISOString());
      return parseStateRow(row);
    };
    const requestId = options?.requestId;
    if (!requestId) return this.#writerMutations.run(write, options);
    if (typeof requestId !== "string" || !PROVIDER_MODEL_DEFAULT_COMMAND_ID.test(requestId)) {
      throw Object.assign(new Error("Некорректный идентификатор записи модели"), { providerModelDefaultNotApplied: true });
    }
    return this.#writerMutations.run(() => {
      let receiptAbsent = false;
      let commitAttempted = false;
      try {
        this.#database.exec("BEGIN IMMEDIATE");
        const existing = this.#database.prepare(`
          SELECT provider, model, revision FROM runtime_provider_model_default_receipts WHERE command_id = ?
        `).get(requestId);
        receiptAbsent = !existing;
        if (existing && (existing.provider !== provider || existing.model !== model)) {
          throw new Error("Идентификатор записи модели уже использован для другого запроса");
        }
        const saved = existing ? { model: existing.model, revision: existing.revision } : write();
        if (!existing) {
          this.#database.prepare(`
            INSERT INTO runtime_provider_model_default_receipts (command_id, provider, model, revision)
            VALUES (?, ?, ?, ?)
          `).run(requestId, provider, model, saved.revision);
          this.#database.prepare(`
            DELETE FROM runtime_provider_model_default_receipts WHERE rowid <= (
              SELECT rowid FROM runtime_provider_model_default_receipts
              ORDER BY rowid DESC LIMIT 1 OFFSET ?
            )
          `).run(PROVIDER_MODEL_DEFAULT_RECEIPT_LIMIT);
        }
        commitAttempted = true;
        this.#database.exec("COMMIT");
        return saved;
      } catch (error) {
        const canRollback = this.#database.isTransaction;
        if (canRollback) this.#database.exec("ROLLBACK");
        if (receiptAbsent && (canRollback || !commitAttempted)) error.providerModelDefaultNotApplied = true;
        throw error;
      }
    }, options);
  }

  providerModelDefaultOutcome(requestId, provider) {
    if (typeof requestId !== "string" || !PROVIDER_MODEL_DEFAULT_COMMAND_ID.test(requestId)
      || !["codex", "claude", "opencode"].includes(provider)) return Promise.resolve(null);
    return this.#writerMutations.run(() => {
      const row = this.#database.prepare(`
        SELECT receipt.model, receipt.revision, current.value_json
        FROM runtime_provider_model_default_receipts AS receipt
        JOIN runtime_state AS current ON current.key = ?
        WHERE receipt.command_id = ? AND receipt.provider = ?
      `).get(PROVIDER_MODEL_DEFAULT_KEY_PREFIX + provider, requestId, provider);
      return row ? {
        receipt: { provider, model: row.model, revision: row.revision },
        current: parseStateRow(row),
      } : null;
    });
  }

  save(value, timing = null) {
    const sync = (phase, operation) => timing ? timing.sync(phase, operation) : operation();
    let content;
    return this.#snapshotWrites.run(() => {
      if (content === undefined) {
        sync("ledger", () => this.#messageCommands.projectSnapshot(value, timing?.ledger));
        const compacted = sync("compaction", () => this.#messageCommands.withoutOwnedProjections(value));
        content = sync("serialization", () => JSON.stringify(compacted));
        if (timing && typeof content === "string") timing.serializedCodeUnits = content.length;
      }
      return this.#writerMutations.run(() => {
        this.#writer ??= new RuntimeStateWriter(this.#dataDir);
        let finalContent = content;
        if (this.#messageCommands.hasNoIntakeFences()) {
          const parsed = JSON.parse(content);
          const fenced = this.#messageCommands.withoutNoIntakeFencedProjections(parsed);
          if (fenced !== parsed) finalContent = JSON.stringify(fenced);
        }
        return this.#writer.request("save-state", { content: finalContent }, timing);
      }, {
        // The worker still owns its transaction retry and exact acknowledgment.
        retryContention: false,
        onTiming: timing && (({ queueWaitMs, queueDepth }) => {
          timing.writerAdmissionWaitMs = queueWaitMs;
          timing.writerAdmissionDepth = queueDepth;
        }),
      });
    }, {
      timeoutMs: 5_000,
      onTiming: timing && (({ queueWaitMs }) => { timing.snapshotQueueWaitMs = queueWaitMs; }),
    });
  }

  async saveTaskSelection(value, { commandId } = {}) {
    const content = JSON.stringify(value);
    const trace = commandId && this.#commandTrace?.startBestEffortSpan?.({
      commandId, stage: "runtime-task-selection-save", transport: "runtime",
      metadata: { serializedCodeUnits: content.length },
    });
    const metadata = {};
    const timing = trace && {
      sync: (_stage, operation) => operation(),
      writerPosted() {
        const sentAt = performance.now();
        const cpu = process.threadCpuUsage?.();
        const loop = performance.eventLoopUtilization();
        return reply => {
          const receivedReplyAt = performance.now();
          const spentCpu = cpu && process.threadCpuUsage(cpu);
          const { active, idle } = performance.eventLoopUtilization(loop);
          Object.assign(metadata, {
            writerRoundTripMainActiveMs: active,
            writerRoundTripMainIdleMs: idle,
            ...(spentCpu ? { writerRoundTripMainCpuMs: (spentCpu.user + spentCpu.system) / 1_000 } : {}),
          });
          if (!reply) return;
          const { receivedAt, replyAt, ...workerTiming } = reply;
          Object.assign(metadata, workerTiming, {
            workerRequestTransitMs: Math.max(0, receivedAt - sentAt),
            workerReplyTransitMs: Math.max(0, receivedReplyAt - replyAt),
          });
        };
      },
    };
    let outcome = "failed";
    try {
      await this.#snapshotWrites.run(() => this.#writerMutations.run(() => {
        this.#writer ??= new RuntimeStateWriter(this.#dataDir);
        return this.#writer.request("save-task-selection", { content }, timing);
      }, {
        retryContention: false,
        onTiming: trace && (({ queueWaitMs }) => { metadata.writerAdmissionWaitMs = queueWaitMs; }),
      }), {
        timeoutMs: 5_000,
        onTiming: trace && (({ queueWaitMs }) => { metadata.snapshotQueueWaitMs = queueWaitMs; }),
      });
      outcome = "succeeded";
    } finally {
      trace?.finish({ outcome, metadata });
    }
  }

  saveDeferredIntake({ item, destination = "pending", receipt = null }) {
    const commandId = String(item?.clientUserMessageId ?? "").trim();
    const transport = String(item?.clientSource ?? "desktop-control").trim().toLowerCase()
      || "desktop-control";
    const payload = { item, destination, receipt };
    const stateBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
    this.#commandTrace?.recordBestEffort?.({
      commandId,
      stage: "durable-intake-start",
      outcome: "started",
      transport,
      metadata: { destination, itemId: item?.id ?? null, stateBytes },
    });
    const span = this.#commandTrace?.startBestEffortSpan?.({
      commandId,
      stage: "durable-intake-commit",
      transport,
      metadata: { destination, itemId: item?.id ?? null, stateBytes },
    });
    try {
      this.expireMessageCommands();
      const result = this.#messageCommands.accept(payload);
      span?.finish({
        outcome: "succeeded",
        metadata: { duplicate: result?.duplicate === true, retryResult: result?.retryResult != null },
      });
      return Promise.resolve(result);
    } catch (error) {
      span?.finish({ outcome: "failed", metadata: { errorCode: error?.code ?? null } });
      throw error;
    }
  }

  reserveDeferredDispatch(item, receipt) {
    const timing = {};
    let span;
    try {
      span = this.#commandTrace?.startBestEffortSpan?.({
        commandId: String(item?.clientUserMessageId ?? ""),
        stage: "deferred-dispatch-ledger",
        transport: String(item?.clientSource ?? "desktop-control").trim().toLowerCase() || "desktop-control",
      });
    } catch { /* Tracing has no dispatch authority. */ }
    const finish = (outcome, metadata) => {
      try { span?.finish({ outcome, metadata }); } catch { /* Tracing is best-effort. */ }
    };
    try {
      const owned = this.#messageCommands.reserveDispatch(item, receipt, timing);
      finish("succeeded", { ...timing, owned });
      return owned;
    } catch (error) {
      const code = String(error?.code ?? "");
      finish("failed", {
        ...timing, errorCode: /^[A-Z0-9_]{1,64}$/u.test(code) ? code : "ERR_DEFERRED_DISPATCH",
      });
      throw error;
    }
  }

  checkpointDeferredRun(run, deferredInput = null) {
    if (!deferredInput && !this.#scopedDeferredRuns.has(run)) return false;
    const saved = this.#messageCommands.checkpointDispatchRun(serializableTaskRun(run), deferredInput);
    if (saved && deferredInput) this.#scopedDeferredRuns.add(run);
    return saved;
  }

  revokeUnrequestedDeferredRun(run) {
    return this.#messageCommands.revokeUnrequestedDispatchRun(run);
  }

  reserveDeferredSteer(item) {
    return this.#messageCommands.reserveSteer(item);
  }

  restoreDeferredSteerRetry(item) {
    this.#messageCommands.restoreSteerRetry(item);
  }

  transitionMessageCommand(transition) {
    const outcome = this.#messageCommands.transition(transition);
    return Promise.resolve(outcome);
  }

  get messageCommandRevision() {
    return this.#messageCommands.revision;
  }

  deferredInputForCancellation(identity) {
    return this.#messageCommands.deferredInputForCancellation(identity);
  }

  writeComposerReservation(item, expectedToken, next) {
    return this.#messageCommands.writeComposerReservation(item, expectedToken, next);
  }

  updateComposerGrant(grant, options) {
    return this.#messageCommands.updateComposerGrant(grant, options);
  }

  cancelDeferredInput(item, options) {
    if (options?.checkComposer) return this.#messageCommands.cancelQueuedInput(item, options);
    const span = this.#commandTrace?.startBestEffortSpan?.({
      commandId: item.clientUserMessageId, stage: "durable-command-cancel", transport: "desktop",
      metadata: { itemId: item.id },
    });
    try {
      const outcome = this.#messageCommands.cancelQueuedInput(item, options);
      span?.finish({ outcome: "succeeded", metadata: { owned: outcome.owned, duplicate: outcome.duplicate === true } });
      return Promise.resolve(outcome);
    } catch (error) {
      span?.finish({ outcome: "failed", metadata: { errorCode: error?.code ?? null } });
      throw error;
    }
  }

  projectMessageReceipt(receipt) {
    return this.#messageCommands.projectReceipt(receipt);
  }

  projectMessageReceipts(receipts) {
    return this.#messageCommands.projectReceipts(receipts);
  }

  configureMessageCommandExpiry(options) {
    this.#messageCommandExpiry = options;
  }

  expireMessageCommands() {
    return this.#messageCommandExpiry
      ? this.#messageCommands.expire(this.#messageCommandExpiry)
      : { scanned: 0, expired: 0 };
  }

  rekeyMessageCommandOccupancy(binding) {
    return Promise.resolve(this.#messageCommands.rekeyOccupancy(binding));
  }

  messageCommands() {
    return this.#messageCommands.records();
  }

  messageCommand(clientUserMessageId) {
    return this.#messageCommands.get(clientUserMessageId);
  }

  acceptedTerminalCommands(identity) {
    return this.#messageCommands.acceptedTerminalCommands(identity);
  }

  withMessageCommand(clientUserMessageId, operation) {
    return this.#messageCommands.withCurrentCommand(clientUserMessageId, operation);
  }

  fenceMissingMessageCommand(identity, operation = fence => fence) {
    const commandId = String(identity?.commandId ?? "").trim();
    if (!commandId) throw new TypeError("Message command identity is required");
    if (typeof operation !== "function") throw new TypeError("No-intake fence operation is required");
    return this.#writerMutations.run(async () => {
      const assertRuntimeAbsent = () => {
        if (this.#database.prepare(`
          SELECT 1 FROM runtime_deferred_intake WHERE id = ?
        `).get(commandId)) throw new Error("Runtime deferred intake exists for admitted Start");
        const references = runtimeCommandReferences(readMergedRuntimeState(this.#database), commandId);
        if (references.length) {
          throw new Error(`Runtime state still references admitted Start: ${[...new Set(references)].join(", ")}`);
        }
        assertNoProviderCommandReference(this.#database, commandId);
      };
      let ledgerFence;
      this.#database.exec("BEGIN IMMEDIATE");
      try {
        // Runtime state and provider outbox share this mutation owner and DB
        // writer. Ledger intake has its own exact-ID SQLite fence.
        assertRuntimeAbsent();
        ledgerFence = this.#messageCommands.fenceNoIntake(identity);
        fenceRuntimeNoIntake(this.#database, identity, Date.now);
        assertRuntimeAbsent();
        // Both fences must be durable before Task no-effect can commit. A
        // later provider write then remains blocked across a process crash.
        this.#database.exec("COMMIT");
      } catch (error) {
        if (this.#database.isTransaction) this.#database.exec("ROLLBACK");
        throw error;
      }
      this.#database.exec("BEGIN IMMEDIATE");
      try {
        assertRuntimeAbsent();
        const result = await operation(ledgerFence);
        assertRuntimeAbsent();
        this.#database.exec("COMMIT");
        return result;
      } catch (error) {
        if (this.#database.isTransaction) this.#database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  async close() {
    try {
      await this.#snapshotWrites.idle();
      await this.#writer?.close();
    } finally {
      this.#writer = null;
      this.#database?.close();
      this.#database = null;
      this.#messageCommands?.close();
      this.#messageCommands = null;
    }
  }
}
