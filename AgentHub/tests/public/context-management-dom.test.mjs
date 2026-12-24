import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { previewHubDeveloperInstructions } from "../../src/composition/hub-developer-instructions-composition.mjs";
import { PreTurnInstructionStore } from "../../src/infrastructure/persistence/pre-turn-instruction-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { withDurableMessageMetadata } from "../../src/domain/stream-message-pin.mjs";
import { bridgeCalls, launchBrowser, openFixture, snapshot, submit } from "./composer-production.fixture.mjs";

async function contextFixture(t) {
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
  const outside = store.createWorkspace({ name: "Внутренний" });
  store.createStream({ workspaceId: outside.id, name: "Свой поток" });
  store.updateWorkspaceDeveloperRules(workspace.id, "Сохранённые правила воркспейса");
  const guideFile = fileURLToPath(new URL("../../AGENT_HUB_GUIDE.md", import.meta.url));
  const globalFile = path.join(root, "global.md");
  await writeFile(globalFile, "Общее указание");
  let agents = { content: "Правила рабочего каталога", exists: true, maximumBytes: 32000 };
  const preTurnInstructions = new PreTurnInstructionStore({ guideFile, globalFile });
  await preTurnInstructions.loadGuide();
  const handlers = {
    "read-context-rules": params => params.ruleId
      ? store.contextSharedRule(params.ruleId) : params.scopeType ? store.contextRuleTarget(params) : store.contextRulesCatalog(),
    "save-context-rules": params => ({
      own: () => store.updateContextOwnRules(params),
      link: () => store.setContextRuleLink(params),
      shared: () => store.saveContextSharedRule(params),
    })[params.kind](),
    "preview-context-rules": ({ streamId }) => previewHubDeveloperInstructions({ streamId, workspaceCatalogStore: store, preTurnInstructions }),
    "read-pre-turn-instructions": async () => ({ ...await preTurnInstructions.snapshot(), canEditGuide: true }),
    "set-hub-guide-section": async params => ({ sections: await preTurnInstructions.setGuideSection(params) }),
    "read-root-agents": () => agents,
    "update-global-pre-turn-instructions": async ({ content }) => ({ document: await preTurnInstructions.updateGlobal(content) }),
    "update-root-agents": ({ content }) => ({ document: agents = { ...agents, content } }),
  };
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const open = async (mobile, beforeReply, fixtureSnapshot, fixtureHistory) => {
    const page = await browser.newPage({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 850 },
      isMobile: mobile, hasTouch: mobile,
    });
    page.setDefaultTimeout(7500);
    const errors = await openFixture(page, { surface: "web", localWeb: true, fixtureSnapshot, fixtureHistory,
      initialHash: fixtureHistory ? "#/chat/stream/" + fixtureHistory.streamId : "",
      expectedTaskId: fixtureSnapshot?.tasks[0]?.streamId, beforeNavigation: () => (
      page.route("**/api/control*", async route => {
        const { action, params } = route.request().postDataJSON();
        const handler = handlers[action];
        if (!handler) return route.fallback();
        try {
          const result = await handler(params);
          await beforeReply?.(action, result);
          await route.fulfill({ json: { ok: true, result } });
        } catch (error) {
          await route.fulfill({ status: 400, json: { ok: false, error: error.message } });
        }
      })
    ) });
    return { page, errors, view: page.locator("[data-context-rules-view]") };
  };
  return { open, store, preTurnInstructions, handlers, folder, stream, second, readAgents: () => agents };
}

