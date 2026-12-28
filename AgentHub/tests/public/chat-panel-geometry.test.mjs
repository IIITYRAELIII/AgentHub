import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture } from "./composer-production.fixture.mjs";

test("chat columns use the available width and settings suspend both resize handles", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  const errors = await openFixture(page, { surface: "web" });
  const handles = page.locator("[data-side-panel-resizer]:visible");
  const hitTesting = () => handles.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).pointerEvents));
  const workspace = page.locator("[data-workspace]");
  const panel = page.locator("[data-settings-panel]");
  await handles.first().waitFor();
  const single = await workspace.boundingBox();
  assert.ok(single.x > 0 && single.width < 1440);
  assert.deepEqual(await hitTesting(), ["auto", "auto"]);
  await page.locator('[data-panel-open="settings"]:visible').first().click();
  await panel.waitFor();
  assert.deepEqual(await hitTesting(), ["none", "none"]);
  await panel.locator("[data-panel-close]").click();
  await panel.waitFor({ state: "hidden" });
  assert.deepEqual(await hitTesting(), ["auto", "auto"]);
  await page.locator('[data-stream-task-id="stream-b"]:visible').first().click({ modifiers: ["Control"] });
  await page.locator(".stream-chat-preview:visible").first().waitFor();
  for (const width of [1440, 1152]) {
    await page.setViewportSize({ width, height: 900 });
    const multi = await workspace.boundingBox();
    assert.equal(multi.x, 0);
    assert.equal(multi.width, width);
  }
  assert.deepEqual(errors, []);
});
