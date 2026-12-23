import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const mobileOptions = (width) => ({
  viewport: { width, height: 844 }, isMobile: true, hasTouch: true,
  userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
});
const captures = process.env.AGENT_HUB_MOBILE_LAYOUT_CAPTURES;
const { loadThemeRegistry } = createRequire(import.meta.url)("../../theme-registry.cjs");
const themeRegistry = loadThemeRegistry(process.env.AGENT_HUB_TEST_WEB_APP_ROOT
  ?? fileURLToPath(new URL("../../assets/web-app/", import.meta.url)));

async function useTheme(page, theme) {
  await page.addInitScript((id) => {
    localStorage.setItem("agent-hub:theme-migration:nexus", "done");
    localStorage.setItem("agent-hub-theme", id);
  }, theme);
}

test("statistics keeps its mobile tabs and sources visible and preserves the desktop chart rail", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const width of [320, 390, 1280]) {
    await t.test(`${width}px`, async () => {
      const mobile = width < 500;
      const theme = width === 390 ? "orange" : "orbit";
      const page = await browser.newPage(mobile ? mobileOptions(width) : { viewport: { width, height: 900 } });
      page.setDefaultTimeout(6_000);
      const activate = (locator) => mobile ? locator.tap() : locator.click();
      try {
        await useTheme(page, theme);
        const initial = snapshot();
        initial.settings.openCodeEnabled = true;
        const errors = await openFixture(page, {
          surface: "web", localWeb: true, fixtureSnapshot: initial, themeRegistry,
          beforeNavigation: () => page.route("**/api/control*", (route) => {
            const { action, params } = route.request().postDataJSON();
            if (action !== "usage-history") return route.fallback();
            return route.fulfill({ json: { ok: true, result: {
              range: params.range, turnTimeMode: params.turnTimeMode, totalCredits: 80,
              from: "2026-12-22T08:00:00.000Z", to: "2026-12-22T10:00:00.000Z",
              points: [
                { at: "2026-12-22T08:00:00.000Z", credits: 15 },
                { at: "2026-12-22T09:00:00.000Z", credits: 50 },
                { at: "2026-12-22T10:00:00.000Z", credits: 15 },
              ],
            } } });
          }),
        });
        await activate(page.locator(mobile ? '[data-mobile-dialogs-tab="statistics"]' : '[data-view-button="statistics"]'));
        assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
        const source = page.locator("[data-usage-source-field]");
        const sourceButton = source.locator(".themed-select-button");
        await sourceButton.waitFor();
        const chart = page.locator("[data-usage-chart] > svg");
        await chart.waitFor();
        const pager = page.getByRole("tablist", { name: "Разделы статистики" });
        const correlation = pager.getByRole("tab", { name: "Корреляция", exact: true });
        const widths = await page.evaluate(() => {
          const main = document.querySelector(".statistics-main");
          const card = document.querySelector("[data-usage-journal-source]");
          const field = document.querySelector("[data-usage-source-field]");
          const select = field.querySelector(".themed-select");
          const figure = document.querySelector("[data-usage-chart]");
          const rect = (element) => element.getBoundingClientRect();
          const inner = (element) => {
            const styles = getComputedStyle(element);
            return element.clientWidth - parseFloat(styles.paddingLeft) - parseFloat(styles.paddingRight);
          };
          const tabs = [...document.querySelectorAll(".statistics-pager-tab")].map((tab) => {
            const range = document.createRange();
            range.selectNodeContents(tab);
            return { label: range.getBoundingClientRect().toJSON(), tab: rect(tab).toJSON() };
          });
          return {
            viewport: document.documentElement.clientWidth, pageScrollWidth: document.documentElement.scrollWidth,
            fieldRight: rect(field).right, sourceRight: rect(select).right,
            mainWidth: rect(main).width, cardWidth: rect(card).width, innerCardWidth: inner(card),
            chartWidth: rect(figure).width, svgWidth: rect(figure.firstElementChild).width, tabs,
          };
        });
        if (captures) {
          console.log(`statistics ${width}: ${JSON.stringify(widths)}`);
          await page.screenshot({ path: path.join(captures, `statistics-${width}.png`) });
        }
        assert.ok(widths.pageScrollWidth <= widths.viewport + 1, "the page must not scroll horizontally");
        assert.ok(widths.sourceRight <= widths.fieldRight + 1, "the source picker must fit its row");
        assert.ok(Math.abs(widths.mainWidth - widths.cardWidth) < 1, "the card fills the available column");
        if (mobile) assert.ok(Math.abs(widths.innerCardWidth - widths.chartWidth) < 1, "the chart fills the card's content");
        else assert.ok(widths.chartWidth < widths.innerCardWidth - 100, "desktop keeps the controls beside the chart");
        assert.ok(Math.abs(widths.chartWidth - widths.svgWidth) < 1, "the SVG fills the chart");
        assert.equal(widths.tabs.length, 3);
        for (const { label, tab } of widths.tabs) {
          assert.ok(label.right <= tab.right && label.left >= tab.left && tab.right <= width, "the whole tab label fits");
        }
        await activate(correlation);
        assert.equal(await correlation.getAttribute("aria-selected"), "true");
        await activate(pager.getByRole("tab", { name: "Лимиты API", exact: true }));
        await activate(pager.getByRole("tab", { name: "Учётный расход", exact: true }));
        await activate(sourceButton);
        await activate(page.getByRole("option", { name: "OpenCode → OpenAI", exact: true }));
        await page.locator("[data-opencode-usage-source]").waitFor();
        await activate(sourceButton);
        await activate(page.getByRole("option", { name: "Журнал Codex и Claude", exact: true }));
        await chart.waitFor();
        assert.deepEqual(errors, []);
      } finally {
        await page.unrouteAll({ behavior: "wait" });
        await page.close();
      }
    });
  }
});

