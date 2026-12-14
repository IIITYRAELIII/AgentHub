import assert from "node:assert/strict";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import { measureDrawerContrast as drawerContrast } from "./mobile-navigation.metrics.mjs";
import { chromium } from "playwright";
import { catalogFixture } from "./workspace-folder.fixture.mjs";
const folderCleanups = new Set();
test.after(async()=>{await Promise.all([...folderCleanups]);});
async function editFromMenu(page,opener,folder=false) {
  await opener.click();
  await page.getByRole("menuitem",{name:folder?"Редактировать папку…":"Редактировать…",exact:true}).click();
}

const assets = new URL("../../assets/web-app/", import.meta.url);
const captures = new URL("../../WIP/mobile-dialogs-captures/", import.meta.url);
const { loadThemeRegistry, renderThemeHtml } = createRequire(import.meta.url)("../../theme-registry.cjs");
const tasks = [
  { id: "a1", workspaceId: "a", workspaceName: "AgentHub", streamId: "s1", streamName: "Дизайн",
    provider: "codex", agentLabel: "Codex", modelLabel: "GPT-5.6-Sol", selected: true, running: true,
    lastAnswer: "Собери релиз-ноты по задачам спринта: что добавили, что починили и на что обратить внимание.",
    lastActivity: "2026-10-14T10:24:00Z", context: { percent: 86, usedTokens: 86000, modelContextWindow: 100000 },
    branch: "main", runtimeLabel: "LOCAL", workspaceSettings: { catalogFolder: "РАБОТА" } },
  { id: "a2", workspaceId: "a", workspaceName: "AgentHub", streamId: "s2", streamName: "Диалоги",
    provider: "codex", agentLabel: "Codex", modelLabel: "GPT-5.6-Sol", unread: true,
    lastAnswer: "Точный закреплённый ответ готов к использованию.", lastActivity: "2026-10-14T08:52:00Z",
    workspaceSettings: { catalogFolder: "РАБОТА" } },
  { id: "b1", workspaceId: "b", workspaceName: "Utilities", streamId: "s3", streamName: "Sync",
    provider: "claude", agentLabel: "Claude", modelLabel: "Sonnet", lastAnswer: "Другой Workspace",
    workspaceSettings: { catalogFolder: "РАБОТА" } },
];

async function open(page, { vscode = false, transport = null, seed = true, themeRegistry = null } = {}) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript((vscode) => { if (vscode) window.__agentHubVscode = true; }, vscode);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== "agent-hub.test") return route.abort();
    if (url.pathname === "/api/snapshot" && transport) return route.fulfill({
      contentType: "application/json", body: JSON.stringify(transport.snapshot()),
    });
    if (url.pathname === "/api/control" && transport) return route.fulfill({
      contentType: "application/json", body: JSON.stringify(await transport.control(route.request().postDataJSON())),
    });
    if (url.pathname === "/") {
      let body = await readFile(new URL("index.html", assets), "utf8");
      body = body.replace(/\s*<script src="\/browser-device-auth\.js" defer><\/script>/gu, "");
      if (!transport) body = body.replace(/\s*<script src="\/hub-client\.js" defer><\/script>/gu, "");
      if (themeRegistry) body = renderThemeHtml(body, themeRegistry);
      else body = body.replace("</head>", '<script type="application/json" data-theme-catalog>[{"id":"orbit","name":"Orbit","color":"#080b11","aliases":[],"assets":{},"backgrounds":[{"id":"none","name":"Нет","assetUrl":"","preload":false}]}]</script></head>');
      return route.fulfill({ contentType: "text/html; charset=utf-8", body });
    }
    try {
      const relative = url.pathname.replace(/^\//u, "");
      const body = await readFile(relative === "work-log.css" ? new URL("../../work-log.css", import.meta.url) : new URL(relative, assets));
      return route.fulfill({ contentType: /\.css$/u.test(relative) ? "text/css" : /\.(js|mjs)$/u.test(relative) ? "text/javascript" : "image/png", body });
    } catch { return route.fulfill({ status: 404, body: "" }); }
  });
  await page.goto("https://agent-hub.test/");
  await page.waitForFunction(() => window.AgentHub && window.AgentHubMobileDialogs);
  if (transport || !seed) return errors;
  const folderServer=await catalogFixture({initialize:raw=>{
    raw.createWorkspace({id:"a",name:"AgentHub",settings:{catalogFolder:"РАБОТА"}});
    raw.createWorkspace({id:"b",name:"Utilities",settings:{catalogFolder:"РАБОТА"}});
  },baseSnapshot:{tasks}});
  page.once("close",()=>{const cleanup=folderServer.close();folderCleanups.add(cleanup);});
  await page.exposeFunction("__mobileFolderControl",message=>folderServer.control(message));
  await page.evaluate(({tasks,catalog}) => {
    window.testIntents = [];
    document.addEventListener("agenthub:intent", (event) => window.testIntents.push(event.detail));
    AgentHub.setWorkspaces([
      { id: "a", name: "AgentHub", settings: { catalogFolder: "РАБОТА" }, streams: [] },
      { id: "b", name: "Utilities", settings: { catalogFolder: "РАБОТА" }, streams: [] },
    ]);
    AgentHub.workspaceFolders.setCatalog(catalog);
    AgentHub.workspaceFolders.configure({control:(action,params)=>window.__mobileFolderControl({action,params}),applySnapshot:next=>{
      AgentHub.setWorkspaces(next.workspaces,[],next.workspaceFolders);AgentHub.setTasks(next.tasks);
    }});
    AgentHub.setTasks(tasks);
    AgentHub.setMessages("a1", [
      { id: "u1", role: "user", author: "Вы", messageKey: "message:user-1", pinEligible: true,
        text: "Собери релиз-ноты по задачам спринта", time: "2026-10-14T14:52:00Z" },
      { id: "r1", role: "agent", author: "Codex", messageKey: "message:final-1", pinEligible: true,
        text: "Точный закреплённый ответ\n\n## Что добавили\n- Новый экран настроек окружения\n- Улучшения в поиске по диалогам", time: "2026-10-14T15:00:00Z" },
    ]);
    AgentHub.setSelection({ quickMessages: { global: [
      { title: "продолжай", text: "продолжай" }, { title: "исправь", text: "исправь" },
    ], workspaces: {}, streams: {} } });
    AgentHub.setMessagePins([{ id: "pin-1", streamId: "s1", messageKey: "message:final-1",
      provider: "codex", taskThreadId: "t1", turnThreadId: "t1", turnId: "turn-1", itemId: "r1",
      role: "agent", preview: "Точный закреплённый ответ", available: true }]);
    AgentHub.setConnection("online");
  }, {tasks,catalog:folderServer.snapshot().workspaceFolders});
  await page.evaluate(async()=>{await document.fonts.ready;await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));});
  return errors;
}

async function chooseStream(page, id) {
  await page.locator("[data-mobile-stream-switch]").click();
  const row = page.locator(`[data-mobile-stream-switcher] [data-mobile-stream-id="${id}"]`);
  const name = await row.locator("strong").innerText();
  await row.click();
  await page.waitForFunction((name) => document.querySelector("[data-mobile-stream-name]")?.textContent === name, name);
}

async function chooseWorkspace(page, id) {
  const row = page.locator(`[data-workspace-select="${id}"]`);
  const name = await row.locator(".task-workspace-name").innerText();
  await row.locator("[data-mobile-workspace-select]").click();
  await page.waitForFunction((name) => document.querySelector("[data-mobile-workspace-name]")?.textContent === name, name);
}

