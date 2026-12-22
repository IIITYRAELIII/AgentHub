import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import registry from "../../theme-registry.cjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("Nexus Sky retains the light palette and the selected ribbon scene on reload", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const themeRegistry = registry.loadThemeRegistry(fileURLToPath(new URL("../../assets/web-app/", import.meta.url)));
    const fixtureSnapshot = snapshot();
    fixtureSnapshot.tasks[1].lastAnswerAt = new Date().toISOString();
    await openFixture(page, { themeRegistry, fixtureSnapshot });
    const theme = page.locator("[data-theme-select]");
    const background = page.locator("[data-background-select]");
    assert.equal(await theme.inputValue(), "nexus");
    const railHeader = page.locator(".activity-rail-head");
    const readBackground = node => getComputedStyle(node).background;
    const darkHeaderBackground = await railHeader.evaluate(readBackground);
    await theme.selectOption("nexus-sky", { force: true });
    await page.waitForFunction(() => document.documentElement.dataset.theme === "nexus-sky");
    assert.equal(await page.locator("html").evaluate(root => getComputedStyle(root).colorScheme), "light");
    const tabsBackground = await page.locator(".stream-tabs").evaluate(readBackground);
    assert.match(tabsBackground, /linear-gradient\(125deg/);
    assert.equal(await page.locator(".task-rail > .task-rail-head").evaluate(readBackground), tabsBackground);
    for (const selector of [".activity-stream-item:not([data-current])", ".composer"]) {
      const fill = await page.locator(selector).first().evaluate(readBackground);
      assert.match(fill, /linear-gradient\(115deg.*47%.*47\.4%/);
    }
    assert.equal(await railHeader.evaluate(readBackground), tabsBackground);
    const sections = await page.locator(".activity-section-head, .workspace-task-section > header")
      .evaluateAll(rows => rows.map(row => {
        const { backgroundColor, backgroundImage } = getComputedStyle(row);
        return [backgroundColor, backgroundImage, getComputedStyle(row.querySelector("strong")).color];
      }));
    assert.equal(sections.length, 4);
    for (const [color, image, label] of sections) {
      assert.equal(color, "rgb(255, 255, 255)");
      assert.equal(image, "none");
      assert.equal(label, sections[0][2]);
    }
    for (const [scene, filename] of [["nexus-sky", "interweave"], ["nexus-sky-refraction", "refraction"], ["nexus-sky-field", "field"]]) {
      await background.selectOption(scene, { force: true });
      await page.waitForFunction(id => document.documentElement.dataset.background === id, scene);
      const image = await page.locator(".chat").first().evaluate(chat => getComputedStyle(chat, "::before").backgroundImage);
      assert.ok(image.includes("/themes/nexus-sky/" + filename + ".png"), image);
      assert.equal(image.startsWith("url("), true, image);
    }
    await page.reload();
    assert.equal(await theme.inputValue(), "nexus-sky");
    await page.waitForFunction(() => document.documentElement.dataset.background === "nexus-sky-field");
    assert.equal(await background.inputValue(), "nexus-sky-field");
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileImage = await page.locator("body").evaluate(body => getComputedStyle(body, "::after").backgroundImage);
    assert.ok(mobileImage.startsWith("url(") && mobileImage.includes("/themes/nexus-sky/field.png"), mobileImage);
    await theme.selectOption("nexus", { force: true });
    await page.waitForFunction(() => document.documentElement.dataset.theme === "nexus");
    assert.equal(await page.locator("html").evaluate(root => getComputedStyle(root).colorScheme), "dark");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForFunction(() => document.documentElement.dataset.surface === "desktop");
    assert.equal(await railHeader.evaluate(readBackground), darkHeaderBackground);
  } finally { await browser.close(); }
});

test("Nexus Sky recent streams keep their backing from the first frame of each hover", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 840 } });
    const themeRegistry = registry.loadThemeRegistry(fileURLToPath(new URL("../../assets/web-app/", import.meta.url)));
    const fixtureSnapshot = snapshot();
    fixtureSnapshot.tasks[1].lastAnswerAt = new Date().toISOString();
    await openFixture(page, { themeRegistry, fixtureSnapshot });
    await page.locator("[data-theme-select]").selectOption("nexus-sky", { force: true });
    const card = page.locator(".activity-recent-streams .activity-stream-item:not([data-current])").first();
    await card.waitFor({ state: "visible" });
    const { x, y, width, height } = await card.boundingBox();
    await card.evaluate(node => {
      window.hoverFills = [];
      node.addEventListener("pointerenter", () => {
        const style = getComputedStyle(node);
        window.hoverFills.push([style.backgroundImage, style.backgroundColor]);
      });
    });
    for (let i = 0; i < 3; i++) {
      await page.mouse.move(0, 0);
      await page.mouse.move(x + width / 2, y + height / 2);
    }
    const fills = await page.evaluate(() => window.hoverFills);
    assert.equal(fills.length, 3);
    for (const [image, color] of fills) {
      assert.ok(image !== "none" || color.startsWith("rgb("), `Missing stream backing on entry: ${image} ${color}`);
    }
  } finally { await browser.close(); }
});

