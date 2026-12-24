import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("retained attachment action names follow confirmed Hub language after reopening", { timeout: 25000 }, async t => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ locale: "es-ES", viewport: { width: 1100, height: 850 } });
  page.setDefaultTimeout(7500);
  t.after(() => browser.close());
  let current = snapshot();
  current.settings.interfaceLanguage = { value: "ru", language: "ru", revision: 0 };
  const diagnostics = await openFixture(page, {
    fixtureSnapshot: current,
    fixtureHistory: {
      provider: "codex", streamId: "stream-a", threadId: "thread-a",
      version: "attachment-locale", start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null,
      items: [{
        id: "attachment-turn", completed: true, terminalRevision: 1,
        messages: [{ itemId: "fixture-final", role: "agent", phase: "final", text: "Снимок и архив",
          attachments: [
            { id: "frame.png", name: "Кадр.png", type: "image/png",
              thumbnailUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=" },
            { id: "package.zip", name: "Архив.zip", type: "application/zip", size: 1024 },
          ],
        }],
      }],
    },
    async folderControlHandler({ action, params }) {
      if (action === "snapshot") return current;
      if (action !== "update-setting" || params.name !== "interfaceLanguage") return null;
      const saved = { value: params.value, language: params.value, revision: 1 };
      current = { ...current, version: "fixture-language-" + saved.value, settings: { ...current.settings, interfaceLanguage: saved } };
      return { ...current, setting: { name: "interfaceLanguage", interfaceLanguage: saved } };
    },
  });
  const image = page.locator("button.attachment-image");
  const file = page.locator("button.attachment-file");
  await image.waitFor();
  assert.equal(await image.getAttribute("aria-label"), "Открыть Кадр.png");
  assert.equal(await file.getAttribute("aria-label"), "Открыть Архив.zip");
  await page.locator("[data-interface-language]").evaluate(select => {
    select.value = "en";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.waitForFunction(() => document.documentElement.lang === "en");
  await page.reload();
  await page.waitForFunction(() => document.documentElement.lang === "en");
  await image.waitFor();
  const result = {
    lang: await page.locator("html").getAttribute("lang"),
    imageTitle: await image.getAttribute("title"),
    imageName: await image.getAttribute("aria-label"),
    fileName: await file.getAttribute("aria-label"),
    storedName: await file.locator(".attachment-file-name").textContent(),
  };
  assert.equal(result.imageTitle, "Open image");
  assert.equal(result.lang, "en");
  assert.equal(result.storedName, "Архив.zip");
  assert.deepEqual(diagnostics, []);
  assert.deepEqual([result.imageName, result.fileName], ["Open Кадр.png", "Open Архив.zip"]);
});
