import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import registry from "../../theme-registry.cjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const themeRegistry = registry.loadThemeRegistry(fileURLToPath(new URL("../../assets/web-app/", import.meta.url)));
const variants = ["Sapphire", "Graphite", "Aurora"];

test("Nexus variants persist independently of scenes and other themes show only <Default>", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const errors = await openFixture(page, { themeRegistry });
    const theme = page.locator("[data-theme-select]");
    const variant = page.locator("[data-theme-variant-select]");
    const background = page.locator("[data-background-select]");
    assert.ok(await theme.evaluate(node => !!node.closest("label").nextElementSibling.querySelector("[data-theme-variant-select]")));
    assert.deepEqual(await variant.locator("option").allTextContents(), variants);
    assert.equal(await variant.inputValue(), "Sapphire");
    await background.selectOption({ index: 1 }, { force: true });
    const scene = await background.inputValue();
    await variant.selectOption("Aurora", { force: true });
    assert.equal(await background.inputValue(), scene);
    for (const id of await theme.evaluate(node => Array.from(node.options, option => option.value))) {
      if (id === "nexus") continue;
      await theme.selectOption(id, { force: true });
      assert.equal(await page.locator("html").getAttribute("data-theme-variant"), null, id);
      assert.deepEqual(await variant.locator("option").allTextContents(), ["<Default>"], id);
      assert.ok(await variant.isDisabled(), id);
      assert.equal(await page.locator('button[aria-label="Вариант"] .themed-select-value').textContent(), "<Default>", id);
    }
    await theme.selectOption("nexus", { force: true });
    assert.equal(await variant.inputValue(), "Aurora");
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.themeVariant === "Aurora");
    assert.equal(await variant.inputValue(), "Aurora");
    assert.equal(await background.inputValue(), scene);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("mobile Nexus paints a single opaque header behind stream metadata", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const errors = await openFixture(page, { surface: "web", themeRegistry, initialHash: "#/chat/stream/stream-a" });
  const header = page.locator("[data-mobile-dialogs-enabled] [data-stream-chat-header]");
  await header.locator("[data-stream-header-provider]").waitFor();
  const fills = new Set();
  for (const name of variants) {
    await page.locator("[data-theme-variant-select]").selectOption(name, { force: true });
    const paint = await header.evaluate(node => {
      const meta = node.querySelector(".stream-chat-meta");
      const row = meta.getBoundingClientRect();
      const style = getComputedStyle(node);
      return {
        base: style.backgroundColor, image: style.backgroundImage,
        rowColor: getComputedStyle(meta).backgroundColor, rowImage: getComputedStyle(meta).backgroundImage,
        inside: row.height > 0 && row.bottom <= node.getBoundingClientRect().bottom,
      };
    });
    assert.ok(paint.inside, name);
    assert.equal(paint.rowColor, "rgba(0, 0, 0, 0)", name);
    assert.equal(paint.rowImage, "none", name);
    assert.match(paint.base, /^rgb\(/, name);
    fills.add(paint.base + paint.image);
  }
  assert.equal(fills.size, variants.length);
  assert.deepEqual(errors, []);
});

test("Nexus palettes follow navigation and the dashboard shares one gradient across the backlog and statuses", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const fixtureSnapshot = snapshot();
    fixtureSnapshot.boardTasks = [{
      id: "nexus", title: "Check panel", bucket: "workspace", workspaceId: "workspace-1", status: "open", workflowStatus: "new",
    }];
    const errors = await openFixture(page, { surface: "web", themeRegistry, fixtureSnapshot });
    const nav = page.locator("[data-view-switch]");
    const fill = node => [getComputedStyle(node).backgroundImage, getComputedStyle(node).backgroundColor];
    const palettes = new Set();
    const cards = {
      dashboard: ".task-board-columns .board-task-card", journal: ".journal-ledger",
      context: ".context-rules-view .server-card", statistics: ".statistics-card", server: ".server-card",
    };
    for (const name of [...variants, "Sky"]) {
      if (name === "Sky") await page.locator("[data-theme-select]").selectOption("nexus-sky", { force: true });
      else await page.locator("[data-theme-variant-select]").selectOption(name, { force: true });
      const header = await nav.evaluate(fill);
      palettes.add(header[0]);
      let plate;
      for (const view of name === "Sky" ? ["dashboard"] : [...Object.keys(cards), "background", "chat"]) {
        await nav.locator('[data-view-button="' + view + '"]').click();
        assert.deepEqual(await nav.evaluate(fill), header, name + " " + view);
        if (cards[view]) {
          const current = await page.locator(cards[view]).first().evaluate(fill);
          plate ??= current;
          assert.deepEqual(current, plate, name + " " + view);
        }
        if (view === "dashboard") {
          const heads = await page.locator(".task-board-column-head").evaluateAll(nodes =>
            nodes.filter(node => node.offsetWidth).map(node => {
              const style = getComputedStyle(node);
              return [style.backgroundImage, style.backgroundAttachment];
            }));
          assert.ok(await page.locator(".is-backlog .task-board-column-head").isVisible());
          assert.ok(heads.length > 2, name);
          assert.match(heads[0][0], /linear-gradient\(90deg/);
          assert.ok(heads.every(([image, attachment]) => image === heads[0][0] && attachment === "fixed"), name);
        }
      }
    }
    assert.equal(palettes.size, 4);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
