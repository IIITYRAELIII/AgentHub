import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { JournalDatabase } from "./journal-database.mjs";
import { readTerminalHistoryReceipt } from "./terminal-history-proof.mjs";

const { databaseFile } = workerData;
const journal = new JournalDatabase(databaseFile, { readOnly: true });
let historyDatabase;

function readHistory(identity) {
  historyDatabase ??= new DatabaseSync(databaseFile, { readOnly: true });
  historyDatabase.exec("BEGIN");
  try {
    const result = readTerminalHistoryReceipt(historyDatabase, identity);
    historyDatabase.exec("COMMIT");
    return result;
  } catch (error) {
    historyDatabase.exec("ROLLBACK");
    throw error;
  }
}

parentPort.on("message", async ({ id, kind, identity }) => {
  try {
    const result = kind === "history" ? readHistory(identity) : await journal.turnProjectionStatus(identity);
    parentPort.postMessage({ id, result });
  } catch (error) {
    const { message, code, errcode } = error;
    parentPort.postMessage({ id, error: { message, code, errcode } });
  }
});
