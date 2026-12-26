import { Worker } from "node:worker_threads";
import { observeRuntimeWorkerMemory } from "../../domain/runtime-worker-memory.mjs";

export class TerminalProjectionReader {
  #databaseFile;
  #worker;
  #pending = new Map();
  #nextId = 0;
  #closing;

  constructor(databaseFile) {
    this.#databaseFile = databaseFile;
  }

  #open() {
    const worker = new Worker(new URL("./terminal-projection-reader-worker.mjs", import.meta.url), {
      workerData: { databaseFile: this.#databaseFile },
    });
    observeRuntimeWorkerMemory("taskSyncHistory", worker);
    let cause;
    worker.once("error", error => { cause = error; });
    worker.once("exit", code => {
      this.#worker = null;
      const error = Object.assign(new Error(`Terminal projection reader exited (${code})`, { cause }), {
        code: "ERR_TERMINAL_PROJECTION_READER_EXITED",
      });
      for (const request of this.#pending.values()) request.reject(error);
      this.#pending.clear();
    });
    worker.on("message", ({ id, result, error }) => {
      const request = this.#pending.get(id);
      if (!request) return;
      this.#pending.delete(id);
      if (!this.#pending.size) worker.unref();
      if (error) request.reject(Object.assign(new Error(error.message), { code: error.code, errcode: error.errcode }));
      else request.resolve(result);
    });
    return worker;
  }

  async read(kind, { provider, threadId, turnId, terminalRevision, inputFingerprint }) {
    if (this.#closing) throw new Error("Terminal projection reader is closed");
    const worker = this.#worker ??= this.#open();
    const id = ++this.#nextId;
    const request = Promise.withResolvers();
    this.#pending.set(id, request);
    worker.ref();
    try {
      worker.postMessage({ id, kind, identity: { provider, threadId, turnId, terminalRevision, inputFingerprint } });
    } catch (error) {
      this.#pending.delete(id);
      if (!this.#pending.size) worker.unref();
      request.reject(error);
    }
    return request.promise;
  }

  close() {
    return this.#closing ??= this.#worker?.terminate() ?? Promise.resolve();
  }
}
