import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { currentLiveProgress } from "../fixtures/current-live-progress.mjs";
import { turnActivityPreview, turnActivitySeries } from "../../src/domain/run-activity.mjs";
import { launchBrowser, openFixture, snapshot, applyFixtureSnapshot, bridgeCalls } from "./composer-production.fixture.mjs";

const history = { provider: "codex", streamId: "stream-a", threadId: "thread-a",
  start: 0, end: 1, total: 1, messageTotal: 2, nextBefore: null, version: "retained-history",
  items: [{ id: "previous-turn", completed: true, terminalRevision: 1,
    startedAt: "2026-11-19T23:59:00.000Z", messages: [
      { role: "user", itemId: "previous-user", text: "Previous request" },
      { role: "agent", itemId: "previous-final", phase: "final", text: "Previous final" },
    ] }] };

for (const width of [1280, 390]) test(`same live progress returns after uncertainty without reload at ${width}px`, { timeout: 40000 }, async t => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width === 390 });
  try {
    const trace = [];
    page.on("request", request => {
      if (request.url().endsWith("/api/command-trace/client-events")) {
        trace.push(...(request.postDataJSON()?.events ?? []).filter(event => event.commandId === "client-live"
          && ["selected-gate", "snapshot-live-dom"].includes(event.metadata?.action)));
      }
    });
    const f = currentLiveProgress();
    let version = 0;
    const project = () => {
      const value = snapshot();
      Object.assign(value.tasks[0], f.project());
      value.version = `live-progress-${++version}`;
      return value;
    };
    await f.poll();
    const heldPage = Promise.withResolvers();
    const secondPageStarted = Promise.withResolvers();
    let activityReads = 0;
    const errors = await openFixture(page, { fixtureSnapshot: project(), fixtureHistory: history,
      activityPageReader: async ({ provider, threadId, streamId, activityPage }) => {
        const entries = turnActivitySeries(f.run).series.get(activityPage.groupId);
        if (++activityReads === 2) {
          secondPageStarted.resolve();
          await heldPage.promise;
        }
        return { provider, threadId, streamId, activityPage: {
          ...activityPage, generation: "live-actions", nextOffset: null, entries,
        } };
      },
    });
    if (width === 390) await page.locator("[data-mobile-button='chat']").click();
    const live = page.locator("[data-chat-live]");
    await live.waitFor({ state: "visible" });
    await page.getByText("Previous final", { exact: true }).waitFor();
    const documentId = await page.evaluate(() => window.__progressDocument = crypto.randomUUID());
    f.fail(); await f.poll();
    await applyFixtureSnapshot(page, project());
    await live.waitFor({ state: "hidden" });
    assert.equal(f.project().activityUnknown, true);
    assert.equal(await page.getByText("Previous final", { exact: true }).count(), 1);

    const readAt = performance.now();
    f.resume(); await f.poll();
    const publicationMs = performance.now() - readAt;
    assert.equal(f.project().running, true);
    const applyAt = performance.now();
    await applyFixtureSnapshot(page, project());
    await live.waitFor({ state: "visible" });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const visibleMs = performance.now() - applyAt;
    assert.match(await live.innerText(), /Current progress continues/u);
    const action = live.locator("[data-live-stage-detail]")
      .filter({ hasText: "Выполняется команда: synthetic-check" });
    await action.waitFor({ state: "visible" });
    assert.equal(await live.locator(".activity-item").count(), 0);
    const command = live.getByText("shell_command", { exact: true });
    // Activity bodies are lazy until their real disclosure opens.
    assert.equal((await bridgeCalls(page, "task-history")).filter(call => call.params.activityPage).length, 0);
    const toolSummary = live.locator("summary").filter({ hasText: "Вызовы инструментов" });
    await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 1 }));
    await live.locator("summary").filter({ hasText: "Tool calls" }).waitFor();
    assert.equal(await live.locator("[data-live-stage-detail]").textContent(), "⚙ Running command: synthetic-check");
    assert.equal((await bridgeCalls(page, "task-history")).filter(call => call.params.activityPage).length, 0);
    await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "ru", language: "ru", revision: 2 }));
    await toolSummary.click();
    await command.waitFor({ state: "visible" });
    assert.equal(await command.isVisible(), true);
    assert.equal((await bridgeCalls(page, "task-history")).filter(call => call.params.activityPage).length, 1);
    assert.equal(await live.count(), 1);
    assert.equal(await page.evaluate(() => window.__progressDocument), documentId);
    assert.equal(await page.getByText("Current request", { exact: true }).count(), 1);
    assert.equal(await page.getByText("Previous final", { exact: true }).count(), 1);
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    await toolSummary.evaluate(summary => { window.__openToolSeries = summary.parentElement; });
    const actions = f.run.activityGroups.find(group => group.activities.length).activities;
    actions.push({ id: "another-live-call", type: "tool", label: "Another live call" });
    await applyFixtureSnapshot(page, project());
    assert.match(await toolSummary.innerText(), /\(2\)/u);
    assert.ok(await toolSummary.evaluate(summary =>
      summary.parentElement === window.__openToolSeries && summary.parentElement.open));
    assert.equal(await command.isVisible(), true);
    assert.equal((await bridgeCalls(page, "task-history")).filter(call => call.params.activityPage).length, 1);
    await toolSummary.click();
    await command.waitFor({ state: "hidden" });
    await toolSummary.click();
    await secondPageStarted.promise;
    actions.push({ id: "third-live-call", type: "tool", label: "Third live call" });
    await applyFixtureSnapshot(page, project());
    assert.match(await toolSummary.innerText(), /\(3\)/u);
    assert.equal((await bridgeCalls(page, "task-history")).filter(call => call.params.activityPage).length, 2);
    await toolSummary.click();
    await toolSummary.click();
    if (width === 390) await toolSummary.click();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal((await bridgeCalls(page, "task-history")).filter(call => call.params.activityPage).length, 2);
    heldPage.resolve();
    if (width === 390) {
      await live.getByText("Another live call", { exact: true }).waitFor({ state: "attached" });
      assert.equal((await bridgeCalls(page, "task-history")).filter(call => call.params.activityPage).length, 2);
      await toolSummary.click();
    }
    await live.getByText("Third live call", { exact: true }).waitFor({ timeout: 5000 });
    assert.equal((await bridgeCalls(page, "task-history")).filter(call => call.params.activityPage).length, 3);
    assert.equal(await live.count(), 1);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    for (let batch = 0; batch < 8 && !trace.some(event => event.metadata.action === "snapshot-live-dom"
      && event.metadata.afterRun === "active"); batch += 1) {
      await page.waitForFunction(() => !window.AgentHubCommandTrace.diagnostics().flushing);
      await page.evaluate(() => window.AgentHubCommandTrace.flush());
    }
    assert.ok(trace.some(event => event.metadata.action === "snapshot-live-dom"
      && event.metadata.turnId === "turn-live" && event.metadata.afterRun === "active"));
    if (process.env.AGENT_HUB_PROGRESS_SCREENSHOTS) {
      await mkdir(process.env.AGENT_HUB_PROGRESS_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: path.join(process.env.AGENT_HUB_PROGRESS_SCREENSHOTS, `live-progress-${width}.png`) });
    }
    const readsBeforeReload = activityReads;
    await page.reload();
    if (width === 390) await page.locator("[data-mobile-button='chat']").click();
    await live.waitFor({ state: "visible" });
    await action.waitFor({ state: "visible" });
    await toolSummary.waitFor({ state: "visible" });
    assert.equal(await live.locator("details[open] > summary, .activity-item").count(), 0);
    assert.equal((await bridgeCalls(page, "task-history")).filter(call => call.params.activityPage).length, readsBeforeReload);
    assert.equal(await live.count(), 1);
    assert.equal(await page.getByText("Previous final", { exact: true }).count(), 1);
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    assert.equal(new URL(page.url()).hostname, "agent-hub.test");
    assert.match(await page.title(), /Agent Hub/u);
    assert.deepEqual(errors, []);
    t.diagnostic(JSON.stringify({ clientUserMessageId: f.run.clientUserMessageId, turnId: f.run.turnId,
      width, controlledReadToPublicationMs: publicationMs, driverApplyToPaintMs: visibleMs,
      existingTrace: trace.map(event => ({ stage: event.stage, observedAtMs: event.observedAtMs,
        action: event.metadata.action, beforeRun: event.metadata.beforeRun, afterRun: event.metadata.afterRun,
        render: event.metadata.render, snapshotVersion: event.metadata.snapshotVersion })) }));
  } finally { await browser.close(); }
});

