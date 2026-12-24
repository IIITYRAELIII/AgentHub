import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture } from "./composer-production.fixture.mjs";

const from = "2026-09-06T00:00:00Z";
const to = "2026-09-08T00:00:00Z";

async function captureLimitPoll(page, chart) {
  await page.addInitScript(pageName => {
    localStorage.setItem("agent-hub-navigation-tab-v1", "statistics");
    localStorage.setItem("agent-hub:statistics-page:v1", pageName);
    const setInterval = window.setInterval.bind(window);
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 300000) window.runLimitPoll = () => callback(...args);
      return setInterval(callback, delay, ...args);
    };
  }, chart);
}

for (const view of ["usage", "limits"]) {
  test(`open 7-day ${view} localizes its axis and values without another request`, { timeout: 20_000 }, async t => {
    const browser = await launchBrowser();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    await page.addInitScript(view => {
      localStorage.setItem("agent-hub-navigation-tab-v1", "statistics");
      localStorage.setItem("agent-hub:statistics-page:v1", view);
      localStorage.setItem(`agent-hub:${view}-range:v1`, "7d");
    }, view);
    const action = view === "usage" ? "usage-history" : "rate-limit-history";
    const requests = [];
    const diagnostics = await openFixture(page, { surface: "desktop", localWeb: true,
      beforeNavigation: () => page.route(url => url.pathname === "/api/control", async route => {
        const { action: requestedAction, params } = route.request().postDataJSON();
        if (requestedAction !== action) return route.fallback();
        requests.push(params);
        const payload = comparison(params);
        const result = view === "usage" ? { ...payload.usage, bucket: "day", totalCredits: 7.5 } : payload.limits;
        await route.fulfill({ json: { ok: true, result } });
      }),
    });
    const panel = page.locator(`[data-statistics-page="${view}"]`);
    const chart = panel.locator(`[data-${view}-chart]`);
    const range = panel.locator('[data-range="7d"]');
    if (await range.getAttribute("aria-pressed") !== "true") await range.click();
    const weekdays = chart.locator(".usage-axis-weekday");
    await weekdays.first().waitFor();
    await settleStatisticsPaint(page);
    const before = await weekdays.allTextContents();
    assert.ok(before.every(label => /\p{Script=Cyrillic}/u.test(label)));
    assert.equal(requests.filter(params => !params.currentOnly).at(-1).range, "7d");
    const count = requests.length;
    await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 42 }));
    await settleStatisticsPaint(page);
    const after = await weekdays.allTextContents();
    assert.equal(after.length, before.length);
    assert.ok(after.every(label => /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)$/u.test(label)));
    assert.match(await chart.getAttribute("aria-label"), view === "usage"
      ? /^Recorded usage: 7\.5 cr\b/u : /^Quota usage over time/u);
    assert.equal(await range.getAttribute("aria-pressed"), "true");
    assert.equal(requests.length, count);
    assert.deepEqual(diagnostics, []);
  });
}

