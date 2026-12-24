import { open, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { codexTraceActivityDetails, codexTraceEntry, rolloutObservationGeneration } from "./codex-rollout-activity.mjs";
import { findCodexTurnStartOffsetFromTail } from "./codex-turn-usage.mjs";
import { IgnoredTraceRecord } from "./codex-trace-record.mjs";

const MAX_LINE_BYTES = 4 * 1024 * 1024;
const PAGE_BYTES = 512 * 1024;
const PAGE_ITEMS = 50;
const PAGE_CHUNK_BYTES = 64 * 1024;
const SOURCE_READ_BYTES = 1024 * 1024;
const HASH_CHUNK_BYTES = 4 * 1024 * 1024;
const EXACT_PREFIX_LIMIT = 4;
const EXACT_PREFIX_GROUPS = 256;
const EXACT_PREFIX_GROUP_BYTES = 1024 * 1024;
const exactPrefixes = new Map();
const RANGE_PROOF = "turn-range-v1";
const RANGE_HASH = /^turn-range-v1:([1-9][0-9]*):([a-f0-9]{64})$/u;
const RANGE_BOUNDARY_UNPROVEN = "ERR_CODEX_TRACE_RANGE_BOUNDARY";

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeMs === right.birthtimeMs;
}

async function verifyExactPrefix(file, before, source, groupId, size, hashSource, metrics) {
  let candidate;
  for (const prefix of exactPrefixes.values()) {
    if (prefix.source === source && (!prefix.groupId || prefix.groupId === groupId)
      && prefix.size <= size && sameFile(prefix.file, before)
      && (!candidate || prefix.size > candidate.size)) candidate = prefix;
  }
  if (!candidate) return null;
  // File metadata can rule out reuse. Only the digest of the actual bytes
  // permits skipping the parser, including for a rollout that has grown.
  const hash = hashSource();
  const buffer = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, candidate.size - (candidate.rangeStart ?? 0)));
  for (let offset = candidate.rangeStart ?? 0; offset < candidate.size;) {
    const length = Math.min(buffer.length, candidate.size - offset);
    const { bytesRead } = await file.read(buffer, 0, length, offset);
    metrics.sourceReadBytes += bytesRead;
    if (!bytesRead) throw new Error("Trace source changed during read");
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  if (hash.copy().digest("hex") !== candidate.sourceHash) return null;
  return { candidate, hash };
}

function rangeBoundaryUnproven() {
  return Object.assign(new Error("Trace source range changed"), { code: RANGE_BOUNDARY_UNPROVEN });
}

async function findRangeStart(file, rolloutPath, before, size, source, groupId, turnId, metrics) {
  // The retained projection's offset is only a hint. Reuse will still rehash
  // its bytes and a cold parser must verify the first lifecycle line.
  for (const prefix of exactPrefixes.values()) {
    if (prefix.source === source && prefix.rangeStart !== null && prefix.size === size
      && (!prefix.groupId || prefix.groupId === groupId) && sameFile(prefix.file, before)
      && prefix.file.mtimeMs === before.mtimeMs && prefix.file.ctimeMs === before.ctimeMs) return prefix.rangeStart;
  }
  const started = performance.now();
  const beforeSeek = metrics.seekReadBytes;
  const options = { handle: file, maxRecordBytes: MAX_LINE_BYTES,
    onRead: bytes => { metrics.seekReadBytes += bytes; } };
  try {
    const start = await findCodexTurnStartOffsetFromTail(rolloutPath, turnId, { ...options, endOffset: size });
    if (!start) return null;
    // The search has already paid to reach this chunk. Check its overlap
    // before treating the nearest matching start as the requested occurrence.
    // Include the byte immediately before the overlap. If it is LF, the
    // first row in the overlap is complete, including when it starts there.
    const minOffset = Math.max(0, size - (metrics.seekReadBytes - beforeSeek) - 1);
    if (minOffset < start && await findCodexTurnStartOffsetFromTail(
      rolloutPath, turnId, { ...options, minOffset, endOffset: start },
    )) return null;
    return start;
  } finally {
    metrics.seekMs += performance.now() - started;
  }
}

