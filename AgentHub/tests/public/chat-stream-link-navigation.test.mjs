import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture } from "./composer-production.fixture.mjs";

test("Stream links in a Markdown table open the chat in the same tab", { timeout: 30_000 }, async () => {
  const taskId = "11111111-1111-4111-8111-111111111111";
  const history = {
    provider: "codex", threadId: "thread-a", streamId: "stream-a",
    start: 0, end: 1, total: 1, messageTotal: 2, nextBefore: null, version: "stream-links",
    items: [{
      id: "stream-link-turn", completed: true, terminalRevision: 1,
      prompt: "Show the links",
      answer: [
        "| Destination | Link |",
        "| --- | --- |",
        "| Absolute Stream | [История DashBot](http://127.0.0.1:8787/#/chat/stream/stream-b) |",
        "| Hash Stream | [Stream hash](#/chat/stream/stream-b) |",
        "| Foreign Stream | [External](https://example.com/#/chat/stream/stream-b) |",
        "| Task | [Card](agent-hub://task/" + taskId + ") |",
      ].join("\n"),
    }],
  };
  const browser = await launchBrowser();
  try {
    for (const name of ["История DashBot", "Stream hash"]) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(5000);
      try {
        const errors = await openFixture(page, { surface: "web", fixtureHistory: history,
          initialHash: "#/chat/stream/stream-a", followSelection: true });
        const table = page.locator('[data-chat-log] [data-turn-id="stream-link-turn"] table');
        const link = table.getByRole("link", { name, exact: true });
        assert.equal(await link.getAttribute("href"), "#/chat/stream/stream-b");
        assert.equal(await link.getAttribute("target"), null);
        const external = table.getByRole("link", { name: "External" });
        assert.equal(await external.getAttribute("href"), "https://example.com/#/chat/stream/stream-b");
        assert.equal(await external.getAttribute("target"), "_blank");
        assert.equal(await external.getAttribute("rel"), "noopener noreferrer");
        assert.equal(await table.getByRole("link", { name: "Card" }).getAttribute("data-agent-hub-task-reference"), taskId);
        await link.click();
        await page.waitForURL("**/#/chat/stream/stream-b");
        await page.waitForFunction(() => document.querySelector("[data-chat-pane]")?.dataset.streamChatTaskId === "stream-b");
        assert.equal(page.context().pages().length, 1);
        assert.deepEqual(errors, []);
      } finally {
        await page.unrouteAll({ behavior: "wait" });
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
});
