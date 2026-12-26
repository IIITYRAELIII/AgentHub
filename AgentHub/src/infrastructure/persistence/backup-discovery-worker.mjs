import { parentPort, workerData } from "node:worker_threads";
import { MaintenanceOperationStore } from "./maintenance-operation-store.mjs";

const store = new MaintenanceOperationStore({ dataDir: workerData.dataDir });

parentPort.on("message", ({ installerEvidence, options }) => {
  const started = performance.now();
  let page, error;
  try {
    page = installerEvidence ? store.listInstallerStorageEvidenceReadonly(options)
      : store.listPackageBackupOriginsReadonly(options);
  } catch (failure) {
    error = { message: failure.message, code: failure.code, errcode: failure.errcode, errstr: failure.errstr };
  }
  parentPort.postMessage({ page, error, readMs: performance.now() - started });
});
