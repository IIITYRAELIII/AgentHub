import assert from "node:assert/strict";
import test from "node:test";
import { applyFixtureSnapshot, launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const turnId = "citation-handoff";
const identity = { provider: "codex", threadId: "thread-a", streamId: "stream-a" };
const users = [
  { role: "user", itemId: "first-user", turnUserSlot: "root", clientUserMessageId: "packet-a",
    text: "Root request", responseAnnotations: [
      { text: "Selection A1", annotation: "Comment A1" }, { text: "Selection A2", annotation: "Comment A2" },
    ] },
  { role: "user", itemId: "second-user", turnUserSlot: "steer", clientUserMessageId: "packet-b",
    text: "Steer request", responseAnnotations: [{ text: "Selection B1", annotation: "Comment B1" }] },
];
const headline = "Exact final answer";
const parts = ["Answer A1.", "Answer B1.", "Answer A2."];
const answer = headline + "\n\n" + parts.map((p, index) => "Цитата " + (index === 2 ? 2 : 1) + "\n" + p).join("\n\n");
let cursor = 0;
const refs = [1, 1, 2].map((index, i) => {
  const marker = "Цитата " + index;
  const start = answer.indexOf(marker, cursor);
  cursor = start + marker.length;
  return { index, position: { start, end: cursor },
    target: { clientUserMessageId: users[i === 1 ? 1 : 0].clientUserMessageId, explicitBatch: true, batchScoped: true } };
});
const expected = ["Comment A1", "Comment B1", "Comment A2"];
const finalMessage = {
  role: "agent", itemId: turnId + ":rollout-agent:final", phase: "final_answer",
  text: answer, responseAnnotationReferences: refs,
};
const pageOf = (version, messages, completed, terminalRevision = 1) => ({
  ...identity, start: 0, end: 1, total: 1, messageTotal: messages.length, version,
  items: [{ id: turnId, status: completed ? "completed" : "running", completed,
    active: !completed, ...(completed ? { terminalRevision } : {}), messages }],
});
const capture = async page => {
  await page.evaluate(title => {
    window.__firstFinalPaint = new Promise(resolve => {
      const probe = () => {
        const node = [...document.querySelectorAll("[data-chat-log] [data-message-id] .msg-body")]
          .find(value => value.textContent.includes(title) && value.getClientRects().length);
        if (!node) { requestAnimationFrame(probe); return; }
        resolve({
          citations: [...node.querySelectorAll("button[data-response-citation-target] .msg-response-citation-quote")].map(x => x.textContent),
          version: window.__agentHubFixture.history.version,
        });
      };
      requestAnimationFrame(probe);
    });
  }, headline);
};

for (const mode of ["missing source annotations", "omitted final phase and refs"]) {
  test("normal live chat: " + mode, { timeout: 30_000 }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(5000);
      const initial = snapshot();
      initial.version = "annotated-active";
      Object.assign(initial.tasks[0], { running: true, run: {
        turnId, clientUserMessageId: users[0].clientUserMessageId, operationKind: "user-turn",
        projectionState: "active", startedAt: new Date().toISOString(), userMessages: users,
      } });
      const opened = await openFixture(page, {
        fixtureSnapshot: initial, fixtureHistory: pageOf("active", users, false),
      });
      const reloadHistory = async history => {
        const syncMarker = "Fixture read " + history.version;
        history.items[0].messages.splice(-1, 0, {
          role: "user", itemId: "read-sentinel", clientUserMessageId: "read-sentinel",
          turnUserSlot: "steer", text: syncMarker,
        });
        await page.evaluate(value => { window.__agentHubFixture.history = value; }, history);
        await page.locator("[data-stream-task-id='stream-b']").first().click();
        await page.locator("[data-stream-task-id='stream-a']").first().click();
        await page.locator("[data-chat-log]").getByText(syncMarker, { exact: true }).waitFor({ state: "attached" });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      };
      const buttons = page.locator("[data-chat-log] button[data-response-citation-target] .msg-response-citation-quote");
      await capture(page);
      if (mode === "missing source annotations") {
        const sparse = users.map(({ responseAnnotations, ...user }) => user);
        await reloadHistory(pageOf("first-final", [...sparse, finalMessage], true));
        const first = await page.evaluate(() => window.__firstFinalPaint);
        await reloadHistory(pageOf("second-thin-sources", [...sparse, finalMessage], true));
        const secondThin = await buttons.allTextContents();
        await reloadHistory(pageOf("late-complete", [...users, finalMessage], true));
        const later = await buttons.allTextContents();
        console.log(JSON.stringify({ mode, first, secondThin, later }));
        assert.deepEqual(later, expected, "control supplies the complete targets");
        assert.deepEqual(first, { version: "first-final", citations: expected });
        assert.deepEqual(secondThin, expected, "a second sparse source page keeps the exact shown cards");
        await reloadHistory(pageOf("source-explicitly-empty", [
          { ...users[0], responseAnnotations: [] }, users[1], finalMessage,
        ], true));
        assert.deepEqual(await buttons.allTextContents(), ["Comment B1"]);
        await reloadHistory(pageOf("thin-after-source-clear", [...sparse, finalMessage], true));
        assert.deepEqual(await buttons.allTextContents(), ["Comment B1"]);
      } else {
        await reloadHistory(pageOf("complete-first", [...users, finalMessage], true));
        const first = await page.evaluate(() => window.__firstFinalPaint);
        const { phase, responseAnnotationReferences, ...sparse } = finalMessage;
        const thinUsers = users.map(({ responseAnnotations, ...user }) => user);
        await reloadHistory(pageOf("sparse-reread", [...thinUsers, sparse], true));
        const later = await buttons.allTextContents();
        console.log(JSON.stringify({ mode, first, later }));
        assert.deepEqual(first, { version: "complete-first", citations: expected });
        assert.deepEqual(later, expected, "body-only reread keeps existing exact links");
        await reloadHistory(pageOf("second-sparse-reread", [...thinUsers, sparse], true));
        assert.deepEqual(await buttons.allTextContents(), expected);
        await reloadHistory(pageOf("references-explicitly-empty", [
          ...users, { ...finalMessage, responseAnnotationReferences: [] },
        ], true));
        assert.deepEqual(await buttons.allTextContents(), []);
        await reloadHistory(pageOf("no-refs-after-clear", [...users, sparse], true));
        assert.deepEqual(await buttons.allTextContents(), []);
      }
      assert.deepEqual(opened, []);
    } finally { await browser.close(); }
  });
}

