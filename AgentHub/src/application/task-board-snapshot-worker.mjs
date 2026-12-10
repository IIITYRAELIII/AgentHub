import { parentPort, workerData } from "node:worker_threads";
import { TaskBoardStore } from "../infrastructure/persistence/task-board-store.mjs";
import { projectTaskBoardCards } from "./task-board-service.mjs";

parentPort.on("message", () => {
  try {
    const startedAt = performance.now();
    const store = new TaskBoardStore({ databaseFile: workerData.databaseFile, readOnly: true });
    let cards;
    try {
      cards = projectTaskBoardCards(store.readCompactCards(), { compactPresentation: true });
    } finally {
      store.close();
    }
    parentPort.postMessage({ result: { cards, workMs: performance.now() - startedAt } });
  } catch (error) {
    parentPort.postMessage({ error: { message: error.message, code: error.code } });
  }
});
