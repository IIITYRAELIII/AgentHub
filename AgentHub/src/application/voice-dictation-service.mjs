import { createHash } from "node:crypto";

const chunkLimit = 24 * 1024;
const recordingLimit = 512 * 1024;
const maxChunks = Math.ceil(recordingLimit / chunkLimit);
const retentionMs = 180_000;
const maxRecordings = 24;
const recordingId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;

function keyFor(id, context) {
  if (typeof id !== "string" || !recordingId.test(id) || !context?.source) {
    throw new Error("Сеанс диктовки недоступен.");
  }
  return JSON.stringify([context.source, context.userId ?? "", context.deviceId ?? "", id]);
}

export function createVoiceDictationService({ recognize }) {
  const recordings = new Map();
  let profile = Promise.resolve();

  function retain(key, record) {
    clearTimeout(record.expiry);
    record.expiry = setTimeout(() => recordings.delete(key), retentionMs).unref();
  }

  function chunk({ id, index, audio }, context) {
    const key = keyFor(id, context);
    if (!Number.isInteger(index) || index < 0 || index >= maxChunks || typeof audio !== "string"
      || !audio.length || audio.length > chunkLimit * 4 / 3 || audio.length % 4
      || !/^[a-z0-9+/]+={0,2}$/iu.test(audio)) {
      throw new Error("Повреждён фрагмент записи диктовки.");
    }
    const bytes = Buffer.from(audio, "base64");
    const hash = createHash("sha256").update(bytes).digest("hex");
    let record = recordings.get(key);
    if (!record) {
      if (recordings.size >= maxRecordings) throw new Error("Распознавание занято. Повтори попытку позже.");
      record = { chunks: new Map(), hashes: new Map(), size: 0 };
      recordings.set(key, record);
      retain(key, record);
    }
    if (record.hashes.has(index)) {
      if (record.hashes.get(index) !== hash) throw new Error("Фрагмент диктовки был заменён.");
      return { accepted: true };
    }
    if (record.result || record.size + bytes.length > recordingLimit) {
      throw new Error("Запись диктовки уже принята или превышает размер запроса Hub.");
    }
    record.chunks.set(index, bytes);
    record.hashes.set(index, hash);
    record.size += bytes.length;
    retain(key, record);
    return { accepted: true };
  }

  function finish({ id, count }, context) {
    const key = keyFor(id, context);
    const record = recordings.get(key);
    if (!record) throw new Error("Запись диктовки не получена.");
    if (!Number.isInteger(count) || count !== record.hashes.size
      || Array.from({ length: count }, (_value, index) => index).some(index => !record.hashes.has(index))) {
      throw new Error("Получена неполная запись диктовки.");
    }
    if (record.result) return record.result;
    const bytes = Buffer.concat(Array.from({ length: count }, (_value, index) => record.chunks.get(index)));
    record.chunks.clear();
    clearTimeout(record.expiry);
    // The dedicated Chromium profile can be open in only one process.
    const signal = AbortSignal.timeout(retentionMs);
    record.result = profile.then(async () => {
      signal.throwIfAborted();
      const text = await recognize(bytes, signal);
      return { text };
    });
    profile = record.result.then(() => {}, () => {});
    void profile.then(() => retain(key, record));
    return record.result;
  }

  return { chunk, finish };
}