test("Mobile Workspace drawer contrast survives every shipped theme and background", async () => {
  const registry = loadThemeRegistry(fileURLToPath(assets));
  const baseline = process.env.HUB111_DRAWER_BASELINE === "1";
  const directory = new URL("../../WIP/mobile-drawer-pencil-captures/", import.meta.url);
  await mkdir(directory, { recursive: true });
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined, headless: true });
  const failures = [], measurements = [];
  try {
    for (const width of baseline ? [390] : [320, 360, 390, 430]) {
      const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true });
      const page = await context.newPage();
      const errors = await open(page, { themeRegistry: registry });
      await page.evaluate(() => {
        const drawer = document.querySelector("[data-mobile-workspace-drawer]");
        drawer.addEventListener("beforetoggle", (event) => {
          if (event.newState !== "open") return;
          window.drawerFrameColors = [];
          const record = () => window.drawerFrameColors.push({
            drawer: getComputedStyle(drawer).backgroundColor,
            rail: getComputedStyle(drawer.querySelector(".task-rail")).backgroundColor,
            text: getComputedStyle(drawer.querySelector(".task-workspace-name")).color,
            expectedText: getComputedStyle(document.documentElement).getPropertyValue("--mobile-navigation-text").trim(),
          });
          record(); requestAnimationFrame(() => { if (drawer.open) record(); });
        });
      });
      if (!baseline) await page.evaluate((tasks) => {
        AgentHub.setWorkspaces([{ id: "a", name: "AgentHub", settings: { catalogFolder: "РАБОТА" } },
          { id: "b", name: "Utilities", settings: { catalogFolder: "РАБОТА" } },
          { id: "c", name: "Workspace с очень длинным названием для проверки строки вне папки", settings: {} }]);
        AgentHub.setTasks([...tasks, { id: "c1", streamId: "c-stream", workspaceId: "c",
          workspaceName: "Workspace с очень длинным названием для проверки строки вне папки", streamName: "Long", provider: "codex", workspaceSettings: {} }]);
      }, tasks);
      const check = async (state, theme, background) => {
        const result = await drawerContrast(page);
        measurements.push({ ...result, width, theme, backgroundId: background, state });
        if (!result.modal || result.opaque !== 1 || result.scrimAlpha < 0.5 || result.overflow > 1) failures.push({ width, theme, background, state, result });
        for (const metric of result.results) if (metric.ratio < metric.minimum || metric.width === 0) {
          failures.push({ width, theme, backgroundId: background, state, ...metric });
        }
        if (!baseline) for (const row of result.geometry) {
          if (row.height < 44 || row.height > (row.folder ? 44 : 48) || !row.sameLine || !row.badgeClear || row.target?.some((value) => value < 44)
            || row.glyph?.some((value) => value < 20 || value > 22) || row.image !== "none") failures.push({ width, theme, backgroundId: background, state, geometry: row });
        }
      };
      for (const theme of registry.themes.filter((theme) => !baseline || theme.id === "orange")) {
        await page.locator("[data-theme-select]").evaluate((select, id) => { select.value = id; select.dispatchEvent(new Event("change", { bubbles: true })); }, theme.id);
        await page.waitForFunction((id) => document.documentElement.dataset.theme === id, theme.id);
        for (const background of theme.backgrounds) {
          await page.locator("[data-background-select]").evaluate((select, id) => { select.value = id; select.dispatchEvent(new Event("change", { bubbles: true })); }, background.id);
          await page.waitForFunction((id) => document.documentElement.dataset.background === id, background.id);
          await page.locator("[data-mobile-workspaces-open]").click();
          if (!baseline) {
            await page.waitForFunction(() => window.drawerFrameColors.length >= 2);
            const frames = await page.evaluate(() => ({ samples: window.drawerFrameColors, surface: document.documentElement.dataset.surface, innerWidth }));
            assert.equal(frames.samples.every((sample) => sample.drawer === sample.rail && sample.drawer === frames.samples[0].drawer), true, JSON.stringify({ theme: theme.id, width, frames }));
          }
          await check("default-selected", theme.id, background.id);
          if (!baseline && [320, 390].includes(width) && background.id === theme.id && ["orange", "orbit"].includes(theme.id)) {
            await page.screenshot({ path: fileURLToPath(new URL(`${theme.id}-density-${width}.png`, directory)) });
          }
          await page.locator("[data-task-filter]").focus();
          await check("search-focus", theme.id, background.id);
          await page.locator('[data-workspace-select="b"]').hover();
          await check("hover", theme.id, background.id);
          await page.keyboard.press("Tab");
          await page.locator('[data-workspace-select="a"] [data-mobile-workspace-edit]').focus();
          await check("keyboard-focus", theme.id, background.id);
          if (!baseline) {
            await page.locator('[data-mobile-folder-row] [data-mobile-folder-rename]').focus();
            await check("folder-keyboard-focus", theme.id, background.id);
            await editFromMenu(page,page.locator('[data-workspace-select="a"] [data-mobile-workspace-edit]'));
            await check("workspace-edit", theme.id, background.id);
            assert.equal(await page.locator("[data-mobile-workspace-drawer]").evaluate((d) => d.open), true);
            await page.keyboard.press("Escape");
            await page.waitForFunction(() => !document.querySelector("[data-workspace-card-modal]").open);
            await page.waitForFunction(() => document.activeElement?.matches('[data-workspace-select="a"] [data-mobile-workspace-edit]'));
            assert.equal(await page.locator('[data-workspace-select="a"] [data-mobile-workspace-edit]').evaluate((n) => document.activeElement === n), true);
            await editFromMenu(page,page.locator('[data-mobile-folder-row] [data-mobile-folder-rename]'),true);
            await check("folder-rename", theme.id, background.id);
            await page.evaluate(() => AgentHub.navigateBack());
            await page.waitForFunction(() => !document.querySelector("[data-folder-dialog=edit]")?.open && document.activeElement?.matches('[data-mobile-folder-rename]'));
            assert.equal(await page.locator("[data-mobile-workspace-drawer]").evaluate((d) => d.open), true);
            assert.equal(await page.locator('[data-mobile-folder-row] [data-mobile-folder-rename]').evaluate((n) => document.activeElement === n), true);
          }
          if (width === 390 && background.id === theme.id && ["orange", "orbit"].includes(theme.id)) {
            await page.screenshot({ path: fileURLToPath(new URL(`${theme.id}-${baseline ? "before" : "after"}-390.png`, directory)) });
          }
          await page.keyboard.press("Escape");
        }
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally { await browser.close(); }
  await writeFile(new URL(baseline ? "before-matrix.json" : "contrast-matrix.json", directory), JSON.stringify({ measurements, failures }, null, 2));
  assert.equal(failures.length, 0, JSON.stringify(failures.slice(0, 12)));
});

