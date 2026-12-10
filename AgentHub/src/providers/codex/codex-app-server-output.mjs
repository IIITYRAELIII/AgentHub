import { Worker } from "node:worker_threads";

// Stop reading the pipe until the worker has consumed outstanding chunks.
// The credit bounds transit buffers independently of the current JSON line.
const MAX_IN_TRANSIT_BYTES = 512 * 1024;

export function createCodexAppServerOutput(stdout, { onFrame, onEnd, onFailure }) {
  const worker = new Worker(new URL("./codex-app-server-output-worker.mjs", import.meta.url));
  let closed = false;
  let ended = false;
  let workerEnded = false;
  let paused = false;
  let outstandingBytes = 0;
  let peakOutstandingBytes = 0;
  let termination;

  const fail = (error) => {
    if (closed) return;
    close();
    onFailure(error);
  };
  const read = (chunk) => {
    const receivedAt = performance.now();
    const buffer = Uint8Array.from(chunk);
    outstandingBytes += buffer.byteLength;
    peakOutstandingBytes = Math.max(peakOutstandingBytes, outstandingBytes);
    if (outstandingBytes >= MAX_IN_TRANSIT_BYTES) {
      stdout.pause();
      paused = true;
    }
    worker.postMessage({ chunk: buffer.buffer, receivedAt }, [buffer.buffer]);
  };
  const end = () => {
    if (closed || ended) return;
    ended = true;
    worker.ref();
    worker.postMessage({ end: true });
  };

  worker.on("message", ({ chunkBytes, ended: EOF, batch, sentAt, receivedAt }) => {
    if (closed) return;
    outstandingBytes -= chunkBytes;
    const deliveryMs = performance.now() - sentAt;
    for (const frame of batch) {
      if (closed) return;
      onFrame(frame, deliveryMs, receivedAt);
    }
    if (paused && !ended && !closed && outstandingBytes < MAX_IN_TRANSIT_BYTES) {
      paused = false;
      stdout.resume();
    }
    if (EOF && !closed) {
      workerEnded = true;
      onEnd();
      worker.unref();
    }
  });
  worker.once("error", fail);
  worker.once("exit", (code) => {
    if (!workerEnded) fail(new Error(`Codex output worker exited (code=${code})`));
  });
  worker.unref();
  stdout.on("error", fail);
  stdout.on("data", read);
  stdout.once("end", end);

  function close() {
    if (!closed) {
      closed = true;
      stdout.off("data", read);
      stdout.off("end", end);
      // Keep the pipe flowing during process-tree shutdown so the child
      // can finish writes even when the worker discarded its response.
      stdout.resume();
      termination = worker.terminate();
    }
    return termination;
  }

  return {
    end,
    close,
    recordMetadataResume: (metadataResumeId) => worker.postMessage({ metadataResumeId }),
    forgetMetadataResume: (forgetResumeId) => worker.postMessage({ forgetResumeId }),
    peakOutstandingBytes: () => peakOutstandingBytes,
  };
}
