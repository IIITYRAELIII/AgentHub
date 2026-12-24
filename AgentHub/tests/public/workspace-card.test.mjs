import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkspaceCatalogService } from "../../src/application/workspace-catalog-service.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { launchBrowser, openFixture, snapshot, bridgeCalls, applyFixtureSnapshot } from "./composer-production.fixture.mjs";

async function withWorkspace(action) {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    page.setDefaultTimeout(8_000);
    const data = snapshot();
    data.workspaces[0].comment = "Existing comment";
    data.workspaces[0].settings = { workingDirectory: "D:\\team\\project" };
    data.boardLayout.columnOrder = ["workspace:workspace-1", "notes"];
    data.boardTasks = [{ id: "card-1", taskNumber: "HUB-TEST", title: "Attachment task",
      description: "Description", status: "open", workflowStatus: "new", revision: 1,
      bucket: "workspace", workspaceId: "workspace-1", checklist: [],
      attachments: [{ id: "attachment-1", name: "Evidence.txt", type: "text/plain", size: 7 }] }];
    const diagnostics = await openFixture(page, { fixtureSnapshot: data });
    await page.evaluate(() => {
      const original = window.__fixtureBridge.postMessage.bind(window.__fixtureBridge);
      window.__fixtureBridge.postMessage = (message) => {
        if (!["update-workspace-settings", "rename-workspace", "board-column-comment", "board-column-move",
          "update-stream-settings", "rename-stream", "update-stream-rules"].includes(message.action)) {
          return original(message);
        }
        window.__agentHubFixture.log.push(structuredClone(message));
        localStorage.setItem("fixture:bridge-log", JSON.stringify(window.__agentHubFixture.log));
        const refused = window.__refuseCardAction === message.action;
        setTimeout(() => window.dispatchEvent(new MessageEvent("message", { data: {
          type: "agenthub:control-result", id: message.id, ok: !refused,
          ...(refused ? { error: "Save refused" } : { result: window.__agentHubFixture.snapshot }),
        } })), 0);
      };
    });
    await action(page, data);
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
}

async function openWorkspace(page, dashboard = false) {
  if (dashboard) {
    await page.locator('[data-view-button="dashboard"]').click();
    await page.locator('[data-task-board-view="workspaces"]').click();
    await page.locator('[data-board-workspace-id="workspace-1"]').first().click({ button: "right" });
  } else await page.locator('[data-workspace-heading="workspace-1"]').first().click({ button: "right" });
  await page.locator('[data-workspace-menu-action="edit"]').click();
  await page.locator('[data-workspace-card-modal]').waitFor({ state: "visible" });
}

async function directoryEdit(page, selector, value, key = "Enter") {
  const field = page.locator('.directory-field').filter({ has: page.locator(selector) });
  await field.locator('[data-directory-action="edit"]:visible').first().click();
  await page.locator(selector).fill(value);
  await page.locator(selector).press(key);
}

test("workspace card is available from Dialogs and Dashboard context menus", async () => withWorkspace(async (page) => {
  for (const dashboard of [false, true]) {
    await openWorkspace(page, dashboard);
    assert.equal(await page.locator('[data-workspace-card-name]').inputValue(), "Workspace");
    assert.equal(await page.locator('[data-workspace-card-comment]').inputValue(), "Existing comment");
    assert.equal(await page.locator('[data-workspace-card-working-directory]').inputValue(), "D:\\team\\project");
    await page.locator('[data-workspace-card-cancel]').click();
  }
  assert.deepEqual(await bridgeCalls(page, "rename-workspace"), []);
}));

test("Dialog settings replace the legacy Project picker with a Stream working directory", async () => withWorkspace(async (page) => {
  await page.locator('[data-dialog-settings-toggle]').click();
  assert.equal(await page.locator('[data-dialog-options="project"]').count(), 0);
  await directoryEdit(page, '[data-dialog-working-directory]', "D:\\streams\\current");
  assert.deepEqual(await bridgeCalls(page, "update-stream-settings"), []);
  await page.locator("[data-stream-card-submit]").click();
  await page.waitForFunction(() => window.__agentHubFixture.log.some((entry) => entry.action === "update-stream-settings"));
  const [call] = await bridgeCalls(page, "update-stream-settings");
  assert.equal(call.params.streamId, "stream-a");
  assert.equal(call.params.settings.workingDirectory, "D:\\streams\\current");
  assert.deepEqual(await bridgeCalls(page, "set-project"), []);
}));

