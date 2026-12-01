import { createHash } from "node:crypto";
import { lstat, mkdir, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { codexVisualizationIdentity, codexVisualizationThreadId } from "../../domain/codex-visualization-reference.mjs";
import { IgnoredTraceRecord } from "./codex-trace-record.mjs";
import { findCodexTurnStartOffsetFromTail } from "./codex-turn-usage.mjs";

const MAX_HTML_BYTES = 1_000_000;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const SCAN_CHUNK_BYTES = 1024 * 1024;
const MAX_KNOWN_TURNS = 64;
const knownTurns = new Map();
const FILE_NAME = /^[a-z0-9][a-z0-9._-]{0,180}\.html$/iu;
const RESERVED_NAME = /^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])\./iu;
const MARKER = /^\uE200visualize\uE202(\{.*\})\uE201$/u;

function findReference(text, markerHash) {
  let fence = null;
  for (const line of String(text ?? "").split(/\r\n?|\n/u)) {
    if (fence) {
      const closing = /^[ ]{0,3}([\x60~]+)[ \t]*$/u.exec(line);
      if (closing?.[1][0] === fence[0] && closing[1].length >= fence.length
        && [...closing[1]].every((character) => character === fence[0])) fence = null;
      continue;
    }
    const opening = /^[ ]{0,3}(\x60{3,}|~{3,})/u.exec(line);
    if (opening) { fence = opening[1]; continue; }
    const marker = line.trim();
    const match = marker.length <= 4096 && MARKER.exec(marker);
    if (!match || createHash("sha256").update(marker).digest("hex") !== markerHash) continue;
    const value = JSON.parse(match[1]);
    if (typeof value?.path === "string" && value.path === value.path.trim()) {
      return value.path;
    }
  }
  return "";
}

// Keep the first session record and possible records of the addressed turn.
// The byte filter does not authenticate a record. Escaped IDs also go through
// JSON.parse, and every selected record still passes the exact identity checks.
async function* rolloutRecords(handle, size, turnId, scan, start = 0, chunkBytes = SCAN_CHUNK_BYTES) {
  const ordinaryId = /^[a-z0-9._:-]+$/iu.test(turnId) ? Buffer.from(turnId) : null;
  const unicodeEscape = Buffer.from("\\u");
  const eventType = Buffer.from('"event_msg"');
  let first = true;
  let recordOffset = start;
  let parts = [];
  let bytes = 0;
  let ignored = null;
  for (let offset = start; offset < size;) {
    const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, size - offset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) break;
    const chunk = buffer.subarray(0, bytesRead);
    const chunkOffset = offset;
    offset += bytesRead;
    scan.scanBytes += bytesRead;
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      start = newline < 0 ? chunk.length : newline + 1;
      if (!ignored && bytes + part.length > MAX_LINE_BYTES) {
        ignored = new IgnoredTraceRecord(MAX_LINE_BYTES);
        for (const previous of parts) ignored.push(previous);
        parts = [];
      }
      if (ignored) ignored.push(part);
      else if (part.length) { parts.push(part); bytes += part.length; }
      if (newline < 0) continue;
      if (ignored) ignored.finish();
      else if (bytes) {
        const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes);
        if (first || !ordinaryId || line.includes(eventType) && line.includes(ordinaryId)
          || line.includes(unicodeEscape)) {
          scan.decodedRecords++;
          yield { entry: JSON.parse(line.toString("utf8")), recordOffset, endOffset: chunkOffset + start };
        }
        first = false;
      }
      recordOffset = chunkOffset + start;
      parts = [];
      bytes = 0;
      ignored = null;
    }
  }
}

function pathKey(value) {
  const normal = path.resolve(value);
  return process.platform === "win32" ? normal.toLowerCase() : normal;
}

export async function prepareCodexVisualizationDirectory(attachmentDirectory, threadId) {
  if (!attachmentDirectory || !codexVisualizationThreadId(threadId)) return "";
  try {
    await mkdir(attachmentDirectory, { recursive: true });
    const root = await realpath(attachmentDirectory);
    const parent = path.join(root, "visualizations");
    const destination = path.join(parent, threadId);
    for (const directory of [parent, destination]) {
      await mkdir(directory).catch((error) => { if (error.code !== "EEXIST") throw error; });
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink() || pathKey(await realpath(directory)) !== pathKey(directory)) return "";
    }
    return destination;
  } catch {
    return "";
  }
}

