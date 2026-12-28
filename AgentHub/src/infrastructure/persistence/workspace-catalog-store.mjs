import { assertNoPendingTaskInterruption } from "./task-operation-interruption-fence.mjs";
import { configureWorkspaceFolders, WORKSPACE_FOLDER_ORDER_KEY, WorkspaceFolderCatalog, workspaceFolderName } from "./workspace-folder-catalog.mjs";
import { configureWorkspaceContextRules, DEVELOPER_RULES_MAX_BYTES, developerRuleContent, folderContextPolicyEnabled,
  requireRuleRevision, WorkspaceContextRules } from "./workspace-context-rules.mjs";
import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { openCodeRecoveryDirectory } from "../../domain/task-project-root.mjs";
import { DatabaseSync } from "node:sqlite";
import { configureDesktopSnapshotRevision, desktopSnapshotRevisions } from "./desktop-snapshot-source-revision.mjs";
import { isDeepStrictEqual } from "node:util";
import { archivedArtifactCapsule, cleanupConfirmationCapsule, cleanupConfirmationOriginal, taskCleanupIsConfirmed } from "../../domain/task-cleanup-confirmation.mjs";
import { AsyncSqliteMutationQueue, sqliteContention } from "./async-sqlite-mutation-queue.mjs";
import { McpAdmissionContentionError } from "../../domain/mcp-admission-contention.mjs";
import { CODEX_ROTATION_THREAD_SOURCE } from "../../domain/maintenance-operation.mjs";
import { claimCustodyHash, claimCustodyState, assertClaimCustodyOriginal, TaskClaimCustodyRejectedError, TaskClaimContinuationWithdrawnError } from "../../domain/claim-forward-custody.mjs";
import { readClaimCustodyFence, readClaimCustodySuccessor, configureClaimCustodyBindingFences, configureClaimCustodyNamespaceFences,
  claimCustodyNamespaces, claimCustodyTaskSnapshot, assertNoPendingClaimCustodyWriters } from "./claim-custody-fence.mjs";
import {
  claimAdmissionNoEffectEvidence, DASHBOT_STREAM_META_KEY, DASHBOT_THREAD_META_KEY, DASHBOT_THREAD_SOURCE,
} from "../../domain/task-board-task.mjs";
import { mcpArgumentsHash } from "../../domain/mcp-arguments-hash.mjs";

const REQUESTED_CANCELLATION = "json_extract(task_execution_json, '$.cancellation.phase') = 'requested'";
const TASK_EXECUTION_RECEIPTS = `receipt_state NOT IN ('succeeded', 'failed')
  OR json_extract(task_execution_json, '$.cancellation') IS NOT NULL`;
const LOCK_INVENTORY_RECEIPTS = `receipt_state IN ('pending', 'reconciling')
  OR (task_execution_json IS NOT NULL AND (${TASK_EXECUTION_RECEIPTS}))`;

import { normalizeInterstreamOrigin } from "../../domain/interstream-message.mjs";

import {
  EXPERIMENTS_SYSTEM_KEY,
  OTHER_WORKSPACE_NAME,
  normalizedProvider,
  normalizedStreamName,
  normalizedThreadIdentity,
  normalizedWorkspaceName,
  providerThreadKey,
  streamDisplayName,
  workspaceProviderThreadTitle,
} from "../../domain/workspace-stream-identity.mjs";
import {
  CONTEXT_POLICY_RULES,
  contextRuleAllowsScope,
  RELEASE_WORKFLOW_SETTING,
  releaseWorkflowEnabled,
  workspaceSettingsWithReleaseWorkflow,
} from "../../domain/workspace-task-workflow.mjs";
import { workspaceSettingsWithTaskPrefix } from "../../domain/task-number.mjs";

const SCHEMA_VERSION = 18;
export { DEVELOPER_RULES_MAX_BYTES };
const SOURCES = new Set(["created", "discovered", "migration", "rebirth"]);
const DEVELOPER_RULE_SCOPES = new Set(["workspace", "stream"]);
const INTERSTREAM_MESSAGE_TOOLS = new Set([
  "hub_stream_message_send",
  "hub_task_start",
  "hub_task_reassign",
]);

function migrateAuthenticatedUserOperations(database) {
  const columns = database.prepare("PRAGMA table_info(hub_mcp_operations)").all();
  if (columns.some(row => row.name === "stream_id" && row.notnull)) {
    const definition = database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='hub_mcp_operations'").get().sql;
    const objects = database.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='hub_mcp_operations' AND type IN ('index','trigger') AND sql IS NOT NULL").all();
    const names = columns.map(row => '"' + row.name.replaceAll('"', '""') + '"').join(",");
    database.exec(`CREATE TEMP TABLE hub_mcp_identity_migration AS SELECT * FROM hub_mcp_operations;
      DROP TABLE hub_mcp_operations;`);
    database.exec(definition.replace(/(workspace_id|stream_id|provider|provider_thread_id) TEXT NOT NULL/g, "$1 TEXT"));
    database.exec(`INSERT INTO hub_mcp_operations (${names}) SELECT ${names} FROM hub_mcp_identity_migration;
      DROP TABLE hub_mcp_identity_migration;`);
    for (const object of objects) database.exec(object.sql);
    if (database.prepare("PRAGMA foreign_key_check").get()) throw new Error("MCP user identity migration foreign key check failed");
  }
  if (!columns.some(row => row.name === "actor_kind")) {
    database.exec("ALTER TABLE hub_mcp_operations ADD COLUMN actor_kind TEXT NOT NULL DEFAULT 'provider'");
  }
}

function configure(database) {
  // Keep contention in the existing asynchronous queue. The legacy MCP table
  // rebuild needs foreign keys disabled on this connection, before BEGIN.
  database.exec(`
    PRAGMA busy_timeout = 0;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = OFF;
  `);
  try {
    database.exec("BEGIN IMMEDIATE");
    configureSchema(database);
    const policyIds = CONTEXT_POLICY_RULES.map(({ id }) => "'" + id + "'").join(", ");
    configureDesktopSnapshotRevision(database, "workspace", [
      { table: "hub_workspaces" },
      { table: "hub_streams" },
      { table: "hub_threads" },
      { table: "hub_developer_rule_revisions" },
      { table: "hub_workspace_folders" },
      { table: "hub_context_shared_rules", columns: ["id", "name", "scope"], includes: row => row + ".id IN (" + policyIds + ")" },
      { table: "hub_context_rule_links", columns: ["scope_type", "scope_id", "rule_id"],
        includes: row => "(" + row + ".scope_type = 'folder' AND " + row + ".rule_id IN (" + policyIds + "))" },
      { table: "hub_workspace_catalog_meta", columns: ["key", "value"],
        includes: row => "(" + row + ".key IN ('" + WORKSPACE_FOLDER_ORDER_KEY + "', '" + DASHBOT_STREAM_META_KEY
          + "', '" + DASHBOT_THREAD_META_KEY + "') OR " + row + ".key GLOB 'task_board.dashbot_*:*')" },
    ]);
    database.exec("COMMIT");
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  } finally {
    database.exec("PRAGMA foreign_keys = ON");
  }
}

function configureSchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS hub_workspace_catalog_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS hub_workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      comment TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL CHECK (kind IN ('user', 'system')),
      system_key TEXT UNIQUE,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      settings_json TEXT NOT NULL DEFAULT '{}',
      archived_at_ms INTEGER,
      purge_after_ms INTEGER
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS hub_workspace_deletion_fences (
      workspace_id TEXT PRIMARY KEY,
      confirmed_name TEXT NOT NULL,
      deleted_at_ms INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS hub_workspaces_no_reuse_after_permanent_delete
      BEFORE INSERT ON hub_workspaces
      WHEN EXISTS (
        SELECT 1 FROM hub_workspace_deletion_fences WHERE workspace_id = NEW.id
      )
      BEGIN
        SELECT RAISE(ABORT, 'workspace identity was permanently deleted');
      END;
    CREATE INDEX IF NOT EXISTS hub_workspaces_updated_idx
      ON hub_workspaces(updated_at_ms DESC);
    CREATE TABLE IF NOT EXISTS hub_streams (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal > 0),
      name TEXT,
      settings_json TEXT NOT NULL DEFAULT '{}',
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      archived_at_ms INTEGER,
      FOREIGN KEY (workspace_id) REFERENCES hub_workspaces(id) ON DELETE CASCADE,
      UNIQUE (workspace_id, ordinal)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS hub_streams_workspace_idx
      ON hub_streams(workspace_id, ordinal);
    CREATE TABLE IF NOT EXISTS hub_threads (
      provider TEXT NOT NULL CHECK (length(trim(provider)) > 0),
      provider_thread_id TEXT NOT NULL,
      stream_id TEXT NOT NULL,
      position INTEGER NOT NULL CHECK (position > 0),
      project_root TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL CHECK (source IN ('created', 'discovered', 'migration', 'rebirth')),
      linked_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      detached_at_ms INTEGER,
      PRIMARY KEY (provider, provider_thread_id),
      FOREIGN KEY (stream_id) REFERENCES hub_streams(id) ON DELETE CASCADE,
      UNIQUE (stream_id, position)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS hub_threads_stream_idx
      ON hub_threads(stream_id, position);
    CREATE TABLE IF NOT EXISTS hub_mcp_operations (
      request_id TEXT PRIMARY KEY,
      workspace_id TEXT,
      stream_id TEXT,
      provider TEXT,
      provider_thread_id TEXT,
      actor_kind TEXT NOT NULL DEFAULT 'provider',
      tool_name TEXT NOT NULL,
      arguments_hash TEXT NOT NULL,
      interstream_content_hash TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
      receipt_state TEXT NOT NULL DEFAULT 'pending',
      preparation_state_json TEXT,
      claim_custody_json TEXT,
      result_json TEXT,
      error_text TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL,
      completed_at_ms INTEGER,
      FOREIGN KEY (workspace_id) REFERENCES hub_workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (stream_id) REFERENCES hub_streams(id) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS hub_mcp_operations_workspace_idx
      ON hub_mcp_operations(workspace_id, created_at_ms DESC);
    CREATE TABLE IF NOT EXISTS hub_workspace_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      stream_id TEXT,
      event_type TEXT NOT NULL,
      subject_id TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}',
      dedupe_key TEXT UNIQUE,
      created_at_ms INTEGER NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES hub_workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (stream_id) REFERENCES hub_streams(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS hub_workspace_events_workspace_sequence_idx
      ON hub_workspace_events(workspace_id, sequence);
    CREATE TABLE IF NOT EXISTS hub_developer_rule_revisions (
      scope_type TEXT NOT NULL CHECK (scope_type IN ('workspace', 'stream')),
      scope_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      content TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (scope_type, scope_id, revision)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS hub_developer_rule_revisions_latest_idx
      ON hub_developer_rule_revisions(scope_type, scope_id, revision DESC);
    CREATE TRIGGER IF NOT EXISTS hub_workspace_developer_rules_delete
      AFTER DELETE ON hub_workspaces
      BEGIN
        DELETE FROM hub_developer_rule_revisions
        WHERE scope_type = 'workspace' AND scope_id = OLD.id;
      END;
    CREATE TRIGGER IF NOT EXISTS hub_stream_developer_rules_delete
      AFTER DELETE ON hub_streams
      BEGIN
        DELETE FROM hub_developer_rule_revisions
        WHERE scope_type = 'stream' AND scope_id = OLD.id;
      END;
    INSERT INTO hub_workspace_catalog_meta (key, value) VALUES ('schema_version', '${SCHEMA_VERSION}')
      ON CONFLICT(key) DO UPDATE SET value = excluded.value;
  `);
  configureWorkspaceFolders(database);
  configureWorkspaceContextRules(database);
  const workspaceColumns = database.prepare("PRAGMA table_info(hub_workspaces)").all();
  if (!workspaceColumns.some((column) => column.name === "comment")) {
    database.exec("ALTER TABLE hub_workspaces ADD COLUMN comment TEXT NOT NULL DEFAULT ''");
  }
  if (!workspaceColumns.some((column) => column.name === "archived_at_ms")) {
    database.exec("ALTER TABLE hub_workspaces ADD COLUMN archived_at_ms INTEGER");
  }
  if (!workspaceColumns.some((column) => column.name === "purge_after_ms")) {
    database.exec("ALTER TABLE hub_workspaces ADD COLUMN purge_after_ms INTEGER");
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS hub_workspaces_archive_expiry_idx
      ON hub_workspaces(purge_after_ms)
      WHERE archived_at_ms IS NOT NULL;
  `);
  migrateAuthenticatedUserOperations(database);
  const executionColumns = database.prepare("PRAGMA table_info(hub_mcp_operations)").all();
  if (!executionColumns.some(column => column.name === "task_execution_json")) {
    database.exec("ALTER TABLE hub_mcp_operations ADD COLUMN task_execution_json TEXT");
  }
  for (const event of ["INSERT", "UPDATE"]) database.exec(`
    DROP TRIGGER IF EXISTS hub_mcp_actor_${event.toLowerCase()};
    CREATE TRIGGER hub_mcp_actor_${event.toLowerCase()}
    BEFORE ${event} ON hub_mcp_operations
    WHEN NOT (
      (NEW.actor_kind='provider' AND NEW.workspace_id IS NOT NULL
        AND NEW.stream_id IS NOT NULL AND NEW.provider IS NOT NULL AND NEW.provider_thread_id IS NOT NULL)
      OR (NEW.actor_kind='authenticated-user' AND NEW.stream_id IS NULL
        AND NEW.provider IS NULL AND NEW.provider_thread_id IS NULL
        AND NEW.tool_name IN ('hub_task_status_update','hub_task_create','hub_task_update','hub_task_complete','hub_task_delete','hub_task_rebase')
        AND json_extract(NEW.task_execution_json, '$.protocol') IS 'task-operation-interruption-v1'
        AND (NEW.tool_name='hub_task_create' OR json_extract(NEW.task_execution_json, '$.taskId') IS NOT NULL)
        AND json_extract(NEW.task_execution_json, '$.taskWorkspaceId') IS NEW.workspace_id))
    BEGIN SELECT RAISE(ABORT, 'MCP operation actor identity is invalid'); END;`);
  database.exec(`CREATE TRIGGER IF NOT EXISTS hub_user_operation_identity
    BEFORE UPDATE ON hub_mcp_operations
    WHEN OLD.actor_kind='authenticated-user' AND (
      NEW.request_id IS NOT OLD.request_id OR NEW.workspace_id IS NOT OLD.workspace_id
      OR NEW.actor_kind IS NOT OLD.actor_kind OR NEW.stream_id IS NOT OLD.stream_id
      OR NEW.provider IS NOT OLD.provider OR NEW.provider_thread_id IS NOT OLD.provider_thread_id
      OR NEW.tool_name IS NOT OLD.tool_name OR NEW.arguments_hash IS NOT OLD.arguments_hash
      OR json_extract(NEW.task_execution_json,'$.taskId') IS NOT json_extract(OLD.task_execution_json,'$.taskId')
      OR json_extract(NEW.task_execution_json,'$.arguments') IS NOT json_extract(OLD.task_execution_json,'$.arguments'))
    BEGIN SELECT RAISE(ABORT, 'Authenticated-user operation identity is immutable'); END;`);
  database.exec(`CREATE INDEX IF NOT EXISTS hub_task_execution_task_idx
    ON hub_mcp_operations(json_extract(task_execution_json, '$.taskId'))`);
  database.exec(`CREATE TRIGGER IF NOT EXISTS hub_interrupted_operation_history
    BEFORE UPDATE ON hub_mcp_operations
    WHEN json_extract(OLD.task_execution_json, '$.cancellation') IS NOT NULL AND (
      NEW.request_id IS NOT OLD.request_id OR NEW.workspace_id IS NOT OLD.workspace_id
      OR NEW.stream_id IS NOT OLD.stream_id OR NEW.provider IS NOT OLD.provider
      OR NEW.provider_thread_id IS NOT OLD.provider_thread_id OR NEW.tool_name IS NOT OLD.tool_name
      OR NEW.arguments_hash IS NOT OLD.arguments_hash
      OR ((NEW.status IS NOT OLD.status OR NEW.receipt_state IS NOT OLD.receipt_state)
        AND NOT (OLD.receipt_state IN ('pending', 'reconciling')
          AND json_extract(OLD.task_execution_json, '$.cancellation.phase')='requested'
          AND json_extract(NEW.task_execution_json, '$.cancellation.phase')='stopped'
          AND NEW.status='failed' AND NEW.receipt_state='failed'))
      OR NEW.result_json IS NOT OLD.result_json
      OR NEW.error_text IS NOT OLD.error_text OR NEW.created_at_ms IS NOT OLD.created_at_ms
      OR NEW.completed_at_ms IS NOT OLD.completed_at_ms
      OR json_extract(NEW.task_execution_json, '$.cancellation') IS NULL)
    BEGIN SELECT RAISE(ABORT, 'Interrupted operation history is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS hub_interrupted_operation_delete
    BEFORE DELETE ON hub_mcp_operations
    WHEN json_extract(OLD.task_execution_json, '$.cancellation') IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'Interrupted operation history is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS hub_interrupted_operation_replace
    BEFORE INSERT ON hub_mcp_operations
    WHEN EXISTS (SELECT 1 FROM hub_mcp_operations WHERE request_id=NEW.request_id
      AND json_extract(task_execution_json, '$.cancellation') IS NOT NULL)
    BEGIN SELECT RAISE(ABORT, 'Interrupted operation cannot be replaced'); END;`);
  const streamColumns = database.prepare("PRAGMA table_info(hub_streams)").all();
  const operationColumns = database.prepare("PRAGMA table_info(hub_mcp_operations)").all();
  if (!operationColumns.some((column) => column.name === "claim_custody_json")) {
    database.exec("ALTER TABLE hub_mcp_operations ADD COLUMN claim_custody_json TEXT");
  }
  if (!operationColumns.some((column) => column.name === "claim_custody_write_json")) {
    database.exec("ALTER TABLE hub_mcp_operations ADD COLUMN claim_custody_write_json TEXT");
  }
  database.exec(`
    CREATE TRIGGER IF NOT EXISTS hub_claim_withdrawn_receipt_update
    BEFORE UPDATE ON hub_mcp_operations
    WHEN EXISTS (SELECT 1 FROM hub_mcp_operations fence
      WHERE json_extract(fence.claim_custody_json, '$.phase') = 'fenced'
        AND json_extract(fence.claim_custody_json, '$.original.requestId') = OLD.request_id)
    BEGIN SELECT RAISE(ABORT, 'Task claim future continuation was withdrawn; historical receipt is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS hub_claim_custody_identity_update
    BEFORE UPDATE ON hub_mcp_operations
    WHEN OLD.claim_custody_json IS NOT NULL AND (
      NEW.claim_custody_json IS NOT OLD.claim_custody_json OR NEW.request_id IS NOT OLD.request_id
      OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.stream_id IS NOT OLD.stream_id
      OR NEW.provider IS NOT OLD.provider OR NEW.provider_thread_id IS NOT OLD.provider_thread_id
      OR NEW.tool_name IS NOT OLD.tool_name OR NEW.arguments_hash IS NOT OLD.arguments_hash)
    BEGIN SELECT RAISE(ABORT, 'Durable claim custody identity is immutable'); END;
    CREATE UNIQUE INDEX IF NOT EXISTS hub_claim_custody_original_idx
      ON hub_mcp_operations(json_extract(claim_custody_json, '$.original.requestId'))
      WHERE json_extract(claim_custody_json, '$.phase') = 'fenced';
    CREATE UNIQUE INDEX IF NOT EXISTS hub_claim_custody_task_idx
      ON hub_mcp_operations(json_extract(claim_custody_json, '$.taskId'), json_extract(claim_custody_json, '$.taskRevision'))
      WHERE json_extract(claim_custody_json, '$.phase') = 'fenced';
  `);
  if (!operationColumns.some((column) => column.name === "preparation_state_json")) {
    database.exec("ALTER TABLE hub_mcp_operations ADD COLUMN preparation_state_json TEXT");
  }
  if (!operationColumns.some((column) => column.name === "interstream_content_hash")) {
    database.exec("ALTER TABLE hub_mcp_operations ADD COLUMN interstream_content_hash TEXT NOT NULL DEFAULT ''");
  }
  configureClaimCustodyBindingFences(database);
  configureClaimCustodyNamespaceFences(database);
  if (!streamColumns.some((column) => column.name === "settings_json")) {
    database.exec("ALTER TABLE hub_streams ADD COLUMN settings_json TEXT NOT NULL DEFAULT '{}'");
  }
  const threadColumns = database.prepare("PRAGMA table_info(hub_threads)").all();
  if (!threadColumns.some((column) => column.name === "detached_at_ms")) {
    database.exec("ALTER TABLE hub_threads ADD COLUMN detached_at_ms INTEGER");
  }
  if (!operationColumns.some((column) => column.name === "receipt_state")) {
    database.exec("ALTER TABLE hub_mcp_operations ADD COLUMN receipt_state TEXT NOT NULL DEFAULT 'pending'");
    database.exec("UPDATE hub_mcp_operations SET receipt_state = status");
  }
  // A lease check needs only the presence of a request, even on a terminal receipt.
  database.exec(`CREATE INDEX IF NOT EXISTS hub_task_cancel_requested_idx
    ON hub_mcp_operations(json_extract(task_execution_json, '$.taskId'))
    WHERE ${REQUESTED_CANCELLATION}`);
  database.exec(`CREATE INDEX IF NOT EXISTS hub_task_execution_pending_idx
    ON hub_mcp_operations(json_extract(task_execution_json, '$.taskId'), created_at_ms)
    WHERE ${TASK_EXECUTION_RECEIPTS}`);
  database.exec(`CREATE INDEX IF NOT EXISTS hub_mcp_lock_inventory_idx
    ON hub_mcp_operations(created_at_ms, request_id) WHERE ${LOCK_INVENTORY_RECEIPTS}`);
  database.exec(`CREATE TRIGGER IF NOT EXISTS hub_preparation_forward_legacy_fence
    BEFORE UPDATE ON hub_mcp_operations
    WHEN json_extract(OLD.preparation_state_json, '$.kind') = 'original-preparation-forward-v1'
      AND (json_extract(NEW.preparation_state_json, '$.kind') IS NOT 'original-preparation-forward-v1'
        OR json_extract(NEW.preparation_state_json, '$.schemaVersion') IS NOT 2
        OR NEW.request_id IS NOT OLD.request_id OR NEW.workspace_id IS NOT OLD.workspace_id
        OR NEW.stream_id IS NOT OLD.stream_id OR NEW.provider IS NOT OLD.provider
        OR NEW.provider_thread_id IS NOT OLD.provider_thread_id OR NEW.tool_name IS NOT OLD.tool_name
        OR NEW.arguments_hash IS NOT OLD.arguments_hash OR NEW.interstream_content_hash IS NOT OLD.interstream_content_hash
        OR NEW.status IS NOT OLD.status OR NEW.receipt_state IS NOT OLD.receipt_state
        OR NEW.result_json IS NOT OLD.result_json OR NEW.error_text IS NOT OLD.error_text
        OR NEW.created_at_ms IS NOT OLD.created_at_ms OR NEW.completed_at_ms IS NOT OLD.completed_at_ms)
    BEGIN SELECT RAISE(ABORT, 'Legacy preparation history is immutable during forward continuation'); END;`);
  database.exec(`CREATE TRIGGER IF NOT EXISTS hub_preparation_forward_delete_fence
    BEFORE DELETE ON hub_mcp_operations
    WHEN json_extract(OLD.preparation_state_json, '$.kind') = 'original-preparation-forward-v1'
    BEGIN SELECT RAISE(ABORT, 'Forward preparation authority cannot be deleted'); END;
    CREATE TRIGGER IF NOT EXISTS hub_preparation_forward_replace_fence
    BEFORE INSERT ON hub_mcp_operations
    WHEN EXISTS (SELECT 1 FROM hub_mcp_operations WHERE request_id=NEW.request_id
      AND json_extract(preparation_state_json, '$.kind')='original-preparation-forward-v1')
    BEGIN SELECT RAISE(ABORT, 'Forward preparation authority cannot be replaced'); END;
    CREATE TRIGGER IF NOT EXISTS hub_preparation_isolation_identity_fence
    BEFORE UPDATE ON hub_mcp_operations
    WHEN json_extract(OLD.preparation_state_json, '$.isolation') IS NOT NULL
      AND json_extract(NEW.preparation_state_json, '$.isolation') IS NOT json_extract(OLD.preparation_state_json, '$.isolation')
    BEGIN SELECT RAISE(ABORT, 'Forward preparation isolation authority is immutable'); END;`);
}

function workspaceFromRow(row) {
  if (!row) return null;
  let settings = {};
  try { settings = JSON.parse(String(row.settings_json ?? "{}")); } catch { settings = {}; }
  return {
    id: String(row.id),
    name: String(row.name),
    comment: String(row.comment ?? ""),
    kind: String(row.kind),
    systemKey: row.system_key ? String(row.system_key) : null,
    createdAtMs: Number(row.created_at_ms) || 0,
    updatedAtMs: Number(row.updated_at_ms) || 0,
    archivedAtMs: row.archived_at_ms == null ? null : Number(row.archived_at_ms),
    purgeAfterMs: row.purge_after_ms == null ? null : Number(row.purge_after_ms),
    settings,
  };
}

function streamFromRow(row, streamCount = 0) {
  if (!row) return null;
  const name = row.name ? String(row.name) : null;
  const ordinal = Number(row.ordinal) || 1;
  let settings = {};
  try { settings = JSON.parse(String(row.settings_json ?? "{}")); } catch { settings = {}; }
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    ordinal,
    name,
    displayName: streamDisplayName({ name, ordinal, streamCount }),
    createdAtMs: Number(row.created_at_ms) || 0,
    updatedAtMs: Number(row.updated_at_ms) || 0,
    archivedAtMs: row.archived_at_ms == null ? null : Number(row.archived_at_ms),
    settings,
  };
}

function threadFromRow(row) {
  if (!row) return null;
  return {
    provider: String(row.provider),
    threadId: String(row.provider_thread_id),
    streamId: String(row.stream_id),
    position: Number(row.position) || 1,
    projectRoot: String(row.project_root ?? ""),
    source: String(row.source),
    linkedAtMs: Number(row.linked_at_ms) || 0,
    updatedAtMs: Number(row.updated_at_ms) || 0,
    detachedAtMs: row.detached_at_ms == null ? null : Number(row.detached_at_ms),
  };
}

const THREAD_RESOLUTION_COLUMNS = `t.*, s.ordinal AS resolved_ordinal, s.name AS resolved_stream_name,
  w.id AS resolved_workspace_id, w.name AS resolved_workspace_name,
  w.kind AS resolved_workspace_kind,
  CASE WHEN s.name IS NOT NULL AND trim(s.name) <> '' THEN 0 ELSE EXISTS (
    SELECT 1 FROM hub_streams live
    WHERE live.workspace_id = s.workspace_id AND live.archived_at_ms IS NULL
    LIMIT 1 OFFSET 1
  ) END AS multiple_live_streams`;

function resolvedThreadFromRow(row) {
  if (!row) return null;
  const thread = threadFromRow(row);
  const ordinal = Number(row.resolved_ordinal) || 1;
  const name = row.resolved_stream_name ? String(row.resolved_stream_name) : null;
  return {
    workspaceId: String(row.resolved_workspace_id),
    workspaceName: String(row.resolved_workspace_name),
    workspaceKind: String(row.resolved_workspace_kind),
    streamId: thread.streamId, streamOrdinal: ordinal, streamName: name,
    streamDisplayName: streamDisplayName({ name, ordinal, streamCount: row.multiple_live_streams ? 2 : 1 }),
    threadPosition: thread.position, thread,
  };
}

function sourceName(value) {
  const source = String(value ?? "discovered").trim().toLowerCase();
  if (!SOURCES.has(source)) throw new Error(`invalid thread binding source: ${value}`);
  return source;
}

function safeIdentifier(value, name) {
  const id = String(value ?? "").trim();
  if (!id || id.length > 200 || id.includes("\0")) throw new Error(`invalid ${name}`);
  return id;
}

function workspaceConflict(message) {
  const error = new Error(message);
  error.code = "WORKSPACE_LIFECYCLE_CONFLICT";
  error.statusCode = 409;
  return error;
}

function deleteWorkspaceLayoutRows(database, workspaceId) {
  for (const [table, column] of [
    ["hub_board_workspace_order", "workspace_id"],
    ["hub_board_column_order", "column_id"],
  ]) {
    const exists = database.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(table);
    if (exists) database.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(workspaceId);
  }
}

function developerRuleScope(value) {
  const scope = String(value ?? "").trim().toLowerCase();
  if (!DEVELOPER_RULE_SCOPES.has(scope)) throw new Error(`invalid developer rule scope: ${value}`);
  return scope;
}

function developerRuleFromRow(row) {
  if (!row) return null;
  return {
    scopeType: String(row.scope_type),
    scopeId: String(row.scope_id),
    revision: Number(row.revision) || 1,
    content: String(row.content ?? ""),
    createdAtMs: Number(row.created_at_ms) || 0,
  };
}

function mcpOperationFromRow(row) {
  if (!row) return null;
  let result = null;
  try { result = row.result_json == null ? null : JSON.parse(String(row.result_json)); } catch { result = null; }
  return {
    requestId: String(row.request_id),
    workspaceId: row.workspace_id == null ? null : String(row.workspace_id),
    streamId: row.stream_id == null ? null : String(row.stream_id),
    provider: row.provider == null ? null : String(row.provider),
    threadId: row.provider_thread_id == null ? null : String(row.provider_thread_id),
    ...(row.actor_kind === "authenticated-user" ? { actorKind: row.actor_kind } : {}),
    toolName: String(row.tool_name),
    argumentsHash: String(row.arguments_hash),
    interstreamContentHash: String(row.interstream_content_hash ?? ""),
    status: String(row.receipt_state ?? row.status),
    operationStatus: String(row.status),
    receiptState: String(row.receipt_state ?? row.status),
    result,
    error: String(row.error_text ?? ""),
    createdAtMs: Number(row.created_at_ms) || 0,
    completedAtMs: row.completed_at_ms == null ? null : Number(row.completed_at_ms),
    ...(row.task_execution_json == null ? {} : { taskExecution: JSON.parse(row.task_execution_json) }),
    ...(row.claim_custody_json == null ? {} : { claimCustody: JSON.parse(row.claim_custody_json) }),
    ...(row.preparation_state_json == null ? {} : { preparationState: JSON.parse(row.preparation_state_json) }),
  };
}

function compactMcpOperationResult(result, { outcome = "succeeded" } = {}) {
  const serialized = JSON.stringify(result ?? null);
  if (Buffer.byteLength(serialized, "utf8") <= 64 * 1024) return serialized;
  const confirmation = cleanupConfirmationCapsule(result) ?? archivedArtifactCapsule(result);
  if (confirmation) return JSON.stringify(confirmation);
  if (["CONFIRMATION_REQUIRED", "COMPLETED"].includes(result?.outcome)
      && /^[a-f0-9]{64}$/u.test(result.originalArgumentsHash ?? "")) {
    const nested = cleanupConfirmationCapsule(result.result) ?? archivedArtifactCapsule(result.result);
    if (nested?.archivePreview) {
      const { preview: _omitted, ...capsule } = nested;
      return JSON.stringify({ taskId: result.taskId, operationId: result.operationId,
        originalArgumentsHash: result.originalArgumentsHash, outcome: result.outcome, receiptCompacted: true,
        result: { ...capsule, previewOmitted: true } });
    }
  }
  const taskId = String(result?.task?.id ?? result?.taskId ?? "").trim() || null;
  return JSON.stringify({
    receiptCompacted: true,
    outcome,
    taskId,
    resultType: Array.isArray(result) ? "array" : typeof result,
  });
}

function workspaceEventFromRow(row) {
  if (!row) return null;
  let payload = {};
  try { payload = JSON.parse(String(row.payload_json ?? "{}")); } catch { payload = {}; }
  return {
    sequence: Number(row.sequence) || 0,
    workspaceId: String(row.workspace_id),
    streamId: row.stream_id ? String(row.stream_id) : null,
    type: String(row.event_type),
    subjectId: row.subject_id ? String(row.subject_id) : null,
    payload,
    createdAtMs: Number(row.created_at_ms) || 0,
  };
}

export function insertCatalogStream(database, { id, workspaceId, name, ordinal, settings }, timestamp) {
  const streamId = safeIdentifier(id, "stream id");
  const targetWorkspaceId = safeIdentifier(workspaceId, "workspace id");
  const target = database.prepare("SELECT archived_at_ms FROM hub_workspaces WHERE id = ?").get(targetWorkspaceId);
  if (!target) throw new Error(`workspace not found: ${targetWorkspaceId}`);
  if (target.archived_at_ms != null) throw new Error("archived workspace cannot accept Streams");
  const nextOrdinal = ordinal == null
    ? Number(database.prepare(`
        SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal FROM hub_streams WHERE workspace_id = ?
      `).get(targetWorkspaceId).ordinal)
    : Number(ordinal);
  if (!Number.isSafeInteger(nextOrdinal) || nextOrdinal <= 0) throw new Error("invalid stream ordinal");
  database.prepare(`
    INSERT INTO hub_streams
      (id, workspace_id, ordinal, name, settings_json, created_at_ms, updated_at_ms, archived_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
  `).run(
    streamId, targetWorkspaceId, nextOrdinal, normalizedStreamName(name),
    JSON.stringify(settings ?? {}), timestamp, timestamp,
  );
  return streamId;
}

export class WorkspaceCatalogStore {
  #databaseFile;
  #database = null;
  #transactionDepth = 0;
  #readOnly;
  #now;
  #idFactory;
  #mutations = new AsyncSqliteMutationQueue();
  #rotationTargets = new Set();

  constructor({
    databaseFile,
    readOnly = false,
    now = () => Date.now(),
    idFactory = randomUUID,
  } = {}) {
    if (!databaseFile) throw new Error("WorkspaceCatalogStore databaseFile is required");
    this.#databaseFile = path.resolve(databaseFile);
    this.#readOnly = readOnly === true;
    this.#now = now;
    this.#idFactory = idFactory;
  }

  static readDesktopBoard(databaseFile, readerDatabase) {
    // Borrow the worker's read transaction so the catalog and cards use the
    // same WAL snapshot. The Task Board store owns the connection.
    const catalog = new WorkspaceCatalogStore({ databaseFile, readOnly: true });
    catalog.#database = readerDatabase;
    return {
      workspaces: catalog.hierarchy(),
      workspaceFolders: catalog.workspaceFolderCatalog(),
      archivedWorkspaces: catalog.archivedWorkspaces(),
    };
  }

  async load({ onTiming } = {}) {
    if (this.#readOnly) {
      this.#open();
      return this;
    }
    await mkdir(path.dirname(this.#databaseFile), { recursive: true });
    await this.runMutation(() => {
      this.#open();
      this.#transaction(() => {
        this.#migratePermanentWorkspaceArchive();
        this.#migrateArchitectStreamSettings();
        this.#migrateReleaseManagerStreamSettings();
        this.ensureExperiments();
      });
    }, { onTiming });
    return this;
  }

  get revision() {
    if (!this.#database) return 0;
    return Number(this.#database.prepare("SELECT total_changes() AS value").get()?.value) || 0;
  }

  get snapshotRevision() {
    if (!this.#database) return null;
    const { workspace } = desktopSnapshotRevisions(this.#database, "workspace");
    if (workspace != null) return "scoped:" + workspace;
    const externalRevision = Number(
      this.#database.prepare("PRAGMA data_version").get()?.data_version,
    ) || 0;
    return `${this.revision}:${externalRevision}`;
  }

  #open() {
    if (this.#database) return this.#database;
    let database;
    try {
      database = new DatabaseSync(
        this.#databaseFile,
        this.#readOnly ? { readOnly: true } : {},
      );
      if (this.#readOnly) {
        database.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 0; PRAGMA foreign_keys = ON;");
      } else {
        configure(database);
      }
    } catch (error) {
      database?.close();
      throw error;
    }
    this.#database = database;
    return database;
  }

  #transaction(run) {
    const nested = this.#transactionDepth > 0;
    const savepoint = `hub_catalog_${this.#transactionDepth}`;
    this.#database.exec(nested ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
    this.#transactionDepth += 1;
    try {
      const result = run();
      this.#database.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
      return result;
    } catch (error) {
      // SQLite may already have undone the transaction, including its savepoints.
      if (this.#database.isTransaction) {
        try {
          this.#database.exec(nested
            ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`
            : "ROLLBACK");
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], "Workspace catalog rollback failed", { cause: error });
        }
      }
      throw error;
    } finally {
      this.#transactionDepth -= 1;
    }
  }

  #nowMs() {
    const value = Number(this.#now());
    return Number.isSafeInteger(value) && value > 0 ? value : Date.now();
  }

  #migratePermanentWorkspaceArchive() {
    this.#transaction(() => {
      this.#database.prepare(`
        UPDATE hub_workspaces SET purge_after_ms = NULL WHERE purge_after_ms IS NOT NULL
      `).run();
      this.#database.exec("DROP INDEX IF EXISTS hub_workspaces_archive_expiry_idx");
      this.#database.prepare(`
        INSERT INTO hub_workspace_catalog_meta (key, value)
        VALUES ('workspace_archive_permanent_v1', 'completed')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run();
    });
  }

  ensureExperiments() {
    const existing = this.#database.prepare(
      "SELECT * FROM hub_workspaces WHERE system_key = ?",
    ).get(EXPERIMENTS_SYSTEM_KEY);
    if (existing) {
      if (existing.name !== OTHER_WORKSPACE_NAME) {
        this.#database.prepare("UPDATE hub_workspaces SET name = ? WHERE id = ?")
          .run(OTHER_WORKSPACE_NAME, existing.id);
      }
      return this.workspace(existing.id);
    }
    return this.createWorkspace({
      name: OTHER_WORKSPACE_NAME,
      kind: "system",
      systemKey: EXPERIMENTS_SYSTEM_KEY,
    });
  }

  createWorkspace({
    id = this.#idFactory(), name, comment = "", kind = "user", systemKey = null, settings = {},
  } = {}) {
    return this.#transaction(() => {
      if (workspaceFolderName(settings.catalogFolder)) {
        settings = { ...settings, catalogFolder: this.#folders().ensureWorkspaceCreation(settings.catalogFolder) };
      }
      if (settings.autoReviewEnabled === true && this.#contextRules().sharedRule("builtin-auto-review").scope === "stream") {
        settings = { ...settings, autoReviewEnabled: false };
      }
      const workspaceId = safeIdentifier(id, "workspace id");
      const workspaceName = normalizedWorkspaceName(name);
      const normalizedKind = String(kind).trim().toLowerCase();
      if (!['user', 'system'].includes(normalizedKind)) throw new Error("invalid workspace kind");
      const key = systemKey == null ? null : safeIdentifier(systemKey, "workspace system key");
      if (normalizedKind === "system" && !key) throw new Error("system workspace requires systemKey");
      if (normalizedKind === "user" && key) throw new Error("user workspace cannot have systemKey");
      const nowMs = this.#nowMs();
      this.#database.prepare(`
        INSERT INTO hub_workspaces
          (id, name, comment, kind, system_key, created_at_ms, updated_at_ms, settings_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        workspaceId,
        workspaceName,
        String(comment ?? "").trim().slice(0, 1000),
        normalizedKind,
        key,
        nowMs,
        nowMs,
        JSON.stringify(workspaceSettingsWithReleaseWorkflow(
          workspaceSettingsWithTaskPrefix(settings),
          releaseWorkflowEnabled(settings),
        )),
      );
      this.#updateWorkspaceDeveloperRules(workspaceId, "");
      return this.workspace(workspaceId);
    });
  }

  renameWorkspace(workspaceId, name) {
    const id = safeIdentifier(workspaceId, "workspace id");
    const current = this.workspace(id);
    if (!current) throw new Error(`workspace not found: ${id}`);
    if (current.kind === "system") throw new Error("system workspace cannot be renamed");
    const nextName = normalizedWorkspaceName(name);
    this.#database.prepare(`
      UPDATE hub_workspaces SET name = ?, updated_at_ms = ? WHERE id = ?
    `).run(nextName, this.#nowMs(), id);
    return this.workspace(id);
  }

  updateWorkspaceComment(workspaceId, comment) {
    const id = safeIdentifier(workspaceId, "workspace id");
    if (!this.workspace(id)) throw new Error(`workspace not found: ${id}`);
    const value = String(comment ?? "").trim().slice(0, 1000);
    this.#database.prepare(`
      UPDATE hub_workspaces SET comment = ?, updated_at_ms = ? WHERE id = ?
    `).run(value, this.#nowMs(), id);
    return this.workspace(id);
  }

  updateWorkspaceSettings(workspaceId, settings = {}, { mergeSettings = false } = {}) {
    return this.#transaction(() => {
      const id = safeIdentifier(workspaceId, "workspace id");
      const current = this.#directWorkspace(id);
      if (!current) throw new Error(`workspace not found: ${id}`);
      const explicitReleaseWorkflow = Object.prototype.hasOwnProperty.call(
        settings ?? {},
        RELEASE_WORKFLOW_SETTING,
      );
      const enabled = explicitReleaseWorkflow && !this.#inheritsFolderPolicy(current, "builtin-release-workflow")
        ? releaseWorkflowEnabled(settings)
        : releaseWorkflowEnabled(current.settings);
      const values = mergeSettings === true ? { ...current.settings, ...settings } : settings;
      const nextSettings = workspaceSettingsWithReleaseWorkflow(workspaceSettingsWithTaskPrefix(values), enabled);
      // Membership has its own checked command. A stale full settings form cannot
      // move a Workspace back into a renamed/deleted folder or clear membership.
      if (Object.hasOwn(settings, "catalogFolder")
        && workspaceFolderName(settings.catalogFolder) !== workspaceFolderName(current.settings?.catalogFolder)) {
        throw new Error("Workspace folder membership changed; use the checked move command");
      }
      if (current.settings?.catalogFolder) nextSettings.catalogFolder = current.settings.catalogFolder;
      else delete nextSettings.catalogFolder;
      if (Object.prototype.hasOwnProperty.call(settings ?? {}, "autoReviewEnabled")
        || Object.prototype.hasOwnProperty.call(current.settings ?? {}, "autoReviewEnabled")) {
        const autoReview = this.#contextRules().sharedRule("builtin-auto-review");
        nextSettings.autoReviewEnabled = Object.hasOwn(settings, "autoReviewEnabled")
          && !this.#inheritsFolderPolicy(current, autoReview.id) && contextRuleAllowsScope(autoReview.scope, "workspace")
          ? settings.autoReviewEnabled === true
          : current.settings?.autoReviewEnabled === true;
      }
      this.#database.prepare(`
        UPDATE hub_workspaces SET settings_json = ?, updated_at_ms = ? WHERE id = ?
      `).run(JSON.stringify(nextSettings), this.#nowMs(), id);
      return this.workspace(id);
    });
  }

  #folders() {
    return new WorkspaceFolderCatalog({ database: this.#database,
      transaction: operation => this.#transaction(operation), now: () => this.#nowMs() });
  }

  workspaceFolderCatalog() { return this.#folders().catalog(); }
  previewWorkspaceFolderDeletion(folderId) { return this.#folders().preview(folderId); }
  workspaceFolderCommand(input) { return this.#folders().command(input); }
  workspaceFolderCommandResult(input) { return this.#folders().result(input); }

  archiveWorkspace(workspaceId) {
    const id = safeIdentifier(workspaceId, "workspace id");
    const current = this.workspace(id);
    if (!current) throw new Error(`workspace not found: ${id}`);
    if (current.kind === "system") throw new Error("system workspace cannot be archived");
    if (current.archivedAtMs != null) return current;
    const archivedAtMs = this.#nowMs();
    this.#database.prepare(`
      UPDATE hub_workspaces
      SET archived_at_ms = ?, purge_after_ms = NULL, updated_at_ms = ?
      WHERE id = ?
    `).run(
      archivedAtMs,
      archivedAtMs,
      id,
    );
    return this.workspace(id);
  }

  restoreWorkspace(workspaceId) {
    const id = safeIdentifier(workspaceId, "workspace id");
    const current = this.workspace(id);
    if (!current) throw new Error(`workspace not found: ${id}`);
    if (current.archivedAtMs == null) return current;
    this.#database.prepare(`
      UPDATE hub_workspaces
      SET archived_at_ms = NULL, purge_after_ms = NULL, updated_at_ms = ?
      WHERE id = ?
    `).run(this.#nowMs(), id);
    return this.workspace(id);
  }

  archivedWorkspaces() {
    return this.#database.prepare(`
      SELECT w.id, w.name, w.archived_at_ms, w.purge_after_ms,
        COUNT(DISTINCT s.id) AS stream_count,
        COUNT(t.provider_thread_id) AS thread_count
      FROM hub_workspaces w
      LEFT JOIN hub_streams s ON s.workspace_id = w.id
      LEFT JOIN hub_threads t ON t.stream_id = s.id
      WHERE w.archived_at_ms IS NOT NULL
      GROUP BY w.id
      ORDER BY w.archived_at_ms DESC, w.name, w.id
    `).all().map((row) => ({
      id: String(row.id),
      name: String(row.name),
      archivedAtMs: Number(row.archived_at_ms),
      purgeAfterMs: row.purge_after_ms == null ? null : Number(row.purge_after_ms),
      streamCount: Number(row.stream_count) || 0,
      threadCount: Number(row.thread_count) || 0,
    }));
  }

  deleteArchivedWorkspace(workspaceId, confirmationName) {
    const id = safeIdentifier(workspaceId, "workspace id");
    const confirmedName = String(confirmationName ?? "");
    return this.#transaction(() => {
      const fence = this.#database.prepare(
        "SELECT confirmed_name FROM hub_workspace_deletion_fences WHERE workspace_id = ?",
      ).get(id);
      if (fence) {
        if (confirmedName !== String(fence.confirmed_name)) {
          throw workspaceConflict("workspace confirmation name does not match");
        }
        deleteWorkspaceLayoutRows(this.#database, id);
        return { id, name: String(fence.confirmed_name), deleted: true };
      }
      const current = this.#database.prepare("SELECT * FROM hub_workspaces WHERE id = ?").get(id);
      if (!current) throw new Error(`workspace not found: ${id}`);
      if (current.kind === "system") throw workspaceConflict("system workspace cannot be deleted");
      if (current.archived_at_ms == null) throw workspaceConflict("workspace must be archived before permanent deletion");
      if (confirmedName !== String(current.name)) {
        throw workspaceConflict("workspace confirmation name does not match");
      }
      const taskTable = this.#database.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hub_board_tasks'",
      ).get();
      if (taskTable && this.#database.prepare(
        "SELECT 1 FROM hub_board_tasks WHERE workspace_id = ? LIMIT 1",
      ).get(id)) throw workspaceConflict("Сначала переместите или удалите связанные Dashboard Task");
      const deletedAtMs = this.#nowMs();
      this.#database.prepare(`
        INSERT INTO hub_workspace_deletion_fences (workspace_id, confirmed_name, deleted_at_ms)
        VALUES (?, ?, ?)
      `).run(id, current.name, deletedAtMs);
      const deleted = this.#database.prepare(`
        DELETE FROM hub_workspaces
        WHERE id = ? AND name = ? AND kind = 'user' AND system_key IS NULL
          AND archived_at_ms IS NOT NULL AND updated_at_ms = ?
      `).run(id, current.name, current.updated_at_ms);
      if (Number(deleted.changes) !== 1) throw workspaceConflict("workspace permanent deletion failed");
      deleteWorkspaceLayoutRows(this.#database, id);
      return { id, name: String(current.name), deleted: true };
    });
  }

  releaseWorkflowEnabledForThread(value) {
    const resolved = this.resolveThread(value);
    return resolved ? releaseWorkflowEnabled(this.workspace(resolved.workspaceId)?.settings) : false;
  }

  workspaceDeveloperRules(workspaceId) {
    const id = safeIdentifier(workspaceId, "workspace id");
    if (!this.workspace(id)) throw new Error(`workspace not found: ${id}`);
    return this.#developerRules("workspace", id);
  }

  updateWorkspaceDeveloperRules(workspaceId, content) {
    const id = safeIdentifier(workspaceId, "workspace id");
    if (!this.workspace(id)) throw new Error(`workspace not found: ${id}`);
    return this.#updateWorkspaceDeveloperRules(id, content);
  }

  #migrateArchitectStreamSettings() {
    const key = "architect_stream_settings_migrated_v1";
    if (this.#database.prepare("SELECT 1 FROM hub_workspace_catalog_meta WHERE key = ?").get(key)) return;
    this.#transaction(() => {
      const update = this.#database.prepare("UPDATE hub_streams SET settings_json = ? WHERE id = ?");
      for (const row of this.#database.prepare("SELECT id, name, settings_json FROM hub_streams").all()) {
        let settings = {};
        try { settings = JSON.parse(String(row.settings_json ?? "{}")); } catch { settings = {}; }
        const legacyArchitect = settings?.releaseRole === "architect" || String(row.name ?? "").trim() === "Architect";
        const next = { ...(settings && typeof settings === "object" ? settings : {}) };
        delete next.releaseRole;
        if (next.architect === true || legacyArchitect) next.architect = true;
        update.run(JSON.stringify(next), row.id);
      }
      this.#database.prepare(
        "INSERT INTO hub_workspace_catalog_meta (key, value) VALUES (?, 'completed')",
      ).run(key);
    });
  }

  #migrateReleaseManagerStreamSettings() {
    const key = "release_manager_stream_settings_migrated_v1";
    if (this.#database.prepare("SELECT 1 FROM hub_workspace_catalog_meta WHERE key = ?").get(key)) return;
    this.#transaction(() => {
      const update = this.#database.prepare("UPDATE hub_streams SET settings_json = ? WHERE id = ?");
      for (const row of this.#database.prepare("SELECT id, settings_json FROM hub_streams").all()) {
        let settings = {};
        try { settings = JSON.parse(String(row.settings_json ?? "{}")); } catch { continue; }
        if (!settings || typeof settings !== "object" || Array.isArray(settings)) continue;
        const next = { ...settings };
        if (typeof next.releaseManager !== "boolean" && typeof next.architect === "boolean") {
          next.releaseManager = next.architect;
        }
        delete next.architect;
        update.run(JSON.stringify(next), row.id);
      }
      this.#database.prepare("INSERT INTO hub_workspace_catalog_meta (key, value) VALUES (?, 'completed')").run(key);
    });
  }

  recordWorkspaceEvent({
    workspaceId, streamId = null, type, subjectId = null, payload = {}, dedupeKey = null,
  } = {}) {
    const workspace = safeIdentifier(workspaceId, "workspace id");
    if (!this.workspace(workspace)) throw new Error(`workspace not found: ${workspace}`);
    const stream = streamId == null ? null : safeIdentifier(streamId, "stream id");
    if (stream) {
      const stored = this.stream(stream);
      if (!stored || stored.workspaceId !== workspace) throw new Error("event Stream is outside the Workspace");
    }
    const eventType = safeIdentifier(type, "event type");
    const subject = subjectId == null ? null : safeIdentifier(subjectId, "event subject id");
    const key = dedupeKey == null ? null : safeIdentifier(dedupeKey, "event dedupe key");
    const serialized = JSON.stringify(payload ?? {});
    if (Buffer.byteLength(serialized, "utf8") > 32 * 1024) throw new Error("event payload is too large");
    const nowMs = this.#nowMs();
    const result = this.#database.prepare(`
      INSERT OR IGNORE INTO hub_workspace_events (
        workspace_id, stream_id, event_type, subject_id, payload_json, dedupe_key, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(workspace, stream, eventType, subject, serialized, key, nowMs);
    const row = Number(result.changes)
      ? this.#database.prepare("SELECT * FROM hub_workspace_events WHERE sequence = ?").get(result.lastInsertRowid)
      : this.#database.prepare("SELECT * FROM hub_workspace_events WHERE dedupe_key = ?").get(key);
    return workspaceEventFromRow(row);
  }

  workspaceEvents(workspaceId, { afterSequence = 0, limit = 50 } = {}) {
    const workspace = safeIdentifier(workspaceId, "workspace id");
    if (!this.workspace(workspace)) throw new Error(`workspace not found: ${workspace}`);
    const after = Math.max(0, Number(afterSequence) || 0);
    const boundedLimit = Math.max(1, Math.min(100, Number(limit) || 50));
    return this.#database.prepare(`
      SELECT * FROM hub_workspace_events
      WHERE workspace_id = ? AND sequence > ?
      ORDER BY sequence ASC LIMIT ?
    `).all(workspace, after, boundedLimit).map(workspaceEventFromRow);
  }

  beginMcpOperation({
    requestId, workspaceId, streamId, provider, threadId, toolName, argumentsHash,
    taskExecution = null, actorKind = "provider",
  } = {}) {
    const id = safeIdentifier(requestId, "MCP request id");
    const user = actorKind === "authenticated-user";
    const workspace = user && workspaceId == null ? null : safeIdentifier(workspaceId, "workspace id");
    if (!["provider", "authenticated-user"].includes(actorKind)
        || (user && (streamId != null || provider != null || threadId != null
          || !["hub_task_status_update", "hub_task_create", "hub_task_update", "hub_task_complete", "hub_task_delete", "hub_task_rebase"].includes(toolName) || taskExecution?.protocol !== "task-operation-interruption-v1"
          || taskExecution.taskWorkspaceId !== workspace))) throw new Error("Invalid authenticated-user operation identity");
    const stream = user ? null : safeIdentifier(streamId, "stream id");
    const normalizedProvider = user ? null : safeIdentifier(provider, "provider");
    const normalizedThreadId = user ? null : safeIdentifier(threadId, "thread id");
    const tool = safeIdentifier(toolName, "MCP tool name");
    const hash = safeIdentifier(argumentsHash, "MCP arguments hash");
    try { this.#database.exec("BEGIN IMMEDIATE"); }
    catch (error) {
      if (!sqliteContention(error)) throw error;
      throw new McpAdmissionContentionError({ requestId: id, workspaceId: workspace, streamId: stream,
        provider: normalizedProvider, threadId: normalizedThreadId, toolName: tool, argumentsHash: hash, actorKind }, error);
    }
    try {
    if (taskExecution && ["hub_task_claim", "hub_task_status_update", "hub_task_rebase"].includes(tool)) {
      assertNoPendingTaskInterruption(this.#database, taskExecution.taskId);
    }
    const successor = readClaimCustodySuccessor(this.#database, id);
    if (successor && (successor.phase !== "fenced" || tool !== "hub_task_claim"
        || successor.workspaceId !== workspace
        || successor.successorArgumentsHash !== hash)) {
      throw new TaskClaimCustodyRejectedError("MCP request_id was already used for another operation: declared successor authority");
    }
    const inserted = this.#database.prepare(`
      INSERT OR IGNORE INTO hub_mcp_operations (
        request_id, workspace_id, stream_id, provider, provider_thread_id,
        tool_name, arguments_hash, status, receipt_state, created_at_ms, task_execution_json, actor_kind
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?, ?, ?)
    `).run(
      id, workspace, stream, normalizedProvider, normalizedThreadId, tool, hash, this.#nowMs(),
      taskExecution == null ? null : JSON.stringify(taskExecution), actorKind,
    );
    const existing = mcpOperationFromRow(this.#database.prepare(
      "SELECT * FROM hub_mcp_operations WHERE request_id = ?",
    ).get(id));
    if (existing) {
      const matches = existing.workspaceId === workspace
        && existing.streamId === stream
        && existing.provider === normalizedProvider
        && existing.threadId === normalizedThreadId
        && existing.toolName === tool
        && existing.argumentsHash === hash
        && (existing.actorKind ?? "provider") === actorKind;
      if (!matches) throw new Error("MCP request_id was already used for another operation");
      const replayed = !Number(inserted.changes);
      this.#database.exec("COMMIT");
      return { ...existing, replayed };
    }
    throw new Error("MCP operation receipt insert failed");
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  createWorkspaceWithStream({ name, comment = "", streamName = null, settings = {}, folderTarget } = {}) {
    return this.#transaction(() => {
      if (workspaceFolderName(settings.catalogFolder)) {
        const folder = this.#folders().requireFolder(folderTarget?.id,folderTarget?.revision);
        settings = { ...settings, catalogFolder: folder.name };
      }
      const workspace = this.createWorkspace({ name, comment, settings });
      const stream = this.createStream({ workspaceId: workspace.id, name: streamName });
      return { workspace, stream };
    });
  }

  runMutation(operation, options = {}) {
    return this.#mutations.run(operation, { ...options,
      ...(options.method === "beginMcpOperation"
        ? { onTiming: options.args?.[0]?.recordAdmissionTiming } : {}),
    });
  }

  mutationDiagnostics() {
    return this.#mutations.diagnostics();
  }

  bindMcpOperationInterstreamContentHash(requestId, contentHash) {
    const id = safeIdentifier(requestId, "MCP request id");
    if (this.claimCustodyForOriginal(id)) throw new TaskClaimContinuationWithdrawnError();
    const hash = safeIdentifier(contentHash, "interstream content hash");
    if (!/^[a-f0-9]{64}$/u.test(hash)) throw new Error("invalid interstream content hash");
    const operation = this.mcpOperation(id);
    if (!operation || !INTERSTREAM_MESSAGE_TOOLS.has(operation.toolName)) {
      throw new Error("MCP operation cannot carry interstream content");
    }
    if (operation.status !== "pending") {
      if (operation.interstreamContentHash === hash) return operation;
      throw new Error("MCP operation is not pending");
    }
    if (operation.interstreamContentHash && operation.interstreamContentHash !== hash) {
      throw new Error("MCP interstream content does not match the original admission");
    }
    if (!operation.interstreamContentHash) {
      this.#database.prepare(`
        UPDATE hub_mcp_operations SET interstream_content_hash = ?
        WHERE request_id = ? AND receipt_state = 'pending' AND interstream_content_hash = ''
      `).run(hash, id);
    }
    return this.mcpOperation(id);
  }

  completeMcpOperation(requestId, result, { validate = null } = {}) {
    // A preparation terminal keeps all selected editorial CAS and caller
    // authority fenced through the same durable receipt write. The validator
    // is synchronous and read-only; no second ledger or Task mutation exists.
    if (validate != null) {
      if (typeof validate !== "function") throw new TypeError("Receipt validator must be synchronous");
      return this.#transaction(() => {
        const checked = validate();
        if (checked?.then) throw new TypeError("Receipt validator must be synchronous");
        return this.completeMcpOperation(requestId, result);
      });
    }
    const id = safeIdentifier(requestId, "MCP request id");
    if (this.claimCustodyForOriginal(id)) throw new TaskClaimContinuationWithdrawnError();
    const operation = this.mcpOperation(id);
    const assignment = operation?.toolName === "hub_task_reassign" && result?.assignment?.requestId === id
      && result.delivery === null && this.#database.prepare(`
        SELECT 1 FROM hub_task_assignment_outcomes
        WHERE operation_id = ? AND task_id = ? AND destination_stream_id = ?
          AND json_extract(result_json, '$.argumentsHash') = ?
      `).get(id, result.task?.id ?? "", result.target?.streamId ?? "", operation.argumentsHash);
    if (
      operation
      && INTERSTREAM_MESSAGE_TOOLS.has(operation.toolName)
      && !operation.interstreamContentHash
      && !assignment
    ) throw new Error("MCP interstream operation has no admitted content hash");
    const resultJson = compactMcpOperationResult(result);
    const updated = this.#database.prepare(`
      UPDATE hub_mcp_operations
      SET status = 'succeeded', receipt_state = 'succeeded', result_json = ?, error_text = '', completed_at_ms = ?
      WHERE request_id = ? AND receipt_state IN ('pending', 'reconciling')
    `).run(resultJson, this.#nowMs(), id);
    if (!Number(updated.changes)) throw new Error("MCP operation is not pending");
    return mcpOperationFromRow(this.#database.prepare(
      "SELECT * FROM hub_mcp_operations WHERE request_id = ?",
    ).get(id));
  }

  recoverCompactedCleanupPreview(requestId, { argumentsHash, expectedResult, result, validate } = {}) {
    return this.#transaction(() => {
      const row = this.mcpOperation(requestId);
      if (row?.status === "succeeded" && row.argumentsHash === argumentsHash && cleanupConfirmationOriginal(row, false)
          && row.result?.previewRecovery?.kind === "fresh-cleanup-preview-from-compacted-original-v1"
          && JSON.stringify(row.result.previewRecovery.previousReceipt?.result) === JSON.stringify(expectedResult)) return row;
      if (!row || row.status !== "succeeded" || row.argumentsHash !== argumentsHash
          || !cleanupConfirmationOriginal(row, false) || row.result?.receiptCompacted !== true
          || row.result?.cleanupToken || row.result?.taskId !== row.taskExecution.taskId
          || JSON.stringify(row.result) !== JSON.stringify(expectedResult)
          || !cleanupConfirmationCapsule(result) || result.task.id !== row.taskExecution.taskId
          || (result.absorption?.taskId ?? null) !== (row.taskExecution.arguments.absorbed_into_task_id ?? null)) {
        throw new Error("Compacted cleanup preview original changed");
      }
      if (typeof validate !== "function" || validate()?.then) throw new TypeError("Cleanup readback validator must be synchronous");
      const changed = this.#database.prepare(`UPDATE hub_mcp_operations SET result_json=?
        WHERE request_id=? AND receipt_state='succeeded' AND arguments_hash=? AND result_json=?`)
        .run(compactMcpOperationResult(result), requestId, argumentsHash, JSON.stringify(expectedResult));
      if (Number(changed.changes) !== 1) throw new Error("Compacted cleanup preview CAS changed");
      return this.mcpOperation(requestId);
    });
  }

  claimCustodyForOriginal(requestId) {
    return readClaimCustodyFence(this.#database, "original", requestId);
  }

  claimCustodyForTask(taskId) {
    return readClaimCustodyFence(this.#database, "task", taskId);
  }

  claimCustodyNamespaceForTask(taskId) {
    return claimCustodyNamespaces(this.#database).find(state => state.taskId === taskId) ?? null;
  }

  claimCustodyTaskSnapshot(taskId) {
    const nested = this.#database.isTransaction;
    if (!nested) this.#database.exec("BEGIN");
    try {
      const result = claimCustodyTaskSnapshot(this.#database, taskId);
      if (!nested) this.#database.exec("COMMIT");
      return result;
    } catch (error) { if (!nested) this.#database.exec("ROLLBACK"); throw error; }
  }

  checkpointClaimCustody(state) {
    return this.#transaction(() => {
      const receipt = this.mcpOperation(state.requestId);
      if (!claimCustodyState({ ...receipt, claimCustody: state })) throw new TaskClaimCustodyRejectedError("Invalid custody intake identity");
      if (receipt.claimCustody) {
        if (claimCustodyHash(receipt.claimCustody) !== claimCustodyHash(state)) throw new TaskClaimCustodyRejectedError("Custody stage changed");
        return receipt;
      }
      const actor = this.stream(receipt.streamId);
      if (!actor || actor.workspaceId !== state.workspaceId
          || !["pending", "unknown"].includes(receipt.status) || receipt.operationStatus !== "pending") throw new TaskClaimCustodyRejectedError("Exact custody intake required");
      const original = this.mcpOperation(state.original.requestId);
      assertClaimCustodyOriginal(original, state.envelope, state.taskId, state.original.requestId);
      if (claimCustodyHash(original) !== state.originalHash) throw new TaskClaimCustodyRejectedError("Historical original changed");
      const row = this.#database.prepare("SELECT * FROM hub_board_tasks WHERE id = ?").get(state.taskId);
      if (!row || row.status === "done" || row.status === "starting" || row.workspace_id !== state.workspaceId
          || row.stream_id !== state.envelope.expected_owner_stream_id || Number(row.row_revision) !== state.taskRevision) {
        throw new TaskClaimCustodyRejectedError("Pinned Task owner or revision changed");
      }
      if (row.stream_id === null && (row.status !== "open" || row.workflow_status !== "new"
          || state.envelope.admission !== "isolated-source-v1"
          || this.#database.prepare("SELECT 1 FROM hub_task_git_references WHERE task_id = ?").get(state.taskId))) {
        throw new TaskClaimCustodyRejectedError("Unassigned custody requires an exact new Task and independent authority");
      }
      for (const table of ["hub_task_turn_bindings", "hub_task_lifecycle_transitions", "hub_task_lifecycle_outcomes"]) {
        if (this.#database.prepare(`SELECT 1 FROM ${table} WHERE operation_id = ?`).get(original.requestId)) {
          throw new TaskClaimCustodyRejectedError("Original has admitted effects requiring their own custody review");
        }
      }
      if (this.claimCustodyForOriginal(original.requestId) || this.claimCustodyForTask(state.taskId)) {
        throw new TaskClaimCustodyRejectedError("Another forward custody intent already won");
      }
      const reservedSuccessor = readClaimCustodySuccessor(this.#database, state.successorClaimRequestId);
      if (this.mcpOperation(state.successorClaimRequestId)
          || reservedSuccessor && !(state.phase === "fenced" && reservedSuccessor.requestId === state.planRequestId)) {
        throw new TaskClaimCustodyRejectedError("Declared successor ID is already occupied or belongs to another custody intent");
      }
      if (state.phase === "fenced") {
        const plan = claimCustodyState(this.mcpOperation(state.planRequestId));
        if (!plan || plan.phase !== "planned" || plan.planHash !== state.planHash
            || plan.originalHash !== state.originalHash || claimCustodyHash(plan.envelope) !== claimCustodyHash(state.envelope)
            || claimCustodyHash(plan.source) !== claimCustodyHash(state.source)
            || claimCustodyHash(plan.cohort) !== claimCustodyHash(state.cohort)
            || (state.envelope.admission !== "isolated-source-v1" && state.retirement?.retired !== true)) throw new TaskClaimCustodyRejectedError("Fence differs from its durable plan");
        if (state.envelope.admission === "isolated-source-v1") {
          if (state.namespace?.epoch !== plan.namespace?.epoch || state.namespace?.root !== plan.namespace?.root
              || !state.namespace?.workspace || state.namespace.workspace.gitBaseline?.custodyEpoch !== plan.namespace.epoch
              || plan.taskState?.hash !== claimCustodyTaskSnapshot(this.#database, state.taskId).hash) {
            throw new TaskClaimCustodyRejectedError("Task state, independent namespace, or source custody changed before fence");
          }
        }
      } else {
        const { planHash, result, ...body } = state;
        if (planHash !== claimCustodyHash(body)) throw new TaskClaimCustodyRejectedError("Plan hash differs");
      }
      if (state.envelope.admission === "isolated-source-v1") {
        assertNoPendingClaimCustodyWriters(this.#database, state.taskId);
        if (state.taskState?.hash !== claimCustodyTaskSnapshot(this.#database, state.taskId).hash) {
          throw new TaskClaimCustodyRejectedError("Task state changed before custody stage commit");
        }
      }
      const changed = this.#database.prepare(`
        UPDATE hub_mcp_operations SET claim_custody_json = ?, result_json = ?, status = 'succeeded',
          receipt_state = 'succeeded', completed_at_ms = ?, error_text = ''
        WHERE request_id = ? AND status = 'pending' AND receipt_state IN ('pending', 'unknown') AND claim_custody_json IS NULL
      `).run(JSON.stringify(state), JSON.stringify(state.result), this.#nowMs(), state.requestId);
      if (Number(changed.changes) !== 1) throw new Error("Custody stage CAS failed");
      return this.mcpOperation(state.requestId);
    });
  }

  recordClaimAdmissionRefusal({ receipt, task, claimArguments, busyReason, lockAdmission = null, sourceAdmission = null } = {}) {
    if (this.claimCustodyForOriginal(receipt?.requestId)) throw new TaskClaimContinuationWithdrawnError();
    if (receipt?.replayed !== false || receipt.status !== "pending" || receipt.operationStatus !== "pending") {
      throw new Error("Claim refusal requires a fresh MCP intake");
    }
    return this.#transaction(() => {
      if (this.claimCustodyForOriginal(receipt.requestId)) throw new TaskClaimContinuationWithdrawnError();
      const current = this.mcpOperation(receipt.requestId);
      const row = this.#database.prepare("SELECT * FROM hub_board_tasks WHERE id = ?").get(task.id);
      if (!current || current.status !== "pending" || current.operationStatus !== "pending" || current.result !== null
          || !row || row.status === "done" || Number(row.row_revision) !== task.revision
          || row.workspace_id !== receipt.workspaceId || row.stream_id !== task.streamId
          || row.status !== task.status || row.workflow_status !== task.workflowStatus
          || this.#database.prepare("SELECT 1 FROM hub_task_turn_bindings WHERE operation_id = ?").get(receipt.requestId)
          || this.#database.prepare("SELECT 1 FROM hub_task_lifecycle_transitions WHERE operation_id = ?").get(receipt.requestId)
          || this.#database.prepare("SELECT 1 FROM hub_task_lifecycle_outcomes WHERE operation_id = ?").get(receipt.requestId)) {
        throw new Error("Claim refusal cannot overwrite admitted, changed or foreign Task state");
      }
      const evidence = {
        version: 1,
        ...(sourceAdmission ? { kind: "task-claim-source-admission-v1", code: "TASK_CLAIM_SOURCE_ADMISSION_FAILED", sourceAdmission }
          : lockAdmission ? { kind: "task-claim-lock-admission-v1", code: "TASK_CLAIM_LOCK_ADMISSION_TIMEOUT", lockAdmission }
          : { kind: "task-claim-executor-busy-v1", code: "TASK_CLAIM_EXECUTOR_BUSY", busyReason }),
        taskId: task.id, taskRevision: task.revision, ownerStreamId: task.streamId, claimArguments,
        ...Object.fromEntries(["requestId", "workspaceId", "streamId", "provider", "threadId", "toolName",
          "argumentsHash", "createdAtMs"].map(key => [key, receipt[key]])),
      };
      const result = { outcome: "NO_EFFECT", evidence };
      if (!claimAdmissionNoEffectEvidence({ ...current, result }, task.id)) {
        throw new Error("Claim refusal does not match the original receipt identity");
      }
      // This proof in the existing receipt is an execution fence, not a Task
      // assignment. A lost subsequent terminal write is recovered from it.
      const changed = this.#database.prepare(`
        UPDATE hub_mcp_operations SET result_json = ?
        WHERE request_id = ? AND status = 'pending' AND receipt_state = 'pending' AND result_json IS NULL
      `).run(JSON.stringify(result), receipt.requestId);
      if (Number(changed.changes) !== 1) throw new Error("Claim refusal seal CAS failed");
      return result;
    });
  }

  failMcpOperation(requestId, error, evidence = null, unenteredWorkflowOwner = null) {
    const id = safeIdentifier(requestId, "MCP request id");
    if (unenteredWorkflowOwner) {
      return this.#transaction(() => {
        const row = this.#ownedCompletionReceipt(id, unenteredWorkflowOwner);
        if (!this.#unenteredWorkflowReceipt(row)) return row;
        return this.#writeMcpFailure(id, error, evidence);
      });
    }
    if (this.claimCustodyForOriginal(id)) throw new TaskClaimContinuationWithdrawnError();
    return this.#writeMcpFailure(id, error, evidence);
  }

  #writeMcpFailure(id, error, evidence) {
    const updated = this.#database.prepare(`
      UPDATE hub_mcp_operations
      SET status = 'failed', receipt_state = 'failed', result_json = ?, error_text = ?, completed_at_ms = ?
      WHERE request_id = ? AND receipt_state IN ('pending', 'reconciling')
    `).run(evidence == null ? null : compactMcpOperationResult(evidence),
      String(error?.message ?? error ?? "MCP operation failed").slice(0, 4000), this.#nowMs(), id);
    if (evidence != null && !Number(updated.changes)) throw new Error("MCP refusal settlement CAS failed");
    return mcpOperationFromRow(this.#database.prepare(
      "SELECT * FROM hub_mcp_operations WHERE request_id = ?",
    ).get(id));
  }

  cancelMcpOperation(requestId, { taskId, cancellationRequestId } = {}) {
    const id = safeIdentifier(requestId, "MCP request id");
    if (this.claimCustodyForOriginal(id)) throw new TaskClaimContinuationWithdrawnError();
    const task = safeIdentifier(taskId, "Task id");
    const cancellation = safeIdentifier(cancellationRequestId, "cancellation request id");
    const operation = this.mcpOperation(id);
    const previous = operation?.result;
    if (
      operation?.status === "failed"
      && previous?.cancelled === true
      && previous?.taskId === task
    ) return operation;
    if (!operation || operation.toolName !== "hub_task_start") {
      throw new Error("MCP operation is not a Task launch");
    }
    if (operation.interstreamContentHash) {
      throw new Error("MCP Task launch has admitted interstream content");
    }
    if (!["pending", "reconciling", "unknown"].includes(operation.status)) {
      throw new Error("MCP Task launch is not cancellable");
    }
    const resultJson = compactMcpOperationResult({
      cancelled: true,
      taskId: task,
      cancellationRequestId: cancellation,
    });
    const updated = this.#database.prepare(`
      UPDATE hub_mcp_operations
      SET status = 'failed', receipt_state = 'failed', result_json = ?,
        error_text = 'Task launch cancelled by exact reconciliation', completed_at_ms = ?
      WHERE request_id = ? AND receipt_state IN ('pending', 'reconciling', 'unknown')
    `).run(resultJson, this.#nowMs(), id);
    if (!Number(updated.changes)) throw new Error("MCP Task launch cancellation CAS failed");
    return this.mcpOperation(id);
  }

  beginMcpOperationReconciliation(requestId) {
    const id = safeIdentifier(requestId, "MCP request id");
    if (this.claimCustodyForOriginal(id)) throw new TaskClaimContinuationWithdrawnError();
    const updated = this.#database.prepare(`
      UPDATE hub_mcp_operations SET receipt_state = 'reconciling'
      WHERE request_id = ? AND receipt_state IN ('pending', 'reconciling')
    `).run(id);
    if (!Number(updated.changes)) throw new Error("MCP operation is not pending reconciliation");
    return mcpOperationFromRow(this.#database.prepare(
      "SELECT * FROM hub_mcp_operations WHERE request_id = ?",
    ).get(id));
  }

  markMcpOperationUnknown(requestId, error, { argumentsHash, batchSummary } = {}) {
    const id = safeIdentifier(requestId, "MCP request id");
    if (this.claimCustodyForOriginal(id)) throw new TaskClaimContinuationWithdrawnError();
    const reason = String(error?.message ?? error ?? "authoritative reconciliation is unavailable").slice(0, 4000);
    if (batchSummary) {
      const changed = this.#database.prepare(`
        UPDATE hub_mcp_operations
        SET receipt_state = 'unknown', result_json = ?,
            error_text = CASE WHEN receipt_state = 'unknown' THEN error_text ELSE ? END,
            completed_at_ms = COALESCE(completed_at_ms, ?)
        WHERE request_id = ? AND tool_name = 'hub_task_complete_batch' AND arguments_hash = ?
          AND status = 'pending' AND receipt_state IN ('pending', 'reconciling', 'unknown')
      `).run(compactMcpOperationResult(batchSummary), reason, this.#nowMs(), id, argumentsHash);
      if (Number(changed.changes) !== 1) throw new Error("Unknown batch summary receipt identity differs");
    } else {
      this.#database.prepare(`
        UPDATE hub_mcp_operations
        SET receipt_state = 'unknown', error_text = ?, completed_at_ms = ?
        WHERE request_id = ? AND receipt_state IN ('pending', 'reconciling')
      `).run(reason, this.#nowMs(), id);
    }
    return mcpOperationFromRow(this.#database.prepare(
      "SELECT * FROM hub_mcp_operations WHERE request_id = ?",
    ).get(id));
  }

  #ownedCompletionReceipt(requestId, { identity, ownerId }) {
    const row = this.mcpOperation(requestId);
    if (!row || Object.entries(identity ?? {}).length !== 8 || identity.actorKind !== (row.actorKind ?? "provider")
        || !["workspaceId", "streamId", "provider", "threadId", "toolName", "argumentsHash", "createdAtMs"]
          .every(key => identity[key] === row[key])) throw new Error("Completion diagnostic receipt identity differs");
    if (["succeeded", "failed"].includes(row.status) || row.taskExecution?.cancellation) return row;
    if (this.claimCustodyForOriginal(requestId) || row.taskExecution?.protocol !== "task-operation-interruption-v1"
        || !ownerId || row.taskExecution.ownerId !== ownerId) throw new Error("Completion diagnostic execution owner differs");
    return row;
  }

  #unenteredWorkflowReceipt(row) {
    // Both receipt writers inspect the winning lifecycle state under their
    // transaction's write reservation before changing the receipt.
    return row.toolName === "hub_task_status_update" && row.receiptState === "pending"
      && !row.taskExecution?.cancellation
      && !this.#database.prepare("SELECT 1 FROM hub_task_lifecycle_transitions WHERE operation_id = ?").get(row.requestId)
      && !this.#database.prepare("SELECT 1 FROM hub_task_lifecycle_outcomes WHERE operation_id = ?").get(row.requestId);
  }

  recordMcpOperationCompletionFailure(requestId, { identity, ownerId, diagnostic, settlement = null } = {}) {
    return this.#transaction(() => {
      const row = this.#ownedCompletionReceipt(requestId, { identity, ownerId });
      if (["succeeded", "failed"].includes(row.status) || row.taskExecution?.cancellation) return row;
      if (diagnostic?.version !== 1 || diagnostic.kind !== "mcp-completion-failure-v1"
          || diagnostic.effects !== "retained_unknown" || typeof diagnostic.effectCompleted !== "boolean"
          || ![diagnostic.originalError, diagnostic.persistenceError].every(error => error
            && typeof error.name === "string" && error.name.length <= 100
            && (error.code === null || /^[A-Z0-9_]{1,64}$/u.test(error.code))
            && typeof error.message === "string" && error.message.length <= 4000)
          || Buffer.byteLength(JSON.stringify(diagnostic), "utf8") > 32_768) throw new Error("Invalid bounded completion diagnostic");
      if (row.taskExecution.completionFailure) return row;
      const completionFailure = { ...diagnostic, ownerId, argumentsHash: row.argumentsHash, observedAtMs: this.#nowMs() };
      // After a contended receipt write, the existing diagnostic transaction
      // can settle that exact receipt without re-entering the Task or Git owner.
      const pendingWorkflow = row.toolName === "hub_task_status_update" && row.receiptState === "pending";
      const unentered = settlement === "failed" && !diagnostic.effectCompleted
        && diagnostic.originalError.code === "TASK_LIFECYCLE_BEGIN_REJECTED"
        && this.#unenteredWorkflowReceipt(row);
      const disposition = unentered ? "failed" : pendingWorkflow && settlement === "unknown" ? "unknown" : null;
      const changed = this.#database.prepare(`UPDATE hub_mcp_operations SET task_execution_json=?,
        receipt_state=COALESCE(?,receipt_state), status=COALESCE(?,status),
        error_text=COALESCE(?,error_text), completed_at_ms=COALESCE(?,completed_at_ms)
        WHERE request_id=? AND task_execution_json=? AND receipt_state=?`)
        .run(JSON.stringify({ ...row.taskExecution, completionFailure }), disposition, unentered ? "failed" : null,
          disposition ? diagnostic.originalError.message : null, disposition ? completionFailure.observedAtMs : null,
          requestId, JSON.stringify(row.taskExecution), row.receiptState);
      if (Number(changed.changes) !== 1) throw new Error("Completion diagnostic owner CAS changed");
      return this.mcpOperation(requestId);
    });
  }

  completeUnknownMcpOperation(requestId, {
    workspaceId, toolName, result, reconciliation,
  } = {}) {
    const id = safeIdentifier(requestId, "MCP request id");
    if (this.claimCustodyForOriginal(id)) throw new TaskClaimContinuationWithdrawnError();
    const workspace = safeIdentifier(workspaceId, "workspace id");
    const tool = safeIdentifier(toolName, "MCP tool name");
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const operation = mcpOperationFromRow(this.#database.prepare(
        "SELECT * FROM hub_mcp_operations WHERE request_id = ?",
      ).get(id));
      if (
        !operation
        || operation.workspaceId !== workspace
        || operation.toolName !== tool
        || operation.operationStatus !== "pending"
        || operation.receiptState !== "unknown"
      ) {
        throw new Error("Unknown MCP operation identity or receipt state does not match");
      }
      const resultJson = compactMcpOperationResult({
        ...result,
        operatorReconciliation: reconciliation,
      });
      const updated = this.#database.prepare(`
        UPDATE hub_mcp_operations
        SET status = 'succeeded', receipt_state = 'succeeded', result_json = ?, error_text = '', completed_at_ms = ?
        WHERE request_id = ? AND status = 'pending' AND receipt_state = 'unknown'
      `).run(resultJson, this.#nowMs(), id);
      if (Number(updated.changes) !== 1) throw new Error("Unknown MCP operation completion CAS failed");
      this.#database.exec("COMMIT");
      return this.mcpOperation(id);
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  failUnknownMcpOperation(requestId, {
    workspaceId, toolName, error, reconciliation, beforeSettle = null,
  } = {}) {
    const id = safeIdentifier(requestId, "MCP request id");
    if (this.claimCustodyForOriginal(id)) throw new TaskClaimContinuationWithdrawnError();
    const workspace = safeIdentifier(workspaceId, "workspace id");
    const tool = safeIdentifier(toolName, "MCP tool name");
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const operation = mcpOperationFromRow(this.#database.prepare(
        "SELECT * FROM hub_mcp_operations WHERE request_id = ?",
      ).get(id));
      if (
        !operation
        || operation.workspaceId !== workspace
        || operation.toolName !== tool
        || operation.operationStatus !== "pending"
        || operation.receiptState !== "unknown"
      ) {
        throw new Error("Unknown MCP operation identity or receipt state does not match");
      }
      if (beforeSettle) {
        const checked = beforeSettle(operation);
        if (checked?.then) throw new TypeError("Receipt settlement validation must be synchronous");
      }
      const errorText = String(error?.message ?? error ?? "authoritative reconciliation failed").slice(0, 2_000);
      const resultJson = compactMcpOperationResult(
        { operatorReconciliation: reconciliation },
        { outcome: "failed" },
      );
      const updated = this.#database.prepare(`
        UPDATE hub_mcp_operations
        SET status = 'failed', receipt_state = 'failed', result_json = ?, error_text = ?, completed_at_ms = ?
        WHERE request_id = ? AND status = 'pending' AND receipt_state = 'unknown'
      `).run(resultJson, errorText, this.#nowMs(), id);
      if (Number(updated.changes) !== 1) throw new Error("Unknown MCP operation failure CAS failed");
      this.#database.exec("COMMIT");
      return this.mcpOperation(id);
    } catch (failure) {
      this.#database.exec("ROLLBACK");
      throw failure;
    }
  }

  preparationIsolationAuthority(projectRoot) {
    const rows = this.#database.prepare(`SELECT request_id, arguments_hash, preparation_state_json FROM hub_mcp_operations
      WHERE json_extract(preparation_state_json, '$.kind') = 'original-preparation-forward-v1'
        AND json_extract(preparation_state_json, '$.isolation.projectRoot') = ?`).all(projectRoot);
    if (rows.length > 1) throw new Error("Multiple preparation isolation authorities require an explicit owner disposition");
    if (!rows.length) return null;
    const state = JSON.parse(rows[0].preparation_state_json);
    return { requestId: rows[0].request_id, argumentsHash: rows[0].arguments_hash,
      phase: state.phase, isolation: state.isolation };
  }

  // Append only to the EXISTING original's preparation column. In particular,
  // never convert legacy UNKNOWN to reconciling/success or erase its error.
  bindTaskOperationExecution(requestId, binding) {
    assertNoPendingTaskInterruption(this.#database, binding.taskId);
    const row = this.mcpOperation(requestId);
    if (!row || row.taskExecution?.cancellation) throw new Error("Task operation execution is interrupted");
    if (row.taskExecution && JSON.stringify(row.taskExecution) !== JSON.stringify(binding)) {
      throw new Error("Task operation already belongs to another execution owner");
    }
    this.#database.prepare("UPDATE hub_mcp_operations SET task_execution_json=? WHERE request_id=? AND task_execution_json IS NULL")
      .run(JSON.stringify(binding), requestId);
    return this.mcpOperation(requestId).taskExecution;
  }

  requestTaskOperationInterruption(requestId, input) {
    return this.#transaction(() => {
      const row = this.mcpOperation(requestId);
      const task = this.#database.prepare("SELECT row_revision, workspace_id FROM hub_board_tasks WHERE id=?").get(input.taskId);
      if (!row || row.argumentsHash !== input.expectedArgumentsHash || !task
        || task.workspace_id !== input.targetWorkspaceId || Number(task.row_revision) !== input.expectedTaskRevision) {
        throw new Error("Task operation interruption CAS changed");
      }
      if (row.taskExecution?.cancellation) return row.taskExecution.cancellation;
      if (["succeeded", "failed"].includes(row.status)) throw new Error("Task operation completed before cancellation");
      const cancellation = { phase: "requested", requestId, taskId: input.taskId, targetWorkspaceId: input.targetWorkspaceId,
        requestedAtMs: input.requestedAtMs, cancellationRequestId: input.cancellationRequestId, actor: input.actor, cohort: input.cohort,
        effects: "retained_unknown", original: row };
      const state = { ...(row.taskExecution ?? { version: 1, taskId: input.taskId, arguments: input.arguments }), cancellation };
      this.#database.prepare("UPDATE hub_mcp_operations SET task_execution_json=? WHERE request_id=?")
        .run(JSON.stringify(state), requestId);
      return cancellation;
    });
  }

  finishTaskOperationInterruption(requestId, retirement) {
    return this.#transaction(() => {
      const row = this.mcpOperation(requestId);
      const state = row?.taskExecution;
      if (!state?.cancellation) throw new Error("Task cancellation is not requested");
      if (state.cancellation.phase === "stopped") return state.cancellation;
      const cancellation = { ...state.cancellation, phase: "stopped", stoppedAtMs: this.#nowMs(), retirement };
      this.#database.prepare(`UPDATE hub_mcp_operations SET task_execution_json=?,
        status=CASE WHEN receipt_state IN ('pending', 'reconciling') THEN 'failed' ELSE status END,
        receipt_state=CASE WHEN receipt_state IN ('pending', 'reconciling') THEN 'failed' ELSE receipt_state END
        WHERE request_id=?`).run(JSON.stringify({ ...state, cancellation }), requestId);
      return cancellation;
    });
  }

  hasRequestedTaskCancellation(taskId) {
    return Boolean(this.#database.prepare(`SELECT 1 FROM hub_mcp_operations
      WHERE json_extract(task_execution_json, '$.taskId')=? AND ${REQUESTED_CANCELLATION}
      LIMIT 1`).get(taskId));
  }

  taskOperationExecutions(taskId) {
    return this.#database.prepare(`SELECT * FROM hub_mcp_operations
      WHERE json_extract(task_execution_json, '$.taskId')=?
      AND (${TASK_EXECUTION_RECEIPTS}) ORDER BY created_at_ms, request_id`)
      .all(taskId).map(mcpOperationFromRow);
  }

  latestTaskRebaseOperation(taskId) {
    return mcpOperationFromRow(this.#database.prepare(`SELECT * FROM hub_mcp_operations
      WHERE json_extract(task_execution_json, '$.taskId')=? AND tool_name='hub_task_rebase'
      AND (receipt_state='succeeded' OR (receipt_state!='failed'
        AND json_extract(task_execution_json, '$.arguments.action')='start'))
      ORDER BY created_at_ms DESC, completed_at_ms DESC, request_id DESC LIMIT 1`).get(taskId));
  }

  mcpOperation(requestId) {
    const id = safeIdentifier(requestId, "MCP request id");
    return mcpOperationFromRow(this.#database.prepare(
      "SELECT * FROM hub_mcp_operations WHERE request_id = ?",
    ).get(id));
  }

  findDeletePreviewForOriginal(original, taskId) {
    const args = original.taskExecution?.arguments;
    if (!args || args.task_id !== taskId || !taskCleanupIsConfirmed(args)
        || typeof args.expected_cleanup_token !== "string" || mcpArgumentsHash(args) !== original.argumentsHash) return null;
    const rows = this.#database.prepare(`
      SELECT request_id FROM hub_mcp_operations
      WHERE workspace_id = ? AND tool_name = 'hub_task_delete' AND status = 'succeeded'
        AND json_extract(result_json, '$.task.id') = ?
        AND json_extract(result_json, '$.cleanupToken') = ?
        AND json_extract(result_json, '$.action') = 'delete'
        AND json_extract(result_json, '$.confirmationRequired') = 1
      LIMIT 2
    `).all(original.workspaceId, taskId, args.expected_cleanup_token);
    return rows.length === 1 ? rows[0].request_id : null;
  }

  // Exact persisted receipt for release recovery evidence: the parsed
  // operation plus the raw stored result_json and its SHA-256 over those UTF-8
  // bytes. Callers must not hash a reconstruction of the parsed result.
  mcpOperationResultEvidence(requestId) {
    const id = safeIdentifier(requestId, "MCP request id");
    const row = this.#database.prepare("SELECT * FROM hub_mcp_operations WHERE request_id = ?").get(id);
    if (!row) return null;
    const resultJson = row.result_json == null ? null : String(row.result_json);
    return {
      ...mcpOperationFromRow(row),
      resultJson,
      resultJsonSha256: resultJson == null ? null : createHash("sha256").update(resultJson, "utf8").digest("hex"),
    };
  }

  pendingMcpOperations() {
    return this.#database.prepare(`
      SELECT * FROM hub_mcp_operations
      WHERE receipt_state IN ('pending', 'reconciling')
      ORDER BY created_at_ms ASC, request_id ASC
    `).all().map(mcpOperationFromRow);
  }

  manualLockOperations(toolNames) {
    return this.#database.prepare(`
      SELECT request_id, stream_id, provider, provider_thread_id, tool_name, arguments_hash,
        status, receipt_state, created_at_ms, task_execution_json
      FROM hub_mcp_operations
      WHERE (${LOCK_INVENTORY_RECEIPTS}) AND tool_name IN (SELECT value FROM json_each(?))
      ORDER BY created_at_ms, request_id
    `).all(JSON.stringify(toolNames)).map(mcpOperationFromRow);
  }

  manualLockStartReceipts(requestIds) {
    if (!requestIds.length) return new Set();
    return new Set(this.#database.prepare(`
      SELECT receipt.request_id FROM json_each(?) AS selection
      JOIN hub_mcp_operations AS receipt ON receipt.request_id = selection.value
      WHERE receipt.tool_name = 'hub_task_start' AND receipt.interstream_content_hash = ''
    `).all(JSON.stringify(requestIds)).map(row => row.request_id));
  }

  mcpOperations(workspaceId, { limit = 50 } = {}) {
    const id = safeIdentifier(workspaceId, "workspace id");
    if (!this.workspace(id)) throw new Error(`workspace not found: ${id}`);
    const boundedLimit = Math.max(1, Math.min(100, Number(limit) || 50));
    return this.#database.prepare(`
      SELECT * FROM hub_mcp_operations
      WHERE workspace_id = ? ORDER BY created_at_ms DESC LIMIT ?
    `).all(id, boundedLimit).map(mcpOperationFromRow);
  }

  interstreamOriginForClientMessage(clientUserMessageId) {
    const clientId = String(clientUserMessageId ?? "").trim();
    if (!clientId.startsWith("mcp:")) return null;
    const requestId = clientId.slice(4).trim();
    if (!requestId || requestId.length > 200 || requestId.includes("\0")) return null;
    const operation = mcpOperationFromRow(this.#database.prepare(
      "SELECT * FROM hub_mcp_operations WHERE request_id = ?",
    ).get(requestId));
    if (
      !operation
      || operation.requestId !== requestId
      || operation.status !== "succeeded"
      || !INTERSTREAM_MESSAGE_TOOLS.has(operation.toolName)
    ) return null;
    const workspace = this.workspace(operation.workspaceId);
    const stream = this.stream(operation.streamId);
    if (!workspace || !stream || stream.workspaceId !== workspace.id) return null;
    const origin = normalizeInterstreamOrigin({
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      streamId: stream.id,
      streamName: stream.displayName ?? stream.name,
      provider: operation.provider,
      sourceThreadId: operation.threadId,
      requestId,
    });
    if (!origin || !operation.interstreamContentHash) return null;
    return {
      ...origin,
      origin,
      toolName: operation.toolName,
      argumentsHash: operation.argumentsHash,
      contentHash: operation.interstreamContentHash,
    };
  }

  mergeWorkspaces(sourceWorkspaceId, targetWorkspaceId) {
    const sourceId = safeIdentifier(sourceWorkspaceId, "source workspace id");
    const targetId = safeIdentifier(targetWorkspaceId, "target workspace id");
    if (sourceId === targetId) return this.workspace(targetId);
    const source = this.workspace(sourceId);
    const target = this.workspace(targetId);
    if (!source) throw new Error(`workspace not found: ${sourceId}`);
    if (!target) throw new Error(`workspace not found: ${targetId}`);
    if (source.kind === "system") throw new Error("system workspace cannot be merged into another workspace");
    return this.#transaction(() => {
      const streams = this.#database.prepare(`
        SELECT id FROM hub_streams WHERE workspace_id = ? ORDER BY ordinal
      `).all(sourceId);
      for (const stream of streams) this.moveStream(stream.id, targetId);
      this.#database.prepare("DELETE FROM hub_workspaces WHERE id = ?").run(sourceId);
      return this.workspace(targetId);
    });
  }

  createWorkspaceFromStream({ streamId, name } = {}) {
    return this.#transaction(() => {
      const workspace = this.createWorkspace({ name });
      const stream = this.moveStream(streamId, workspace.id);
      return { workspace, stream };
    });
  }

  #directWorkspace(workspaceId) {
    const id = safeIdentifier(workspaceId, "workspace id");
    return workspaceFromRow(this.#database.prepare(
      "SELECT * FROM hub_workspaces WHERE id = ?",
    ).get(id));
  }

  #inheritsFolderPolicy(workspace, ruleId) {
    return folderContextPolicyEnabled(this.#database, workspace?.settings?.catalogFolder, ruleId);
  }

  #projectWorkspace(workspace) {
    const inheritedContextPolicies = CONTEXT_POLICY_RULES.filter(policy =>
      policy.scope !== "stream" && this.#inheritsFolderPolicy(workspace, policy.id));
    if (!inheritedContextPolicies.length) return workspace;
    return { ...workspace, inheritedContextPolicies: inheritedContextPolicies.map(policy => policy.setting),
      settings: { ...workspace.settings, ...Object.fromEntries(inheritedContextPolicies.map(policy => [policy.setting, true])) } };
  }

  journalWorkingDirectories() {
    return this.#database.prepare(`
      SELECT DISTINCT json_extract(settings_json, '$.workingDirectory') AS directory
      FROM hub_workspaces
      WHERE json_type(settings_json, '$.workingDirectory') = 'text'
    `).all().map(row => row.directory);
  }

  workspace(workspaceId) {
    return this.#projectWorkspace(this.#directWorkspace(workspaceId));
  }

  workspaceBySystemKey(systemKey) {
    const key = safeIdentifier(systemKey, "workspace system key");
    return this.#projectWorkspace(workspaceFromRow(this.#database.prepare(
      "SELECT * FROM hub_workspaces WHERE system_key = ?",
    ).get(key)));
  }

  createStream({
    id, workspaceId, name = null, ordinal = null, settings = {}, creationId, rules = "",
  } = {}) {
    if (settings?.autoReviewEnabled === true && this.#contextRules().sharedRule("builtin-auto-review").scope === "workspace") {
      settings = { ...settings, autoReviewEnabled: false };
    }
    if (creationId === undefined) {
      const streamId = insertCatalogStream(this.#database,
        { id: id === undefined ? this.#idFactory() : id, workspaceId, name, ordinal, settings }, this.#nowMs());
      return this.stream(streamId);
    }

    return this.#transaction(() => {
      const existing = this.stream(creationId);
      if (existing) {
        if (existing.workspaceId !== workspaceId || existing.archivedAtMs != null) {
          throw new Error("Созданный поток больше недоступен в этом Workspace");
        }
        if (existing.name !== normalizedStreamName(name) || !isDeepStrictEqual(existing.settings, settings)
          || (this.streamDeveloperRules(creationId)?.content ?? "") !== String(rules ?? "")) {
          throw new Error("Поток уже создан с другими параметрами. Открой его вкладку, чтобы изменить настройки.");
        }
        return existing;
      }
      const streamId = insertCatalogStream(this.#database,
        { id: creationId, workspaceId, name, ordinal, settings }, this.#nowMs());
      if (rules) this.updateStreamDeveloperRules(streamId, rules);
      return this.stream(streamId);
    });
  }

  stream(streamId) {
    const id = safeIdentifier(streamId, "stream id");
    const row = this.#database.prepare("SELECT * FROM hub_streams WHERE id = ?").get(id);
    if (!row) return null;
    const count = Number(this.#database.prepare(`
      SELECT COUNT(*) AS count FROM hub_streams
      WHERE workspace_id = ? AND archived_at_ms IS NULL
    `).get(row.workspace_id)?.count ?? 0);
    return streamFromRow(row, count);
  }

  renameStream(streamId, name) {
    const id = safeIdentifier(streamId, "stream id");
    if (!this.stream(id)) throw new Error(`stream not found: ${id}`);
    this.#database.prepare(`
      UPDATE hub_streams SET name = ?, updated_at_ms = ? WHERE id = ?
    `).run(normalizedStreamName(name), this.#nowMs(), id);
    return this.stream(id);
  }

  archiveStream(streamId) {
    const id = safeIdentifier(streamId, "stream id");
    const stream = this.stream(id);
    if (!stream) throw new Error(`stream not found: ${id}`);
    if (stream.archivedAtMs != null) return stream;
    const nowMs = this.#nowMs();
    this.#database.prepare(`
      UPDATE hub_streams SET archived_at_ms = ?, updated_at_ms = ? WHERE id = ?
    `).run(nowMs, nowMs, id);
    return this.stream(id);
  }

  updateStreamSettings(streamId, settings = {}) {
    return this.#transaction(() => {
      const id = safeIdentifier(streamId, "stream id");
      const current = this.stream(id);
      if (!current) throw new Error(`stream not found: ${id}`);
      const next = { ...settings };
      const workspace = this.workspace(current.workspaceId);
      const rule = this.#contextRules().sharedRule("builtin-auto-review");
      if (!Object.hasOwn(next, "autoReviewEnabled") || workspace?.settings?.autoReviewEnabled === true
        || !contextRuleAllowsScope(rule.scope, "stream")) {
        if (Object.hasOwn(current.settings, "autoReviewEnabled")) next.autoReviewEnabled = current.settings.autoReviewEnabled;
        else delete next.autoReviewEnabled;
      }
      this.#database.prepare(`
        UPDATE hub_streams SET settings_json = ?, updated_at_ms = ? WHERE id = ?
      `).run(JSON.stringify(next), this.#nowMs(), id);
      return this.stream(id);
    });
  }

  streamDeveloperRules(streamId) {
    const id = safeIdentifier(streamId, "stream id");
    if (!this.stream(id)) throw new Error(`stream not found: ${id}`);
    return this.#developerRules("stream", id);
  }

  updateStreamDeveloperRules(streamId, content) {
    const id = safeIdentifier(streamId, "stream id");
    if (!this.stream(id)) throw new Error(`stream not found: ${id}`);
    return this.#updateDeveloperRules("stream", id, content);
  }

  #contextRules() {
    return new WorkspaceContextRules(this.#database);
  }

  #readContextRules(read) {
    if (this.#database.isTransaction) return read();
    this.#database.exec("BEGIN");
    try {
      return read();
    } finally {
      this.#database.exec("ROLLBACK");
    }
  }

  #workspaceFolder(workspace) {
    const name = workspace?.settings?.catalogFolder;
    return name ? this.#folders().named(name) : null;
  }

  contextRulesCatalog() {
    return this.#readContextRules(() => {
      const { folders } = this.workspaceFolderCatalog();
      const folderIds = new Map(folders.map(folder => [folder.name, folder.id]));
      const workspaces = this.#database.prepare("SELECT * FROM hub_workspaces ORDER BY name, id").all()
        .map(workspaceFromRow).map(({ id, name, settings, archivedAtMs }) => ({
          id, name, archived: archivedAtMs != null, folderId: folderIds.get(settings?.catalogFolder) ?? null,
        }));
      const streams = this.#database.prepare(`
        SELECT s.*, COUNT(*) FILTER (WHERE archived_at_ms IS NULL) OVER (PARTITION BY workspace_id) AS live_count
        FROM hub_streams AS s ORDER BY workspace_id, ordinal, id
      `).all().map(row => streamFromRow(row, row.live_count))
        .map(({ id, workspaceId, displayName, archivedAtMs }) => ({
          id, workspaceId, name: displayName, archived: archivedAtMs != null,
        }));
      return { folders: folders.map(({ id, name }) => ({ id, name })), workspaces, streams,
        rules: this.#contextRules().sharedRules() };
    });
  }

  #contextRuleScopes(scopeType, scopeId) {
    const id = safeIdentifier(scopeId, "context rules scope id");
    const stream = scopeType === "stream" ? this.stream(id) : null;
    const workspace = scopeType === "workspace" || stream ? this.#directWorkspace(stream?.workspaceId ?? id) : null;
    const folder = scopeType === "folder" ? this.#folders().row(id) : this.#workspaceFolder(workspace);
    const scopes = [
      folder && { scopeType: "folder", id: folder.id, name: folder.name },
      workspace && { scopeType: "workspace", id: workspace.id, name: workspace.name, settings: workspace.settings },
      stream && { scopeType: "stream", id: stream.id, name: stream.displayName, settings: stream.settings },
    ].filter(Boolean);
    if (scopes.at(-1)?.scopeType !== scopeType || scopes.at(-1)?.id !== id) throw new Error("Объект правил не найден.");
    return scopes;
  }

  #ownContextRules(scopeType, id) {
    return scopeType === "folder" ? this.#contextRules().folderRules(id) : this.#developerRules(scopeType, id);
  }

  contextRuleTarget({ scopeType, scopeId, includeLibrary = false } = {}) {
    return this.#readContextRules(() => {
      const rules = this.#contextRules();
      const path = this.#contextRuleScopes(scopeType, scopeId);
      const predefined = rules.predefinedRules();
      const inheritedPolicy = new Set();
      const scopes = path.map(({ settings, ...scope }) => {
        const entries = rules.linkedRules(scope.scopeType, scope.id, { includeContent: false });
        const folderLinks = new Set(entries.map(rule => rule.id));
        const policies = CONTEXT_POLICY_RULES.flatMap(policy => {
          const rule = predefined.get(policy.id);
          const inherited = inheritedPolicy.has(policy.id);
          const applicable = contextRuleAllowsScope(rule.scope, scope.scopeType);
          const enabled = applicable && (scope.scopeType === "folder" ? folderLinks.has(rule.id) : settings?.[policy.setting] === true);
          if (enabled) inheritedPolicy.add(rule.id);
          if (!applicable && !inherited && !(scope.scopeType === "stream" && policy.setting === RELEASE_WORKFLOW_SETTING)) return [];
          return [{ ...rule, enabled: enabled || inherited, direct: enabled, inherited, locked: inherited || !applicable }];
        });
        return { ...scope, own: this.#ownContextRules(scope.scopeType, scope.id), policies,
          links: entries.filter(rule => !predefined.has(rule.id)) };
      });
      return { target: scopes.at(-1), inherited: scopes.slice(0, -1),
        ...(includeLibrary ? { rules: rules.sharedRules().filter(rule => !predefined.has(rule.id) && contextRuleAllowsScope(rule.scope, scopeType)) } : {}) };
    });
  }

  contextSharedRule(ruleId) {
    const rule = this.#contextRules().sharedRule(safeIdentifier(ruleId, "shared rule id"));
    if (!rule) throw new Error("Правило не найдено.");
    return rule;
  }

  updateContextOwnRules({ scopeType, scopeId, expectedRevision, content } = {}) {
    return this.#transaction(() => {
      const { id } = this.#contextRuleScopes(scopeType, scopeId).at(-1);
      const current = this.#ownContextRules(scopeType, id);
      requireRuleRevision(current, expectedRevision);
      const revision = scopeType === "folder"
        ? this.#contextRules().updateFolderRules(id, current, developerRuleContent(content))
        : this.#updateDeveloperRules(scopeType, id, content).revision;
      return { revision };
    });
  }

  saveContextSharedRule({ ruleId, ...rule } = {}) {
    return this.#transaction(() => {
      const id = safeIdentifier(ruleId, "shared rule id");
      const policy = CONTEXT_POLICY_RULES.find(entry => entry.id === id);
      const direct = policy && !policy.scopeLocked ? ["workspace", "stream"].flatMap(scopeType => {
        const table = scopeType === "workspace" ? "hub_workspaces" : "hub_streams";
        return this.#database.prepare(`
          SELECT id FROM ${table}
          WHERE json_extract(CASE WHEN json_valid(settings_json) THEN settings_json ELSE '{}' END, ?) = 1 ORDER BY id
        `).all(`$.${policy.setting}`).map(row => ({ scopeType, id: row.id }));
      }) : [];
      const result = this.#contextRules().saveSharedRule(id, rule, direct);
      if (result.conflicts) {
        result.conflicts = result.conflicts.map(({ scopeType, id: scopeId }) => this.#contextRuleScopes(scopeType, scopeId)
          .map(({ scopeType: type, id: scope, name }) => ({ scopeType: type, id: scope, name })));
      }
      return result;
    });
  }

  setContextRuleLink({ scopeType, scopeId, ruleId, enabled } = {}) {
    return this.#transaction(() => {
      const { id } = this.#contextRuleScopes(scopeType, scopeId).at(-1);
      const ruleKey = safeIdentifier(ruleId, "shared rule id");
      const rules = this.#contextRules();
      const policy = CONTEXT_POLICY_RULES.find(entry => entry.id === ruleKey);
      if (!policy) return rules.setLink(scopeType, id, ruleKey, enabled);
      const state = this.contextRuleTarget({ scopeType, scopeId: id }).target.policies.find(entry => entry.id === ruleKey);
      if (!state || state.locked || typeof enabled !== "boolean") throw new Error("Состояние правила задано на другом уровне.");
      if (scopeType === "folder") return rules.setLink(scopeType, id, ruleKey, enabled);
      rules.setPolicySetting(scopeType, id, policy.setting, enabled);
      return { ruleId: ruleKey, enabled };
    });
  }

  developerRulesForThread(value) {
    return this.#readContextRules(() => {
      const resolved = this.resolveThread(value);
      return resolved ? this.developerRulesForStream(resolved.streamId) : { workspace: null, stream: null };
    });
  }

  developerRulesForStream(streamId) {
    const id = safeIdentifier(streamId, "stream id");
    return this.#readContextRules(() => this.#effectiveContextRules(id));
  }

  #effectiveContextRules(id) {
    const stream = this.stream(id);
    if (!stream) return { workspace: null, stream: null };
    const workspace = this.#directWorkspace(stream.workspaceId);
    const folder = this.#workspaceFolder(workspace);
    const rules = this.#contextRules();
    const predefined = rules.predefinedRules({ includeContent: true });
    const seen = new Set(predefined.keys());
    const attachedPolicies = new Set();
    const policyText = (scopeType, scopeId, settings, content = "") => {
      const folderLinks = scopeType === "folder"
        ? new Set(rules.linkedRules(scopeType, scopeId, { includeContent: false }).map(rule => rule.id)) : null;
      return [...CONTEXT_POLICY_RULES.flatMap(policy => {
        const rule = predefined.get(policy.id);
        const active = contextRuleAllowsScope(rule.scope, scopeType) && (folderLinks ? folderLinks.has(policy.id) : settings?.[policy.setting] === true);
        if (!active || attachedPolicies.has(policy.id)) return [];
        attachedPolicies.add(policy.id);
        return [rule.content];
      }), content].filter(Boolean).join("\n\n");
    };
    // A rule attached at several layers appears in the most specific layer.
    const contentFor = (scopeType, scopeId, stored, base = stored?.content ?? "") => {
      const linked = [];
      for (const rule of rules.linkedRules(scopeType, scopeId)) {
        if (seen.has(rule.id)) continue;
        seen.add(rule.id);
        linked.push(rule.content);
      }
      const content = [base, ...linked].filter(part => part !== "").join("\n\n");
      return content === (stored?.content ?? "") ? stored : {
        scopeType, scopeId, revision: stored?.revision ?? 0, createdAtMs: stored?.createdAtMs ?? 0, content,
      };
    };
    const rawStream = this.#developerRules("stream", id);
    const rawWorkspace = this.#developerRules("workspace", workspace.id);
    const rawFolder = folder ? rules.folderRules(folder.id) : null;
    const folderBase = folder ? policyText("folder", folder.id, null, rawFolder?.content) : "";
    const workspaceBase = policyText("workspace", workspace.id, workspace.settings, rawWorkspace?.content);
    const streamBase = policyText("stream", id, stream.settings, rawStream?.content);
    const streamRules = contentFor("stream", id, rawStream, streamBase);
    const workspaceRules = contentFor("workspace", workspace.id, rawWorkspace, workspaceBase);
    const folderRules = folder ? contentFor("folder", folder.id, rawFolder, folderBase) : null;
    return { workspace: workspaceRules, stream: streamRules, ...(folderRules ? { folder: folderRules } : {}) };
  }

  #developerRules(scopeType, scopeId) {
    const scope = developerRuleScope(scopeType);
    const id = safeIdentifier(scopeId, `${scope} id`);
    return developerRuleFromRow(this.#database.prepare(`
      SELECT scope_type, scope_id, revision, content, created_at_ms
      FROM hub_developer_rule_revisions
      WHERE scope_type = ? AND scope_id = ?
      ORDER BY revision DESC
      LIMIT 1
    `).get(scope, id));
  }

  #latestDeveloperRules() {
    return new Map(this.#database.prepare(`
      WITH latest AS (
        SELECT scope_type, scope_id, MAX(revision) AS revision
        FROM hub_developer_rule_revisions
        GROUP BY scope_type, scope_id
      )
      SELECT rules.scope_type, rules.scope_id, rules.revision, rules.content, rules.created_at_ms
      FROM hub_developer_rule_revisions AS rules
      INNER JOIN latest
        ON latest.scope_type = rules.scope_type
        AND latest.scope_id = rules.scope_id
        AND latest.revision = rules.revision
    `).all().map((row) => [
      `${row.scope_type}\0${row.scope_id}`,
      developerRuleFromRow(row),
    ]));
  }

  #updateWorkspaceDeveloperRules(workspaceId, content) {
    return this.#updateDeveloperRules("workspace", workspaceId, content);
  }

  #updateDeveloperRules(scopeType, scopeId, content) {
    const scope = developerRuleScope(scopeType);
    const id = safeIdentifier(scopeId, `${scope} id`);
    const value = developerRuleContent(content);
    const current = this.#developerRules(scope, id);
    if (current?.content === value) return current;
    const revision = (current?.revision ?? 0) + 1;
    this.#database.prepare(`
      INSERT INTO hub_developer_rule_revisions
        (scope_type, scope_id, revision, content, created_at_ms)
      VALUES (?, ?, ?, ?, ?)
    `).run(scope, id, revision, value, this.#nowMs());
    return this.#developerRules(scope, id);
  }

  moveStream(streamId, workspaceId) {
    const id = safeIdentifier(streamId, "stream id");
    const targetWorkspaceId = safeIdentifier(workspaceId, "workspace id");
    const stream = this.stream(id);
    if (!stream) throw new Error(`stream not found: ${id}`);
    if (this.workspace(stream.workspaceId)?.archivedAtMs != null) {
      throw new Error("archived workspace Streams cannot be moved");
    }
    const targetWorkspace = this.workspace(targetWorkspaceId);
    if (!targetWorkspace) throw new Error(`workspace not found: ${targetWorkspaceId}`);
    if (targetWorkspace.archivedAtMs != null) throw new Error("archived workspace cannot accept Streams");
    if (stream.workspaceId === targetWorkspaceId) return stream;
    const ordinal = Number(this.#database.prepare(`
      SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal FROM hub_streams WHERE workspace_id = ?
    `).get(targetWorkspaceId)?.ordinal ?? 1);
    this.#database.prepare(`
      UPDATE hub_streams
      SET workspace_id = ?, ordinal = ?, updated_at_ms = ? WHERE id = ?
    `).run(targetWorkspaceId, ordinal, this.#nowMs(), id);
    this.#compactOrdinals(stream.workspaceId);
    this.#removeEmptyWorkspace(stream.workspaceId);
    return this.stream(id);
  }

  moveStreamOrdered({ streamId, workspaceId, beforeStreamId = undefined } = {}) {
    return this.#transaction(() => {
      const moved = this.moveStream(streamId, workspaceId);
      return beforeStreamId === undefined ? moved : this.reorderStream(streamId, beforeStreamId);
    });
  }

  moveStreamToStart(streamId) {
    const id = safeIdentifier(streamId, "stream id");
    const stream = this.stream(id);
    if (!stream) throw new Error(`stream not found: ${id}`);
    if (stream.ordinal === 1) return stream;
    this.#compactOrdinals(stream.workspaceId, id);
    return this.stream(id);
  }

  reorderStream(streamId, beforeStreamId = null) {
    const id = safeIdentifier(streamId, "stream id");
    const stream = this.stream(id);
    if (!stream) throw new Error(`stream not found: ${id}`);
    const beforeId = beforeStreamId == null
      ? null
      : safeIdentifier(beforeStreamId, "before stream id");
    if (beforeId === id) return stream;
    const rows = this.#database.prepare(`
      SELECT id FROM hub_streams WHERE workspace_id = ?
      ORDER BY ordinal, created_at_ms, id
    `).all(stream.workspaceId);
    const ordered = rows.filter((row) => row.id !== id);
    const insertAt = beforeId == null
      ? ordered.length
      : ordered.findIndex((row) => row.id === beforeId);
    if (insertAt < 0) throw new Error(`before stream not found in workspace: ${beforeId}`);
    ordered.splice(insertAt, 0, { id });
    if (ordered.every((row, index) => row.id === rows[index]?.id)) return stream;
    this.#writeStreamOrdinals(ordered);
    return this.stream(id);
  }

  #removeEmptyWorkspace(workspaceId) {
    const workspace = this.workspace(workspaceId);
    if (!workspace || workspace.kind === "system") return;
    const count = Number(this.#database.prepare(
      "SELECT COUNT(*) AS count FROM hub_streams WHERE workspace_id = ?",
    ).get(workspace.id)?.count ?? 0);
    if (count === 0) this.#database.prepare("DELETE FROM hub_workspaces WHERE id = ?").run(workspace.id);
  }

  #compactOrdinals(workspaceId, firstStreamId = null) {
    const rows = this.#database.prepare(`
      SELECT id FROM hub_streams WHERE workspace_id = ?
      ORDER BY ordinal, created_at_ms, id
    `).all(workspaceId);
    if (firstStreamId) {
      rows.sort((left, right) => Number(right.id === firstStreamId) - Number(left.id === firstStreamId));
    }
    this.#writeStreamOrdinals(rows);
  }

  #writeStreamOrdinals(rows) {
    const temporaryBase = 1_000_000;
    const update = this.#database.prepare(
      "UPDATE hub_streams SET ordinal = ?, updated_at_ms = ? WHERE id = ?",
    );
    const nowMs = this.#nowMs();
    rows.forEach((row, index) => update.run(temporaryBase + index, nowMs, row.id));
    rows.forEach((row, index) => update.run(index + 1, nowMs, row.id));
  }

  bindThread({ provider, threadId, streamId, projectRoot = "", source = "discovered", position = null,
    rotationSourceThreadId = null, rotationCompactionId = null } = {}) {
    return this.#transaction(() => this.#bindThread({ provider, threadId, streamId, projectRoot, source, position,
      rotationSourceThreadId, rotationCompactionId }));
  }

  #threadHighWater(streamId) {
    const key = this.#threadHighWaterKey(streamId);
    const stored = this.meta(key);
    const observed = Number(this.#database.prepare(
      "SELECT COALESCE(MAX(position), 0) AS value FROM hub_threads WHERE stream_id = ?",
    ).get(streamId)?.value ?? 0);
    const value = stored === null ? observed : Number(stored);
    if (!Number.isSafeInteger(value) || value < observed || value < 0) throw new Error("invalid Thread high-water");
    this.setMeta(key, value);
    return value;
  }

  #allocateThreadPosition(streamId, position) {
    const highWater = this.#threadHighWater(streamId);
    const next = position == null ? highWater + 1 : Number(position);
    if (!Number.isSafeInteger(next) || next <= 0) throw new Error("invalid thread position");
    this.setMeta(this.#threadHighWaterKey(streamId), Math.max(highWater, next));
    return next;
  }

  #threadNamingKey(reference) {
    return `thread-naming-v1:${createHash("sha256").update(providerThreadKey(reference)).digest("hex")}`;
  }

  #threadHighWaterKey(streamId) {
    return `thread-position-high-water:${createHash("sha256").update(streamId).digest("hex")}`;
  }

  #supersedeThreadNaming(reference) {
    const intent = this.threadNaming(reference);
    if (intent?.status === "pending") this.setMeta(this.#threadNamingKey(reference), JSON.stringify({
      ...intent, status: "superseded",
    }));
  }

  threadNaming(reference) {
    const raw = this.meta(this.#threadNamingKey(reference));
    if (raw === null) return null; // Legacy/discovered Threads are never automatically renamed.
    const intent = JSON.parse(raw);
    if (intent?.version !== 1 || !["pending", "complete", "superseded"].includes(intent.status)
      || !Number.isSafeInteger(intent.position) || intent.position < 1
      || typeof intent.title !== "string" || !intent.title || intent.title.length > 80) {
      throw new Error("invalid Thread naming intent");
    }
    return intent;
  }

  confirmedCodexRotation(sourceThreadId, compactionId) {
    if (!compactionId) return null;
    const rotation = this.#activeCodexRotation(sourceThreadId);
    return rotation?.intent.rotationCompactionId === compactionId ? rotation.target : null;
  }

  codexRotationTarget({ provider, streamId, threadId: sourceThreadId, createdAt }) {
    if (provider !== "codex" || !streamId || !sourceThreadId) return null;
    const rotation = this.#activeCodexRotation(sourceThreadId);
    if (rotation?.target.streamId !== streamId) return null;
    if (Date.parse(createdAt) > rotation.target.linkedAtMs) return null;
    const { threadId, projectRoot } = rotation.target;
    return { provider, streamId, threadId, projectRoot, sourceThreadId, taskTitle: rotation.intent.title };
  }

  #activeCodexRotation(sourceThreadId) {
    const source = this.thread({ provider: "codex", threadId: sourceThreadId });
    const target = source && this.activeThread(source.streamId);
    if (target?.provider !== "codex" || target.source !== "rebirth") return null;
    const intent = this.threadNaming(target);
    return intent?.streamId === source.streamId && intent.position === target.position
      && intent.status !== "superseded" && intent.rotationSourceThreadId === sourceThreadId
      ? { target, intent } : null;
  }

  completeThreadNaming(reference, title) {
    return this.#transaction(() => {
      const binding = this.thread(reference);
      if (!binding) throw new Error("Thread binding disappeared during naming");
      const intent = this.threadNaming(reference);
      if (!intent || intent.title !== title || intent.streamId !== binding.streamId
        || intent.position !== binding.position || intent.status === "superseded") {
        throw new Error("Thread naming intent changed");
      }
      const completed = { ...intent, status: "complete",
        providerRename: reference.provider === "codex" ? "confirmed" : "unsupported" };
      this.setMeta(this.#threadNamingKey(reference), JSON.stringify(completed));
      return completed;
    });
  }

  #bindThread({ provider, threadId, streamId, projectRoot = "", source = "discovered", position = null,
    rotationSourceThreadId = null, rotationCompactionId = null }) {
    const identity = normalizedThreadIdentity({ provider, threadId });
    const targetStreamId = safeIdentifier(streamId, "stream id");
    if (!this.stream(targetStreamId)) throw new Error(`stream not found: ${targetStreamId}`);
    const existing = this.thread(identity);
    if (existing) {
      if (existing.streamId !== targetStreamId) {
        throw new Error(`thread ${providerThreadKey(identity)} already belongs to another stream`);
      }
      return existing;
    }
    if (source === "rebirth" && rotationCompactionId) {
      const active = this.activeThread(targetStreamId);
      if (active?.provider !== identity.provider || active.threadId !== rotationSourceThreadId) {
        throw new Error("Исходный Thread сменился до завершения ротации");
      }
    }
    const nextPosition = this.#allocateThreadPosition(targetStreamId, position);
    const nowMs = this.#nowMs();
    this.#database.prepare(`
      INSERT INTO hub_threads
        (provider, provider_thread_id, stream_id, position, project_root, source, linked_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      identity.provider,
      identity.threadId,
      targetStreamId,
      nextPosition,
      String(projectRoot ?? "").trim(),
      sourceName(source),
      nowMs,
      nowMs,
    );
    if (["created", "rebirth"].includes(source)) {
      const stream = this.stream(targetStreamId);
      if (rotationSourceThreadId && this.thread({ provider, threadId: rotationSourceThreadId })?.streamId !== targetStreamId) {
        throw new Error("Rotation source does not belong to the bound Stream");
      }
      const title = workspaceProviderThreadTitle(this.workspace(stream.workspaceId), stream, nextPosition);
      this.setMeta(this.#threadNamingKey(identity), JSON.stringify({ version: 1,
        streamId: targetStreamId, position: nextPosition, title, status: "pending",
        providerRename: identity.provider === "codex" ? "pending" : "unsupported",
        rotationSourceThreadId, ...(rotationCompactionId && { rotationCompactionId }) }));
    }
    return this.thread(identity);
  }

  thread(value) {
    const identity = normalizedThreadIdentity(value);
    return threadFromRow(this.#database.prepare(`
      SELECT * FROM hub_threads WHERE provider = ? AND provider_thread_id = ?
    `).get(identity.provider, identity.threadId));
  }

  activeThread(streamId) {
    const id = safeIdentifier(streamId, "stream id");
    return threadFromRow(this.#database.prepare(`
      SELECT * FROM hub_threads WHERE stream_id = ? AND detached_at_ms IS NULL
      ORDER BY position DESC LIMIT 1
    `).get(id));
  }

  #openCodeWorktreeMoveKey(threadId) {
    const identity = normalizedThreadIdentity({ provider: "opencode", threadId });
    return `opencode.worktree-move:${createHash("sha256").update(identity.threadId).digest("hex")}`;
  }

  openCodeWorktreeMove(threadId) {
    return JSON.parse(this.meta(this.#openCodeWorktreeMoveKey(threadId)) ?? "null");
  }

  #openCodeWorktreeMoveBinding(move) {
    const stream = this.stream(move.streamId);
    const workspace = this.workspace(move.workspaceId);
    const current = this.activeThread(move.streamId);
    if (!stream || stream.archivedAtMs != null || stream.workspaceId !== move.workspaceId
        || !workspace || workspace.archivedAtMs != null
        || openCodeRecoveryDirectory(workspace, stream, move.from) !== move.to
        || !current || current.provider !== "opencode" || current.threadId !== move.threadId
        || current.linkedAtMs !== move.linkedAtMs) return null;
    return current;
  }

  ownsOpenCodeWorktreeMoveReservation(move) {
    const saved = this.openCodeWorktreeMove(move.threadId);
    return isDeepStrictEqual(saved, { ...move, state: "reserved" })
      && this.#openCodeWorktreeMoveBinding(move)?.projectRoot === move.from;
  }

  checkpointOpenCodeWorktreeMove(move, state) {
    return this.#transaction(() => {
      const current = this.#openCodeWorktreeMoveBinding(move);
      const saved = this.openCodeWorktreeMove(move.threadId);
      const reserved = { ...move, state: "reserved" };
      if (!["reserved", "confirmed"].includes(state) || !current
          || (saved && !isDeepStrictEqual({ ...saved, state: "reserved" }, reserved))) return false;
      if (saved?.state === "confirmed") return state === "confirmed" && current.projectRoot === move.to;
      if (current.projectRoot !== move.from || (state === "confirmed" && saved?.state !== "reserved")) return false;
      // "reserved" is a one-shot native authorization, including after restart.
      if (state === "reserved" && saved) return false;
      if (state === "confirmed") {
        this.#database.prepare(`
          UPDATE hub_threads SET project_root = ?, updated_at_ms = ?
          WHERE provider = 'opencode' AND provider_thread_id = ? AND stream_id = ?
        `).run(move.to, this.#nowMs(), move.threadId, move.streamId);
        const settings = { ...this.stream(move.streamId).settings };
        if (settings.workingDirectory?.trim() && path.relative(settings.workingDirectory.trim(), move.from) === "") {
          delete settings.workingDirectory;
          this.updateStreamSettings(move.streamId, settings);
        }
      }
      this.setMeta(this.#openCodeWorktreeMoveKey(move.threadId), JSON.stringify({ ...move, state }));
      return true;
    });
  }

  threadsForStream(streamId) {
    const id = safeIdentifier(streamId, "stream id");
    return this.#database.prepare(`
      SELECT * FROM hub_threads WHERE stream_id = ? ORDER BY position
    `).all(id).map(threadFromRow);
  }

  rebindThread(value, { streamId, projectRoot = "", source = "migration", position = null } = {}) {
    return this.#transaction(() => this.#rebindThread(value, { streamId, projectRoot, source, position }));
  }

  commitDashBotThread({ streamId, threadId, projectRoot, expectedThread, expectedStoredThreadId }) {
    return this.#transaction(() => {
      const stream = this.stream(streamId);
      const identity = { provider: "codex", threadId };
      const current = this.thread(identity);
      const stored = String(this.meta(DASHBOT_THREAD_META_KEY) ?? "").trim();
      const changed = () => new Error("DashBot Thread binding changed during classification");
      if (!stream || stream.archivedAtMs != null || this.workspace(stream.workspaceId)?.archivedAtMs != null
          || stored !== expectedStoredThreadId) throw changed();
      if (expectedThread) {
        if (!current || current.streamId !== streamId || current.detachedAtMs != null
            || current.threadId !== expectedThread.threadId || current.position !== expectedThread.position
            || current.linkedAtMs !== expectedThread.linkedAtMs || current.updatedAtMs !== expectedThread.updatedAtMs) {
          throw changed();
        }
      } else {
        if (current || this.activeThread(streamId)?.provider === "codex") throw changed();
        this.#bindThread({ ...identity, streamId, projectRoot, source: "created" });
      }
      this.setMeta(`task_board.dashbot_thread:${threadId}`, threadId);
      if (stored !== threadId) {
        if (stored) this.setMeta(`task_board.dashbot_thread:${stored}`, stored);
        this.setMeta(DASHBOT_THREAD_META_KEY, threadId);
      }
    });
  }

  registerDashBotStream(streamId) {
    return this.#transaction(() => {
      const previous = this.meta(DASHBOT_STREAM_META_KEY);
      for (const id of new Set([previous, streamId].filter(Boolean))) {
        this.setMeta(`task_board.dashbot_stream:${id}`, id);
        for (const thread of this.threadsForStream(id)) {
          if (thread.provider === "codex") this.setMeta(`task_board.dashbot_thread:${thread.threadId}`, thread.threadId);
        }
      }
      if (previous !== streamId) this.setMeta(DASHBOT_STREAM_META_KEY, streamId);
    });
  }

  backgroundVisibility() {
    const records = this.#database.prepare(`
      SELECT key, value FROM hub_workspace_catalog_meta
      WHERE key IN (?, ?) OR key GLOB 'task_board.dashbot_*:*'
    `).all(DASHBOT_STREAM_META_KEY, DASHBOT_THREAD_META_KEY);
    const streams = new Set();
    const threads = new Set();
    for (const { key, value } of records) {
      if (!value) continue;
      if (key === DASHBOT_STREAM_META_KEY || key.startsWith("task_board.dashbot_stream:")) streams.add(value);
      if (key === DASHBOT_THREAD_META_KEY || key.startsWith("task_board.dashbot_thread:")) threads.add(value);
    }
    for (const id of streams) {
      for (const item of this.threadsForStream(id)) {
        if (item.provider === "codex") threads.add(item.threadId);
      }
    }
    return {
      threadIds: [...threads].sort(),
      stream: id => streams.has(id),
      thread: ref => streams.has(ref?.streamId) || (ref?.provider === "codex"
        && (ref.threadSource === DASHBOT_THREAD_SOURCE || threads.has(ref.threadId) || threads.has(ref.taskThreadId))),
    };
  }

  #rebindThread(value, { streamId, projectRoot, source, position }) {
    const identity = normalizedThreadIdentity(value);
    const targetStreamId = safeIdentifier(streamId, "stream id");
    if (!this.stream(targetStreamId)) throw new Error(`stream not found: ${targetStreamId}`);
    const current = this.thread(identity);
    if (!current) return this.#bindThread({
      ...identity, streamId: targetStreamId, projectRoot, source, position,
    });
    if (current.streamId === targetStreamId) return current;
    this.#threadHighWater(current.streamId);
    this.#supersedeThreadNaming(identity);
    const nextPosition = this.#allocateThreadPosition(targetStreamId, position);
    const previousStreamId = current.streamId;
    this.#database.prepare(`
      UPDATE hub_threads
      SET stream_id = ?, position = ?, project_root = ?, source = ?, updated_at_ms = ?
      WHERE provider = ? AND provider_thread_id = ?
    `).run(
      targetStreamId,
      nextPosition,
      String(projectRoot ?? current.projectRoot).trim(),
      sourceName(source),
      this.#nowMs(),
      identity.provider,
      identity.threadId,
    );
    this.#removeEmptyStream(previousStreamId);
    return this.thread(identity);
  }

  resolveThread(value) {
    const identity = normalizedThreadIdentity(value);
    // This point read is used for every distinct journal Thread. Display needs
    // only zero/one versus multiple live Streams, never their complete count.
    const row = this.#database.prepare(`
      SELECT ${THREAD_RESOLUTION_COLUMNS}
      FROM hub_threads t
      JOIN hub_streams s ON s.id = t.stream_id
      JOIN hub_workspaces w ON w.id = s.workspace_id
      WHERE t.provider = ? AND t.provider_thread_id = ?
    `).get(identity.provider, identity.threadId);
    return resolvedThreadFromRow(row);
  }

  // A worker already asks for at most 128 exact references per callback. Read
  // each such group in one fresh statement, without retaining binding authority
  // between calls or enumerating unrelated Workspace/Thread history.
  resolveThreads(values) {
    if (!Array.isArray(values)) throw new TypeError("Thread references must be an array");
    const identities = values.map(normalizedThreadIdentity);
    const resolved = identities.map(() => null);
    for (let offset = 0; offset < identities.length; offset += 128) {
      const batch = identities.slice(offset, offset + 128);
      const rows = this.#database.prepare(`
        WITH requested(slot, provider, thread_id) AS (VALUES ${batch.map(() => "(?, ?, ?)").join(",")})
        SELECT requested.slot AS resolution_slot, ${THREAD_RESOLUTION_COLUMNS}
        FROM requested
        JOIN hub_threads t ON t.provider = requested.provider AND t.provider_thread_id = requested.thread_id
        JOIN hub_streams s ON s.id = t.stream_id
        JOIN hub_workspaces w ON w.id = s.workspace_id
      `).all(...batch.flatMap((identity, index) => [offset + index, identity.provider, identity.threadId]));
      for (const row of rows) resolved[row.resolution_slot] = resolvedThreadFromRow(row);
    }
    return resolved;
  }

  reserveCodexRotationTarget() {
    const reservation = { threadId: null };
    this.#rotationTargets.add(reservation);
    return {
      identify: (threadId) => {
        reservation.threadId = threadId;
        const identity = { provider: "codex", threadId };
        if (this.thread(identity)) {
          throw new Error(`thread ${providerThreadKey(identity)} already belongs to a stream`);
        }
      },
      release: () => this.#rotationTargets.delete(reservation),
    };
  }

  #rotationOwnsDiscovery(identity, entry) {
    if (identity.provider !== "codex") return false;
    // Before the start reply no exact provider ID exists. Defer only new
    // Codex bindings in that window; once known, protect only that ID.
    if ((entry?.threadSource ?? entry?.thread_source) === CODEX_ROTATION_THREAD_SOURCE) return true;
    for (const { threadId } of this.#rotationTargets) {
      if (!threadId || threadId === identity.threadId) return true;
    }
    return false;
  }

  assignUnknownThread(value, { source = "discovered", streamName = null } = {}) {
    const identity = normalizedThreadIdentity(value);
    const existing = this.resolveThread(identity);
    if (existing) return existing;
    return this.#transaction(() => {
      const repeated = this.resolveThread(identity);
      if (repeated) return repeated;
      if (source === "discovered" && this.#rotationOwnsDiscovery(identity, value)) return null;
      const experiments = this.ensureExperiments();
      const stream = this.createStream({ workspaceId: experiments.id, name: streamName });
      this.#bindThread({
        ...identity,
        streamId: stream.id,
        projectRoot: value?.projectRoot,
        source,
      });
      return this.resolveThread(identity);
    });
  }

  assignCatalogEntries(entries, { source = "discovered" } = {}) {
    return this.#transaction(() => {
      const background = this.backgroundVisibility();
      const readBinding = this.#database.prepare(`
        SELECT ${THREAD_RESOLUTION_COLUMNS}, s.archived_at_ms AS stream_archived_at_ms,
          w.archived_at_ms AS workspace_archived_at_ms
        FROM hub_threads t
        JOIN hub_streams s ON s.id = t.stream_id
        JOIN hub_workspaces w ON w.id = s.workspace_id
        WHERE t.provider = ? AND t.provider_thread_id = ?
      `);
      return (Array.isArray(entries) ? entries : []).map((entry) => {
        const identity = normalizedThreadIdentity(entry);
        const row = readBinding.get(identity.provider, identity.threadId);
        if (row?.stream_archived_at_ms != null || row?.workspace_archived_at_ms != null) return null;
        let resolved = resolvedThreadFromRow(row);
        if (background.thread(entry) || (resolved && background.thread(resolved))) {
          // A provider marker alone cannot create a public Stream. Only the
          // classifier's durable binding can put a quiet entry in Other.
          return resolved && background.stream(resolved.streamId)
            ? { ...resolved, ...identity, projectRoot: resolved.thread.projectRoot,
              projectName: entry.projectName, title: "", model: null, updatedAtMs: 0, running: false }
            : null;
        }
        if (!resolved) {
          if (source === "discovered" && this.#rotationOwnsDiscovery(identity, entry)) return null;
          const experiments = this.ensureExperiments();
          // Only an explicit Hub action may create or select a user Workspace.
          // Provider-discovered Threads have no trustworthy placement metadata.
          const stream = this.createStream({ workspaceId: experiments.id });
          this.#bindThread({
            ...identity,
            streamId: stream.id,
            projectRoot: entry.projectRoot,
            source,
          });
          resolved = this.resolveThread(identity);
        }
        return { ...entry, ...resolved };
      }).filter(Boolean);
    });
  }

  moveThreadToNewStream(value, { workspaceId, streamName = null } = {}) {
    const identity = normalizedThreadIdentity(value);
    const current = this.thread(identity);
    if (!current) throw new Error(`thread not found: ${providerThreadKey(identity)}`);
    const targetWorkspaceId = safeIdentifier(workspaceId, "workspace id");
    return this.#transaction(() => {
      this.#threadHighWater(current.streamId);
      this.#supersedeThreadNaming(identity);
      const stream = this.createStream({ workspaceId: targetWorkspaceId, name: streamName });
      const position = this.#allocateThreadPosition(stream.id, null);
      this.#database.prepare(`
        UPDATE hub_threads SET stream_id = ?, position = ?, updated_at_ms = ?
        WHERE provider = ? AND provider_thread_id = ?
      `).run(stream.id, position, this.#nowMs(), identity.provider, identity.threadId);
      this.#removeEmptyStream(current.streamId);
      return this.resolveThread(identity);
    });
  }

  #removeEmptyStream(streamId) {
    const stream = this.stream(streamId);
    if (!stream) return false;
    const count = Number(this.#database.prepare(
      "SELECT COUNT(*) AS count FROM hub_threads WHERE stream_id = ?",
    ).get(streamId)?.count ?? 0);
    if (count) return false;
    this.#database.prepare("DELETE FROM hub_streams WHERE id = ?").run(streamId);
    this.#compactOrdinals(stream.workspaceId);
    return true;
  }

  hierarchy() {
    const background = this.backgroundVisibility();
    const library = this.#contextRules().predefinedRules();
    const contextPolicies = Object.fromEntries(CONTEXT_POLICY_RULES.map(policy => {
      const rule = library.get(policy.id);
      return [policy.setting, { name: rule.name, scope: rule.scope }];
    }));
    const workspaces = this.#database.prepare(`
      SELECT * FROM hub_workspaces WHERE archived_at_ms IS NULL
      ORDER BY CASE WHEN system_key = '${EXPERIMENTS_SYSTEM_KEY}' THEN 1 ELSE 0 END,
        updated_at_ms DESC, name, id
    `).all().map(row => this.#projectWorkspace(workspaceFromRow(row)));
    const streams = this.#database.prepare(`
      SELECT s.* FROM hub_streams s
      JOIN hub_workspaces w ON w.id = s.workspace_id
      WHERE s.archived_at_ms IS NULL AND w.archived_at_ms IS NULL
      ORDER BY workspace_id, ordinal
    `).all();
    const threads = this.#database.prepare(`
      SELECT t.* FROM hub_threads t
      JOIN hub_streams s ON s.id = t.stream_id
      JOIN hub_workspaces w ON w.id = s.workspace_id
      WHERE s.archived_at_ms IS NULL AND w.archived_at_ms IS NULL
      ORDER BY t.stream_id, t.position
    `).all().map(threadFromRow).filter(thread => !background.thread(thread) || background.stream(thread.streamId));
    const developerRules = this.#latestDeveloperRules();
    const streamCount = new Map();
    for (const row of streams) {
      streamCount.set(row.workspace_id, (streamCount.get(row.workspace_id) ?? 0) + 1);
    }
    const threadsByStream = new Map();
    for (const thread of threads) {
      const values = threadsByStream.get(thread.streamId) ?? [];
      values.push(thread);
      threadsByStream.set(thread.streamId, values);
    }
    const streamsByWorkspace = new Map();
    for (const row of streams) {
      const stream = streamFromRow(row, streamCount.get(row.workspace_id) ?? 0);
      const values = streamsByWorkspace.get(stream.workspaceId) ?? [];
      values.push({
        ...stream,
        developerRules: developerRules.get(`stream\0${stream.id}`) ?? null,
        threads: threadsByStream.get(stream.id) ?? [],
      });
      streamsByWorkspace.set(stream.workspaceId, values);
    }
    return workspaces.map((workspace) => ({
      ...workspace,
      contextPolicies,
      developerRules: developerRules.get(`workspace\0${workspace.id}`) ?? null,
      streams: streamsByWorkspace.get(workspace.id) ?? [],
    }));
  }

  meta(key) {
    const name = safeIdentifier(key, "workspace catalog meta key");
    return this.#database.prepare(
      "SELECT value FROM hub_workspace_catalog_meta WHERE key = ?",
    ).get(name)?.value ?? null;
  }

  setMeta(key, value) {
    const name = safeIdentifier(key, "workspace catalog meta key");
    this.#database.prepare(`
      INSERT INTO hub_workspace_catalog_meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(name, String(value));
  }

  deleteMeta(key) {
    const name = safeIdentifier(key, "workspace catalog meta key");
    this.#database.prepare("DELETE FROM hub_workspace_catalog_meta WHERE key = ?").run(name);
  }

  transaction(run) {
    if (typeof run !== "function") throw new TypeError("transaction callback is required");
    return this.#transaction(run);
  }

  close() {
    this.#database?.close();
    this.#database = null;
  }
}
