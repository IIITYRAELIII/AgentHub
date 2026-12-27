import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { launchBrowser, openFixture, snapshot, setSelectedTask, bridgeCalls } from "./composer-production.fixture.mjs";
import { AgentPreferencesStore } from "../../src/application/agent-preferences-store.mjs";
import { createVoiceDictationService } from "../../src/application/voice-dictation-service.mjs";
import { openVoiceCapture } from "../../VSCodeExtension/voice-capture.js";

test("the microphone sits beside Send and updates the composing Stream after navigation", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  let release;
  const finish = new Promise(resolve => { release = resolve; });
  const submissions = [];
  let recordingId;
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "mediaDevices", {
        value: { getUserMedia: async () => ({
          getTracks: () => [{ stop: () => { window.audioReleased = true; } }],
        }) },
      });
      window.MediaRecorder = class extends EventTarget {
        static isTypeSupported() { return true; }
        mimeType = "audio/webm";
        start() { this.state = "recording"; }
        stop() {
          this.state = "inactive";
          this.dispatchEvent(new BlobEvent("dataavailable", { data: new Blob([new Uint8Array(30_000)]) }));
          this.dispatchEvent(new Event("stop"));
        }
      };
    });
    await openFixture(page, {
      surface: "web",
      fixtureOrigin: "https://agent-hub.test",
      beforeNavigation: () => page.route("**/api/control", async route => {
        const { action, params } = route.request().postDataJSON();
        if (!action.startsWith("voice-dictation-")) return route.fallback();
        if (action === "voice-dictation-start") {
          recordingId = params.id;
          return route.fulfill({ json: { ok: true, result: { admitted: true, language: "ru-RU", ticket: "test-ticket" } } });
        }
        submissions.push({ action, params });
        const result = action === "voice-dictation-finish" ? await finish : { accepted: true };
        await route.fulfill({ json: { ok: true, result } });
      }),
    });
    const composer = page.locator("[data-composer-input]");
    const mic = page.locator("[data-composer-voice]");
    const send = page.locator("[data-composer-send]");
    const [micBox, sendBox] = await Promise.all([mic.boundingBox(), send.boundingBox()]);
    assert(micBox && sendBox && micBox.x + micBox.width <= sendBox.x + 1);
    const ring = () => mic.evaluate(button => {
      const style = getComputedStyle(button, "::before");
      return { animation: style.animationName, duration: style.animationDuration, fill: style.backgroundImage };
    });
    assert.equal((await ring()).animation, "none");
    await composer.fill("Мой черновик");
    await mic.click();
    await page.waitForFunction(() => document.querySelector("[data-composer-voice]").getAttribute("aria-pressed") === "true");
    assert.equal(await mic.getAttribute("aria-label"), "Завершить запись");
    await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 1 }));
    assert.equal(await mic.getAttribute("aria-label"), "Stop recording");
    const activeRing = await ring();
    assert.equal(activeRing.duration, "0.8s");
    await page.waitForFunction(fill => getComputedStyle(document.querySelector("[data-composer-voice]"), "::before").backgroundImage !== fill, activeRing.fill);
    assert.deepEqual(await mic.boundingBox(), micBox);
    await page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal((await ring()).animation, "none");
    assert.equal(await mic.getAttribute("aria-pressed"), "true");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await mic.click();
    await page.waitForFunction(() => window.audioReleased === true);
    assert.equal((await ring()).animation, "none");
    await setSelectedTask(page, "stream-b");
    await composer.fill("Другой поток");
    release({ text: "русская диктовка" });
    await page.waitForFunction(() => document.querySelector("[data-composer-voice]").title === "Voice input");
    assert.equal(await composer.inputValue(), "Другой поток");
    await setSelectedTask(page, "stream-a");
    assert.equal(await composer.inputValue(), "Мой черновик русская диктовка");
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    assert.deepEqual(submissions.map(item => item.action), [
      "voice-dictation-chunk", "voice-dictation-chunk", "voice-dictation-finish",
    ]);
    assert.deepEqual(new Set(submissions.map(item => item.params.id)), new Set([recordingId]));
    assert.equal(submissions[0].params.ticket, "test-ticket");
    assert.equal(submissions.at(-1).params.language, "ru-RU");
  } finally {
    release({ text: "" });
    await browser.close();
  }
});

