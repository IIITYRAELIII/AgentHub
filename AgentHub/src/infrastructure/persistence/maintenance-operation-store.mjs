import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  createMaintenanceOperation,
  MAINTENANCE_OPERATION_KINDS,
  MAINTENANCE_OPERATION_STATUSES,
  maintenanceOperationIsTerminal,
  restoreMaintenanceOperation,
  transitionMaintenanceOperation,
  unknownMaintenanceOutcome,
} from "../../domain/maintenance-operation.mjs";
import { openRuntimeDatabase, readRuntimeTable, runtimeDatabasePath } from "./runtime-state-store.mjs";
import { AsyncSqliteMutationQueue } from "./async-sqlite-mutation-queue.mjs";
import { runtimeDatabaseMutations } from "./runtime-database-mutations.mjs";
import { externalRuntimeMaintenanceCheckpoint } from "./runtime-maintenance-checkpoint.mjs";
import { packageBindingDigest } from "../../domain/runtime-package-identity.mjs";

const BACKUP_ORIGIN_INDEX = "maintenance_operations_backup_origin_idx";
const INSTALLER_EVIDENCE_INDEX = "maintenance_operations_installer_evidence_idx";
const BACKUP_ORIGIN_SCOPE = `kind='restart' AND CASE WHEN json_valid(operation_json)
  THEN (json_type(operation_json, '$.metadata.packageBackup') IS NOT NULL
    OR json_type(operation_json, '$.metadata.autonomousInstaller') IS NOT NULL) ELSE 1 END`;
const INSTALLER_EVIDENCE_SCOPE = `kind='storage-retention' AND stream_id='agent-hub-runtime'
  AND CASE WHEN json_valid(operation_json)
    THEN json_type(operation_json, '$.metadata.installerStorageEvidence') IS NOT NULL ELSE 0 END`;
const LEGACY_RESTART_MIGRATION_KEY = "maintenance-operations:legacy-restart:v1";
const ACTIVE_OPERATION_ORDER = `updated_at DESC, revision DESC, operation_id ASC`;
const ACTIVE_OPERATION_STATUS = `status NOT IN ('succeeded', 'failed')`;
// A negative scan rules out the retirement markers. An escaped key/value or
// a possible marker anywhere in the row still requires canonical decoding.
const POSSIBLE_BACKUP_RETIREMENT = /\\u[0-9a-fA-F]{4}|"removed"|"already-removed"|"complete"[ \t\r\n]*:[ \t\r\n]*true/u;
const JSON_UNICODE_ESCAPE = /\\u[0-9a-fA-F]{4}/u;

function latestStorageArtifactRow(database, owner, candidateId) {
  // Observation of a cold legacy database must not initialize optional state.
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='maintenance_operations'").get()) return null;
  const thread = `${owner}:${createHash("sha256").update(candidateId).digest("hex")}`;
  // Select the newest exact identity before testing that receipt's metadata.
  return database.prepare(`SELECT operation_json FROM maintenance_operations
    WHERE operation_id = (SELECT operation_id FROM maintenance_operations
      WHERE kind='storage-retention' AND stream_id='agent-hub-runtime' AND thread_id=?
      ORDER BY created_at DESC, operation_id DESC LIMIT 1)`).get(thread);
}

function operationFromRow(row, matchesMetadata) {
  if (!row?.operation_json) return null;
  try {
    const operation = JSON.parse(row.operation_json);
    if (matchesMetadata && !matchesMetadata(operation?.metadata)) return null;
    return restoreMaintenanceOperation(operation);
  } catch {
    return null;
  }
}

const MAINTENANCE_COLUMNS = `
      operation_id TEXT NOT NULL PRIMARY KEY,
      kind TEXT NOT NULL,
      stream_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      provider_turn_id TEXT,
      status TEXT NOT NULL,
      revision INTEGER NOT NULL,
      operation_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    `;
