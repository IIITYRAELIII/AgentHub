import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { AsyncUserQuestionService } from "../../src/application/async-user-question-service.mjs";
import { AsyncUserQuestionStore } from "../../src/infrastructure/persistence/async-user-question-store.mjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const { loadThemeRegistry } = createRequire(import.meta.url)("../../theme-registry.cjs");
const registry = loadThemeRegistry(process.env.AGENT_HUB_TEST_WEB_APP_ROOT
  ?? path.resolve(import.meta.dirname, "../../assets/web-app"));

for (const theme of ["nexus", "nexus-sky"]) for (const width of [1280, 390])
test("dialog Markdown, comments and immutable retry at " + width + " in " + theme, { timeout: 45000 }, async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "dialog-comments-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new AsyncUserQuestionStore({ dataDir });
  await store.load();
  const target = { provider: "codex", threadId: "thread-a", streamId: "stream-a" };
  const sent = [];
  const service = new AsyncUserQuestionService({ store, resolveTarget: async () => target,
    sendAnswer: async params => { sent.push(params); return { accepted: sent.length > 1 }; } });
  const long = "длинный текст ".repeat(42);
  const { id } = await service.openDialog({ ...target, title: "Текст", requestId: "quotes",
    text: "## Проверка\n\n**Повтор** и **Повтор**\n\n- [Правило](#/context/rule/builtin-task-requirements)\n- `пример`\n\n" + long + "**конец**",
    questions: [{ title: "Оставить **три** попытки?", options: ["Утверждаю", "Доработать"] }] });
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const mobile = width === 390;
  const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: mobile, hasTouch: mobile });
  page.setDefaultTimeout(5000);
  const initial = snapshot();
  initial.pendingApprovals = service.snapshot();
  const errors = await openFixture(page, { fixtureSnapshot: initial, surface: "web", localWeb: !mobile,
    themeRegistry: { ...registry, themes: registry.themes.filter(item => item.id === theme) },
    beforeNavigation: () => page.route("**/api/control*", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action !== "resolve-approval") return route.fallback();
      try {
        const result = await service.resolve(params.key, params.decision, params);
        await route.fulfill({ json: { ok: true, result } });
      } catch (error) {
        await route.fulfill({ json: { ok: false, error: error.message } });
      }
    }) });
  if (mobile) await page.locator('[data-mobile-dialogs-tab="chat"]').click();
  const card = page.locator(".approval-dialog");
  const body = card.locator(".approval-text").first();
  await body.locator("h2").waitFor();
  assert.equal(await body.locator("li code").innerText(), "пример");
  assert.equal(await body.getByRole("link").getAttribute("href"), "#/context/rule/builtin-task-requirements");
  const click = node => mobile ? node.tap() : node.click();
  assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
  const checkBackdrop = async locator => {
    await locator.waitFor();
    const color = await locator.evaluate(node => getComputedStyle(node).backgroundColor);
    assert.match(color, /^rgb\(/u, "expected an opaque background, got " + color);
  };
  const annotate = async (target, comment, drag = false) => {
    await target.scrollIntoViewIfNeeded();
    if (drag) {
      const box = await target.boundingBox();
      await page.mouse.move(box.x + 1, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 8 });
      await page.mouse.up();
    } else await target.evaluate(node => document.getSelection().selectAllChildren(node));
    const action = card.getByRole("button", { name: "Комментировать" });
    await checkBackdrop(action);
    await click(action);
    const input = card.getByPlaceholder("Твоя правка");
    await input.fill(comment);
    await checkBackdrop(card.locator(".dialog-note"));
    const distance = await card.evaluate(node => {
      const range = [...CSS.highlights.get("dialog-comments")].at(-1);
      return node.querySelector(".dialog-note").getBoundingClientRect().top - Array.from(range.getClientRects()).at(-1).bottom;
    });
    assert.ok(Math.abs(distance) < 10, String(distance));
    await click(card.getByRole("button", { name: "Готово" }));
  };
  await annotate(body.locator("strong").first(), "Убрать");
  await click(card.getByRole("button", { name: "Удалить", exact: true }));
  assert.equal(await card.locator(".dialog-note-row").count(), 0);
  await annotate(body.locator("strong").nth(1), "Второй", !mobile);
  await annotate(body.locator("p").last(), "Сократи");
  await annotate(card.locator("legend strong"), "Пять");
  await click(card.locator(".dialog-note-preview").first());
  await card.getByPlaceholder("Твоя правка").fill("Второй повтор");
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 1 }));
  assert.equal(await card.getByRole("textbox", { name: "Comment on the quote" }).inputValue(), "Второй повтор");
  assert.equal(await card.getByPlaceholder("Your edit").count(), 1);
  assert.equal(await card.getByRole("button", { name: "Done", exact: true }).count(), 1);
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "ru", language: "ru", revision: 2 }));
  await click(card.getByRole("button", { name: "Готово" }));
  await click(card.locator(".question-header"));
  await click(card.locator(".question-header"));
  assert.equal(await card.locator(".dialog-note-row").count(), 3);
  const own = card.getByPlaceholder("Свой ответ");
  await own.fill("Текст");
  await card.getByLabel("Утверждаю").check();
  if (!mobile) {
    await page.locator('[data-stream-task-id="stream-b"]').first().click();
    await card.waitFor({ state: "detached" });
    await page.locator('[data-stream-task-id="stream-a"]').first().click();
    await card.waitFor();
    assert.equal(await card.locator(".dialog-note-row").count(), 3);
    assert.ok(await card.getByLabel("Утверждаю").isChecked());
  }
  assert.equal(await own.inputValue(), "Текст");
  assert.equal(await own.evaluate(node => getComputedStyle(node).textDecorationLine), "line-through");
  await own.fill("Новый");
  assert.equal(await card.getByLabel("Утверждаю").isChecked(), false);
  assert.equal(await own.evaluate(node => getComputedStyle(node).textDecorationLine), "none");
  if (mobile) await own.fill("");
  else await card.getByLabel("Утверждаю").check();
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 3 }));
  const response = page.waitForResponse(r => r.url().includes("/api/control") && r.request().postDataJSON()?.action === "resolve-approval");
  await click(card.getByRole("button", { name: "Send answer" }));
  const failure = await (await response).json();
  assert.match(failure.error, /Приём ответа не подтверждён/u);
  await page.locator("[data-toast]").filter({ hasText: "Answer receipt was not confirmed. Retrying will use the same ID." }).waitFor();
  const current = store.get(id);
  const [a, b, c] = current.answers.comments;
  assert.equal(a.start, "ПроверкаПовтор и ".length);
  assert.match(a.fingerprint, /^[0-9a-f]{64}$/u);
  assert.equal(a.quote, "Повтор");
  assert.equal(a.comment, "Второй повтор");
  assert.equal(b.quote, long + "конец");
  assert.equal(c.part, "0");
  assert.equal(c.quote, "три");
  assert.match(sent[0].text, mobile ? /Согласие не дано/u : /Ответ: Утверждаю/u);
  assert.doesNotMatch(sent[0].text, /Новый|undefined/u);
  const reopened = new AsyncUserQuestionStore({ dataDir });
  await reopened.load();
  await page.evaluate(value => localStorage.setItem("fixture:snapshot", JSON.stringify(value)),
    { ...initial, version: "retry", pendingApprovals: reopened.snapshot() });
  await page.reload();
  if (mobile) await page.locator('[data-mobile-dialogs-tab="chat"]').click();
  await click(card.getByRole("button", { name: "Повторить отправку" }));
  await card.waitFor({ state: "detached" });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0]);
  assert.deepEqual(errors, []);
});

