import { parentPort, workerData } from "node:worker_threads";

import { migrateRuntimeStateForFullWrite, openRuntimeDatabase, TASK_SELECTION_STATE_KEY } from "./runtime-state-store.mjs";
import { AsyncSqliteMutationQueue } from "./async-sqlite-mutation-queue.mjs";

const RETRY_TIMEOUT_MS = 5_000;
const LARGE_SNAPSHOT_MIN_CODE_UNITS = 1_048_576;
const SNAPSHOT_SIZE_INCREMENT_BYTES = 65_536;
const mutations = new AsyncSqliteMutationQueue();
const database = openRuntimeDatabase(workerData.dataDir);
// Keep a multi-megabyte snapshot in this writer's private page cache between
// saves. SQLite still invalidates pages when another connection commits.
database.exec("PRAGMA busy_timeout = 0; PRAGMA cache_size = -10240;");

const readDataVersion = database.prepare("PRAGMA data_version");
const writeSnapshot = database.prepare(`
  INSERT INTO runtime_state (key, value_json, updated_at)
  VALUES ('main', ?, ?)
  ON CONFLICT(key) DO UPDATE SET
    value_json = excluded.value_json,
    updated_at = excluded.updated_at
`);
const writeTaskSelection = database.prepare(`
  INSERT INTO runtime_state (key, value_json, updated_at)
  VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
`);
const deleteTaskSelection = database.prepare("DELETE FROM runtime_state WHERE key = ?");
const clearCodexAuditIdentities = database.prepare("DELETE FROM runtime_codex_audit_identity_batches");
const appendCodexAuditIdentities = database.prepare(`
  INSERT INTO runtime_codex_audit_identity_batches (identities_json) VALUES (?)
`);
let committedSnapshot;

function snapshotPadding(content) {
  if (typeof content !== "string" || content.length < LARGE_SNAPSHOT_MIN_CODE_UNITS) return 0;
  // Keep the SQLite record the same UTF-8 size across small changes so
  // SQLite can retain identical overflow pages. Trailing spaces are valid
  // JSON for both the current reader and the original installation.
  const remainder = Buffer.byteLength(content) % SNAPSHOT_SIZE_INCREMENT_BYTES;
  return remainder ? SNAPSHOT_SIZE_INCREMENT_BYTES - remainder : 0;
}

function inTransaction(operation) {
  let active = false;
  try {
    database.exec("BEGIN IMMEDIATE;");
    active = true;
    const value = operation();
    database.exec("COMMIT;");
    active = false;
    return value;
  } catch (error) {
    if (active) {
      try {
        database.exec("ROLLBACK;");
      } catch {}
    }
    throw error;
  }
}

async function saveState({ content, codexAuditIdentities }, timing) {
  const matchesPrevious = committedSnapshot !== undefined && committedSnapshot.content === content;
  const padding = matchesPrevious ? committedSnapshot.padding : snapshotPadding(content);
  const result = await mutations.run(() => inTransaction(() => {
    // Read under the writer lock so a save from another SQLite connection,
    // including an older runtime, invalidates the last successful commit.
    const dataVersion = readDataVersion.get().data_version;
    deleteTaskSelection.run(TASK_SELECTION_STATE_KEY);
    // The new IDs and the cursor are one checkpoint. A failed write must
    // leave both at the previous committed position.
    if (codexAuditIdentities?.replace) clearCodexAuditIdentities.run();
    if (codexAuditIdentities?.content) appendCodexAuditIdentities.run(codexAuditIdentities.content);
    if (matchesPrevious && committedSnapshot.dataVersion === dataVersion) {
      return { dataVersion, written: false };
    }
    if (!committedSnapshot) migrateRuntimeStateForFullWrite(database);
    const stored = padding ? content + " ".repeat(padding) : content;
    writeSnapshot.run(stored, new Date().toISOString());
    return { dataVersion, written: true };
  }), {
    timeoutMs: RETRY_TIMEOUT_MS,
    ...(timing ? { onTiming: ({ queueWaitMs, persistenceMs, contentionWaitMs, attempts }) => {
      Object.assign(timing, { sqliteQueueMs: queueWaitMs, sqliteWorkMs: persistenceMs,
        sqliteContentionMs: contentionWaitMs, sqliteAttempts: attempts });
    } } : {}),
  });
  committedSnapshot = { content, padding, dataVersion: result.dataVersion };
  if (timing) {
    timing.writtenCodeUnits = result.written ? content.length + padding : 0;
    timing.sqlitePaddingCodeUnits = result.written ? padding : 0;
    if (codexAuditIdentities) timing.codexAuditIdentityBatchCodeUnits = codexAuditIdentities.content.length;
  }
}

async function handle(message, timing) {
  if (message.type === "save-state") return saveState(message.payload, timing);
  if (message.type === "save-task-selection") {
    return mutations.run(() => {
      writeTaskSelection.run(TASK_SELECTION_STATE_KEY, message.payload.content, new Date().toISOString());
    }, { timeoutMs: RETRY_TIMEOUT_MS, onTiming: timing && (({ persistenceMs, contentionWaitMs, attempts }) => {
      Object.assign(timing, { sqliteWorkMs: persistenceMs, sqliteContentionMs: contentionWaitMs, sqliteAttempts: attempts });
    }) });
  }
  if (message.type === "close") {
    database.close();
    return null;
  }
  throw new Error(`unknown runtime state writer request: ${message.type}`);
}

let queue = Promise.resolve();
parentPort.on("message", (message) => {
  const receivedAt = message.payload.traceTiming ? performance.now() : null;
  queue = queue.then(async () => {
    const timing = receivedAt === null ? null : { receivedAt, workerQueueMs: performance.now() - receivedAt };
    const post = (result) => parentPort.postMessage({
      id: message.id, ...result,
      ...(timing ? { timing: { ...timing, replyAt: performance.now() } } : {}),
    });
    try {
      const value = await handle(message, timing);
      post({ value });
      if (message.type === "close") parentPort.close();
    } catch (error) {
      post({
        error: {
          message: String(error?.message ?? error),
          code: error?.code,
          stack: error?.stack,
        },
      });
      if (message.type === "close") parentPort.close();
    }
  });
});
