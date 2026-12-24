import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { launchBrowser, snapshot } from "./composer-production.fixture.mjs";
import { openClientEventFixture } from "./client-event.fixture.mjs";
import { createDesktopControlRouter } from "../../src/interfaces/desktop/desktop-control-router.mjs";
import { serverPageSnapshot } from "../../src/interfaces/web/server-page.mjs";

const source = await readFile(new URL("../../assets/web-app/bug-report-flow.js", import.meta.url), "utf8");
const context = vm.createContext({ window: {}, URL });
vm.runInContext(source, context);
const flow = context.window.AgentHubBugReportFlow;

test("bug report remains visible while GitHub publication is pending", () => {
  assert.deepEqual({ ...flow.pending() }, {
    sending: true,
    formHidden: false,
    expanded: true,
    statusKey: "feedback.pending",
    statusState: "pending",
    focus: false,
  });
});

test("failed publication keeps the draft form open and focusable", () => {
  assert.deepEqual({ ...flow.complete({ error: "Сеть недоступна" }) }, {
    sending: false,
    formHidden: false,
    expanded: true,
    status: "Сеть недоступна",
    statusState: "error",
    focus: true,
  });
});

test("successful publication closes the form with the exact issue link", () => {
  const issueUrl = "https://github.com/IIITYRAELIII/AgentHub/issues/42";
  const result = flow.complete({ issueUrl, issueNumber: 42 });
  assert.equal(result.formHidden, true);
  assert.equal(result.published, true);
  assert.equal(result.link.url, issueUrl);
  assert.equal(flow.complete({ issueUrl: "https://other.invalid/issues/42", issueNumber: 42 }).formHidden, false);
});

