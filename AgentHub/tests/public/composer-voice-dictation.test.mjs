import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot, setSelectedTask, bridgeCalls } from "./composer-production.fixture.mjs";

test("the microphone sits beside Send and updates the composing Stream after navigation", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  let release;
  const finish = new Promise(resolve => { release = resolve; });
  const submissions = [];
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
        if (action === "voice-dictation-package") {
          return route.fulfill({ json: { ok: true, result: { language: "ru-RU", configured: true, installed: true } } });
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
    await composer.fill("Мой черновик");
    await mic.click();
    await page.waitForFunction(() => document.querySelector("[data-composer-voice]").getAttribute("aria-pressed") === "true");
    await mic.click();
    await page.waitForFunction(() => window.audioReleased === true);
    await setSelectedTask(page, "stream-b");
    await composer.fill("Другой поток");
    release({ text: "русская диктовка" });
    await page.waitForFunction(() => document.querySelector("[data-composer-voice]").title === "Голосовой ввод");
    assert.equal(await composer.inputValue(), "Другой поток");
    await setSelectedTask(page, "stream-a");
    assert.equal(await composer.inputValue(), "Мой черновик русская диктовка");
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    assert.deepEqual(submissions.map(item => item.action), [
      "voice-dictation-chunk", "voice-dictation-chunk", "voice-dictation-finish",
    ]);
    assert.equal(new Set(submissions.map(item => item.params.id)).size, 1);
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
  let installed = false;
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
            requests.push(["save", params.value]);
            server.settings.voiceInputLanguage = params.value;
            result = server;
          } else if (action === "voice-dictation-package") {
            requests.push(["package", params.download ?? null]);
            if (params.download) {
              await download;
              installed = true;
            }
            const language = server.settings.voiceInputLanguage ?? "en-US";
            result = { language, configured: server.settings.voiceInputLanguage !== null, installed };
          } else {
            return route.fallback();
          }
          await route.fulfill({ json: { ok: true, result } });
        }),
      });
      return page;
    };
    const first = await newClient();
    const setting = first.locator("[data-voice-input-language]");
    assert.equal(await setting.inputValue(), "en-US");
    assert.match(await setting.evaluate(select => select.closest(".setting-row").previousElementSibling.textContent), /Эффект/u);
    await first.locator("[data-composer-voice]").click();
    const dialog = first.getByRole("dialog", { name: "Язык голосового ввода" });
    await dialog.waitFor();
    assert.equal(await dialog.locator("[data-voice-language-choice]").inputValue(), "en-US");
    await dialog.getByRole("button", { name: "Язык голосового ввода" }).click();
    await dialog.getByRole("option", { name: "Русский" }).click();
    await dialog.getByRole("button", { name: "Сохранить" }).click();
    const offer = first.getByRole("dialog", { name: "Загрузить пакет диктовки?" });
    await offer.waitFor();
    assert.equal(server.settings.voiceInputLanguage, "ru-RU");
    assert.equal(await first.evaluate(() => window.micRequests), 0);
    await offer.getByRole("button", { name: "Загрузить" }).click();
    await first.waitForFunction(() => document.querySelector("[data-composer-voice]").title === "Загружаю пакет диктовки…");
    assert.equal(await first.evaluate(() => window.micRequests), 0);
    completeDownload();
    await first.waitForFunction(() => window.micRequests === 1);
    assert.deepEqual(requests, [["package", null], ["save", "ru-RU"], ["package", null], ["package", "ru-RU"]]);

    const second = await newClient();
    assert.equal(await second.locator("[data-voice-input-language]").inputValue(), "ru-RU");
    await second.locator("[data-composer-voice]").click();
    await second.waitForFunction(() => window.micRequests === 1);
    assert.equal(await second.locator("[data-voice-language-dialog]").isVisible(), false);
    assert.deepEqual(requests.at(-1), ["package", null]);

    await second.locator('[data-panel-open="settings"]:visible').first().click();
    const languageButton = second.locator("[data-settings-panel]").getByRole("button", { name: "Язык голосового ввода" });
    await languageButton.click();
    const menuId = await languageButton.getAttribute("aria-controls");
    await second.locator(`#${menuId}`).getByRole("option", { name: "Английский" }).click();
    await second.waitForFunction(() => !document.querySelector("[data-voice-input-language]").disabled);
    assert.deepEqual(requests.at(-1), ["save", "en-US"]);
    assert.equal(server.settings.voiceInputLanguage, "en-US");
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
