import { open, stat } from "node:fs/promises";
import { codexAgentMessagePhase } from "../../domain/codex-agent-message-phase.mjs";
import { codexAssistantResponseProjection } from "../../domain/codex-response-annotation.mjs";
import { IgnoredTraceRecord, isIgnoredTraceRecord } from "./codex-trace-record.mjs";

const MAX_RECORD_BYTES = 4 * 1024 * 1024;
const READ_BYTES = 1024 * 1024;
const EVENT = Buffer.from('"event_msg"');
const SESSION = Buffer.from('"session_meta"');
const ESCAPE = Buffer.from("\\u");

function canIgnoreOversizedRecord(entry, { threadId, turnId }) {
  if (entry?.type !== "event_msg") return isIgnoredTraceRecord(entry);
  const { payload } = entry;
  const recordTurn = payload?.turn_id;
  // The bounded parser elides long strings to empty strings. Missing or
  // elided address fields cannot prove that a record belongs elsewhere.
  if (typeof recordTurn !== "string" || !recordTurn || recordTurn.trim() !== recordTurn) return false;
  if (recordTurn !== turnId) {
    return ["task_started", "task_complete", "turn_aborted", "item_completed"].includes(payload.type);
  }
  if (payload.thread_id != null && payload.thread_id !== threadId || payload.type !== "item_completed") return false;
  const { type, phase } = payload.item ?? {};
  return typeof type === "string" && /^[A-Za-z][A-Za-z0-9_]*$/u.test(type)
    && (type !== "AgentMessage" || phase === "commentary");
}

async function* addressedRecords(file, size, identity) {
  const { turnId } = identity;
  const turn = Buffer.from(turnId);
  let first = true;
  let parts = [];
  let bytes = 0;
  let oversized = null;
  for await (const chunk of file.createReadStream({ end: size - 1, highWaterMark: READ_BYTES, autoClose: false })) {
    for (let cursor = 0; cursor < chunk.length;) {
      const newline = chunk.indexOf(10, cursor);
      const part = chunk.subarray(cursor, newline < 0 ? chunk.length : newline);
      cursor = newline < 0 ? chunk.length : newline + 1;
      if (!oversized && bytes + part.length > MAX_RECORD_BYTES) {
        oversized = new IgnoredTraceRecord(MAX_RECORD_BYTES);
        for (const previous of parts) oversized.push(previous);
        parts = [];
      }
      if (oversized) oversized.push(part);
      else if (part.length) { parts.push(part); bytes += part.length; }
      if (newline < 0) continue;
      if (oversized) {
        oversized.finish(entry => !first && canIgnoreOversizedRecord(entry, identity));
      } else if (bytes || first) {
        const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes);
        if (first || line.includes(SESSION) || line.includes(EVENT) && line.includes(turn) || line.includes(ESCAPE)) {
          yield JSON.parse(line.toString("utf8"));
        }
      }
      first = false;
      parts = [];
      bytes = 0;
      oversized = null;
    }
  }
  if (bytes || oversized) throw new Error("Citation source contains an incomplete record");
}

function finalText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || !content.every(part => typeof part?.text === "string")) return "";
  return content.map(part => part.text).join("");
}

function unchanged(before, after) {
  return after.isFile() && ["dev", "ino", "birthtimeMs", "size", "mtimeMs", "ctimeMs"]
    .every(field => before[field] === after[field]);
}

// Prove one completed native final in one session and turn. Item identity
// comes from the lifecycle event; equality with the terminal body is a second check.
export async function readCodexAnnotationSource(rolloutPath, { threadId, turnId, itemId, includeCompactReferences = false }) {
  if (!rolloutPath || !threadId || !turnId || !/^msg_[a-z0-9_-]+$/iu.test(itemId)) return null;
  let file;
  try {
    file = await open(rolloutPath, "r");
    const before = await file.stat();
    if (!before.isFile() || !before.size) return null;
    let session = false;
    let started = false;
    let final = null;
    let completed = false;
    for await (const entry of addressedRecords(file, before.size, { threadId, turnId })) {
      const { type, payload } = entry ?? {};
      if (!session) {
        if (type !== "session_meta" || (payload?.id ?? payload?.session_id) !== threadId
          || payload.session_id != null && payload.session_id !== threadId) return null;
        session = true;
        continue;
      }
      if (type === "session_meta") return null;
      if (type !== "event_msg" || payload?.turn_id !== turnId) continue;
      if (payload.thread_id != null && payload.thread_id !== threadId) return null;
      if (payload.type === "task_started") {
        if (started) return null;
        started = true;
      } else if (payload.type === "turn_aborted") return null;
      else if (payload.type === "item_completed" && payload.item?.type === "AgentMessage"
        && codexAgentMessagePhase(payload.item) === "final_answer") {
        if (!started || final || completed || payload.thread_id !== threadId || payload.item.id !== itemId) return null;
        final = finalText(payload.item.content);
        if (!final) return null;
      } else if (payload.type === "task_complete") {
        if (!started || !final || completed || payload.error || payload.aborted
          || final !== finalText(payload.last_agent_message)) return null;
        completed = true;
      }
    }
    if (!completed || !unchanged(before, await stat(rolloutPath))) return null;
    const projection = codexAssistantResponseProjection(final);
    const text = projection.text.trim();
    if (!text) return null;
    return includeCompactReferences
      ? { text, references: projection.responseAnnotationReferences.filter(reference => reference.target?.compactBatch) }
      : text;
  } catch (error) {
    if (error?.code && error.code !== "ENOENT") throw error;
    return null;
  } finally {
    await file?.close();
  }
}
