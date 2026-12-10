import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { parentPort } from "node:worker_threads";

const input = new PassThrough();
const lines = createInterface({ input, crlfDelay: Infinity });
// Match the transport's bounded late-response diagnostic window. A legacy
// server can ignore excludeTurns even if the caller never needs the history.
const metadataResumes = new Set();
const METADATA_RESUME_WINDOW = 64;
let batch = [];
let activeSince = performance.now();
let framingMs = 0;
let lastReceivedAt;

lines.on("line", (line) => {
  const start = performance.now();
  const assemblyMs = framingMs + start - activeSince;
  const wireBytes = Buffer.byteLength(line, "utf8");
  const parseStart = performance.now();
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    // Parser errors can include the provider line. Report only its size.
  }
  const parsedAt = performance.now();
  const valid = Boolean(message && typeof message === "object" && !Array.isArray(message));
  if (valid && (message.result !== undefined || message.error !== undefined)
    && metadataResumes.delete(message.id) && Array.isArray(message.result?.thread?.turns)) {
    message.result.thread.turns = [];
  }
  batch.push({
    message: valid ? message : null,
    wireBytes,
    assemblyMs,
    measureBytesMs: parseStart - start,
    parseMs: parsedAt - parseStart,
  });
  framingMs = 0;
  activeSince = performance.now();
});

function sendBatch(chunkBytes, ended = false) {
  parentPort.postMessage({ chunkBytes, ended, batch, sentAt: performance.now(), receivedAt: lastReceivedAt });
  batch = [];
}

parentPort.on("message", ({ chunk, end, receivedAt, metadataResumeId, forgetResumeId }) => {
  if (metadataResumeId !== undefined) {
    metadataResumes.add(metadataResumeId);
    if (metadataResumes.size > METADATA_RESUME_WINDOW) {
      metadataResumes.delete(metadataResumes.values().next().value);
    }
    return;
  }
  if (forgetResumeId !== undefined) {
    metadataResumes.delete(forgetResumeId);
    return;
  }
  activeSince = performance.now();
  if (end) {
    lines.once("close", () => sendBatch(0, true));
    input.end();
    return;
  }
  lastReceivedAt = receivedAt;
  input.write(Buffer.from(chunk));
  framingMs += performance.now() - activeSince;
  sendBatch(chunk.byteLength);
});
