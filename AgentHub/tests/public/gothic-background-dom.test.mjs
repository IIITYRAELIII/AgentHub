import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { launchBrowser, openFixture } from "./composer-production.fixture.mjs";

const { loadThemeRegistry } = createRequire(import.meta.url)("../../theme-registry.cjs");
const webApp = new URL("../../assets/web-app/", import.meta.url);
const themeRegistry = loadThemeRegistry(fileURLToPath(webApp));
const scenes = new Map(themeRegistry.themes.flatMap(theme => theme.backgrounds
  .filter(background => background.asset)
  .map(background => [`/themes/${theme.id}/${background.asset}`, background.id])));
const harbor = "gothic-khorinis-harbor.jpg";
const oldCamp = "gothic-old-camp.jpg";
const swamp = "gothic-swamp-camp.jpg";
const newCamp = "gothic-new-camp.jpg";
const retry = "gothic-sun-circle.jpg";

function activeBackground(page) {
  return page.evaluate(() => ({
    scene: document.documentElement.dataset.background ?? null,
    loading: document.documentElement.dataset.backgroundLoading === "true",
    image: getComputedStyle(document.body, "::after").backgroundImage,
  }));
}

function shown(page, scene) {
  return page.waitForFunction(id => (
    document.documentElement.dataset.background === id && !document.documentElement.dataset.backgroundLoading
  ), scene);
}

function start(page, storage, conditions = new Map()) {
  const requests = [];
  const load = openFixture(page, {
    themeRegistry,
    beforeNavigation: async () => {
      await page.addInitScript((entries) => {
        for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
        localStorage.setItem("agent-hub:theme-migration:nexus", "done");
      }, storage);
      // Match scenes only; the actual theme registry still serves all other resources.
      await page.route(url => scenes.has(url.pathname), async route => {
        const pathname = new URL(route.request().url()).pathname;
        const entry = { scene: scenes.get(pathname), file: pathname.split("/").at(-1) };
        requests.push(entry);
        const condition = conditions.get(entry.file);
        condition?.started?.resolve();
        await condition?.gate?.promise;
        const response = condition?.fail ? { status: 404 } : {
          status: 200,
          contentType: entry.file.endsWith(".jpg") ? "image/jpeg" : "image/png",
          body: await readFile(new URL(`.${pathname}`, webApp)),
        };
        await route.fulfill(response);
        condition?.completed?.resolve();
      });
    },
  });
  return { load, requests };
}

for (const [scene, file] of [["gothic", harbor], ["gothic-old-camp", oldCamp]]) {
  test(`Gothic cold open waits for just ${scene}`, { timeout: 30000 }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const held = { started: Promise.withResolvers(), gate: Promise.withResolvers() };
      const { load, requests } = start(page, {
        "agent-hub-theme": "gothic",
        "agent-hub-background:gothic": scene,
      }, new Map([[file, held]]));
      let pending;
      try {
        await Promise.race([held.started.promise, load.then(() => Promise.reject(new Error(`Missing request for ${scene}`)))]);
        pending = await activeBackground(page);
      } finally {
        held.gate.resolve();
        assert.deepEqual(await load, []);
      }
      await shown(page, scene);
      assert.deepEqual(requests, [{ scene, file }]);
      assert.equal(pending.loading, true);
      assert.notEqual(pending.scene, scene);
      assert.ok(!pending.image.includes(file));
      assert.ok((await activeBackground(page)).image.includes(file));
    } finally {
      await browser.close();
    }
  });
}

test("Gothic opens on the harbor when its saved scene fails to load", { timeout: 30000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 480, height: 900 } });
    const fallback = page.waitForResponse(response => new URL(response.url()).pathname.endsWith(`/${harbor}`));
    const { load, requests } = start(page, {
      "agent-hub-theme": "gothic",
      "agent-hub-background:gothic": "gothic-old-camp",
    }, new Map([[oldCamp, { fail: true }]]));
    await Promise.all([load, fallback]);
    await page.waitForFunction(() => !document.documentElement.dataset.backgroundLoading);
    const active = await activeBackground(page);
    assert.equal(active.scene, "gothic");
    assert.equal(await page.locator("[data-background-select]").inputValue(), "gothic");
    assert.ok(active.image.includes(harbor));
    assert.deepEqual(requests.map(({ file }) => file), [oldCamp, harbor]);
    assert.equal(await page.evaluate(() => localStorage.getItem("agent-hub-background:gothic")), "gothic-old-camp");
  } finally {
    await browser.close();
  }
});

test("Gothic switches via the selected image, keeps the latest choice and falls back on failure", {
  timeout: 30000,
}, async () => {
  const browser = await launchBrowser();
  const slow = { started: Promise.withResolvers(), gate: Promise.withResolvers(), completed: Promise.withResolvers() };
  try {
    const page = await browser.newPage();
    const { load, requests } = start(page, {
      "agent-hub-theme": "classic",
      "agent-hub-background:gothic": "gothic-old-camp",
    }, new Map([[swamp, slow], [retry, { fail: true }]]));
    assert.deepEqual(await load, []);
    await shown(page, "classic");
    assert.deepEqual(requests, []);
    await page.locator("[data-theme-select]").selectOption("gothic", { force: true });
    await shown(page, "gothic-old-camp");
    assert.ok((await activeBackground(page)).image.includes(oldCamp));
    const selector = page.locator("[data-background-select]");
    await selector.selectOption("gothic-swamp-camp", { force: true });
    await slow.started.promise;
    assert.equal((await activeBackground(page)).scene, "gothic-old-camp");
    await selector.selectOption("gothic-new-camp", { force: true });
    await shown(page, "gothic-new-camp");
    slow.gate.resolve();
    await slow.completed.promise;
    await page.waitForFunction(file => performance.getEntriesByType("resource").some(entry => entry.name.endsWith(file)), swamp);
    await selector.selectOption("gothic-sun-circle", { force: true });
    await shown(page, "gothic-new-camp");
    assert.equal(await selector.inputValue(), "gothic-new-camp");
    assert.ok((await activeBackground(page)).image.includes(newCamp));
    assert.equal(await page.evaluate(() => localStorage.getItem("agent-hub-background:gothic")), "gothic-new-camp");
    await page.locator("[data-theme-select]").selectOption("classic", { force: true });
    await page.locator("[data-theme-select]").selectOption("gothic", { force: true });
    await shown(page, "gothic-new-camp");
    assert.deepEqual(requests.map(({ file }) => file), [oldCamp, swamp, newCamp, retry]);
  } finally {
    slow.gate.resolve();
    await browser.close();
  }
});
