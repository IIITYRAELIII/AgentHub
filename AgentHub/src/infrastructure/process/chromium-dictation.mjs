import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { launchEmbeddedChromium, waitForEmbeddedChromiumExit } from "./embedded-chromium.mjs";
import { DEFAULT_VOICE_INPUT_LANGUAGE, VOICE_INPUT_LANGUAGES } from "../../domain/voice-input-language.mjs";

const origin = "http://127.0.0.1:48921";
const componentTimeout = "90s";
const provisioningLaunchTimeoutMs = 115_000;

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
  const usable = await Recognition.available(options);
  if (usable !== "available" && !(usable === "downloadable" && await Recognition.install(options))) {
    return { error: "Пакет распознавания Chromium недоступен для " + language + "." };
  }
  const ctx = new AudioContext({ sampleRate: 48_000 });
  const rec = new Recognition();
  const final = [];
  let deadline;
  let stopDelay;
  try {
    const input = Uint8Array.from(atob(audio), char => char.charCodeAt(0));
    const decoded = await ctx.decodeAudioData(input.buffer);
    const stream = ctx.createMediaStreamDestination();
    stream.channelCount = 1;
    const source = ctx.createBufferSource();
    source.buffer = decoded;
    source.connect(stream);
    await ctx.resume();
    rec.lang = language;
    rec.processLocally = true;
    rec.continuous = true;
    return await new Promise(resolve => {
      rec.onaudiostart = () => {
        // Give the bundled SODA service time to initialize on the silent track.
        source.start(ctx.currentTime + 0.9);
      };
      source.onended = () => {
        stopDelay = setTimeout(() => rec.stop(), 1000);
      };
      rec.onresult = event => {
        for (let index = event.resultIndex; index < event.results.length; index += 1) {
          if (event.results[index].isFinal) final[index] = event.results[index][0].transcript.trim();
        }
      };
      rec.onerror = event => {
        if (event.error !== "no-speech") resolve({ error: "Диктовка Chromium завершилась с ошибкой: " + event.error });
      };
      rec.onend = () => resolve({ text: final.filter(Boolean).join(" ") });
      deadline = setTimeout(() => {
        rec.abort();
        resolve({ error: "Chromium не завершил распознавание вовремя." });
      }, Math.ceil(decoded.duration * 1000) + 10_000);
      rec.start(stream.stream.getAudioTracks()[0]);
    });
  } finally {
    clearTimeout(deadline);
    clearTimeout(stopDelay);
    await ctx.close();
  }
}

async function withDictationProfile({ dataDir, language, signal, provision = false }, run) {
  signal.throwIfAborted();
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
  } catch (error) {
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
    await context.close();
    await waitForEmbeddedChromiumExit(context);
  }
}

export async function prepareChromiumDictation({ dataDir, language, signal }) {
  if (await chromiumDictationPackageAvailable({ dataDir, language })) return;
  await withDictationProfile({ dataDir, language, signal, provision: true }, () => {});
  if (!await chromiumDictationPackageAvailable({ dataDir, language })) {
    throw new Error("Не удалось загрузить пакет распознавания Chromium для " + language + ".");
  }
}

export async function recognizeChromiumDictation({ dataDir, bytes, signal, language = DEFAULT_VOICE_INPUT_LANGUAGE }) {
  if (!await chromiumDictationPackageAvailable({ dataDir, language })) {
    throw new Error("Пакет диктовки ещё не загружен. Нажми микрофон, чтобы загрузить его.");
  }
  return withDictationProfile({ dataDir, language, signal }, async context => {
    await context.route("**/*", route => route.request().url() === origin + "/"
      ? route.fulfill({ contentType: "text/html", body: "<!doctype html><meta charset=utf-8>" })
      : route.abort());
    const page = await context.newPage();
    await page.goto(origin);
    const result = await page.evaluate(recognize, { language, audio: bytes.toString("base64") });
    if (result.error) throw new Error(result.error);
    return result.text;
  });
}
