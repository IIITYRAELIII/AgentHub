import { parentPort, threadId, workerData } from "node:worker_threads";
import { prepareJournalUpload } from "../../domain/mini-app-sync-payload.mjs";
import { JournalDatabase } from "../../infrastructure/persistence/journal-database.mjs";
import { compressedJournalChunks } from "./journal-publication.mjs";

const journal = new JournalDatabase(workerData.databaseFile, { readOnly: true });
parentPort.on("message", async ({ id, requestedAt, background }) => {
  const startedAt = performance.now();
  try {
    const payload = await journal.snapshot();
    if (!payload) throw new Error("Journal snapshot is unavailable");
    const readFinishedAt = performance.now();
    // The wire protocol binds its ID to these compressed bytes. A lower gzip
    // level produces a new valid sync ID, never different bytes under an old ID.
    const prepared = background
      ? await prepareJournalUpload(payload, background.baseline, background.pendingIdentity, background.expectedIdentity, background.legacy, background.baseSyncId)
      : await compressedJournalChunks(payload, { level: 1 });
    const { chunks, measurements, ...upload } = prepared;
    const compressed = new Uint8Array(chunks.reduce((bytes, chunk) => bytes + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      compressed.set(chunk, offset);
      offset += chunk.length;
    }
    parentPort.postMessage({ id, result: {
      version: payload.version, updatedAt: payload.updatedAt, ...upload, compressed, revision: payload.revision, sourceUpdatedAt: payload.updatedAt,
      measurements: {
        ...measurements,
        queueWaitMs: startedAt - requestedAt,
        snapshotReadMs: readFinishedAt - startedAt,
        encodeCompressMs: performance.now() - readFinishedAt,
        durationMs: performance.now() - startedAt, workerThreadId: threadId,
        compressedBytes: compressed.length,
      },
    } }, [compressed.buffer]);
  } catch (error) {
    parentPort.postMessage({ id, error: { code: error?.code ?? "JOURNAL_PUBLICATION_FAILED", encodedInputBytes: error.encodedInputBytes } });
  }
});
