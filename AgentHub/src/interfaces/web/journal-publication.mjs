import { observeRuntimeWorkerMemory } from "../../application/runtime-worker-memory.mjs";
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { BACKGROUND_CHUNK_BYTES, compressJournalJson } from "../../domain/mini-app-sync-payload.mjs";

const CHUNK_BYTES = 1024 * 1024;

export async function compressedJournalChunks(payload, { chunkBytes = CHUNK_BYTES, syncId = null, level = 9 } = {}) {
  const { compressed, measurements } = await compressJournalJson(payload, level);
  const resolvedSyncId = syncId ?? `sync-${createHash("sha256").update(compressed).digest("hex")}`;
  const chunks = [];
  for (let offset = 0; offset < compressed.length; offset += chunkBytes) {
    chunks.push(compressed.subarray(offset, Math.min(offset + chunkBytes, compressed.length)));
  }
  return { syncId: resolvedSyncId, chunks, measurements };
}

// The publisher already serializes sync passes. This worker owns no writer,
// retry, publication receipt or payload cache; only a read-only preparation.
export class JournalPublicationWorker {
  #worker = null;
  #pending = null;
  #sequence = 0;
  #closed = false;

  constructor(databaseFile) { this.databaseFile = databaseFile; }

  prepare(options = {}) {
    if (this.#closed) return Promise.reject(new Error("Journal publication worker is closed"));
    const { background = null, signal } = options;
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.#pending) return this.#pending.promise;
    if (!this.#worker) {
      const worker = new Worker(new URL("./journal-publication-worker.mjs", import.meta.url), {
        workerData: { databaseFile: this.databaseFile },
      });
      observeRuntimeWorkerMemory("journalPublication", worker);
      this.#worker = worker;
      worker.on("message", (message) => {
        if (this.#worker !== worker || message.id !== this.#pending?.id) return;
        const pending = this.#pending;
        this.#pending = null;
        pending.cleanup();
        worker.unref();
        if (message.error) {
          pending.reject(Object.assign(new Error("Journal publication preparation failed", { cause: message.error }),
            { code: message.error.code, encodedInputBytes: message.error.encodedInputBytes }));
          return;
        }
        const { compressed, ...result } = message.result;
        const chunks = [];
        const chunkBytes = pending.background ? BACKGROUND_CHUNK_BYTES : CHUNK_BYTES;
        for (let offset = 0; offset < compressed.length; offset += chunkBytes) {
          chunks.push(Buffer.from(compressed.buffer, compressed.byteOffset + offset,
            Math.min(chunkBytes, compressed.length - offset)));
        }
        pending.resolve({ ...result, chunks });
      });
      const fail = (error) => {
        if (this.#worker !== worker) return;
        this.#worker = null;
        const pending = this.#pending;
        this.#pending = null;
        pending?.cleanup();
        pending?.reject(error);
      };
      worker.on("error", fail);
      worker.on("exit", () => fail(new Error("Journal publication worker exited")));
    }
    this.#worker.ref();
    const id = ++this.#sequence;
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    let timer = null;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    };
    const worker = this.#worker;
    const cancel = async (error) => {
      if (this.#pending?.id !== id) return;
      this.#worker = null;
      cleanup();
      try { await worker.terminate(); } finally {
        this.#pending = null;
        reject(error);
      }
    };
    const abort = () => { void cancel(signal.reason).catch(() => {}); };
    this.#pending = { id, resolve, reject, promise, cleanup, background };
    signal?.addEventListener("abort", abort, { once: true });
    if (background) timer = setTimeout(() => {
      void cancel(Object.assign(new Error("Background capture timed out"), { code: "background_capture_timeout" })).catch(() => {});
    }, 30_000);
    try {
      worker.postMessage({ id, requestedAt: performance.now(), background });
    } catch (error) {
      this.#pending = null;
      cleanup();
      worker.unref();
      reject(error);
    }
    return promise;
  }

  async close() {
    this.#closed = true;
    await this.#pending?.promise.catch(() => {});
    const worker = this.#worker;
    this.#worker = null;
    await worker?.terminate();
  }
}