test("user corrections keep themed drawers, direct Stream creation and five mobile destinations", async () => {
  const registry = loadThemeRegistry(fileURLToPath(assets));
  const directory = new URL("../../WIP/mobile-user-corrective-captures/", import.meta.url);
  await mkdir(directory, { recursive: true });
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined, headless: true });
  const measurements = [];
  try {
    for (const width of [320, 390, 430]) for (const theme of ["nebula", "orange"]) {
      const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true });
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      const errors = await open(page, { themeRegistry: registry });
      // Real browser env(safe-area-inset-*) values, not replacement CSS rules.
      const session = await context.newCDPSession(page);
      await session.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 20, bottom: 34, left: 0, right: 0 } });
      await page.locator("[data-theme-select]").evaluate((select, id) => {
        select.value = id; select.dispatchEvent(new Event("change", { bubbles: true }));
      }, theme);
      const definition = registry.themes.find((entry) => entry.id === theme);
      const background = definition.backgrounds.find((entry) => entry.id === theme) ?? definition.backgrounds[0];
      await page.locator("[data-background-select]").evaluate((select, id) => {
        select.value = id; select.dispatchEvent(new Event("change", { bubbles: true }));
      }, background.id);
      await page.waitForFunction((theme) => document.documentElement.dataset.theme === theme, theme);
      const save = (state) => page.screenshot({ path: fileURLToPath(new URL(`${theme}-${state}-${width}.png`, directory)), animations: "disabled" });
      const geometry = await page.evaluate(() => {
        const nav = document.querySelector("[data-mobile-nav]").getBoundingClientRect();
        const probe = document.createElement("i"); probe.style.paddingBottom = "env(safe-area-inset-bottom)"; document.body.append(probe);
        const safe = parseFloat(getComputedStyle(probe).paddingBottom); probe.remove();
        return { safe, navBottom: nav.bottom, overflow: document.documentElement.scrollWidth - innerWidth,
          labels: [...document.querySelectorAll("[data-mobile-dialogs-tab] span")].map((n) => n.textContent),
          tabs: [...document.querySelectorAll("[data-mobile-dialogs-tab]")].map((n) => {
            const r = n.getBoundingClientRect(), label = n.querySelector("span");
            return { width: r.width, height: r.height, fits: label.scrollWidth <= r.width };
          }) };
      });
      assert.equal(geometry.safe, 34);
      assert.ok(geometry.navBottom <= 844);
      assert.ok(geometry.tabs.every((t) => t.width >= 44 && t.height >= 44 && t.fits));
      assert.ok(geometry.overflow <= 1);
      assert.deepEqual(geometry.labels, ["Чат", "Задачи", "Журнал", "Статистика", "Ещё"]);
      await save("list");
      await page.locator("[data-mobile-workspaces-open]").click();
      await page.locator("[data-task-filter]").focus();
      const contrast = await drawerContrast(page);
      for (const metric of contrast.results) assert.ok(metric.ratio >= metric.minimum, JSON.stringify({ width, theme, metric }));
      assert.equal(contrast.opaque, 1);
      assert.ok(contrast.overflow <= 1);
      const palette = await page.evaluate(() => {
        const root = document.documentElement, drawer = document.querySelector("[data-mobile-workspace-drawer]");
        const probe = document.createElement("i"); root.append(probe);
        probe.style.backgroundColor = "var(--bg)";
        const expected = getComputedStyle(probe).backgroundColor;
        probe.style.backgroundColor = "color-mix(in srgb, var(--bg) 65%, transparent)";
        const backdrop = getComputedStyle(probe).backgroundColor; probe.remove();
        return { expected, background: getComputedStyle(drawer).backgroundColor,
          backdrop, actualBackdrop: getComputedStyle(drawer, "::backdrop").backgroundColor };
      });
      assert.equal(palette.background, palette.expected);
      assert.equal(palette.actualBackdrop, palette.backdrop);
      measurements.push({ width, theme, geometry, palette, contrast });
      await save("drawer");
      await page.evaluate(() => history.back());
      await page.waitForFunction(() => !document.querySelector("[data-mobile-workspace-drawer]").open);
      await page.waitForFunction(() => document.activeElement?.matches("[data-mobile-workspaces-open]"));
      await chooseStream(page, "s1");
      const create = page.locator("[data-mobile-chat-stream-create]");
      assert.equal(await create.isVisible(), true);
      assert.equal(await create.getAttribute("aria-label"), "Новый поток");
      assert.equal(await create.evaluate((n) => {
        const r = n.getBoundingClientRect(), switcher = document.querySelector("[data-mobile-stream-switch]").getBoundingClientRect();
        const actions = document.querySelector(".chat-overlay-actions").getBoundingClientRect();
        return r.width >= 44 && r.height >= 44 && r.right <= innerWidth && switcher.right <= r.left && Math.abs(r.top - actions.top) <= 1 && r.right <= actions.left;
      }), true);
      await page.locator("[data-composer-input]").fill("Сохранённый черновик");
      await create.click();
      await page.getByRole("dialog", { name: "Новый поток" }).getByRole("button", { name: "Отмена", exact: true }).click();
      assert.equal(await page.evaluate(() => window.testIntents.some((i) => i.type === "stream:create-card")), false);
      assert.equal(await page.locator("[data-mobile-stream-switcher]").evaluate((d) => d.open), false);
      await page.locator("[data-mobile-stream-switch]").click();
      await page.evaluate(() => history.back());
      await page.waitForFunction(() => !document.querySelector("[data-mobile-stream-switcher]").open);
      await page.waitForFunction(() => document.activeElement?.matches("[data-mobile-stream-switch]"));
      assert.equal(await page.locator("[data-composer-input]").inputValue(), "Сохранённый черновик");
      await save("stream");
      await page.locator('[data-mobile-dialogs-tab="statistics"]').click();
      assert.equal(await page.locator("html").getAttribute("data-view"), "statistics");
      assert.equal(await page.locator('[data-mobile-dialogs-tab="statistics"]').getAttribute("aria-pressed"), "true");
      assert.equal(await page.locator('[data-mobile-dialogs-tab="more"]').getAttribute("aria-pressed"), "false");
      await page.locator('[data-mobile-dialogs-tab="more"]').click();
      assert.deepEqual(await page.locator(".mobile-more-entry span").allTextContents(), ["Оформление", "Сервер", "Управление контекстом", "Настройки AgentHub"]);
      if (width === 390) await save("more");
      await page.evaluate(() => history.back());
      await page.waitForFunction(() => !document.querySelector("[data-mobile-more-sheet]").open);
      assert.equal(await page.locator("html").getAttribute("data-view"), "statistics");
      await page.evaluate(() => history.back());
      await page.waitForFunction(() => document.documentElement.dataset.view === "chat" && document.documentElement.hasAttribute("data-mobile-conversation"));
      assert.deepEqual(errors, []);
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
    await writeFile(new URL("measurements.json", directory), JSON.stringify(measurements, null, 2));
  } finally { await browser.close(); }
});

