import { Worker } from "node:worker_threads";

export async function withBackupDiscoveryReader({ dataDir, trace, commandId }, discover) {
  const started = performance.now();
  const worker = new Worker(new URL("./backup-discovery-worker.mjs", import.meta.url), {
    workerData: { dataDir },
    execArgv: [],
  });
  let pending, unavailable;
  let pages = 0, workerReadMs = 0, workerWaitMs = 0, outcome = "failed";
  const fail = error => {
    unavailable = error;
    pending?.reject(error);
  };
  worker.once("error", fail);
  worker.once("exit", code => {
    if (!unavailable) fail(new Error(`Backup discovery worker exited (${code})`));
  });
  worker.on("message", response => pending?.resolve(response));

  // The inventory drives both cursors serially, with one page in flight.
  const read = async (installerEvidence, options) => {
    if (unavailable) throw unavailable;
    const sent = performance.now();
    pages++;
    let readMs = 0;
    try {
      const reply = await new Promise((resolve, reject) => {
        pending = { resolve, reject };
        worker.postMessage({ installerEvidence, options });
      });
      readMs = reply.readMs;
      if (reply.error) throw Object.assign(new Error(reply.error.message), reply.error);
      return reply.page;
    } finally {
      pending = null;
      workerReadMs += readMs;
      workerWaitMs += Math.max(0, performance.now() - sent - readMs);
    }
  };

  try {
    const rows = await discover({
      listPackageBackupOriginsReadonly: options => read(false, options),
      listInstallerStorageEvidenceReadonly: options => read(true, options),
    });
    outcome = "succeeded";
    return rows;
  } finally {
    await worker.terminate();
    try {
      trace?.recordBestEffort({ commandId, stage: "storage-update-backup-discovery", transport: "server-runtime",
        outcome, observedAtMs: Date.now(), monotonicDurationMs: performance.now() - started,
        metadata: { pages, workerReadMs, workerWaitMs } })?.catch?.(() => {});
    } catch { /* Diagnostics do not own the original pass. */ }
  }
}