test("saved chat opens both context rules by label in the same mobile tab", { timeout: 30_000 }, async t => {
  const { open, store } = await contextFixture(t);
  const { page, errors, view } = await open(true, undefined, undefined, {
    provider: "codex", threadId: "thread-a", streamId: "stream-a",
    start: 0, end: 1, total: 1, messageTotal: 2, nextBefore: null, version: "rule-links",
    items: [{
      id: "rule-link-turn", completed: true, terminalRevision: 1, prompt: "Где инструкции?",
      answer: "В своём Hub открой **Контекст → Правила** или перейди сразу к "
        + "[Требованиям к задаче](#/context/rule/builtin-task-requirements) и "
        + "[Постановке задачи](#/context/rule/builtin-task-specification).",
    }],
  });
  const turn = page.locator('[data-chat-log] [data-turn-id="rule-link-turn"][data-role="agent"]');
  await turn.getByText(/В своём Hub/u).waitFor();
  assert.doesNotMatch(await turn.innerText(), /#\/context\/rule/u);
  async function tapRule(label, id) {
    const link = turn.getByRole("link", { name: label, exact: true });
    const hash = "#/context/rule/" + id;
    assert.equal(await link.getAttribute("href"), hash);
    assert.equal(await link.getAttribute("target"), null);
    await link.tap();
    const rule = store.contextSharedRule(id);
    await view.getByRole("heading", { name: rule.name, exact: true }).waitFor();
    assert.equal(new URL(page.url()).hash, hash);
    assert.equal(await view.locator("[data-context-shared] textarea").inputValue(), rule.content);
    assert.equal(page.context().pages().length, 1);
  }
  const chat = page.locator('[data-mobile-dialogs-tab="chat"]');
  await tapRule("Требованиям к задаче", "builtin-task-requirements");
  await chat.tap();
  await tapRule("Требованиям к задаче", "builtin-task-requirements");
  await chat.tap();
  await tapRule("Постановке задачи", "builtin-task-specification");
  assert.deepEqual(errors, []);
});

test("context tab moves the editors and saves shared, inherited and direct rules in desktop and mobile Web", { timeout: 35_000 }, async t => {
  const { open, store, preTurnInstructions, handlers, folder, stream, second, readAgents } = await contextFixture(t);
  const desktop = await open(false);
  async function screenshot(page, name) {
    const directory = process.env.AGENT_HUB_TEST_CONTEXT_SCREENSHOTS;
    if (!directory) return;
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({
      path: path.join(directory, `${name}.png`),
      fullPage: true,
      style: "[data-restart-banner], [data-toast] { visibility: hidden; }",
    });
  }
  await desktop.page.locator('[data-view-button="server"]').click();
  await desktop.page.locator("[data-server-view]").waitFor();
  assert.equal(await desktop.page.locator("[data-server-view] .root-agents-editor").count(), 0);
  await desktop.page.locator('[data-view-button="context"]').click();
  const { view } = desktop;
  await view.getByRole("heading", { name: "Управление контекстом" }).waitFor();
  assert.deepEqual(await view.getByRole("group", { name: "Страницы контекста" }).getByRole("button").allTextContents(),
    ["Редактирование", "Предпросмотр"]);
  assert.ok(await view.evaluate(element => Math.abs(element.offsetWidth / document.documentElement.clientWidth - 0.8) < 0.02));
  const tree = view.locator("[data-context-targets]");
  const folderBranch = tree.locator(":scope > ul > li").filter({
    has: desktop.page.getByRole("button", { name: "Клиенты Папка" }),
  });
  const workspaceBranch = folderBranch.locator(":scope > ul > li").filter({
    has: desktop.page.getByRole("button", { name: "Внедрение Воркспейс" }),
  });
  await workspaceBranch.getByRole("button", { name: "Развернуть Внедрение" }).click();
  await workspaceBranch.getByRole("button", { name: "Обсуждение Поток" }).waitFor();
  await workspaceBranch.getByRole("button", { name: "Свернуть Внедрение" }).click();
  await workspaceBranch.getByRole("button", { name: "Обсуждение Поток" }).waitFor({ state: "hidden" });
  for (const name of ["Hub Agent Guide", "Global user instructions", "AGENTS.md"]) {
    await view.getByText(name, { exact: true }).click();
  }
  const guide = view.locator("[data-agent-hub-guide]");
  const about = guide.locator('[data-guide-section="intro"]');
  await about.getByText("Об Agent Hub", { exact: true }).click();
  const aboutContent = await about.locator("pre").textContent();
  assert.match(aboutContent, /### Final responses[\s\S]*### File links/u);
  assert.match(aboutContent, /in the Journal\. For a link to one message/u);
  await screenshot(desktop.page, "guide-about");
  await about.getByText("Об Agent Hub", { exact: true }).click();
  const tasks = guide.locator('[data-guide-section="hub-tasks"]');
  await tasks.getByText("Hub tasks", { exact: true }).click();
  assert.match(await tasks.locator("pre").textContent(),
    /### Task workflow statuses[\s\S]*### Closed Tasks are an archive[\s\S]*### Task references in messages/u);
  await screenshot(desktop.page, "guide-tasks");
  await tasks.getByText("Hub tasks", { exact: true }).click();
  await guide.getByText("Agent browser", { exact: true }).click();
  const guideContent = guide.locator('[data-guide-section="agent-browser"] pre');
  await guideContent.waitFor();
  assert.match(await guideContent.textContent(), /hub_browser_session/u);
  const guideSwitch = guide.getByRole("switch", { name: "Agent browser" });
  assert.equal(await guideSwitch.isChecked(), true);
  await guideSwitch.uncheck();
  await desktop.page.waitForFunction(() => {
    const toggle = document.querySelector('[data-guide-section-toggle="agent-browser"]');
    return !toggle.checked && !toggle.disabled;
  });
  await guideContent.waitFor();
  await screenshot(desktop.page, "guide");
  const globalEditor = view.locator("[data-global-pre-turn-editor]");
  await globalEditor.getByRole("textbox").fill("Обновлённое общее указание");
  await globalEditor.getByRole("button", { name: "Сохранить" }).click();
  await globalEditor.getByRole("button", { name: "Сохранить" }).waitFor({ state: "visible" });
  const agentsEditor = view.locator("[data-root-agents-editor]");
  await agentsEditor.getByRole("textbox").fill("Файл AGENTS после переноса");
  await agentsEditor.getByRole("button", { name: "Сохранить" }).click();
  await desktop.page.waitForFunction(() => document.querySelector("[data-root-agents-save]").disabled);
  assert.equal(readAgents().content, "Файл AGENTS после переноса");
  assert.equal((await preTurnInstructions.global()).content, "Обновлённое общее указание");
  for (const name of ["Hub Agent Guide", "Global user instructions", "AGENTS.md"]) {
    await view.getByText(name, { exact: true }).click();
  }

  await view.locator("[data-context-library-section] > summary").click();
  await view.getByRole("button", { name: "Создать правило" }).click();
  await view.getByLabel("Название", { exact: true }).fill("Формат отчёта");
  await view.getByLabel("Текст правила").fill("Используй единый формат");
  await view.locator("[data-context-shared]").getByRole("button", { name: "Сохранить" }).click();
  await view.locator("[data-context-library]").getByRole("button", { name: "Формат отчёта" }).waitFor();
  const ruleId = store.contextRulesCatalog().rules.find(rule => rule.name === "Формат отчёта").id;
  await view.locator("[data-context-library-section] > summary").click();
  await view.getByRole("button", { name: "Клиенты Папка" }).click();
  const ownRules = view.getByLabel("Собственные правила");
  await ownRules.fill("Текст длинного правила\n".repeat(60));
  assert.ok(await ownRules.evaluate(element => element.clientHeight > 400 && element.scrollHeight <= element.clientHeight + 1));
  assert.ok(await tree.evaluate(element => getComputedStyle(element).overflowY === "visible"));
  await view.getByLabel("Собственные правила").fill("Правило папки");
  await view.locator("[data-context-own]").getByRole("button", { name: "Сохранить" }).click();
  await view.getByText("Сохранено.", { exact: true }).waitFor();
  const ruleSwitch = view.locator("[data-context-links]").getByRole("switch", { name: "Формат отчёта", exact: true });
  await ruleSwitch.waitFor();
  assert.equal(await ruleSwitch.isChecked(), false);
  assert.equal(await view.getByRole("button", { name: "Правило для подключения" }).count(), 0);
  const saveRule = handlers["save-context-rules"];
  handlers["save-context-rules"] = params => {
    if (params.kind === "link" && params.ruleId === ruleId) {
      handlers["save-context-rules"] = saveRule;
      throw new Error("Проверка: связь не сохранена");
    }
    return saveRule(params);
  };
  const ruleTrack = ruleSwitch.locator("..").locator(".switch-track");
  await ruleTrack.click();
  await view.getByText("Проверка: связь не сохранена", { exact: true }).waitFor();
  assert.equal(await ruleSwitch.isChecked(), false);
  assert.deepEqual(desktop.errors.splice(0), ["Failed to load resource: the server responded with a status of 400 (Bad Request)"]);
  await ruleTrack.click();
  await view.getByText("Сохранено.", { exact: true }).waitFor();
  assert.equal(await ruleSwitch.isChecked(), true);
  assert.equal(store.contextRuleTarget({ scopeType: "folder", scopeId: folder.id }).target.links[0].id, ruleId);
  await view.getByLabel("Найти объект").fill("Обсуждение");
  await view.locator("[data-context-targets]").getByRole("button", { name: /Обсуждение/u }).click();
  await view.getByLabel("Найти объект").clear();
  await workspaceBranch.getByRole("button", { name: "Развернуть Внедрение" }).click();
  await view.locator("[data-context-inherited] summary").filter({ hasText: "Папка · Клиенты" }).click();
  await view.getByText("Правило папки", { exact: true }).waitFor();
  assert.equal(await ruleSwitch.count(), 1);
  assert.equal(await ruleSwitch.isChecked(), true);
  assert.equal(await ruleSwitch.isDisabled(), true);
  await view.getByLabel("Собственные правила").fill("Прямое правило потока");
  await view.locator("[data-context-own]").getByRole("button", { name: "Сохранить" }).click();
  await view.getByText("Сохранено.", { exact: true }).waitFor();
  await screenshot(desktop.page, "editing");
  await view.locator("[data-context-preview-target]").click();
  const output = view.locator("[data-context-preview-output]");
  await output.waitFor();
  assert.equal(await view.getByRole("button", { name: "Воркспейс", exact: true }).innerText(), "Клиенты / Внедрение");
  assert.equal(await view.getByRole("button", { name: "Поток", exact: true }).innerText(), "Обсуждение");
  assert.equal(await output.textContent(), (await handlers["preview-context-rules"]({ streamId: stream.id })).content);
  assert.match(await output.textContent(), /Обновлённое общее указание[\s\S]*Правило папки[\s\S]*Используй единый формат[\s\S]*Сохранённые правила воркспейса[\s\S]*Прямое правило потока/u);
  assert.match(await output.textContent(), /This conversation is running through Agent Hub/u);
  assert.doesNotMatch(await output.textContent(), /Файл AGENTS после переноса|## Agent browser/u);

  const mobile = await open(true);
  for (const [page, attribute] of [[desktop.page, "data-view-button"], [mobile.page, "data-mobile-dialogs-tab"]]) {
    const context = page.locator(`[${attribute}="context"]`);
    assert.equal(await context.innerText(), "Контекст");
    assert.equal(await context.locator("svg").getAttribute("data-phosphor-icon"), "stack-simple");
    assert.equal(await context.evaluate((button, key) => button.previousElementSibling.getAttribute(key), attribute), "journal");
  }
  await mobile.page.locator('[data-mobile-dialogs-tab="context"]').click();
  await mobile.view.getByRole("button", { name: "Предпросмотр", exact: true }).click();
  assert.equal(await mobile.view.locator("[data-context-preview-stream]").isDisabled(), true);
  await mobile.view.getByRole("button", { name: "Воркспейс", exact: true }).click();
  await mobile.page.getByRole("option", { name: "Внутренний", exact: true }).click();
  await mobile.view.getByRole("button", { name: "Поток", exact: true }).click();
  await mobile.page.getByRole("option", { name: "Свой поток", exact: true }).waitFor();
  assert.equal(await mobile.page.getByRole("option", { name: "Проверка", exact: true }).count(), 0);
  await mobile.page.getByRole("option", { name: "Свой поток", exact: true }).click();
  await mobile.view.getByRole("button", { name: "Воркспейс", exact: true }).click();
  await mobile.page.getByRole("option", { name: "Клиенты / Внедрение", exact: true }).click();
  assert.equal(await mobile.view.locator("[data-context-preview-stream]").inputValue(), "");
  await mobile.view.getByRole("button", { name: "Поток", exact: true }).click();
  await mobile.page.getByRole("option", { name: "Проверка", exact: true }).click();
  assert.equal(await mobile.view.locator("[data-context-preview-stream]").inputValue(), second.id);
  const mobileOutput = mobile.view.locator("[data-context-preview-output]");
  await mobileOutput.waitFor();
  assert.match(await mobileOutput.textContent(), /^This complete Agent Hub instruction snapshot[\s\S]*Используй единый формат/u);
  for (const { page } of [desktop, mobile]) {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
  }
  assert.equal(await desktop.page.title(), "Agent Hub");
  assert.deepEqual([...desktop.errors, ...mobile.errors], []);
  await screenshot(desktop.page, "preview");
  await screenshot(mobile.page, "mobile-preview");
});

test("reopening Guide refreshes the switches across windows and keeps a Global draft", { timeout: 30_000 }, async t => {
  const lateRead = Promise.withResolvers();
  const save = Promise.withResolvers();
  t.after(() => { lateRead.resolve(); save.resolve(); });
  const { open, preTurnInstructions } = await contextFixture(t);
  const first = await open(false);
  const readCaptured = Promise.withResolvers();
  const saveCaptured = Promise.withResolvers();
  let holdNextRead = false;
  const second = await open(false, async (action, result) => {
    if (holdNextRead && action === "read-pre-turn-instructions") {
      holdNextRead = false;
      readCaptured.resolve(result);
      await lateRead.promise;
    }
    if (action === "set-hub-guide-section") {
      saveCaptured.resolve(result);
      await save.promise;
    }
  });
  for (const window of [first, second]) {
    await window.page.locator('[data-view-button="context"]').click();
    await window.view.getByText("Hub Agent Guide", { exact: true }).click();
    await window.page.waitForFunction(() => {
      const toggle = document.querySelector('[data-guide-section-toggle="agent-browser"]');
      return toggle?.checked && !toggle.disabled;
    });
  }
  const guide = second.view.getByText("Hub Agent Guide", { exact: true });
  const global = second.view.locator("[data-global-pre-turn-editor]");
  await global.locator("summary").click();
  await global.getByRole("textbox").fill("Несохранённый черновик Global");
  await first.view.getByRole("switch", { name: "Agent browser" }).uncheck();
  await first.page.waitForFunction(() => {
    const toggle = document.querySelector('[data-guide-section-toggle="agent-browser"]');
    return !toggle.checked && !toggle.disabled;
  });
  await second.view.getByRole("group", { name: "Страницы контекста" }).getByRole("button", { name: "Предпросмотр" }).click();
  await second.view.getByRole("button", { name: "Воркспейс", exact: true }).click();
  await second.page.getByRole("option", { name: "Клиенты / Внедрение", exact: true }).click();
  await second.view.getByRole("button", { name: "Поток", exact: true }).click();
  await second.page.getByRole("option", { name: "Обсуждение", exact: true }).click();
  const preview = second.view.locator("[data-context-preview-output]");
  await preview.waitFor();
  assert.doesNotMatch(await preview.textContent(), /## Agent browser/u);
  await second.view.getByRole("button", { name: "Редактирование", exact: true }).click();
  const toggle = second.view.getByRole("switch", { name: "Agent browser" });
  const reopenGuide = async () => {
    await guide.click();
    await toggle.waitFor({ state: "hidden" });
    await guide.click();
  };
  const waitUntilSaved = checked => second.page.waitForFunction(expected => {
    const input = document.querySelector('[data-guide-section-toggle="agent-browser"]');
    return input.checked === expected && !input.disabled;
  }, checked);
  await reopenGuide();
  await waitUntilSaved(false);
  assert.equal(await global.getByRole("textbox").inputValue(), "Несохранённый черновик Global");
  assert.equal((await preTurnInstructions.global()).content, "Общее указание");

  await second.page.evaluate(() => {
    const editor = window.AgentHubPreTurnInstructionsEditor;
    const finish = editor.finishGuideRead;
    let replies = 0;
    editor.finishGuideRead = (...args) => {
      finish(...args);
      document.body.dataset.guideReadReplies = String(++replies);
    };
  });
  holdNextRead = true;
  await reopenGuide();
  const stale = await readCaptured.promise;
  assert.equal(stale.guideSections.find(section => section.id === "agent-browser").enabled, false);
  assert.equal(await toggle.isDisabled(), true);
  await reopenGuide();
  await waitUntilSaved(false);
  await toggle.check();
  const saved = await saveCaptured.promise;
  assert.equal(saved.sections.find(section => section.id === "agent-browser").enabled, true);
  lateRead.resolve();
  await second.page.waitForFunction(() => document.body.dataset.guideReadReplies === "2");
  assert.equal(await toggle.isChecked(), true);
  assert.equal(await toggle.isDisabled(), true);
  await reopenGuide();
  save.resolve();
  await waitUntilSaved(true);
  await second.page.waitForFunction(() => document.body.dataset.guideReadReplies === "3");
  assert.equal(await global.getByRole("textbox").inputValue(), "Несохранённый черновик Global");
  await second.view.getByRole("group", { name: "Страницы контекста" }).getByRole("button", { name: "Предпросмотр" }).click();
  await preview.waitFor();
  assert.match(await preview.textContent(), /## Agent browser/u);
  assert.deepEqual([...first.errors, ...second.errors], []);
});

test("mobile connected rule names open the matching editor without toggling", { timeout: 25_000 }, async t => {
  const { open, store } = await contextFixture(t);
  store.saveContextSharedRule({ ruleId: "custom", expectedRevision: 0, name: "Формат", content: "Один формат" });
  const { page, view, errors } = await open(true);
  await page.locator('[data-mobile-dialogs-tab="context"]').click();
  await view.locator("[data-context-targets]").getByRole("button", { name: "Клиенты Папка" }).click();
  const links = view.locator("[data-context-links]");
  const editor = view.locator("[data-context-shared-card]");
  for (const name of ["Release workflow", "Spec-Driven Development", "Auto-review", "Формат"]) {
    const control = links.getByRole("switch", { name, exact: true });
    const checked = await control.isChecked();
    await links.getByRole("button", { name, exact: true }).click();
    await page.waitForFunction(value => document.querySelector("[data-context-shared] [name=name]").value === value, name);
    assert.ok(await editor.evaluate(el => el.getBoundingClientRect().top < innerHeight && el.getBoundingClientRect().bottom > 0));
    assert.equal(await control.isChecked(), checked);
  }
  assert.deepEqual(errors, []);
});

test("predefined switches inherit and narrowing a rule confirms direct disconnections", { timeout: 30_000 }, async t => {
  const { open, store, folder, stream } = await contextFixture(t);
  const spec = store.contextSharedRule("f07a611d-a98d-457c-8fea-75c0c407d173");
  store.saveContextSharedRule({ ...spec, ruleId: spec.id, expectedRevision: spec.revision, scope: "workspace" });
  const ruleId = "format-confirmation";
  store.saveContextSharedRule({ ruleId, expectedRevision: 0, name: "Формат", content: "Один формат" });
  store.setContextRuleLink({ scopeType: "folder", scopeId: folder.id, ruleId, enabled: true });
  store.setContextRuleLink({ scopeType: "stream", scopeId: stream.id, ruleId, enabled: true });
  const { page, view, errors } = await open(false);
  await page.locator('[data-view-button="context"]').click();
  const tree = view.locator("[data-context-targets]");
  await tree.getByRole("button", { name: "Клиенты Папка" }).click();
  const checks = view.locator("[data-context-links]");
  await checks.getByRole("switch", { name: "Spec-Driven Development", checked: false }).waitFor();
  assert.deepEqual((await checks.locator("li").allTextContents()).slice(0, 3),
    ["Release workflow", "Spec-Driven Development", "Auto-review"]);
  await checks.getByRole("switch", { name: "Spec-Driven Development" }).locator("..").locator(".switch-track").click();
  await checks.getByRole("switch", { name: "Spec-Driven Development", checked: true }).waitFor();
  for (const name of ["Release workflow", "Auto-review"]) {
    const control = checks.getByRole("switch", { name, exact: true });
    await checks.getByRole("button", { name, exact: true }).click();
    await view.locator("[data-context-shared-card]").getByRole("heading", { name, exact: true }).waitFor();
    assert.equal(await control.isChecked(), false);
    await control.locator("..").locator(".switch-track").click();
    await view.getByText("Сохранено.", { exact: true }).waitFor();
  }
  await tree.getByRole("button", { name: "Внедрение Воркспейс" }).click();
  await checks.getByRole("switch", { name: "Auto-review", checked: true }).waitFor();
  assert.equal(await checks.getByRole("switch", { name: "Auto-review" }).isDisabled(), true);
  await tree.getByRole("button", { name: "Развернуть Внедрение" }).click();
  await tree.getByRole("button", { name: "Обсуждение Поток" }).click();
  await checks.getByRole("switch", { name: "Spec-Driven Development", checked: true }).waitFor();
  assert.deepEqual((await checks.locator("li").allTextContents()).slice(0, 3),
    ["Release workflow", "Spec-Driven Development", "Auto-review"]);
  for (const name of ["Release workflow", "Spec-Driven Development", "Auto-review"]) {
    const control = checks.getByRole("switch", { name, checked: true, exact: true });
    await control.waitFor();
    assert.equal(await control.isDisabled(), true);
    await checks.getByRole("button", { name, exact: true }).click();
    await view.locator("[data-context-shared-card]").getByRole("heading", { name, exact: true }).waitFor();
    assert.equal(await control.isChecked(), true);
  }

  const library = view.locator("[data-context-library]");
  assert.deepEqual(await library.getByRole("button").allTextContents(),
    ["Release workflow", "Spec-Driven Development", "Auto-review", "Role: Release manager (RM)", "Role: Team lead (TL)",
      "Task RequirementsТолько по ссылке", "Task SpecificationТолько по ссылке", "Task OperationsТолько по ссылке", "Формат"]);
  await library.getByRole("button", { name: "Spec-Driven Development" }).click();
  const sharedCard = view.locator("[data-context-shared-card]");
  await sharedCard.getByRole("heading", { name: "Spec-Driven Development" }).waitFor();
  await sharedCard.getByRole("button", { name: "Восстановить стандартное правило" }).waitFor();
  for (const name of ["Task Requirements", "Task Specification"]) {
    await sharedCard.getByRole("button", { name: "Открыть " + name }).waitFor();
  }
  await library.getByRole("button", { name: "Release workflow", exact: true }).click();
  await sharedCard.getByRole("button", { name: "Открыть Task Operations" }).click();
  await sharedCard.getByRole("heading", { name: "Task Operations", exact: true }).waitFor();
  await sharedCard.getByRole("button", { name: "Восстановить стандартное правило" }).waitFor();
  const help = sharedCard.locator("[data-context-shared-help]");
  for (const [name, description] of [
    ["Release workflow", /Defer убирает фактический результат/u],
    ["Auto-review", /независимое ревью/u],
    ["Role: Release manager (RM)", /Defer, Accept или "релизим как есть"/u],
    ["Role: Team lead (TL)", /распределяет задачи/u],
  ]) {
    await library.getByRole("button", { name, exact: true }).click();
    await sharedCard.getByRole("heading", { name, exact: true }).waitFor();
    await sharedCard.getByRole("button", { name: `Справка о правиле ${name}` }).click();
    await help.waitFor();
    assert.match(await help.innerText(), description);
    await page.keyboard.press("Escape");
    await help.waitFor({ state: "hidden" });
  }
  await library.getByRole("button", { name: "Release workflow", exact: true }).click();
  const editor = view.locator("[data-context-shared]");
  const parentOnly = editor.getByRole("switch", { name: "Только для Workspace/папки" });
  await view.locator("[data-context-copy-link]").waitFor();
  await parentOnly.waitFor();
  assert.equal(await parentOnly.isChecked(), true);
  assert.equal(await parentOnly.isDisabled(), true);
  await editor.getByRole("button", { name: "Восстановить стандартное правило" }).waitFor();
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 850 });
    const layout = await editor.evaluate(form => {
      const bounds = element => element.getBoundingClientRect();
      const name = bounds(form.elements.name);
      const buttons = [...form.querySelectorAll(".context-shared-actions button")].map(bounds);
      const reference = bounds(form.querySelector(".context-rule-references button"));
      const switches = [...form.querySelectorAll(".setting-switch:not([hidden])")].map(bounds);
      const content = bounds(form.elements.content);
      return {
        toolbar: buttons.length > 0 && buttons.every(button => button.left >= name.right && button.top < name.bottom && button.bottom > name.top),
        referenceBelowText: reference.top >= content.bottom && reference.height > 0,
        switches: switches.length === 2 && switches[0].top === switches[1].top && switches[0].right <= switches[1].left
          && switches[0].top >= Math.max(...buttons.map(button => button.bottom)) && switches.every(control => control.bottom <= content.top),
        fits: form.scrollWidth <= form.clientWidth,
      };
    });
    assert.deepEqual(layout, { toolbar: true, switches: true, referenceBelowText: true, fits: true }, `rule editor at ${width}px`);
  }
  await page.setViewportSize({ width: 1280, height: 850 });
  await library.getByRole("button", { name: "Формат", exact: true }).click();
  await view.locator("[data-context-copy-link]").waitFor();
  await editor.getByRole("button", { name: "Восстановить стандартное правило" }).waitFor({ state: "hidden" });
  assert.equal(await sharedCard.locator("[data-context-shared-help-button]").isVisible(), false);
  const confirmation = view.getByRole("dialog", { name: "Правило подключено к другим объектам" });
  for (const choice of ["Отмена", "Отключить правило"]) {
    await editor.getByText("Только для Workspace/папки", { exact: true }).click();
    await editor.getByRole("button", { name: "Сохранить", exact: true }).click();
    await confirmation.getByText("Поток · Клиенты / Внедрение / Обсуждение", { exact: true }).waitFor();
    assert.equal(await confirmation.getByRole("listitem").count(), 1);
    await confirmation.getByRole("button", { name: choice, exact: true }).click();
    await confirmation.waitFor({ state: "hidden" });
  }
  await view.getByText("Сохранено.", { exact: true }).waitFor();
  assert.equal(store.contextSharedRule(ruleId).scope, "workspace");
  assert.deepEqual(store.contextRuleTarget({ scopeType: "stream", scopeId: stream.id }).target.links, []);
  assert.equal(store.contextRuleTarget({ scopeType: "folder", scopeId: folder.id }).target.links[0].id, ruleId);
  assert.deepEqual(errors, []);
});

for (const ruleId of ["review.v2", "review*part*tail"])
for (const mobile of [false, true]) test("portable rule references in user history " + ruleId + (mobile ? " mobile" : " desktop"), async t => {
  const { open, store } = await contextFixture(t);
  const link = "#/context/rule/" + ruleId;
  const other = "#/context/rule/builtin-task-requirements";
  const plainText = "https://example.org/#/context/rule/review.v2 #/context/rule/review.missing #/context/rule/review%";
  for (const id of ["review", ruleId]) {
    store.saveContextSharedRule({ ruleId: id, name: id, content: "Текст " + id, expectedRevision: 0 });
  }
  const prompt = "До " + link + " и " + other + ", ещё " + link + "\n\n"
    + "[Своя подпись](" + link + ") и `" + link + "`\n\n"
    + plainText;
  const { page, errors, view } = await open(mobile, undefined, undefined, {
    provider: "codex", threadId: "thread-a", streamId: "stream-a",
    start: 0, end: 1, total: 1, messageTotal: 2, nextBefore: null, version: "portable",
    items: [{ id: "portable", completed: true, terminalRevision: 1, prompt, answer: link }],
  });
  const body = page.locator('[data-chat-log] [data-role="user"] .msg-body').first();
  const first = body.getByRole("link", { name: "Правило: " + ruleId, exact: true }).first();
  await first.waitFor();
  assert.deepEqual(await body.locator("a").allTextContents(),
    ["Правило: " + ruleId, "Правило: Task Requirements", "Правило: " + ruleId, "Своя подпись"]);
  assert.equal(await first.getAttribute("href"), link);
  assert.equal(await body.locator("code").textContent(), link);
  assert.ok((await body.textContent()).includes(plainText));
  assert.equal(await page.locator('[data-chat-log] [data-role="agent"] a[data-agent-hub-rule-link]').count(), 0);
  const clipboard = await body.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node.querySelector("p"));
    return window.AgentHubMessageView.messageSelectionClipboard(node, range).text;
  });
  assert.equal(clipboard, prompt.split("\n")[0]);
  if (mobile) await first.tap();
  else await first.click();
  await view.getByRole("heading", { name: "Правило", exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, link);
  assert.equal(await view.locator("[data-context-shared] textarea").inputValue(), "Текст " + ruleId);
  store.saveContextSharedRule({ ruleId, name: "Новое имя", content: "Текст " + ruleId, expectedRevision: 1 });
  if (mobile) await page.goBack();
  else await page.locator('[data-view-button="chat"]:visible').first().click();
  await body.getByRole("link", { name: "Правило: Новое имя" }).first().waitFor();
  assert.deepEqual(errors, []);
});

test("new user messages use exact rule IDs, preserve code and survive unavailable names", async t => {
  const { open, store } = await contextFixture(t);
  const id = "review.v2!'()* /тест";
  store.saveContextSharedRule({ ruleId: id, name: "Точное имя", content: "Текст", expectedRevision: 0 });
  const link = "#/context/rule/" + encodeURIComponent(id);
  const { page, errors } = await open(false);
  const body = page.locator('[data-chat-pane] [data-role="user"] .msg-body').last();
  // Hold the fake transport open to inspect the immediate user bubble.
  await page.evaluate(() => localStorage.setItem("fixture:send-mode", "hold-reject"));
  const text = link + " и #/context/rule/missing\n\n```\n" + link + "\n```";
  await submit(page, { text });
  const label = body.getByRole("link", { name: "Правило: Точное имя" });
  assert.equal(await label.getAttribute("href"), link);
  assert.equal((await bridgeCalls(page, "send-message"))[0].params.text, text);
  assert.equal(await body.locator("pre").count(), 1);
  assert.equal(await body.locator("a[data-agent-hub-rule-link]").count(), 1);
  assert.equal(await body.locator("p").textContent(), "Правило: Точное имя и #/context/rule/missing");
  assert.equal(await body.locator("pre code").textContent(), link);
  assert.deepEqual(errors, []);
});

test("pasted rule IDs keep their stars beside emphasis and never fall back to a shorter rule", async t => {
  const { open, store } = await contextFixture(t);
  for (const ruleId of ["review", "review*part*tail"]) {
    store.saveContextSharedRule({ ruleId, name: ruleId, content: "Текст " + ruleId, expectedRevision: 0 });
  }
  const { page, view, errors } = await open(false);
  await page.evaluate(() => localStorage.setItem("fixture:send-mode", "hold-reject"));
  const link = "#/context/rule/review*part*tail";
  const missing = "#/context/rule/review*missing*tail и #/context/rule/review!";
  const text = "*До* " + link + " *после* " + missing;
  await submit(page, { text });
  const body = page.locator('[data-chat-pane] [data-role="user"] .msg-body').last();
  const label = body.getByRole("link", { name: "Правило: review*part*tail", exact: true });
  assert.equal(await label.getAttribute("href"), link);
  assert.equal((await bridgeCalls(page, "send-message"))[0].params.text, text);
  assert.deepEqual(await body.locator("em").allTextContents(), ["До", "после"]);
  assert.equal(await body.locator("a").count(), 1);
  assert.ok((await body.textContent()).endsWith(missing));
  await label.click();
  await view.getByRole("heading", { name: "Правило", exact: true }).waitFor();
  assert.equal(await view.locator("[data-context-shared] textarea").inputValue(), "Текст review*part*tail");
  assert.deepEqual(errors, []);
});

test("quoting the second rule link keeps its address and finds it after a rename", async t => {
  const { open, store } = await contextFixture(t);
  const route = "#/context/rule/review*part*tail";
  const text = route + " или " + route;
  const binding = { provider: "codex", threadId: "thread-a", streamId: "stream-a" };
  const turn = withDurableMessageMetadata({
    id: "portable-quote", status: "completed", completed: true, messages: [
      { role: "user", itemId: "source", clientUserMessageId: "original-command", text },
      { role: "agent", itemId: "answer", phase: "final_answer", text: "OK" },
    ],
  }, binding);
  const rule = { ruleId: "review*part*tail", name: "Повтор", content: "Текст" };
  store.saveContextSharedRule({ ...rule, expectedRevision: 0 });
  const { page, errors } = await open(false, undefined, undefined, {
    ...binding, start: 0, end: 1, total: 1, version: "quote", items: [turn],
  });
  const body = page.locator('[data-chat-log] [data-role="user"] .msg-body').first();
  const second = body.getByRole("link", { name: "Правило: Повтор" }).nth(1);
  await second.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await body.click({ button: "right", position: { x: 8, y: 8 } });
  await page.locator('[data-action="annotate-selection"]').click();
  await page.locator("[data-annotations] .annotation-quote").getByText(route, { exact: true }).waitFor();
  const [annotation] = await page.evaluate(() => composerDraftState("stream-a").annotations);
  assert.equal(annotation.source.start, text.lastIndexOf(route));
  assert.equal(annotation.source.end, text.length);
  await second.click();
  await page.locator("[data-context-shared] textarea").waitFor();
  store.saveContextSharedRule({ ...rule, expectedRevision: 1, name: "После смены имени" });
  await page.locator('[data-view-button="chat"]:visible').first().click();
  const messages = turn.messages.map(message => ({ ...message, ...binding, turnId: turn.id,
    id: "reloaded:" + message.itemId, projectionState: "completed" }));
  await page.evaluate(({ messages, annotation }) => {
    window.AgentHub.setMessages("stream-a", [...messages, {
      id: "reply", role: "user", text: "Открой цитату",
      responseAnnotations: [{ text: annotation.quote, source: annotation.source }],
    }]);
  }, { messages, annotation });
  const renamed = body.getByRole("link", { name: "Правило: После смены имени" });
  await renamed.nth(1).waitFor();
  await page.locator('[data-message-id="reply"] [data-response-annotation-source]').click();
  await renamed.nth(1).locator(".msg-source-citation-highlight").waitFor();
  assert.equal(await renamed.first().locator(".msg-source-citation-highlight").count(), 0);
  assert.deepEqual(errors, []);
});

test("pasted rule links open the exact copied ID even when a shorter rule exists", async t => {
  const { open, store } = await contextFixture(t);
  for (const id of ["review", "review.v2", "review.v2!'()* /тест"]) {
    await store.saveContextSharedRule({ ruleId: id, name: id, content: "Текст " + id, expectedRevision: 0 });
  }
  const { page, view, errors } = await open(false);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const editor = view.locator("[data-context-shared]");
  const input = editor.locator("textarea");
  const buttons = editor.locator(".context-rule-references button");
  for (const id of ["review.v2", "review.v2!'()* /тест"]) {
    const url = "http://127.0.0.1/#/context/rule/" + encodeURIComponent(id);
    await page.goto(url);
    await page.waitForFunction(value => document.querySelector("[data-context-shared] textarea").value === value, "Текст " + id);
    await view.locator("[data-context-copy-link]").click();
    const link = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(link, new URL(url).hash);
    await view.locator("[data-context-library]").getByRole("button", { name: /Task Requirements/u }).click();
    await view.getByRole("heading", { name: "Task Requirements" }).waitFor();
    await input.fill("Открой " + link);
    assert.deepEqual(await buttons.allTextContents(), ["Открыть " + id]);
    await input.fill(link + ".missing " + link + "/extra " + link + "%");
    assert.equal(await buttons.count(), 0);
    await input.fill("Открой [правило](" + link + ").");
    assert.deepEqual(await buttons.allTextContents(), ["Открыть " + id]);
    await buttons.click();
    await page.waitForFunction(value => document.querySelector("[data-context-shared] textarea").value === value, "Текст " + id);
  }
  assert.deepEqual(errors, []);
});

test("saved instruction links open on mobile and from another rule, and only the owner sees the Task action", { timeout: 35_000 }, async t => {
  const { open, store, handlers } = await contextFixture(t);
  const { page, view, errors } = await open(false);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.locator('[data-view-button="context"]').click();
  await view.locator("[data-context-library-section] > summary").click();
  const task = view.locator("[data-context-rule-task]");
  await view.locator("[data-context-new-rule]").click();
  assert.equal(await task.isVisible(), false);
  assert.equal(await view.locator("[data-context-rule-task-link]").isVisible(), false);
  const editor = view.locator("[data-context-shared]");
  const copy = view.locator("[data-context-copy-link]");
  await editor.locator("input[name=name]").fill("Ссылка");
  const instruction = "Содержимое инструкции\n".repeat(1600) + "Конец\n";
  const instructionInput = editor.locator("textarea");
  assert.equal(await instructionInput.isVisible(), true);
  assert.equal(await instructionInput.isEditable(), true);
  await instructionInput.evaluate((field, value) => {
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, instruction);
  await editor.getByText("Только для потока", { exact: true }).click();
  await editor.getByText("Только по ссылке", { exact: true }).click();
  assert.equal(await editor.locator("[name=streamOnly]").isChecked(), false);
  assert.equal(await copy.isVisible(), false);
  await editor.getByRole("button", { name: "Сохранить" }).click();
  await copy.click();
  const rule = store.contextRulesCatalog().rules.find(item => item.name === "Ссылка");
  assert.equal(rule.scope, "link");
  const link = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(link, "#/context/rule/" + rule.id);
  await view.locator("[data-context-library]").getByRole("button", { name: /Task Requirements/u }).click();
  await view.getByRole("heading", { name: "Task Requirements" }).waitFor();
  assert.equal(await editor.locator("[name=linkOnly]").isDisabled(), true);
  const initial = await editor.locator("textarea").inputValue();
  await editor.locator("textarea").fill("Открой " + link);
  const read = handlers["read-context-rules"];
  let bound = null;
  handlers["read-context-rules"] = params => ({ ...read(params), canCreateRuleTask: true, ruleChangeCard: bound });
  let created;
  handlers["board-task-create"] = params => {
    created = params;
    const ruleTaskAction = bound ? "updated" : "created";
    bound = { id: "rule-task", taskNumber: "HUB-1", title: "Правки правил", description: "Дельта правил",
      status: "open", workflowStatus: "new", bucket: "workspace", workspaceId: "workspace-1", revision: 1,
      attachments: [], checklist: [] };
    return { ...snapshot(), version: "rules-" + ruleTaskAction, boardTasks: [bound], lifecycleResult: { ...bound, ruleTaskAction } };
  };
  await editor.getByRole("button", { name: "Сохранить" }).click();
  await task.click();
  await view.getByText("Создана задача HUB-1 в Agent HUB.").waitFor();
  assert.equal(created.contextRuleChanges, true);
  assert.equal(created.text, undefined);
  const taskLink = view.getByRole("link", { name: "HUB-1" });
  assert.equal(await taskLink.getAttribute("href"), "agent-hub://task/rule-task");
  assert.equal(await task.textContent(), "Обновить задачу");
  await task.click();
  await view.getByText("Обновлена задача HUB-1.").waitFor();
  await taskLink.click();
  const modal = page.locator("[data-task-card-modal]");
  await modal.waitFor({ state: "visible" });
  assert.equal(await modal.locator("[data-task-preview-title]").textContent(), "Правки правил");
  assert.equal(await modal.locator("[data-task-preview-number]").textContent(), "HUB-1");
  await modal.locator("[data-task-card-close]").click();
  await editor.getByRole("button", { name: "Открыть Ссылка" }).click();
  await page.waitForFunction(text => document.querySelector("[data-context-shared] textarea").value === text, instruction);
  await view.locator("[data-context-library]").getByRole("button", { name: /Task Requirements/u }).click();
  await editor.getByRole("button", { name: "Восстановить стандартное правило" }).click();
  await page.waitForFunction(text => document.querySelector("[data-context-shared] textarea").value === text, initial);
  const mobile = await open(true);
  await mobile.page.goto(new URL(link, mobile.page.url()).href);
  await mobile.view.locator("[data-context-copy-link]").waitFor();
  await mobile.page.reload();
  await mobile.view.locator("[data-context-copy-link]").waitFor();
  assert.equal(await mobile.view.locator("[data-context-shared] textarea").inputValue(), instruction);
  await mobile.view.getByRole("button", { name: "Обновить задачу" }).waitFor();
  const mobileLink = mobile.view.getByRole("link", { name: "HUB-1" });
  assert.equal(await mobileLink.getAttribute("href"), "agent-hub://task/rule-task");
  await mobile.page.evaluate(card => {
    const data = window.__agentHubFixture.snapshot;
    data.version = "after-rename";
    data.boardTasks = [card];
  }, { ...bound, title: "Новый заголовок" });
  await mobileLink.tap();
  await mobile.page.locator("[data-task-card-modal]").waitFor({ state: "visible" });
  assert.equal(await mobile.page.locator("[data-task-preview-title]").textContent(), "Новый заголовок");
  handlers["board-task-complete"] = ({ id }) => {
    assert.equal(id, bound.id);
    const closed = { ...bound, status: "done" };
    bound = null;
    return { ...snapshot(), version: "after-close", boardTasks: [closed] };
  };
  await mobile.page.locator("[data-task-archive-trigger]").tap();
  await mobile.view.getByRole("button", { name: "Создать задачу с изменениями" }).waitFor();
  assert.equal(await mobileLink.count(), 0);
  assert.equal(await mobile.view.locator("[data-context-rule-task-link]").isVisible(), false);
  assert.equal(await mobile.view.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  assert.deepEqual([...errors, ...mobile.errors], []);
});

test("rule cards group controls and save direct links at each available level", { timeout: 30_000 }, async t => {
  const { open, store, folder, stream } = await contextFixture(t);
  const ruleId = "one-c-work";
  const workspaceId = stream.workspaceId;
  const folderLink = { scopeType: "folder", scopeId: folder.id, ruleId };
  const workspaceLink = { scopeType: "workspace", scopeId: workspaceId, ruleId };
  const streamLink = { scopeType: "stream", scopeId: stream.id, ruleId };
  store.saveContextSharedRule({ ruleId, expectedRevision: 0, name: "1C work", content: "Правило 1С" });
  store.saveContextSharedRule({ ruleId: "stream-only", expectedRevision: 0, name: "Только в потоке", content: "Поток", scope: "stream" });
  store.setContextRuleLink({ ...folderLink, enabled: true });
  const currentWorkspace = store.workspace(workspaceId);
  const fixture = snapshot();
  const fixtureStream = { ...fixture.workspaces[0].streams[0], id: stream.id, name: stream.name, displayName: stream.name };
  fixture.workspaces = [{ ...currentWorkspace, streams: [fixtureStream] }];
  fixture.tasks = [{ ...fixture.tasks[0], streamId: stream.id, streamName: stream.name, workspaceId, workspaceName: currentWorkspace.name }];
  fixture.selected.streamId = stream.id;
  const { page, errors } = await open(false, undefined, fixture);

  const workspaceCard = page.locator("[data-workspace-card-modal]");
  const streamCard = page.locator("[data-dialog-settings]");
  const streamToggle = page.locator("[data-dialog-settings-toggle]");
  const workspaceRules = workspaceCard.getByRole("group", { name: "Правила", exact: true });
  const openWorkspace = async () => {
    await streamToggle.click();
    await streamCard.locator("[data-stream-card-workspace]").click();
    await workspaceCard.waitFor();
  };
  const streamRules = streamCard.getByRole("group", { name: "Правила", exact: true });
  const workspaceRule = workspaceRules.getByRole("switch", { name: "1C work" });
  const streamRule = streamRules.getByRole("switch", { name: "1C work" });
  const cancel = card => card.getByRole("button", { name: "Отмена", exact: true }).click();
  const save = async card => {
    await card.getByRole("button", { name: "Сохранить", exact: true }).click();
    await card.waitFor({ state: "hidden" });
  };
  const change = rules => rules.getByText("1C work", { exact: true }).click();
  const checkPlacement = async rules => {
    const group = rules.getByRole("group", { name: "Подключённые правила" });
    const own = await rules.getByRole("textbox", { name: /^Собственные правила/u }).boundingBox();
    assert.ok((await group.boundingBox()).y >= own.y + own.height);
    await group.getByRole("switch", { name: "Release workflow" }).waitFor();
    await group.getByRole("switch", { name: "Auto-review" }).waitFor();
    assert.deepEqual((await group.locator(".switch-text").allTextContents()).slice(0, 3),
      ["Release workflow", "Spec-Driven Development", "Auto-review"]);
  };

  await openWorkspace();
  await workspaceRule.waitFor();
  await checkPlacement(workspaceRules);
  assert.equal(await workspaceRule.isChecked(), true);
  assert.equal(await workspaceRule.isDisabled(), true);
  assert.equal(await workspaceRules.getByRole("switch", { name: "Только в потоке" }).count(), 0);
  await cancel(workspaceCard);

  await streamToggle.click();
  await streamRule.waitFor();
  await checkPlacement(streamRules);
  assert.equal(await streamRule.isChecked(), true);
  assert.equal(await streamRule.isDisabled(), true);
  assert.equal(await streamRules.getByRole("switch", { name: "Только в потоке" }).count(), 1);
  await cancel(streamCard);

  store.setContextRuleLink({ ...folderLink, enabled: false });
  await openWorkspace();
  await workspaceRule.waitFor();
  assert.equal(await workspaceRule.isChecked(), false);
  assert.equal(await workspaceRule.isEnabled(), true);
  await change(workspaceRules);
  assert.equal(store.contextRuleTarget(workspaceLink).target.links.length, 0);
  await save(workspaceCard);
  assert.equal(store.contextRuleTarget(workspaceLink).target.links[0].id, ruleId);

  await streamToggle.click();
  await streamRule.waitFor();
  assert.equal(await streamRule.isChecked(), true);
  assert.equal(await streamRule.isDisabled(), true);
  await cancel(streamCard);

  await openWorkspace();
  await workspaceRule.waitFor();
  await change(workspaceRules);
  await save(workspaceCard);
  await streamToggle.click();
  await streamRule.waitFor();
  assert.equal(await streamRule.isChecked(), false);
  assert.equal(await streamRule.isEnabled(), true);
  await change(streamRules);
  await cancel(streamCard);
  assert.equal(store.contextRuleTarget(streamLink).target.links.length, 0);
  await streamToggle.click();
  await streamRule.waitFor();
  await change(streamRules);
  await save(streamCard);
  assert.equal(store.contextRuleTarget(streamLink).target.links[0].id, ruleId);
  assert.deepEqual(errors, []);
});

test("switch state follows an ancestor save that finishes after opening a stream", { timeout: 20_000 }, async t => {
  const { open, store, folder, stream, handlers } = await contextFixture(t);
  const ruleId = "ancestor-pending-save";
  store.saveContextSharedRule({ ruleId, expectedRevision: 0, name: "Правило папки", content: "Действует в потоке" });
  const save = handlers["save-context-rules"];
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  handlers["save-context-rules"] = async params => {
    if (params.kind === "link" && params.scopeType === "folder" && params.ruleId === ruleId) {
      entered.resolve();
      await release.promise;
    }
    return save(params);
  };
  const { page, view, errors } = await open(false);
  await page.locator('[data-view-button="context"]').click();
  const tree = view.locator("[data-context-targets]");
  await tree.getByRole("button", { name: "Клиенты Папка" }).click();
  const links = view.locator("[data-context-links]");
  const control = links.getByRole("switch", { name: "Правило папки" });
  await control.locator("..").locator(".switch-track").click();
  await entered.promise;

  await view.getByLabel("Найти объект").fill("Обсуждение");
  await tree.getByRole("button", { name: "Обсуждение Поток" }).click();
  await view.locator("[data-context-target-title]").getByText("Поток · Обсуждение").waitFor();
  await control.waitFor();
  assert.equal(await control.isChecked(), false);
  release.resolve();

  await view.getByText("Сохранено.", { exact: true }).waitFor();
  assert.equal(await control.isChecked(), true);
  assert.equal(await control.isDisabled(), true);
  assert.deepEqual(store.contextRuleTarget({ scopeType: "stream", scopeId: stream.id }).target.links, []);
  assert.equal(store.contextRuleTarget({ scopeType: "folder", scopeId: folder.id }).target.links[0].id, ruleId);
  assert.deepEqual(errors, []);
});
