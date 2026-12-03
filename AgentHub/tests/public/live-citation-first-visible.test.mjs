import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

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
