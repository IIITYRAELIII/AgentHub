import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { DEFAULT_VOICE_INPUT_LANGUAGE, VOICE_INPUT_LANGUAGES } from "../domain/voice-input-language.mjs";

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

export function createVoiceDictationService({
  recognize, getLanguage = () => null, packageAvailable, preparePackage, warmRecognizer, commandTrace,
}) {
  const recordings = new Map();
  const admissionSecret = randomBytes(32);
  let profile = Promise.resolve();
  let profilePending = 0;

  function admissionTicket(key, language) {
    return createHmac("sha256", admissionSecret).update(JSON.stringify([key, language])).digest("base64url");
  }

  function traceFor(id, context) {
    if (typeof id !== "string" || !recordingId.test(id)) return undefined;
    return (stage, monotonicDurationMs, outcome, metadata) => commandTrace?.recordBestEffort?.({
      commandId: id, stage, monotonicDurationMs, outcome,
      transport: context?.transport === "worker" ? "worker" : "dictation",
      metadata,
    });
  }

  function runOnProfile(effect, trace) {
    profilePending += 1;
    const queued = performance.now();
    const signal = AbortSignal.timeout(retentionMs);
    const result = profile.then(() => {
      trace?.("voice-dictation-profile-wait", performance.now() - queued, signal.aborted ? "failed" : "succeeded",
        signal.aborted ? { reason: "timeout" } : undefined);
      signal.throwIfAborted();
      return effect(signal);
    });
    const settled = () => { profilePending -= 1; };
    profile = result.then(settled, settled);
    return result;
  }

  async function packageStatus(configuredLanguage) {
    const language = configuredLanguage ?? DEFAULT_VOICE_INPUT_LANGUAGE;
    return { language, configured: configuredLanguage != null, installed: await packageAvailable(language) };
  }

  async function languagePackage({ download, id } = {}, context) {
    if (download != null) {
      if (download !== getLanguage()) throw new Error("Язык диктовки изменился. Нажми микрофон ещё раз.");
      const trace = traceFor(id, context);
      await runOnProfile(signal => preparePackage(download, signal, trace), trace);
    }
    return packageStatus(getLanguage());
  }

  function retain(key, record) {
    clearTimeout(record.expiry);
    record.expiry = setTimeout(() => recordings.delete(key), retentionMs).unref();
  }

  function registerRecording(key, language) {
    if (recordings.size >= maxRecordings) throw new Error("Распознавание занято. Повтори попытку позже.");
    const record = { language, chunks: new Map(), hashes: new Map(), size: 0 };
    recordings.set(key, record);
    retain(key, record);
    return record;
  }

  async function start({ id }, context) {
    const key = keyFor(id, context);
    for (;;) {
      const configured = getLanguage();
      const status = await packageStatus(configured);
      if (getLanguage() !== configured) continue;
      if (!status.configured || !status.installed) return { admitted: false, ...status };
      // The ticket pins the locale without taking up an audio slot while the microphone is open.
      const { language } = status;
      if (warmRecognizer && profilePending === 0) {
        const trace = traceFor(id, context);
        void runOnProfile(signal => warmRecognizer(language, signal, trace), trace).catch(() => {});
      }
      return { admitted: true, language, ticket: admissionTicket(key, language) };
    }
  }

  function chunk({ id, index, audio, language, ticket }, context) {
    const key = keyFor(id, context);
    if (!Number.isInteger(index) || index < 0 || index >= maxChunks || typeof audio !== "string"
      || !audio.length || audio.length > chunkLimit * 4 / 3 || audio.length % 4
      || !/^[a-z0-9+/]+={0,2}$/iu.test(audio)) {
      throw new Error("Повреждён фрагмент записи диктовки.");
    }
    if (ticket != null || language != null) {
      if (typeof ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(ticket) || !VOICE_INPUT_LANGUAGES.includes(language)
        || !timingSafeEqual(Buffer.from(ticket), Buffer.from(admissionTicket(key, language)))) {
        throw new Error("Сеанс диктовки недоступен. Нажми микрофон ещё раз.");
      }
    }
    // Chunks from earlier clients omit the admission ticket and language.
    const record = recordings.get(key) ?? registerRecording(key, language);
    if (ticket != null && record.language !== language) throw new Error("Язык этой диктовки уже выбран.");
    const bytes = Buffer.from(audio, "base64");
    const hash = createHash("sha256").update(bytes).digest("hex");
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

  function finish({ id, count, language }, context) {
    const key = keyFor(id, context);
    const record = recordings.get(key);
    if (!record) throw new Error("Запись диктовки не получена.");
    if (!Number.isInteger(count) || count < 1 || count !== record.hashes.size
      || Array.from({ length: count }, (_value, index) => index).some(index => !record.hashes.has(index))) {
      throw new Error("Получена неполная запись диктовки.");
    }
    const recordingLanguage = record.language ?? getLanguage() ?? DEFAULT_VOICE_INPUT_LANGUAGE;
    if (language && language !== recordingLanguage) {
      throw new Error(record.language
        ? "Язык этой диктовки уже выбран."
        : "Язык диктовки изменился. Нажми микрофон ещё раз.");
    }
    if (record.result) return record.result;
    record.language = recordingLanguage;
    const bytes = Buffer.concat(Array.from({ length: count }, (_value, index) => record.chunks.get(index)));
    record.chunks.clear();
    clearTimeout(record.expiry);
    const trace = traceFor(id, context);
    trace?.("voice-dictation-audio-ready", 0, "succeeded", { encodedBytes: bytes.length, chunks: count });
    // The dedicated Chromium profile can be open in only one process.
    record.result = runOnProfile(async signal => {
      const text = await recognize(bytes, signal, record.language, trace);
      return { text };
    }, trace);
    void profile.then(() => retain(key, record));
    return record.result;
  }

  return { start, chunk, finish, languagePackage };
}