async function settleStatisticsPaint(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

function comparison(params) {
  const currentAccount = { key: "fixture-account", label: "Fixture" };
  const accountKey = params.comparisonAllAccounts ? "all" : params.accountKey || currentAccount.key;
  const window = { range: params.range, from, to };
  return {
    range: params.range, accountKey,
    limits: { ...window, currentAccount, series: [{ id: "codex:primary", baseId: "codex:primary", name: "Codex", window: "primary",
      points: [{ at: from, accountKey: currentAccount.key, remainingPercent: 90 },
        { at: to, accountKey: currentAccount.key, remainingPercent: 85 }],
    }] },
    usage: { ...window, totalCredits: 7, totalQuotaUnits: 7,
      points: [{ at: from, credits: 3, quotaUnits: 3 }, { at: "2026-09-07T00:00:00Z", credits: 4, quotaUnits: 4 }],
    },
  };
}

test("statistics requests only the active chart and paints the latest comparison under its original ID", async t => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const releaseOlder = Promise.withResolvers();
  const enteredOlder = Promise.withResolvers();
  t.after(() => { releaseOlder.resolve(); return browser.close(); });
  const requests = [];
  const traceEvents = [];
  page.on("request", request => {
    if (request.url().endsWith("/api/command-trace/client-events")) traceEvents.push(...request.postDataJSON().events);
  });
  await page.addInitScript(() => {
    localStorage.setItem("agent-hub-navigation-tab-v1", "statistics");
    localStorage.setItem("agent-hub:statistics-page:v1", "comparison");
    localStorage.setItem("agent-hub:comparison-range:v1", "7d");
  });
  const errors = await openFixture(page, { surface: "desktop", localWeb: true,
    beforeNavigation: () => page.route(url => url.pathname === "/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action !== "usage-history") return route.fallback();
      requests.push(params);
      if (params.range === "15d") {
        enteredOlder.resolve(params.clientTraceId);
        await releaseOlder.promise;
      }
      const result = comparison(params);
      await route.fulfill({ json: { ok: true, result: params.includeComparisonLimits ? result : result.usage } });
    }),
  });
  const comparisonPage = page.locator('[data-statistics-page="comparison"]');
  const chart = comparisonPage.locator(".comparison-chart-svg").first();
  await chart.waitFor();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].includeComparisonLimits, true);
  assert.equal(requests[0].range, "7d");

  await comparisonPage.locator('[data-range="15d"]').click();
  const staleId = await enteredOlder.promise;
  await comparisonPage.locator('[data-range="30d"]').click();
  await chart.waitFor();
  const currentId = requests.at(-1).clientTraceId;
  assert.notEqual(staleId, currentId);
  await page.waitForFunction(() => window.AgentHubCommandTrace.diagnostics().paintPending === 0);
  const response = page.waitForResponse(item => item.request().method() === "POST"
    && new URL(item.url()).pathname === "/api/control" && item.request().postDataJSON().params?.clientTraceId === staleId);
  releaseOlder.resolve();
  await response;
  await comparisonPage.locator('[data-range="30d"][aria-pressed="true"]').waitFor();
  const accountSelect = comparisonPage.locator("[data-statistics-account-select]");
  await accountSelect.selectOption("all", { force: true });
  await chart.waitFor();
  assert.equal(requests.at(-1).comparisonAllAccounts, true);

  await page.locator('[data-statistics-page-button="usage"]').click();
  await page.waitForFunction(() => document.querySelector('[data-statistics-page="usage"]').classList.contains("is-active"));
  await page.locator('[data-statistics-page-button="comparison"]').click();
  await chart.waitFor();
  assert.deepEqual(requests.map(params => [params.range, params.includeComparisonLimits === true]), [
    ["7d", true], ["15d", true], ["30d", true], ["30d", true], ["24h", false], ["30d", true],
  ]);
  await page.waitForFunction(() => window.AgentHubCommandTrace.diagnostics().paintPending === 0);
  await page.evaluate(async () => {
    const trace = window.AgentHubCommandTrace;
    while (trace.diagnostics().pending || trace.diagnostics().flushing) {
      await trace.flush();
      if (trace.diagnostics().failedBatches) throw new Error("fixture trace reporter failed");
      if (trace.diagnostics().flushing) await new Promise(requestAnimationFrame);
    }
  });
  const paints = traceEvents.filter(event => event.metadata?.action === "usage-comparison-paint" && event.outcome === "succeeded");
  assert.ok(paints.some(paint => paint.commandId === currentId));
  assert.ok(!paints.some(paint => paint.commandId === staleId));
  assert.deepEqual(errors, []);
});