function retainExactPrefix(prefix) {
  const key = JSON.stringify([prefix.source, prefix.size, prefix.groupId ?? ""]);
  exactPrefixes.delete(key);
  exactPrefixes.set(key, prefix);
  if (exactPrefixes.size > EXACT_PREFIX_LIMIT) exactPrefixes.delete(exactPrefixes.keys().next().value);
}

async function* parserChunks(stream, metrics) {
  if (!stream) return;
  try {
    for await (const block of stream) {
      for (let offset = 0; offset < block.length; offset += PAGE_CHUNK_BYTES) {
        yield block.subarray(offset, offset + PAGE_CHUNK_BYTES);
      }
    }
  } finally {
    metrics.sourceReadBytes += stream.bytesRead;
  }
}

// Explicit detail reads run in the rollout worker, never during polling.
export async function readCodexTracePage(rolloutPath, request = {}, metrics = {}) {
  Object.assign(metrics, { sourceReadBytes: 0, provenanceReadBytes: 0, seekReadBytes: 0, seekMs: 0, scope: "prefix" });
  const turnId = String(request.turnId ?? "").trim();
  const offset = request.offset ?? 0;
  const groupId = String(request.groupId ?? "");
  if (request.activityId !== undefined && (typeof request.activityId !== "string"
    || !request.activityId || request.activityId.length > 300 || groupId || offset !== 0)) {
    throw new Error("Invalid trace activity identity");
  }
  if (!turnId || turnId.length > 300 || !Number.isSafeInteger(offset) || offset < 0
    || offset > 1_000_000 || groupId.length > 300) throw new Error("Invalid trace page identity");
  const file = await open(rolloutPath, "r");
  try {
    const before = await file.stat();
    const provenance = { handle: file, maxFirstRecordBytes: MAX_LINE_BYTES,
      expectedSessionId: request.expectedSessionId,
      onRead: bytes => { metrics.provenanceReadBytes += bytes; } };
    const generation = await rolloutObservationGeneration(rolloutPath, before, undefined, provenance);
    if (!generation) throw new Error("Trace source identity unavailable");
    const size = request.sourceSize ?? before.size;
    if (!Number.isSafeInteger(size) || size < 0 || size > before.size
      || (request.generation && request.generation !== generation)) throw new Error("Trace source changed");
    const requestedHash = String(request.sourceHash ?? "");
    const boundedHash = requestedHash.match(RANGE_HASH);
    if (!boundedHash && requestedHash.startsWith(RANGE_PROOF + ":")) throw rangeBoundaryUnproven();
    const rangeSource = JSON.stringify([rolloutPath, generation, turnId, RANGE_PROOF]);
    const wantsRange = !requestedHash && request.sourceProof === RANGE_PROOF;
    let rangeStart = null;
    if (boundedHash) rangeStart = Number(boundedHash[1]);
    else if (wantsRange) rangeStart = await findRangeStart(file, rolloutPath, before, size, rangeSource, groupId, turnId, metrics);
    if (wantsRange && rangeStart === null) metrics.scope = "prefix-fallback";
    const input = { turnId, offset, groupId, before, provenance, generation, size, metrics };
    if (rangeStart !== null) {
      metrics.scope = "turn-range";
      if (!Number.isSafeInteger(rangeStart) || rangeStart <= 0 || rangeStart >= size
        || (boundedHash && (!request.generation || request.sourceSize == null))) throw rangeBoundaryUnproven();
      try {
        return await readTracePrefix(file, rolloutPath, request, input, rangeStart, rangeSource);
      } catch (error) {
        if (boundedHash || error.code !== RANGE_BOUNDARY_UNPROVEN) throw error;
        metrics.scope = "prefix-fallback";
      }
    }
    return await readTracePrefix(file, rolloutPath, request, input, null,
      JSON.stringify([rolloutPath, generation, turnId]));
  } finally {
    await file.close();
  }
}