test("first microphone use saves a shared language before offering the package download", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const server = snapshot();
  server.settings.voiceInputLanguages = ["en-US", "ru-RU"];
  server.settings.voiceInputLanguage = null;
  const requests = [];
  const installed = new Set(["en-US"]);
  let completeDownload;
  const download = new Promise(resolve => { completeDownload = resolve; });
  try {
    const newClient = async () => {
      const page = await browser.newPage();
      page.setDefaultTimeout(7000);
      await page.addInitScript(() => {
        window.micRequests = 0;
        Object.defineProperty(navigator, "mediaDevices", {
          value: { getUserMedia: async () => {
            window.micRequests += 1;
            throw new DOMException("Test permission denied", "NotAllowedError");
          } },
        });
      });
      await openFixture(page, {
        surface: "web",
        fixtureOrigin: "https://agent-hub.test",
        fixtureSnapshot: server,
        beforeNavigation: () => page.route("**/api/control", async route => {
          const { action, params } = route.request().postDataJSON();
          let result;
          if (action === "update-setting" && params.name === "voiceInputLanguage") {
            const changed = !params.initialize || server.settings.voiceInputLanguage == null;
            requests.push([params.initialize ? "initialize" : "save", params.value]);
            if (changed) server.settings.voiceInputLanguage = params.value;
            result = { ...server, setting: { name: params.name, value: params.value, changed } };
          } else if (action === "voice-dictation-start") {
            requests.push(["start"]);
            const language = server.settings.voiceInputLanguage ?? "en-US";
            const configured = server.settings.voiceInputLanguage !== null;
            result = { language, configured, installed: installed.has(language), admitted: configured && installed.has(language), ticket: "test-ticket" };
          } else if (action === "voice-dictation-package") {
            if (params.download) {
              requests.push(["download", params.download]);
              await download;
              installed.add(params.download);
            } else requests.push(["package-status"]);
            const language = server.settings.voiceInputLanguage;
            result = { language, configured: true, installed: installed.has(language) };
          } else {
            return route.fallback();
          }
          await route.fulfill({ json: { ok: true, result } });
        }),
      });
      return page;
    };
    const first = await newClient();
    await first.locator('[data-panel-open="settings"]:visible').first().click();
    const settings = first.getByRole("dialog", { name: "Настройки", exact: true });
    const streams = settings.locator("section").filter({
      has: first.getByRole("heading", { name: "Потоки", exact: true }),
    });
    const effect = streams.getByRole("group", { name: "Эффект активности и готового ответа потока" });
    const readyRead = streams.getByRole("group", { name: "Снятие отметок готовых ответов" });
    const setting = streams.locator("[data-voice-input-language]");
    const languageLabel = streams.getByText("Язык голосового ввода", { exact: true });
    assert.equal(await setting.inputValue(), "en-US");
    const [effectBox, readyReadBox, languageBox] = await Promise.all([
      effect.boundingBox(), readyRead.boundingBox(), languageLabel.boundingBox(),
    ]);
    assert.ok(effectBox && readyReadBox && languageBox);
    assert.ok(effectBox.y + effectBox.height <= readyReadBox.y);
    assert.ok(readyReadBox.y + readyReadBox.height <= languageBox.y);
    await settings.locator("[data-panel-close]").click();
    await settings.waitFor({ state: "hidden" });
    await first.locator("[data-composer-voice]").click();
    const dialog = first.getByRole("dialog", { name: "Язык голосового ввода" });
    await dialog.waitFor();
    assert.equal(server.settings.voiceInputLanguage, "en-US");
    await dialog.getByText("Вы можете изменить язык в настройках", { exact: true }).waitFor();
    assert.equal(await dialog.locator("[data-voice-language-choice]").inputValue(), "en-US");
    await dialog.getByRole("button", { name: "Язык голосового ввода" }).click();
    await dialog.getByRole("option", { name: "Русский" }).click();
    await dialog.getByRole("button", { name: "Сохранить" }).click();
    const offer = first.getByRole("dialog", { name: "Загрузить пакет диктовки?" });
    await offer.waitFor();
    assert.equal(server.settings.voiceInputLanguage, "ru-RU");
    assert.equal(await first.evaluate(() => window.micRequests), 0);
    const confirmLanguage = (language, revision) => first.evaluate(({ language, revision }) => {
      window.AgentHubInterfaceLanguage.accept({ value: language, language, revision });
    }, { language, revision });
    await confirmLanguage("en", 1);
    const translatedOffer = first.getByRole("dialog", { name: "Download the dictation package?" });
    assert.match(await translatedOffer.innerText(), /Russian\. The package will be downloaded to the Hub server\./u);
    assert.equal(server.settings.voiceInputLanguage, "ru-RU");
    assert.equal(await translatedOffer.getByRole("button", { name: "Download", exact: true }).count(), 1);
    await confirmLanguage("ru", 2);
    await offer.getByRole("button", { name: "Загрузить" }).click();
    await first.waitForFunction(() => document.querySelector("[data-composer-voice]").title === "Загружаю пакет диктовки…");
    assert.equal(await first.evaluate(() => window.micRequests), 0);
    completeDownload();
    await first.waitForFunction(() => window.micRequests === 1);
    assert.deepEqual(requests, [["start"], ["initialize", "en-US"], ["save", "ru-RU"], ["start"], ["download", "ru-RU"], ["start"]]);

    const second = await newClient();
    assert.equal(await second.locator("[data-voice-input-language]").inputValue(), "ru-RU");
    await second.locator("[data-composer-voice]").click();
    await second.waitForFunction(() => window.micRequests === 1);
    assert.equal(await second.locator("[data-voice-language-dialog]").isVisible(), false);
    assert.deepEqual(requests.at(-1), ["start"]);

    await second.locator('[data-panel-open="settings"]:visible').first().click();
    const languageButton = second.locator("[data-settings-panel]").getByRole("button", { name: "Язык голосового ввода" });
    await languageButton.click();
    const menuId = await languageButton.getAttribute("aria-controls");
    await second.locator(`#${menuId}`).getByRole("option", { name: "Английский" }).click();
    await second.waitForFunction(() => !document.querySelector("[data-voice-input-language]").disabled);
    assert.deepEqual(requests.slice(-2), [["save", "en-US"], ["package-status"]]);
    assert.equal(server.settings.voiceInputLanguage, "en-US");

    installed.delete("ru-RU");
    await languageButton.click();
    await second.locator(`#${menuId}`).getByRole("option", { name: "Русский" }).click();
    const settingsOffer = second.getByRole("dialog", { name: "Загрузить пакет диктовки?" });
    await settingsOffer.waitFor();
    assert.equal(server.settings.voiceInputLanguage, "ru-RU");
    await settingsOffer.getByRole("button", { name: "Загрузить" }).click();
    await second.waitForFunction(() => !document.querySelector("[data-voice-input-language]").disabled);
    assert.deepEqual(requests.slice(-3), [["save", "ru-RU"], ["package-status"], ["download", "ru-RU"]]);
    assert.equal(await second.evaluate(() => window.micRequests), 1);

    server.settings.voiceInputLanguage = null;
    const fresh = await newClient();
    const mic = fresh.locator("[data-composer-voice]");
    await mic.click();
    await fresh.getByRole("dialog", { name: "Язык голосового ввода" }).getByRole("button", { name: "Отмена" }).click();
    assert.equal(server.settings.voiceInputLanguage, "en-US");
    assert.equal(await fresh.evaluate(() => window.micRequests), 0);
    await fresh.reload();
    await mic.click();
    await fresh.waitForFunction(() => window.micRequests === 1);
    assert.equal(await fresh.locator("[data-voice-language-dialog]").isVisible(), false);
    const otherDevice = await newClient();
    await otherDevice.locator("[data-composer-voice]").click();
    await otherDevice.waitForFunction(() => window.micRequests === 1);
    assert.equal(await otherDevice.locator("[data-voice-language-dialog]").isVisible(), false);
  } finally {
    completeDownload();
    await browser.close();
  }
});