test("Workspace and Stream use the shared breadcrumb directory field", async () => withWorkspace(async (page) => {
  await openWorkspace(page);
  await directoryEdit(page, '[data-workspace-card-working-directory]', "D:\\discard", "Escape");
  assert.equal(await page.locator('[data-workspace-card-working-directory]').inputValue(), "D:\\team\\project");
  await directoryEdit(page, '[data-workspace-card-working-directory]', "D:\\kept\\workspace");
  assert.deepEqual(await page.locator('[data-workspace-card-form] .directory-field-segment').allTextContents(), ["D:", "kept", "workspace"]);
  await page.locator('[data-workspace-card-cancel]').click();
  await page.locator('[data-dialog-settings-toggle]').click();
  await directoryEdit(page, '[data-dialog-working-directory]', "D:\\discard", "Escape");
  assert.deepEqual(await bridgeCalls(page, "update-stream-settings"), []);
  await page.locator('[data-dialog-settings] [data-directory-action="browse"]:visible').first().click();
  await page.waitForFunction(() => window.__agentHubFixture.log.some((entry) => entry.action === "browse-directory"));
  assert.equal((await bridgeCalls(page, "browse-directory")).length, 1);
}));

test("Dashboard renders only non-empty comments without inline editing", async () => withWorkspace(async (page, data) => {
  await page.locator('[data-view-button="dashboard"]').click();
  await page.locator('[data-task-board-view="workspaces"]').click();
  const heading = page.locator('[data-board-workspace-id="workspace-1"] .task-board-column-head').first();
  assert.ok((await heading.innerText()).includes("Existing comment"));
  assert.equal(await heading.locator('input,textarea,[contenteditable="true"]').count(), 0);
  assert.equal(await page.getByText("Без комментария", { exact: true }).count(), 0);
  assert.equal(await page.getByText("Нет комментария", { exact: true }).count(), 0);
  data.version = "empty-workspace-comment";
  data.workspaces[0].comment = "   ";
  await applyFixtureSnapshot(page, data);
  await page.waitForFunction(() => !document.querySelector('[data-board-workspace-id="workspace-1"] .task-board-column-head')?.textContent.includes("Existing comment"));
  assert.equal(await heading.locator("p").count(), 0, "whitespace-only comment must not leave an empty editor or placeholder");
}));

test("Dashboard renders and opens Task attachments", async () => withWorkspace(async (page) => {
  await page.locator('[data-view-button="dashboard"]').click();
  await page.locator('[data-task-board-view="workspaces"]').click();
  await page.locator('[data-board-task-id="card-1"]:visible').first().click();
  await page.locator('[data-task-card-attachments] .board-task-attachment').click();
  await page.waitForFunction(() => window.__agentHubFixture.log.some((entry) => entry.action === "open-attachment"));
  assert.equal((await bridgeCalls(page, "open-attachment"))[0].params.id, "attachment-1");
  assert.deepEqual(await bridgeCalls(page, "board-task-remove"), []);
}));

test("workspace card saves through existing workspace and board commands", async () => withWorkspace(async (page) => {
  await openWorkspace(page);
  await page.locator('[data-workspace-card-name]').fill("Renamed workspace");
  await page.locator('[data-workspace-card-comment]').fill("Updated comment");
  await directoryEdit(page, '[data-workspace-card-working-directory]', "D:\\new");
  assert.equal(await page.locator('[data-workspace-card-order]').count(), 0);
  await page.locator('[data-workspace-card-submit]').click();
  await page.waitForFunction(() => window.__agentHubFixture.log.some((entry) => entry.action === "board-column-comment"));
  assert.equal((await bridgeCalls(page, "rename-workspace"))[0].params.name, "Renamed workspace");
  assert.equal((await bridgeCalls(page, "board-column-comment"))[0].params.comment, "Updated comment");
  assert.equal((await bridgeCalls(page, "update-workspace-settings"))[0].params.settings.workingDirectory, "D:\\new");
  assert.deepEqual(await bridgeCalls(page, "board-column-move"), []);
}));

