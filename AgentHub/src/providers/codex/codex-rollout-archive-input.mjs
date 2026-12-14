import { stat } from "node:fs/promises";
import * as zlib from "node:zlib";
import { MAX_MESSAGE_ATTACHMENTS } from "../../domain/attachment-files.mjs";
import { archiveFileGeneration, decodeCompleteArchive } from "./codex-rollout-archive-admission.mjs";
import { codexCompletedUserMessage } from "./codex-rollout-activity.mjs";

const MAX_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_DECODED_BYTES = 64 * 1024 * 1024;
const MAX_HEADER_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const ARCHIVE_TIMEOUT_MS = 5_000;

export async function readArchivedCodexInput(archivePath, { threadId, turnId, clientUserMessageIds }) {
  if (typeof zlib.createZstdDecompress !== "function" || !/\.jsonl\.zst$/iu.test(archivePath)) return [];
  const candidates = new Set(clientUserMessageIds);
  if (!candidates.size || candidates.size > 20) return [];
  const observations = new Map();
  let decodedBytes = 0;
  let headerRead = false;
  let started = false;
  let terminal = false;
  const signal = AbortSignal.timeout(ARCHIVE_TIMEOUT_MS);
  let fragments = [];
  let lineBytes = 0;
  const consumeLine = (line) => {
    if (!headerRead) {
      const meta = JSON.parse(line);
      if (meta?.type !== "session_meta" || (meta.payload?.id ?? meta.payload?.session_id) !== threadId) {
        throw new Error("Codex archived input has a different session");
      }
      headerRead = true;
      return;
    }
    if (!line.includes(turnId) && !line.includes('"session_meta"')) return;
    const { type, payload } = JSON.parse(line);
    if (type === "session_meta") throw new Error("Codex archived input contains multiple sessions");
    if (type !== "event_msg" || payload?.turn_id !== turnId) return;
    if (payload.thread_id && payload.thread_id !== threadId) {
      throw new Error("Codex archived input has a different thread");
    }
    if (payload.type === "task_started") {
      if (started) throw new Error("Codex archived input has ambiguous turn boundaries");
      started = true;
    } else if (payload.type === "task_complete" || payload.type === "turn_aborted") {
      if (!started || terminal) throw new Error("Codex archived input has ambiguous turn boundaries");
      terminal = true;
    } else if (started && payload.type === "item_completed") {
      const clientUserMessageId = payload.item?.client_id;
      if (!candidates.has(clientUserMessageId)) return;
      const message = codexCompletedUserMessage({ type, payload });
      observations.set(clientUserMessageId, terminal || observations.has(clientUserMessageId) ? null : {
        clientUserMessageId,
        attachmentSources: message?.attachmentSources?.slice(0, MAX_MESSAGE_ATTACHMENTS) ?? [],
      });
    }
  };
  try {
    const source = await stat(archivePath, { bigint: true });
    if (!source.isFile() || source.size <= 0n || source.size > BigInt(MAX_COMPRESSED_BYTES)) return [];
    const generation = archiveFileGeneration(source);
    await decodeCompleteArchive(archivePath, async (chunks) => {
      for await (const chunk of chunks) {
        decodedBytes += chunk.length;
        if (decodedBytes > MAX_DECODED_BYTES) throw new Error("Codex archived input exceeds its byte budget");
        for (let start = 0; start < chunk.length;) {
          const newline = chunk.indexOf(10, start);
          const end = newline === -1 ? chunk.length : newline;
          lineBytes += end - start;
          if (lineBytes > (headerRead ? MAX_LINE_BYTES : MAX_HEADER_BYTES)) {
            throw new Error("Codex archived input exceeds its line budget");
          }
          fragments.push(chunk.subarray(start, end));
          if (newline === -1) break;
          consumeLine(Buffer.concat(fragments, lineBytes).toString("utf8"));
          fragments = [];
          lineBytes = 0;
          start = newline + 1;
        }
      }
    }, signal, MAX_COMPRESSED_BYTES);
    if (lineBytes) consumeLine(Buffer.concat(fragments, lineBytes).toString("utf8"));
    if (!headerRead || !terminal || generation !== archiveFileGeneration(await stat(archivePath, { bigint: true }))) {
      return [];
    }
    return [...observations.values()].filter((message) => message?.attachmentSources.length);
  } catch {
    return [];
  }
}
