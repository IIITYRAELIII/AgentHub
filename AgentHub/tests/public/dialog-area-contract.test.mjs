import { launchTestChromium } from "../../src/infrastructure/process/test-chromium.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const assets = new URL("../../assets/web-app/", import.meta.url);
const require = createRequire(import.meta.url);
const { loadThemeRegistry, renderThemeHtml } = require("../../theme-registry.cjs");

test("the header fills a short page and its controls stay put when the page scrolls", async () => {
  // Headless Chromium normally hides classic scrollbars, masking the empty gutter.
  const { chromium } = await import(process.env.AGENT_HUB_TEST_PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.AGENT_HUB_TEST_PLAYWRIGHT_MODULE).href : "playwright-core");
  const browser = await launchTestChromium(chromium, {
    ...({}),
    ignoreDefaultArgs: ["--hide-scrollbars"],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    const themeRegistry = loadThemeRegistry(fileURLToPath(assets));
    await openFixture(page, { themeRegistry, surface: "web" });
    await page.addStyleTag({ content: "* { transition: none !important; }" });
    await page.locator('[data-view-switch] [data-view-button="journal"]').click();
    for (const { id } of themeRegistry.themes) {
      await page.locator("[data-theme-select]").first().selectOption(id, { force: true });
      await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, id);
      await page.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await document.fonts.ready;
      });
      const { short, tall, scrolled } = await page.evaluate(() => {
        const measure = () => ({
          width: document.querySelector(".app-header").getBoundingClientRect().width,
          viewport: innerWidth,
          menu: document.querySelector("[data-view-switch]").getBoundingClientRect().x,
          settings: document.querySelector(".view-settings").getBoundingClientRect().right,
        });
        const journal = document.querySelector(".journal-view");
        const short = measure();
        journal.style.minHeight = "200vh";
        const tall = measure();
        window.scrollTo(0, 100);
        const scrolled = scrollY;
        window.scrollTo(0, 0);
        journal.style.removeProperty("min-height");
        return { short, tall, scrolled };
      });
      assert.equal(short.width, short.viewport, id + " no unused strip");
      assert.ok(scrolled > 0, id + " vertical scroll");
      assert.ok(Math.abs(short.menu - tall.menu) < 1, id + " menu position");
      assert.ok(Math.abs(short.settings - tall.settings) < 1 && tall.settings <= tall.width, id + " settings position");
    }
  } finally { await browser.close(); }
});