test("Mobile dialogs scope, modal navigation, Back, drafts and responsive parity", async () => {
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined, headless: true });
  await mkdir(captures, { recursive: true });
  try {
    for (const width of [320, 360, 390, 430]) {
      const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true });
      const page = await context.newPage();
      const errors = await open(page);
      assert.equal(await page.locator("html").getAttribute("data-mobile-dialogs-enabled"), "");
      assert.equal(await page.locator("[data-mobile-dialogs], [data-mobile-conversation-back]").count(), 0);
      assert.equal(await page.locator('[data-mobile-stream-list] [data-mobile-stream-id="s3"]').count(), 0);
      await page.screenshot({ path: path.join(captures.pathname.replace(/^\/(?:([A-Z]:))/u, "$1"), `list-${width}.png`) });
      await page.locator("[data-mobile-workspaces-open]").click();
      assert.equal(await page.locator("[data-mobile-workspace-drawer]").evaluate((d) => d.open), true);
      assert.equal(await page.locator('[data-mobile-workspace-action="workspace-new"]').isVisible(), true);
      if (width === 390) await page.screenshot({ path: new URL("drawer-390.png", captures).pathname.replace(/^\/(?:([A-Z]:))/u, "$1") });
      await chooseWorkspace(page, "b");
      assert.equal(await page.locator('[data-mobile-stream-list] [data-mobile-stream-id="s1"]').count(), 0);
      assert.equal(await page.locator('[data-mobile-stream-list] [data-mobile-stream-id="s3"]').count(), 1);
      await page.locator("[data-mobile-workspaces-open]").click();
      await chooseWorkspace(page, "a");
      await chooseStream(page, "s1");
      assert.equal(await page.locator("html").getAttribute("data-mobile-conversation"), "");
      assert.equal(await page.locator("[data-stream-tabs]").isVisible(), false);
      assert.equal(await page.locator("[data-composer-input]").isVisible(), true);
      assert.equal(await page.locator("[data-context-usage]").isVisible(), true);
      await page.locator("[data-context-usage]").click();
      assert.equal(await page.locator("[data-context-usage-modal]").evaluate((node) => node.matches(":modal") && node.scrollWidth <= node.clientWidth), true);
      await page.keyboard.press("Escape");
      assert.equal(await page.locator("[data-context-usage]").getAttribute("aria-expanded"), "false");
      assert.equal(await page.locator("[data-context-usage]").evaluate((node) => document.activeElement === node), true);
      assert.equal(await page.locator('[data-composer-quick-messages]').isVisible(), true);
      await page.locator("[data-composer-input]").fill("Черновик сохраняется");
      if (width === 390) await page.screenshot({ path: new URL("stream-390.png", captures).pathname.replace(/^\/(?:([A-Z]:))/u, "$1") });
      await page.locator("[data-mobile-stream-switch]").click();
      assert.equal(await page.locator('[data-mobile-stream-switcher] [data-mobile-stream-id="s3"]').count(), 0);
      await page.evaluate(() => history.back());
      await page.waitForFunction(() => !document.querySelector("[data-mobile-stream-switcher]").open);
      assert.equal(await page.locator("html").getAttribute("data-mobile-conversation"), "");
      await page.locator("[data-mobile-workspaces-open]").click();
      await page.keyboard.press("Escape");
      await chooseStream(page, "s1");
      assert.equal(await page.locator("[data-composer-input]").inputValue(), "Черновик сохраняется");
      await page.locator('[data-mobile-dialogs-tab="more"]').click();
      assert.deepEqual(await page.locator(".mobile-more-entry span").allTextContents(), ["Оформление", "Сервер", "Управление контекстом", "Настройки AgentHub"]);
      if (width === 390) await page.screenshot({ path: new URL("more-390.png", captures).pathname.replace(/^\/(?:([A-Z]:))/u, "$1") });
      await page.evaluate(() => history.back());
      await page.waitForFunction(() => !document.querySelector("[data-mobile-more-sheet]").open);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.locator("[data-dialog-settings-toggle]").click();
      assert.equal(await page.locator("[data-dialog-settings]").evaluate((d) => d.open), true);
      await page.evaluate(() => AgentHub.navigateBack());
      await page.waitForFunction(() => !document.querySelector("[data-dialog-settings]").open);
      assert.equal(await page.locator("html").getAttribute("data-mobile-conversation"), "");
      await page.locator("[data-context-usage]").click();
      await page.evaluate(() => AgentHub.navigateBack());
      assert.equal(await page.locator("[data-context-usage-modal]").evaluate((d) => d.open), false);
      await page.evaluate(() => AgentHub.navigateBack());
      assert.equal(await page.locator("html").getAttribute("data-mobile-conversation"), "");
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally { await browser.close(); }
});

test("Workspace archive is the last row on desktop and in the mobile drawer", async () => {
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined, headless: true });
  try {
    for (const mobile of [false, true]) {
      const context = await browser.newContext({
        viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
        isMobile: mobile, hasTouch: mobile,
      });
      const page = await context.newPage();
      const errors = await open(page);
      const drawer = page.locator("[data-mobile-workspace-drawer]");
      const openList = async () => {
        if (mobile && !await drawer.isVisible()) await page.locator("[data-mobile-workspaces-open]").click();
      };
      await openList();
      const list = page.locator("[data-task-list]");
      const archive = page.getByRole("button", { name: "Архив", exact: true });
      const dialog = page.getByRole("dialog", { name: "Архив Workspace" });
      const filter = page.locator("[data-task-filter]");
      const setFilter = value => mobile ? filter.fill(value) : filter.evaluate((input, value) => {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }, value);
      const assertLast = async () => {
        assert.equal(await archive.count(), 1);
        assert.equal(await archive.isVisible(), true);
        assert.equal(await list.locator(":scope > li:last-child").getByRole("button", { name: "Архив", exact: true }).count(), 1);
      };
      const setOrder = (order) => page.evaluate((ids) => {
        AgentHub.setWorkspaces([{ id: "a", name: "Alpha", streams: [] }, { id: "b", name: "Beta", streams: [] }]);
        AgentHub.setTasks(ids.map((id, i) => {
          const activity = new Date(Date.UTC(2026, 0, ids.length - i)).toISOString();
          return {
            id: id + "1", workspaceId: id, workspaceName: id === "a" ? "Alpha" : "Beta", streamId: "s-" + id,
            title: id === "a" ? "Alpha" : "Beta", provider: "codex", selected: id === "a", running: true,
            startedAt: activity, lastActivity: activity,
          };
        }));
      }, order);
      await assertLast();
      for (const order of [["a", "b"], ["b", "a"]]) {
        await setOrder(order);
        assert.deepEqual(await list.locator(":scope > [data-workspace-select]").evaluateAll(rows => (
          rows.map(row => row.dataset.workspaceSelect)
        )), order);
        await assertLast();
      }
      if (process.env.HUB618_CAPTURES) {
        await mkdir(process.env.HUB618_CAPTURES, { recursive: true });
        await page.screenshot({ path: path.join(process.env.HUB618_CAPTURES, mobile ? "archive-mobile.png" : "archive-desktop.png") });
      }

      assert.equal(await filter.isVisible(), mobile);
      await setFilter("Alpha");
      assert.equal(await list.locator("[data-workspace-select]").count(), 1);
      await assertLast();
      await setFilter("No matching workspace");
      assert.equal(await list.locator(":scope > li").count(), 1);
      if (mobile) await filter.press("Tab");
      else await archive.focus();
      assert.equal(await archive.evaluate(button => button === document.activeElement), true);
      await page.keyboard.press("Enter");
      assert.equal(await dialog.isVisible(), true);
      assert.equal(await dialog.getByText("Архив пуст.", { exact: true }).isVisible(), true);
      assert.equal(await page.locator("[data-workspace-card-modal]").isVisible(), false);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      if (!mobile) assert.equal(await archive.evaluate(button => button === document.activeElement), true);

      await openList();
      await setFilter("");
      await page.evaluate(() => {
        AgentHub.setWorkspaces([], [], { version: 1, revision: "archive-fixture-empty", folders: [] });
        AgentHub.setTasks([]);
        AgentHub.setArchivedWorkspaces([{ id: "archive-a", name: "Archived Alpha", kind: "user", streams: [] }]);
      });
      assert.equal(await list.locator(":scope > li").count(), 1);
      await assertLast();
      if (mobile) await archive.tap(); else await archive.click();
      await dialog.getByRole("button", { name: "Восстановить", exact: true }).click();
      assert.equal(await page.evaluate(() => window.testIntents.filter(item => item.type === "workspace:restore").at(-1)?.workspaceId),
        "archive-a");
      assert.equal(await dialog.getByRole("button", { name: "Удалить окончательно", exact: true }).isVisible(), true);
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally { await browser.close(); }
});