test("settings feedback requires a GitHub account, retains refused drafts and exposes the published issue", { timeout: 40_000 }, async () => {
  const browser = await launchBrowser();
  const issueUrl = "https://github.com/IIITYRAELIII/AgentHub/issues/42";
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.setDefaultTimeout(6000);
      const initial = snapshot();
      initial.server = { githubAccount: { status: "disconnected", account: null } };
      const errors = await openClientEventFixture(page, { fixtureSnapshot: initial, surface: "web", localWeb: true });
      const requests = [];
      const navigations = [];
      await page.context().route("https://github.com/IIITYRAELIII/AgentHub/issues/**", async route => {
        assert.equal(route.request().method(), "GET");
        const url = new URL(route.request().url());
        assert.equal(url.pathname, "/IIITYRAELIII/AgentHub/issues/42");
        navigations.push(url);
        return route.fulfill({ contentType: "text/html", body: "<title>Mock GitHub</title>" });
      });
      await page.route("**/api/control", async route => {
        const request = route.request().postDataJSON();
        if (request?.action !== "submit-bug-report") return route.fallback();
        requests.push(request);
        const result = [
          { error: "GitHub отклонил публикацию (403)." },
          { error: "GitHub не подтвердил создание issue.", unknown: true },
        ][requests.length - 1] ?? { issueUrl, issueNumber: 42 };
        return route.fulfill({ json: { ok: true, result } });
      });
      if (width < 860) {
        await page.locator('[data-mobile-dialogs-tab="more"]').click();
        await page.locator("[data-mobile-more-sheet]").getByRole("button", { name: "Настройки AgentHub", exact: true }).click();
      } else await page.locator('[data-panel-open="settings"]').click();
      await page.getByRole("button", { name: "Сообщить о баге" }).click();
      const form = page.locator("[data-bug-report-form]");
      const submit = form.getByRole("button", { name: "Опубликовать на GitHub" });
      const title = form.getByRole("textbox", { name: "Заголовок" });
      const text = form.getByRole("textbox", { name: "Что произошло" });
      await form.getByText("Войдите в GitHub", { exact: false }).waitFor();
      assert.equal(await submit.isDisabled(), true);
      assert.equal(await form.getByRole("button", { name: "Подготовить со скриншотами" }).count(), 0);
      await title.fill("Исчез ползунок");
      await text.fill("Шаги воспроизведения.");
      await form.dispatchEvent("submit");
      assert.equal(requests.length, 0);
      const { githubAccount: recovering } = serverPageSnapshot({ githubAccount: {
        status: "recovering", account: { id: 7, login: "test-author", name: "Test", email: "test@example.invalid" },
      } });
      await page.evaluate(githubAccount => window.AgentHub.setGitHubAccount(githubAccount), recovering);
      await form.getByText("Автор в GitHub: test-author. Восстанавливаем доступ к GitHub.", { exact: true }).waitFor();
      assert.equal(await form.getByText("Войдите в GitHub", { exact: false }).count(), 0);
      assert.equal(await submit.isDisabled(), true);
      assert.match(await page.locator("[data-github-account]").textContent(), /Доступ временно потерян/u);
      assert.equal(await title.inputValue(), "Исчез ползунок");
      await page.evaluate(() => {
        const githubAccount = { status: "connected", account: { id: 7, login: "test-author" } };
        window.__agentHubFixture.snapshot.server.githubAccount = githubAccount;
        window.AgentHub.setGitHubAccount(githubAccount);
      });
      await form.getByText("Автор в GitHub: test-author").waitFor();
      await submit.click();
      const status = page.locator("[data-bug-report-status]");
      await status.getByText("GitHub отклонил публикацию (403).", { exact: true }).waitFor();
      const refusal = await status.evaluate(node => {
        const box = node.getBoundingClientRect();
        return { focused: document.activeElement === node, top: box.top, bottom: box.bottom, height: innerHeight,
          active: document.activeElement?.outerHTML.slice(0, 130) };
      });
      assert.ok(refusal.focused && refusal.top >= 0 && refusal.bottom <= refusal.height, JSON.stringify({ width, refusal }));
      assert.equal(await title.inputValue(), "Исчез ползунок");
      assert.equal(await text.inputValue(), "Шаги воспроизведения.");
      assert.equal(requests.length, 1);
      const { clientTiming, clientTraceId, reportId, ...sent } = requests[0].params;
      assert.equal(clientTraceId, reportId);
      assert.deepEqual(sent, { title: "Исчез ползунок", text: "Шаги воспроизведения.", accountId: 7, confirmed: true });
      assert.equal(requests[0].commandId, reportId);
      assert.match(reportId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
      await submit.click();
      const recoveryLink = status.getByRole("link", { name: "Открыть GitHub Issues" });
      await recoveryLink.waitFor();
      assert.match(await status.textContent(), /GitHub не подтвердил создание issue\./u);
      assert.notEqual(requests[1].commandId, reportId);
      assert.equal(await recoveryLink.getAttribute("href"), "https://github.com/IIITYRAELIII/AgentHub/issues");
      await submit.click();
      const link = status.getByRole("link", { name: "Открыть issue #42" });
      await link.waitFor();
      assert.ok(await link.evaluate(node => {
        const box = node.getBoundingClientRect();
        return document.activeElement === node && box.top >= 0 && box.bottom <= innerHeight;
      }));
      assert.equal(await link.getAttribute("href"), issueUrl);
      assert.equal(await form.isVisible(), false);
      assert.equal(await form.locator("[data-bug-report-title]").inputValue(), "");
      assert.equal(requests[2].commandId, requests[1].commandId);
      await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 42 }));
      assert.equal(await status.getByRole("link", { name: "Open issue #42" }).getAttribute("href"), issueUrl);
      assert.match(await status.textContent(), /Report published\./u);
      assert.equal(requests.length, 3);
      await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "ru", language: "ru", revision: 43 }));
      const [issuePage] = await Promise.all([page.waitForEvent("popup"), link.click()]);
      assert.equal(issuePage.url(), issueUrl);
      await issuePage.close();
      assert.equal(navigations.length, 1);
      assert.equal(new URL(page.url()).origin, "http://127.0.0.1");
      assert.match(await page.title(), /Agent Hub/u);
      assert.deepEqual(errors, []);
      const evidence = process.env.HUB616_QA_SCREENSHOT_DIR;
      if (evidence) {
        const panel = page.getByRole("dialog", { name: "Настройки", exact: true });
        await panel.screenshot({ path: evidence + "/feedback-" + width + ".png" });
      }
      await page.close();
    }
  } finally { await browser.close(); }
});


test("feedback stages pasted and selected files together before publication", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5_000);
    const initial = snapshot();
    initial.server = { githubAccount: { status: "connected", account: { id: 7, login: "test-author" } } };
    const errors = await openClientEventFixture(page, { fixtureSnapshot: initial, surface: "web", localWeb: true, chunkedUpload: true });
    const publications = [];
    await page.route("**/api/control", async route => {
      const request = route.request().postDataJSON();
      if (request?.action !== "submit-bug-report") return route.fallback();
      publications.push(request);
      const result = publications.length === 1 ? { error: "Хранилище недоступно" }
        : { issueUrl: "https://github.com/IIITYRAELIII/AgentHub/issues/42", issueNumber: 42 };
      return route.fulfill({ json: { ok: true, result } });
    });
    await page.locator('[data-panel-open="settings"]').click();
    await page.getByRole("button", { name: "Сообщить о баге" }).click();
    const form = page.locator("[data-bug-report-form]");
    const body = form.getByRole("textbox", { name: "Что произошло" });
    const payload = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD/0AAAAASUVORK5CYII=";
    await body.evaluate((input, png) => {
      const bytes = Uint8Array.from(atob(png), char => char.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], "clipboard.png", { type: "image/png" }));
      input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
    }, payload);
    await form.getByRole("img", { name: "clipboard.png" }).waitFor();
    await form.locator("[data-bug-report-file-input]").setInputFiles({
      name: "picker.png", mimeType: "image/png", buffer: Buffer.from(payload, "base64"),
    });
    await form.getByRole("img", { name: "picker.png" }).waitFor();
    assert.equal(await form.locator("[data-bug-report-attachments] [data-attachment-index]").count(), 2);
    await form.locator("[data-bug-report-attachments] [data-attachment-index]").last().click();
    assert.equal(await form.getByRole("img", { name: "clipboard.png" }).count(), 1);
    assert.equal(await form.getByRole("img", { name: "picker.png" }).count(), 0);
    assert.equal(publications.length, 0);
    assert.equal(await page.evaluate(() => localStorage.getItem("fixture:upload-log")), null);
    await form.getByRole("textbox", { name: "Заголовок" }).fill("Синтетический отчёт");
    await body.fill("Синтетический текст");
    await form.getByText(/storage\.to.*7 суток/u).waitFor();
    const submit = form.getByRole("button", { name: "Опубликовать на GitHub" });
    await submit.click();
    await page.getByText("Хранилище недоступно", { exact: true }).waitFor();
    assert.equal(await form.getByRole("img", { name: "clipboard.png" }).count(), 1);
    assert.equal(await body.inputValue(), "Синтетический текст");
    assert.equal(publications.length, 1);
    assert.deepEqual(publications[0].params.attachments.map(file => file.split("-").at(-1)), ["clipboard.png"]);
    await submit.click();
    await page.getByRole("link", { name: "Открыть issue #42" }).waitFor();
    assert.equal(publications.length, 2);
    assert.equal(await form.locator("[data-bug-report-attachments] img").count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
  } finally { await browser.close(); }
});

