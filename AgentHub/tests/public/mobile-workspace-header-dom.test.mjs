import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { launchBrowser, openFixture } from "./composer-production.fixture.mjs";
import { measureDrawerContrast } from "./mobile-navigation.metrics.mjs";

const { loadThemeRegistry } = createRequire(import.meta.url)("../../theme-registry.cjs");
const registry = loadThemeRegistry(fileURLToPath(new URL("../../assets/web-app/", import.meta.url)));

// Requires separate browser permission. During restricted Task work this file
// is syntax checked only; its geometry assertions are not non-GUI evidence.
for (const width of [320, 390, 430]) {
  test(`single Mobile Web Workspaces heading and live count at ${width}`, { timeout: 60_000 }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await openFixture(page, { surface: "web", themeRegistry: registry });
      await page.evaluate(() => {
        const node = document.querySelector("[data-task-count]");
        window.headerCountFixture = { node, home: node.parentNode, next: node.nextSibling,
          fontSize: parseFloat(getComputedStyle(node).fontSize) };
      });
      await page.setViewportSize({ width, height: 844 });
      await page.waitForFunction(() => document.documentElement.hasAttribute("data-mobile-dialogs-enabled"));
      for (const theme of ["orange", "nebula"]) {
        await page.locator("[data-theme-select]").evaluate((node, id) => {
          node.value = id; node.dispatchEvent(new Event("change", { bubbles: true }));
        }, theme);
        await page.locator("[data-mobile-workspaces-open]").click();
        const drawer = page.getByRole("dialog", { name: "Workspaces", exact: true });
        const measured = await drawer.evaluate(node => {
          const heading = node.querySelector("header strong"), count = node.querySelector("[data-task-count]");
          const close = node.querySelector("header button"), search = node.querySelector(".task-search"), list = node.querySelector(".task-list");
          const box = n => { const r = n.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
          return { sameNode: count === window.headerCountFixture.node, countTotal: document.querySelectorAll("[data-task-count]").length,
            headingText: heading.firstChild.textContent, countParent: count.parentNode === heading,
            headingFont: getComputedStyle(heading).fontSize, countFont: parseFloat(getComputedStyle(count).fontSize),
            oldCountFont: window.headerCountFixture.fontSize, lowerRow: getComputedStyle(node.querySelector(".task-rail-head")).display,
            heading: box(heading), count: box(count), close: box(close), search: box(search), list: box(list) };
        });
        assert.equal(measured.headingText, "Workspaces"); assert.equal(measured.headingFont, "18px");
        assert.equal(measured.sameNode, true); assert.equal(measured.countParent, true); assert.equal(measured.countTotal, 1);
        assert.ok(measured.countFont > measured.oldCountFont); assert.equal(measured.lowerRow, "none");
        assert.ok(measured.count.right <= measured.close.left && measured.heading.right <= measured.close.left);
        assert.ok(measured.close.width >= 44 && measured.close.height >= 44);
        assert.ok(measured.search.top >= measured.heading.bottom && measured.list.top >= measured.search.bottom);
        const contrast = await measureDrawerContrast(page);
        for (const metric of contrast.results) assert.ok(metric.ratio >= metric.minimum, JSON.stringify(metric));
        await page.evaluate(() => {
          const task = window.__agentHubFixture.snapshot.tasks[0];
          AgentHub.setWorkspaces([{ id: "workspace-1", name: "One", streams: [] }, { id: "workspace-2", name: "Two", streams: [] }]);
          AgentHub.setTasks([task, { ...task, streamId: "stream-c", threadId: "thread-c", workspaceId: "workspace-2", workspaceName: "Two" }]);
        });
        await page.waitForFunction(() => document.querySelector("[data-task-count]").textContent === "2");
        await drawer.locator("header button").click();
        await page.locator("[data-mobile-workspaces-open]").click();
        assert.equal(await drawer.locator("[data-task-count]").innerText(), "2");
        await page.evaluate(() => AgentHub.setTasks([]));
        assert.equal(await drawer.locator("[data-task-count]").evaluate(n => n.hidden), true);
        await drawer.locator("header button").click();
        await page.evaluate(() => {
          AgentHub.setWorkspaces(window.__agentHubFixture.snapshot.workspaces);
          AgentHub.setTasks(window.__agentHubFixture.snapshot.tasks);
        });
      }
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.waitForFunction(() => !document.documentElement.hasAttribute("data-mobile-dialogs-enabled"));
      assert.equal(await page.evaluate(() => {
        const { node, home, next } = window.headerCountFixture;
        return node.parentNode === home && node.nextSibling === next && document.querySelectorAll("[data-task-count]").length === 1;
      }), true);
      await page.setViewportSize({ width, height: 844 });
      await page.waitForFunction(() => document.querySelector("[data-task-count]").closest("[data-mobile-workspace-drawer]"));
      assert.equal(await page.evaluate(() => document.querySelector("[data-task-count]") === window.headerCountFixture.node), true);
    } finally { await browser.close(); }
  });
}

for (const width of [390, 520, 1280]) {
  test(`actual WebView gate retains desktop Workspace heading at ${width}`, { timeout: 30_000 }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await openFixture(page, { surface: "vscode", themeRegistry: registry });
      assert.equal(await page.evaluate(() => document.documentElement.hasAttribute("data-mobile-dialogs-enabled")), false);
      assert.equal(await page.locator(".task-rail-title [data-task-count]").count(), 1);
      assert.equal(await page.locator("[data-mobile-workspace-drawer] [data-task-count]").count(), 0);
    } finally { await browser.close(); }
  });
}
