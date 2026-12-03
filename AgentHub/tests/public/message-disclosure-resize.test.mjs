import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("resizing a dense chat keeps each message disclosure independent", { timeout: 30_000 }, async () => {
  const history = {
    provider: "codex", streamId: "stream-a", threadId: "thread-a",
    start: 0, end: 9, total: 9, messageTotal: 18, nextBefore: null, version: "disclosure-resize",
    items: Array.from({ length: 9 }, (_, index) => {
      const prompt = index === 8 ? "Short message"
        : Array.from({ length: 18 }, (_, line) => `Paragraph ${index}/${line}`).join("\n\n");
      return { id: `disclosure-${index}`, completed: true, terminalRevision: 1, prompt, answer: "Answer" };
    }),
  };
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot: snapshot(),
      fixtureHistory: history, initialHash: "#/chat/codex/thread-a" });
    const buttons = page.locator("[data-chat-log] [data-message-disclosure]");
    await page.waitForFunction(() => document.querySelectorAll("[data-chat-log] [data-message-disclosure]").length === 8);
    await buttons.first().click();
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await buttons.evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-expanded"))),
      ["true", "false", "false", "false", "false", "false", "false", "false"]);
    assert.equal(await page.locator('[data-chat-log] [data-turn-id="disclosure-8"] [data-message-disclosure]').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