test("Nexus Sky distinguishes chat Task links from file and web links without shifting text on hover", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const themeRegistry = registry.loadThemeRegistry(fileURLToPath(new URL("../../assets/web-app/", import.meta.url)));
    const fixtureHistory = {
      provider: "codex", streamId: "stream-a", threadId: "thread-a",
      start: 0, end: 1, total: 1, messageTotal: 1, version: "link-styles",
      items: [{ id: "links", completed: true, terminalRevision: 1, answer:
        "[Task](agent-hub://task/11111111-1111-4111-8111-111111111111) [Report](https://example.com/) [File](<D:/Synthetic/file.png>)" }],
    };
    await openFixture(page, { surface: "web", themeRegistry, fixtureHistory });
    const theme = page.locator("[data-theme-select]").first();
    const links = page.locator('[data-chat-log] [data-turn-id="links"] .msg-body a');
    const styles = () => links.evaluateAll(nodes => nodes.map(node => {
      const style = getComputedStyle(node);
      return [style.backgroundColor, style.textDecorationLine];
    }));
    await links.last().waitFor();
    const dark = await styles();
    await theme.selectOption("nexus-sky", { force: true });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.mouse.move(0, 0);
      await page.evaluate(() => document.fonts.ready);
      assert.deepEqual(await styles(), [
        ["rgb(255, 255, 255)", "none"],
        ["rgba(0, 0, 0, 0)", "underline"],
        ["rgba(0, 0, 0, 0)", "underline"],
      ]);
      for (const link of await links.all()) {
        await link.scrollIntoViewIfNeeded();
        const before = await link.boundingBox();
        await link.hover();
        assert.equal(await link.evaluate(node => getComputedStyle(node).outlineWidth), "1px");
        assert.deepEqual(await link.boundingBox(), before);
      }
    }
    await page.mouse.move(0, 0);
    await theme.selectOption("nexus", { force: true });
    assert.deepEqual(await styles(), dark);
  } finally { await browser.close(); }
});

test("Nexus Sky navigation keeps the same geometry and type on every page", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const themeRegistry = registry.loadThemeRegistry(fileURLToPath(new URL("../../assets/web-app/", import.meta.url)));
    const fixtureSnapshot = snapshot();
    fixtureSnapshot.boardTasks = [{
      id: "sky", title: "Check panel", bucket: "workspace", workspaceId: "workspace-1", status: "open", workflowStatus: "new",
    }];
    await openFixture(page, { surface: "web", themeRegistry, fixtureSnapshot });
    await page.locator("[data-theme-select]").first().selectOption("nexus-sky", { force: true });
    await page.waitForFunction(() => document.documentElement.dataset.theme === "nexus-sky");
    await page.evaluate(() => document.fonts.ready);
    const nav = page.locator("[data-view-switch]");
    const image = node => getComputedStyle(node).backgroundImage;
    const facet = await page.locator(".composer").first().evaluate(image);
    const header = await nav.evaluate(image);
    const cards = {
      dashboard: ".task-board-columns .board-task-card", journal: ".journal-ledger",
      context: ".context-rules-view .server-card", statistics: ".statistics-card", server: ".server-card",
    };
    const bounds = () => nav.evaluate(node => {
      const box = element => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return [x, y, width, height, getComputedStyle(element).fontSize];
      };
      return [box(node), ...Array.from(node.querySelectorAll("button"), box),
        box(document.querySelector(".view-settings"))];
    });

    for (const width of [1440, 1080, 860]) {
      await page.setViewportSize({ width, height: 900 });
      await nav.getByRole("button", { name: "Диалоги" }).click();
      const chat = await bounds();
      const { slack, labels } = await nav.evaluate(node => ({
        slack: node.getBoundingClientRect().right - node.lastElementChild.getBoundingClientRect().right,
        labels: [...node.querySelectorAll("button > span")].map(label => label.getBoundingClientRect().width),
      }));
      assert.ok(slack > 0 && slack < 8, `navigation fits its tabs at ${width}px`);
      assert.ok(labels.every(labelWidth => labelWidth > 1), `tab labels are visible at ${width}px`);
      assert.ok(chat[0][0] + chat[0][2] <= chat.at(-1)[0], `navigation fits before settings at ${width}px`);
      for (const [view, title] of [
        ["dashboard", "Dash"], ["journal", "Log"], ["context", "Context"], ["statistics", "Stats"],
        ["background", "Null"], ["server", "Server"], ["chat", "Chat"],
      ]) {
        await nav.locator(`[data-view-button="${view}"]`).click();
        assert.equal(await page.locator("[data-view-title]").textContent(), title);
        assert.deepEqual(await bounds(), chat, `${view} at ${width}px`);
        assert.equal(await nav.evaluate(image), header, view + " navigation fill");
        if (view === "dashboard") {
          const { gap, left, top } = await page.locator(".task-board-view").evaluate(board => {
            const box = selector => board.querySelector(selector).getBoundingClientRect();
            const toolbar = box(".task-board-toolbar");
            const backlog = box(".is-backlog .task-board-column-head");
            const column = box(".task-board-matrix-head .task-board-column-head");
            const lane = box(".task-board-lane-heading");
            return { gap: lane.top - column.bottom, left: backlog.left - toolbar.left, top: backlog.top - column.top };
          });
          assert.equal(left, 0, `Backlog starts at the toolbar edge at ${width}px`);
          assert.equal(top, 0, `Backlog aligns with the status headers at ${width}px`);
          assert.ok(gap > 0 && gap <= 12, `Workspace clears the column headers at ${width}px: ${gap}px`);
        }
        if (cards[view]) {
          assert.equal(await page.locator(cards[view]).first().evaluate(image), facet, view + " card fill");
        }
      }
    }
  } finally { await browser.close(); }
});