function artifactScope(value, attachmentDirectory, threadId) {
  if (!value || value.includes("\0") || !path.isAbsolute(value)
    || /^[\\/]{2}/u.test(value) || value.split(/[\\/]/u).some((part) => part === "..")) return null;
  const source = path.resolve(value);
  const name = path.basename(source);
  if (!FILE_NAME.test(name) || RESERVED_NAME.test(name)) return null;
  const parent = pathKey(path.dirname(source));
  if (parent === pathKey(attachmentDirectory)) return { source, name, legacy: true };
  if (parent === pathKey(path.join(attachmentDirectory, "visualizations", threadId))) {
    return { source, name, legacy: false };
  }
  return null;
}

function recordedCreation(changes) {
  const entries = Array.isArray(changes) ? changes.map((change) => [change.path, change]) : Object.entries(changes ?? {});
  return entries.filter(([file, change]) => (
    typeof file === "string" && path.isAbsolute(file)
    && (change?.type === "add" || change?.kind?.type === "add")
  )).map(([file]) => pathKey(file));
}

function assistantText(content) {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part) => part?.text ?? "").join("") : "";
}

function sessionMatches(entry, threadId) {
  const { type, payload } = entry ?? {};
  return type === "session_meta" && (payload?.id ?? payload?.session_id) === threadId
    && (!payload.session_id || payload.session_id === threadId);
}

