import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, setSelectedTask, bridgeCalls } from "./composer-production.fixture.mjs";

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
  } finally {
    release({ text: "" });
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
