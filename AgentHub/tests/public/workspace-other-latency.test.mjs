import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("large Workspace opens DashBot and counts only visible Stream effects without losing overflow or history",
  { timeout: 30_000 }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(7_500);
      await page.addInitScript(() => {
        const getStyle = window.getComputedStyle;
        window.__contourReads = new Set();
        window.getComputedStyle = function (element, ...args) {
          if (element.matches(".stream-effect-layer")) {
            const streamId = element.parentElement?.dataset.streamTabId;
            if (streamId) window.__contourReads.add(streamId);
          }
          return getStyle.call(this, element, ...args);
        };
      });
      const initial = snapshot();
      const other = { id: "other", name: "Other", kind: "project", streams: [
        { id: "dashbot", name: "DashBot", displayName: "DashBot", ordinal: 1, threads: [{ id: "dashbot-thread" }] },
        ...Array.from({ length: 218 }, (_, index) => ({ id: `other-${index}`, ordinal: index + 2, threads: [] })),
      ] };
      initial.workspaces.push(other);
      initial.tasks.push({ ...initial.tasks[0], streamId: "dashbot", threadId: "dashbot-thread",
        workspaceId: other.id, workspaceName: other.name, streamName: "DashBot", streamDisplayName: "DashBot",
        selected: false });
      const fixtureHistory = { streamId: "dashbot", provider: "codex", threadId: "dashbot-thread",
        start: 5, end: 35, total: 35, messageTotal: 187, nextBefore: 5, version: "dashbot-head",
        items: Array.from({ length: 30 }, (_, n) => ({
          id: `turn-${n}`, completed: true, terminalRevision: 1, messages: [{
            role: "agent", itemId: `answer-${n}`, phase: "final",
            text: `Answer ${n}. ${"Long archived entries with [a link](https://example.test/) and **formatting**. ".repeat(20)}`,
          }],
        })),
      };
      const requests = [];
      page.on("request", request => {
        if (new URL(request.url()).pathname === "/api/control") {
          const value = request.postDataJSON();
          requests.push({ action: value.action, id: value.params?.clientTraceId, stream: value.params?.streamId,
            cold: value.params?.coldHistory === true });
        }
      });
      const errors = await openFixture(page, { surface: "web", fixtureSnapshot: initial, fixtureHistory });
      await page.evaluate(() => {
        window.__workspaceEvents = [];
        window.AgentHubCommandTrace.bindReporter(async ({ events }) => window.__workspaceEvents.push(...events));
      });
      const latest = page.getByText(/^Answer 29\./u);
      const tabs = page.locator("[data-stream-tabs]");
      const otherRow = page.locator('[data-workspace-select="other"]');
      await otherRow.click();
      await latest.waitFor();
      await page.waitForFunction(() => Number(document.querySelector("[data-stream-tabs-overflow-count]")?.textContent) > 195,
        null, { timeout: 7_500 });
      const far = tabs.locator(".stream-tab-group[hidden] .stream-tab").last();
      const farId = await far.getAttribute("data-stream-tab-id");
      assert.ok(Number(await tabs.locator("[data-stream-tabs-overflow-count]").textContent()) > 195);
      const visibleFrame = tabs.locator('.stream-tab[data-stream-tab-id="dashbot"] .stream-frame-outline');
      await page.waitForFunction(() => document.querySelector('.stream-tab[data-stream-tab-id="dashbot"] .stream-frame-outline')?.hasAttribute("d"),
        null, { timeout: 7_500 });
      assert.ok(await visibleFrame.getAttribute("d"));
      const hiddenReads = await tabs.evaluate(async node => {
        window.__contourReads.clear();
        node.setAttribute("data-stream-card-width-mode", "fixed");
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return [...window.__contourReads].filter(id => node.querySelector(`.stream-tab[data-stream-tab-id="${id}"]`)
          ?.closest(".stream-tab-group")?.hidden);
      });
      assert.deepEqual(hiddenReads, [], "width changes must not measure hidden tab effects");
      const cold = requests.find(request => request.action === "task-history" && request.stream === "dashbot" && request.cold);
      assert.ok(cold?.id);
      assert.ok(requests.some(request => request.action === "select-task" && request.stream === "dashbot" && request.id === cold.id));
      await page.waitForFunction(id => window.__workspaceEvents.some(span =>
        span.commandId === id && span.metadata?.action === "history-page-paint" && span.outcome === "succeeded"), cold.id,
      { timeout: 7_500 });
      const actions = await page.evaluate(id => window.__workspaceEvents.filter(span => span.commandId === id)
        .map(span => span.metadata?.action), cold.id);
      for (const action of ["workspace-open", "workspace-route", "stream-shell-paint", "history-page-paint"]) {
        assert.ok(actions.includes(action), action);
      }
      await page.locator('[data-workspace-select="workspace-1"]').click();
      await otherRow.click();
      await latest.waitFor();
      assert.equal(requests.filter(request => request.action === "task-history" && request.stream === "dashbot" && request.cold).length, 1);
      assert.ok(requests.every(request => request.action !== "send-message"));
      await tabs.locator("[data-stream-overflow-toggle]").click();
      assert.equal(await tabs.locator(`.stream-overflow-item[data-stream-tab-id="${farId}"]`).isVisible(), true);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });

test("Workspace history fallback keeps one trace when the unread turn is missing",
  { timeout: 30_000 }, async (t) => {
    const browser = await launchBrowser();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(7_500);
    const initial = snapshot();
    const task = { ...initial.tasks[0], streamId: "dashbot", threadId: "dashbot-thread",
      workspaceId: "other", workspaceName: "Other", streamName: "DashBot",
      streamDisplayName: "DashBot", selected: false, unread: true };
    const finalFor = turnId => ({ provider: "codex", threadId: task.threadId, turnId, revision: 1,
      completedAt: new Date().toISOString() });
    task.latestFinal = finalFor("latest");
    task.readyAnswers = [finalFor("missing"), task.latestFinal];
    initial.tasks.push(task);
    initial.workspaces.push({ id: "other", name: "Other", kind: "project", streams: [
      { id: task.streamId, name: "DashBot", ordinal: 1, threads: [{ id: task.threadId }] },
    ] });
    const fixtureHistory = { streamId: task.streamId, provider: task.provider, threadId: task.threadId,
      start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "dashbot-current",
      items: [{ id: "latest", completed: true, terminalRevision: 1, messages: [
        { role: "agent", itemId: "latest-answer", phase: "final", text: "DashBot fallback answer" },
      ] }] };
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot: initial, fixtureHistory });
    const exactOpens = [];
    await page.route(url => url.pathname === "/api/control", async route => {
      const request = route.request().postDataJSON();
      if (request.action !== "open-turn" || request.params.streamId !== task.streamId) return route.fallback();
      exactOpens.push(request.params);
      return route.fulfill({ status: 400, json: { ok: false, error: "Ход не найден в журнале" } });
    });
    await page.evaluate(() => {
      window.__workspaceEvents = [];
      window.AgentHubCommandTrace.bindReporter(async ({ events }) => window.__workspaceEvents.push(...events));
    });
    const fallbackRequest = page.waitForRequest(request => {
      if (new URL(request.url()).pathname !== "/api/control") return false;
      const control = request.postDataJSON();
      return control?.action === "open-task" && control.params?.streamId === task.streamId;
    });
    await page.locator('[data-workspace-select="other"]').click();
    const fallback = (await fallbackRequest).postDataJSON().params;
    await page.getByText("DashBot fallback answer").waitFor();
    await page.waitForFunction(() => window.__workspaceEvents.some(span =>
      span.metadata?.action === "workspace-open" && span.outcome === "succeeded"));
    const id = await page.evaluate(() => window.__workspaceEvents.find(span =>
      span.metadata?.action === "workspace-open" && span.outcome === "succeeded").commandId);
    assert.deepEqual(exactOpens.map(open => [open.turnId, open.clientTraceId]), [["missing", id]]);
    assert.equal(fallback.clientTraceId, id);
    await page.waitForFunction(id => {
      const actions = window.__workspaceEvents.filter(span => span.commandId === id && span.outcome === "succeeded")
        .map(span => span.metadata?.action);
      return ["workspace-route", "stream-shell-paint", "history-page-paint"].every(action => actions.includes(action));
    }, id, { timeout: 7_500 });
    assert.equal(new URL(page.url()).hash, "#/chat/stream/dashbot");
    assert.deepEqual(errors.filter(error =>
      error !== "Failed to load resource: the server responded with a status of 400 (Bad Request)"), []);
    t.diagnostic(JSON.stringify({ traceId: id, exactOpenId: exactOpens[0].clientTraceId,
      fallbackId: fallback.clientTraceId, workspaceRoute: true, shellPaint: true, historyPaint: true }));
  });