test("legacy 15-day comparison advances to 30 days without repeating the ignored range", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  await page.addInitScript(() => {
    localStorage.setItem("agent-hub-navigation-tab-v1", "statistics");
    localStorage.setItem("agent-hub:statistics-page:v1", "comparison");
    localStorage.setItem("agent-hub:comparison-range:v1", "7d");
    localStorage.setItem("agent-hub:statistics-account:v1", "fixture-account");
  });
  const requests = [];
  const errors = await openFixture(page, { surface: "desktop", localWeb: true,
    beforeNavigation: () => page.route(url => url.pathname === "/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (!["usage-history", "rate-limit-history"].includes(action)) return route.fallback();
      if (!params.currentOnly) requests.push([action, params.range]);
      const legacy = comparison({ ...params, range: params.range === "15d" ? "24h" : params.range });
      await route.fulfill({ json: { ok: true, result: action === "usage-history" ? legacy.usage : legacy.limits } });
    }),
  });
  const panel = page.locator('[data-statistics-page="comparison"]');
  const chart = panel.locator(".comparison-chart-svg").first();
  await chart.waitFor();
  requests.length = 0;
  await panel.locator('[data-range="15d"]').click();
  await chart.waitFor();
  assert.deepEqual(requests, [
    ["usage-history", "15d"], ["rate-limit-history", "15d"],
    ["rate-limit-history", "30d"], ["usage-history", "30d"],
  ]);
  assert.deepEqual(errors, []);
});

test("account panel and current limits stay visible while either chart changes period", async t => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  page.setDefaultTimeout(5000);
  const firstReads = new Map(["usage-history", "rate-limit-history"].map(action => [action, Promise.withResolvers()]));
  t.after(() => { for (const hold of firstReads.values()) hold.resolve(); return browser.close(); });
  await page.addInitScript(() => {
    localStorage.setItem("agent-hub-navigation-tab-v1", "statistics");
    localStorage.setItem("agent-hub:statistics-page:v1", "usage");
  });
  const charts = [];
  const journalViews = [];
  const events = [];
  page.on("request", request => {
    if (request.url().endsWith("/api/command-trace/client-events")) events.push(...request.postDataJSON().events);
  });
  const errors = await openFixture(page, { surface: "desktop", localWeb: true,
    beforeNavigation: async () => {
      await page.route(url => url.pathname === "/api/journal", async route => {
        journalViews.push(new URL(route.request().url()).searchParams.get("view"));
        await route.fulfill({ json: { view: "statistics", html: `<section data-work-log-account-panel>
          <span>Account totals</span><span data-work-log-account-panel-caption>Расход по аккаунтам</span>
          <span data-account-quality-copy='[["exact",2],["inferred",1]]'>точно 2 · восст. 1</span>
        </section>` } });
      });
      await page.route(url => url.pathname === "/api/control", async route => {
        const { action, params } = route.request().postDataJSON();
        if (!firstReads.has(action)) return route.fallback();
        const result = comparison(params);
        if (!params.currentOnly) {
          charts.push({ action, ...params });
          if (params.range === "24h") await firstReads.get(action).promise;
        }
        return route.fulfill({ json: { ok: true, result: action === "usage-history" ? result.usage : result.limits } });
      });
    },
  });
  await page.locator("[data-statistics-account-panel-host]").getByText("Account totals").waitFor();
  await page.locator('[data-current-limits="statistics"] [data-current-limit-provider="codex"]').first().waitFor();
  for (const [view, action] of [["usage", "usage-history"], ["limits", "rate-limit-history"]]) {
    if (view === "limits") await page.locator('[data-statistics-page-button="limits"]').click();
    const panel = page.locator(`[data-statistics-page="${view}"]`);
    await panel.locator('[data-range="7d"]').click();
    await panel.locator(".limits-chart-svg").first().waitFor();
    await page.waitForFunction(() => window.AgentHubCommandTrace.diagnostics().paintPending === 0);
    const stale = page.waitForResponse(item => new URL(item.url()).pathname === "/api/control"
      && item.request().postDataJSON()?.action === action && item.request().postDataJSON().params.range === "24h"
      && !item.request().postDataJSON().params.currentOnly);
    firstReads.get(action).resolve();
    await (await stale).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await panel.locator('[data-range="7d"][aria-pressed="true"]').waitFor();
  }
  assert.deepEqual(journalViews, ["statistics"]);
  assert.equal(new Set(charts.map(request => request.clientTraceId)).size, 4);
  const limitPanel = page.locator('[data-statistics-page="limits"]');
  assert.match(await limitPanel.locator("[data-limits-subtitle]").textContent(), /Расход лимита/);
  const chartRequests = charts.length;
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 42 }));
  assert.match(await limitPanel.locator("[data-limits-subtitle]").textContent(), /Quota usage/);
  const accountPanel = page.locator("[data-statistics-account-panel-host]");
  assert.equal(await accountPanel.locator("[data-work-log-account-panel-caption]").textContent(), "Usage by account");
  assert.equal(await accountPanel.locator("[data-account-quality-copy]").textContent(), "exact 2 · inferred 1");
  assert.match(await limitPanel.locator("[data-limits-chart]").getAttribute("aria-label"), /^Quota usage over time/);
  assert.equal(await limitPanel.locator('[data-range="7d"]').getAttribute("aria-pressed"), "true");
  assert.equal(charts.length, chartRequests);
  await page.evaluate(async () => {
    const trace = window.AgentHubCommandTrace;
    while (trace.diagnostics().pending || trace.diagnostics().flushing) {
      await trace.flush();
      if (trace.diagnostics().failedBatches) throw new Error("fixture trace reporter failed");
      if (trace.diagnostics().flushing) await new Promise(requestAnimationFrame);
    }
  });
  for (const [action, render] of [["usage-history", "usage-history-paint"], ["rate-limit-history", "rate-limit-history-paint"]]) {
    const paints = events.filter(event => event.outcome === "succeeded" && event.metadata?.action === render);
    assert.deepEqual(paints.map(event => event.commandId),
      charts.filter(request => request.action === action && request.range === "7d").map(request => request.clientTraceId));
  }
  assert.ok(events.some(event => event.outcome === "succeeded" && event.metadata?.action === "statistics-account-paint"));
  assert.deepEqual(errors, []);
});

