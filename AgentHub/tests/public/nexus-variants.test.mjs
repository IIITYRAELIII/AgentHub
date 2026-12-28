import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import registry from "../../theme-registry.cjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const themeRegistry = registry.loadThemeRegistry(fileURLToPath(new URL("../../assets/web-app/", import.meta.url)));
const variants = ["Sapphire", "Graphite", "Aurora"];
const skyVariants = ["Azure", "Pearl", "Lagoon", "Iris", "Dawn", "Storm"];

test("the variant list closes with settings and cannot move over the logo when its field disappears", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = await openFixture(page, { surface: "web", themeRegistry });
  const settings = page.locator('.view-settings[data-panel-open="settings"]');
  const variant = page.locator("[data-theme-variant-select] + button");
  const menu = page.locator(".themed-select-menu:popover-open");
  await settings.click();
  await variant.click();
  assert.equal(await menu.count(), 1);
  // Keyboard activation bypasses the document's outside-pointer dismissal.
  await page.locator("[data-panel-close]").press("Enter");
  await page.locator("[data-settings-panel]").waitFor({ state: "hidden" });
  assert.equal(await menu.count(), 0);
  assert.equal(await variant.getAttribute("aria-expanded"), "false");

  await settings.click();
  await variant.click();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForFunction(() => {
    const menu = document.querySelector(".themed-select-menu:popover-open");
    const button = document.querySelector("[data-theme-variant-select] + button");
    return menu && menu.getBoundingClientRect().left === button.getBoundingClientRect().left;
  });
  await variant.evaluate(button => { button.closest("label").hidden = true; });
  await page.setViewportSize({ width: 1279, height: 800 });
  await menu.waitFor({ state: "hidden" });
  assert.equal(await variant.getAttribute("aria-expanded"), "false");
  await variant.evaluate(button => { button.closest("label").hidden = false; });
  await variant.click();
  await menu.locator('[data-value="Aurora"]').click();
  assert.equal(await page.locator("[data-theme-variant-select]").inputValue(), "Aurora");
  assert.deepEqual(errors, []);
});

test("Variants inherit the previous scene and single-variant themes show their only option", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const errors = await openFixture(page, { themeRegistry });
    await page.evaluate(() => {
      localStorage.setItem("agent-hub-background:nexus", "nexus-field");
      localStorage.setItem("agent-hub-background:nexus-sky", "nexus-sky-refraction");
    });
    await page.reload();
    const painted = id => page.waitForFunction(value => document.documentElement.dataset.background === value, id);
    await painted("nexus-field");
    const theme = page.locator("[data-theme-select]");
    const variant = page.locator("[data-theme-variant-select]");
    const background = page.locator("[data-background-select]");
    assert.ok(await theme.evaluate(node => !!node.closest("label").nextElementSibling.querySelector("[data-theme-variant-select]")));
    assert.deepEqual(await variant.locator("option").allTextContents(), variants);
    assert.equal(await variant.inputValue(), "Sapphire");
    await background.selectOption({ index: 1 }, { force: true });
    const scene = await background.inputValue();
    await painted(scene);
    await variant.selectOption("Aurora", { force: true });
    await painted("nexus-field");
    assert.equal(await background.inputValue(), "nexus-field");
    await theme.selectOption("nexus-sky", { force: true });
    assert.deepEqual(await variant.locator("option").allTextContents(), skyVariants);
    assert.ok(await variant.isEnabled());
    assert.equal(await variant.inputValue(), "Azure");
    await painted("nexus-sky-refraction");
    await background.selectOption("nexus-sky-field", { force: true });
    await painted("nexus-sky-field");
    await variant.selectOption("Dawn", { force: true });
    await painted("nexus-sky-refraction");
    for (const id of await theme.evaluate(node => Array.from(node.options, option => option.value))) {
      const { variants } = themeRegistry.themes.find(item => item.id === id);
      if (variants.length > 1) continue;
      const label = id === "notebook" ? "На пружине" : "<Default>";
      await theme.selectOption(id, { force: true });
      assert.equal(await page.locator("html").getAttribute("data-theme-variant"), variants[0], id);
      assert.equal(await variant.inputValue(), variants[0], id);
      assert.deepEqual(await variant.locator("option").allTextContents(), [label], id);
      assert.ok(await variant.isDisabled(), id);
      assert.equal(await page.locator('button[aria-label="Вариант"] .themed-select-value').textContent(), label, id);
    }
    await theme.selectOption("nexus", { force: true });
    assert.equal(await variant.inputValue(), "Aurora");
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.themeVariant === "Aurora");
    assert.equal(await variant.inputValue(), "Aurora");
    await painted("nexus-field");
    await variant.selectOption("Sapphire", { force: true });
    await painted(scene);
    assert.equal(await background.inputValue(), scene);
    await theme.selectOption("nexus-sky", { force: true });
    assert.equal(await variant.inputValue(), "Dawn");
    await page.reload();
    await painted("nexus-sky-refraction");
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