test("history keeps chronological tool series compact and loads only the clicked series", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const response = Promise.withResolvers();
  try {
    const calls = Array.from({ length: 50 }, (_, index) => ({ id: `tool-${index}`, label: `Synthetic tool ${index}`,
      exchangeAfterUser: index < 49
        ? { clientUserMessageId: "previous-client", itemId: "saved-user", sourceOccurrenceId: "retained-root" }
        : { clientUserMessageId: "previous-client", itemId: "previous-user" },
    }));
    const fixtureHistory = structuredClone(history);
    const projection = turnActivityPreview({ activityGroups: [
      { id: "before", reasoning: "Reasoning before the calls", activities: calls.slice(0, 25) },
      { id: "consecutive", activities: calls.slice(25) },
      { id: "after", reasoning: "Reasoning after the calls", activities: [{ id: "other", label: "Other tool" }] },
    ] });
    Object.assign(fixtureHistory.items[0], projection);
    const series = projection.activityTimeline.filter(entry => entry.seriesId);
    const requests = [];
    const errors = await openFixture(page, { fixtureHistory, activityPageReader: async ({ provider, threadId, streamId, activityPage }) => {
      requests.push(activityPage);
      await response.promise;
      return { provider, threadId, streamId, activityPage: { ...activityPage, generation: "in-order",
        nextOffset: null, entries: activityPage.groupId === series[0].seriesId ? calls : [] } };
    } });
    await page.locator("[data-mobile-button='chat']").click();
    const article = page.locator('[data-chat-pane] [data-role="agent"][data-turn-id="previous-turn"]');
    await article.locator("details.turn-trace > summary").click();
    const timeline = article.locator(".turn-trace-reasoning, .activity-feed > summary");
    await timeline.first().waitFor();
    const titles = await timeline.allTextContents();
    assert.deepEqual(titles.map(text => text.trim()), ["Reasoning before the calls", "Вызовы инструментов(50)",
      "Reasoning after the calls", "Вызовы инструментов(1)"]);
    assert.deepEqual(requests, []);
    assert.equal(await article.locator(".activity-item").count(), 0);
    const first = article.locator(".activity-feed").first();
    await first.locator(":scope > summary").click();
    await first.getByText("..................", { exact: true }).waitFor();
    assert.equal(await article.getByText("Reasoning after the calls").isVisible(), true);
    assert.deepEqual(requests, [{ turnId: "previous-turn", scope: "series", groupId: series[0].seriesId, offset: 0, summaryOnly: true }]);
    response.resolve();
    await first.getByText("Synthetic tool 49", { exact: true }).waitFor();
    assert.equal(await first.locator(".activity-item").count(), 50);
    assert.equal(await article.locator(".activity-feed").last().getAttribute("open"), null);
    assert.deepEqual(errors, []);
  } finally { response.resolve(); await browser.close(); }
});