test("the first body-only terminal revision keeps the displayed live citations", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(5000);
    const initial = snapshot();
    initial.version = "handoff-live-final";
    const itemId = "msg_native_final";
    Object.assign(initial.tasks[0], { running: true, run: {
      turnId, clientUserMessageId: users[0].clientUserMessageId, operationKind: "user-turn",
      projectionState: "active", startedAt: new Date().toISOString(), userMessages: users,
      response: answer, responsePhase: "final_answer", responseItemId: itemId,
      responseFinalItemCompleted: true, responseAnnotationReferences: refs,
    } });
    const thinUsers = users.map(({ responseAnnotations, ...user }) => user);
    const pending = structuredClone(initial);
    pending.version = "handoff-pending";
    delete pending.tasks[0].run.response;
    delete pending.tasks[0].run.responseAnnotationReferences;
    const errors = await openFixture(page, {
      fixtureSnapshot: pending, fixtureHistory: pageOf("handoff-pending", thinUsers, false),
    });
    await page.evaluate(() => {
      window.__handoffTrace = [];
      window.AgentHubCommandTrace.bindReporter(async ({ events }) => window.__handoffTrace.push(...events));
    });
    const quotes = "button[data-response-citation-target] .msg-response-citation-quote";
    const live = page.locator("[data-chat-live] " + quotes);
    const history = page.locator("[data-chat-log] " + quotes);
    const paints = () => page.evaluate(async () => {
      await window.AgentHubCommandTrace.flush();
      return window.__handoffTrace.filter(event => event.commandId === "packet-a"
        && event.metadata?.action === "terminal-citation-paint" && event.outcome === "succeeded")
        .map(event => [event.metadata.source, event.metadata.citationCount]);
    });
    const waitForPaint = async (source, count, expectedTotal) => {
      for (let frame = 0; frame < 24; frame++) {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
        const observed = await paints();
        if (observed.length < expectedTotal) continue;
        assert.deepEqual(observed.at(-1), [source, count]);
        return;
      }
      assert.fail(`missing citation paint ${source}/${count} at ${expectedTotal}: ${JSON.stringify(await paints())}`);
    };
    await applyFixtureSnapshot(page, initial);
    await live.first().waitFor();
    assert.deepEqual(await live.allTextContents(), expected);
    await waitForPaint("live-final", 3, 1);

    const cleared = structuredClone(initial);
    cleared.version = "handoff-live-clear";
    cleared.tasks[0].run.responseAnnotationReferences = [];
    await applyFixtureSnapshot(page, cleared);
    await live.first().waitFor({ state: "detached" });
    await waitForPaint("live-final", 0, 2);
    const omitted = structuredClone(cleared);
    omitted.version = "handoff-live-omit-after-clear";
    delete omitted.tasks[0].run.responseAnnotationReferences;
    await applyFixtureSnapshot(page, omitted);
    await waitForPaint("live-final", 0, 3);
    await applyFixtureSnapshot(page, { ...initial, version: "handoff-live-restored" });
    await live.first().waitFor();
    await waitForPaint("live-final", 3, 4);

    const terminal = structuredClone(initial);
    terminal.version = "handoff-compact-terminal";
    delete terminal.tasks[0].run;
    Object.assign(terminal.tasks[0], {
      running: false, lastAnswer: "", lastAnswerTurnId: "earlier-turn", lastAnswerRevision: 1,
    });
    await applyFixtureSnapshot(page, terminal);
    await page.locator("[data-chat-live]").waitFor({ state: "hidden" });
    await history.first().waitFor();
    const promoted = await history.allTextContents();
    assert.deepEqual(promoted, expected, "the promoted final has the live source packets");
    await waitForPaint("snapshot-final", 3, 5);

    const exact = structuredClone(terminal);
    exact.version = "handoff-first-revision";
    Object.assign(exact.tasks[0], {
      lastAnswer: answer, lastAnswerTurnId: turnId,
      latestFinal: { provider: identity.provider, threadId: identity.threadId, turnId, revision: 1 },
    });
    await applyFixtureSnapshot(page, exact);
    await page.locator("[data-chat-log] [data-message-id$=':snapshot-final']").getByText(headline).waitFor();
    assert.deepEqual(await history.allTextContents(), expected, "the first revision keeps the exact packets");
    await waitForPaint("snapshot-final", 3, 6);
    await applyFixtureSnapshot(page, { ...exact, version: "handoff-repeat" });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await paints(), [
      ["live-final", 3], ["live-final", 0], ["live-final", 0], ["live-final", 3],
      ["snapshot-final", 3], ["snapshot-final", 3],
    ]);
    const receipts = await page.evaluate(() => window.__handoffTrace.filter(event => event.commandId === "packet-a"
      && event.metadata?.action === "terminal-citation-received").map(event => event.metadata.citationReferenceCount));
    assert.deepEqual(receipts, [3, 0, undefined, 3, undefined, undefined]);

    const read = async (version, messages) => {
      const sentinel = { role: "user", itemId: "read-sentinel", clientUserMessageId: "read-sentinel",
        turnUserSlot: "steer", text: version };
      await page.evaluate(value => { window.__agentHubFixture.history = value; },
        pageOf(version, [...messages.slice(0, -1), sentinel, messages.at(-1)], true));
      await page.locator("[data-stream-task-id='stream-b']").first().click();
      await page.locator("[data-stream-task-id='stream-a']").first().click();
      await page.locator("[data-chat-log]").getByText(version, { exact: true }).waitFor({ state: "attached" });
      return history.allTextContents();
    };
    const thin = await read("Handoff first thin page", [...thinUsers, finalMessage]);
    const complete = await read("Handoff complete page", [...users, finalMessage]);
    assert.deepEqual(complete, expected);
    assert.deepEqual(thin, expected, "canonical history must keep verified packets from the promoted final");
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

