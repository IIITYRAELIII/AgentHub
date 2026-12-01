import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { readRateLimitHistoryFromDatabase } from "./rate-limit-history.mjs";

try {
  const database = new DatabaseSync(workerData.databaseFile, { readOnly: true });
  let result;
  try {
    database.exec("BEGIN");
    result = readRateLimitHistoryFromDatabase(database, workerData.options);
  } finally {
    database.close();
  }
  parentPort.postMessage({ result });
} catch (error) {
  parentPort.postMessage({
    error: { message: error.message, code: error.code, errcode: error.errcode },
  });
}
