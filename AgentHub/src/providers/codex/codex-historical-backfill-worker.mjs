import { parentPort, workerData } from "node:worker_threads";

import { scanCodexHistoricalRollout, scanCodexTurnPricingMetadata } from "./codex-turn-usage.mjs";
import { imageBackfillSourceKey } from "./codex-historical-backfill.mjs";
import { uuidV7TimestampMs } from "./codex-subagent-accounting.mjs";

let readBytes;
let imageInput;
try {
  if (workerData.mode === "pricing") {
    const result = await scanCodexTurnPricingMetadata(workerData.transcriptPath, workerData.turnIds, {
      ...workerData, onReadBytes: value => { readBytes = value; },
    });
    parentPort.postMessage({ ok: true, result, readBytes });
  } else if (workerData.mode === "live") {
    const { startOffset, maxBytes, resumeState } = workerData;
    const result = await scanCodexHistoricalRollout(workerData.transcriptPath, { startOffset, maxBytes, resumeState });
    parentPort.postMessage({ ok: true, result });
  } else {
    const rolloutCreatedAt = uuidV7TimestampMs(workerData.rolloutId);
    const file = workerData.file;
    const result = await scanCodexHistoricalRollout(workerData.transcriptPath, file ? {
      createReadStreamImpl: (_path, options) => {
        imageInput = file.createReadStream({ ...options, autoClose: false });
        return imageInput;
      },
    } : {});
    const turns = result.turns.flatMap((turn) => {
      if (turn.compactionOnly === true && turn.reported !== true) return [];
      const createdAt = uuidV7TimestampMs(turn.turnId);
      if (rolloutCreatedAt > 0 && createdAt > 0 && createdAt < rolloutCreatedAt) return [];
      const {
        patches: _patches,
        imageGenerationCalls: _imageGenerationCalls,
        started: _started,
        ...portable
      } = turn;
      return [portable];
    });
    if (file) {
      const info = await file.stat({ bigint: true });
      const complete = BigInt(result.nextOffset) === info.size && BigInt(imageInput.bytesRead) === info.size;
      const stillMatches = workerData.key && workerData.key === imageBackfillSourceKey(info, workerData.rolloutId, workerData.transcriptPath);
      const images = turns.filter(turn => turn.imageGenerationCount > 0)
        .map(({ turnId, imageGenerationCount, estimatedCredits, estimateKind }) =>
          ({ turnId, imageGenerationCount, estimatedCredits, estimateKind }));
      const emptySource = complete && stillMatches && images.length === 0 ? workerData.key : "";
      parentPort.postMessage({ ok: true, readBytes: imageInput.bytesRead,
        result: { turns: images, emptySource, reused: false } });
    } else {
      parentPort.postMessage({ ok: true, turns });
    }
  }
} catch (error) {
  parentPort.postMessage({
    ok: false, readBytes: imageInput?.bytesRead ?? readBytes,
    error: String(error?.stack ?? error?.message ?? error),
  });
} finally {
  imageInput?.destroy();
  await workerData.file?.close();
}