test("tall dialog leaves tabs, Stream header and composer inside chat with two attachments", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1506, height: 900 } });
  const initial = snapshot();
  initial.pendingApprovals = [{ key: "tall", kind: "async-user-input", streamId: "stream-a", state: "pending",
    dialog: { title: "Текст" }, text: "Длинное пояснение. ".repeat(600),
    questions: [{ id: "0", question: "Решение?" }] }];
  const errors = await openFixture(page, { fixtureSnapshot: initial, surface: "web" });
  await page.locator(".approval-dialog").waitFor();
  await page.locator("[data-file-input]").setInputFiles(["a.png", "b.png"].map(name => ({
    name, mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64"),
  })));
  await page.locator("[data-attachments] img").nth(1).waitFor();
  await page.locator("[data-composer-input]").fill("Раз\nДва\nТри\nЧетыре\nПять");
  for (const height of [900, 720, 900]) {
    await page.setViewportSize({ width: 1506, height });
    await page.locator("[data-composer-input]").focus();
    const metrics = await page.evaluate(() => {
      const bounds = selector => document.querySelector(selector).getBoundingClientRect();
      const pane = document.querySelector("[data-approvals]");
      pane.scrollTop = pane.scrollHeight;
      return { top: bounds("[data-chat]").top, bottom: bounds("[data-chat]").bottom,
        tabs: bounds("[data-stream-tabs]").top, header: bounds("[data-stream-chat-header]").bottom,
        dialog: bounds("[data-approvals]").top, scroll: pane.scrollTop, send: bounds("[data-composer-send]").bottom };
    });
    console.log(height, metrics);
    assert.ok(metrics.scroll > 0 && metrics.header <= metrics.dialog + 1);
    assert.ok(metrics.tabs >= metrics.top - 1 && metrics.send <= metrics.bottom + 1);
  }
  assert.deepEqual(errors, []);
});
