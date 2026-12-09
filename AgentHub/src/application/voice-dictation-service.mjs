import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { DEFAULT_VOICE_INPUT_LANGUAGE, VOICE_INPUT_LANGUAGES } from "../domain/voice-input-language.mjs";

const chunkLimit = 24 * 1024;
const recordingLimit = 512 * 1024;
const maxChunks = Math.ceil(recordingLimit / chunkLimit);
const liveChunkLimit = 12_800; // 400 ms of mono PCM at 16 kHz.
const maxLiveChunks = 400;
const liveIdleMs = 30_000;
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
  recognize, recognizeLive, getLanguage = () => null, packageAvailable, preparePackage, warmRecognizer, commandTrace,
}) {
  const recordings = new Map();
  const liveAdmissions = new Map();
  const admissionSecret = randomBytes(32);
  let profile = Promise.resolve();
  let profilePending = 0;

  function admissionTicket(key, language) {
    return createHmac("sha256", admissionSecret).update(JSON.stringify([key, language])).digest("base64url");
  }

  function requireAdmission(key, language, ticket, owner) {
    if (typeof ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(ticket) || !VOICE_INPUT_LANGUAGES.includes(language)
      || (owner?.ticket && owner.language !== language)
      || !timingSafeEqual(Buffer.from(ticket), Buffer.from(owner?.ticket ?? admissionTicket(key, language)))) {
      throw new Error("Сеанс диктовки недоступен. Нажми микрофон ещё раз.");
    }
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
    const active = record.live && !record.result && !record.live.error;
    record.expiry = setTimeout(() => {
      if (active) abandonLive(key, record, new Error("Прервалась передача записи диктовки."));
      else recordings.delete(key);
    }, active ? liveIdleMs : retentionMs).unref();
  }

  function abandonLive(key, record, error) {
    record.live.error = error;
    record.chunks.clear();
    record.live.controller.abort(error);
    retain(key, record);
  }

  function registerRecording(key, language) {
    if (recordings.size >= maxRecordings) throw new Error("Распознавание занято. Повтори попытку позже.");
    const record = { language, chunks: new Map(), hashes: new Map(), size: 0 };
    recordings.set(key, record);
    retain(key, record);
    return record;
  }

  function reserveLiveAdmission(key, language) {
    // Reserve cancellation state before issuing a ticket, independently of audio and final receipts.
    if (liveAdmissions.size >= maxRecordings) throw new Error("Распознавание занято. Повтори попытку позже.");
    const admission = { language, ticket: randomBytes(32).toString("base64url") };
    admission.expiry = setTimeout(() => liveAdmissions.delete(key), retentionMs).unref();
    liveAdmissions.set(key, admission);
    return admission;
  }

  async function start({ id, streaming }, context) {
    const key = keyFor(id, context);
    for (;;) {
      const configured = getLanguage();
      const status = await packageStatus(configured);
      if (getLanguage() !== configured) continue;
      if (!status.configured || !status.installed) return { admitted: false, ...status };
      const previous = recordings.get(key);
      let admission = liveAdmissions.get(key);
      if (admission?.cancelled) throw admission.cancelled;
      if (previous?.live?.controller.signal.aborted) throw previous.live.error;
      const live = streaming === true && Boolean(recognizeLive) && (!previous || Boolean(previous.live));
      const language = previous?.language ?? admission?.language ?? status.language;
      if (live && !previous && !admission) admission = reserveLiveAdmission(key, language);
      if (warmRecognizer && profilePending === 0) {
        const trace = traceFor(id, context);
        void runOnProfile(signal => warmRecognizer(language, signal, trace), trace).catch(() => {});
      }
      return {
        admitted: true, language, ticket: previous?.ticket ?? admission?.ticket ?? admissionTicket(key, language),
        ...(live ? { streaming: true } : {}),
      };
    }
  }

  async function* pcmFrames(record, signal) {
    let index = 0;
    for (;;) {
      signal.throwIfAborted();
      const frame = record.chunks.get(index);
      if (frame) {
        record.chunks.delete(index);
        index += 1;
        yield frame;
        continue;
      }
      if (record.result) return;
      const ready = Promise.withResolvers();
      record.live.wake = ready.resolve;
      signal.addEventListener("abort", ready.resolve, { once: true });
      try { await ready.promise; }
      finally {
        signal.removeEventListener("abort", ready.resolve);
        record.live.wake = null;
      }
    }
  }

  function startLive(record, trace) {
    const live = { controller: new AbortController(), revision: 0 };
    record.live = live;
    const started = performance.now();
    live.done = runOnProfile(async profileSignal => {
      const signal = AbortSignal.any([profileSignal, live.controller.signal]);
      signal.throwIfAborted();
      const text = await recognizeLive({
        language: record.language, signal, frames: nextSignal => pcmFrames(record, nextSignal), trace,
        onPreview(text) {
          if (!text || text === live.text) return;
          if (!live.revision) {
            live.firstPreviewAt = performance.now();
            trace?.("voice-dictation-preview-ready", live.firstPreviewAt - started, "succeeded");
          }
          live.text = text;
          live.revision += 1;
        },
      });
      return { text };
    }, trace);
    void live.done.catch(error => {
      live.error = error;
      record.chunks.clear();
      trace?.("voice-dictation-live-settle", performance.now() - started, "failed",
        { reason: live.controller.signal.aborted ? "cancelled-or-idle" : "recognizer-error" });
    });
  }

  function chunk({ id, index, audio, language, ticket, streaming = false, after }, context) {
    const key = keyFor(id, context);
    const live = streaming === true;
    if (!Number.isInteger(index) || index < 0 || index >= (live ? maxLiveChunks : maxChunks) || typeof audio !== "string"
      || !audio.length || audio.length > chunkLimit * 4 / 3 || audio.length % 4
      || !/^[a-z0-9+/]+={0,2}$/iu.test(audio)) {
      throw new Error("Повреждён фрагмент записи диктовки.");
    }
    const admission = liveAdmissions.get(key);
    let record = recordings.get(key);
    if (live && !recognizeLive) throw new Error("Потоковая диктовка недоступна.");
    if (live && !admission && !record?.live) throw new Error("Сеанс диктовки недоступен. Нажми микрофон ещё раз.");
    if (live || admission || record?.ticket || ticket != null || language != null) {
      requireAdmission(key, language, ticket, record ?? admission);
    }
    if (admission?.cancelled) throw admission.cancelled;
    // Chunks from earlier clients omit the admission ticket and language.
    const bytes = Buffer.from(audio, "base64");
    if (live && (bytes.length > liveChunkLimit || bytes.length % 2 !== 0)) {
      throw new Error("Повреждён фрагмент записи диктовки.");
    }
    if (!record) {
      record = registerRecording(key, language);
      if (admission) {
        record.ticket = admission.ticket;
        clearTimeout(admission.expiry);
        liveAdmissions.delete(key);
      }
      if (live) {
        const trace = traceFor(id, context);
        trace?.("voice-dictation-live-first-frame", 0, "succeeded", { encodedBytes: bytes.length });
        startLive(record, trace);
      }
    }
    if (record.live?.controller.signal.aborted) throw record.live.error;
    if (ticket != null && record.language !== language) throw new Error("Язык этой диктовки уже выбран.");
    if (Boolean(record.live) !== live) throw new Error("Формат этой диктовки уже выбран.");
    const preview = record.live;
    const receipt = () => {
      if (!(preview?.revision > (Number.isSafeInteger(after) ? after : 0))) return { accepted: true };
      if (!preview.sentPreview) {
        preview.sentPreview = true;
        traceFor(id, context)?.("voice-dictation-preview-response", performance.now() - preview.firstPreviewAt, "succeeded");
      }
      return { accepted: true, preview: preview.text, revision: preview.revision };
    };
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (record.hashes.has(index)) {
      if (record.hashes.get(index) !== hash) throw new Error("Фрагмент диктовки был заменён.");
      return receipt();
    }
    if (record.live?.error) throw record.live.error;
    if (record.result || (!live && record.size + bytes.length > recordingLimit)) {
      throw new Error("Запись диктовки уже принята или превышает размер запроса Hub.");
    }
    record.chunks.set(index, bytes);
    record.hashes.set(index, hash);
    record.size += bytes.length;
    retain(key, record);
    preview?.wake?.();
    return receipt();
  }

  function finish({ id, count, language, ticket, cancel }, context) {
    const key = keyFor(id, context);
    const record = recordings.get(key);
    const admission = liveAdmissions.get(key);
    if (cancel === true) {
      if (!record) {
        if (!admission) throw new Error("Сеанс диктовки недоступен. Нажми микрофон ещё раз.");
        if (admission.cancelled) return { cancelled: true };
        requireAdmission(key, language, ticket, admission);
        admission.cancelled = new Error("Диктовка отменена.");
        traceFor(id, context)?.("voice-dictation-cancel-before-audio", 0, "succeeded");
        return { cancelled: true };
      }
      if (record.live && !record.result && !record.live.error) {
        abandonLive(key, record, new Error("Диктовка отменена."));
      }
      return { cancelled: true };
    }
    if (!record) throw admission?.cancelled ?? new Error("Запись диктовки не получена.");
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
    clearTimeout(record.expiry);
    const trace = traceFor(id, context);
    trace?.("voice-dictation-audio-ready", 0, "succeeded", { encodedBytes: record.size, chunks: count });
    if (record.live) {
      const stopped = performance.now();
      record.result = record.live.done;
      record.live.wake?.();
      const settled = outcome => {
        trace?.("voice-dictation-live-finish", performance.now() - stopped, outcome);
        retain(key, record);
      };
      void record.result.then(() => settled("succeeded"), () => settled("failed"));
      return record.result;
    }
    const bytes = Buffer.concat(Array.from({ length: count }, (_value, index) => record.chunks.get(index)));
    record.chunks.clear();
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
