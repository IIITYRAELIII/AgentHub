import { parentPort, workerData } from "node:worker_threads";

import { openRuntimeDatabase } from "./runtime-state-store.mjs";
import { AsyncSqliteMutationQueue } from "./async-sqlite-mutation-queue.mjs";

const RETRY_TIMEOUT_MS = 5_000;
const mutations = new AsyncSqliteMutationQueue();
const database = openRuntimeDatabase(workerData.dataDir);
database.exec("PRAGMA busy_timeout = 0;");

const readDataVersion = database.prepare("PRAGMA data_version");
const writeSnapshot = database.prepare(`
  INSERT INTO runtime_state (key, value_json, updated_at)
  VALUES ('main', ?, ?)
  ON CONFLICT(key) DO UPDATE SET
    value_json = excluded.value_json,
    updated_at = excluded.updated_at
`);
let committedSnapshot;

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

async function saveState(content, timing) {
  const result = await mutations.run(() => inTransaction(() => {
    // Read under the writer lock so a save from another SQLite connection,
    // including an older runtime, invalidates the last successful commit.
    const dataVersion = readDataVersion.get().data_version;
    if (committedSnapshot?.dataVersion === dataVersion && committedSnapshot.content === content) {
      return { dataVersion, written: false };
    }
    writeSnapshot.run(content, new Date().toISOString());
    return { dataVersion, written: true };
  }), {
    timeoutMs: RETRY_TIMEOUT_MS,
    ...(timing ? { onTiming: ({ queueWaitMs, persistenceMs, contentionWaitMs, attempts }) => {
      Object.assign(timing, { sqliteQueueMs: queueWaitMs, sqliteWorkMs: persistenceMs,
        sqliteContentionMs: contentionWaitMs, sqliteAttempts: attempts });
    } } : {}),
  });
  committedSnapshot = { content, dataVersion: result.dataVersion };
  if (timing) timing.writtenCodeUnits = result.written ? content.length : 0;
}

async function handle(message, timing) {
  if (message.type === "save-state") return saveState(message.payload.content, timing);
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