for (const targetSlot of ["root", "steer"]) test(`a thin terminal page keeps the exact ${targetSlot} citation beside the plain label`, { timeout: 30_000 }, async t => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(5_000);
    const command = "10000000-0000-4000-8000-000000000001";
    const source = { ...users[0], clientUserMessageId: command };
    const other = users[1];
    const target = targetSlot === "root" ? source : other;
    const neighbor = target === source ? other : source;
    const [{ annotation: comment, text: selection }] = target.responseAnnotations;
    const text = `${headline}\n\nЦитата 1\nAnswer.\n\nPlain label:\n\nЦитата 1`;
    const start = text.indexOf("Цитата 1");
    const references = [{ index: 1, position: { start, end: start + "Цитата 1".length },
      target: { clientUserMessageId: target.clientUserMessageId, explicitBatch: true, batchScoped: true } }];
    const itemId = "msg_exact_final";
    const initial = snapshot();
    initial.version = "live-exact-citation";
    Object.assign(initial.tasks[0], { running: true, run: {
      turnId, clientUserMessageId: command, operationKind: "user-turn",
      projectionState: "active", startedAt: new Date().toISOString(), userMessages: [source, other],
      response: text, responsePhase: "final_answer", responseItemId: itemId,
      responseFinalItemCompleted: true, responseAnnotationReferences: references,
    } });
    const provisional = pageOf("provisional-terminal", [
      { role: "agent", itemId: `${turnId}:agent:final`, phase: "final", text },
    ], true);
    const errors = await openFixture(page, { fixtureSnapshot: initial,
      fixtureHistory: provisional });
    const live = page.locator("[data-chat-live] button[data-response-citation-target]");
    const bodies = '[data-chat-log] [data-role="agent"] > .msg-body';
    const quote = page.locator(`${bodies} button[data-response-citation-target]`);
    await live.getByText(comment).waitFor();
    await page.evaluate(() => {
      window.__citationHandoffSpans = [];
      window.AgentHubCommandTrace.bindReporter(async ({ events }) => window.__citationHandoffSpans.push(...events));
    });

    const terminal = structuredClone(initial);
    terminal.version = "compact-complete";
    delete terminal.tasks[0].run;
    Object.assign(terminal.tasks[0], { running: false, lastAnswer: "", lastAnswerTurnId: turnId,
      lastAnswerRevision: 1, latestFinal: { ...identity, turnId, revision: 1 } });
    await capture(page);
    await applyFixtureSnapshot(page, terminal);
    const firstFrame = await page.evaluate(() => window.__firstFinalPaint);
    const paint = await page.evaluate(async command => {
      for (let frame = 0; frame < 24; frame++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        await window.AgentHubCommandTrace.flush();
        const paint = window.__citationHandoffSpans.find(event => event.commandId === command
          && event.metadata?.action === "terminal-citation-paint" && event.metadata.source === "snapshot-final"
          && event.outcome !== "started");
        if (paint) return paint;
      }
      return null;
    }, command);
    t.diagnostic(JSON.stringify({ firstFrame, paint: paint && {
      outcome: paint.outcome, textRendered: paint.metadata.textRendered,
      cards: paint.metadata.citationCount, fallback: paint.metadata.citationFallbackCount,
    } }));
    assert.deepEqual(firstFrame, { version: "provisional-terminal", citations: [comment] });
    assert.equal(await page.locator(bodies).evaluate(body => body.parentElement.dataset.itemId), `${turnId}:agent:final`);
    assert.ok(paint, "the exact promoted final must report its first paint");
    const { outcome, metadata } = paint;
    assert.deepEqual([outcome, metadata.citationItemId, metadata.terminalRevision,
      metadata.textRendered, metadata.citationCount, metadata.citationFallbackCount], ["succeeded", itemId, 1, true, 1, 0]);

    const readHistory = async (version, sourceRows, references) => {
      const final = { role: "agent", itemId, phase: "final_answer", text,
        ...(references ? { responseAnnotationReferences: references } : {}) };
      const sentinel = { role: "user", itemId: "read-sentinel", clientUserMessageId: "read-sentinel",
        turnUserSlot: "root", text: version };
      const history = pageOf(version, [...sourceRows, final], true);
      history.items.unshift({ id: "read-marker-turn", completed: true, status: "completed", messages: [sentinel] });
      Object.assign(history, { end: 2, total: 2, messageTotal: history.messageTotal + 1 });
      await page.evaluate(value => { window.__agentHubFixture.history = value; }, history);
      await page.evaluate(({ selector, version }) => {
        window.__historyFrame = new Promise(resolve => {
          const read = () => {
            const log = document.querySelector("[data-chat-log]");
            const body = document.querySelector(selector);
            if (!body?.getClientRects().length || !log.textContent.includes(version)) return requestAnimationFrame(read);
            resolve({
              cards: [...body.querySelectorAll("button[data-response-citation-target] .msg-response-citation-quote")]
                .map(node => node.textContent),
              fallback: body.querySelectorAll(".msg-response-citation.is-fallback").length,
              marker: [...body.querySelectorAll("p")].some(node => node.textContent === "Цитата 1"),
            });
          };
          requestAnimationFrame(read);
        });
      }, { selector: bodies, version });
      await page.locator("[data-stream-task-id='stream-b']").first().click();
      await page.locator("[data-stream-task-id='stream-a']").first().click();
      await page.locator("[data-chat-log]").getByText(version, { exact: true }).waitFor({ state: "attached" });
      return page.evaluate(() => window.__historyFrame);
    };
    const { responseAnnotations, ...thinTarget } = target;
    const assertCard = async (frame) => {
      assert.deepEqual(frame, { cards: [comment], fallback: 0, marker: true });
      await quote.click();
      await page.locator(`[data-item-id="${target.itemId}"] .msg-annotation-content.is-citation-target`)
        .getByText(selection, { exact: true }).waitFor();
      assert.equal(await page.locator(`[data-item-id="${neighbor.itemId}"] .is-citation-target`).count(), 0);
    };
    if (targetSlot === "root") {
      const clearedReferences = { cards: [], fallback: 0, marker: true };
      assert.deepEqual(await readHistory("References cleared without users", [], []), clearedReferences);
      assert.deepEqual(await readHistory("References omitted without users", []), clearedReferences);
      await assertCard(await readHistory("References restored without users", [], references));
    } else {
      await assertCard(await readHistory("Root arrived without addressed steer", [source], references));
      await assertCard(await readHistory("Root still without addressed steer", [source]));
    }
    const sourceRows = targetSlot === "root" ? [thinTarget, neighbor] : [neighbor, thinTarget];
    await assertCard(await readHistory("First thin terminal page", sourceRows));
    await assertCard(await readHistory("Second thin terminal page", sourceRows));
    const clearedRows = sourceRows.map(row => row === thinTarget ? { ...row, responseAnnotations: [] } : row);
    const noCard = { cards: [], fallback: 1, marker: true };
    assert.deepEqual(await readHistory("Source explicitly cleared", clearedRows, references), noCard);
    assert.deepEqual(await readHistory("Thin page after the clear", sourceRows, references), noCard);
    await assertCard(await readHistory("Complete terminal page", [source, other], references));
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
