import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

export const MINI_APP_SYNC_PROTOCOL = "agent-hub-background-sync-v1";
export const BACKGROUND_CHUNK_BYTES = 64 * 1024;
// The Worker materializes JSON and its projection in one isolate. Reserve room
// for both, plus compressed parts and storage serialization, within 128 MiB.
export const BACKGROUND_JOURNAL_INPUT_BYTES = 32 * 1024 * 1024;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const ENCODING_BLOCK_CHARS = 1024 * 1024;

function* encodedJsonChunks(json, measurements) {
  for (let offset = 0; offset < json.length;) {
    let end = Math.min(offset + ENCODING_BLOCK_CHARS, json.length);
    const before = json.charCodeAt(end - 1), after = json.charCodeAt(end);
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end -= 1;
    const encoded = Buffer.from(json.slice(offset, end), "utf8");
    measurements.encodedInputBytes += encoded.length;
    measurements.encodingBufferCount += 1;
    measurements.maxEncodingBufferBytes = Math.max(measurements.maxEncodingBufferBytes, encoded.length);
    yield encoded;
    offset = end;
  }
}

function assertJournalInputBudget(json, limit = BACKGROUND_JOURNAL_INPUT_BYTES) {
  const encodedInputBytes = Buffer.byteLength(json);
  if (encodedInputBytes > limit) {
    throw Object.assign(new Error("Journal exceeds the receiver's full materialization budget"), {
      code: "background_upload_too_large", encodedInputBytes,
    });
  }
}

export async function compressJournalJson(payload, level, maxInputBytes = Infinity) {
  const json = JSON.stringify(payload);
  // Preserve the original error for an unserializable top-level input.
  if (typeof json !== "string") Buffer.from(json, "utf8");
  if (Number.isFinite(maxInputBytes)) assertJournalInputBudget(json, maxInputBytes);
  const measurements = { encodedInputBytes: 0, encodingBufferCount: 0, maxEncodingBufferBytes: 0 };
  const output = [];
  await pipeline(Readable.from(encodedJsonChunks(json, measurements), { objectMode: false }), createGzip({ level }),
    async (source) => { for await (const chunk of source) output.push(chunk); });
  return { compressed: Buffer.concat(output), measurements };
}

export async function encodeBackgroundUpload(payload, kind, { legacy = false, baseSyncId = null } = {}) {
  const { compressed, measurements } = await compressJournalJson(payload, legacy ? 1 : 3, BACKGROUND_JOURNAL_INPUT_BYTES);
  const contentHash = createHash("sha256");
  if (baseSyncId !== null) contentHash.update(`${JSON.stringify(baseSyncId)}
`);
  const syncId = `${legacy ? "sync" : "sync-b1"}-${contentHash.update(compressed).digest("hex")}`;
  const chunkBytes = BACKGROUND_CHUNK_BYTES;
  const chunks = [];
  for (let offset = 0; offset < compressed.length; offset += chunkBytes) {
    chunks.push(compressed.subarray(offset, offset + chunkBytes));
  }
  if (chunks.length > 256) throw Object.assign(new Error("Background upload exceeds 256 bounded chunks"), {
    code: "background_upload_too_large", encodedInputBytes: measurements.encodedInputBytes,
  });
  return { syncId, chunks, kind, version: String(payload.version), updatedAt: String(payload.updatedAt),
    ...(kind === "snapshot" ? { userId: String(payload.userId) } : {}),
    ...(baseSyncId !== null ? { baseSyncId } : {}),
    rawBytes: measurements.encodedInputBytes, bodyBytes: compressed.length, measurements };
}

export function journalPublicationIdentity(payload) {
  const version = String(payload?.version ?? "").trim();
  if (version) return `version:${version}`;
  if (Number.isFinite(payload?.revision)) return `revision:${payload.revision}`;
  return "";
}

export async function prepareJournalUpload(payload, baseline = null, pendingIdentity = null, expectedIdentity = null, legacy = false, baseSyncId = null) {
  if (expectedIdentity !== null && journalPublicationIdentity(payload) !== expectedIdentity) {
    throw Object.assign(new Error("Journal projection changed before capture"), { code: "background_source_changed" });
  }
  // The global SQLite revision can advance without changing the projection.
  // Resume the exact captured header, not a newly timestamped transfer identity.
  if (String(payload.version ?? "").trim() && pendingIdentity?.version === String(payload.version)) {
    payload = { ...payload, updatedAt: pendingIdentity.updatedAt,
      ...(pendingIdentity.revision !== undefined ? { revision: pendingIdentity.revision } : {}) };
  }
  // The receiver applies a delta to its complete source. A small delta must
  // not move that source beyond the same budget as a full bootstrap.
  if (baseline?.syncId) assertJournalInputBudget(JSON.stringify(payload));
  const { days = {}, turns = {}, turnEntries = [], ...header } = payload;
  const entries = Object.fromEntries(turnEntries.map((entry) => [entry.turnRef, entry]));
  if (Object.keys(entries).length !== turnEntries.length) throw new Error("Duplicate journal turn identity");
  const collections = { days, turns, turnEntries: entries };
  const fingerprints = {};
  const changes = {};
  for (const [name, values] of Object.entries(collections)) {
    fingerprints[name] = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, hash(JSON.stringify(value))]));
    changes[name] = {
      put: Object.fromEntries(Object.entries(values).filter(([key]) => fingerprints[name][key] !== baseline?.fingerprints?.[name]?.[key])),
      remove: Object.keys(baseline?.fingerprints?.[name] ?? {}).filter((key) => !Object.hasOwn(values, key)),
    };
  }
  const wire = baseline?.syncId
    ? { ...header, journalDelta: { protocol: MINI_APP_SYNC_PROTOCOL, baseSyncId: baseline.syncId, changes } }
    : payload;
  const upload = await encodeBackgroundUpload(wire, "journal", { legacy, baseSyncId });
  return { ...upload, capturedRevision: payload.revision,
    baseline: { syncId: upload.syncId, version: String(payload.version), fingerprints } };
}
