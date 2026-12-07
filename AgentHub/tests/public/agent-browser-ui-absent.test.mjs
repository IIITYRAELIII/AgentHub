import assert from "node:assert/strict";
import test from "node:test";
import { bridgeCalls, launchBrowser, openFixture } from "./composer-production.fixture.mjs";

test("the user shells restore normal navigation from a retired Browser tab", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());

  for (const [surface, localWeb] of [["vscode", true], ["browser", true], ["browser", false]]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const panelRequests = [];
    page.on("request", request => {
      if (/browser-panel|data-browser-frame/u.test(request.url() + (request.postData() ?? ""))) {
        panelRequests.push(request.url());
      }
    });
    try {
      await page.addInitScript(() => localStorage.setItem("agent-hub-navigation-tab-v1", "browser"));
      const diagnostics = await openFixture(page, { surface, localWeb });
      await page.locator('html[data-view="chat"]').waitFor({ state: "attached" });
      assert.equal(await page.locator(
        '[data-view-button="browser"], [data-mobile-button="browser"], [data-activity-browser], [data-browser-panel]',
      ).count(), 0, surface);
      assert.equal(await page.evaluate(() => typeof window.AgentHubBrowserPanel), "undefined", surface);
      await page.locator('[data-view-button="statistics"]').click();
      await page.locator('html[data-view="statistics"]').waitFor({ state: "attached" });
      await page.locator('[data-view-button="chat"]').click();
      await page.locator('html[data-view="chat"]').waitFor({ state: "attached" });
      assert.deepEqual(panelRequests, [], surface);
      assert.deepEqual(await bridgeCalls(page, "browser-panel"), [], surface);
      assert.deepEqual(diagnostics, [], surface);
    } finally {
      await page.close();
    }
  }
});