test("one historical disclosure shows reasoning while its action page is pending", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 844 } });
  const firstAttempt = Promise.withResolvers();
  const retryAttempt = Promise.withResolvers();
  const requests = [];
  try {
    const fixtureHistory = structuredClone(history);
    fixtureHistory.items[0].activityCount = 1;
    fixtureHistory.items[0].activityGroups = [{ id: "thought-1", reasoning: "Reasoning from the common history", activityCount: 1 }];
    const errors = await openFixture(page, {
      fixtureHistory, activityPageReader: async params => {
        requests.push(params);
        const { provider, threadId, streamId, activityPage } = params;
        const turnId = await (requests.length === 1 ? firstAttempt.promise : retryAttempt.promise);
        return { provider, threadId, streamId, activityPage: { ...activityPage, turnId, groupId: "",
          generation: "stored-actions", nextOffset: null, entries: [{ id: "mcp-1", label: "MCP result", detail: "Requested detail" }] } };
      },
    });
    const article = page.locator('[data-chat-pane] [data-role="agent"][data-turn-id="previous-turn"]');
    const trace = article.locator("details.turn-trace");
    const summary = trace.locator(":scope > summary");
    await summary.waitFor();
    assert.match(await summary.innerText(), /Рассуждения и действия|Выполненные действия/u);
    assert.equal(await article.locator("summary").count(), 1);
    assert.equal(requests.length, 0);
    await summary.click();
    await trace.getByText("Reasoning from the common history").waitFor();
    await trace.getByText("..................", { exact: true }).waitFor();
    firstAttempt.resolve("wrong-turn");
    await trace.getByText("Сервер вернул другую страницу действий").waitFor();
    assert.equal(await trace.getByText("MCP result").count(), 0);
    await trace.getByRole("button", { name: "Повторить" }).click();
    await trace.getByText("..................", { exact: true }).waitFor();
    await summary.click();
    assert.equal(await trace.getByText("..................", { exact: true }).isVisible(), false);
    await summary.click();
    await trace.getByText("..................", { exact: true }).waitFor();
    retryAttempt.resolve("previous-turn");
    await trace.getByText("Requested detail").waitFor();
    assert.equal(await trace.getByText("..................", { exact: true }).count(), 0);
    assert.equal(await trace.getByText("Reasoning from the common history").isVisible(), true);
    await summary.click();
    await summary.click();
    await trace.getByText("Requested detail").waitFor();
    assert.deepEqual(requests.map(({ provider, threadId, streamId, activityPage }) =>
      [provider, threadId, streamId, activityPage.turnId, activityPage.scope, activityPage.offset]),
    Array.from({ length: 2 }, () => ["codex", "thread-a", "stream-a", "previous-turn", "grouped", 0]));
    assert.deepEqual(errors, []);
  } finally { firstAttempt.resolve(""); retryAttempt.resolve(""); await browser.close(); }
});