test("mobile parity paths expose Workspace/archive, Stream actions and readable core glyphs", async () => {
  await mkdir(captures, { recursive: true });
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined, headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const save = async (name) => page.screenshot({ path: new URL(name, captures).pathname.replace(/^\/(?:([A-Z]:))/u, "$1") });
  try {
    const errors = await open(page);
    await page.evaluate(() => AgentHub.setArchivedWorkspaces([
      { id: "archived", name: "Архивный Workspace", kind: "user", streams: [] },
    ]));
    await page.locator("[data-mobile-workspaces-open]").click();
    assert.equal(await page.locator("[data-workspace-archive-count]").innerText(), "1");
    await save("drawer-parity-390.png");
    await editFromMenu(page,page.locator('[data-workspace-select="a"] [data-mobile-workspace-edit]'));
    await save("workspace-edit-390.png");
    assert.equal(await page.locator("[data-workspace-card-modal]").evaluate((d) => d.open), true);
    await page.evaluate(() => AgentHub.navigateBack());
    await page.waitForFunction(() => !document.querySelector("[data-workspace-card-modal]").open && document.activeElement?.matches('[data-mobile-workspace-edit]'));
    assert.equal(await page.locator('[data-workspace-select="a"] [data-mobile-workspace-edit]').evaluate((node) => document.activeElement === node), true);
    await editFromMenu(page,page.locator('[data-mobile-folder-row] [data-mobile-folder-rename]'),true);
    await save("folder-rename-390.png");
    await page.evaluate(() => AgentHub.navigateBack());
    await page.waitForFunction(() => !document.querySelector("[data-folder-dialog=edit]")?.open && document.activeElement?.matches('[data-mobile-folder-rename]'));
    assert.equal(await page.locator('[data-mobile-folder-row] [data-mobile-folder-rename]').evaluate((node) => document.activeElement === node), true);
    await editFromMenu(page,page.locator('[data-mobile-folder-row] [data-mobile-folder-rename]'),true);
    assert.equal(await page.locator("[data-folder-dialog=edit]").isVisible(), true);
    await page.evaluate(() => AgentHub.navigateBack());
    await page.waitForFunction(() => !document.querySelector("[data-folder-dialog=edit]")?.open && document.activeElement?.matches('[data-mobile-folder-rename]'));
    assert.equal(await page.locator('[data-mobile-folder-row] [data-mobile-folder-rename]').evaluate((node) => document.activeElement === node), true);
    await page.getByRole("button", { name: "Архив", exact: true }).click();
    assert.equal(await page.getByRole("button", { name: "Восстановить", exact: true }).isVisible(), true);
    assert.equal(await page.getByRole("button", { name: "Удалить окончательно", exact: true }).isVisible(), true);
    await save("archive-390.png");
    await page.evaluate(() => AgentHub.navigateBack());
    await chooseStream(page, "s1");
    await page.locator("[data-mobile-stream-switch]").click();
    await save("switcher-390.png");
    await page.evaluate(() => AgentHub.navigateBack());
    await page.locator("[data-dialog-settings-toggle]").click();
    for (const selector of ["[data-stream-card-pin]", "[data-stream-card-workspace]",
      "[data-stream-card-rotate]", "[data-stream-card-continue-provider]", "[data-stream-card-move]", "[data-stream-card-archive]"]) {
      assert.equal(await page.locator(selector).isVisible(), true, selector);
    }
    await save("stream-actions-390.png");
    await page.evaluate(() => AgentHub.navigateBack());
    await page.locator("[data-context-usage]").click();
    const contextLayout = await page.locator("[data-context-usage-modal]").evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const header = node.querySelector("header").getBoundingClientRect();
      const section = node.querySelector("section").getBoundingClientRect();
      const footer = node.querySelector("footer").getBoundingClientRect();
      return { modal: node.matches(":modal"), opaque: getComputedStyle(node).backgroundColor,
        withinViewport: rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth,
        ordered: header.bottom <= section.top && section.bottom <= footer.top,
        action: node.querySelector("[data-context-usage-compact]").textContent,
        footerTargets: [...node.querySelectorAll("footer button")].map((b) => b.getBoundingClientRect().height) };
    });
    assert.equal(contextLayout.modal, true);
    assert.equal(contextLayout.ordered, true, JSON.stringify(contextLayout));
    assert.equal(contextLayout.withinViewport, true);
    assert.match(contextLayout.opaque, /^rgb\(/u);
    assert.equal(contextLayout.action, "Свернуть контекст");
    assert.ok(contextLayout.footerTargets.every((height) => height >= 44));
    await save("context-390.png");
    await page.evaluate(() => AgentHub.navigateBack());
    assert.equal(await page.locator('[data-message-pin]').count(), 2);
    assert.equal(await page.locator('[data-message-edit]').isVisible(), true);
    assert.equal(await page.locator('[data-message-repeat]').isVisible(), true);
    await save("message-actions-390.png");
    const metrics = await page.evaluate(() => {
      const selected = ["[data-chat-stop]", "[data-context-usage]",
        "[data-mobile-workspaces-open]", "[data-mobile-stream-switch]", ".composer-slash", ".composer-attach"];
      return selected.map((selector) => {
        const node = document.querySelector(selector);
        const rect = node.getBoundingClientRect();
        const svg = node.querySelector("svg");
        return { selector, width: rect.width, height: rect.height,
          color: getComputedStyle(node).color, background: getComputedStyle(node).backgroundColor,
          glyph: svg?.getAttribute("data-phosphor-icon"), glyphWidth: svg?.getBoundingClientRect().width };
      });
    });
    for (const metric of metrics) {
      assert.ok(metric.width >= 44 && metric.height >= 44, JSON.stringify(metric));
    }
    assert.equal(await page.locator("[data-composer-send]").isVisible(), false);
    assert.ok(metrics.find((m) => m.selector === "[data-chat-stop]").glyphWidth >= 22);
    const contrast = await page.evaluate(() => {
      const rgb = (value) => value.match(/[\d.]+/gu).map(Number);
      const luminance = (channels) => channels.slice(0, 3).map((c) => c / 255)
        .map((c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
        .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
      const background = rgb(getComputedStyle(document.querySelector(".chat")).backgroundColor);
      return [".mobile-dialogs-nav [aria-pressed='false']", ".stream-chat-meta", ".msg-actions button"]
        .map((selector) => {
          const color = rgb(getComputedStyle(document.querySelector(selector)).color);
          const foreground = color.slice(0, 3).map((c, i) => c * (color[3] ?? 1) + background[i] * (1 - (color[3] ?? 1)));
          const a = luminance(foreground), b = luminance(background);
          return { selector, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) };
        });
    });
    for (const result of contrast) assert.ok(result.ratio >= 4.5, JSON.stringify(result));
    await page.evaluate(() => AgentHub.patchTask("a1", { running: false }));
    assert.equal(await page.locator("[data-composer-send]").isVisible(), true);
    assert.equal(await page.locator(".composer-primary-actions [data-chat-stop]").isVisible(), false);
    await page.locator("[data-composer-input]").fill("Готовый prompt");
    await save("composer-enabled-390.png");
    await page.locator("[data-composer-input]").fill("");
    assert.equal(await page.locator("[data-composer-send]").isDisabled(), true);
    await save("composer-disabled-390.png");
    assert.deepEqual(errors, []);
  } finally { await context.close(); await browser.close(); }
});