test("statistics keeps keyboard focus inside the pager and aligns limits with each chart", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const openCodeEnabled of [true, false]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await useTheme(page, openCodeEnabled ? "nexus" : "nexus-sky");
    const initial = snapshot();
    initial.settings.openCodeEnabled = openCodeEnabled;
    await openFixture(page, { surface: "web", localWeb: true, fixtureSnapshot: initial, themeRegistry });
    await page.locator('[data-view-button="statistics"]').click();
    assert.equal(await page.locator("[data-usage-source-field]").isVisible(), openCodeEnabled);
    await page.locator("#statistics-tab-limits").click();
    for (const id of ["usage", "comparison", "limits"]) {
      await page.keyboard.press("ArrowLeft");
      const tab = page.locator("#statistics-tab-" + id);
      assert.equal(await tab.getAttribute("aria-selected"), "true");
      const { clearance, offset } = await tab.evaluate(button => {
        const rect = node => node.getBoundingClientRect();
        const bar = rect(button.parentElement);
        const box = rect(button);
        const style = getComputedStyle(button);
        const ring = parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
        const chart = document.querySelector(".statistics-page.is-active > .statistics-card:not([hidden])");
        return {
          clearance: Math.min(box.left - bar.left, bar.right - box.right, box.top - bar.top, bar.bottom - box.bottom) - ring,
          offset: rect(chart).top - rect(document.querySelector(".current-limits-card")).top,
        };
      });
      assert.ok(clearance >= 0, id + " focus outline fits");
      assert.ok(Math.abs(offset) < 1, id + " chart offset " + offset);
    }
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
  }
});

