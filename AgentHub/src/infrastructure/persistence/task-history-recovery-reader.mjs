import { Worker } from "node:worker_threads";
import { observeRuntimeWorkerMemory } from "../../domain/runtime-worker-memory.mjs";

export class TaskHistoryRecoveryReader {
  #worker;
  #pending = new Map();
  #nextId = 0;
  #exited = false;

  constructor(options) {
    const worker = new Worker(new URL("./task-history-recovery-worker.mjs", import.meta.url), { workerData: options });
    this.#worker = worker;
    observeRuntimeWorkerMemory("taskSyncHistory", worker);
    let cause;
    worker.once("error", error => { cause = error; });
    worker.once("exit", code => {
      this.#exited = true;
      const error = Object.assign(new Error(`Task history recovery reader exited (${code})`, { cause }), {
        code: "ERR_TASK_HISTORY_RECOVERY_READER_EXITED",
      });
      for (const { reject } of this.#pending.values()) reject(error);
      this.#pending.clear();
    });
    worker.on("message", ({ id, candidates, error, startedAtMs, finishedAtMs }) => {
      const pending = this.#pending.get(id);
      if (!pending) return;
      this.#pending.delete(id);
      if (!this.#pending.size) worker.unref();
      if (error) pending.reject(Object.assign(new Error(error.message), { code: error.code }));
      else pending.resolve(candidates);
      pending.onTiming?.({ startedAtMs, finishedAtMs, outcome: error ? "failed" : "succeeded" });
    });
    worker.unref();
  }

  get exited() {
    return this.#exited;
  }

  read(references, maximumPayloadBytes, onTiming) {
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, onTiming });
      this.#worker.ref();
      try {
        this.#worker.postMessage({ id, references, maximumPayloadBytes });
      } catch (error) {
        this.#pending.delete(id);
        if (!this.#pending.size) this.#worker.unref();
        reject(error);
      }
    });
  }

  close() {
    return this.#worker.terminate();
  }
}