test("the mobile composer keeps the microphone in its right-hand actions", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await openFixture(page, { surface: "web", fixtureOrigin: "https://agent-hub.test" });
    await page.locator("[data-mobile-dialogs-enabled] .composer-primary-actions [data-composer-voice]").waitFor();
    const [mic, send] = await Promise.all([
      page.locator("[data-composer-voice]").boundingBox(),
      page.locator("[data-composer-send]").boundingBox(),
    ]);
    assert(mic && send && mic.width >= 44 && mic.x + mic.width <= send.x + 1);
    assert(send.x + send.width <= 391);
  } finally { await browser.close(); }
});

test("two clients switch the language before admission and during an admitted recording", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const prefs = new AgentPreferencesStore({ normalizeCodexModel: value => value });
  prefs.setVoiceInputLanguage("ru-RU");
  const server = snapshot();
  server.settings.voiceInputLanguages = ["en-US", "ru-RU"];
  server.settings.voiceInputLanguage = prefs.voiceInputLanguage;
  const installed = new Set();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const recognized = [];
  const dictation = createVoiceDictationService({
    getLanguage: () => prefs.voiceInputLanguage,
    packageAvailable: locale => installed.has(locale),
    async preparePackage(locale) {
      if (locale === "ru-RU") {
        started.resolve();
        await release.promise;
      }
      installed.add(locale);
    },
    recognize(_bytes, _signal, locale) {
      recognized.push(locale);
      return "synthetic transcript";
    },
  });
  try {
    const openClient = async (deviceId, recording = false) => {
      const page = await browser.newPage();
      page.setDefaultTimeout(7500);
      if (recording) await page.addInitScript(() => {
        window.micRequests = 0;
        Object.defineProperty(navigator, "mediaDevices", {
          value: { getUserMedia: async () => {
            window.micRequests += 1;
            return { getTracks: () => [{ stop() {} }] };
          } },
        });
        window.MediaRecorder = class extends EventTarget {
          static isTypeSupported() { return true; }
          mimeType = "audio/webm";
          start() { this.state = "recording"; }
          stop() {
            this.state = "inactive";
            this.dispatchEvent(new BlobEvent("dataavailable", { data: new Blob([new Uint8Array(64)]) }));
            this.dispatchEvent(new Event("stop"));
          }
        };
      });
      await openFixture(page, {
        surface: "web",
        fixtureOrigin: "https://agent-hub.test",
        fixtureSnapshot: server,
        beforeNavigation: () => page.route("**/api/control", async route => {
          const { action, params } = route.request().postDataJSON();
          const actor = { source: "trusted-device", userId: "owner", deviceId };
          let result;
          try {
            if (action === "voice-dictation-package") result = await dictation.languagePackage(params);
            else if (action === "voice-dictation-start") result = await dictation.start(params, actor);
            else if (action === "voice-dictation-chunk") result = dictation.chunk(params, actor);
            else if (action === "voice-dictation-finish") result = await dictation.finish(params, actor);
            else if (action === "update-setting" && params.name === "voiceInputLanguage") {
              prefs.setVoiceInputLanguage(params.value);
              server.settings.voiceInputLanguage = prefs.voiceInputLanguage;
              result = server;
            } else return route.fallback();
            await route.fulfill({ json: { ok: true, result } });
          } catch (error) {
            await route.fulfill({ status: 400, json: { ok: false, error: error.message } });
          }
        }),
      });
      return page;
    };
    const first = await openClient("a", true);
    const second = await openClient("b");
    await second.locator('[data-panel-open="settings"]:visible').first().click();
    const languageButton = second.locator("[data-settings-panel]").getByRole("button", { name: "Язык голосового ввода" });
    const setLanguage = async (label, locale, missing = false) => {
      await languageButton.click();
      const menuId = await languageButton.getAttribute("aria-controls");
      await second.locator(`#${menuId}`).getByRole("option", { name: label }).click();
      if (missing) {
        const downloadOffer = second.getByRole("dialog", { name: "Загрузить пакет диктовки?" });
        assert.match(await downloadOffer.innerText(), new RegExp(label, "u"));
        assert.equal(prefs.voiceInputLanguage, locale);
        await downloadOffer.getByRole("button", { name: "Отмена" }).click();
      }
      await second.waitForFunction(value => {
        const select = document.querySelector("[data-voice-input-language]");
        return !select.disabled && select.value === value;
      }, locale);
      assert.equal(prefs.voiceInputLanguage, locale);
    };
    const mic = first.locator("[data-composer-voice]");
    const composer = first.locator("[data-composer-input]");
    await composer.fill("draft before");
    await mic.click();
    const offer = first.getByRole("dialog", { name: "Загрузить пакет диктовки?" });
    assert.match(await offer.innerText(), /Русский/u);
    await offer.getByRole("button", { name: "Загрузить" }).click();
    await started.promise;
    await setLanguage("Английский", "en-US", true);
    release.resolve();

    await offer.waitFor();
    assert.match(await offer.innerText(), /Английский/u);
    assert.equal(await first.evaluate(() => window.micRequests), 0);
    assert.deepEqual([...installed], ["ru-RU"]);
    assert.deepEqual(recognized, []);

    await offer.getByRole("button", { name: "Загрузить" }).click();
    await first.waitForFunction(() => document.querySelector("[data-composer-voice]").getAttribute("aria-pressed") === "true");
    assert.equal(await first.evaluate(() => window.micRequests), 1);
    await setLanguage("Русский", "ru-RU");
    await mic.click();
    await first.waitForFunction(() => document.querySelector("[data-composer-input]").value === "draft before synthetic transcript");
    assert.deepEqual(recognized, ["en-US"]);
    assert.equal(prefs.voiceInputLanguage, "ru-RU");
  } finally {
    release.resolve();
    await browser.close();
  }
});

