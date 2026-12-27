import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { openCodeBudgetBalance } from "../../src/domain/opencode-billing-cycle.mjs";
import { OpenCodeBudgetSettings } from "../../src/infrastructure/filesystem/opencode-budget-settings.mjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const source = await readFile(
  new URL("../../assets/web-app/rate-limit-series.js", import.meta.url),
  "utf8",
);
const context = {};
vm.runInNewContext(source, context);
const { selectCurrentLimitSeries } = context.AgentHubRateLimitSeries;

function selectCurrentLimits(payload) {
  return JSON.parse(JSON.stringify(selectCurrentLimitSeries(payload)));
}

test("current limits select Codex and Spark points for the current account", () => {
  const result = selectCurrentLimits({
    currentAccount: { key: "dark" },
    series: [
      {
        id: "codex:primary",
        name: "CODEX",
        window: "primary",
        points: [
          { accountKey: "sidor", remainingPercent: 70 },
          { accountKey: "dark", remainingPercent: 17, windowDurationMins: 10080 },
        ],
      },
      {
        id: "codex_bengalfox:primary",
        name: "Spark",
        window: "primary",
        points: [{ accountKey: "dark", remainingPercent: 99, windowDurationMins: 300 }],
      },
      {
        id: "codex_bengalfox:secondary",
        name: "Spark",
        window: "secondary",
        points: [{ accountKey: "dark", remainingPercent: 0, windowDurationMins: 10080 }],
      },
      {
        id: "claude:week",
        name: "CLAUDE",
        window: "week",
        points: [{ remainingPercent: 69 }],
      },
    ],
  });

  assert.deepEqual(result.map((item) => [item.label, item.windowLabel, item.point.remainingPercent]), [
    ["CODEX", "7 д.", 17],
    ["Spark", "5 ч.", 99],
    ["Spark", "7 д.", 0],
    ["Claude", "", 69],
  ]);
});

test("the OpenCode account offers installation and shows restart progress", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 760 } });
  const fixtureSnapshot = snapshot();
  fixtureSnapshot.ownerAccess = true;
  fixtureSnapshot.server = { ...fixtureSnapshot.server, openCodeInstallation: "available",
    openCodeInstallationVersion: "2.5.0" };
  const installResponse = Promise.withResolvers();
  t.after(() => installResponse.resolve());
  let submissions = 0;
  const errors = await openFixture(page, { surface: "desktop", localWeb: true, fixtureSnapshot,
    beforeNavigation: () => page.route("**/api/control*", async route => {
      const { action } = route.request().postDataJSON();
      if (action !== "opencode-install") return route.fallback();
      submissions++;
      await installResponse.promise;
      return route.fulfill({ json: { ok: true, result: { status: "restarting" } } });
    }),
  });
  await page.locator('[data-mobile-dialogs-tab="more"]').click();
  await page.locator('[data-mobile-more-sheet]').getByRole("button", { name: "Сервер", exact: true }).click();
  const account = page.locator("[data-opencode-account]");
  await account.locator("summary").click();
  const button = account.getByRole("button", { name: "Установить", exact: true });
  await button.click();
  await account.getByRole("status").filter({ hasText: "Загрузка и установка OpenCode 2.5.0…" }).waitFor();
  assert.equal(await button.isDisabled(), true);
  assert.equal(await account.getByRole("button", { name: "API-провайдеры" }).isVisible(), false);
  installResponse.resolve();
  await account.getByRole("status").filter({ hasText: /OpenCode 2\.5\.0 установлен/u }).waitFor();
  assert.equal(submissions, 1);
  assert.deepEqual(errors, []);
});

