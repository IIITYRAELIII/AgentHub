import { parentPort, workerData } from "node:worker_threads";
import { projectReadyAnswers } from "../../application/ready-answer-projection.mjs";
import { TaskReadStateStore, taskHasUnreadAnswer } from "./task-read-state-store.mjs";
import { WorkspaceCatalogStore } from "./workspace-catalog-store.mjs";

const catalog = new WorkspaceCatalogStore({ databaseFile: workerData.catalogDatabaseFile, readOnly: true });
await catalog.load();
const store = TaskReadStateStore.openSnapshotReadOnly({
  dataDir: workerData.dataDir,
  lookupInterstreamOrigin: id => catalog.interstreamOriginForClientMessage(id),
});

parentPort.on("message", ({ id, accountId, sources }) => {
  const startedAt = performance.now();
  try {
    const answers = store.withReadSnapshot(() => sources.map(source => (
      projectReadyAnswers(store, accountId, source, taskHasUnreadAnswer)
    )));
    parentPort.postMessage({ id, result: { answers, workMs: performance.now() - startedAt } });
  } catch (error) {
    parentPort.postMessage({ id, error: { message: error.message, code: error.code } });
  }
});