test("Notebook paper, 1C desktops and Jedi Archives scenes follow the selected variant", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = await openFixture(page, { themeRegistry });
  const choose = (field, id) => page.locator("[data-" + field + "-select]").selectOption(id, { force: true });
  const scene = async (variant, background) => {
    await page.waitForFunction(([v, b]) => document.documentElement.dataset.themeVariant === v
      && document.documentElement.dataset.background === b, [variant, background]);
    assert.equal(await page.locator("[data-background-select]").inputValue(), background);
  };
  await page.evaluate(() => localStorage.setItem("agent-hub-background:jedi-archives", "jedi-archives-temple"));
  await choose("theme", "jedi-archives");
  await scene("Default", "jedi-archives-temple");
  await choose("theme-variant", "Kyber");
  await scene("Kyber", "jedi-archives-hall");
  await choose("background", "jedi-archives-holocron");
  await choose("theme-variant", "Living Force");
  await scene("Living Force", "jedi-archives-conservatory");
  await choose("theme-variant", "Astrolabe");
  await scene("Astrolabe", "jedi-archives-observatory");
  await choose("theme-variant", "Kyber");
  await scene("Kyber", "jedi-archives-holocron");
  await choose("theme", "one-c");
  await scene("8.3", "one-c");
  await choose("background", "one-c-white");
  await choose("theme-variant", "7.7");
  await scene("7.7", "one-c-gray");
  await choose("theme-variant", "Enterprise");
  await scene("Enterprise", "one-c-white");
  await choose("background", "one-c-connections");
  await scene("Enterprise", "one-c-connections");
  await page.reload();
  await scene("Enterprise", "one-c-connections");
  await choose("theme-variant", "8.3");
  await scene("8.3", "one-c-white");
  await choose("theme", "notebook");
  await scene("Spiral", "notebook");
  for (const paper of ["notebook-grid", "notebook-blank", "notebook-dots"]) {
    await choose("background", paper);
    await scene("Spiral", paper);
  }
  await page.reload();
  await scene("Spiral", "notebook-dots");
  await choose("theme", "one-c");
  await scene("8.3", "one-c-white");
  await choose("theme", "jedi-archives");
  await scene("Kyber", "jedi-archives-holocron");
  await choose("theme-variant", "Default");
  await scene("Default", "jedi-archives-temple");
  assert.deepEqual(errors, []);
});

test("Changing the interface language repaints appearance labels without changing the saved selection", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = await openFixture(page, { themeRegistry });
  const theme = page.locator("[data-theme-select]");
  const variant = page.locator("[data-theme-variant-select]");
  const background = page.locator("[data-background-select]");
  const labels = () => Promise.all([theme, variant, background].map(select =>
    select.evaluate(node => node.parentElement.querySelector(".themed-select-value").textContent)));
  let revision = 10;
  const switchTo = language => page.evaluate(setting => window.AgentHubInterfaceLanguage.accept(setting),
    { value: language, language, revision: revision++ });
  await page.evaluate(() => localStorage.setItem("agent-hub-background:lake", "lake-summer"));
  await theme.selectOption("lake", { force: true });
  assert.deepEqual(await labels(), ["Озеро", "<Default>", "Летний вечер"]);
  await background.selectOption("lake-watercolor", { force: true });
  for (const [language, ...expected] of [
    ["en", "Lake", "<Default>", "Watercolor"],
    ["es", "Lago", "<Predeterminado>", "Acuarela"],
    ["fr", "Lac", "<Par défaut>", "Aquarelle"],
    ["zh-Hans", "湖泊", "<默认>", "水彩"],
    ["de", "See", "<Standard>", "Aquarell"],
    ["ru", "Озеро", "<Default>", "Акварель"],
  ]) {
    await switchTo(language);
    assert.deepEqual(await labels(), expected);
    assert.equal(await background.inputValue(), "lake-watercolor");
  }
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.background === "lake-watercolor");
  assert.equal(await page.evaluate(() => localStorage.getItem("agent-hub-background:lake:Default")), "lake-watercolor");
  await theme.selectOption("nexus-sky", { force: true });
  await variant.selectOption("Dawn", { force: true });
  await background.selectOption("nexus-sky-field", { force: true });
  await switchTo("fr");
  assert.deepEqual(await labels(), ["Nexus Sky", "Aube", "Champ"]);
  assert.equal(await variant.inputValue(), "Dawn");
  await switchTo("ru");
  assert.deepEqual(await labels(), ["Nexus Sky", "Dawn", "Поле"]);
  await theme.selectOption("one-c", { force: true });
  assert.deepEqual(await labels(), ["1С", "8.3", "Рабочее поле"]);
  await variant.selectOption("Enterprise", { force: true });
  await switchTo("en");
  assert.deepEqual(await labels(), ["1C", "Enterprise", "White form"]);
  await background.selectOption("one-c-connections", { force: true });
  assert.deepEqual(await labels(), ["1C", "Enterprise", "Connections"]);
  await theme.selectOption("notebook", { force: true });
  assert.deepEqual(await labels(), ["Notebook", "Spiral Bound", "Ruled"]);
  await background.selectOption("notebook-grid", { force: true });
  await switchTo("ru");
  assert.deepEqual(await labels(), ["Записная книжка", "На пружине", "В клетку"]);
  await theme.selectOption("jedi-archives", { force: true });
  await variant.selectOption("Living Force", { force: true });
  assert.deepEqual(await labels(), ["Jedi Archives", "Живая Сила", "Атриум Живой Силы"]);
  assert.deepEqual(errors, []);
});