test("drawer action controls preserve edit, rename, focus and disclosure through the shared menu", async () => {
  const registry = loadThemeRegistry(fileURLToPath(assets));
  const directory = new URL("../../WIP/mobile-drawer-pencil-captures/", import.meta.url);
  await mkdir(directory, { recursive: true });
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined, headless: true });
  try {
    for (const width of [320, 360, 390, 430]) for (const theme of ["orange", "orbit"]) {
      const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true,
        colorScheme: theme === "orange" ? "light" : "dark" });
      const page = await context.newPage();
      const errors = await open(page, { themeRegistry: registry });
      await page.locator("[data-theme-select]").evaluate((select, id) => { select.value = id; select.dispatchEvent(new Event("change", { bubbles: true })); }, theme);
      await page.evaluate(() => {
        window.drawerClosedCount = 0;
        document.querySelector("[data-mobile-workspace-drawer]").addEventListener("close", () => window.drawerClosedCount++);
      });
      const save = async (state) => {
        if ([320, 390].includes(width)) await page.screenshot({ path: fileURLToPath(new URL(`${theme}-${state}-${width}.png`, directory)) });
      };
      const drawer = page.locator("[data-mobile-workspace-drawer]");
      const workspaceModal = page.locator("[data-workspace-card-modal]");
      const renameModal = page.locator("[data-folder-dialog=edit]");
      const workspaceOpener = page.locator('[data-workspace-select="b"] [data-mobile-workspace-edit]');
      const folderOpener = page.locator('[data-mobile-folder-rename]');
      const settledFocus = async (selector) => page.waitForFunction((selector) => document.activeElement?.matches(selector)
        && !document.querySelector("[data-workspace-card-modal]").open && !document.querySelector("[data-folder-dialog=edit]")?.open, selector, { timeout: 5000 })
        .catch(async (error) => { throw new Error(JSON.stringify(await page.evaluate(() => ({ focus: document.activeElement?.outerHTML,
          folders: [...document.querySelectorAll('[data-workspace-folder-kind="folder"]')].map((n) => ({ id: n.dataset.workspaceFolderName,
            label: n.querySelector('[data-mobile-folder-rename]')?.getAttribute('aria-label') })) }))), { cause: error }); });
      await page.locator("[data-mobile-workspaces-open]").click();
      await save("default");
      assert.equal(await page.locator("[data-mobile-drawer-menu], [data-mobile-workspace-menu], [data-mobile-folder-menu]").count(), 0);
      for (const [opener, name] of [[workspaceOpener, "Действия с Workspace «Utilities»"], [folderOpener, "Действия с папкой «РАБОТА»"]]) {
        assert.equal(await opener.getAttribute("aria-label"), name);
        assert.equal(await opener.getAttribute("title"), name);
        assert.equal(await opener.getAttribute("aria-haspopup"), "menu");
        assert.deepEqual(await opener.evaluate((n) => ({ glyph: n.querySelector("svg").dataset.phosphorIcon,
          target: [n.getBoundingClientRect().width, n.getBoundingClientRect().height],
          size: [n.querySelector("svg").getBoundingClientRect().width, n.querySelector("svg").getBoundingClientRect().height],
          nested: !!n.parentElement.closest("button, summary") })), { glyph: "pencil-simple", target: [44, 44], size: [22, 22], nested: false });
        assert.deepEqual(await opener.evaluate((n) => {
          const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
          n.dispatchEvent(menu);
          const key = new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true });
          n.dispatchEvent(key);
          return { contextPrevented: menu.defaultPrevented, keyPrevented: key.defaultPrevented,
            customMenu: !!document.querySelector('.workspace-context-menu:not([hidden])') };
        }), { contextPrevented: false, keyPrevented: true, customMenu: true });
        await page.keyboard.press("Escape");
      }
      assert.equal(await workspaceOpener.evaluate((n) => n.parentElement.querySelector("[data-mobile-workspace-select]")?.parentElement === n.parentElement
        && n.parentElement.getAttribute("role") !== "button"), true);
      await workspaceOpener.focus(); await page.keyboard.press("Tab"); await workspaceOpener.focus();
      await save("workspace-keyboard-focus");
      await page.keyboard.press("Enter");
      await page.getByRole("menuitem",{name:"Редактировать…",exact:true}).click();
      assert.equal(await workspaceModal.evaluate((d) => d.matches(":modal")), true);
      assert.equal(await page.locator("[data-workspace-card-name]").inputValue(), "Utilities");
      assert.equal(await drawer.evaluate((d) => d.open), true);
      assert.equal(await page.locator('[data-workspace-select="a"] [data-mobile-workspace-select]').getAttribute("aria-pressed"), "true");
      await save("workspace-edit");
      await page.evaluate(() => history.back());
      await settledFocus('[data-workspace-select="b"] [data-mobile-workspace-edit]');
      assert.equal(await page.evaluate(() => window.drawerClosedCount), 0);
      await editFromMenu(page,workspaceOpener);
      await page.locator("[data-workspace-card-cancel]").click();
      await settledFocus('[data-workspace-select="b"] [data-mobile-workspace-edit]');
      await workspaceOpener.focus(); await page.keyboard.press("Space");
      await page.getByRole("menuitem",{name:"Редактировать…",exact:true}).click();
      assert.equal(await workspaceModal.evaluate((d) => d.open), true);
      await page.keyboard.press("Escape");
      await settledFocus('[data-workspace-select="b"] [data-mobile-workspace-edit]');

      // The pencil is outside summary, stays visible when collapsed and cannot toggle it.
      const folder = page.locator('[data-workspace-folder-kind="folder"] details');
      await folder.locator("summary").click();
      assert.equal(await folder.evaluate((d) => d.open), false);
      assert.equal(await folderOpener.isVisible(), true);
      await folderOpener.focus(); await page.keyboard.press("Tab"); await folderOpener.focus();
      await save("folder-keyboard-focus");
      await page.keyboard.press("Space");
      await page.getByRole("menuitem",{name:"Редактировать папку…",exact:true}).click();
      assert.equal(await renameModal.evaluate((d) => d.matches(":modal")), true);
      assert.equal(await folder.evaluate((d) => d.open), false);
      assert.equal(await page.locator("[data-folder-edit-name]").inputValue(), "РАБОТА");
      assert.equal(await drawer.evaluate((d) => d.open), true);
      assert.equal(await renameModal.evaluate((d) => {
        const box = d.getBoundingClientRect(), style = getComputedStyle(d), reference = getComputedStyle(document.querySelector("[data-workspace-card-modal]"));
        return box.left >= 16 && innerWidth - box.right >= 16 && box.width <= innerWidth - 32
          && ["maxWidth","maxHeight","borderTopWidth","borderRadius","backgroundColor"].every(key => style[key] === reference[key])
          && !d.querySelector(".text-dialog") && d.querySelectorAll(".workspace-card-fields label").length === 2
          && [...d.querySelectorAll("input, textarea, button")].filter((n) => n.getClientRects().length).every((n) => n.getBoundingClientRect().height >= 44);
      }), true);
      await save("folder-rename");
      for (let index = 0; index < 5; index++) {
        await page.keyboard.press(index % 2 ? "Shift+Tab" : "Tab");
        assert.equal(await renameModal.evaluate((d) => d.contains(document.activeElement)), true);
      }
      await page.keyboard.press("Escape");
      await settledFocus("[data-mobile-folder-rename]");
      await folderOpener.focus(); await page.keyboard.press("Enter");
      await page.getByRole("menuitem",{name:"Редактировать папку…",exact:true}).click();
      await page.locator("[data-folder-dialog=edit] .board-task-quiet").click();
      await settledFocus("[data-mobile-folder-rename]");
      await editFromMenu(page,folderOpener,true);
      await page.evaluate(() => AgentHub.navigateBack());
      await settledFocus("[data-mobile-folder-rename]");
      await editFromMenu(page,folderOpener,true);
      await page.mouse.click(4, 100);
      await settledFocus("[data-mobile-folder-rename]");
      assert.equal(await drawer.evaluate((d) => d.open), true);
      assert.equal(await page.evaluate(() => window.drawerClosedCount), 0);
      await folder.locator("summary").click();

      // Existing mutation owner still addresses the explicit row, not selection A.
      await editFromMenu(page,workspaceOpener);
      await page.locator("[data-workspace-card-name]").fill("Utilities renamed");
      await page.locator("[data-workspace-card-form]").evaluate((form) => form.requestSubmit());
      await settledFocus('[data-workspace-select="b"] [data-mobile-workspace-edit]');
      assert.equal(await page.evaluate(() => window.testIntents.find((i) => i.type === "workspace:update")?.workspaceId), "b");
      await editFromMenu(page,folderOpener,true);
      await page.locator("[data-folder-edit-name]").fill("ДРУГАЯ");
      await page.locator("[data-folder-dialog=edit] form").evaluate((form) => form.requestSubmit());
      await settledFocus("[data-mobile-folder-rename]");
      assert.equal(await page.evaluate(() => AgentHub.workspaceFolders.folder("ДРУГАЯ")?.name), "ДРУГАЯ");

      await editFromMenu(page,folderOpener,true);
      await page.evaluate((tasks) => {
        AgentHub.setWorkspaces([{ id: "a", name: "AgentHub", settings: { catalogFolder: "НОВАЯ" } },
          { id: "b", name: "Utilities", settings: { catalogFolder: "НОВАЯ" } }]);
        AgentHub.setTasks(tasks.map((task) => ({ ...task, workspaceSettings: { catalogFolder: "НОВАЯ" } })));
        const folder=AgentHub.workspaceFolders.folders()[0];
        AgentHub.setWorkspaces([{id:"a",name:"AgentHub",settings:{catalogFolder:"НОВАЯ"}},
          {id:"b",name:"Utilities",settings:{catalogFolder:"НОВАЯ"}}],[],
          {version:1,revision:"remote-rename",folders:[{...folder,name:"НОВАЯ",revision:folder.revision+1}]});
      }, tasks);
      await page.keyboard.press("Escape");
      await settledFocus('[data-mobile-folder-rename][aria-label="Действия с папкой «НОВАЯ»"]');
      await editFromMenu(page,workspaceOpener);
      await page.evaluate((tasks) => {
        AgentHub.setWorkspaces([{ id: "a", name: "AgentHub", settings: { catalogFolder: "РАБОТА" } }]);
        AgentHub.setTasks(tasks.filter((task) => task.workspaceId === "a"));
      }, tasks);
      await page.keyboard.press("Escape");
      await settledFocus('[data-workspace-select="a"] [data-mobile-workspace-edit]');
      await page.evaluate(() => AgentHub.navigateBack());
      await page.waitForFunction(() => !document.querySelector("[data-mobile-workspace-drawer]").open && window.drawerClosedCount === 1);
      if (width === 430 && theme === "orbit") {
        await page.setViewportSize({ width: 1280, height: 844 });
        await page.waitForFunction(() => !document.documentElement.hasAttribute("data-mobile-dialogs-enabled"));
        assert.equal(await page.locator("[data-mobile-workspace-select], [data-mobile-workspace-edit], [data-mobile-folder-row], [data-mobile-folder-rename]").count(), 0);
        assert.equal(await page.locator('[data-workspace-select="a"]').getAttribute("role"), "button");
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally { await browser.close(); }
});