test("reopening during OpenCode key replacement cannot restore the retired catalog", async t => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  const startedSave = Promise.withResolvers(), releaseSave = Promise.withResolvers();
  const startedOld = Promise.withResolvers(), releaseOld = Promise.withResolvers();
  t.after(() => {
    releaseSave.resolve();
    releaseOld.resolve();
    return browser.close();
  });
  let reads = 0;
  const fixtureSnapshot = snapshot();
  fixtureSnapshot.settings.openCodeEnabled = true;
  const account = { ...openCodeAccount(50), id: "openai", available: true, connected: true, saved: true };
  const errors = await openFixture(page, { surface: "desktop", localWeb: true, fixtureSnapshot,
    beforeNavigation: () => page.route("**/api/control*", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action !== "opencode-credentials") return route.fallback();
      const reply = (name = "OpenAI") => route.fulfill({ json: { ok: true, result: {
        providers: [{ ...account, name, models: [] }],
      } } });
      if (params.operation === "save") {
        startedSave.resolve();
        await releaseSave.promise;
      }
      if (params.view === "catalog") {
        if (++reads === 1) return reply("Initial catalog");
        if (reads === 2) {
          startedOld.resolve();
          await releaseOld.promise;
          return reply("Retired catalog");
        }
        return reply("Replacement catalog");
      }
      return reply();
    }),
  });
  const toggle = page.locator("[data-opencode-providers-toggle]");
  const dialog = page.getByRole("dialog", { name: "API-провайдеры OpenCode" });
  const saved = dialog.locator("[data-opencode-saved-list]");
  await page.locator('[data-view-button="server"]').click();
  await page.locator("[data-opencode-account] > summary").click();
  await toggle.click();
  await saved.getByRole("button", { name: "Initial catalog", exact: true }).click();
  await dialog.getByLabel("API-ключ Initial catalog").fill("fixture-key");
  await dialog.getByRole("button", { name: "Заменить ключ Initial catalog" }).click();
  await startedSave.promise;
  await page.keyboard.press("Escape");
  await toggle.click();
  await startedOld.promise;
  releaseSave.resolve();
  await dialog.getByText("Ключ сохранён", { exact: true }).waitFor();
  await saved.getByRole("button", { name: "Replacement catalog", exact: true }).waitFor();
  const retiredResponse = page.waitForResponse(response => response.request().postDataJSON()?.params?.view === "catalog");
  releaseOld.resolve();
  await (await retiredResponse).finished();
  assert.equal(await saved.getByRole("button", { name: "Retired catalog", exact: true }).isVisible(), false);
  assert.equal(reads, 3);
  assert.deepEqual(errors, []);
});

test("current limits preserve legacy series-level account metadata", () => {
  const result = selectCurrentLimits({
    currentAccount: { key: "dark" },
    series: [{
      id: "codex:primary@dark",
      name: "CODEX",
      window: "primary",
      accountKey: "dark",
      points: [{ remainingPercent: 42 }],
    }],
  });

  assert.equal(result[0].point.remainingPercent, 42);
});

const now = Date.parse("2026-12-07T22:00:00Z");
const resetsAt = now + (25 * 24 + 2) * 60 * 60 * 1000;
const usage = { usd: 50, priced: 9, observed: 9, metered: 9, inputTokens: 140, outputTokens: 22 };

function openCodeAccount(usd) {
  return {
    id: "openai", name: "OpenAI", saved: true, models: [],
    monthlyBudget: { cents: 20_000, resetDay: 2 },
    budgetCycle: { to: resetsAt, balance: openCodeBudgetBalance(20_000, usd), usage: { ...usage, usd } },
  };
}

function codexLimits() {
  return {
    currentAccount: { key: "current" },
    series: [{
      id: "codex:secondary", name: "CODEX", window: "secondary",
      points: [{ at: new Date(now).toISOString(), accountKey: "current", usedPercent: 10,
        remainingPercent: 90, windowDurationMins: 10080, resetsAt: new Date(resetsAt).toISOString() }],
    }],
  };
}

async function openLimitsFixture(page, { initialView, localWeb = true, ownerAccess, ...options }) {
  const fixtureSnapshot = snapshot();
  fixtureSnapshot.settings.openCodeEnabled = true;
  if (ownerAccess !== undefined) fixtureSnapshot.ownerAccess = ownerAccess;
  page.setDefaultTimeout(5000);
  await page.clock.setFixedTime(now);
  if (initialView) await page.addInitScript(view => localStorage.setItem("agent-hub-navigation-tab-v1", view), initialView);
  const beforeNavigation = () => page.route("**/api/control*", async route => {
    const { action, params } = route.request().postDataJSON();
    let result;
    if (action === "rate-limit-history") result = {
      ...codexLimits(), range: params.range,
      ...(!localWeb && params.includeOpenCodeLimit === true && {
        openCodeLimit: { remainingPercent: 75, resetsAt, status: "" },
      }),
    };
    else if (action === "opencode-credentials" && params.operation === "list") {
      result = { providers: [openCodeAccount(50)] };
    } else if (action === "opencode-credentials" && params.operation === "usage") result = { usage };
    else return route.fallback();
    await route.fulfill({ json: { ok: true, result } });
  });
  return openFixture(page, { ...options, localWeb, fixtureSnapshot, beforeNavigation });
}

