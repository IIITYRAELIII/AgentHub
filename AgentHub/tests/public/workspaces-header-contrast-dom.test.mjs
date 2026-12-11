import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { launchBrowser, openFixture } from "./composer-production.fixture.mjs";
import { measureDrawerContrast } from "./mobile-navigation.metrics.mjs";

const { loadThemeRegistry } = createRequire(import.meta.url)("../../theme-registry.cjs");
const registry = loadThemeRegistry(fileURLToPath(new URL("../../assets/web-app/", import.meta.url)));

// Measure the painted foreground/background pair, including transparent children.
// Check the effective paint when a theme lets the sidebar show through its header.
async function headerMetrics(page) {
  return page.locator("[data-task-rail]").evaluate((rail) => {
    const channels = (color) => color.match(/[\d.]+/gu).map(Number);
    const background = (node) => {
      if (!node) return [255, 255, 255];
      const [r, g, b, alpha = 1] = channels(getComputedStyle(node).backgroundColor);
      return [r, g, b].map((c, i) => c * alpha + background(node.parentElement)[i] * (1 - alpha));
    };
    const luminance = (rgb) => rgb.slice(0, 3).map((c) => c / 255)
      .map((c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    const metric = (node) => {
      const style = getComputedStyle(node), bg = background(node);
      const [r, g, b, alpha = 1] = channels(style.color);
      const fg = [r, g, b].map((c, i) => c * alpha + bg[i] * (1 - alpha));
      const [low, high] = [luminance(fg), luminance(bg)].sort((a, b) => a - b);
      return { foreground: style.color, background: bg, ratio: (high + 0.05) / (low + 0.05) };
    };
    const head = rail.querySelector(".task-rail-head"), box = head.getBoundingClientRect();
    return {
      title: metric(head.querySelector(".task-rail-title > span:first-child")),
      count: metric(head.querySelector(".task-count")),
      buttons: [...head.querySelectorAll("button")].map(metric),
      list: metric(rail),
      headerBackground: background(head),
      height: box.height,
    };
  });
}

for (const surface of ["web", "vscode"]) {
  test(`Orange Workspaces header matches the sidebar and keeps readable text: ${surface}`, { timeout: 30_000 }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await openFixture(page, { surface, themeRegistry: registry });
      await page.locator("[data-theme-select]").evaluate((node) => {
        node.value = "orange"; node.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const metrics = await headerMetrics(page);
      assert.ok(metrics.title.ratio >= 4.5, JSON.stringify(metrics));
      assert.ok(metrics.count.ratio >= 4.5, JSON.stringify(metrics.count));
      for (const button of metrics.buttons) assert.ok(button.ratio >= 3, JSON.stringify(button));
      assert.ok(metrics.list.ratio >= 4.5, JSON.stringify(metrics.list));
      assert.deepEqual(metrics.list.background, [33, 26, 32]);
      assert.deepEqual(metrics.headerBackground, metrics.list.background);
      assert.deepEqual(metrics.title.background, metrics.list.background);
      assert.equal(metrics.height, 50);
    } finally { await browser.close(); }
  });
}

test("Orange mobile Workspace drawer retains its own accessible palette", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await openFixture(page, { surface: "web", themeRegistry: registry });
    await page.locator("[data-theme-select]").evaluate((node) => {
      node.value = "orange"; node.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("[data-mobile-workspaces-open]").click();
    const metrics = await measureDrawerContrast(page);
    for (const item of metrics.results) assert.ok(item.ratio >= item.minimum, JSON.stringify(item));
  } finally { await browser.close(); }
});