// WITHOUT ROWID implicitly ended secondary keys with the primary key.
// Preserve that tie order for older readers as well as current ones.
const providerTurnIndex = "maintenance_operations(kind, thread_id, provider_turn_id, updated_at DESC, operation_id ASC)";
const MAINTENANCE_INDEXES = `
    CREATE INDEX IF NOT EXISTS ${BACKUP_ORIGIN_INDEX}
      ON maintenance_operations(operation_id) WHERE ${BACKUP_ORIGIN_SCOPE};
    CREATE INDEX IF NOT EXISTS ${INSTALLER_EVIDENCE_INDEX}
      ON maintenance_operations(operation_id) WHERE ${INSTALLER_EVIDENCE_SCOPE};
    CREATE INDEX IF NOT EXISTS maintenance_operations_scope_idx
      ON maintenance_operations(kind, stream_id, thread_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS maintenance_operations_active_scope_idx
      ON maintenance_operations(kind, stream_id, thread_id, ${ACTIVE_OPERATION_ORDER})
      WHERE ${ACTIVE_OPERATION_STATUS};
    CREATE INDEX IF NOT EXISTS maintenance_operations_status_idx
      ON maintenance_operations(status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS maintenance_operations_provider_turn_idx
      ON ${providerTurnIndex};
    CREATE INDEX IF NOT EXISTS maintenance_operations_settled_restart_idx
      ON maintenance_operations(updated_at DESC, revision DESC, status ASC, operation_id ASC)
      WHERE kind = 'restart' AND status IN ('succeeded', 'failed');
`;

function configure(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS maintenance_operations (${MAINTENANCE_COLUMNS});
    ${MAINTENANCE_INDEXES}
  `);
}

const normalizedSql = sql => sql?.replace(/\s+/gu, " ").trim();
const legacyTable = normalizedSql(`CREATE TABLE maintenance_operations (
  ${MAINTENANCE_COLUMNS.replace("operation_id TEXT NOT NULL", "operation_id TEXT")}
) WITHOUT ROWID`);
const knownIndexes = new Set(MAINTENANCE_INDEXES.replaceAll("IF NOT EXISTS ", "")
  .split(";").filter(sql => sql.trim()).map(normalizedSql));

knownIndexes.add(`CREATE INDEX maintenance_operations_provider_turn_idx ON maintenance_operations(kind, thread_id, provider_turn_id, updated_at DESC)`);

function standardLegacyLayout(database) {
  const definitions = database.prepare(`
    SELECT type, sql FROM main.sqlite_schema
    WHERE tbl_name = 'maintenance_operations' OR instr(lower(sql), 'maintenance_operations') > 0
  `).all();
  const legacy = row => row.type === "table" && normalizedSql(row.sql) === legacyTable;
  return definitions.some(legacy) && definitions.every(row =>
    legacy(row) || (row.type === "index" && knownIndexes.has(normalizedSql(row.sql))));
}

function readActiveOperation(database, { kind, streamId, threadId }) {
  return operationFromRow(database.prepare(`
    SELECT operation_json FROM maintenance_operations
    WHERE kind = ? AND stream_id = ? AND thread_id = ?
      AND ${ACTIVE_OPERATION_STATUS}
    ORDER BY ${ACTIVE_OPERATION_ORDER} LIMIT 1
  `).get(String(kind ?? ""), String(streamId ?? ""), String(threadId ?? "")));
}

function writeOperation(database, operation) {
  database.prepare(`
    INSERT INTO maintenance_operations
      (operation_id, kind, stream_id, thread_id, provider_turn_id, status,
       revision, operation_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    operation.operationId,
    operation.kind,
    operation.streamId,
    operation.threadId,
    operation.providerTurnId,
    operation.status,
    operation.revision,
    JSON.stringify(operation),
    operation.createdAt,
    operation.updatedAt,
  );
}

function readStorageDiscoveryPage(database, { index, scope, after = "", limit = 32, cooperative = false, lookahead = true }) {
  // A read-only consumer of a legacy database may run before writable schema
  // initialization. Once present, force the exact index to avoid a full sort
  // and repeated JSON predicates through the broader scope index.
  const exists = database.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?").get(index);
  const count = Math.min(exists && cooperative ? 4 : 32, Math.max(1, Math.trunc(limit) || 32));
  const rows = database.prepare(`SELECT operation_id, operation_json FROM maintenance_operations
    ${exists ? `INDEXED BY ${index}` : ""}
    WHERE ${scope} AND operation_id > ? ORDER BY operation_id LIMIT ?`).all(after, lookahead ? count + 1 : count);
  const page = rows.slice(0, count);
  return { page, cursor: page.at(-1)?.operation_id ?? after, done: lookahead ? rows.length <= count : rows.length < count };
}