function sameRollout(before, after) {
  return after.isFile() && before.dev === after.dev && before.ino === after.ino
    && before.birthtimeMs === after.birthtimeMs && before.size === after.size
    && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

async function turnArtifactInRange(transcript, size, options, identity, scan, offset = 0) {
  const { attachmentDirectory } = options;
  const created = new Set();
  let startedAt = NaN;
  let startOffset;
  let exactFinal = null;
  let first = true;
  for await (const { entry, recordOffset, endOffset } of rolloutRecords(transcript, size, identity.turnId, scan, offset)) {
    const { type, payload, timestamp } = entry;
    if (first) {
      first = false;
      if (!offset) {
        if (!sessionMatches(entry, identity.threadId)) return null;
        continue;
      }
      if (type !== "event_msg" || payload?.type !== "task_started" || payload.turn_id !== identity.turnId) return null;
    }
    if (type !== "event_msg" || payload?.turn_id !== identity.turnId) continue;
    if (payload.thread_id && payload.thread_id !== identity.threadId) return null;
    if (payload.type === "task_started") {
      if (Number.isFinite(startedAt)) return null;
      startedAt = Date.parse(timestamp);
      startOffset = recordOffset;
    }
    if (!Number.isFinite(startedAt)) continue;
    const item = payload.item;
    if (payload.type === "item_completed" && item?.type === "FileChange" && item.status === "completed") {
      for (const file of recordedCreation(item.changes)) {
        if (artifactScope(file, attachmentDirectory, identity.threadId)) created.add(file);
      }
    }
    if (payload.type === "item_completed" && item?.type === "AgentMessage"
      && item.phase === "final_answer" && item.id === identity.itemId) {
      if (exactFinal !== null) return null;
      exactFinal = assistantText(item.content);
    }
    if (payload.type !== "task_complete") continue;
    const completedAt = Date.parse(timestamp);
    if (!Number.isFinite(completedAt) || completedAt < startedAt) return null;
    const proof = { startOffset, endOffset, artifact: null };
    if (payload.error || payload.aborted) return proof;
    const finalPath = findReference(assistantText(payload.last_agent_message), identity.markerHash);
    const terminalAlias = identity.itemId === identity.turnId + ":agent:final"
      || identity.itemId === identity.turnId + ":rollout-agent:final";
    const ownedPath = terminalAlias ? finalPath : findReference(exactFinal, identity.markerHash);
    if (!ownedPath || ownedPath !== finalPath) return proof;
    const artifact = artifactScope(ownedPath, attachmentDirectory, identity.threadId);
    if (artifact && (!artifact.legacy || created.has(pathKey(artifact.source)))) {
      proof.artifact = { ...artifact, startedAt, completedAt };
    }
    return proof;
  }
  return null;
}

async function prefixExcludesTurn(transcript, start, identity, scan) {
  for await (const { entry } of rolloutRecords(transcript, start, identity.turnId, scan)) {
    if (entry?.type === "event_msg" && entry.payload?.turn_id === identity.turnId) return false;
  }
  return true;
}

async function findTurnArtifact(rolloutPath, options, identity, scan) {
  const transcript = await open(rolloutPath, "r");
  try {
    const before = await transcript.stat();
    if (!before.isFile() || !before.size) return null;
    const prefix = rolloutRecords(transcript, before.size, identity.turnId, scan, 0, 4096);
    let first;
    try {
      first = (await prefix.next()).value?.entry;
    } finally {
      await prefix.return();
    }
    if (!sessionMatches(first, identity.threadId)) return null;

    const key = JSON.stringify([rolloutPath, identity.threadId, identity.turnId]);
    const known = knownTurns.get(key);
    knownTurns.delete(key);
    let result;
    if (known && sameRollout(known.generation, before)) {
      scan.offsetSource = "verified";
      result = await turnArtifactInRange(transcript, known.endOffset, options, identity, scan, known.startOffset);
      if (!result || result.startOffset !== known.startOffset || result.endOffset !== known.endOffset) result = null;
    } else {
      const start = await findCodexTurnStartOffsetFromTail(rolloutPath, identity.turnId, {
        handle: transcript, endOffset: before.size, maxRecordBytes: MAX_LINE_BYTES,
        onRead(bytes) { scan.scanBytes += bytes; scan.seekBytes += bytes; },
      });
      // The tail lookup finds a candidate, even when an earlier occurrence
      // supplied the authoritative terminal. Certify the complete prefix.
      if (start && await prefixExcludesTurn(transcript, start, identity, scan)) {
        scan.offsetSource = "tail";
        result = await turnArtifactInRange(transcript, before.size, options, identity, scan, start);
      }
    }

    if (!result) {
      scan.offsetSource = "ordered";
      result = await turnArtifactInRange(transcript, before.size, options, identity, scan);
    }
    if (!sameRollout(before, await transcript.stat()) || !sameRollout(before, await stat(rolloutPath))) return null;
    if (result) {
      if (knownTurns.size >= MAX_KNOWN_TURNS) knownTurns.delete(knownTurns.keys().next().value);
      knownTurns.set(key, { generation: before, startOffset: result.startOffset, endOffset: result.endOffset });
    }
    return result?.artifact ?? null;
  } finally {
    await transcript.close();
  }
}

function sameArtifact(left, right) {
  return right.isFile() && right.nlink === 1 && left.dev === right.dev && left.ino === right.ino
    && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

async function readArtifact(artifact, attachmentDirectory, threadId) {
  const root = await realpath(attachmentDirectory);
  const expected = artifact.legacy ? path.join(root, artifact.name)
    : path.join(root, "visualizations", threadId, artifact.name);
  const resolved = await realpath(artifact.source);
  if (pathKey(resolved) !== pathKey(expected)) return null;
  const initial = await lstat(artifact.source);
  if (!initial.isFile() || initial.nlink !== 1 || initial.size < 1 || initial.size > MAX_HTML_BYTES
    || (artifact.legacy && (initial.mtimeMs < artifact.startedAt || initial.mtimeMs > artifact.completedAt))) return null;
  const handle = await open(resolved, "r");
  try {
    if (!sameArtifact(initial, await handle.stat())) return null;
    const bytes = Buffer.alloc(initial.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== initial.size || !sameArtifact(initial, await handle.stat())
      || pathKey(await realpath(artifact.source)) !== pathKey(expected)
      || !sameArtifact(initial, await stat(expected))) return null;
    const html = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    if (!/<[a-z][a-z0-9-]*[\s>/]/iu.test(html)) return null;
    return /^\s*(?:<!doctype\b|<html\b|<head\b|<body\b)/iu.test(html) ? null : html;
  } finally {
    await handle.close();
  }
}

export async function readCodexVisualization(rolloutPath, options, scan = { scanBytes: 0, seekBytes: 0, decodedRecords: 0 }) {
  const identity = codexVisualizationIdentity(options);
  if (!rolloutPath || !identity || !options.attachmentDirectory) return null;
  try {
    const artifact = await findTurnArtifact(rolloutPath, options, identity, scan);
    return artifact ? await readArtifact(artifact, options.attachmentDirectory, identity.threadId) : null;
  } catch {
    return null;
  }
}
