import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture } from "./composer-production.fixture.mjs";

const from = "2026-09-06T00:00:00Z";
const to = "2026-09-08T00:00:00Z";

function comparison(params) {
  const currentAccount = { key: "fixture-account", label: "Fixture" };
  const accountKey = params.comparisonAllAccounts ? "all" : params.accountKey || currentAccount.key;
  const window = { range: params.range, from, to };
  return {
    range: params.range, accountKey,
    limits: { ...window, currentAccount, series: [{ id: "codex:primary", baseId: "codex:primary", name: "Codex",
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