test("the current-limits poll refreshes only the visible limits chart at its selected range", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  page.setDefaultTimeout(5000);
  await captureLimitPoll(page, "limits");
  await page.addInitScript(() => localStorage.setItem("agent-hub:limits-range:v1", "7d"));
  const reads = [];
  let remaining = 85;
  const errors = await openFixture(page, { surface: "desktop", localWeb: true,
    beforeNavigation: () => page.route(url => url.pathname === "/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action !== "rate-limit-history") return route.fallback();
      reads.push({ range: params.range, sidebar: params.currentOnly === true });
      const { limits } = comparison(params);
      limits.series[0].points.at(-1).remainingPercent = remaining;
      return route.fulfill({ json: { ok: true, result: limits } });
    }),
  });
  const chart = page.locator('[data-statistics-page="limits"] .limits-chart-svg').first();
  await chart.waitFor();
  await page.waitForFunction(() => typeof window.runLimitPoll === "function");
  await settleStatisticsPaint(page);
  const previous = await chart.innerHTML();
  reads.length = 0;
  remaining = 55;
  const chartReply = page.waitForResponse(response => {
    if (new URL(response.url()).pathname !== "/api/control") return false;
    const { action, params } = response.request().postDataJSON();
    return action === "rate-limit-history" && params.range === "7d" && !params.currentOnly;
  });
  await page.evaluate(() => window.runLimitPoll());
  await (await chartReply).finished();
  await chart.locator("circle[aria-label*='55']").first().waitFor({ state: "attached" });
  assert.notEqual(await chart.innerHTML(), previous);
  assert.deepEqual(reads.sort((left, right) => left.range.localeCompare(right.range)), [
    { range: "24h", sidebar: true }, { range: "7d", sidebar: false },
  ]);
  await page.locator('[data-statistics-page-button="usage"]').click();
  reads.length = 0;
  const sidebarReply = page.waitForResponse(response => {
    if (new URL(response.url()).pathname !== "/api/control") return false;
    return response.request().postDataJSON()?.params?.currentOnly === true;
  });
  await page.evaluate(() => window.runLimitPoll());
  await (await sidebarReply).finished();
  await settleStatisticsPaint(page);
  assert.deepEqual(reads, [{ range: "24h", sidebar: true }]);
  assert.deepEqual(errors, []);
});

