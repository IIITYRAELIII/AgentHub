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

test("snapshot final paints the exact citation before history and keeps it after reload", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(4_000);
    const initial = activeSnapshot("snapshot-citation-active");
    const user = { ...finalHistory.items[0].messages[0], responseAnnotations: [
      { text: "Selected fragment", annotation: "Exact comment" },
    ] };
    initial.tasks[0].run.userMessages = [user];
    const pending = { ...finalHistory, version: "citation-pending", items: [{
      id: "turn-finished", active: true, messages: [user],
    }] };
    const answer = "Answer follows Цитата 1";
    const references = [{ index: 1, position: { start: 15, end: 23 }, target: {
      clientUserMessageId: user.clientUserMessageId, explicitBatch: true, batchScoped: true,
    } }];
    const complete = structuredClone(initial);
    complete.version = "snapshot-citation-final";
    const selected = complete.tasks[0];
    delete selected.run;
    Object.assign(selected, {
      running: false, lastAnswer: answer, lastAnswerAt: new Date().toISOString(),
      lastAnswerTurnId: "turn-finished", lastAnswerRevision: 3,
      lastAnswerReferences: references, lastAnswerClientUserMessageId: user.clientUserMessageId,
      latestFinal: { provider: "codex", threadId: "thread-a", turnId: "turn-finished", revision: 3 },
    });
    const durable = { ...finalHistory, items: [{ ...finalHistory.items[0], messages: [user, {
      ...finalHistory.items[0].messages[1], text: answer, responseAnnotationReferences: references,
    }] }] };
    const errors = await openFixture(page, { fixtureSnapshot: initial, fixtureHistory: pending });
    await page.waitForFunction(() => document.querySelector("[data-chat-live]")?.hidden === false);
    await page.evaluate(() => {
      window.__citationSpans = [];
      window.AgentHubCommandTrace.bindReporter(async ({ events }) => window.__citationSpans.push(...events));
      window.__firstFinalFrame = new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          const log = document.querySelector("[data-chat-log]");
          if (!log?.textContent.includes("Answer follows")) return;
          observer.disconnect();
          const button = log.querySelector("button[data-response-citation-target]");
          resolve({ text: button?.textContent, fixture: window.__agentHubFixture.history.version });
        });
        observer.observe(document.querySelector("[data-chat-log]"), { childList: true, subtree: true, characterData: true });
      });
    });
    await applyFixtureSnapshot(page, complete);
    await page.waitForFunction(() => document.querySelector("[data-chat-log]")?.textContent.includes("Answer follows"))
      .catch(async error => {
        console.log("Snapshot fixture failure", JSON.stringify({ errors, ...await page.evaluate(() => ({
          selected: document.querySelector("[data-chat-pane]")?.dataset.streamChatTaskId,
          log: document.querySelector("[data-chat-log]")?.textContent,
          status: window.__agentHubFixture.snapshot.version,
        })) }));
        throw error;
      });
    const first = await page.evaluate(() => window.__firstFinalFrame);
    assert.deepEqual(first, { fixture: "citation-pending", text: "Цитата 1Exact comment" });
    const check = async (target = page) => {
      const button = target.locator("[data-chat-log] button[data-response-citation-target]");
      await button.waitFor();
      assert.equal(await button.count(), 1);
      await button.click();
      await target.locator(".msg-annotation-content.is-citation-target").getByText("Selected fragment").waitFor();
    };
    await check();
    const spans = await page.evaluate(async () => {
      for (let frame = 0; frame < 24; frame++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        await window.AgentHubCommandTrace.flush();
        if (window.__citationSpans.some(event => event.metadata?.action === "terminal-citation-paint"
          && event.outcome !== "started")) break;
      }
      return window.__citationSpans.filter(event => event.metadata?.action.startsWith("terminal-citation-")
        && event.outcome !== "started");
    });
    assert.deepEqual(spans.map(span => [span.commandId, span.outcome, span.metadata.action]), [
      [user.clientUserMessageId, "succeeded", "terminal-citation-received"],
      [user.clientUserMessageId, "succeeded", "terminal-citation-paint"],
    ]);
    assert.equal(spans[0].metadata.citationReferenceCount, 1);
    assert.equal(spans[1].metadata.citationCount, 1);
    assert.equal(spans[1].metadata.citationFallbackCount, 0);
    console.log("snapshot citation trace", JSON.stringify(spans));
    const thinSnapshot = structuredClone(complete);
    thinSnapshot.version = "body-only-snapshot";
    delete thinSnapshot.tasks[0].lastAnswerReferences;
    await applyFixtureSnapshot(page, thinSnapshot);
    await check();
    const clearSnapshot = structuredClone(complete);
    clearSnapshot.version = "explicitly-cleared-snapshot";
    clearSnapshot.tasks[0].lastAnswerReferences = [];
    await applyFixtureSnapshot(page, clearSnapshot);
    await page.locator("[data-chat-log] button[data-response-citation-target]").waitFor({ state: "detached" });
    const clearedReceipt = await page.waitForFunction(async () => {
      await window.AgentHubCommandTrace.flush();
      return window.__citationSpans.find(event => event.metadata?.action === "terminal-citation-received"
        && event.metadata.source === "snapshot-final" && event.metadata.citationReferenceCount === 0);
    });
    assert.equal((await clearedReceipt.jsonValue()).commandId, user.clientUserMessageId);
    const omittedAfterClear = structuredClone(thinSnapshot);
    omittedAfterClear.version = "omitted-after-snapshot-clear";
    delete omittedAfterClear.tasks[0].lastAnswerClientUserMessageId;
    await applyFixtureSnapshot(page, omittedAfterClear);
    await page.waitForFunction(async () => {
      await window.AgentHubCommandTrace.flush();
      const receipts = window.__citationSpans.filter(event => event.metadata?.action === "terminal-citation-received"
        && event.metadata.source === "snapshot-final");
      const clear = receipts.findIndex(event => event.metadata.citationReferenceCount === 0);
      return clear >= 0 && receipts.slice(clear + 1).some(event =>
        event.commandId === receipts[clear].commandId && !Object.hasOwn(event.metadata, "citationReferenceCount"));
    });
    const restoredSnapshot = { ...complete, version: "restored-snapshot-citation" };
    await applyFixtureSnapshot(page, restoredSnapshot);
    await check();
    const thinHistory = structuredClone(durable);
    thinHistory.version = "body-only-history";
    delete thinHistory.items[0].messages[1].responseAnnotationReferences;
    const loadHistory = async value => {
      await page.evaluate(value => {
        window.__agentHubFixture.history = value;
      }, value);
      await page.locator("[data-stream-task-id='stream-b']").first().click();
      await page.locator("[data-stream-task-id='stream-a']").first().click();
      await page.waitForFunction(() => document.querySelector('[data-chat-log] [data-item-id="answer-turn-finished"]'))
        .catch(async error => {
          console.log("History handoff fixture", JSON.stringify(await page.evaluate(() => ({
            nodes: Array.from(document.querySelectorAll("[data-chat-log] [data-item-id]"),
              node => [node.dataset.itemId, node.dataset.messageId, node.dataset.terminalRevision]),
            reads: JSON.parse(localStorage.getItem("fixture:bridge-log") ?? "[]")
              .filter(entry => entry.action === "task-history").slice(-3),
          }))));
          throw error;
        });
    };
    await loadHistory(thinHistory);
    await check();
    await loadHistory(durable);
    await check();
    const cold = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    cold.setDefaultTimeout(4_000);
    const coldErrors = await openFixture(cold, { fixtureSnapshot: thinSnapshot, fixtureHistory: durable });
    await check(cold);
    await cold.reload();
    await cold.evaluate(() => window.AgentHub.showSelectedTask());
    await check(cold);
    assert.deepEqual([...errors, ...coldErrors], []);
  } finally { await browser.close(); }
});