test("chat headers have equal heights and center stream tabs in every theme", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1000 }, reducedMotion: "reduce" });
    await page.addInitScript(() => {
      localStorage.setItem("agent-hub:activity-tasks-always-separate-column:v1", "true");
      localStorage.setItem("agent-hub:side-panel-widths:v1", JSON.stringify({ activity: 580 }));
    });
    const themeRegistry = loadThemeRegistry(fileURLToPath(assets));
    await openFixture(page, { themeRegistry });
    const themeSelect = page.locator("[data-theme-select]");
    await page.locator("[data-activity-task-toggle]").waitFor({ state: "visible" });
    for (const { id } of themeRegistry.themes) {
      await themeSelect.selectOption(id, { force: true });
      await page.reload();
      await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, id);
      await page.locator(".stream-tabs .stream-tab[data-current]").waitFor({ state: "visible" });
      await page.locator("[data-activity-task-toggle]").waitFor({ state: "visible" });
      const { headers, searchHidden, listGap, controlsReachable, above, below } = await page.evaluate(() => {
        const strip = document.querySelector(".stream-tabs");
        const bounds = strip.getBoundingClientRect();
        const card = strip.querySelector(".stream-tab[data-current]").getBoundingClientRect();
        const style = getComputedStyle(strip);
        const workspace = document.querySelector(".task-rail > .task-rail-head");
        const search = document.querySelector(".task-rail > .task-search");
        const firstWorkspace = document.querySelector(".task-rail > .task-list .task-workspace-item");
        const headers = [strip, workspace, document.querySelector(".activity-rail-head")].map(node => {
          const { top, height } = node.getBoundingClientRect();
          const { backgroundColor, backgroundImage } = getComputedStyle(node);
          return { top, height, backgroundColor, backgroundImage };
        });
        return {
          headers,
          searchHidden: !search.getClientRects().length,
          listGap: firstWorkspace.getBoundingClientRect().top - workspace.getBoundingClientRect().bottom,
          controlsReachable: [...workspace.querySelectorAll("button"), firstWorkspace].every(control => {
            const rect = control.getBoundingClientRect();
            return control.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
          }),
          above: card.top - bounds.top - parseFloat(style.borderTopWidth),
          below: bounds.bottom - card.bottom - parseFloat(style.borderBottomWidth),
        };
      });
      // Orange deliberately lets the Workspace sidebar show through its header.
      assert.deepEqual(headers[1], id === "orange"
        ? { ...headers[0], backgroundColor: "rgba(0, 0, 0, 0)", backgroundImage: "none" }
        : headers[0], id + " Workspaces header");
      assert.deepEqual(headers[2], headers[0], id + " activity header");
      assert.ok(searchHidden, id + " desktop Workspace search is hidden");
      assert.equal(listGap, 6, id + " Workspace list gap");
      assert.ok(controlsReachable, id + " Workspace buttons and first row must receive clicks");
      assert.ok(above > 0 && Math.abs(above - below) <= 1, `${id}: ${above}px above, ${below}px below`);
      const checkSectionHeights = async () => {
        const sizes = await page.locator(".activity-section-head, .workspace-task-section > header")
          .evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height));
        assert.equal(sizes.length, 4);
        assert.ok(sizes[0] >= 32 && sizes.every(height => height === sizes[0]), id + " section heights " + sizes);
      };
      await checkSectionHeights();
      const toggleSections = () => page.evaluate(() => {
        for (const button of document.querySelectorAll("[data-stream-task-toggle], [data-workspace-task-toggle], [data-activity-recent-toggle]")) {
          button.click();
        }
      });
      await toggleSections();
      assert.equal(await page.locator(".activity-rail [data-section-collapsed]").count(), 3);
      await checkSectionHeights();
      await toggleSections();
      const tasks = page.locator("[data-activity-task-toggle]");
      const streams = page.locator("[data-activity-rail-toggle]");
      for (const [toggle, visibleColumns] of [[tasks, 1], [streams, 0], [tasks, 1], [streams, 2]]) {
        await toggle.click();
        await page.locator(`html[data-activity-column-count="${visibleColumns}"]`).waitFor();
        // The rail chooses its rows after measuring the new column width.
        await page.waitForFunction(({ height, visibleColumns }) => {
          const right = document.querySelector(".activity-rail-head");
          const bounds = right.getBoundingClientRect();
          const buttons = [...right.querySelectorAll("button")];
          const [first, second] = buttons.map(button => button.getBoundingClientRect());
          const stacked = right.parentElement.hasAttribute("data-activity-headings-stacked");
          const labelStarts = buttons.map(button => {
            const range = document.createRange();
            range.selectNodeContents(button.querySelector("span"));
            return range.getBoundingClientRect().left;
          });
          return (visibleColumns !== 0 || stacked) && (!stacked || first.bottom <= second.top)
            && (!stacked || Math.abs(labelStarts[0] - labelStarts[1]) <= 1)
            && [right, document.querySelector(".stream-tabs"), document.querySelector(".task-rail-head")]
              .every(node => node.getBoundingClientRect().height === height)
            && buttons.every(button => {
              const rect = button.getBoundingClientRect();
              return rect.top >= bounds.top && rect.bottom <= bounds.bottom
                && button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
            });
        }, { height: headers[0].height, visibleColumns });
      }
    }
  } finally { await browser.close(); }
});

test("Gothic centers stream tabs when the activity headings stack", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1040, height: 900 }, reducedMotion: "reduce" });
    await page.addInitScript(() => {
      localStorage.setItem("agent-hub:activity-tasks-always-separate-column:v1", "true");
    });
    const themeRegistry = loadThemeRegistry(fileURLToPath(assets));
    const diagnostics = await openFixture(page, { themeRegistry });
    await page.locator("[data-theme-select]").selectOption("gothic", { force: true });
    await page.reload();
    for (const width of [1040, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.locator('html[data-theme="gothic"] .activity-rail[data-activity-headings-stacked]')
        .waitFor({ state: "visible" });
      const heights = await page.locator(".activity-section-head, .workspace-task-section > header")
        .evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height));
      assert.ok(heights.every(height => height === heights[0] && height > 0), "narrow Gothic " + heights);
      const { above, below } = await page.locator(".stream-tabs .stream-tab[data-current]").evaluate(tab => {
        const strip = tab.closest(".stream-tabs");
        const bounds = strip.getBoundingClientRect();
        const card = tab.getBoundingClientRect();
        const style = getComputedStyle(strip);
        return {
          above: card.top - bounds.top - parseFloat(style.borderTopWidth),
          below: bounds.bottom - card.bottom - parseFloat(style.borderBottomWidth),
        };
      });
      assert.ok(above >= 9 && Math.abs(above - below) <= 1, `${width}px: ${above}px above, ${below}px below`);
      // The top and bottom blade joints extend equally beyond the outer frame.
      const jointOverhangs = await page.evaluate(() => {
        const frame = document.querySelector("body > .workspace").getBoundingClientRect();
        return [[".task-rail", "::before"], [".activity-rail", "::after"]].map(([selector, pseudo]) => {
          const rail = document.querySelector(selector);
          const bounds = rail.getBoundingClientRect();
          const joint = getComputedStyle(rail, pseudo);
          return [frame.top - bounds.top - parseFloat(joint.top), bounds.bottom - frame.bottom - parseFloat(joint.bottom)];
        });
      });
      for (const [top, bottom] of jointOverhangs) assert.ok(top > 0 && Math.abs(top - bottom) <= 1);
    }
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});

