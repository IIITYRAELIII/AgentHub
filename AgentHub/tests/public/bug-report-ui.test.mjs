import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { launchBrowser, snapshot } from "./composer-production.fixture.mjs";
import { openClientEventFixture } from "./client-event.fixture.mjs";

const source = await readFile(new URL("../../assets/web-app/bug-report-flow.js", import.meta.url), "utf8");
const context = vm.createContext({ window: {}, URL });
vm.runInContext(source, context);
const flow = context.window.AgentHubBugReportFlow;

test("bug report remains visible while GitHub publication is pending", () => {
  assert.deepEqual({ ...flow.pending() }, {
    sending: true,
    formHidden: false,
    expanded: true,
    status: "Публикуем отчёт в GitHub…",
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

test("the GitHub draft preserves the title and keeps oversized descriptions available to copy", () => {
  const title = "Ошибка & детали";
  const text = "Заголовок\nСтрока #2";
  const draft = flow.draftDestination(title, text);
  const url = new URL(draft.href);
  assert.equal(url.origin + url.pathname, "https://github.com/IIITYRAELIII/AgentHub/issues/new");
  assert.equal(url.searchParams.get("title"), title);
  assert.equal(url.searchParams.get("body"), text);
  assert.equal(draft.copyDescription, false);
  const large = flow.draftDestination(title, "я".repeat(4_000));
  assert.equal(large.copyDescription, true);
  assert.equal(new URL(large.href).searchParams.has("body"), false);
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
        const expected = new Set(["/IIITYRAELIII/AgentHub/issues/new", "/IIITYRAELIII/AgentHub/issues/42"]);
        assert.ok(expected.has(url.pathname));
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
      const prepare = form.getByRole("button", { name: "Подготовить со скриншотами" });
      const title = form.getByRole("textbox", { name: "Заголовок" });
      const text = form.getByRole("textbox", { name: "Что произошло" });
      await form.getByText("Войдите в GitHub", { exact: false }).waitFor();
      assert.equal(await submit.isDisabled(), true);
      assert.equal(await prepare.isDisabled(), true);
      await title.fill("Исчез ползунок");
      await text.fill("Шаги воспроизведения.");
      await form.dispatchEvent("submit");
      assert.equal(requests.length, 0);
      await page.evaluate(() => {
        const githubAccount = { status: "connected", account: { id: 7, login: "test-author" } };
        window.__agentHubFixture.snapshot.server.githubAccount = githubAccount;
        window.AgentHub.setGitHubAccount(githubAccount);
      });
      await form.getByText("Автор в GitHub: test-author").waitFor();
      const [draftPage] = await Promise.all([page.waitForEvent("popup"), prepare.click()]);
      const draftUrl = new URL(draftPage.url());
      assert.equal(draftUrl.pathname, "/IIITYRAELIII/AgentHub/issues/new");
      assert.equal(draftUrl.searchParams.get("title"), "Исчез ползунок");
      assert.equal(draftUrl.searchParams.get("body"), "Шаги воспроизведения.");
      assert.equal(requests.length, 0);
      assert.equal(await text.inputValue(), "Шаги воспроизведения.");
      await draftPage.close();
      await submit.click();
      const status = page.locator("[data-bug-report-status]");
      await status.getByText("GitHub отклонил публикацию (403).", { exact: true }).waitFor();
      assert.ok(await status.evaluate(node => {
        const box = node.getBoundingClientRect();
        return document.activeElement === node && box.top >= 0 && box.bottom <= innerHeight;
      }));
      assert.equal(await title.inputValue(), "Исчез ползунок");
      assert.equal(await text.inputValue(), "Шаги воспроизведения.");
      assert.equal(requests.length, 1);
      const { clientTiming, clientTraceId, reportId, ...sent } = requests[0].params;
      assert.deepEqual(sent, { title: "Исчез ползунок", text: "Шаги воспроизведения.", accountId: 7, confirmed: true });
      assert.equal(requests[0].commandId, reportId);
      assert.match(reportId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
      await submit.click();
      const recoveryLink = status.getByRole("link", { name: "Открыть GitHub Issues" });
      await recoveryLink.waitFor();
      assert.match(await status.textContent(), /GitHub не подтвердил создание issue\./u);
      assert.notEqual(requests[1].commandId, reportId);
      assert.equal(await recoveryLink.getAttribute("href"), "https://github.com/IIITYRAELIII/AgentHub/issues");
      await title.fill("Другой отчёт");
      await text.fill("я".repeat(4_000));
      const [otherDraft] = await Promise.all([page.waitForEvent("popup"), prepare.click()]);
      assert.equal(new URL(otherDraft.url()).searchParams.get("title"), "Другой отчёт");
      await otherDraft.close();
      const copyDescription = form.getByRole("button", { name: "Скопировать описание" });
      assert.equal(await copyDescription.isVisible(), true);
      await title.fill("Исчез ползунок");
      await text.fill("Шаги воспроизведения.");
      await prepare.click();
      assert.equal(await recoveryLink.getAttribute("href"), "https://github.com/IIITYRAELIII/AgentHub/issues");
      assert.match(await status.textContent(), /GitHub не подтвердил создание issue\./u);
      assert.equal(await copyDescription.isVisible(), false);
      assert.equal(navigations.length, 2);
      assert.equal(requests.length, 2);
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
      const [issuePage] = await Promise.all([page.waitForEvent("popup"), link.click()]);
      assert.equal(issuePage.url(), issueUrl);
      await issuePage.close();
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
