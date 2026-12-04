import { parentPort, workerData } from "node:worker_threads";
import { encodeBackgroundUpload, prepareJournalUpload } from "../domain/mini-app-sync-payload.mjs";

try {
  const result = workerData.kind === "snapshot"
    ? await encodeBackgroundUpload(workerData.payload, "snapshot")
    : await prepareJournalUpload(workerData.payload, workerData.baseline, workerData.pendingIdentity, workerData.expectedIdentity, workerData.legacy, workerData.baseSyncId);
  parentPort.postMessage({ result });
} catch (error) {
  parentPort.postMessage({ error: { code: error.code ?? "background_capture_failed", encodedInputBytes: error.encodedInputBytes } });
}