async function assertCompactLabel(limit) {
  assert.equal(await limit.locator(".current-limit-name").textContent(), "OpenCode → OpenAI");
  assert.equal(await limit.locator(".current-limit-name").evaluate(label => {
    const range = document.createRange();
    range.selectNodeContents(label);
    const box = label.getBoundingClientRect();
    const lines = [...range.getClientRects()];
    return lines.length > 0 && lines.every(line => line.left >= box.left - 1
      && line.right <= box.right + 1 && line.top >= box.top - 1 && line.bottom <= box.bottom + 1);
  }), true, "the rendered label is fully readable");
  assert.equal(await limit.getByText("25 д. 2 ч.", { exact: true }).isVisible(), true);
  assert.doesNotMatch(await limit.innerText(), /[$]| USD|UTC|из 9|Ориентир Hub/u);
}

test("OpenCode uses the Codex ring in narrow settings and a bar in desktop statistics", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const screenshots = process.env.AGENT_HUB_QA_SCREENSHOT_DIR;
  const settings = await browser.newPage({ viewport: { width: 360, height: 760 } });
  const settingsDiagnostics = await openLimitsFixture(settings, { surface: "mobile" });
  const limits = settings.locator('[data-current-limits="settings"]');
  const opencode = limits.locator('[data-current-limit-provider="opencode"]');
  const codex = limits.locator('[data-current-limit-provider="codex"]');
  // Startup fetches Codex limits before the user opens the panel.
  await codex.waitFor({ state: "attached" });
  assert.equal(await opencode.count(), 0);
  const settingsButton = settings.locator('[data-panel-open="settings"]:visible').first();
  if (await settingsButton.isVisible()) await settingsButton.click();
  else {
    await settings.locator('[data-mobile-dialogs-tab="more"]').click();
    await settings.locator("[data-mobile-more-sheet]").getByRole("button", { name: "Настройки AgentHub", exact: true }).click();
  }
  await opencode.waitFor();
  await codex.waitFor();
  assert.equal(await opencode.count(), 1);
  await assertCompactLabel(opencode);
  const ring = opencode.locator(".current-limit-ring");
  assert.equal(await ring.innerText(), "75%");
  const { width, height } = await ring.boundingBox();
  const codexBox = await codex.locator(".current-limit-ring").boundingBox();
  assert.equal(width, height);
  assert.deepEqual([width, height], [codexBox.width, codexBox.height]);
  assert.equal(await opencode.locator(".current-limit-bar").isVisible(), false);
  assert.equal(await limits.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
  if (screenshots) await limits.screenshot({ path: path.join(screenshots, "settings-opencode-ring-360.png") });

  const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const desktopDiagnostics = await openLimitsFixture(desktop, { surface: "desktop", initialView: "statistics" });
  const stats = desktop.locator('[data-current-limits="statistics"]');
  const openCodeBar = stats.locator('[data-current-limit-provider="opencode"]');
  await openCodeBar.waitFor();
  await stats.locator('[data-current-limit-provider="codex"]').waitFor();
  await assertCompactLabel(openCodeBar);
  assert.equal(await openCodeBar.locator(".current-limit-ring").isVisible(), false);
  assert.equal(await openCodeBar.locator(".current-limit-value").innerText(), "75.0%");
  const track = await openCodeBar.locator(".current-limit-bar").boundingBox();
  const bar = await openCodeBar.locator(".current-limit-bar-fill").boundingBox();
  assert.ok(Math.abs(bar.width / track.width - 0.75) < 0.01);
  if (screenshots) await stats.screenshot({ path: path.join(screenshots, "statistics-opencode-bar-1280.png") });

  await desktop.locator("[data-usage-source-field] .themed-select-button").click();
  await desktop.getByRole("option", { name: "OpenCode → OpenAI", exact: true }).click();
  const detail = desktop.locator("[data-opencode-usage-result]");
  await detail.getByText("Оценка расхода", { exact: true }).waitFor();
  assert.match(await detail.innerText(), /50.*[$]/u);
  assert.match(await detail.innerText(), /9 из 9/u);

  for (const [page, card, gauge] of [
    [settings, opencode, ".current-limit-ring-value"],
    [desktop, openCodeBar, ".current-limit-value"],
  ]) {
    await page.evaluate(account => window.AgentHub.setOpenCodeProviders([account]), openCodeAccount(null));
    assert.equal(await card.locator(gauge).innerText(), "—");
    assert.equal(await card.getByText("Расход неизвестен", { exact: true }).isVisible(), true);
    assert.equal(await card.getByText("25 д. 2 ч.", { exact: true }).isVisible(), true);
    assert.doesNotMatch(await card.innerText(), /%/u);
    if (screenshots && page === settings) {
      await limits.screenshot({ path: path.join(screenshots, "settings-opencode-unknown-360.png") });
    }
    await page.evaluate(account => window.AgentHub.setOpenCodeProviders([account]), openCodeAccount(220));
    assert.match(await card.locator(gauge).innerText(), /^0(?:[.]0)?%$/u);
  }
  await desktop.locator('[data-view-button="server"]').click();
  await desktop.locator("[data-opencode-account] > summary").click();
  await desktop.locator("[data-opencode-account]").getByRole("button", { name: "API-провайдеры" }).click();
  const providerDialog = desktop.getByRole("dialog", { name: "API-провайдеры OpenCode", exact: true });
  await desktop.evaluate(account => window.AgentHub.setOpenCodeProviders([account]), openCodeAccount(50));
  await providerDialog.getByRole("button", { name: "OpenAI", exact: true }).click();
  assert.equal(await providerDialog.locator("[data-opencode-budget]").inputValue(), "200.00");
  assert.match(await providerDialog.innerText(), /9 из 9/u);

  assert.deepEqual(settingsDiagnostics, []);
  assert.deepEqual(desktopDiagnostics, []);
});

