import { parentPort, workerData } from "node:worker_threads";
import { pageReadyAnswers, projectReadyAnswers, summarizeReadyAnswers } from "../../application/ready-answer-projection.mjs";
import { TaskReadStateStore, taskHasUnreadAnswer } from "./task-read-state-store.mjs";
import { WorkspaceCatalogStore } from "./workspace-catalog-store.mjs";
import { openRuntimeDatabase } from "./runtime-state-store.mjs";
import { readReadyAnswerRecoveryPage } from "./ready-answer-recovery-page.mjs";

const { catalogDatabaseFile, dataDir, kind } = workerData;
const catalog = catalogDatabaseFile ? new WorkspaceCatalogStore({ databaseFile: catalogDatabaseFile, readOnly: true }) : null;
await catalog?.load();
const lookupInterstreamOrigin = catalog ? id => catalog.interstreamOriginForClientMessage(id) : undefined;
const recoveryDatabase = kind === "recovery" ? openRuntimeDatabase(dataDir, { readOnly: true, readTimeoutMs: 5_000 }) : null;
const store = recoveryDatabase ? null : TaskReadStateStore.openSnapshotReadOnly({ dataDir, lookupInterstreamOrigin });

parentPort.on("message", ({ id, accountId, sources, recoveryPage, answerView, answerPage }) => {
  const startedAt = performance.now();
  try {
    let result;
    if (recoveryDatabase) {
      recoveryDatabase.exec("BEGIN");
      try {
        result = { page: readReadyAnswerRecoveryPage(recoveryDatabase, recoveryPage, lookupInterstreamOrigin) };
      } finally {
        recoveryDatabase.exec("ROLLBACK");
      }
    } else {
      result = { answers: store.withReadSnapshot(() => sources.map(source => {
        const compactPage = answerPage && projectReadyAnswers(store, accountId, source, taskHasUnreadAnswer,
          (provider, threadId, cursor) => store.compactReadyAnswers(provider, threadId, cursor, answerPage.limit, answerPage));
        const projection = compactPage ?? projectReadyAnswers(store, accountId, source, taskHasUnreadAnswer);
        if (answerPage) return pageReadyAnswers(projection, answerPage);
        return answerView === "summary" ? summarizeReadyAnswers(projection) : projection;
      })) };
    }
    parentPort.postMessage({ id, result: { ...result, workMs: performance.now() - startedAt } });
  } catch (error) {
    parentPort.postMessage({ id, error: { message: error.message, code: error.code } });
  }
});