test("mobile initial loading and failed-load retry keep explicit states", async () => {
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined, headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  try {
    const errors = await open(page, { seed: false });
    assert.equal(await page.locator("[data-mobile-conversation-empty]").getAttribute("aria-busy"), "true");
    await page.screenshot({ path: new URL("loading-390.png", captures).pathname.replace(/^\/(?:([A-Z]:))/u, "$1") });
    await page.evaluate(() => {
      window.testIntents = [];
      document.addEventListener("agenthub:intent", (event) => window.testIntents.push(event.detail));
      AgentHub.setConnection("offline");
    });
    assert.match(await page.locator("[data-mobile-conversation-empty]").innerText(), /Не удалось загрузить/u);
    for (const selector of ["[data-stream-chat-header]", "[data-mobile-workspace-label]", "[data-mobile-workspaces-open]"]) {
      assert.equal(await page.locator(selector).isVisible(), true, selector);
    }
    await page.getByRole("button", { name: "Повторить подключение" }).click();
    assert.equal(await page.evaluate(() => window.testIntents.at(-1).type), "connection:retry");
    await page.screenshot({ path: new URL("loading-error-390.png", captures).pathname.replace(/^\/(?:([A-Z]:))/u, "$1") });
    assert.deepEqual(errors, []);
  } finally { await context.close(); await browser.close(); }
});

test("real hub-client previews, creates in the chosen Workspace and restores an empty scope after reload", async () => {
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined, headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const commands = [];
  const snapshot = {
    apiVersion: 3, version: "mobile-transport-1", server: { status: "online" },
    tasks: tasks.map((task) => ({ ...task, threadId: `thread-${task.streamId}`, lastAnswerAt: task.lastActivity })),
    workspaces: [
      { id: "a", name: "AgentHub", streams: [
        { id: "s1", name: "Дизайн", threads: [{ provider: "codex", threadId: "thread-s1" }] },
        { id: "s2", name: "Диалоги", threads: [{ provider: "codex", threadId: "thread-s2" }] },
      ] },
      { id: "b", name: "Utilities", streams: [
        { id: "s3", name: "Sync", threads: [{ provider: "claude", threadId: "thread-s3" }] },
      ] },
      { id: "empty", name: "Пустой Workspace", streams: [] },
    ],
    archivedWorkspaces: [], boardTasks: [], deferredInputs: [], messageReceipts: [], pendingApprovals: [],
    selected: { streamId: "s1", provider: "codex", threadId: "thread-s1" },
    settings: { provider: "codex", model: "gpt-5.6-sol", modelOptionsByProvider: {}, models: [],
      reasoningOptions: [], reasoningOptionsByProvider: {}, modeOptions: [],
      quickMessages: { global: [], streams: {}, workspaces: {} } },
  };
  try {
    const errors = await open(page, { transport: {
      snapshot: () => snapshot,
      control: async (request) => {
        commands.push(request);
        if (request.action === "create-stream") {
          snapshot.workspaces[0].streams.push({ id: "s-new", name: "Новый Stream", threads: [] });
          snapshot.version = "mobile-transport-2";
          return { ok: true, result: { ...snapshot, createdStream: { id: "s-new" } } };
        }
        return { ok: true, result: snapshot };
      },
    } });
    await page.waitForFunction(() => document.querySelector('[data-mobile-stream-id="s1"]'));
    assert.equal(await page.locator("[data-composer-input]").isVisible(), true);
    await page.locator("[data-mobile-chat-stream-create]").click();
    await page.waitForFunction(() => document.querySelector("[data-dialog-settings]").open);
    assert.equal(commands.filter((request) => request.action === "create-stream").length, 0);
    await page.evaluate(() => AgentHub.navigateBack());
    await page.getByRole("dialog", { name: "Сохранить новый поток?" })
      .getByRole("button", { name: "Сохранить", exact: true }).click();
    await page.locator("[data-dialog-settings]").waitFor({ state: "hidden" });
    assert.equal(commands.filter((request) => request.action === "create-stream").length, 1);
    assert.equal(commands.find((request) => request.action === "create-stream").params.workspaceId, "a");
    assert.equal(await page.locator("html").getAttribute("data-mobile-conversation"), "");
    await page.evaluate(() => AgentHub.navigateBack());
    await page.locator("[data-mobile-workspaces-open]").click();
      await page.keyboard.press("Escape");
    await page.locator("[data-mobile-workspaces-open]").click();
    await chooseWorkspace(page, "empty");
    await page.reload();
    await page.waitForFunction(() => document.querySelector("[data-mobile-workspace-name]")?.textContent === "Пустой Workspace");
    assert.equal(await page.locator('[data-mobile-stream-list] [data-mobile-stream-id]').count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); await browser.close(); }
});