test("OpenCode translates known budget refusals without clearing the input or altering unknown details", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const fixtureSnapshot = snapshot();
  fixtureSnapshot.settings.openCodeEnabled = true;
  const budgets = new OpenCodeBudgetSettings(process.cwd());
  const unknown = "Введите сумму в USD: исходная диагностика расширения";
  let refusal = "amount";
  const errors = {
    amount: async ({ provider, amount, resetDay }) => budgets.set(provider, amount, resetDay),
    resetDay: async ({ provider, amount }) => budgets.set(provider, amount, 32),
    active: async () => { throw new Error("Завершите активные ходы OpenCode перед заменой ключей"); },
    unknown: async () => { throw new Error(unknown); },
  };
  await openFixture(page, { surface: "desktop", localWeb: true, fixtureSnapshot,
    beforeNavigation: () => page.route("**/api/control*", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action !== "opencode-credentials") return route.fallback();
      if (params.operation === "set-budget") {
        const error = await errors[refusal](params).then(() => null, error => error.message);
        assert.ok(error);
        return route.fulfill({ status: 400, json: { ok: false, error } });
      }
      return route.fulfill({ json: { ok: true, result: { providers: [openCodeAccount(50)] } } });
    }),
  });
  await page.locator('[data-view-button="server"]').click();
  await page.locator("[data-opencode-account] > summary").click();
  await page.locator("[data-opencode-providers-toggle]").click();
  const dialog = page.locator("[data-opencode-providers]");
  await dialog.locator("[data-opencode-saved-list]").getByRole("button", { name: "OpenAI" }).click();
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 1 }));
  const budget = dialog.locator("[data-opencode-budget]");
  const submit = dialog.locator("[data-opencode-budget-save]");
  const status = dialog.locator("[data-opencode-credentials-status]");
  for (const [kind, value, expected] of [
    ["amount", "1.234", "Enter an amount in USD with up to two decimal places, or leave the field blank."],
    ["resetDay", "225", "Choose a reset day from 1 to 31."],
    ["active", "226", "Finish active OpenCode turns before changing keys"],
    ["unknown", "227", unknown],
  ]) {
    refusal = kind;
    await budget.fill(value);
    await submit.click();
    await status.getByText(expected, { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await budget.inputValue(), value);
  }
});

