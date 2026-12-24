import assert from "node:assert/strict";
import { test } from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("the confirmed installation language switches in place and preserves the composer", { timeout: 20_000 }, async t => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ locale: "es-ES", viewport: { width: 900, height: 850 } });
  t.after(() => browser.close());
  let current = snapshot();
  current.settings.interfaceLanguage = { value: "ru", language: "ru", revision: 0 };
  let releaseWrite;
  const waitWrite = new Promise(resolve => { releaseWrite = resolve; });
  let recordRequest;
  const incoming = new Promise(resolve => { recordRequest = resolve; });
  const diagnostics = await openFixture(page, {
    fixtureSnapshot: current,
    async folderControlHandler({ action, params }) {
      if (action === "snapshot") return current;
      if (action !== "update-setting" || params.name !== "interfaceLanguage") return null;
      recordRequest(params);
      await waitWrite;
      const saved = { value: params.value, language: params.value, revision: current.settings.interfaceLanguage.revision + 1 };
      current = { ...current, version: "fixture-language-" + saved.value, settings: { ...current.settings, interfaceLanguage: saved } };
      return { ...current, setting: { name: "interfaceLanguage", interfaceLanguage: saved } };
    },
  });
  const composer = page.locator("[data-composer-input]");
  await composer.fill("Черновик не переводится");
  const language = page.locator("[data-interface-language]");
  const selectLanguage = value => language.evaluate((select, next) => {
    select.value = next;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
  await page.waitForFunction(() => !document.querySelector("[data-interface-language]").disabled);
  await selectLanguage("de");
  try {
    assert.equal((await incoming).value, "de");
    assert.equal(await language.inputValue(), "ru");
    assert.equal(await page.locator("html").getAttribute("lang"), "ru");
  } finally {
    releaseWrite();
  }
  await page.waitForFunction(() => document.documentElement.lang === "de");
  assert.equal(await language.inputValue(), "de");
  assert.equal(await composer.inputValue(), "Черновик не переводится");
  assert.equal(await page.locator('[data-i18n="settings.interfaceLanguage"]').first().textContent(), "Oberflächensprache");
  await page.setViewportSize({ width: 390, height: 850 });
  for (const [locale, label] of [["fr", "Langue de l’interface"], ["zh-Hans", "界面语言"]]) {
    await selectLanguage(locale);
    await page.waitForFunction(expected => document.documentElement.lang === expected, locale);
    assert.equal(await page.locator('[data-i18n="settings.interfaceLanguage"]').first().textContent(), label);
    assert.equal(await composer.inputValue(), "Черновик не переводится");
  }
  await page.reload();
  await page.waitForFunction(() => {
    const select = document.querySelector("[data-interface-language]");
    return document.documentElement.lang === "zh-Hans" && select?.value === "zh-Hans" && !select.disabled;
  }, undefined, { timeout: 5000 });
  assert.equal(await language.inputValue(), "zh-Hans");
  assert.deepEqual(diagnostics, []);
});