test("Desktop and wide VS Code host retain existing navigation and composer", async () => {
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined, headless: true });
  try {
    for (const [width, vscode] of [[1280, false], [1000, true]]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();
      const errors = await open(page, { vscode });
      assert.equal(await page.locator("html").getAttribute("data-mobile-dialogs-enabled"), null);
      assert.equal(await page.locator("[data-task-rail]").evaluate((rail) => rail.parentElement.matches("[data-workspace]")), true);
      assert.equal(await page.locator("[data-mobile-dialogs-nav]").isVisible(), false);
      assert.equal(await page.locator("[data-mobile-stream-switch]").isVisible(), false);
      assert.equal(await page.locator("[data-mobile-conversation-back]").count(), 0);
      assert.equal(await page.locator("[data-mobile-chat-stream-create]").isVisible(), false);
      assert.equal(await page.locator("[data-mobile-workspace-edit], [data-mobile-folder-rename], [data-mobile-folder-row]").count(), 0);
      assert.equal(await page.locator('[data-workspace-select="a"]').evaluate((row) => {
        const event = new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true });
        row.dispatchEvent(event); return event.defaultPrevented;
      }), true);
      await page.getByRole("menuitem", { name: "Редактировать…", exact: true }).click();
      assert.equal(await page.locator("[data-workspace-card-name]").inputValue(), "AgentHub");
      await page.keyboard.press("Escape");
      assert.equal(await page.locator('[data-workspace-folder-kind="folder"] summary').evaluate((summary) => {
        const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 100 });
        summary.dispatchEvent(event); return event.defaultPrevented;
      }), true);
      await page.getByRole("menuitem", { name: "Редактировать папку…", exact: true }).click();
      assert.equal(await page.locator("[data-folder-edit-name]").inputValue(), "РАБОТА");
      await page.locator("[data-folder-dialog=edit] .board-task-quiet").click();
      await page.evaluate(() => AgentHub.showSelectedTask());
      assert.equal(await page.locator("[data-composer-input]").isVisible(), true);
      await page.screenshot({ path: new URL(`host-${vscode ? "webview" : "web"}-${width}.png`, captures).pathname.replace(/^\/(?:([A-Z]:))/u, "$1") });
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally { await browser.close(); }
});

test("Mobile empty scope, long names, offline retry, focus containment and viewport height", async () => {
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined, headless: true });
  const context = await browser.newContext({ viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  try {
    const errors = await open(page);
    await page.evaluate(() => {
      AgentHub.setWorkspaces([
        { id: "a", name: "AgentHub", settings: {}, streams: [] },
        { id: "empty", name: "Пустой Workspace с очень длинным названием без потери доступа к меню", streams: [] },
      ]);
      AgentHub.patchTask("a1", { streamName: "Очень длинный Stream с названием, которое должно уместиться на узком экране" });
    });
    await page.screenshot({ path: new URL("long-320.png", captures).pathname.replace(/^\/(?:([A-Z]:))/u, "$1") });
    await page.locator("[data-mobile-workspaces-open]").click();
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.closest("[data-mobile-workspace-drawer]") !== null), true);
    await chooseWorkspace(page, "empty");
    assert.match(await page.locator("[data-mobile-conversation-empty]").innerText(), /пока нет потоков/u);
    await page.locator("[data-mobile-stream-create]").click();
    assert.equal(await page.evaluate(() => window.testIntents.at(-1).workspaceId), "empty");
    await page.evaluate(() => AgentHub.setConnection("offline"));
    await page.getByRole("button", { name: "Повторить подключение" }).click();
    assert.equal(await page.evaluate(() => window.testIntents.at(-1).type), "connection:retry");
    await page.screenshot({ path: new URL("offline-empty-320.png", captures).pathname.replace(/^\/(?:([A-Z]:))/u, "$1") });
    await page.locator("[data-mobile-stream-switch]").click();
    await page.locator("[data-mobile-stream-filter]").fill("missing");
    assert.match(await page.locator("[data-mobile-stream-list]").innerText(), /Потоки не найдены/u);
    await page.keyboard.press("Escape");
    await page.locator("[data-mobile-workspaces-open]").click();
    // Backdrop pointerdown closes the exact modal and returns focus.
    await page.mouse.click(315, 300);
    assert.equal(await page.locator("[data-mobile-workspace-drawer]").evaluate((d) => d.open), false);
    await page.evaluate(() => { AgentHub.selectTask("a1"); AgentHub.showSelectedTask(); });
    await page.setViewportSize({ width: 320, height: 450 });
    assert.equal(await page.locator("[data-composer-input]").isVisible(), true);
    assert.equal(await page.locator("[data-composer-send]").isVisible(), false);
    assert.equal(await page.locator(".composer-primary-actions [data-chat-stop]").isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); await browser.close(); }
});


test("direct conversation resolves current, saved, stale and empty scopes without a list history entry", async () => {
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined, headless: true });
  try {
    for (const [selectedId, savedId, expected] of [["a1", "s2", "Дизайн"], [null, "s2", "Диалоги"], [null, "deleted", "Дизайн"], [null, null, "Дизайн"]]) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
      const page = await context.newPage();
      await page.addInitScript((savedId) => {
        localStorage.setItem("agentHub.mobileDialogsWorkspace", "a");
        localStorage.setItem("agent-hub:workspace-open-streams:v3:web", JSON.stringify([{ workspaceId: "a", streamIds: savedId ? [savedId] : [], activeStreamId: savedId }]));
      }, savedId);
      const errors = await open(page, { seed: false });
      await page.evaluate(({ tasks, selectedId }) => {
        window.testIntents = [];
        document.addEventListener("agenthub:intent", (event) => window.testIntents.push(event.detail));
        history.replaceState({ previous: true }, "", "/previous");
        history.pushState({ conversation: true }, "", "/");
        AgentHub.setWorkspaces([{ id: "a", name: "AgentHub", streams: [] }, { id: "empty", name: "Empty", streams: [] }]);
        AgentHub.setTasks(tasks.filter((t) => t.workspaceId === "a").map((t) => ({ ...t, selected: t.id === selectedId })));
        AgentHub.setConnection("online");
      }, { tasks, selectedId });
      const title = page.locator('[data-mobile-stream-name]');
      assert.equal(await title.innerText(), expected, JSON.stringify({selectedId, savedId}));
      const input = page.locator('[data-composer-input]');
      await input.fill('Draft of ' + expected);
      await chooseStream(page, expected === 'Дизайн' ? 's2' : 's1');
      await input.fill('Other stream draft');
      await chooseStream(page, expected === 'Дизайн' ? 's1' : 's2');
      assert.equal(await input.inputValue(), 'Draft of ' + expected);
      await page.locator('[data-mobile-workspaces-open]').click();
      await chooseWorkspace(page, "empty");
      assert.equal(await input.isVisible(), false);
      assert.equal(await page.locator('[data-composer-send]').isVisible(), false);
      await page.locator('[data-mobile-workspaces-open]').click();
      await chooseWorkspace(page, "a");
      assert.equal(await input.inputValue(), 'Draft of ' + expected);
      // Back removes only the owning layer, then reaches the actual previous page.
      await page.locator('[data-mobile-stream-switch]').click();
      await page.evaluate(() => history.back());
      await page.waitForFunction(() => !document.querySelector('[data-mobile-stream-switcher]').open);
      assert.equal(await title.innerText(), expected, JSON.stringify({selectedId, savedId}));
      await page.evaluate(() => history.back());
      await page.waitForFunction(() => location.pathname === '/previous');
      assert.equal(await page.evaluate(() => history.state.previous), true);
      await page.evaluate(({ tasks, expected }) => {
        const removed = expected === "Дизайн" ? "a1" : "a2";
        AgentHub.setTasks(tasks.filter((t) => t.workspaceId === "a" && t.id !== removed).map((t) => ({ ...t, selected: false })));
      }, { tasks, expected });
      assert.equal(await title.innerText(), expected === "Дизайн" ? "Диалоги" : "Дизайн");
      assert.equal(await page.evaluate(() => window.testIntents.some((i) => i.type === "stream:create-card")), false);
      assert.equal(await page.locator('[data-mobile-dialogs], [data-mobile-conversation-back]').count(), 0);
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally { await browser.close(); }
});
