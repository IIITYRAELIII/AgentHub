// Evaluated inside the isolated recognition page in Chrome for Testing.
async function openRecognition({ language }) {
  const Speech = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
  const options = { langs: [language], processLocally: true };
  const availability = await Speech.available(options);
  if (availability !== "available" && !(availability === "downloadable" && await Speech.install(options))) {
    throw new Error("Пакет распознавания Chromium недоступен для " + language + ".");
  }
  const sampleRate = 16_000;
  const frameSamples = sampleRate / 100;
  const track = new MediaStreamTrackGenerator({ kind: "audio" });
  const writer = track.writable.getWriter();
  const rec = new Speech();
  rec.lang = language;
  rec.processLocally = true;
  rec.interimResults = true;
  rec.continuous = true;

  const done = Promise.withResolvers();
  const buffers = [];
  const frame = new Int16Array(frameSamples);
  const started = performance.now();
  const diagnostics = {};
  let wake;
  let ending = false;
  let ended = false;
  let audioReady = false;
  let finalText = "";
  let lastPreview = "";
  let startDeadline;
  let stopDeadline;
  let offset = 0;
  let buffered = 0;
  let peak = 0;

  function settle(outcome, result) {
    if (ended) return;
    ended = true;
    clearTimeout(startDeadline);
    clearTimeout(stopDeadline);
    track.stop();
    diagnostics.result = result;
    diagnostics.peakPermyriad = Math.round(peak * 10_000 / 32768);
    done.resolve({ ...outcome, diagnostics });
    wake?.();
  }

  rec.onaudiostart = () => {
    audioReady = true;
    clearTimeout(startDeadline);
    diagnostics.audioStartedMs = performance.now() - started;
    void window.reportDictationAudioStart(diagnostics.audioStartedMs).catch(() => {});
  };
  rec.onspeechstart = () => { diagnostics.firstSpeechMs ??= performance.now() - started; };
  rec.onresult = event => {
    const parts = Array.from(event.results, result => ({ text: result[0].transcript.trim(), final: result.isFinal }));
    finalText = parts.filter(part => part.final).map(part => part.text).filter(Boolean).join(" ");
    const preview = parts.map(part => part.text).filter(Boolean).join(" ");
    if (!preview || preview === lastPreview) return;
    diagnostics.firstResultMs ??= performance.now() - started;
    lastPreview = preview;
    void window.reportDictationPreview(preview).catch(() => {});
  };
  rec.onerror = ({ error }) => {
    if (error === "no-speech") return;
    settle({ error: "Диктовка Chromium завершилась с ошибкой: " + error }, "recognizer-error");
  };
  rec.onend = () => {
    if (!finalText && peak < 10) {
      settle({ error: "В записи почти нет звука. Проверь выбранный микрофон." }, "near-silence");
      return;
    }
    settle({ text: finalText }, finalText ? "recognized" : "no-final");
  };
  startDeadline = setTimeout(() => {
    settle({ error: "Chromium не открыл аудиодорожку диктовки вовремя." }, "audio-start-timeout");
    rec.abort();
  }, 8_000);
  rec.start(track);

  window.liveDictation = {
    done: done.promise,
    append(base64) {
      if (ended || ending) return;
      const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
      const samples = new Int16Array(bytes.buffer);
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
      buffers.push(samples);
      buffered += samples.length;
      wake?.();
    },
    finish() { ending = true; wake?.(); },
    abort() {
      if (ended) return;
      settle({ error: "Передача диктовки прервалась." }, "aborted");
      rec.abort();
    },
  };
  void (async () => {
    let index = 0;
    // Keep the track clock alive until SODA has actually started receiving audio.
    let tailFrames = 35;
    while (!ended) {
      const opening = !audioReady;
      if (!opening && buffered < frame.length && !ending) {
        await new Promise(resolve => { wake = resolve; });
        wake = null;
        continue;
      }
      if (!opening && ending && !buffered && --tailFrames < 0) break;
      frame.fill(0);
      for (let cursor = 0; !opening && cursor < frame.length && buffered;) {
        const samples = buffers[0];
        const length = Math.min(samples.length - offset, frame.length - cursor);
        frame.set(samples.subarray(offset, offset + length), cursor);
        cursor += length;
        offset += length;
        buffered -= length;
        if (offset === samples.length) {
          buffers.shift();
          offset = 0;
        }
      }
      const audio = new AudioData({
        format: "s16", sampleRate, numberOfFrames: frame.length, numberOfChannels: 1,
        timestamp: index * 10_000, data: frame,
      });
      index += 1;
      try { await writer.write(audio); }
      finally { audio.close(); }
      // Pace the live track and drain startup/network backlog faster than real time.
      await new Promise(resolve => setTimeout(resolve, !opening && (buffered > sampleRate / 2 || ending) ? 4 : 10));
    }
    if (ended) return;
    rec.stop();
    if (!ended) stopDeadline = setTimeout(() => {
      settle({ error: "Chromium не завершил распознавание вовремя." }, "timeout");
      rec.abort();
    }, 8_000);
  })().catch(() => {
    if (ended) return;
    settle({ error: "Не удалось передать запись распознавателю." }, "audio-feed-error");
    rec.abort();
  });
}

export async function recognizeLiveOnPage(page, { language, signal, frames, onPreview, trace }) {
  const started = performance.now();
  const input = new AbortController();
  const inputSignal = AbortSignal.any([signal, input.signal]);
  const abort = () => void page.evaluate(() => window.liveDictation?.abort()).catch(() => {});
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    await page.exposeFunction("reportDictationPreview", onPreview);
    await page.exposeFunction("reportDictationAudioStart", duration =>
      trace?.("voice-dictation-live-audio-started", duration, "succeeded"));
    await page.evaluate(openRecognition, { language });
    signal.throwIfAborted();
    trace?.("voice-dictation-live-engine-ready", performance.now() - started, "succeeded");
    const outcome = page.evaluate(() => window.liveDictation.done);
    const feed = (async () => {
      for await (const frame of frames(inputSignal)) {
        await page.evaluate(data => window.liveDictation.append(data), frame.toString("base64"));
      }
      await page.evaluate(() => window.liveDictation.finish());
      return outcome;
    })();
    const result = await Promise.race([feed, outcome]);
    signal.throwIfAborted();
    trace?.("voice-dictation-live-engine", performance.now() - started, result.text ? "succeeded" : "failed", result.diagnostics);
    if (result.error) throw new Error(result.error);
    return result.text;
  } catch (error) {
    trace?.("voice-dictation-live-error", performance.now() - started, "failed",
      { reason: signal.aborted ? "aborted" : "recognizer-error" });
    throw error;
  } finally {
    input.abort();
    abort();
    signal.removeEventListener("abort", abort);
  }
}
