import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { readRateLimitHistoryFromDatabase } from "./rate-limit-history.mjs";

const startedAt = workerData.trace ? performance.now() : null;

function timing() {
  if (startedAt === null) return undefined;
  const replyAt = performance.now();
  return { startedAt, replyAt };
}

try {
  const database = new DatabaseSync(workerData.databaseFile, { readOnly: true });
  let result;
  try {
    database.exec("BEGIN");
    result = readRateLimitHistoryFromDatabase(database, workerData.options);
  } finally {
    database.close();
  }
  parentPort.postMessage({ result, timing: timing() });
} catch (error) {
  parentPort.postMessage({
    error: { message: error.message, code: error.code, errcode: error.errcode }, timing: timing(),
  });
}