for (const streaming of [false, true]) test(
  `VS Code releases a rejected ${streaming ? "live" : "legacy"} dictation and retries the original after a lost reply`,
  { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const abort = new AbortController();
  const actor = { source: "desktop-control" };
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const recognised = [];
  const uploaded = [];
  const finishes = [];
  const recognize = value => {
    recognised.push(value);
    if (!value) throw new Error("В записи почти нет звука.");
    return "Текст второй записи";
  };
  const service = createVoiceDictationService({
    getLanguage: () => "ru-RU",
    packageAvailable: () => true,
    recognize: bytes => recognize(bytes[0]),
    async recognizeLive({ frames, signal, onPreview }) {
      let heard = false;
      for await (const frame of frames(signal)) {
        heard ||= frame.some(byte => byte !== 0);
        onPreview("Промежуточный текст");
      }
      return recognize(heard ? 8 : 0);
    },
  });
  let loseResult = true;
  const interfaceLanguage = streaming ? "en" : "ru";
  const bridge = {
    async control(action, params) {
      assert.equal(params.language, "ru-RU");
      let result;
      try {
        if (action === "voice-dictation-chunk") {
          uploaded.push([params.id, params.audio]);
          return service.chunk(params, actor);
        }
        assert.equal(action, "voice-dictation-finish");
        if (!params.cancel) finishes.push([params.id, params.count]);
        result = await service.finish(params, actor);
      } catch (error) {
        throw Object.assign(new Error(error.message), { desktopControlRejected: true });
      }
      if (!params.cancel && loseResult) {
        loseResult = false;
        throw new Error("Тестовая потеря ответа Hub");
      }
      return result;
    },
  };
  const openWindow = async (value) => {
    const id = randomUUID();
    const admission = await service.start({ id, streaming }, actor);
    const opened = Promise.withResolvers();
    const capture = openVoiceCapture({
      bridge, runtimeRoot: root, signal: abort.signal,
      recordingId: id, language: admission.language, interfaceLanguage, ticket: admission.ticket, streaming,
      openExternal(url) { opened.resolve(url); return true; },
    });
    void capture.catch(() => {});
    const page = await browser.newPage();
    await page.addInitScript(({ sample, streaming }) => {
      Object.defineProperty(navigator, "mediaDevices", {
        value: { getUserMedia: async () => {
          window.microphoneOpenCount = (window.microphoneOpenCount ?? 0) + 1;
          if (streaming) {
            const audio = new AudioContext({ sampleRate: 16_000 });
            const destination = audio.createMediaStreamDestination();
            const source = audio.createConstantSource();
            source.offset.value = sample / 32;
            source.connect(destination);
            source.start();
            await audio.resume();
            window.testVoiceAudio = audio;
            return destination.stream;
          }
          return { getTracks: () => [{ stop() {} }] };
        } },
      });
      window.MediaRecorder = class extends EventTarget {
        static isTypeSupported() { return true; }
        mimeType = "audio/webm";
        start() { this.state = "recording"; }
        stop() {
          this.state = "inactive";
          this.dispatchEvent(new BlobEvent("dataavailable", { data: new Blob([new Uint8Array([sample])]) }));
          this.dispatchEvent(new Event("stop"));
        }
      };
    }, { sample: value, streaming });
    await page.goto(await opened.promise);
    assert.equal(await page.locator("html").getAttribute("lang"), interfaceLanguage);
    assert.equal(await page.title(), streaming ? "Dictation in Agent Hub" : "Диктовка в Agent Hub");
    await page.getByRole("button", { name: streaming ? "Record" : "Записать" }).click();
    if (streaming) await page.locator("[data-voice-preview]").waitFor();
    await page.getByRole("button", { name: streaming ? "Transcribe" : "Распознать" }).click();
    return { id, page, capture };
  };
  try {
    const first = await openWindow(0);
    await assert.rejects(first.capture, /почти нет звука/u);
    await first.page.getByRole("status").filter({
      hasText: streaming ? "You can start a new recording in VS Code" : "Новую запись можно начать в VS Code",
    }).waitFor();
    assert.equal(await first.page.locator("button").isVisible(), false);
    const second = await openWindow(8);
    const retry = second.page.getByRole("button", { name: streaming ? "Retry upload" : "Повторить отправку" });
    await retry.waitFor();
    const firstUploadCount = uploaded.length;
    await retry.click();
    assert.deepEqual(await second.capture, { text: "Текст второй записи" });
    assert.equal(await second.page.evaluate(() => window.microphoneOpenCount), 1);
    assert.notEqual(first.id, second.id);
    if (streaming) {
      assert.equal(uploaded.length, firstUploadCount);
      assert.deepEqual(finishes.at(-1), finishes.at(-2));
    } else {
      assert.deepEqual(uploaded, [[first.id, "AA=="], [second.id, "CA=="], [second.id, "CA=="]]);
    }
    assert.deepEqual(recognised, [0, 8]);
  } finally {
    abort.abort();
    await browser.close();
  }
});