async function readTracePrefix(file, rolloutPath, request, input, rangeStart, sourceKey) {
  const { turnId, offset, groupId, before, provenance, generation, size, metrics } = input;
  const source = groupId ? sourceKey : null;
  const hashSource = () => {
    const hash = createHash("sha256");
    if (rangeStart !== null) hash.update(JSON.stringify([RANGE_PROOF, generation, turnId, rangeStart,
      before.dev, before.ino, before.birthtimeMs]) + "\0");
    return hash;
  };
  const verified = source && await verifyExactPrefix(file, before, source, groupId, size, hashSource, metrics);
  const prefix = verified?.candidate;
  const hash = verified?.hash ?? hashSource();
  const start = prefix?.size ?? rangeStart ?? 0;
  let expectStart = rangeStart !== null && !prefix;
  if (expectStart) {
    const boundary = Buffer.alloc(1);
    const { bytesRead } = await file.read(boundary, 0, 1, start - 1);
    metrics.sourceReadBytes += bytesRead;
    if (bytesRead !== 1 || boundary[0] !== 10) throw rangeBoundaryUnproven();
  }
  let endedAtNewline = Boolean(prefix);
  let prefixGroups = source && !prefix?.groupId ? prefix?.groups.slice() ?? [] : null;
  let prefixGroupBytes = prefix?.groupBytes ?? 0;
  let pending = [];
  let pendingBytes = 0;
  let ignoredRecord = null;
  let currentTurnId = prefix?.currentTurnId ?? "";
  let sequence = prefix?.sequence ?? 0;
  let position = prefix?.position ?? 0;
  let bytes = 0;
  let nextOffset = null;
  let pageFull = false;
  const groups = [];
  let exactGroup = null;
  let activityDetail = null;

  function collectGroup(group, index, measuredBytes = null) {
    if (pageFull || (groupId ? group.id !== groupId : index < offset)) return;
    const groupBytes = measuredBytes ?? Buffer.byteLength(JSON.stringify(group));
    if (groupBytes > PAGE_BYTES) throw new Error("Trace block exceeds transport budget; source was not truncated");
    if (groups.length >= PAGE_ITEMS || bytes + groupBytes > PAGE_BYTES) {
      nextOffset = index;
      pageFull = true;
      return;
    }
    groups.push(group);
    if (groupId) exactGroup = { group, bytes: groupBytes, index };
    bytes += groupBytes;
  }

  prefix?.groups.forEach(({ group, bytes, index }) => collectGroup(group, index, bytes));
  const stream = start < size ? file.createReadStream({
    start, end: size - 1, highWaterMark: SOURCE_READ_BYTES, autoClose: false,
  }) : null;
  let scanned = start;
  for await (const chunk of parserChunks(stream, metrics)) {
    hash.update(chunk);
    scanned += chunk.length;
    endedAtNewline = chunk.at(-1) === 10;
    let cursor = 0;
    while (cursor < chunk.length) {
      const newline = chunk.indexOf(10, cursor);
      const end = newline < 0 ? chunk.length : newline;
      const fragment = chunk.subarray(cursor, end);
      if (!ignoredRecord && pendingBytes + fragment.length > MAX_LINE_BYTES) {
        ignoredRecord = new IgnoredTraceRecord(MAX_LINE_BYTES);
        for (const part of pending) ignoredRecord.push(part);
        pending = [];
        pendingBytes = 0;
      }
      if (ignoredRecord) {
        ignoredRecord.push(fragment);
      } else if (fragment.length) {
        pending.push(fragment);
        pendingBytes += fragment.length;
      }
      cursor = newline < 0 ? chunk.length : newline + 1;
      if (newline < 0) continue;
      if (ignoredRecord) {
        if (expectStart) throw rangeBoundaryUnproven();
        ignoredRecord.finish();
        ignoredRecord = null;
        continue;
      }
      const record = pending.length <= 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
      pending = [];
      pendingBytes = 0;
      const json = record?.toString("utf8");
      if (!json?.trim()) {
        if (expectStart) throw rangeBoundaryUnproven();
        continue;
      }
      let entry;
      try { entry = JSON.parse(json); }
      catch { throw new Error("Trace source contains an invalid record"); }
      const taskStarted = entry.type === "event_msg" && entry.payload?.type === "task_started";
      if (expectStart) {
        if (!taskStarted || String(entry.payload.turn_id ?? "") !== turnId) throw rangeBoundaryUnproven();
        expectStart = false;
      } else if (rangeStart !== null && taskStarted && String(entry.payload.turn_id ?? "") === turnId) {
        throw rangeBoundaryUnproven();
      }
      if (taskStarted) {
        currentTurnId = String(entry.payload.turn_id ?? "");
      }
      const exactTurn = String(entry.payload?.internal_chat_message_metadata_passthrough?.turn_id
        ?? entry.payload?.turn_id ?? currentTurnId);
      if (exactTurn !== turnId) continue;
      if (request.activityId) {
        const detail = codexTraceActivityDetails(entry, request.activityId);
        if (detail && activityDetail) throw new Error("Trace activity is ambiguous");
        if (detail) activityDetail = detail;
        continue;
      }
      const group = codexTraceEntry(entry, sequence);
      if (!group) continue;
      if (group.reasoning) sequence += 1;
      let groupBytes = null;
      if (prefixGroups) {
        groupBytes = Buffer.byteLength(JSON.stringify(group));
        prefixGroupBytes += groupBytes;
        if (prefixGroups.length === EXACT_PREFIX_GROUPS || prefixGroupBytes > EXACT_PREFIX_GROUP_BYTES) {
          prefixGroups = null;
        } else {
          prefixGroups.push({ group, bytes: groupBytes, index: position });
        }
      }
      collectGroup(group, position++, groupBytes);
    }
  }
  if (expectStart) throw rangeBoundaryUnproven();
  if (scanned !== size) throw new Error("Trace source changed during read");
  if (ignoredRecord) throw new Error("Trace source contains an incomplete record");
  const digest = hash.digest("hex");
  const sourceHash = rangeStart === null ? digest : `${RANGE_PROOF}:${rangeStart}:${digest}`;
  if (request.sourceHash && request.sourceHash !== sourceHash) {
    if (rangeStart !== null) throw rangeBoundaryUnproven();
    throw new Error("Trace source prefix changed");
  }
  const after = await stat(rolloutPath);
  if (after.size < before.size || !sameFile(after, before)
    || (after.size === before.size && after.mtimeMs !== before.mtimeMs)
    || generation !== await rolloutObservationGeneration(rolloutPath, after, undefined, provenance)) {
    throw new Error("Trace source changed during read");
  }
  // Exact-ID lookups reject repeated provider IDs rather than guessing which
  // occurrence a citation meant. Ordinary browsing preserves both records.
  if (rangeStart !== null && !request.sourceHash && !groups.length && !activityDetail
    && (groupId || offset === 0)) throw rangeBoundaryUnproven();
  if (request.activityId) {
    return { turnId, generation, sourceSize: size, sourceHash, activityId: request.activityId, activityDetail };
  }
  if (groupId && (groups.length !== 1 || nextOffset !== null)) throw new Error("Trace block is missing or ambiguous");
  if (source && endedAtNewline) {
    // A long turn can exceed the shared projection budget. The validated
    // prefix still proves this one group, provided its bytes rehash on reuse.
    retainExactPrefix({ source, size, rangeStart, sourceHash: digest, file: before, currentTurnId, sequence, position,
      ...(prefixGroups ? { groups: prefixGroups, groupBytes: prefixGroupBytes }
        : { groupId, groups: [exactGroup] }) });
  }
  return { turnId, generation, sourceSize: size, sourceHash, offset, nextOffset,
    groups: groupId ? structuredClone(groups) : groups };
}
