import { Worker } from "node:worker_threads";

export function createReadyAnswerSnapshotReader({ dataDir, catalogDatabaseFile, kind }) {
  let worker = null;
  let nextId = 0;
  let closed = false;
  let closing = null;
  const requests = new Map();
  const inFlight = new Map();

  function open() {
    const current = new Worker(new URL("./ready-answer-snapshot-worker.mjs", import.meta.url), {
      workerData: { dataDir, catalogDatabaseFile, kind },
    });
    let failure;
    current.once("error", error => { failure = error; });
    current.once("exit", () => {
      if (worker !== current) return;
      worker = null;
      for (const request of requests.values()) {
        request.reject(failure ?? new Error(closed
          ? "Ready answer reader is closed" : "Ready answer reader exited before replying"));
      }
      requests.clear();
      inFlight.clear();
    });
    current.on("message", ({ id, result, error }) => {
      const request = requests.get(id);
      if (worker !== current || !request) return;
      requests.delete(id);
      inFlight.delete(request.key);
      if (!requests.size) current.unref();
      if (error) request.reject(Object.assign(new Error(error.message), { code: error.code }));
      else request.resolve(result);
    });
    return current;
  }

  return {
    start() {
      if (closed || worker) return;
      worker = open();
      worker.unref();
    },

    assertOpen() {
      if (closed) throw new Error("Ready answer reader is closed");
    },

    read({ accountId, sources, key, recoveryPage }) {
      if (closed) return Promise.reject(new Error("Ready answer reader is closed"));
      if (inFlight.has(key)) return inFlight.get(key);
      worker ??= open();
      worker.ref();
      const id = ++nextId;
      const request = { ...Promise.withResolvers(), key };
      requests.set(id, request);
      inFlight.set(key, request.promise);
      try {
        worker.postMessage({ id, accountId, sources, recoveryPage });
      } catch (error) {
        requests.delete(id);
        inFlight.delete(key);
        if (!requests.size) worker.unref();
        request.reject(error);
      }
      return request.promise;
    },

    close() {
      closed = true;
      closing ??= worker?.terminate() ?? Promise.resolve();
      return closing;
    },
  };
}