test("packaged dialog stylesheet follows every shipped theme stylesheet", async () => {
  const registry = loadThemeRegistry(fileURLToPath(assets));
  const html = renderThemeHtml(await readFile(new URL("index.html", assets), "utf8"), registry);
  const links = [...html.matchAll(/<link\b[^>]*\bhref="([^"]+)"/gu)].map((match) => match[1]);
  const dialogIndex = links.indexOf("/dialog-area.css");
  assert.ok(dialogIndex >= 0, "dialog stylesheet must be packaged");
  assert.ok(registry.themes.length > 0);
  for (const theme of registry.themes) {
    for (const file of theme.styles) {
      const url = `/themes/${theme.id}/${file}`;
      const index = links.indexOf(url);
      assert.ok(index >= 0 && index < dialogIndex, `${url} must be loaded before dialog styles`);
    }
  }
});

// Static architecture exception: a rendered color cannot prove that every
// shared rule derives its color from a theme token, across inactive selectors.
test("shared dialog stylesheet derives its palette from semantic theme tokens", async () => {
  const styles = await readFile(new URL("dialog-area.css", assets), "utf8");
  assert.doesNotMatch(styles, /#[0-9a-f]{3,8}\b/iu);
  assert.doesNotMatch(styles, /\brgba?\(\s*\d/iu);
  assert.match(styles, /--dialog-canvas: var\(--bg\)/u);
  assert.match(styles, /--dialog-agent-2: hsl\(from var\(--accent\) calc\(h \+ 120\) s l\)/u);
});

// Theme-package token values are retained here; shared layout geometry is not
// frozen. Theme contrast remains covered by orange-theme.test.mjs.
test("Orange defines the reference dialog palette only as theme tokens", async () => {
  const orange = await readFile(new URL("themes/orange/theme.css", assets), "utf8");
  const expected = new Map([
    ["canvas", "#f7f4ee"],
    ["chrome", "#efeae1"],
    ["raised", "#fdfbf7"],
    ["sunken", "#f2ece2"],
    ["bubble-user", "#efe7db"],
    ["code-bg", "#eee7dc"],
    ["hairline", "#e3dace"],
    ["text", "#2b2723"],
    ["text-2", "#56504a"],
    ["text-3", "#8a8075"],
    ["text-4", "#a49a8d"],
    ["accent", "#c2643a"],
    ["accent-press", "#a8542a"],
    ["danger", "#b8493c"],
    ["agent-1", "#c2643a"],
    ["agent-2", "#8a5fa8"],
    ["agent-3", "#3f8a7d"],
    ["neutral-bar", "#b9ac97"],
  ]);
  for (const [name, value] of expected) {
    assert.ok(orange.includes(`--dialog-${name}: ${value};`));
  }
});

test("context details open nonmodally and close without blocking the composer", { timeout: 25_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      const fixtureSnapshot = snapshot();
      fixtureSnapshot.tasks[0].context = { usedTokens: 500, modelContextWindow: 1000, percent: 50 };
      const diagnostics = await openFixture(page, { fixtureSnapshot });
      assert.equal(page.url(), "http://agent-hub.test/");
      assert.equal(await page.title(), "Agent Hub");
      const button = page.locator("[data-context-usage]:visible");
      const details = page.locator("[data-context-usage-modal]");
      await button.click();
      assert.equal(await details.evaluate((node) => node.open), true);
      assert.equal(await details.evaluate((node) => node.matches(":modal")), false);
      assert.equal(await button.getAttribute("aria-expanded"), "true");
      if (process.env.AGENT_HUB_QA_SCREENSHOT) await page.screenshot({
        path: process.env.AGENT_HUB_QA_SCREENSHOT, fullPage: false,
      });
      await page.locator("[data-composer-input]").fill("Unsent draft");
      assert.equal(await page.locator("[data-composer-input]").inputValue(), "Unsent draft");
      await details.locator('[data-action="context-usage-close"]').first().click();
      assert.equal(await details.evaluate((node) => node.open), false);
      assert.equal(await button.getAttribute("aria-expanded"), "false");
      await button.click();
      assert.equal(await details.evaluate((node) => node.open), true);
      await button.click();
      assert.equal(await details.evaluate((node) => node.open), false);
      assert.deepEqual(diagnostics, []);
    } finally { await context.close(); }
  } finally { await browser.close(); }
});