test("OpenCode usage follows the interface language and preserves a diagnostic detail", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const diagnostics = await openLimitsFixture(page, { surface: "desktop", initialView: "statistics" });
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 1 }));
  await page.locator("[data-usage-source-field] .themed-select-button").click();
  await page.getByRole("option", { name: "OpenCode → OpenAI", exact: true }).click();
  const detail = page.locator("[data-opencode-usage-result]");
  await detail.getByText("Estimated usage", { exact: true }).waitFor();
  assert.match(await detail.textContent(), /9 of 9 requests/u);
  await page.evaluate(() => window.AgentHub.setOpenCodeUsage({}));
  assert.equal(await detail.textContent(), "OpenCode → OpenAI data is unavailable.");
  await page.evaluate(() => window.AgentHub.setOpenCodeUsage({ error: "Исходная диагностика провайдера" }));
  assert.equal(await detail.textContent(), "Исходная диагностика провайдера");
  assert.deepEqual(diagnostics, []);
});

test("settings do not request the private OpenCode account without an authorized local session", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await openLimitsFixture(page, { surface: "desktop", localSessionAuthorized: false });
  let accountRequests = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/control" && request.method() === "POST"
      && request.postDataJSON()?.action === "opencode-credentials") accountRequests += 1;
  });
  const denied = page.waitForResponse(response => new URL(response.url()).pathname === "/api/local-session"
    && response.request().method() === "HEAD" && response.status() === 401);
  await page.locator('[data-panel-open="settings"]:visible').first().click();
  await denied;
  await page.getByText("Подключение OpenCode не обновилось", { exact: true }).first().waitFor({ state: "attached" });
  assert.equal(accountRequests, 0);
  assert.equal(await page.locator('[data-current-limits="settings"] [data-current-limit-provider="opencode"]').count(), 0);
});

test("remote settings show the OpenCode limit without requesting credentials or local file access", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 760 } });
  const privateRequests = [];
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if (pathname === "/api/local-session" || (pathname === "/api/control" && request.method() === "POST"
      && request.postDataJSON()?.action === "opencode-credentials")) privateRequests.push(pathname);
  });
  const diagnostics = await openLimitsFixture(page, { surface: "mobile", localWeb: false });
  const limits = page.locator('[data-current-limits="settings"]');
  const settings = page.locator('[data-panel-open="settings"]:visible').first();
  if (await settings.isVisible()) await settings.click();
  else {
    await page.locator('[data-mobile-dialogs-tab="more"]').click();
    await page.locator("[data-mobile-more-sheet]").getByRole("button", { name: "Настройки AgentHub", exact: true }).click();
  }
  const opencode = limits.locator('[data-current-limit-provider="opencode"]');
  await opencode.waitFor();
  await assertCompactLabel(opencode);
  assert.equal(await opencode.locator(".current-limit-ring").innerText(), "75%");
  assert.equal(await limits.locator('[data-current-limit-provider="codex"]').count(), 1);
  assert.deepEqual(privateRequests, []);
  assert.deepEqual(diagnostics, []);
  const screenshots = process.env.AGENT_HUB_QA_SCREENSHOT_DIR;
  if (screenshots) await limits.screenshot({ path: path.join(screenshots, "settings-opencode-remote-360.png") });
});


test("paired domain owner can open OpenCode accounts without a local file session", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  let fileSessionChecks = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/local-session") fileSessionChecks += 1;
  });
  const errors = await openLimitsFixture(page, { surface: "desktop", localWeb: false, ownerAccess: true });
  const listing = page.waitForRequest(request => new URL(request.url()).pathname === "/api/control"
    && request.method() === "POST" && request.postDataJSON()?.action === "opencode-credentials");
  await page.locator('[data-view-button="server"]').click();
  await page.locator("[data-opencode-account] > summary").click();
  await page.locator("[data-opencode-account]").getByRole("button", { name: "API-провайдеры" }).click();
  const dialog = page.getByRole("dialog", { name: "API-провайдеры OpenCode", exact: true });
  await dialog.getByRole("button", { name: "OpenAI", exact: true }).waitFor();
  assert.equal((await listing).postDataJSON().params.operation, "list");
  assert.equal(fileSessionChecks, 0);
  assert.deepEqual(errors, []);
});