test("Workspace card saves only intended fields when folder policy changes in another window", { timeout: 25_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-workspace-policy-card-"));
  const store = new WorkspaceCatalogStore({ databaseFile: path.join(root, "journal.sqlite") });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  await store.load();
  const service = new WorkspaceCatalogService({ store });
  const workspaceId = "workspace-1";
  const { folder } = store.workspaceFolderCommand({
    action: "create", requestId: "policy-card-folder", payload: { name: "Клиенты" },
  }).result;
  store.createWorkspace({
    id: workspaceId, name: "Workspace", settings: { catalogFolder: folder.name, workingDirectory: "D:\\original" },
  });
  const setFolderPolicies = enabled => {
    for (const ruleId of ["builtin-release-workflow", "builtin-auto-review"]) {
      store.setContextRuleLink({ scopeType: "folder", scopeId: folder.id, ruleId, enabled });
    }
  };
  setFolderPolicies(true);
  const data = snapshot();
  function readSnapshot() {
    const workspace = store.hierarchy().find(item => item.id === workspaceId);
    return {
      ...data,
      workspaces: [{ ...data.workspaces[0], ...workspace }],
      workspaceFolders: store.workspaceFolderCatalog(),
    };
  }
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  page.setDefaultTimeout(8_000);
  const calls = [];
  await page.exposeFunction("__saveWorkspacePolicyCard", async ({ action, params }) => {
    if (action === "update-workspace-settings") {
      const { workspaceId, settings, mergeSettings } = params;
      calls.push({ workspaceId, settings, mergeSettings });
      await service.updateWorkspaceSettings(params);
    }
    return readSnapshot();
  });
  await page.addInitScript(() => { window.__fixtureFolderControl = window.__saveWorkspacePolicyCard; });
  const errors = await openFixture(page, { fixtureSnapshot: readSnapshot() });
  const modal = page.locator("[data-workspace-card-modal]");
  const release = modal.getByRole("switch", { name: "Release workflow" });
  const review = modal.getByRole("switch", { name: "Auto-review" });
  const submit = modal.locator("[data-workspace-card-submit]");
  await openWorkspace(page);
  for (const toggle of [release, review]) {
    assert.equal(await toggle.isChecked(), true);
    assert.equal(await toggle.isDisabled(), true);
  }

  setFolderPolicies(false);
  await service.updateWorkspaceSettings({ workspaceId, settings: { taskPrefix: "NEW" }, mergeSettings: true });
  await directoryEdit(page, "[data-workspace-card-working-directory]", "D:\\revised");
  await submit.click();
  await modal.waitFor({ state: "hidden" });
  assert.equal(store.workspace(workspaceId).settings.releaseWorkflowEnabled, false);
  assert.notEqual(store.workspace(workspaceId).settings.autoReviewEnabled, true);
  assert.equal(store.workspace(workspaceId).settings.taskPrefix, "NEW");
  assert.equal(store.workspace(workspaceId).settings.workingDirectory, "D:\\revised");
  assert.deepEqual(calls[0], { workspaceId, settings: { workingDirectory: "D:\\revised" }, mergeSettings: true });

  await openWorkspace(page);
  for (const toggle of [release, review]) {
    assert.equal(await toggle.isChecked(), false);
    assert.equal(await toggle.isDisabled(), false);
  }
  await modal.getByText("Release workflow", { exact: true }).click();
  await modal.getByText("Auto-review", { exact: true }).click();
  await submit.click();
  await modal.waitFor({ state: "hidden" });
  assert.deepEqual(calls[1], {
    workspaceId, settings: { releaseWorkflowEnabled: true, autoReviewEnabled: true }, mergeSettings: true,
  });
  assert.equal(store.workspace(workspaceId).settings.releaseWorkflowEnabled, true);
  assert.equal(store.workspace(workspaceId).settings.autoReviewEnabled, true);
  assert.deepEqual(errors, []);
});


for (const scope of ["Workspace", "Stream"]) {
  test(`${scope} settings confirm local changes and preserve a refused draft`, async () => withWorkspace(async (page) => {
    const workspace = scope === "Workspace";
    const open = workspace ? () => openWorkspace(page) : () => page.locator("[data-dialog-settings-toggle]").click();
    const modal = page.locator(workspace ? "[data-workspace-card-modal]" : "[data-dialog-settings]");
    const name = modal.locator(workspace ? "[data-workspace-card-name]" : "[data-dialog-stream-name]");
    const close = modal.locator(workspace ? "[data-workspace-card-close]" : "[data-dialog-settings-close]");
    const cancel = modal.locator(workspace ? "[data-workspace-card-cancel]" : "[data-stream-card-cancel]");
    const submit = modal.locator(workspace ? "[data-workspace-card-submit]" : "[data-stream-card-submit]");
    const confirm = page.locator("[data-settings-close-confirm]");
    const action = workspace ? "rename-workspace" : "rename-stream";

    await open();
    const initial = await name.inputValue();
    await name.fill("Temporary");
    await name.fill(initial);
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "hidden" });
    assert.equal(await confirm.isVisible(), false);

    await open();
    await name.fill("Discard immediately");
    await cancel.click();
    await modal.waitFor({ state: "hidden" });
    assert.equal(await confirm.isVisible(), false);
    assert.deepEqual(await bridgeCalls(page, action), []);

    await open();
    assert.equal(await name.inputValue(), initial);
    await name.fill("Keep during confirmation");
    await page.keyboard.press("Escape");
    await confirm.waitFor({ state: "visible" });
    await confirm.getByRole("button", { name: "Отмена", exact: true }).click();
    assert.equal(await name.inputValue(), "Keep during confirmation");
    await close.click();
    await confirm.getByRole("button", { name: "Нет", exact: true }).click();
    await modal.waitFor({ state: "hidden" });
    assert.deepEqual(await bridgeCalls(page, action), []);

    await open();
    await name.fill("Save from confirmation");
    await close.click();
    await page.evaluate((command) => { window.__refuseCardAction = command; }, action);
    await confirm.getByRole("button", { name: "Да", exact: true }).click();
    await modal.getByRole("alert").waitFor({ state: "visible" });
    assert.match(await modal.getByRole("alert").innerText(), /Save refused/u);
    assert.equal(await name.inputValue(), "Save from confirmation");
    await page.evaluate(() => { delete window.__refuseCardAction; });
    await submit.click();
    await modal.waitFor({ state: "hidden" });
    const attempts = await bridgeCalls(page, action);
    assert.deepEqual(attempts.map(({ params }) => params.name), ["Save from confirmation", "Save from confirmation"]);
  }));
}

