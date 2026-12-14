import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { previewHubDeveloperInstructions } from "../../src/composition/hub-developer-instructions-composition.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { launchBrowser, openFixture } from "./composer-production.fixture.mjs";

test("context tab moves the editors and saves shared, inherited and direct rules in desktop and mobile Web", { timeout: 35_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-context-ui-"));
  const store = new WorkspaceCatalogStore({ databaseFile: path.join(root, "journal.sqlite") });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  await store.load();
  const { folder } = store.workspaceFolderCommand({
    action: "create", requestId: "fixture-folder", payload: { name: "Клиенты" },
  }).result;
  const workspace = store.createWorkspace({ name: "Внедрение", settings: { catalogFolder: folder.name } });
  const stream = store.createStream({ workspaceId: workspace.id, name: "Обсуждение" });
  const second = store.createStream({ workspaceId: workspace.id, name: "Проверка", settings: { provider: "opencode" } });
  store.updateWorkspaceDeveloperRules(workspace.id, "Сохранённые правила воркспейса");
  const guide = { content: "Синтетический Guide", exists: true, maximumBytes: 32000 };
  let global = { content: "Общее указание", exists: true, maximumBytes: 32000 };
  let agents = { content: "Правила рабочего каталога", exists: true, maximumBytes: 32000 };
  const preTurnInstructions = { snapshot: async () => ({ guide, global }) };
  const handlers = {
    "read-context-rules": params => params.ruleId
      ? store.contextSharedRule(params.ruleId) : params.scopeType ? store.contextRuleTarget(params) : store.contextRulesCatalog(),
    "save-context-rules": params => ({
      own: () => store.updateContextOwnRules(params),
      link: () => store.setContextRuleLink(params),
      shared: () => store.saveContextSharedRule(params),
    })[params.kind](),
    "preview-context-rules": ({ streamId }) => previewHubDeveloperInstructions({ streamId, workspaceCatalogStore: store, preTurnInstructions }),
    "read-pre-turn-instructions": () => preTurnInstructions.snapshot(),
    "read-root-agents": () => agents,
    "update-global-pre-turn-instructions": ({ content }) => ({ document: global = { ...global, content } }),
    "update-root-agents": ({ content }) => ({ document: agents = { ...agents, content } }),
  };
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const open = async mobile => {
    const page = await browser.newPage({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 850 },
      isMobile: mobile, hasTouch: mobile,
    });
    page.setDefaultTimeout(7500);
    const errors = await openFixture(page, { surface: "web", localWeb: true, beforeNavigation: () => (
      page.route("**/api/control*", async route => {
        const { action, params } = route.request().postDataJSON();
        const handler = handlers[action];
        if (!handler) return route.fallback();
        try {
          await route.fulfill({ json: { ok: true, result: await handler(params) } });
        } catch (error) {
          await route.fulfill({ status: 400, json: { ok: false, error: error.message } });
        }
      })
    ) });
    return { page, errors, view: page.locator("[data-context-rules-view]") };
  };
  const desktop = await open(false);
  await desktop.page.locator('[data-view-button="server"]').click();
  await desktop.page.locator("[data-server-view]").waitFor();
  assert.equal(await desktop.page.locator("[data-server-view] .root-agents-editor").count(), 0);
  await desktop.page.locator('[data-view-button="context"]').click();
  const { view } = desktop;
  await view.getByRole("heading", { name: "Управление контекстом" }).waitFor();
  for (const name of ["Hub Agent Guide", "Global user instructions", "AGENTS.md"]) {
    await view.getByText(name, { exact: true }).click();
  }
  await view.getByRole("textbox", { name: "Hub Agent Guide" }).waitFor();
  await desktop.page.waitForFunction(() => document.querySelector("[data-agent-hub-guide-input]").value === "Синтетический Guide");
  const globalEditor = view.locator("[data-global-pre-turn-editor]");
  await globalEditor.getByRole("textbox").fill("Обновлённое общее указание");
  await globalEditor.getByRole("button", { name: "Сохранить" }).click();
  await globalEditor.getByRole("button", { name: "Сохранить" }).waitFor({ state: "visible" });
  const agentsEditor = view.locator("[data-root-agents-editor]");
  await agentsEditor.getByRole("textbox").fill("Файл AGENTS после переноса");
  await agentsEditor.getByRole("button", { name: "Сохранить" }).click();
  await desktop.page.waitForFunction(() => document.querySelector("[data-root-agents-save]").disabled);
  assert.equal(agents.content, "Файл AGENTS после переноса");
  assert.equal(global.content, "Обновлённое общее указание");
  for (const name of ["Hub Agent Guide", "Global user instructions", "AGENTS.md"]) {
    await view.getByText(name, { exact: true }).click();
  }

  await view.getByRole("button", { name: "Правила", exact: true }).click();
  await view.getByRole("button", { name: "Создать правило" }).click();
  await view.getByLabel("Название", { exact: true }).fill("Формат отчёта");
  await view.getByLabel("Текст правила").fill("Используй единый формат");
  await view.locator("[data-context-shared]").getByRole("button", { name: "Сохранить" }).click();
  await view.locator("[data-context-library]").getByRole("button", { name: "Формат отчёта" }).waitFor();
  const ruleId = store.contextRulesCatalog().rules[0].id;
  await view.getByRole("button", { name: "Папки, воркспейсы и потоки" }).click();
  await view.getByRole("button", { name: "Клиенты Папка" }).click();
  await view.getByLabel("Собственные правила").fill("Правило папки");
  await view.locator("[data-context-own]").getByRole("button", { name: "Сохранить" }).click();
  await view.getByText("Сохранено.", { exact: true }).waitFor();
  await view.getByRole("button", { name: "Правило для подключения" }).click();
  await desktop.page.getByRole("option", { name: "Формат отчёта" }).click();
  await view.getByRole("button", { name: "Подключить", exact: true }).click();
  await view.locator("[data-context-links]").getByRole("button", { name: "Формат отчёта", exact: true }).waitFor();
  assert.equal(store.contextRuleTarget({ scopeType: "folder", scopeId: folder.id }).target.links[0].id, ruleId);
  await view.getByLabel("Найти объект").fill("Обсуждение");
  await view.locator("[data-context-targets]").getByRole("button", { name: /Обсуждение/u }).click();
  await view.locator("[data-context-inherited] summary").filter({ hasText: "Папка · Клиенты" }).click();
  await view.getByText("Правило папки", { exact: true }).waitFor();
  assert.equal(await view.locator("[data-context-links]").getByText("Формат отчёта").count(), 0);
  await view.getByLabel("Собственные правила").fill("Прямое правило потока");
  await view.locator("[data-context-own]").getByRole("button", { name: "Сохранить" }).click();
  await view.getByText("Сохранено.", { exact: true }).waitFor();
  await view.locator("[data-context-preview-target]").click();
  const output = view.locator("[data-context-preview-output]");
  await output.waitFor();
  assert.equal(await view.getByRole("button", { name: "Поток", exact: true }).innerText(), "Клиенты / Внедрение / Обсуждение");
  assert.equal(await output.textContent(), (await handlers["preview-context-rules"]({ streamId: stream.id })).content);
  assert.match(await output.textContent(), /Обновлённое общее указание[\s\S]*Правило папки[\s\S]*Используй единый формат[\s\S]*Сохранённые правила воркспейса[\s\S]*Прямое правило потока/u);
  assert.doesNotMatch(await output.textContent(), /Файл AGENTS после переноса/u);

  const mobile = await open(true);
  for (const [page, attribute] of [[desktop.page, "data-view-button"], [mobile.page, "data-mobile-dialogs-tab"]]) {
    const context = page.locator(`[${attribute}="context"]`);
    assert.equal(await context.innerText(), "Контекст");
    assert.equal(await context.locator("svg").getAttribute("data-phosphor-icon"), "stack-simple");
    assert.equal(await context.evaluate((button, key) => button.previousElementSibling.getAttribute(key), attribute), "journal");
  }
  await mobile.page.locator('[data-mobile-dialogs-tab="context"]').click();
  await mobile.view.getByRole("button", { name: "Предпросмотр", exact: true }).click();
  await mobile.view.getByRole("button", { name: "Поток", exact: true }).click();
  await mobile.page.getByRole("option", { name: "Клиенты / Внедрение / Проверка" }).click();
  const mobileOutput = mobile.view.locator("[data-context-preview-output]");
  await mobileOutput.waitFor();
  assert.match(await mobileOutput.textContent(), /^This complete Agent Hub instruction snapshot[\s\S]*Используй единый формат/u);
  for (const { page } of [desktop, mobile]) {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
  }
  assert.equal(await desktop.page.title(), "Agent Hub");
  assert.deepEqual([...desktop.errors, ...mobile.errors], []);
  if (process.env.AGENT_HUB_TEST_CONTEXT_SCREENSHOTS) {
    for (const [name, { page }] of Object.entries({ desktop, mobile })) {
      await page.screenshot({ path: path.join(process.env.AGENT_HUB_TEST_CONTEXT_SCREENSHOTS, `${name}.png`) });
    }
  }
});
