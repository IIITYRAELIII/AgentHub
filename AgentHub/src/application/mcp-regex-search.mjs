import { Worker } from "node:worker_threads";

export async function runMcpRegexSearch(kind, databaseFile, options, { signal, readTiming } = {}) {
  signal?.throwIfAborted();
  const started = performance.now();
  const worker = new Worker(new URL("./mcp-regex-search-worker.mjs", import.meta.url), {
    workerData: { kind, databaseFile, options },
  });
  const lifetime = new AbortController();
  let termination;
  const stop = () => termination ??= worker.terminate();
  try {
    const reply = await new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => reject(signal?.reason ?? new Error("MCP regex search worker exited without a result")));
      signal?.addEventListener("abort", () => {
        // Exit only after the read connection has been retired.
        void stop().catch(reject);
      }, { once: true, signal: lifetime.signal });
    });
    signal?.throwIfAborted();
    if (reply.error) throw new Error(reply.error);
    if (readTiming) readTiming.regexQueryMs = reply.queryMs;
    return reply.result;
  } finally {
    lifetime.abort();
    await stop();
    if (readTiming) readTiming.regexWorkerMs = performance.now() - started;
  }
}