test("comparison follows a newly active account and preserves other explicit filters", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  page.setDefaultTimeout(5000);
  await captureLimitPoll(page, "comparison");
  await page.addInitScript(() => {
    localStorage.setItem("agent-hub:statistics-account:v1", "fixture-account");
    localStorage.setItem("agent-hub:statistics-current-account:v1", "fixture-account");
  });
  const reads = [];
  let active = { key: "fixture-account", label: "Initial" };
  const other = { key: "historical", label: "Historical" };
  const accounts = [active, other];
  const errors = await openFixture(page, { surface: "desktop", localWeb: true,
    beforeNavigation: () => page.route(url => url.pathname === "/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (!["usage-history", "rate-limit-history"].includes(action)) return route.fallback();
      const result = comparison(params);
      result.limits.currentAccount = active;
      result.limits.accounts = params.currentOnly ? [active] : [...accounts];
      if (action === "usage-history") reads.push(params.accountKey);
      return route.fulfill({ json: { ok: true, result: action === "usage-history" ? result : result.limits } });
    }),
  });
  const panel = page.locator('[data-statistics-page="comparison"]');
  const chart = panel.locator(".comparison-chart-svg").first();
  const select = panel.locator("[data-statistics-account-select]");
  await chart.waitFor();
  const next = { key: "new-account", label: "New active" };
  accounts.push(next);
  active = next;
  await page.evaluate(() => window.runLimitPoll());
  await chart.waitFor();
  await page.waitForFunction(() => document.querySelector('[data-statistics-page="comparison"] [data-statistics-account-select]').value === "new-account");
  assert.equal(reads.at(-1), "new-account");
  for (const selected of ["historical", "all"]) {
    await select.selectOption(selected, { force: true });
    await chart.waitFor();
    const unread = reads.length;
    active = { key: `active-while-${selected}`, label: "Switched" };
    accounts.push(active);
    const sidebarReply = page.waitForResponse(response => {
      if (new URL(response.url()).pathname !== "/api/control") return false;
      return response.request().postDataJSON()?.params?.currentOnly === true;
    });
    await page.evaluate(() => window.runLimitPoll());
    await (await sidebarReply).finished();
    await settleStatisticsPaint(page);
    assert.equal(await select.inputValue(), selected);
    assert.equal(reads.length, unread);
  }
  assert.deepEqual(errors, []);
});

test("a late full Journal response cannot replace the Statistics panel validated by 304", async t => {
  const browser = await launchBrowser();
  const fullRead = Promise.withResolvers();
  const releaseFull = Promise.withResolvers();
  t.after(() => { releaseFull.resolve(); return browser.close(); });
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => localStorage.setItem("agent-hub-navigation-tab-v1", "journal"));
  const panel = text => `<section data-work-log-account-panel>${text}</section>`;
  const etag = '"v2:statistics"';
  const errors = await openFixture(page, { surface: "desktop", localWeb: true,
    beforeNavigation: () => page.route(url => url.pathname === "/api/journal", async route => {
      const request = route.request();
      if (new URL(request.url()).searchParams.get("view") === "statistics") {
        if ((await request.allHeaders())["if-none-match"] === etag) return route.fulfill({ status: 304, headers: { etag } });
        return route.fulfill({ headers: { etag }, json: { view: "statistics", version: "v2", html: panel("New totals") } });
      }
      fullRead.resolve();
      await releaseFull.promise;
      return route.fulfill({ json: { version: "v1", html: panel("Old totals") } });
    }),
  });
  await fullRead.promise;
  const navigate = view => page.locator(`[data-view-button="${view}"]`).click();
  const totals = page.locator("[data-statistics-account-panel-host] [data-work-log-account-panel]");
  await navigate("statistics");
  await totals.filter({ hasText: "New totals" }).waitFor();
  await navigate("journal");
  const fullReply = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === "/api/journal" && !url.searchParams.has("view");
  });
  releaseFull.resolve();
  await (await fullReply).finished();
  await settleStatisticsPaint(page);
  const cached = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === "/api/journal" && url.searchParams.get("view") === "statistics" && response.status() === 304;
  });
  await navigate("statistics");
  await (await cached).finished();
  await settleStatisticsPaint(page);
  assert.equal(await totals.textContent(), "New totals");
  assert.deepEqual(errors, []);
});
