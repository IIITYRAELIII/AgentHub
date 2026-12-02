import { parentPort, workerData } from "node:worker_threads";
import { LocalTaskSyncStore } from "./task-sync-store.mjs";

LocalTaskSyncStore.serveHistoryWriter(parentPort, workerData);
