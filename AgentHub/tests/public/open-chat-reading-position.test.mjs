import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture } from "./composer-production.fixture.mjs";

for (const reading of [
  "history", "history tail", "direct final", "live", "first live line", "live body cleared",
  "history arrives first", "bottom", "manual scroll", "explicit target", "down button",
]) {
  test("open chat keeps the reader at " + reading + " across updates to the same turn", async t => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1060, height: 850 }, reducedMotion: "reduce" });
      const fixtureHistory = { streamId: "stream-a", provider: "codex", threadId: "thread-a",
        start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "open-chat",
        items: [{ id: "previous", completed: true, terminalRevision: 1,
          messages: [{ role: "agent", itemId: "earlier-final", phase: "final",
            text: Array.from({ length: 60 }, (_, i) => "History line " + i).join("\n\n") }] }] };
      const errors = await openFixture(page, { surface: "web", fixtureHistory });
      await page.getByText("History line 28", { exact: true }).first().waitFor();
      const observations = await page.evaluate(async reading => {
        const app = window.AgentHub;
        const scroll = document.querySelector("[data-chat-scroll]");
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const lines = prefix => Array.from({ length: 60 }, (_, i) => prefix + " line " + i).join("\n\n");
        const earlierId = scroll.querySelector('[data-message-id][data-turn-id="previous"]').dataset.messageId;
        const earlier = { id: earlierId, role: "agent", text: lines("History"), itemId: "earlier-final",
          provider: "codex", threadId: "thread-a", turnId: "previous", terminalRevision: 1 };
        const answer = { provider: "codex", threadId: "thread-a", turnId: "incoming", text: lines("Incoming") };
        if (reading !== "direct final") app.setLive("stream-a", answer);
        await document.fonts.ready;
        await frame();
        await frame();
        await frame();
        let label = reading === "history tail" ? "History line 58"
          : (reading === "history" || reading === "direct final" ? "History" : "Incoming") + " line 28";
        if (reading === "first live line") label = "Incoming line 0";
        const point = () => {
          if (reading === "bottom" || label === null) return scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
          const row = [...scroll.querySelectorAll("p")].find(p => p.textContent === label && p.getClientRects().length);
          return row.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
        };
        if (reading !== "bottom") {
          scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true }));
          scroll.scrollTop += point() - (reading === "first live line" ? 20 : 100);
        }
        await frame();
        await frame();
        let expected = point();
        const before = expected;
        if (reading === "first live line") {
          const viewportTop = scroll.getBoundingClientRect().top;
          if (scroll.querySelector("[data-chat-log]").getBoundingClientRect().bottom >= viewportTop
            || scroll.querySelector("[data-live-body]").getBoundingClientRect().top <= viewportTop) {
            throw new Error("The viewport must start between the history and the first line of the live body");
          }
        }
        const updates = [];
        async function measure(name, update) {
          update();
          const immediate = point();
          await frame();
          const firstFrame = point();
          await frame();
          await frame();
          updates.push({ name, expected, immediate, firstFrame, settled: point() });
        }
        const text = answer.text + "\n\n" + lines("More");
        if (reading !== "direct final") {
          await measure("reasoning", () => app.setLive("stream-a", { ...answer, reasoning: lines("Thought") }));
          await measure("live final", () => app.setLive("stream-a", { ...answer, responsePhase: "final_answer", text }));
        }
        const deliver = () => app.setMessagesPreservingScroll("stream-a",
          [earlier, { ...answer, id: "durable", role: "agent", phase: "final", terminalRevision: 1, text }]);
        if (reading === "history arrives first") {
          await measure("durable final", deliver);
          await measure("live removal", () => app.setLive("stream-a", null));
        } else {
          if (reading === "down button") {
            const down = document.querySelector("[data-chat-scroll-down]");
            if (down.hidden) throw new Error("The reader must be able to click Down");
            down.click();
            label = null;
            expected = 0;
          }
          if (reading.startsWith("history")) {
            await measure("waiting for durable history", () => app.setLive("stream-a", null));
          } else if (reading === "live body cleared") {
            app.setLive("stream-a", { ...answer, text: "", stage: "Finishing" });
            await frame();
          } else {
            app.setLive("stream-a", null);
            await frame();
          }
          if (reading === "manual scroll" || reading === "explicit target") {
            label = "History line 28";
            if (reading === "manual scroll") {
              scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true }));
              scroll.scrollTop += point() - 150;
            } else if (!app.focusLoadedAnswer(earlier, earlier.itemId)) {
              throw new Error("Explicit navigation must find the earlier answer");
            }
            await frame();
            await frame();
            expected = point();
          }
          await measure("durable final", deliver);
        }
        await measure("late history", () => app.appendMessage("stream-a", { id: "later", role: "agent", text: lines("Later") }));
        return { before, updates };
      }, reading);
      t.diagnostic(JSON.stringify(observations));
      assert.deepEqual(errors, []);
      const expectedStart = reading === "bottom" ? 0 : reading === "first live line" ? 20 : 100;
      assert.ok(Math.abs(observations.before - expectedStart) <= 2);
      for (const { name, expected, ...positions } of observations.updates) {
        for (const [phase, value] of Object.entries(positions)) {
          assert.ok(Math.abs(value - expected) <= 2, name + " " + phase + " at " + value);
        }
      }
    } finally {
      await browser.close();
    }
  });
}