test("journal grouping labels fit narrow buttons and filled page headers leave room around controls", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage(mobileOptions(320));
  await useTheme(page, "cauldron");
  await openFixture(page, { surface: "web", localWeb: true, themeRegistry });
  await page.locator('[data-mobile-dialogs-tab="journal"]').tap();
  const buttons = page.locator("[data-journal-grouping]");
  assert.equal(await buttons.count(), 5);
  assert.ok(await buttons.evaluateAll(nodes => nodes.every(button =>
    button.clientWidth > 0 && button.scrollWidth <= button.clientWidth + 1)));
  await page.locator("[data-theme-select]").selectOption("nexus", { force: true });
  for (const [view, selector] of [["journal", ".journal-shell-head"], ["context", ".context-rules-sections"]]) {
    await page.locator('[data-mobile-dialogs-tab="' + view + '"]').tap();
    const clearance = await page.locator(selector).evaluate(node => {
      const bar = node.getBoundingClientRect();
      return [...node.children].filter(child => child.offsetWidth).map(child => {
        const box = child.getBoundingClientRect();
        return Math.min(box.left - bar.left, bar.right - box.right, box.top - bar.top, bar.bottom - box.bottom);
      });
    });
    assert.ok(clearance.length >= 2 && Math.min(...clearance) >= 5.9, view);
  }
  await page.unrouteAll({ behavior: "wait" });
});

test("mobile dialog keeps compact icon-only actions with room to tap; desktop retains labels", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const binding = { provider: "codex", threadId: "thread-a", taskThreadId: "thread-a",
    turnThreadId: "thread-a", streamId: "stream-a", workspaceId: "workspace-1", turnId: "turn-fixture" };
  const fixtureHistory = {
    ...binding, start: 0, end: 1, total: 1, messageTotal: 2, version: "layout-1",
    items: [{ id: binding.turnId, completed: true, terminalRevision: 1, messages: [
      { ...binding, id: "own", itemId: "own", role: "user", text: "Первое сообщение",
        pinEligible: true, messageKey: "own", time: "2026-12-22T08:00:00Z" },
      { ...binding, id: "answer", itemId: "answer", role: "agent", phase: "final", text: "Второе сообщение",
        pinEligible: true, messageKey: "answer", time: "2026-12-22T08:01:00Z" },
    ] }],
  };
  for (const mobile of [true, false]) {
    await t.test(mobile ? "portrait" : "desktop", async () => {
      const page = await browser.newPage(mobile ? mobileOptions(390) : { viewport: { width: 1280, height: 844 } });
      page.setDefaultTimeout(6_000);
      try {
        await useTheme(page, mobile ? "orange" : "orbit");
        const errors = await openFixture(page, {
          surface: "web", localWeb: true, initialHash: "#/chat/stream/stream-a", fixtureHistory, themeRegistry,
        });
        await page.getByText("Первое сообщение", { exact: true }).waitFor();
        const actions = page.locator(".chat-log .msg-actions").first();
        const reply = actions.getByRole("button", { name: "Ответить на сообщение", exact: true });
        await reply.waitFor();
        const row = await actions.evaluate((element) => {
          const buttons = [...element.querySelectorAll("button")];
          const rect = (node) => node.getBoundingClientRect();
          const targets = buttons.slice(0, 2).map((button) => {
            const icon = rect(button.querySelector("svg"));
            const hit = rect(button);
            return { width: hit.width, height: hit.height, iconWidth: icon.width, left: hit.left, right: hit.right };
          });
          return { targets, afterActions: rect(element.parentElement.nextElementSibling).top - rect(element).bottom };
        });
        if (captures) {
          console.log(`dialog ${mobile ? "portrait" : "desktop"}: ${JSON.stringify(row)}`);
          await page.screenshot({ path: path.join(captures, mobile ? "dialog-390.png" : "dialog-1280.png") });
        }
        assert.equal(await reply.locator("span").isVisible(), !mobile);
        if (mobile) {
          assert.ok(row.afterActions >= 0 && row.afterActions <= 12, "short gap after the actions");
          assert.ok(row.targets[1].left - row.targets[0].right <= 1, "adjacent touch targets use the row space");
          for (const target of row.targets) {
            assert.ok(target.width >= 44 && target.height >= 44);
            assert.ok(target.iconWidth >= 16, "the glyph remains legible");
          }
          await reply.tap();
          await page.getByRole("button", { name: /Отменить ответ/u }).waitFor();
          const edit = actions.getByRole("button", { name: "Редактировать сообщение", exact: true });
          await edit.tap();
          assert.equal(await page.locator("[data-composer-input]").inputValue(), "Первое сообщение");
        }
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });
  }
});