test("saved OpenCode account and budget stay usable while the provider catalog fails and retries", async t => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  const saved = Promise.withResolvers();
  const firstCatalog = Promise.withResolvers();
  const retryCatalog = Promise.withResolvers();
  t.after(() => {
    saved.resolve();
    firstCatalog.resolve();
    retryCatalog.resolve();
    return browser.close();
  });
  const calls = [];
  let catalogAttempts = 0;
  let cents = 20_000;
  const fixtureSnapshot = snapshot();
  fixtureSnapshot.settings.openCodeEnabled = true;
  const diagnostics = await openFixture(page, { surface: "desktop", localWeb: true, fixtureSnapshot,
    beforeNavigation: () => page.route("**/api/control*", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action !== "opencode-credentials") return route.fallback();
      calls.push({ operation: params.operation, view: params.view, trace: params.clientTraceId, at: performance.now() });
      if (params.view === "catalog") {
        if (++catalogAttempts === 1) {
          await firstCatalog.promise;
          return route.fulfill({ status: 503, json: { ok: false, error: "fixture catalog unavailable" } });
        }
        await retryCatalog.promise;
        return route.fulfill({ json: { ok: true, result: { providers: [{
          id: "openai", name: "OpenAI", available: true, connected: true, saved: true, models: [],
        }, { id: "another", name: "Another provider", available: true, saved: false, models: [] }] } } });
      }
      if (params.operation === "list") await saved.promise;
      if (params.operation === "set-budget") cents = Number(params.amount) * 100;
      return route.fulfill({ json: { ok: true, result: { providers: [{
        ...openCodeAccount(50), monthlyBudget: { cents, resetDay: 18 },
      }] } } });
    }),
  });
  const dialog = page.locator("[data-opencode-providers]");
  const search = dialog.getByRole("searchbox");
  await page.locator('[data-view-button="server"]').click();
  await page.locator("[data-opencode-account] > summary").click();
  const clicked = performance.now();
  await page.locator("[data-opencode-providers-toggle]").click();
  await search.fill("another");
  await dialog.getByText("Загрузка каталога…", { exact: true }).waitFor();
  saved.resolve();
  await dialog.locator("[data-opencode-saved-list]").getByRole("button", { name: "OpenAI", exact: true }).click();
  const appeared = performance.now();
  const amount = dialog.locator("[data-opencode-budget]");
  assert.equal(await amount.inputValue(), "200.00");
  await amount.fill("210");
  await dialog.getByRole("button", { name: "Сохранить ориентир" }).click();
  await dialog.getByRole("status").filter({ hasText: "Месячный ориентир сохранён" }).waitFor();
  assert.equal(await amount.inputValue(), "210.00");
  const budgetSaved = performance.now();
  firstCatalog.resolve();
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 1 }));
  assert.equal(await dialog.locator("[data-opencode-provider-name]").textContent(), "OpenAI");
  assert.equal(await amount.inputValue(), "210.00");
  assert.match(await dialog.innerText(), /9 of 9 observed requests/u);
  await dialog.getByRole("button", { name: "Retry loading the catalog" }).click();
  await amount.fill("225");
  retryCatalog.resolve();
  await dialog.getByRole("button", { name: "Another provider", exact: true }).waitFor();
  assert.equal(await amount.inputValue(), "225");
  assert.equal(cents, 21_000);
  assert.deepEqual(calls.map(({ operation, view }) => [operation, view]), [
    ["list", "saved"], ["list", "catalog"], ["set-budget", "saved"], ["list", "catalog"],
  ]);
  assert.ok(calls.every(call => call.trace));
  t.diagnostic(JSON.stringify({ savedVisibleMs: appeared - clicked, budgetSavedWhileCatalogHeldMs: budgetSaved - clicked,
    attempts: calls.map(({ operation, view, trace, at }) => ({ operation, view, trace, ms: at - clicked })) }));
  assert.deepEqual(diagnostics, [
    "Failed to load resource: the server responded with a status of 503 (Service Unavailable)",
  ]);
});