export class MaintenanceOperationStore {
  #initialized = false;
  #restartMutations;
  #ordered = new AsyncSqliteMutationQueue();
  #externalRuntimeRoot;

  constructor({ dataDir, idFactory = randomUUID, now = () => new Date().toISOString(), externalRuntimeRoot = null } = {}) {
    if (!String(dataDir ?? "").trim()) throw new TypeError("dataDir is required");
    this.dataDir = path.resolve(dataDir);
    this.#restartMutations = runtimeDatabaseMutations(this.dataDir);
    this.#externalRuntimeRoot = externalRuntimeRoot;
    this.idFactory = idFactory;
    this.now = now;
  }

  // Server startup only. WITHOUT ROWID puts large operation bodies in the
  // search tree, so each indexed lookup may read unrelated overflow pages.
  migrateOperationStorage() {
    if (!readRuntimeTable(this.dataDir, "maintenance_operations", standardLegacyLayout)) return false;
    const db = new DatabaseSync(runtimeDatabasePath(this.dataDir));
    try {
      db.exec("PRAGMA synchronous = FULL; BEGIN IMMEDIATE");
      if (!standardLegacyLayout(db)) {
        db.exec("ROLLBACK");
        return false;
      }
      db.exec(`
        CREATE TABLE main.maintenance_next (${MAINTENANCE_COLUMNS});
        INSERT INTO main.maintenance_next SELECT * FROM main.maintenance_operations;
        DROP TABLE main.maintenance_operations;
        ALTER TABLE main.maintenance_next RENAME TO maintenance_operations;
        ${MAINTENANCE_INDEXES}
        COMMIT;
      `);
      return true;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    } finally { db.close(); }
  }