test("Projected Stream rename updates the active filter without replacing the chat", async () => withWorkspace(async (page) => {
  const row = page.locator('[data-workspace-heading="workspace-1"]');
  const filter = page.locator("[data-task-filter]");
  const setFilter = value => filter.evaluate((input, value) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
  const header = page.locator("[data-stream-header-name]");
  await setFilter("Stream A");
  assert.equal(await row.count(), 1);
  await page.evaluate(() => {
    window.__chatNode = document.querySelector("[data-chat-log]").firstElementChild;
    window.__releaseProjectedName = window.AgentHub.projectCatalogName("stream", {
      id: "stream-a", name: "Review Stream",
    });
  });
  assert.equal(await header.textContent(), "Review Stream");
  assert.equal(await row.count(), 0);
  await setFilter("Review Stream");
  assert.equal(await row.count(), 1);
  await page.evaluate(() => window.__releaseProjectedName());
  assert.equal(await header.textContent(), "Stream A");
  assert.equal(await row.count(), 0);
  assert.equal(await page.evaluate(() => (
    document.querySelector("[data-chat-log]").firstElementChild === window.__chatNode
  )), true);
}));

test("workspace card no longer exposes the legacy release registry", async () => withWorkspace(async (page) => {
  await openWorkspace(page);
  assert.equal(await page.locator('[data-workspace-card-name]').isVisible(), true);
  assert.equal(await page.locator('[data-workspace-card-submit]').isEnabled(), true);
  assert.equal(await page.locator('[data-workspace-release-registry]').count(), 0);
  assert.equal(await page.getByText("Изменения к релизу", { exact: true }).count(), 0);
  await page.locator('[data-workspace-card-cancel]').click();
  assert.equal(await page.locator('[data-workspace-card-modal]').isVisible(), false);
}));


test("paired web owner navigates the host directory picker from Stream settings", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    page.setDefaultTimeout(8_000);
    const data = { ...snapshot(), ownerAccess: true };
    const root = "D:/example";
    const child = root + "/project";
    const requested = [];
    const diagnostics = await openFixture(page, {
      fixtureSnapshot: data, surface: "desktop",
      beforeNavigation: () => page.route("**/api/control", async route => {
        const { action, params } = route.request().postDataJSON();
        if (action !== "browse-directory" && action !== "update-stream-settings") return route.fallback();
        requested.push({ action, params });
        let result;
        if (action === "update-stream-settings") {
          const workspace = data.workspaces[0];
          const streams = workspace.streams.map(stream => stream.id === params.streamId
            ? { ...stream, settings: params.settings } : stream);
          data.workspaces = [{ ...workspace, streams }];
          data.version = "fixture-directory-saved";
          result = data;
        } else if (params.initialPath === child) {
          result = { current: child, parent: root, directories: [], nextOffset: null };
        } else {
          result = { current: root, parent: "D:/", directories: [{ path: child, name: "project" }], nextOffset: null };
        }
        await route.fulfill({ json: { ok: true, result } });
      }),
    });
    await page.locator('[data-dialog-settings-toggle]').click();
    await page.locator('[data-dialog-settings] [data-directory-action="browse"]:visible').first().click();
    const picker = page.locator(".hub-host-directory-picker");
    await picker.getByRole("button", { name: "project", exact: true }).click();
    await page.waitForFunction(path => document.querySelector(".hub-host-directory-picker input")?.value === path, child);
    const saved = page.waitForRequest(request => request.method() === "POST"
      && new URL(request.url()).pathname === "/api/control"
      && request.postDataJSON().action === "update-stream-settings");
    await picker.getByRole("button", { name: "Выбрать папку", exact: true }).click();
    assert.equal((await saved).postDataJSON().params.settings.workingDirectory, child);
    await picker.waitFor({ state: "detached" });
    await page.waitForFunction(path => document.querySelector("[data-dialog-working-directory]")?.value === path, child);
    assert.deepEqual(requested.filter(entry => entry.action === "browse-directory").map(entry => entry.params.list),
      [true, true]);
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});