test("an exact synthetic prompt keeps its final citation through a thin live frame and terminal handoff", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(4_000);
    const initial = activeSnapshot("s1-synthetic-active");
    const run = initial.tasks[0].run;
    const clientUserMessageId = "synthetic-batch";
    const user = { role: "user", itemId: "user-command:v1:synthetic", clientUserMessageId,
      turnUserSlot: "root", text: "Synthetic request",
      responseAnnotations: [{ text: "Selected fragment", annotation: "Exact comment" }] };
    const answer = "X".repeat(26) + " Цитата 1";
    const references = [{ index: 1, position: { start: 27, end: 35 }, target: {
      clientUserMessageId, explicitBatch: true, batchScoped: true,
    } }];
    Object.assign(run, { clientUserMessageId, userMessages: [user], response: answer,
      responsePhase: "final_answer", responseItemId: "msg_synthetic-final", responseAnnotationReferences: references });
    const pending = { ...finalHistory, version: "s1-synthetic-pending",
      items: [{ id: run.turnId, active: true, messages: [user] }] };
    const errors = await openFixture(page, { fixtureSnapshot: initial, fixtureHistory: pending });
    const live = page.locator("[data-chat-live] button[data-response-citation-target]");
    await live.waitFor();
    assert.equal(await live.getAttribute("data-response-citation-target"), "client\u001f" + clientUserMessageId);

    for (const [label, change] of [
      ["foreign item", { responseItemId: "msg_foreign" }],
      ["changed text", { response: answer + " changed" }],
      ["explicit commentary", { responsePhase: "commentary" }],
      ["explicit empty clears", { responseAnnotationReferences: [] }],
      ["exact", {}],
    ]) {
      const thin = structuredClone(initial);
      thin.version = "s1-synthetic-thin-" + label;
      delete thin.tasks[0].run.responsePhase;
      delete thin.tasks[0].run.responseAnnotationReferences;
      Object.assign(thin.tasks[0].run, change);
      await applyFixtureSnapshot(page, thin);
      await afterPaint(page);
      assert.equal(await live.count(), label === "exact" ? 1 : 0, label);
      if (label !== "exact") {
        await applyFixtureSnapshot(page, { ...initial, version: "s1-synthetic-restore-" + label });
        await live.waitFor();
      }
    }

    const complete = structuredClone(initial);
    complete.version = "s1-synthetic-idle";
    const selected = complete.tasks[0];
    delete selected.run;
    Object.assign(selected, {
      running: false, lastAnswer: "", lastAnswerTurnId: run.turnId, lastAnswerRevision: 1,
      latestFinal: { provider: "codex", threadId: "thread-a", turnId: run.turnId, revision: 1 },
    });
    await applyFixtureSnapshot(page, complete);
    const citation = target => target.locator("[data-chat-log] button[data-response-citation-target]");
    const check = async target => {
      await citation(target).waitFor();
      assert.equal(await citation(target).count(), 1);
      await citation(target).click();
      await target.locator(".msg-annotation-content.is-citation-target").getByText("Selected fragment").waitFor();
    };
    await check(page);
    const durable = { ...finalHistory, version: "s1-synthetic-durable", items: [{
      ...finalHistory.items[0], messages: [user, { ...finalHistory.items[0].messages[1], text: answer,
        responseAnnotationReferences: references }],
    }] };
    const cold = await browser.newPage({ viewport: { width: 390, height: 840 } });
    cold.setDefaultTimeout(4_000);
    const coldErrors = await openFixture(cold, { fixtureSnapshot: complete, fixtureHistory: durable });
    for (const reload of [false, true]) {
      if (reload) await cold.reload();
      await cold.evaluate(() => window.AgentHub.showSelectedTask());
      await check(cold);
    }
    assert.deepEqual([...errors, ...coldErrors], []);
  } finally { await browser.close(); }
});