test("Malachor V starts with the concept scenes even on upgrade, then restores a custom scene per variant", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = await openFixture(page, { themeRegistry });
  const theme = page.locator("[data-theme-select]");
  const variant = page.locator("[data-theme-variant-select]");
  const background = page.locator("[data-background-select]");
  const painted = id => page.waitForFunction(value => document.documentElement.dataset.background === value, id);
  await page.evaluate(() => localStorage.setItem("agent-hub-background:malachor-v", "malachor-v-storm-rift"));
  await theme.selectOption("malachor-v", { force: true });
  assert.deepEqual(await variant.locator("option").allTextContents(), ["Trayus", "Magma", "Ravager", "Mass Shadow"]);
  assert.equal(await background.locator("option").count(), 7);
  await painted("malachor-v");
  await variant.selectOption("Magma", { force: true });
  await painted("malachor-v-magma");
  await background.selectOption("malachor-v-trayus-core", { force: true });
  await painted("malachor-v-trayus-core");
  await variant.selectOption("Ravager", { force: true });
  await painted("malachor-v-ravager");
  await variant.selectOption("Mass Shadow", { force: true });
  await painted("malachor-v-mass-shadow");
  await page.reload();
  await painted("malachor-v-mass-shadow");
  await variant.selectOption("Magma", { force: true });
  await painted("malachor-v-trayus-core");
  assert.equal(await background.inputValue(), "malachor-v-trayus-core");
  assert.deepEqual(errors, []);
});

test("Magma remembers a pending scene without repainting Ravager when it loads", async (t) => {
  const browser = await launchBrowser();
  const gate = Promise.withResolvers();
  t.after(async () => {
    gate.resolve();
    await browser.close();
  });
  const page = await browser.newPage();
  const errors = await openFixture(page, { themeRegistry });
  const variant = page.locator("[data-theme-variant-select]");
  const background = page.locator("[data-background-select]");
  const painted = id => page.waitForFunction(value => document.documentElement.dataset.background === value &&
    !document.documentElement.dataset.backgroundLoading, id);
  const scene = "malachor-v-storm-rift";
  const asset = "**/malachor-v-storm-rift.webp*";
  await page.route(asset, async route => {
    await gate.promise;
    await route.fallback();
  });
  await page.locator("[data-theme-select]").selectOption("malachor-v", { force: true });
  await variant.selectOption("Magma", { force: true });
  await painted("malachor-v-magma");
  const pending = page.waitForRequest(asset);
  await background.selectOption(scene, { force: true });
  const request = await pending;
  assert.equal(await page.evaluate(() => localStorage.getItem("agent-hub-background:malachor-v:Magma")), scene);
  await variant.selectOption("Ravager", { force: true });
  await painted("malachor-v-ravager");
  gate.resolve();
  await page.waitForFunction(url => performance.getEntriesByName(url).length > 0, request.url());
  assert.equal(await page.locator("html").getAttribute("data-background"), "malachor-v-ravager");
  assert.equal(await background.inputValue(), "malachor-v-ravager");
  await variant.selectOption("Magma", { force: true });
  await painted(scene);
  await page.reload();
  await painted(scene);
  assert.equal(await variant.inputValue(), "Magma");
  assert.equal(await background.inputValue(), scene);
  assert.deepEqual(errors, []);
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
