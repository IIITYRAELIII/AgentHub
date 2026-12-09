import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { launchEmbeddedChromium, waitForEmbeddedChromiumExit } from "./embedded-chromium.mjs";
import { recognizeLiveOnPage } from "./chromium-dictation-live.mjs";
import { DEFAULT_VOICE_INPUT_LANGUAGE, VOICE_INPUT_LANGUAGES } from "../../domain/voice-input-language.mjs";

const origin = "http://127.0.0.1:48921";
const componentTimeout = "90s";
const provisioningLaunchTimeoutMs = 115_000;
const warmIdleMs = 30_000;

function sodaPreferencePrefix(language) {
  if (!VOICE_INPUT_LANGUAGES.includes(language)) throw new Error("Неизвестный язык голосового ввода");
  const locale = language.startsWith("cmn-") ? "zh-" + language.slice(-2) : language;
  return "soda_" + locale.toLowerCase().replace("-", "_");
}

async function updateJson(file, update) {
  let value;
  try { value = JSON.parse(await readFile(file, "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    value = {};
  }
  update(value);
  await writeFile(file, JSON.stringify(value));
}

function captions(settings) {
  return ((settings.accessibility ??= {}).captions ??= {});
}

async function setupProfile(directory, language, provision) {
  const profile = path.join(directory, "profile");
  await mkdir(path.join(profile, "Default"), { recursive: true });
  await updateJson(path.join(profile, "Default", "Preferences"), prefs => {
    captions(prefs).live_caption_language = language;
    captions(prefs).live_caption_enabled = provision;
  });
  if (!provision) return;
  await updateJson(path.join(profile, "Local State"), state => {
    // Live Caption treats a missing en-US model as first use and falls back to the browser UI locale.
    (state.intl ??= {}).app_locale = DEFAULT_VOICE_INPUT_LANGUAGE;
    const prefs = captions(state);
    prefs.soda_preemptive_download_initiated = true;
    prefs.soda_registered_language_packs = [...new Set([...(prefs.soda_registered_language_packs ?? []), language])];
    // Chromium stores microseconds since 1601.
    prefs[sodaPreferencePrefix(language) + "_scheduled_deletion_time"] = String(
      (BigInt(Date.now()) + 11644473600000n + 30n * 86400000n) * 1000n,
    );
  });
}

export async function chromiumDictationPackageAvailable({ dataDir, language }) {
  const configPref = sodaPreferencePrefix(language) + "_config_path";
  try {
    const state = JSON.parse(await readFile(path.resolve(dataDir, "voice-dictation", "profile", "Local State"), "utf8"));
    const prefs = captions(state);
    if (!prefs.soda_binary_path || !prefs[configPref]) return false;
    await Promise.all([access(prefs.soda_binary_path), access(prefs[configPref])]);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

// Runs in the bundled Chromium. The caller only supplies per-recording audio.
async function recognize({ audio, language }) {
  const Recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
  const options = { langs: [language], processLocally: true };
  if (!Recognition || !("processLocally" in Recognition.prototype)) {
    return { error: "В комплектном Chromium нет локального распознавания речи." };
  }
  const ctx = new AudioContext({ sampleRate: 48_000 });
  const rec = new Recognition();
  const final = [];
  const diagnostics = {};
  const result = (value) => ({ ...value, diagnostics });
  let deadline;
  let track;
  let writer;
  let ended = false;
  let stopTimer;
  let failureStage = "decode";
  try {
    const input = Uint8Array.from(atob(audio), char => char.charCodeAt(0));
    const decodeStarted = performance.now();
    const decoded = await ctx.decodeAudioData(input.buffer);
    diagnostics.decodeMs = performance.now() - decodeStarted;
    diagnostics.audioMs = Math.round(decoded.duration * 1000);
    let samples = decoded.getChannelData(0);
    if (decoded.numberOfChannels > 1) {
      samples = new Float32Array(decoded.length);
      for (let channel = 0; channel < decoded.numberOfChannels; channel += 1) {
        const data = decoded.getChannelData(channel);
        for (let i = 0; i < samples.length; i += 1) samples[i] += data[i] / decoded.numberOfChannels;
      }
    }
    let peak = 0;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    diagnostics.peakPermyriad = Math.round(peak * 10_000);
    if (peak < 0.0003) {
      diagnostics.result = "near-silence";
      return result({ error: "В записи почти нет звука. Проверь выбранный микрофон." });
    }
    const gain = peak < 0.12 ? Math.min(16, 0.4 / peak) : 1;
    const edgeThreshold = Math.min(0.002, peak * 0.02);
    const first = samples.findIndex(sample => Math.abs(sample) >= edgeThreshold);
    const last = samples.findLastIndex(sample => Math.abs(sample) >= edgeThreshold);
    samples = samples.subarray(
      Math.max(0, first - Math.round(decoded.sampleRate * 0.25)),
      Math.min(samples.length, last + 1 + Math.round(decoded.sampleRate * 0.35)),
    );
    diagnostics.fedAudioMs = Math.round(samples.length * 1000 / decoded.sampleRate);
    failureStage = "model";
    const packageStarted = performance.now();
    const usable = await Recognition.available(options);
    const installed = usable === "available" || (usable === "downloadable" && await Recognition.install(options));
    diagnostics.modelReadyMs = performance.now() - packageStarted;
    if (!installed) {
      diagnostics.result = "model-unavailable";
      return result({ error: "Пакет распознавания Chromium недоступен для " + language + "." });
    }

    failureStage = "engine-start";
    const accelerated = typeof MediaStreamTrackGenerator === "function" && typeof AudioData === "function";
    const destination = accelerated ? null : ctx.createMediaStreamDestination();
    track = accelerated ? new MediaStreamTrackGenerator({ kind: "audio" }) : destination.stream.getAudioTracks()[0];
    diagnostics.audioFeed = accelerated ? "frames" : "realtime";
    rec.lang = language;
    rec.processLocally = true;
    rec.continuous = true;
    const engineStarted = performance.now();
    const outcome = await new Promise(resolve => {
      const settle = (value, classification) => {
        if (ended) return;
        ended = true;
        diagnostics.result = classification;
        resolve(value);
      };
      const stopAfter = (ms) => {
        stopTimer = setTimeout(() => { if (!ended) rec.stop(); }, ms);
      };
      rec.addEventListener("audiostart", () => {
        diagnostics.audioStartedMs = performance.now() - engineStarted;
      }, { once: true });
      rec.onspeechstart = () => {
        diagnostics.firstSpeechMs ??= performance.now() - engineStarted;
      };
      rec.onresult = event => {
        for (let index = event.resultIndex; index < event.results.length; index += 1) {
          if (event.results[index].isFinal) final[index] = event.results[index][0].transcript.trim();
        }
        diagnostics.firstResultMs ??= performance.now() - engineStarted;
      };
      rec.onerror = event => {
        if (event.error === "no-speech") {
          diagnostics.noSpeech = true;
          return;
        }
        settle({ error: "Диктовка Chromium завершилась с ошибкой: " + event.error }, "recognizer-error");
      };
      rec.onend = () => {
        const text = final.filter(Boolean).join(" ");
        settle({ text }, text ? "recognized" : diagnostics.noSpeech ? "no-speech" : "no-final");
      };
      deadline = setTimeout(() => {
        settle({ error: "Chromium не завершил распознавание вовремя." }, "timeout");
        rec.abort();
      }, Math.ceil(decoded.duration * 1000) + 10_000);
      if (accelerated) {
        writer = track.writable.getWriter();
      } else {
        destination.channelCount = 1;
        const source = ctx.createBufferSource();
        const mono = ctx.createBuffer(1, samples.length, decoded.sampleRate);
        mono.copyToChannel(samples, 0);
        source.buffer = mono;
        const amplify = ctx.createGain();
        amplify.gain.value = gain;
        source.connect(amplify).connect(destination);
        rec.onaudiostart = () => source.start(ctx.currentTime + 0.9);
        source.onended = () => stopAfter(1000);
        void ctx.resume().catch(() => settle({ error: "Не удалось воспроизвести запись." }, "audio-feed-error"));
      }
      rec.start(track);
      if (!accelerated) return;
      // Chromium accepts 10 ms PCM frames faster than wall time, but an unpaced burst loses recognition results.
      void (async () => {
        const frameLength = ctx.sampleRate / 100;
        const frame = new Float32Array(frameLength);
        const warmupFrames = 50;
        const frames = warmupFrames + Math.ceil(samples.length / frameLength) + 100;
        for (let index = 0; index < frames && !ended; index += 1) {
          const offset = (index - warmupFrames) * frameLength;
          frame.fill(0);
          if (offset >= 0) {
            for (let i = 0; i < frameLength && offset + i < samples.length; i += 1) frame[i] = samples[offset + i] * gain;
          }
          const data = new AudioData({
            format: "f32-planar", sampleRate: ctx.sampleRate, numberOfFrames: frameLength, numberOfChannels: 1,
            timestamp: index * 10_000, data: frame,
          });
          try { await writer.write(data); }
          finally { data.close(); }
          await new Promise(resolve => setTimeout(resolve, offset < 0 ? 10 : 4));
        }
        diagnostics.audioFedMs = performance.now() - engineStarted;
        if (!ended) stopAfter(600);
      })().catch(() => {
        if (ended) return;
        settle({ error: "Не удалось передать запись распознавателю." }, "audio-feed-error");
        rec.abort();
      });
    });
    diagnostics.engineMs = performance.now() - engineStarted;
    return result(outcome);
  } catch {
    diagnostics.result ??= failureStage + "-error";
    return result({ error: "Не удалось обработать запись микрофона." });
  } finally {
    ended = true;
    clearTimeout(deadline);
    clearTimeout(stopTimer);
    track?.stop();
    await ctx.close();
  }
}

async function withDictationProfile({ dataDir, language, signal, provision = false, trace }, run) {
  signal.throwIfAborted();
  const started = performance.now();
  const stage = provision ? "voice-dictation-package-load" : "voice-dictation-browser-open";
  const directory = path.resolve(dataDir, "voice-dictation");
  const browserDirectory = path.resolve(dataDir, "embedded-browser", "browsers");
  await setupProfile(directory, language, provision);
  let componentConfig;
  if (provision) {
    componentConfig = path.join(directory, "components.json");
    await writeFile(componentConfig, JSON.stringify({
      requiredComponents: ["SODA Library", `SODA ${language} Models`],
      requiredComponentsUpdateTimeout: componentTimeout,
    }));
  }
  const launchSignal = provision
    ? AbortSignal.any([signal, AbortSignal.timeout(provisioningLaunchTimeoutMs)])
    : signal;
  launchSignal.throwIfAborted();
  const launch = launchEmbeddedChromium(directory, launchSignal, browserDirectory, {
    componentConfig,
    args: ["--autoplay-policy=no-user-gesture-required", `--lang=${DEFAULT_VOICE_INPUT_LANGUAGE}`],
  });
  let context;
  let stopLaunch;
  try {
    // A fatal Chrome for Testing component timeout may leave Playwright's launch pending after Chrome has exited.
    const interrupted = new Promise((_, reject) => {
      stopLaunch = () => reject(new Error("Chromium не запустился вовремя."));
      launchSignal.addEventListener("abort", stopLaunch, { once: true });
    });
    context = await Promise.race([launch, interrupted]);
    trace?.(stage, performance.now() - started, "succeeded", { browserVersion: context.browser().version() });
  } catch (error) {
    trace?.(stage, performance.now() - started, "failed", { reason: launchSignal.aborted ? "aborted" : "launch-error" });
    if (launchSignal.aborted) {
      void launch.then(async lateContext => {
        await lateContext.close();
        await waitForEmbeddedChromiumExit(lateContext);
      }).catch(() => {});
    }
    throw error;
  } finally {
    launchSignal.removeEventListener("abort", stopLaunch);
  }
  const close = () => void context.close().catch(() => {});
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    return await run(context);
  } finally {
    signal.removeEventListener("abort", close);
    const closeStarted = performance.now();
    try {
      await context.close();
      await waitForEmbeddedChromiumExit(context);
      trace?.("voice-dictation-browser-close", performance.now() - closeStarted, "succeeded");
    } catch (error) {
      trace?.("voice-dictation-browser-close", performance.now() - closeStarted, "failed");
      throw error;
    }
  }
}

export async function prepareChromiumDictation({ dataDir, language, signal, trace }) {
  if (await chromiumDictationPackageAvailable({ dataDir, language })) return;
  await withDictationProfile({ dataDir, language, signal, provision: true, trace }, () => {});
  if (!await chromiumDictationPackageAvailable({ dataDir, language })) {
    throw new Error("Не удалось загрузить пакет распознавания Chromium для " + language + ".");
  }
}

export async function recognizeChromiumDictation({ dataDir, bytes, signal, language = DEFAULT_VOICE_INPUT_LANGUAGE, trace }) {
  if (!await chromiumDictationPackageAvailable({ dataDir, language })) {
    throw new Error("Пакет диктовки ещё не загружен. Нажми микрофон, чтобы загрузить его.");
  }
  return withDictationProfile({ dataDir, language, signal, trace }, context =>
    recognizeOnPage(() => openDictationPage(context), bytes, language, signal, trace));
}

async function openDictationPage(context) {
  await context.route("**/*", route => route.request().url() === origin + "/"
    ? route.fulfill({ contentType: "text/html", body: "<!doctype html><meta charset=utf-8>" })
    : route.abort());
  const page = await context.newPage();
  await page.goto(origin);
  return page;
}

async function recognizeOnPage(getPage, bytes, language, signal, trace) {
  const started = performance.now();
  let result;
  try {
    const page = await getPage();
    result = await page.evaluate(recognize, { language, audio: bytes.toString("base64") });
  } catch (error) {
    trace?.("voice-dictation-engine", performance.now() - started, "failed", { result: signal.aborted ? "aborted" : "page-error" });
    throw error;
  }
  trace?.("voice-dictation-engine", performance.now() - started, result.text ? "succeeded" : "failed", result.diagnostics);
  if (result.error) throw new Error(result.error);
  return result.text;
}

export function createChromiumDictationEngine(dataDir) {
  // The dictation service serializes entry to this profile. A warm page is empty and is used at most once.
  let prepared;

  async function closePrepared() {
    const session = prepared;
    if (!session) return;
    prepared = undefined;
    clearTimeout(session.timer);
    session.release();
    await session.closed;
  }

  async function useRecognitionPage(language, signal, trace, run) {
    const session = prepared;
    if (session?.language !== language || session.expired || session.page.isClosed()) {
      await closePrepared();
      if (!await chromiumDictationPackageAvailable({ dataDir, language })) {
        throw new Error("Пакет диктовки ещё не загружен. Нажми микрофон, чтобы загрузить его.");
      }
      return withDictationProfile({ dataDir, language, signal, trace }, async context =>
        run(() => openDictationPage(context)));
    }
    clearTimeout(session.timer);
    trace?.("voice-dictation-warm-reuse", 0, "succeeded");
    const abort = () => session.release();
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      return await run(() => session.page);
    } finally {
      signal.removeEventListener("abort", abort);
      await closePrepared();
    }
  }

  return {
    async warm(language, signal, trace) {
      // Another language can take the profile for a real operation after Stop.
      // Speculative warming must leave the page reserved for an admitted recording.
      if (prepared && !prepared.expired && !prepared.page?.isClosed()) return;
      await closePrepared();
      const started = performance.now();
      const ready = Promise.withResolvers();
      const idle = Promise.withResolvers();
      const session = { language, release: idle.resolve, expired: false };
      prepared = session;
      session.closed = withDictationProfile({ dataDir, language, signal, trace }, async context => {
        const page = await openDictationPage(context);
        session.timer = setTimeout(() => {
          session.expired = true;
          idle.resolve();
        }, warmIdleMs).unref();
        ready.resolve(page);
        await idle.promise;
      });
      void session.closed.catch(ready.reject);
      try {
        session.page = await ready.promise;
        trace?.("voice-dictation-warm-page", performance.now() - started, "succeeded");
      } catch (error) {
        prepared = undefined;
        trace?.("voice-dictation-warm-page", performance.now() - started, "failed");
        throw error;
      }
    },
    async preparePackage(language, signal, trace) {
      await closePrepared();
      return prepareChromiumDictation({ dataDir, language, signal, trace });
    },
    recognize(bytes, signal, language, trace) {
      return useRecognitionPage(language, signal, trace,
        getPage => recognizeOnPage(getPage, bytes, language, signal, trace));
    },
    recognizeLive(options) {
      const { language, signal, trace } = options;
      return useRecognitionPage(language, signal, trace,
        async getPage => recognizeLiveOnPage(await getPage(), options));
    },
  };
}