test("two exact batches survive a terminal history handoff and sparse same-revision refresh", { timeout: 35_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(4_000);
    const initial = activeSnapshot("two-qualified-final");
    const run = initial.tasks[0].run;
    const users = [
      { role: "user", itemId: "user-command:v1:first", clientUserMessageId: "first-batch", turnUserSlot: "root",
        text: "First request", responseAnnotations: [{ text: "First fragment", annotation: "First comment" }] },
      { role: "user", itemId: "user-second", clientUserMessageId: "second-batch", turnUserSlot: "steer",
        text: "Second request", responseAnnotations: [{ text: "Second fragment", annotation: "Second comment" }] },
      { role: "user", itemId: "user-command:v1:service", clientUserMessageId: "service", turnUserSlot: "steer",
        text: "Build status" },
    ];
    const answer = "A".repeat(34) + "Цитата 1" + "\n\n" + "B".repeat(480) + "Цитата 1";
    const references = users.slice(0, 2).toReversed().map((user, index) => ({
      index: 1, position: { start: index ? 524 : 34, end: index ? 532 : 42 },
      target: { clientUserMessageId: user.clientUserMessageId, explicitBatch: true, batchScoped: true },
    }));
    Object.assign(run, { clientUserMessageId: users[0].clientUserMessageId, userMessages: users,
      response: answer, responseItemId: "msg_native-final", responsePhase: "final_answer",
      responseAnnotationReferences: references });
    const pending = { ...finalHistory, version: "two-qualified-pending",
      items: [{ id: run.turnId, active: true, messages: users }] };
    const exactFinal = { role: "agent", itemId: run.turnId + ":rollout-agent:final", phase: "final_answer", text: answer };
    const historyOf = (version, agent, terminalRevision = 1) => ({ ...finalHistory, version, items: [{
      id: run.turnId, completed: true, status: "completed", terminalRevision, messages: [...users, agent],
    }] });
    const errors = await openFixture(page, { fixtureSnapshot: initial, fixtureHistory: pending });
    const expected = ["client\u001fsecond-batch", "client\u001ffirst-batch"];
    const targets = (visibleRoot) => page.locator(visibleRoot + " button[data-response-citation-target]");
    const getTargets = visibleRoot => targets(visibleRoot).evaluateAll(nodes => nodes.map(node => node.dataset.responseCitationTarget));
    await targets("[data-chat-live]").first().waitFor();
    assert.deepEqual(await getTargets("[data-chat-live]"), expected);

    const show = async (history, serviceUpdate) => {
      if (serviceUpdate) history.items[0].messages[2] = { ...users[2], text: serviceUpdate };
      await page.evaluate(value => { window.__agentHubFixture.history = value; }, history);
      await page.locator("[data-stream-task-id='stream-b']").first().click();
      await page.locator("[data-stream-task-id='stream-a']").first().click();
      await page.waitForFunction(version => document.querySelector("[data-chat-log] [data-item-id='" + version + "']"),
        history.items[0].messages.at(-1).itemId);
      if (serviceUpdate) await page.locator("[data-chat-log]").getByText(serviceUpdate, { exact: true }).waitFor({ state: "attached" });
      await afterPaint(page);
    };
    await show(historyOf("two-first-body-only", exactFinal));
    assert.deepEqual(await getTargets("[data-chat-log]"), expected, "history before idle keeps the live exact references");
    await show(historyOf("two-verified", { ...exactFinal, responseAnnotationReferences: references }));
    assert.deepEqual(await getTargets("[data-chat-log]"), expected);
    await show(historyOf("two-late-body-only", { ...exactFinal, phase: "final" }), "New workflow status");
    assert.deepEqual(await getTargets("[data-chat-log]"), expected, "a later same-revision read keeps confirmed references");
    for (const [index, user] of [[0, users[1]], [1, users[0]]]) {
      await targets("[data-chat-log]").nth(index).click();
      await page.locator('[data-item-id="' + user.itemId + '"] .msg-annotation-content.is-citation-target')
        .getByText(user.responseAnnotations[0].text, { exact: true }).waitFor();
    }
    await show(historyOf("two-explicit-clear", { ...exactFinal, responseAnnotationReferences: [] }));
    assert.deepEqual(await getTargets("[data-chat-log]"), [], "an explicit history clear wins");
    await show(historyOf("two-body-only-after-clear", exactFinal));
    assert.deepEqual(await getTargets("[data-chat-log]"), [], "an omitted field does not revive cleared references");
    await show(historyOf("two-verified-before-revision", { ...exactFinal, responseAnnotationReferences: references }));
    assert.deepEqual(await getTargets("[data-chat-log]"), expected);
    await show(historyOf("two-new-revision", exactFinal, 2));
    assert.deepEqual(await getTargets("[data-chat-log]"), [], "a new terminal revision does not inherit references");
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

for (const { status, terminalFailureCode, terminalFailureDetail, detail = terminalFailureDetail } of [
  { status: "failed", terminalFailureCode: "cyber_policy", detail: "Codex отклонил запрос по правилам кибербезопасности." },
  { status: "failed", terminalFailureDetail: "Unsupported model" },
  { status: "failed" },
  { status: "aborted" },
  { status: "completed" },
]) {
  test(`terminal chat distinguishes ${terminalFailureCode ?? terminalFailureDetail ?? status} through live, Stream switching and reload`, {
    timeout: 30_000,
  }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(4000);
      const initial = activeSnapshot("failure-baseline");
      const active = initial.tasks[0];
      const turnId = active.run.turnId;
      const user = active.run.userMessages[0];
      const answer = "Промежуточный текст";
      Object.assign(active.run, { response: answer, responseItemId: "answer-partial", responsePhase: "commentary" });
      initial.pendingApprovals = [{ key: "question-b", kind: "async-user-input", state: "pending",
        provider: "codex", threadId: "thread-b", streamId: "stream-b", questions: [{ id: "q", question: "Продолжить?" }] }];
      const pending = { ...finalHistory, version: "failure-pending",
        items: [{ id: turnId, active: true, messages: [user] }] };
      const errors = await openFixture(page, { fixtureSnapshot: initial, fixtureHistory: pending });
      await page.locator("[data-chat-live]").getByText(answer).waitFor();
      const tab = id => page.locator(`.stream-tab[data-stream-task-id="${id}"]`).first();
      const rail = id => page.locator(`[data-activity-task-id="${id}"]`);
      const marker = (card, name) => card.getByRole("img", { name, exact: true });
      const expectAttentionIcon = async (card, name) => {
        const icon = marker(card, name);
        await icon.waitFor();
        assert.equal(await icon.evaluate(node => node instanceof SVGSVGElement), true);
        const { width, height } = await icon.boundingBox();
        assert.deepEqual({ width, height }, { width: 14, height: 14 });
      };
      const question = tab("stream-b");
      await question.click();
      const complete = structuredClone(initial);
      complete.version = "failure-terminal";
      const task = complete.tasks[0];
      const final = {
        provider: "codex", threadId: "thread-a", turnId, revision: 1,
        completedAt: new Date().toISOString(), status, terminalFailureCode, terminalFailureDetail,
      };
      Object.assign(task, { running: false, run: null, lastAnswer: status === "failed" ? "" : answer,
        lastAnswerTurnId: turnId, lastAnswerRevision: 1, latestFinal: final, readyAnswers: [final], unread: true });
      complete.selected = complete.tasks[1];
      const history = { ...finalHistory, version: "failure-durable", items: [{
        id: turnId, status, terminalFailureCode, terminalFailureDetail, completed: true, terminalRevision: 1,
        messages: [user, { role: "agent", itemId: "answer-partial",
          phase: status === "failed" ? "commentary" : "final", text: answer }],
      }] };
      await applyFixtureSnapshot(page, complete);
      if (status === "failed") {
        await expectAttentionIcon(tab("stream-a"), "Ошибка хода");
        await expectAttentionIcon(rail("stream-a"), "Ошибка хода");
      } else {
        await page.waitForFunction(() => document.querySelector(".stream-tab[data-stream-task-id='stream-a']")
          ?.hasAttribute("data-answer-ready"));
        assert.equal(await marker(tab("stream-a"), "Ошибка хода").count(), 0);
        assert.equal(await marker(rail("stream-a"), "Ошибка хода").count(), 0);
      }
      for (const card of [question, rail("stream-b")]) {
        await expectAttentionIcon(card, "Открытый вопрос");
        assert.equal(await marker(card, "Ошибка хода").count(), 0);
      }
      await expectAttentionIcon(page.locator(".task-workspace-item[data-workspace-id='workspace-1']"), "Открытый вопрос");
      assert.equal(await marker(tab("stream-a"), "Открытый вопрос").count(), 0);
      await tab("stream-a").click();
      const liveStatus = page.locator("[data-chat-log] [data-turn-status='failed']");
      if (status === "failed") {
        await liveStatus.waitFor();
        if (detail) await page.locator("[data-chat-log]").getByText(detail, { exact: true }).waitFor();
        else assert.equal(await page.locator("[data-chat-log] .msg-turn-failure-reason").count(), 0);
      }
      await page.evaluate(value => { window.__agentHubFixture.history = value; }, history);
      await question.click();
      await tab("stream-a").click();
      async function checkChat() {
        const log = page.locator("[data-chat-log]");
        await log.getByText(answer, { exact: true }).waitFor();
        assert.equal(await log.getByText(answer, { exact: true }).count(), 1);
        if (status === "failed") {
          if (detail) await log.getByText(detail, { exact: true }).waitFor();
          else assert.equal(await log.locator(".msg-turn-failure-reason").count(), 0);
          assert.equal(await liveStatus.count(), 1);
          assert.equal(await liveStatus.textContent(), "Ошибка");
        } else {
          assert.equal(await liveStatus.count(), 0);
          if (status === "aborted") await log.getByText("Остановлен", { exact: true }).waitFor();
        }
      }
      await checkChat();
      const cold = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      complete.selected = task;
      const coldErrors = await openFixture(cold, { fixtureSnapshot: complete, fixtureHistory: history });
      await cold.reload();
      await cold.evaluate(() => window.AgentHub.showSelectedTask());
      const coldLog = cold.locator("[data-chat-log]");
      await coldLog.getByText(answer, { exact: true }).waitFor();
      assert.equal(await coldLog.locator("[data-turn-status='failed']").count(), status === "failed" ? 1 : 0);
      if (detail) await coldLog.getByText(detail, { exact: true }).waitFor();
      if (status === "aborted") await coldLog.getByText("Остановлен", { exact: true }).waitFor();
      assert.deepEqual([...errors, ...coldErrors], []);
    } finally { await browser.close(); }
  });
}

