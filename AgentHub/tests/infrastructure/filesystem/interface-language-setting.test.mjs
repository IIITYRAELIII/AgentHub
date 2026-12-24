import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { interfaceLocalization } from "../../../assets/web-app/interface-language/index.mjs";
import { loadInterfaceLanguageSetting } from "../../../src/infrastructure/filesystem/interface-language-setting.mjs";

test("the catalog preserves terminology and renders each language with local plural rules", () => {
  const { languages, forLocale, localeFor } = interfaceLocalization;
  assert.equal(languages.length, 6);
  assert.equal(forLocale("ru").text("navigation.workspace"), "Workspace");
  assert.equal(forLocale("en").text("navigation.workspace"), "Workspace");
  assert.equal(forLocale("ru").text("settings.quickMessageTemplates", { count: 2 }), "2 шаблона");
  assert.equal(forLocale("ru").text("settings.quickMessageTemplates", { count: 5 }), "5 шаблонов");
  assert.equal(forLocale("en").text("settings.quickMessageTemplates", { count: 1 }), "1 template");
  assert.equal(forLocale("de").text("telegram.message.new", { agent: "Codex" }), "Neuer Kontext für Codex erstellt.");
  assert.equal(localeFor("system", "fr-CA"), "fr");
  assert.equal(localeFor("system", "zh-SG"), "zh-Hans");
  assert.equal(localeFor("system", "zh-MY"), "zh-Hans");
  assert.equal(localeFor("system", "zh-TW"), "en");
  assert.equal(localeFor("system", "zh-Hant-CN"), "en");
  assert.equal(localeFor("system", "hi-IN"), "en");
  assert.equal(localeFor("es", "de-DE"), "es");
});

test("one installation language is persisted before projection and survives reload", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-locale-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const config = path.join(root, "config.json");
  const options = { systemLanguage: () => "de-DE", protect: async () => {} };
  const existing = await loadInterfaceLanguageSetting(config, undefined, options);
  assert.deepEqual(existing.snapshot(), { value: "ru", language: "ru", revision: 0 });
  const clean = await loadInterfaceLanguageSetting(config, "system", options);
  assert.deepEqual(clean.snapshot(), { value: "system", language: "de", revision: 0 });

  const failure = await loadInterfaceLanguageSetting(config, undefined, {
    ...options, protect: async () => { throw new Error("ACL failed"); },
  });
  await assert.rejects(failure.update("fr"), /ACL failed/u);
  assert.deepEqual(failure.snapshot(), existing.snapshot());
  assert.deepEqual(await readdir(root), []);

  const result = await Promise.all([existing.update("es"), existing.update("fr"), existing.update("fr")]);
  assert.deepEqual(result.map(({ changed, language }) => [changed, language]), [[true, "es"], [true, "fr"], [false, "fr"]]);
  assert.throws(() => existing.update("fr-CA"), /Invalid interface language/u);
  const reopened = await loadInterfaceLanguageSetting(config, "system", options);
  assert.deepEqual(reopened.snapshot(), { value: "fr", language: "fr", revision: 2 });
  assert.deepEqual(JSON.parse(await readFile(path.join(root, "interface-language.json"), "utf8")), { value: "fr", revision: 2 });
});
