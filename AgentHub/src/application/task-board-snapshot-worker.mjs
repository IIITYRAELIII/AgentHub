import { parentPort, workerData } from "node:worker_threads";
import { TaskBoardStore } from "../infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../infrastructure/persistence/workspace-catalog-store.mjs";
import { projectDesktopTaskBoard, projectTaskBoardCards } from "./task-board-service.mjs";

parentPort.on("message", () => {
  try {
    const startedAt = performance.now();
    const store = new TaskBoardStore({ databaseFile: workerData.databaseFile, readOnly: true });
    let board;
    try {
      board = store.readDesktopBoard(database => projectDesktopTaskBoard(
        store,
        () => WorkspaceCatalogStore.readDesktopBoard(workerData.databaseFile, database),
        () => projectTaskBoardCards(store.list({ includeDetails: false, compactPresentation: true }), { compactPresentation: true }),
      ));
    } finally {
      store.close();
    }
    parentPort.postMessage({ result: { board, workMs: performance.now() - startedAt } });
  } catch (error) {
    parentPort.postMessage({ error: { message: error.message, code: error.code } });
  }
});
