import { parentPort, workerData } from "node:worker_threads";

import { openRuntimeDatabase } from "./runtime-state-store.mjs";
import { AsyncSqliteMutationQueue } from "./async-sqlite-mutation-queue.mjs";
import { runtimeNotificationSectionPattern } from "./runtime-notification-state-section.mjs";

const RETRY_TIMEOUT_MS = 5_000;
const mutations = new AsyncSqliteMutationQueue();
const database = openRuntimeDatabase(workerData.dataDir);
database.exec("PRAGMA busy_timeout = 0;");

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

function writeNotificationSection(key, section, now) {
  // The key identifies the exact encoded bytes, even after reopening or a
  // different writer's commit. Existence need not read the overflow pages.
  if (key && database.prepare("SELECT 1 FROM runtime_state WHERE key = ?").get(key)) return false;
  const removed = database.prepare("DELETE FROM runtime_state WHERE key GLOB ?").run(runtimeNotificationSectionPattern);
  if (key) database.prepare("INSERT INTO runtime_state VALUES (?, ?, ?)").run(key, section, now);
  return Boolean(key || removed.changes);
}

async function saveState({ content, notificationSection, notificationKey }, timing) {
  const now = new Date().toISOString();
  let notificationSectionWritten = false;
  await mutations.run(() => inTransaction(() => {
    notificationSectionWritten = writeNotificationSection(notificationKey, notificationSection, now);
    database.prepare(`
      INSERT INTO runtime_state (key, value_json, updated_at)
      VALUES ('main', ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
    `).run(content, now);
  }), {
    timeoutMs: RETRY_TIMEOUT_MS,
    ...(timing ? { onTiming: ({ queueWaitMs, persistenceMs, contentionWaitMs, attempts }) => {
      Object.assign(timing, { sqliteQueueMs: queueWaitMs, sqliteWorkMs: persistenceMs,
        sqliteContentionMs: contentionWaitMs, sqliteAttempts: attempts,
        submittedCodeUnits: content.length + (notificationSection?.length ?? 0),
        writtenCodeUnits: content.length + (notificationSectionWritten ? notificationSection?.length ?? 0 : 0),
        notificationSectionWritten });
    } } : {}),
  });
}

async function handle(message, timing) {
  if (message.type === "save-state") return saveState(message.payload, timing);
  if (message.type === "close") {
    database.close();
    return null;
  }
  throw new Error(`unknown runtime state writer request: ${message.type}`);
}

let queue = Promise.resolve();
parentPort.on("message", (message) => {
  const receivedAt = message.type === "save-state" && message.payload.traceTiming ? performance.now() : null;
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