  runMaintenanceMutation(operation, { prepare, ...options } = {}) {
    if (!prepare) {
      return this.#ordered.run(() => this.#restartMutations.run(operation, options), { retryContention: false });
    }
    // A retry rechecks the outside proof, but the per-file writer only runs SQL.
    return this.#ordered.run(async () => {
      for (;;) {
        await this.#restartMutations.idle();
        const prepared = await prepare();
        // Another writer may have arrived during preparation. Do not place
        // an already prepared proof behind it; redo the proof after it drains.
        if (this.#restartMutations.diagnostics().queued) continue;
        return this.#restartMutations.run(() => operation(prepared), { ...options, retryContention: false, onTiming: null });
      }
    }, options);
  }

  runRestartMutation(operation, options = {}) {
    return this.runMaintenanceMutation(operation, options);
  }

  checkpointCreate(record, options = {}) {
    const operationId = record.operationId;
    const write = () => this.runMaintenanceMutation(() => this.create(record), { ...options, requestId: operationId });
    return this.#externalRuntimeRoot
      ? externalRuntimeMaintenanceCheckpoint(this, this.#externalRuntimeRoot, { action: "create", operationId, record }, { write })
      : write();
  }

  checkpointTransition(operationId, changes, { expectedRevision, ...options } = {}) {
    const write = () => this.runMaintenanceMutation(() => this.transition(operationId, changes, { expectedRevision }),
      { ...options, requestId: operationId });
    return this.#externalRuntimeRoot
      ? externalRuntimeMaintenanceCheckpoint(this, this.#externalRuntimeRoot,
        { action: "transition", operationId, changes, revision: expectedRevision }, { write })
      : write();
  }

  #withDatabase(callback) {
    const database = this.#initialized
      ? new DatabaseSync(runtimeDatabasePath(this.dataDir))
      : openRuntimeDatabase(this.dataDir);
    try {
      if (!this.#initialized) {
        configure(database);
        this.#initialized = true;
      } else {
        // Schema migration belongs to initialization, never an exact lifecycle
        // read while another runtime owner holds the WAL writer reservation.
        database.exec("PRAGMA synchronous = FULL; PRAGMA busy_timeout = 0;");
      }
      return callback(database);
    } finally {
      database.close();
    }
  }

  create(input = {}) {
    const operation = createMaintenanceOperation({
      ...input,
      operationId: input.operationId ?? this.idFactory(),
      createdAt: input.createdAt ?? this.now(),
      updatedAt: input.updatedAt ?? input.createdAt ?? this.now(),
    });
    return this.#withDatabase((database) => {
      const bootstrap = operation.kind === "restart" && operation.streamId === "agent-hub-runtime"
        && operation.phase === "package-bootstrap-intent";
      const exclusive = bootstrap || (operation.kind === "restart" && operation.streamId === "agent-hub-installer"
        && !maintenanceOperationIsTerminal(operation));
      if (exclusive) database.exec("BEGIN IMMEDIATE");
      try {
        const existing = operationFromRow(database.prepare(
          "SELECT operation_json FROM maintenance_operations WHERE operation_id = ?",
        ).get(operation.operationId));
        if (existing) {
          if (bootstrap) throw new Error("Another original maintenance operation owns the runtime");
          for (const name of ["kind", "streamId", "threadId"]) {
            if (existing[name] !== operation[name]) throw new Error(`operation identity conflict: ${name}`);
          }
        } else {
          if (exclusive && readActiveOperation(database, operation)) {
            throw new Error("Another installer operation already owns this runtime");
          }
          writeOperation(database, operation);
        }
        if (exclusive) database.exec("COMMIT");
        return existing ?? operation;
      } catch (error) {
        if (exclusive) database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  get(operationId) {
    const id = String(operationId ?? "").trim();
    if (!id) return null;
    return readRuntimeTable(this.dataDir, "maintenance_operations", (database) => operationFromRow(database.prepare(
      "SELECT operation_json FROM maintenance_operations WHERE operation_id = ?",
    ).get(id)));
  }

  // Reads never initialize the optional maintenance schema.
  getReadonly(operationId) {
    return this.get(operationId);
  }

  // Bounded original discovery, never a filesystem/scratch-directory sweep.
  listPackageBackupOriginsReadonly(options = {}) {
    const database = new DatabaseSync(runtimeDatabasePath(this.dataDir), { readOnly: true });
    try {
      const { page, cursor, done } = readStorageDiscoveryPage(database, {
        ...options, index: BACKUP_ORIGIN_INDEX, scope: BACKUP_ORIGIN_SCOPE,
      });
      return { items: page.map(row => operationFromRow(row) ?? { operationId: row.operation_id, invalid: true }),
        cursor, done };
    } finally { database.close(); }
  }

  listInstallerStorageEvidenceReadonly(options = {}) {
    const database = new DatabaseSync(runtimeDatabasePath(this.dataDir), { readOnly: true });
    try {
      const { page, cursor, done } = readStorageDiscoveryPage(database, {
        ...options, index: INSTALLER_EVIDENCE_INDEX, scope: INSTALLER_EVIDENCE_SCOPE,
      });
      return { items: page.map(row => operationFromRow(row)).filter(Boolean), cursor, done };
    } finally { database.close(); }
  }

  latestStorageArtifactReadonly(owner, candidateId, { matchesMetadata } = {}) {
    const database = new DatabaseSync(runtimeDatabasePath(this.dataDir), { readOnly: true });
    try {
      return operationFromRow(latestStorageArtifactRow(database, owner, candidateId), matchesMetadata);
    } finally { database.close(); }
  }

  isLatestUpdateBackupRetiredReadonly(candidateId, snapshotDigest) {
    const database = new DatabaseSync(runtimeDatabasePath(this.dataDir), { readOnly: true });
    try {
      const row = latestStorageArtifactRow(database, "runtime-update-backup", candidateId);
      if (!row?.operation_json || !POSSIBLE_BACKUP_RETIREMENT.test(row.operation_json)) return false;
      if (!row.operation_json.includes(JSON.stringify(snapshotDigest)) && !JSON_UNICODE_ESCAPE.test(row.operation_json)) return false;
      return operationFromRow(row, metadata => metadata?.binding?.snapshotDigest === snapshotDigest
        && (metadata?.updateBackupPrune?.complete === true
          || ["removed", "already-removed"].includes(metadata?.result?.status))) !== null;
    } finally { database.close(); }
  }

  activeFor(scope = {}) {
    return readRuntimeTable(this.dataDir, "maintenance_operations", database => readActiveOperation(database, scope));
  }

  activeForReadonly({ kind, streamId, threadId, allowMissingTable = false } = {}) {
    if (allowMissingTable) return this.activeFor({ kind, streamId, threadId });
    const database = new DatabaseSync(runtimeDatabasePath(this.dataDir), { readOnly: true });
    try { return readActiveOperation(database, { kind, streamId, threadId }); }
    finally { database.close(); }
  }

  forProviderTurn({ kind, threadId, providerTurnId } = {}) {
    const exactKind = String(kind ?? "").trim();
    const exactThreadId = String(threadId ?? "").trim();
    const exactTurnId = String(providerTurnId ?? "").trim();
    if (!exactKind || !exactThreadId || !exactTurnId) return null;
    return readRuntimeTable(this.dataDir, "maintenance_operations", (database) => operationFromRow(database.prepare(`
      SELECT operation_json FROM maintenance_operations
      WHERE kind = ? AND thread_id = ? AND provider_turn_id = ?
      ORDER BY updated_at DESC, operation_id ASC LIMIT 1
    `).get(exactKind, exactThreadId, exactTurnId)));
  }

  transition(operationId, patch = {}, options = {}) {
    const id = String(operationId ?? "").trim();
    if (!id) throw new TypeError("operationId is required");
    return this.#withDatabase((database) => {
      database.exec("BEGIN IMMEDIATE");
      try {
        const current = operationFromRow(database.prepare(
          "SELECT operation_json FROM maintenance_operations WHERE operation_id = ?",
        ).get(id));
        if (!current) {
          database.exec("ROLLBACK");
          return { operation: null, applied: false, reason: "not-found" };
        }
        const result = transitionMaintenanceOperation(current, patch, {
          expectedRevision: options.expectedRevision ?? current.revision,
          updatedAt: options.updatedAt ?? this.now(),
        });
        if (!result.applied) {
          database.exec("ROLLBACK");
          return result;
        }
        const update = database.prepare(`
          UPDATE maintenance_operations
          SET provider_turn_id = ?, status = ?, revision = ?, operation_json = ?, updated_at = ?
          WHERE operation_id = ? AND revision = ?
        `).run(
          result.operation.providerTurnId,
          result.operation.status,
          result.operation.revision,
          JSON.stringify(result.operation),
          result.operation.updatedAt,
          id,
          current.revision,
        );
        if (update.changes !== 1) throw new Error("maintenance operation revision conflict");
        database.exec("COMMIT");
        return result;
      } catch (error) {
        try { database.exec("ROLLBACK"); } catch {}
        throw error;
      }
    });
  }

  assertPackageContinuation(current, request) {
    const metadata = current?.metadata, proof = metadata?.packagePreStopFailure;
    const typed = proof?.schema === 1 && proof.phase === "package-backup-preflight"
      && proof.bindingSha256 === request.expectedBindingSha256 && proof.attempt === (metadata?.packageAttempt ?? 1);
    // Protocol-v1 creation is revision1. Every package native dispatch awaits
    // a committed package-arming revision; subsequent failure consumes another
    // revision. A first failed terminal at revision2 therefore precedes any
    // durable package intent. This is positive revision topology, not an error
    // string or absence-of-process inference, and never a global NO_EFFECT.
    const legacy = proof == null && current?.revision === 2 && current.phase === "failed"
      && current.completedAt === current.updatedAt && metadata?.packageHandoff?.schema === 1
      && metadata.packageAttempt == null && metadata.packageAttemptHistory == null && metadata.packageRecovery == null;
    if (!current || current.kind !== "restart" || current.streamId !== "agent-hub-runtime"
      || current.threadId !== "agent-hub-runtime" || current.status !== "failed" || current.outcome !== "failed"
      || current.revision !== request.expectedRevision || metadata.packageHandoff?.sha256 !== request.expectedBindingSha256
      || metadata.packageInputSha256 !== packageBindingDigest(request.input)
      || !(typed || legacy)
      || ["packageNative", "packageBootstrap", "packageBackup", "packageLaunchAdmission", "packageLaunchSha256", "expectedReleaseId"]
        .some(key => metadata[key] != null)) throw new Error("Original package has no exact failed pre-stop continuation authority");
    if (packageBindingDigest(metadata.packageHandoff.binding) !== metadata.packageHandoff.sha256) {
      throw new Error("Original package binding changed");
    }
    return { kind: typed ? "controller-pre-stop-v1" : "legacy-v1-before-intent", fromRevision: current.revision,
      fromBindingSha256: request.expectedBindingSha256 };
  }

  // A new attempt projection, not a generic terminal reset. Every prior failed
  // attempt and admitted binding remains in this same original's existing row.
  continuePackage(operationId, request) {
    return this.#withDatabase(database => {
      database.exec("BEGIN IMMEDIATE");
      try {
        const current = operationFromRow(database.prepare("SELECT operation_json FROM maintenance_operations WHERE operation_id=?").get(operationId));
        if (current?.metadata?.packageRecovery?.requestSha256 === request.requestSha256) {
          database.exec("COMMIT"); return { operation: current, applied: false };
        }
        const authority = this.assertPackageContinuation(current, request);
        const conflict = database.prepare("SELECT operation_id FROM maintenance_operations WHERE kind='restart' AND stream_id='agent-hub-runtime' AND thread_id='agent-hub-runtime' AND operation_id<>? AND status NOT IN ('succeeded','failed') LIMIT 1").get(operationId);
        if (conflict) throw new Error("Another original restart owns this runtime");
        const old = current.metadata.packageHandoff.binding, fresh = request.packageHandoff?.binding;
        if (!fresh || fresh.operationId !== operationId || packageBindingDigest(fresh) !== request.packageHandoff.sha256
          || fresh.runtimeRoot !== old.runtimeRoot || fresh.dataDir !== old.dataDir
          || packageBindingDigest(fresh.roots) !== packageBindingDigest(old.roots)) throw new Error("Package continuation physical roots changed");
        const publicIdentity = target => ({ ...target, runtimeManifest: target.runtimeManifest
          ? { bytes: target.runtimeManifest.bytes, sha256: target.runtimeManifest.sha256 } : undefined });
        if (packageBindingDigest(publicIdentity(fresh.target)) !== packageBindingDigest(publicIdentity(old.target))) {
          throw new Error("Package continuation public selection changed");
        }
        const prior = structuredClone(current);
        delete prior.metadata.packageAttemptHistory;
        const next = createMaintenanceOperation({ ...current,
          status: request.notification.blockingCount ? "blocked" : "requested",
          phase: request.notification.blockingCount ? "waiting-for-work" : "requested",
          blockers: request.notification.blockingCount ? ["active-work"] : [], outcome: null,
          metadata: { ...request.notification, packageInputSha256: current.metadata.packageInputSha256,
            packageHandoff: request.packageHandoff, packageAttempt: (current.metadata.packageAttempt ?? 1) + 1,
            packageAttemptHistory: [...(current.metadata.packageAttemptHistory ?? []), prior],
            packageRecovery: { requestSha256: request.requestSha256, fromRevision: current.revision,
              fromBindingSha256: request.expectedBindingSha256, authority } }, updatedAt: this.now() });
        next.revision = current.revision + 1;
        const changed = database.prepare("UPDATE maintenance_operations SET status=?,revision=?,operation_json=?,updated_at=? WHERE operation_id=? AND revision=?").run(
          next.status, next.revision, JSON.stringify(next), next.updatedAt, operationId, current.revision);
        if (changed.changes !== 1) throw new Error("Package continuation revision changed");
        database.exec("COMMIT"); return { operation: next, applied: true };
      } catch (error) { database.exec("ROLLBACK"); throw error; }
    });
  }

  recoverInterrupted({ operationIds = null, kind = null } = {}) {
    return this.#withDatabase((database) => {
      const ids = new Set((Array.isArray(operationIds) ? operationIds : [])
        .map((value) => String(value ?? "").trim()).filter(Boolean));
      const rows = database.prepare(`
        SELECT operation_json FROM maintenance_operations
        WHERE status IN ('requested', 'blocked', 'running')
        ORDER BY updated_at, operation_id
      `).all();
      const recovered = [];
      for (const row of rows) {
        const current = operationFromRow(row);
        if (!current || (ids.size && !ids.has(current.operationId)) || (kind && current.kind !== kind)) continue;
        const result = unknownMaintenanceOutcome(current, { updatedAt: this.now() });
        if (!result.applied) continue;
        database.prepare(`
          UPDATE maintenance_operations
          SET status = ?, revision = ?, operation_json = ?, updated_at = ?
          WHERE operation_id = ? AND revision = ?
        `).run(
          result.operation.status,
          result.operation.revision,
          JSON.stringify(result.operation),
          result.operation.updatedAt,
          current.operationId,
          current.revision,
        );
        recovered.push(result.operation);
      }
      return recovered;
    });
  }

  migrateLegacyRestart(legacyRequest, { streamId, threadId } = {}) {
    return this.#withDatabase((database) => {
      database.exec("BEGIN IMMEDIATE");
      try {
        const migrate = () => {
          const marker = database.prepare(
            "SELECT value FROM runtime_store_meta WHERE key = ?",
          ).get(LEGACY_RESTART_MIGRATION_KEY);
          if (marker) {
            const operationId = String(legacyRequest?.operationId ?? "").trim();
            return operationId
              ? operationFromRow(database.prepare(
                "SELECT operation_json FROM maintenance_operations WHERE operation_id = ?",
              ).get(operationId))
              : null;
          }
          if (legacyRequest && typeof legacyRequest === "object" && (!streamId || !threadId)) {
            return null;
          }
          let operation = null;
          if (legacyRequest && typeof legacyRequest === "object" && streamId && threadId) {
            operation = createMaintenanceOperation({
              operationId: String(legacyRequest.operationId ?? "").trim() || this.idFactory(),
              kind: MAINTENANCE_OPERATION_KINDS.RESTART,
              streamId,
              threadId,
              status: legacyRequest.waitingForRuns
                ? MAINTENANCE_OPERATION_STATUSES.BLOCKED
                : MAINTENANCE_OPERATION_STATUSES.RUNNING,
              phase: legacyRequest.waitingForRuns ? "waiting-for-work" : "cutover",
              blockers: legacyRequest.waitingForRuns ? ["active-work"] : [],
              metadata: {
                chatId: legacyRequest.chatId,
                messageId: legacyRequest.messageId,
                minimumUpdateOffset: legacyRequest.minimumUpdateOffset,
                notifyTelegram: legacyRequest.notifyTelegram === true,
              },
              createdAt: legacyRequest.requestedAt || this.now(),
              updatedAt: this.now(),
            });
            const existing = operationFromRow(database.prepare(
              "SELECT operation_json FROM maintenance_operations WHERE operation_id = ?",
            ).get(operation.operationId));
            if (existing) operation = existing;
            else writeOperation(database, operation);
          }
          // Removal condition: delete this import path after every supported installation has
          // recorded this marker for one production release; the operation table remains canonical.
          database.prepare(`
            INSERT INTO runtime_store_meta(key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
          `).run(LEGACY_RESTART_MIGRATION_KEY, this.now());
          return operation;
        };
        const result = migrate();
        database.exec("COMMIT");
        return result;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  latestRestart({ streamId, threadId } = {}) {
    const exactStreamId = String(streamId ?? "").trim();
    const exactThreadId = String(threadId ?? "").trim();
    if (!exactStreamId || !exactThreadId) return null;
    return this.activeFor({ kind: MAINTENANCE_OPERATION_KINDS.RESTART,
      streamId: exactStreamId, threadId: exactThreadId });
  }

  latestSettledRestart({ since = "" } = {}) {
    // SQLite otherwise can choose the global status index and sort unrelated operations.
    // Preserve its failure-first and primary-key order when time and revision tie.
    return readRuntimeTable(this.dataDir, "maintenance_operations", database => {
      const index = database.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get("maintenance_operations_settled_restart_idx");
      const source = index ? "maintenance_operations INDEXED BY maintenance_operations_settled_restart_idx" : "maintenance_operations";
      return operationFromRow(database.prepare(`
        SELECT operation_json FROM ${source}
        WHERE kind = 'restart' AND status IN ('succeeded', 'failed') AND updated_at >= ?
        ORDER BY updated_at DESC, revision DESC, status ASC, operation_id ASC LIMIT 1
      `).get(String(since ?? "")));
    });
  }

  settle(operationId, { succeeded, phase, metadata = {} } = {}) {
    const current = this.get(operationId);
    if (!current || maintenanceOperationIsTerminal(current)) return current;
    return this.transition(operationId, {
      status: succeeded
        ? MAINTENANCE_OPERATION_STATUSES.SUCCEEDED
        : MAINTENANCE_OPERATION_STATUSES.FAILED,
      phase: phase ?? (succeeded ? "completed" : "failed"),
      outcome: succeeded ? "succeeded" : "failed",
      blockers: [],
      metadata,
    }, { expectedRevision: current.revision }).operation;
  }
}
