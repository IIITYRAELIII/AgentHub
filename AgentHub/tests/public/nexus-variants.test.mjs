import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import registry from "../../theme-registry.cjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const themeRegistry = registry.loadThemeRegistry(fileURLToPath(new URL("../../assets/web-app/", import.meta.url)));
const variants = ["Sapphire", "Graphite", "Aurora"];
const skyVariants = ["Azure", "Pearl", "Lagoon", "Iris", "Dawn", "Storm"];

test("Nexus and Nexus Sky remember separate palettes and scenes, other themes show only <Default>", async () => {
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
    await theme.selectOption("nexus-sky", { force: true });
    assert.deepEqual(await variant.locator("option").allTextContents(), skyVariants);
    assert.ok(await variant.isEnabled());
    assert.equal(await variant.inputValue(), "Azure");
    await background.selectOption("nexus-sky-field", { force: true });
    await variant.selectOption("Dawn", { force: true });
    for (const id of await theme.evaluate(node => Array.from(node.options, option => option.value))) {
      if (id === "nexus" || id === "nexus-sky") continue;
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
    await theme.selectOption("nexus-sky", { force: true });
    assert.equal(await variant.inputValue(), "Dawn");
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.background === "nexus-sky-field");
    assert.equal(await variant.inputValue(), "Dawn");
    assert.equal(await page.locator('button[aria-label="Вариант"] .themed-select-value').textContent(), "Dawn");
    await page.evaluate(() => localStorage.setItem("agent-hub-theme-variant:nexus-sky", "Unknown"));
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.background === "nexus-sky-field");
    assert.equal(await variant.inputValue(), "Azure");
    assert.equal(await background.inputValue(), "nexus-sky-field");
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("Nexus Sky keeps each palette across all three scenes on desktop and compact screens", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const errors = await openFixture(page, { surface: "web", themeRegistry });
    await page.locator("[data-theme-select]").selectOption("nexus-sky", { force: true });
    assert.deepEqual(await page.locator("[data-theme-variant-select] option").allTextContents(), skyVariants);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const fills = new Set();
      const inks = new Set();
      for (const name of skyVariants) {
        await page.locator("[data-theme-variant-select]").selectOption(name, { force: true });
        const scenes = new Set();
        let fill;
        for (const id of ["nexus-sky", "nexus-sky-refraction", "nexus-sky-field"]) {
          await page.locator("[data-background-select]").selectOption(id, { force: true });
          await page.waitForFunction(value => document.documentElement.dataset.background === value, id);
          const current = await page.evaluate(() => {
            const desktop = innerWidth >= 860;
            const scene = getComputedStyle(desktop ? document.querySelector(".chat") : document.body,
              desktop ? "::before" : "::after");
            return {
              name: document.documentElement.dataset.themeVariant,
              ink: getComputedStyle(document.querySelector(".composer-input textarea")).color,
              fill: getComputedStyle(document.querySelector(".composer")).backgroundImage,
              scene: scene.backgroundImage,
            };
          });
          assert.equal(current.name, name);
          assert.notEqual(current.scene, "none");
          scenes.add(current.scene);
          fill ??= current.fill;
          assert.equal(current.fill, fill, name);
          inks.add(current.ink);
        }
        assert.equal(scenes.size, 3, name);
        fills.add(fill);
      }
      assert.equal(fills.size, skyVariants.length);
      assert.equal(inks.size, skyVariants.length);
    }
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
    for (const name of [...variants, ...skyVariants]) {
      if (name === "Azure") await page.locator("[data-theme-select]").selectOption("nexus-sky", { force: true });
      await page.locator("[data-theme-variant-select]").selectOption(name, { force: true });
      const header = await nav.evaluate(fill);
      palettes.add(header[0]);
      // Sky shares the facet across pages. Only its Dashboard has a solid backing
      // under the facet to hide scrolling content. Dark Nexus shares both layers.
      const sky = skyVariants.includes(name);
      let plate = sky ? await page.locator(".composer").first().evaluate(fill) : null;
      for (const view of [...Object.keys(cards), "background", "chat"]) {
        await nav.locator('[data-view-button="' + view + '"]').click();
        assert.deepEqual(await nav.evaluate(fill), header, name + " " + view);
        if (cards[view]) {
          const current = await page.locator(cards[view]).first().evaluate(fill);
          plate ??= current;
          if (sky) {
            assert.equal(current[0], plate[0], name + " " + view);
            if (view === "dashboard") assert.notEqual(current[1], "rgba(0, 0, 0, 0)", name);
          } else {
            assert.deepEqual(current, plate, name + " " + view);
          }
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
    assert.equal(palettes.size, variants.length + skyVariants.length);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
