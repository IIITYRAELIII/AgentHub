import { Worker } from "node:worker_threads";

export function captureBackgroundUpload(workerData, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../../runtime/mini-app-sync-worker.mjs", import.meta.url), { workerData });
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      void worker.terminate().then(() => error ? reject(error) : resolve(value));
    };
    const abort = () => finish(signal.reason ?? new Error("Aborted"));
    const timer = setTimeout(() => finish(Object.assign(new Error("Background capture timed out"), {
      code: "background_capture_timeout",
    })), 30_000);
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("message", ({ result, error }) => error
      ? finish(Object.assign(new Error(error.code), error)) : finish(null, result));
    worker.once("error", (error) => finish(error));
    worker.once("exit", (code) => { if (!settled) finish(new Error(`Background capture exited ${code}`)); });
  });
}
