import { Worker } from "node:worker_threads";
import { observeRuntimeWorkerMemory } from "../../domain/runtime-worker-memory.mjs";

// The store's mutation queue admits one request at a time. A failed
// worker is replaced only once its SQLite connection has exited.
export class TaskSyncHistoryWriter {
  #worker;
  #pending;
  #exit;
  #exited = false;

  constructor(options) {
    const worker = new Worker(new URL("./task-sync-history-worker.mjs", import.meta.url), {
      workerData: options,
    });
    this.#worker = worker;
    observeRuntimeWorkerMemory("taskSyncHistory", worker);
    let cause;
    this.#exit = new Promise((resolve) => {
      worker.once("error", (error) => { cause = error; });
      worker.once("exit", (code) => {
        this.#exited = true;
        const request = this.#takePending();
        request?.reject(Object.assign(new Error(`Task history writer exited before replying (${code})`, { cause }), {
          code: "ERR_TASK_HISTORY_WRITER_EXITED",
        }));
        resolve();
      });
    });
    worker.on("message", (reply) => {
      const request = this.#takePending();
      if (!request) return;
      if (reply.error) {
        const { message, ...details } = reply.error;
        request.reject(Object.assign(new Error(message), details));
      } else {
        request.resolve(reply.value);
      }
    });
    worker.unref();
  }

  get exited() {
    return this.#exited;
  }

  #takePending() {
    const pending = this.#pending;
    this.#pending = null;
    this.#worker.unref();
    return pending;
  }

  write(payload) {
    if (this.#pending || this.#exited) throw new Error("Task history writer is unavailable");
    return new Promise((resolve, reject) => {
      this.#pending = { resolve, reject };
      this.#worker.ref();
      try {
        this.#worker.postMessage(payload);
      } catch (error) {
        this.#takePending();
        reject(error);
      }
    });
  }

  async close() {
    if (!this.#exited) {
      this.#worker.ref();
      this.#worker.postMessage(null);
    }
    await this.#exit;
  }
}
