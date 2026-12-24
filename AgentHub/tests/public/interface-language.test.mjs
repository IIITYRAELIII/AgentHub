import assert from "node:assert/strict";
import { test } from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("the confirmed installation language switches in place and preserves the composer", { timeout: 20_000 }, async t => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ locale: "es-ES", viewport: { width: 900, height: 850 } });
  t.after(() => browser.close());
  let current = snapshot();
  current.deferredInputs = [{
    provider: "codex", threadId: "thread-a", streamId: "stream-a",
    id: "language-queued", clientUserMessageId: "language-queued",
    state: "paused", manualPaused: true, queueOrder: 1,
    createdAt: "2026-09-04T08:01:00Z", text: "Не меняй исходное сообщение",
  }];
  current.settings.interfaceLanguage = { value: "ru", language: "ru", revision: 0 };
  current.pendingApprovals = [{
    key: "language-question", kind: "async-user-input", streamId: "stream-a",
    threadId: "thread-a", turnId: "language-question-turn", itemId: "language-question-item",
    state: "pending", text: "Сообщение агента", questions: [{ id: "profile", question: "Какой профиль?" }],
  }];
  let releaseWrite;
  const waitWrite = new Promise(resolve => { releaseWrite = resolve; });
  let recordRequest;
  const incoming = new Promise(resolve => { recordRequest = resolve; });
  const diagnostics = await openFixture(page, {
    fixtureSnapshot: current,
    fixtureHistory: {
      provider: "codex", streamId: "stream-a", threadId: "thread-a",
      version: "language-history", items: [{
        id: "language-turn", completed: true, terminalRevision: 1,
        startedAt: "2026-09-04T08:01:00Z", completedAt: "2026-09-04T09:09:00Z",
        messages: [{ role: "agent", itemId: "language-final", phase: "final",
          time: "2026-09-04T09:09:00Z", text: "Содержимое завершённого хода" }],
      }], start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null,
    },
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
  const queued = page.locator('[data-queue-id="language-queued"].queue-item:visible');
  await queued.getByRole("button", { name: "Продолжить" }).waitFor();
  assert.match(await queued.locator(".queue-status").textContent(), /Сообщение на паузе/u);
  const retained = page.locator('[data-turn-id="language-turn"][data-message-id]');
  const duration = retained.locator(".msg-turn-duration");
  await duration.first().waitFor();
  assert.equal(await duration.first().textContent(), "1 ч 8 мин");
  const questionCard = page.locator('.approval[data-approval-id="language-question"]');
  const answer = questionCard.locator("[data-approval-other]");
  await answer.fill("Незаконченный ответ");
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
  await queued.getByRole("button", { name: "Fortsetzen" }).waitFor();
  assert.match(await queued.locator(".queue-status").textContent(), /Nachricht pausiert/u);
  assert.equal(await duration.first().textContent(), "1 Std. 8 Min.");
  assert.equal(await questionCard.locator(".approval-kind").textContent(), "Frage des Agenten");
  assert.equal(await answer.getAttribute("placeholder"), "Deine Antwort");
  assert.equal(await answer.inputValue(), "Незаконченный ответ");
  assert.equal(await retained.locator(".msg-body").first().innerText(), "Содержимое завершённого хода");
  assert.equal(await queued.locator(".queue-text").innerText(), "Не меняй исходное сообщение");
  await page.setViewportSize({ width: 390, height: 850 });
  for (const [locale, label, resume] of [
    ["es", "Idioma de la interfaz", "Reanudar"], ["en", "Interface language", "Resume"],
    ["fr", "Langue de l’interface", "Reprendre"], ["zh-Hans", "界面语言", "继续"],
  ]) {
    await selectLanguage(locale);
    await page.waitForFunction(expected => document.documentElement.lang === expected, locale);
    assert.equal(await page.locator('[data-i18n="settings.interfaceLanguage"]').first().textContent(), label);
    assert.equal(await composer.inputValue(), "Черновик не переводится");
    const queueLabel = page.locator('[data-queue-id="language-queued"].queue-item [data-action="queue-resume"]').first();
    assert.equal(await queueLabel.getAttribute("aria-label"), resume);
  }
  await page.reload();
  await page.waitForFunction(() => {
    const select = document.querySelector("[data-interface-language]");
    return document.documentElement.lang === "zh-Hans" && select?.value === "zh-Hans" && !select.disabled;
  }, undefined, { timeout: 5000 });
  assert.equal(await language.inputValue(), "zh-Hans");
  assert.deepEqual(diagnostics, []);
});