test("staging failure during an uncertain repeat keeps the original durable report ID", { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hub-feedback-browser-replay-"));
  const issue = { issueUrl: "https://github.com/IIITYRAELIII/AgentHub/issues/42", issueNumber: 42 };
  let issuePosts = 0;
  const control = createDesktopControlRouter({
    handlers: { "submit-bug-report": async () => { ++issuePosts; return issue; } },
    mutationActions: ["submit-bug-report"],
    receiptFile: path.join(dir, "receipts.sqlite"),
  });
  t.after(async () => { await control.close(); await rm(dir, { recursive: true, force: true }); });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(7_000);
    const initial = snapshot();
    initial.server = { githubAccount: { status: "connected", account: { id: 7, login: "test-author" } } };
    const errors = await openClientEventFixture(page, {
      fixtureSnapshot: initial, surface: "web", localWeb: true, chunkedUpload: true,
    });
    const commands = [];
    let stagingUnavailable = false;
    await page.route(/\/api\/attachment-upload(?:\?|$)/u, route => stagingUnavailable
      ? route.fulfill({ status: 422, json: { error: "Временный отказ загрузки" } })
      : route.fallback());
    await page.route("**/api/control", async route => {
      const request = route.request().postDataJSON();
      if (request?.action !== "submit-bug-report") return route.fallback();
      commands.push(request);
      const result = await control.handleDesktopControl({
        action: request.action, params: request.params,
        context: { source: "local-mini-app", commandId: request.commandId },
      });
      return route.fulfill({ json: { ok: true, result: commands.length === 1 ? { unknown: true } : result } });
    });
    await page.locator('[data-mobile-dialogs-tab="more"]').click();
    await page.locator("[data-mobile-more-sheet]").getByRole("button", { name: "Настройки AgentHub", exact: true }).click();
    await page.getByRole("button", { name: "Сообщить о баге" }).click();
    const form = page.locator("[data-bug-report-form]");
    await form.getByRole("textbox", { name: "Заголовок" }).fill("Синтетический отчёт");
    await form.getByRole("textbox", { name: "Что произошло" }).fill("Синтетический текст");
    await form.locator("[data-bug-report-file-input]").setInputFiles({
      name: "fixture.txt", mimeType: "text/plain", buffer: Buffer.from("synthetic"),
    });
    const submit = form.getByRole("button", { name: "Опубликовать на GitHub" });
    await submit.click();
    const recoveryLink = page.getByRole("link", { name: "Открыть GitHub Issues" });
    await recoveryLink.waitFor();
    assert.equal(issuePosts, 1);
    stagingUnavailable = true;
    await submit.click();
    await page.getByText(/Результат предыдущей публикации не подтверждён/u).waitFor();
    assert.equal(await recoveryLink.isVisible(), true);
    assert.equal(await form.getByRole("textbox", { name: "Что произошло" }).inputValue(), "Синтетический текст");
    assert.equal(await form.locator("[data-bug-report-attachments] [data-attachment-index]").count(), 1);
    assert.equal(commands.length, 1);
    stagingUnavailable = false;
    await submit.click();
    await page.getByRole("link", { name: "Открыть issue #42" }).waitFor();
    assert.equal(commands.length, 2);
    assert.equal(commands[1].commandId, commands[0].commandId);
    assert.equal(commands[1].params.reportId, commands[0].params.reportId);
    assert.equal(issuePosts, 1);
    assert.deepEqual(errors.filter(error => !/^Failed to load resource: .* status of 422 \(/u.test(error)), []);
  } finally { await browser.close(); }
});
