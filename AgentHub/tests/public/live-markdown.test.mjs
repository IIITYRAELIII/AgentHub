import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture } from "./composer-production.fixture.mjs";

test("live Markdown keeps completed blocks on append and matches a full render", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const width of [1280, 390]) {
    await t.test(String(width), async () => {
      const page = await browser.newPage({ viewport: { width, height: 840 } });
      try {
        const diagnostics = await openFixture(page, { surface: "browser", localWeb: true });
        const result = await page.evaluate(() => {
          const live = { provider: "codex", threadId: "thread-a", turnId: "turn-a",
            itemId: "item-a", responsePhase: "final_answer", author: "Codex" };
          const show = (text, owner = live) => {
            window.AgentHub.setLive("stream-a", { ...owner, text });
            return document.querySelector("[data-live-body]");
          };
          const stable = "## First block\r\n\r\n[safe](https://example.test/one)\r\n\r\n";
          const states = [
            stable + "- first\r\n\r\n-",
            stable + "- first\r\n\r\n- second",
            stable + "- first\r\n\r\n- second\r\n\r\n~~~js\r\nx",
            stable + "- first\r\n\r\n- second\r\n\r\n~~~js\r\nx\r\n~~~\r\n\r\n| A | B |\r\n| --- | --- |",
            stable + "- first\r\n\r\n- second\r\n\r\n~~~js\r\nx\r\n~~~\r\n\r\n| A | B |\r\n| --- | --- |\r\n| one | two |",
          ];
          const heading = show(states[0]).firstChild;
          const firstLink = show(states[0]).querySelector("a");
          const observed = states.slice(1).map((text) => {
            const body = show(text);
            return { html: body.innerHTML, sameHeading: body.firstChild === heading, sameLink: body.querySelector("a") === firstLink };
          });
          const last = states.at(-1);
          const changedPhase = show(last + "\r\n\r\nFinal text", { ...live, responsePhase: "commentary" });
          const phaseRetiredPrefix = changedPhase.firstChild !== heading;
          const phaseHeading = changedPhase.firstChild;
          const changedTurn = show(last + "\r\n\r\nFinal text plus", { ...live, responsePhase: "commentary", turnId: "turn-b" });
          const turnRetiredPrefix = changedTurn.firstChild !== phaseHeading;
          const rewrite = show(last.replace("First block", "Rewritten"), live);
          const rewrittenHeading = rewrite.firstChild?.textContent;
          const partialDetails = last + "\r\n\r\n<details><summary>Open</summary>\r\nHidden";
          show(partialDetails, live);
          const completed = show(partialDetails + "\r\n</details>", live);
          const disclosure = completed.querySelector("details.markdown-details");
          const disclosureBound = disclosure?.querySelector(".markdown-details-body").textContent === "Hidden";
          disclosure.open = true;
          const disclosureKeptOpen = show(partialDetails + "\r\n</details>\r\n\r\nAfter", live)
            .querySelector("details.markdown-details").open;
          // Give the renderer no native item identity and force the full path
          // for every comparison. Both paths still use the production parser.
          const expected = states.slice(1).map((text, i) =>
            show(text, { ...live, itemId: null, turnId: "control-" + i }).innerHTML);
          return { observed, expected, phaseRetiredPrefix, turnRetiredPrefix, rewrittenHeading, disclosureBound, disclosureKeptOpen };
        });
        assert.deepEqual(result.observed.map(({ html }) => html), result.expected);
        assert.ok(result.observed.every(({ sameHeading, sameLink }) => sameHeading && sameLink));
        assert.ok(result.phaseRetiredPrefix && result.turnRetiredPrefix);
        assert.equal(result.rewrittenHeading, "Rewritten");
        assert.ok(result.disclosureBound && result.disclosureKeptOpen);
        assert.deepEqual(diagnostics, []);
      } finally {
        await page.unrouteAll({ behavior: "ignoreErrors" });
        await page.close();
      }
    });
  }
});
