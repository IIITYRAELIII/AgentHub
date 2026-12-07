import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import registry from "../../theme-registry.cjs";
import { launchBrowser, openFixture } from "./composer-production.fixture.mjs";

test("Nexus Sky retains the light palette and the selected ribbon scene on reload", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const themeRegistry = registry.loadThemeRegistry(fileURLToPath(new URL("../../assets/web-app/", import.meta.url)));
    await openFixture(page, { themeRegistry });
    const theme = page.locator("[data-theme-select]");
    const background = page.locator("[data-background-select]");
    assert.equal(await theme.inputValue(), "nexus");
    const railHeader = page.locator(".activity-rail-head");
    const readBackground = node => getComputedStyle(node).backgroundColor;
    const darkHeaderBackground = await railHeader.evaluate(readBackground);
    await theme.selectOption("nexus-sky", { force: true });
    await page.waitForFunction(() => document.documentElement.dataset.theme === "nexus-sky");
    assert.equal(await page.locator("html").evaluate(root => getComputedStyle(root).colorScheme), "light");
    const tabsBackground = await page.locator(".stream-tabs").evaluate(readBackground);
    assert.equal(tabsBackground, "rgba(246, 252, 255, 0.94)");
    assert.equal(await railHeader.evaluate(readBackground), tabsBackground);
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
