import assert from "node:assert/strict";
import test from "node:test";
import { clientPerformanceTraceSpans } from "../../src/application/client-performance-trace.mjs";
import { applyFixtureSnapshot, launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

function activeSnapshot(version, turnId = "turn-finished") {
  const value = snapshot();
  value.version = version;
  value.tasks[0] = { ...value.tasks[0], running: true, run: {
    turnId, clientUserMessageId: `client-${turnId}`,
    operationKind: "user-turn", projectionState: "active", stage: "working",
    startedAt: new Date(Date.now() - 180_000).toISOString(),
    userMessages: [{ role: "user", itemId: `user-${turnId}`,
      clientUserMessageId: `client-${turnId}`, text: "Question" }],
  } };
  return value;
}

const finalHistory = {
  provider: "codex", threadId: "thread-a", streamId: "stream-a",
  version: "durable-final", start: 0, end: 1, total: 1, messageTotal: 2,
  items: [{ id: "turn-finished", completed: true, terminalRevision: 3,
    messages: [
      { role: "user", itemId: "user-turn-finished", text: "Question",
        clientUserMessageId: "client-turn-finished" },
      { role: "agent", itemId: "answer-turn-finished", phase: "final", text: "Full final answer" },
    ] }],
};

async function afterPaint(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

for (const { withCitation, whileHidden } of [
  { withCitation: false, whileHidden: false },
  { withCitation: true, whileHidden: false },
  { withCitation: true, whileHidden: true },
]) {
  const scenario = whileHidden ? "already received while hidden" : withCitation ? "with a citation" : "without a citation";
  test(`returning to a running Stream shows the full final ${scenario}`, {
    timeout: 25_000,
  }, async (t) => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.addInitScript(() => {
        window.__finalVisible = true;
        window.__finalTraceEvents = [];
        Object.defineProperty(document, "hidden", { configurable: true, get: () => !window.__finalVisible });
        Object.defineProperty(document, "visibilityState", {
          configurable: true, get: () => window.__finalVisible ? "visible" : "hidden",
        });
      });
      const initial = activeSnapshot("final-return-active");
      const partial = "Partial answer [source](https://exam";
      initial.tasks[0].run.response = partial;
      initial.tasks[0].run.responsePhase = "final_answer";
      initial.tasks[0].run.responseItemId = "answer-turn-finished";
      initial.tasks[0].run.userMessages[0].responseAnnotations = [{ text: "Selected text", annotation: "My note" }];
      let snapshotReads = 0;
      page.on("request", request => {
        if (new URL(request.url()).pathname === "/api/snapshot") snapshotReads++;
      });
      const errors = await openFixture(page, { surface: "web", fixtureSnapshot: initial });
      await page.evaluate(() => {
        window.AgentHubCommandTrace.bindReporter(async ({ events }) => window.__finalTraceEvents.push(...events));
      });
      const body = page.locator("[data-chat-live] [data-live-body]");
      await body.getByText(partial, { exact: true }).waitFor();
      await afterPaint(page);
      const final = `Full final answer. [source](https://example.com/read) End.${withCitation ? "\n\nЦитата 1\n" : ""}`;
      const response = structuredClone(initial);
      response.version = "final-return-complete";
      Object.assign(response.tasks[0].run, {
        response: final, responseFinalItemCompleted: true,
        ...(withCitation ? { responseAnnotationReferences: [{
          index: 1, position: { start: final.indexOf("Цитата 1"), end: final.indexOf("Цитата 1") + 8 },
          target: { clientUserMessageId: "client-turn-finished", explicitBatch: true, batchScoped: true },
        }] } : {}),
      });
      await page.evaluate(response => {
        window.__finalVisible = false;
        document.dispatchEvent(new Event("visibilitychange"));
        window.__agentHubFixture.snapshot = response;
      }, response);
      if (whileHidden) {
        await body.getByRole("link", { name: "source" }).waitFor();
        await page.waitForFunction(() => window.__finalTraceEvents.some(span =>
          span.metadata?.action === "terminal-live-final-received" && span.outcome === "succeeded"));
        const hiddenPainted = await page.evaluate(() => window.__finalTraceEvents.some(span =>
          span.metadata?.action === "terminal-live-final-paint" && span.outcome === "succeeded"));
        assert.equal(hiddenPainted, false);
      }
      const callsBefore = snapshotReads;
      const seen = await page.evaluate(() => new Promise(resolve => {
        window.__finalVisible = true;
        const started = performance.now();
        document.dispatchEvent(new Event("visibilitychange"));
        const inspect = () => {
          const node = document.querySelector("[data-chat-live] [data-live-body]");
          const link = node?.querySelector('a[href="https://example.com/read"]');
          if (!link || !node.textContent.includes("End.")) { requestAnimationFrame(inspect); return; }
          resolve({
            elapsedMs: performance.now() - started,
            citations: node.querySelectorAll("button[data-response-citation-target]").length,
          });
        };
        requestAnimationFrame(inspect);
      }));
      t.diagnostic(JSON.stringify({ ...seen, snapshotReads: snapshotReads - callsBefore }));
      assert.equal(seen.citations, withCitation ? 1 : 0);
      assert.equal(snapshotReads - callsBefore, whileHidden ? 0 : 1);
      assert.ok(seen.elapsedMs < 750, "the terminal frame must not wait for the next regular poll");
      await afterPaint(page);
      await page.waitForFunction(() => window.__finalTraceEvents.some(span => span.commandId === "client-turn-finished"
        && span.metadata?.action === "terminal-live-final-paint" && span.outcome === "succeeded"));
      const events = await page.evaluate(() => window.__finalTraceEvents
        .filter(span => span.metadata?.action?.startsWith("terminal-live-final")));
      const observed = clientPerformanceTraceSpans({ events }).filter(span => span.outcome === "succeeded");
      assert.deepEqual(observed.map(span => [span.commandId, span.metadata.action, span.metadata.turnId]), [
        ["client-turn-finished", "terminal-live-final-received", "turn-finished"],
        ["client-turn-finished", "terminal-live-final-paint", "turn-finished"],
      ]);
      assert.equal(observed[1].metadata.count, withCitation ? 1 : 0);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

for (const replaceTurn of [false, true]) {
  test(`an offscreen final ${replaceTurn ? "cannot paint after its turn is superseded" : "is first measured after scrolling to it"}`, {
    timeout: 25_000,
  }, async t => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const initial = activeSnapshot("viewport-active", "turn-viewport");
      Object.assign(initial.tasks[0].run, {
        response: "Partial answer [source](https://exam", responsePhase: "final_answer", responseItemId: "answer-viewport",
      });
      const history = structuredClone(finalHistory);
      history.items[0].id = "previous";
      history.items[0].messages = [{ role: "agent", itemId: "previous-answer", phase: "final",
        text: Array.from({ length: 92 }, (_, n) => `Earlier paragraph ${n}`).join("\n\n") }];
      history.messageTotal = 1;
      const errors = await openFixture(page, { surface: "web", fixtureSnapshot: initial, fixtureHistory: history });
      await page.getByText("Earlier paragraph 0", { exact: true }).waitFor({ state: "attached" });
      await page.evaluate(() => {
        window.__finalTraceEvents = [];
        window.AgentHubCommandTrace.bindReporter(async ({ events }) => window.__finalTraceEvents.push(...events));
      });
      const scroll = page.locator("[data-chat-scroll]");
      await scroll.hover();
      await page.mouse.wheel(0, -9000);
      await page.waitForFunction(() => document.querySelector("[data-chat-scroll]").scrollTop < 50);
      const full = "Completed answer. [source](https://example.com/read) End.";
      const completed = structuredClone(initial);
      completed.version = "viewport-completed";
      Object.assign(completed.tasks[0].run, { response: full, responseFinalItemCompleted: true });
      const showSnapshot = (value) => page.evaluate(next => {
        window.__agentHubFixture.snapshot = next;
        document.dispatchEvent(new Event("visibilitychange"));
      }, value);
      await showSnapshot(completed);
      const body = page.locator("[data-chat-live] [data-live-body]");
      await body.getByRole("link", { name: "source" }).waitFor({ state: "attached" });
      await page.waitForFunction(() => window.__finalTraceEvents.some(event => event.commandId === "client-turn-viewport"
        && event.metadata?.action === "terminal-live-final-received"));
      const geometry = await body.evaluate(node => ({ answerTop: node.getBoundingClientRect().top,
        viewportBottom: node.closest("[data-chat-scroll]").getBoundingClientRect().bottom }));
      t.diagnostic(JSON.stringify(geometry));
      assert.ok(geometry.answerTop > geometry.viewportBottom);
      await afterPaint(page);
      const finalPaints = () => page.evaluate(async () => {
        await window.AgentHubCommandTrace.flush();
        return window.__finalTraceEvents.filter(event => event.commandId === "client-turn-viewport"
          && event.metadata?.action === "terminal-live-final-paint" && event.outcome === "succeeded").length;
      });
      assert.equal(await finalPaints(), 0, "mounted content below the fold has not painted within the chat viewport");
      if (replaceTurn) {
        const next = activeSnapshot("viewport-next", "turn-next");
        Object.assign(next.tasks[0].run, { response: "Next answer in progress", responseItemId: "answer-next" });
        await showSnapshot(next);
        await body.getByText("Next answer in progress").waitFor({ state: "attached" });
      }
      await scroll.evaluate(node => { node.scrollTop = node.scrollHeight; });
      if (!replaceTurn) {
        await page.waitForFunction(() => window.__finalTraceEvents.some(event => event.commandId === "client-turn-viewport"
          && event.metadata?.action === "terminal-live-final-paint" && event.outcome === "succeeded"));
      }
      await afterPaint(page);
      assert.equal(await finalPaints(), replaceTurn ? 0 : 1);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

test("durable exact history absorbs a late active snapshot, while the next real turn remains active", {
  timeout: 30_000,
}, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const pendingHistory = structuredClone(finalHistory);
    pendingHistory.version = "active-history";
    pendingHistory.items[0] = { id: "turn-finished", active: true, completed: false,
      messages: [finalHistory.items[0].messages[0]] };
    const errors = await openFixture(page, {
      fixtureSnapshot: activeSnapshot("terminal-live-v1"), fixtureHistory: pendingHistory,
    });
    await page.locator("[data-stream-task-id='stream-a']").first().click();
    await page.waitForFunction(() => !document.querySelector("[data-chat-live]")?.hidden);
    await page.evaluate((value) => { window.__agentHubFixture.history = value; }, finalHistory);
    await page.locator("[data-stream-task-id='stream-b']").first().click();
    await page.locator("[data-stream-task-id='stream-a']").first().click();
    await page.waitForFunction(() => document.querySelector("[data-chat-log]")?.textContent.includes("Full final answer"));
    await afterPaint(page);
    assert.equal(await page.locator("[data-chat-live]").evaluate((node) => node.hidden), true,
      "canonical active-to-final history clears the live projection immediately");
    assert.equal(await page.locator("[data-chat-scroll-down]").getAttribute("data-working"), null,
      "the tail button consumes terminal history on the same paint as the live card");
    await applyFixtureSnapshot(page, activeSnapshot("terminal-live-v2"));
    await afterPaint(page);
    assert.equal(await page.locator("[data-chat-live]").evaluate((node) => node.hidden), true,
      "same exact completed turn cannot recreate an empty working card");
    console.log(`terminal-indicator-DOM ${JSON.stringify(await page.evaluate(() => ({
      selectedTask: document.querySelector("[data-chat-pane]")?.dataset.streamChatTaskId,
      liveHidden: document.querySelector("[data-chat-live]")?.hidden,
      indicators: [...document.querySelectorAll("[data-chat-pane] .chat-scroll-down")].map(node => ({
        owner: node.closest("[data-stream-chat-task-id]")?.dataset.streamChatTaskId,
        working: node.hasAttribute("data-working"), hidden: node.hidden,
        label: node.querySelector(".chat-scroll-label")?.textContent,
      })),
      suppliedVersion: window.__agentHubFixture.snapshot.version,
      suppliedTurn: window.__agentHubFixture.snapshot.tasks[0].run?.turnId,
    })))}`);
    assert.equal(await page.locator("[data-chat-pane]").evaluate((node) => node.textContent.includes("Ход идёт")), false,
      "the selected composer also stops projecting the completed run");

    const next = activeSnapshot("terminal-live-v3", "turn-new");
    await applyFixtureSnapshot(page, next);
    await page.waitForFunction(() => !document.querySelector("[data-chat-live]")?.hidden);
    assert.ok((await page.locator("[data-chat-live]").evaluate((node) => node.dataset.messageKey)).includes("turn-new"),
      "the visible card belongs to the new exact turn");
    const terminalRun = structuredClone(next);
    terminalRun.version = "terminal-run-revision";
    terminalRun.tasks[0].run.terminalRevision = 4;
    await applyFixtureSnapshot(page, terminalRun);
    await afterPaint(page);
    assert.equal(await page.locator("[data-chat-live]").evaluate((node) => node.hidden), true);
    const idle = structuredClone(next);
    idle.version = "terminal-live-v4";
    idle.tasks[0].running = false;
    delete idle.tasks[0].run;
    await applyFixtureSnapshot(page, idle);
    await page.waitForFunction(() => document.querySelector("[data-chat-live]")?.hidden === true);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("exact positive snapshot final absorbs its run without hiding foreign or unknown finals", {
  timeout: 30_000,
}, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const initial = activeSnapshot("snapshot-final-v1");
    const errors = await openFixture(page, { fixtureSnapshot: initial });
    await page.waitForFunction(() => !document.querySelector("[data-chat-live]")?.hidden);
    for (const [index, final] of [
      { provider: "codex", threadId: "thread-a", turnId: "previous", revision: 3 },
      { provider: "codex", threadId: "other-thread", turnId: "turn-finished", revision: 3 },
      { provider: "claude", threadId: "thread-a", turnId: "turn-finished", revision: 3 },
      { provider: "codex", threadId: "thread-a", turnId: "turn-finished", revision: 0 },
    ].entries()) {
      const next = activeSnapshot(`snapshot-final-control-${index}`);
      next.tasks[0].latestFinal = final;
      await applyFixtureSnapshot(page, next);
      await afterPaint(page);
      assert.equal(await page.locator("[data-chat-live]").evaluate((node) => node.hidden), false);
    }
    const completed = activeSnapshot("snapshot-final-completed");
    completed.tasks[0].latestFinal = {
      provider: "codex", threadId: "thread-a", turnId: "turn-finished", revision: 3,
    };
    await applyFixtureSnapshot(page, completed);
    await afterPaint(page);
    assert.equal(await page.locator("[data-chat-live]").evaluate((node) => node.hidden), true);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