test("an open question updates an existing Stream tab independently of its unread failure", {
  timeout: 25_000,
}, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(4000);
    const initial = snapshot();
    const failed = {
      provider: "codex", threadId: "thread-a", turnId: "failed-turn",
      revision: 1, status: "failed", completedAt: new Date().toISOString(),
    };
    Object.assign(initial.tasks[0], { unread: true, selected: false, latestFinal: failed, readyAnswers: [failed] });
    initial.tasks[1].selected = true;
    initial.selected = initial.tasks[1];
    const approval = { key: "question-a", kind: "async-user-input", state: "pending",
      provider: "codex", threadId: "thread-a", streamId: "stream-a",
      questions: [{ id: "q", question: "Продолжить?" }] };
    initial.pendingApprovals = [approval];
    const errors = await openFixture(page, { fixtureSnapshot: initial, expectedTaskId: "stream-b" });
    const tab = page.locator("[data-stream-tabs-track] [data-stream-tab-id='stream-a']");
    const rail = page.locator("[data-activity-task-id='stream-a']");
    const overflow = page.locator("[data-stream-tabs-overflow-menu] [data-stream-tab-id='stream-a']");
    const question = card => card.getByRole("img", { name: "Открытый вопрос", exact: true });
    const failure = card => card.getByRole("img", { name: "Ошибка хода", exact: true });

    async function checkQuestion(expected) {
      const state = expected ? "visible" : "detached";
      await question(rail).waitFor({ state });
      assert.equal(await question(tab).count(), Number(expected), "question on the existing tab");
      assert.equal(await overflow.locator("svg[aria-label='Открытый вопрос']").count(),
        Number(expected), "question in overflow");
      for (const card of [tab, rail]) assert.equal(await failure(card).count(), 1);
      assert.equal(await overflow.locator("svg[aria-label='Ошибка хода']").count(), 1);
    }

    const effects = () => Promise.all([tab, rail].map(card => card.evaluate(node =>
      [...node.attributes].filter(attr => /^data-(state|running|unread|answer-ready|maintenance)$/u.test(attr.name))
        .map(attr => [attr.name, attr.value]).sort())));
    await checkQuestion(true);
    const ordinaryEffects = await effects();
    await applyFixtureSnapshot(page, { ...initial, version: "question-closed", pendingApprovals: [] });
    await checkQuestion(false);
    await applyFixtureSnapshot(page, {
      ...initial, version: "question-reopened", pendingApprovals: [{ ...approval, key: "next-question-a",
        dialog: { title: "Плейлист" }, text: "Нужны подробности" }],
    });
    await checkQuestion(true);
    assert.deepEqual(await effects(), ordinaryEffects);
    await applyFixtureSnapshot(page, { ...initial, version: "dialog-closed", pendingApprovals: [] });
    await checkQuestion(false);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("compact failed revisions preserve commentary and hand the same revision's reason to history", {
  timeout: 30_000,
}, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(4000);
    const initial = activeSnapshot("failed-revision-active");
    const run = initial.tasks[0].run;
    const liveText = "Текст из текущего хода";
    const historyText = "Текст из истории хода";
    const reason = "Codex отклонил запрос по правилам кибербезопасности.";
    const revisedReason = "Unsupported model";
    const user = run.userMessages[0];
    Object.assign(run, { response: liveText, responseItemId: "failed-commentary", responsePhase: "commentary" });
    const pending = { ...finalHistory, version: "failure-history-active",
      items: [{ id: run.turnId, active: true, messages: [user] }] };
    const errors = await openFixture(page, { fixtureSnapshot: initial, fixtureHistory: pending });
    await page.locator("[data-chat-live]").getByText(liveText).waitFor();
    const log = page.locator("[data-chat-log]");
    const tab = id => page.locator(`.stream-tab[data-stream-task-id="${id}"]`).first();
    const completedAt = new Date().toISOString();
    const publish = (revision, terminalFailureCode, terminalFailureDetail) => {
      const value = structuredClone(initial);
      value.version = "failed-revision-" + revision;
      const final = { provider: "codex", threadId: "thread-a", turnId: run.turnId,
        revision, completedAt, status: "failed", terminalFailureCode, terminalFailureDetail };
      Object.assign(value.tasks[0], { running: false, run: null, latestFinal: final,
        readyAnswers: [final], lastAnswer: "", lastAnswerTurnId: run.turnId, lastAnswerRevision: 1 });
      return applyFixtureSnapshot(page, value);
    };
    const assertCard = async (revision, body, detail) => {
      const card = log.locator(`[data-role="agent"][data-terminal-revision="${revision}"]`);
      await card.getByText(body, { exact: true }).waitFor();
      await card.getByText(detail, { exact: true }).waitFor();
      assert.equal(await log.locator('[data-turn-status="failed"]').count(), 1);
    };
    await publish(1, "cyber_policy");
    await assertCard(1, liveText, reason);
    await publish(2, "cyber_policy");
    await assertCard(2, liveText, reason);
    const durable = { ...finalHistory, version: "failure-history-revision-2", items: [{
      id: run.turnId, status: "failed", completed: true, terminalRevision: 2, messages: [
        user, { itemId: "failed-commentary", role: "agent", phase: "commentary", text: historyText },
      ],
    }] };
    await page.evaluate(value => { window.__agentHubFixture.history = value; }, durable);
    await tab("stream-b").click();
    await tab("stream-a").click();
    await assertCard(2, historyText, reason);
    await publish(3, undefined, revisedReason);
    await assertCard(3, historyText, revisedReason);
    assert.equal(await log.getByText(reason, { exact: true }).count(), 0);

    const empty = structuredClone(initial);
    empty.version = "failed-without-commentary";
    const emptyFinal = { provider: "codex", threadId: "thread-a", turnId: "empty-failed",
      status: "failed", revision: 1, completedAt: new Date().toISOString() };
    Object.assign(empty.tasks[0], { running: false, run: null, lastAnswer: "", latestFinal: emptyFinal,
      readyAnswers: [emptyFinal], lastAnswerTurnId: emptyFinal.turnId, lastAnswerRevision: 1 });
    await applyFixtureSnapshot(page, empty);
    const emptyCard = log.locator('[data-role="agent"][data-turn-id="empty-failed"]');
    await emptyCard.getByText("Ошибка", { exact: true }).waitFor();
    assert.equal(await emptyCard.locator(".msg-turn-failure-reason").count(), 0);
    assert.equal(await emptyCard.getByText(historyText, { exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
