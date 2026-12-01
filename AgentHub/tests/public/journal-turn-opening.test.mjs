import assert from "node:assert/strict";
import test from "node:test";
import { projectWorkLogUsage } from "../../src/application/work-log-usage-projection.mjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("journal arrows open at the chosen answer on the first frame and on repeated same-stream opens", async () => {
  const ids = ["turn-first", "turn-second"];
  const turns = {};
  for (const [index, turnId] of ids.entries()) {
    const workLogId = "823e4567-e89b-42d3-a456-42661417400" + index;
    turns[["codex", "thread-b", turnId].join("\0")] = { provider: "codex", threadId: "thread-b", turnId,
      workLogId, taskTitle: "Stream B", body: turnId, completedAt: "2026-07-27T10:0" + index + ":00Z" };
  }
  const rows = Object.values(turns).map(turn => '<tr><td><a href="vscode://openai.chatgpt/local/thread-b">Codex - Stream B</a></td>'
    + '<td></td><td><span data-usage-id="' + turn.workLogId + '" hidden></span></td></tr>').join("");
  const html = projectWorkLogUsage("<details open><summary><strong>27.07.2026</strong></summary><table><tbody>"
    + rows + "</tbody></table></details>", turns);
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    const initial = snapshot();
    const history = { provider: "codex", streamId: "stream-b", threadId: "thread-b", start: 4, end: 5, total: 5,
      nextBefore: 4, items: [{ id: "tail", completed: true, status: "completed",
        completedAt: "2026-07-28T01:00:00Z", answer: Array(130).fill("Tail after chosen turn").join("\n\n") }] };
    const diagnostics = await openFixture(page, { fixtureSnapshot: initial, fixtureHistory: history });
    await page.evaluate(({ history, html }) => {
      const original = window.__agentHubVscode.postMessage;
      window.__agentHubVscode.postMessage = message => {
        if (message.action !== "open-turn") return original(message);
        const turnId = message.params.turnId;
        if (window.__missingTurn) {
          queueMicrotask(() => window.dispatchEvent(new MessageEvent("message", {
            data: { type: "agenthub:control-result", id: message.id, ok: false, error: "Ход не найден в журнале" } })));
          return;
        }
        const result = { history, snapshot: window.__agentHubFixture.snapshot,
          focusedTurn: { turnId, provider: "codex", taskThreadId: "thread-b", turnThreadId: "thread-b",
            terminalRevision: 1, status: "completed", completedAt: "2026-07-27T10:00:00Z", answer: "Selected " + turnId } };
        queueMicrotask(() => window.dispatchEvent(new MessageEvent("message", {
          data: { type: "agenthub:control-result", id: message.id, ok: true, result } })));
      };
      const fragment = document.createElement("div");
      fragment.innerHTML = html;
      const controls = document.createElement("div");
      document.querySelector("[data-journal-view]").prepend(controls);
      for (const entry of fragment.querySelectorAll("[data-work-log-turn-entry]")) {
        if (controls.querySelector('[data-work-log-turn-id="' + entry.dataset.workLogTurnId + '"]')) continue;
        const row = entry.cloneNode(true);
        controls.append(row);
      }
    }, { history, html });
    for (const turnId of [ids[0], ids[0], ids[1]]) {
      await page.locator('[data-view-button="journal"]').click();
      const button = page.locator('[data-journal-view] [data-work-log-turn-id="' + turnId + '"] [data-open-turn]').first();
      await button.evaluate((_, turnId) => {
        window.__openingFrames = [];
        function sample() {
          if (document.documentElement.dataset.view === "chat") {
            const pane = document.querySelector("[data-chat-scroll]");
            const target = pane.querySelector('[data-role="agent"][data-turn-id="' + turnId + '"]');
            const rect = target?.getBoundingClientRect(), view = pane.getBoundingClientRect();
            window.__openingFrames.push(Boolean(rect && rect.bottom > view.top && rect.top < view.bottom));
          }
          if (window.__openingFrames.length < 4) requestAnimationFrame(sample);
        }
        requestAnimationFrame(sample);
      }, turnId);
      await button.click();
      await page.waitForFunction(() => window.__openingFrames?.length === 4, null, { timeout: 7000 });
      assert.deepEqual(await page.evaluate(() => window.__openingFrames), [true, true, true, true], turnId);
      await page.locator("[data-chat-scroll]").evaluate(pane => { pane.scrollTop = pane.scrollHeight; });
    }
    await page.evaluate(() => { window.__missingTurn = true; });
    await page.locator('[data-view-button="journal"]').click();
    await page.locator("[data-journal-view] [data-open-turn]").first().click();
    await page.waitForFunction(() => {
      const pane = document.querySelector("[data-chat-scroll]");
      return document.documentElement.dataset.view === "chat" && pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 1;
    });
    // Returning to a chat left at the bottom restores that position.
    await page.locator('[data-view-button="journal"]').click();
    await page.locator("[data-chat-scroll]").evaluate(pane => { pane.scrollTop = 0; });
    const distance = await page.locator('[data-view-button="chat"]').evaluate(button => {
      button.click();
      return new Promise(resolve => requestAnimationFrame(() => {
        const pane = document.querySelector("[data-chat-scroll]");
        resolve(pane.scrollHeight - pane.clientHeight - pane.scrollTop);
      }));
    });
    assert.ok(distance <= 1, "default opening begins at the bottom");
    assert.deepEqual(diagnostics, []);
  } finally { await page.close(); await browser.close(); }
});
