import { observeRuntimeWorkerMemory } from "../../application/runtime-worker-memory.mjs";
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { WORK_LOG_IMAGE_BACKFILL_VERSION } from "../../domain/codex-usage-estimate.mjs";
import { Worker } from "node:worker_threads";

function scanRolloutInWorker(workerData, {
  signal,
  WorkerImpl = Worker,
  transferList,
  onReadBytes,
  workerUrl = new URL("./codex-historical-backfill-worker.mjs", import.meta.url),
} = {}) {
  signal?.throwIfAborted();
  const live = workerData.mode === "live";
  return new Promise((resolve, reject) => {
    const worker = new WorkerImpl(workerUrl, {
      workerData, transferList,
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    observeRuntimeWorkerMemory("historicalBackfill", worker);
    const cancel = () => {
      void worker.terminate();
      reject(signal.reason);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    let settled = false;
    worker.once("message", (message) => {
      settled = true;
      if (Number.isSafeInteger(message?.readBytes)) onReadBytes?.(message.readBytes);
      if (message?.ok !== true) {
        reject(new Error(String(message?.error ?? (live ? "Live rollout worker failed" : "Historical rollout worker failed"))));
      } else if (workerData.mode === "pricing" || workerData.mode === "image-backfill") {
        resolve(message.result);
      } else if (!live) {
        resolve({ turns: message.turns ?? [] });
      } else {
        const result = message.result;
        if (!result?.session || !result?.resumeState || !Array.isArray(result.turns)
          || !Array.isArray(result.attachmentCandidates) || !Number.isSafeInteger(result.nextOffset)
          || result.nextOffset < workerData.startOffset) {
          reject(new Error("Live rollout worker returned an invalid scan result"));
        } else {
          resolve(result);
        }
      }
    });
    worker.once("error", (error) => {
      settled = true;
      reject(error);
    });
    worker.once("exit", (code) => {
      signal?.removeEventListener("abort", cancel);
      if (!settled && live) reject(new Error(`Live rollout worker exited with code ${code} without a scan result`));
      else if (!settled && workerData.mode === "image-backfill") reject(new Error("Image backfill worker exited without a scan result"));
      else if (!settled && workerData.mode === "pricing") reject(new Error(`Pricing rollout worker exited with code ${code} without a scan result`));
      else if (!settled && code !== 0) reject(new Error(`Historical rollout worker exited with code ${code}`));
      else if (!settled) resolve({ turns: [] });
    });
  });
}

// A receipt covers only a completed, image-free historical scan. The global migration
// still waits for every missing rollout. New files, appended bytes and replacements
// get a different key. Recent or weak identities always take the full read path.
export function imageBackfillSourceKey(info, threadId, file) {
  if (!info.isFile() || !info.ino || !info.birthtimeNs || !info.ctimeNs || !info.mtimeNs) return "";
  return createHash("sha256").update(JSON.stringify([
    WORK_LOG_IMAGE_BACKFILL_VERSION, threadId, path.resolve(file),
    ...[info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size].map(String),
  ])).digest("hex");
}

export async function scanImageBackfillRollout(threadId, transcriptPath, emptySources, { signal, onReadBytes } = {}) {
  signal?.throwIfAborted();
  const file = await open(transcriptPath, "r");
  try {
    const info = await file.stat({ bigint: true });
    // Some mounted filesystems round timestamps. Do not issue a receipt in the
    // same two-second timestamp interval as a write.
    const latestChange = info.ctimeNs > info.mtimeNs ? info.ctimeNs : info.mtimeNs;
    const key = BigInt(Date.now()) * 1_000_000n - latestChange >= 2_000_000_000n
      ? imageBackfillSourceKey(info, threadId, transcriptPath) : "";
    if (key && emptySources.has(key)) {
      onReadBytes?.(0);
      return { turns: [], emptySource: key, reused: true };
    }
    // Transfer the same open file that established the key, including across path replacement.
    return await scanRolloutInWorker({
      mode: "image-backfill", file, key, transcriptPath, rolloutId: threadId,
    }, { signal, onReadBytes, transferList: [file] });
  } finally {
    await file.close();
  }
}

export function scanPricingUsageInWorker(transcriptPath, threadId, turnIds, recoverUsageIds, { signal, onReadBytes } = {}) {
  return scanRolloutInWorker({ mode: "pricing", transcriptPath, threadId, turnIds, recoverUsageIds }, { signal, onReadBytes });
}

export function scanCodexHistoricalRolloutInWorker(thread, options = {}) {
  const transcriptPath = String(thread?.path ?? "").trim();
  const rolloutId = String(thread?.id ?? "").trim();
  if (!transcriptPath) throw new Error("Codex historical rollout path is required");
  return scanRolloutInWorker({ mode: "historical", transcriptPath, rolloutId }, options);
}

export function scanCodexLiveRolloutInWorker(transcriptPath, {
  startOffset = 0,
  maxBytes,
  resumeState = null,
  ...options
} = {}) {
  const pathname = String(transcriptPath ?? "").trim();
  if (!pathname) throw new Error("Codex live rollout path is required");
  if (!Number.isSafeInteger(startOffset) || startOffset < 0) throw new Error("Codex live rollout startOffset must be a nonnegative safe integer");
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error("Codex live rollout maxBytes must be a positive safe integer");
  return scanRolloutInWorker({ mode: "live", transcriptPath: pathname, startOffset, maxBytes, resumeState }, options);
}
