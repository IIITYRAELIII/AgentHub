import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const modelOptions = (...values) => values.map(value => ({ value, label: value }));

test("the model star follows the latest intent and rolls back only to a confirmed default", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const firstWrite = Promise.withResolvers();
  const secondWrite = Promise.withResolvers();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(5_000);
    const catalog = snapshot();
    const workspace = catalog.workspaces[0];
    const models = modelOptions("Codex-A", "Codex-B", "Codex-C");
    const codex = { model: "Codex-A", revision: 1 };
    const claude = { model: "Claude-B", revision: 2 };
    Object.assign(catalog.settings, {
      provider: "claude",
      models,
      codexStreamModelFallback: "Codex-A",
      modelOptionsByProvider: { codex: models, claude: modelOptions("Claude-A", "Claude-B") },
      providerModelDefaults: { codex, claude },
    });
    const errors = await openFixture(page, { fixtureSnapshot: catalog, surface: "browser", localWeb: true });
    const writes = [];
    let settingsWrites = 0;
    await page.route(url => url.pathname === "/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action === "create-stream") {
        assert.equal(params.settings.provider, "codex");
        assert.equal(params.settings.model, undefined);
        const stream = { id: "new-codex", name: "New Codex", ordinal: 3, threads: [],
          settings: { ...params.settings, model: codex.model } };
        workspace.streams.push(stream);
        catalog.version = "fixture-created-codex";
        await page.evaluate(value => { window.__agentHubFixture.snapshot = value; }, catalog);
        return route.fulfill({ json: { ok: true, result: { ...catalog, createdStream: stream } } });
      }
      if (action === "update-stream-settings") settingsWrites += 1;
      if (action !== "save-provider-model-default") return route.fallback();
      writes.push(params.model);
      if (params.model === "Codex-B") {
        await firstWrite.promise;
        return route.fulfill({ json: { ok: true, result: { provider: "codex", model: "Codex-B", revision: 2 } } });
      }
      await secondWrite.promise;
      return route.fulfill({ status: 409, json: { ok: false, error: "Synthetic persistence refusal" } });
    });
    await page.locator('[data-action="stream-create"]:visible').first().click();
    const settings = page.locator("[data-dialog-settings]");
    await settings.waitFor();
    const model = settings.locator('select[data-dialog-options="model"]');
    assert.equal(await model.inputValue(), "Codex-A");
    const menu = page.locator(".themed-select-menu:popover-open");
    const star = name => menu.getByRole("button", { name: `По умолчанию: ${name}` });
    const pressed = name => star(name).getAttribute("aria-pressed");
    await settings.getByRole("button", { name: "Модель", exact: true }).click();
    assert.equal(await pressed("Codex-A"), "true");
    assert.equal(await star("Codex-C").evaluate(button => getComputedStyle(button).opacity), "0");
    await menu.getByRole("button", { name: "Codex-B", exact: true }).hover();
    assert.equal(await star("Codex-B").evaluate(button => getComputedStyle(button).opacity), "1");
    assert.equal(await menu.getByRole("button").last().innerText(), "Обновить доступные модели");

    await star("Codex-B").click();
    assert.equal(await pressed("Codex-B"), "true");
    await star("Codex-C").click();
    assert.equal(await pressed("Codex-C"), "true");
    assert.deepEqual(writes, ["Codex-B"]);
    assert.equal(await model.inputValue(), "Codex-A");
    assert.equal(settingsWrites, 0);

    const stale = { ...catalog, version: "late-before-first-write" };
    await page.evaluate(value => {
      window.__agentHubFixture.snapshot = value;
      document.querySelector("[data-provider-connection-retry]").click();
    }, stale);
    assert.equal(await pressed("Codex-C"), "true");
    firstWrite.resolve();
    await page.waitForRequest(request => request.postDataJSON()?.params?.model === "Codex-C");
    assert.equal(await pressed("Codex-C"), "true");
    secondWrite.resolve();
    await page.getByText("Synthetic persistence refusal", { exact: true }).waitFor();
    await menu.locator('[data-default-model="Codex-B"][aria-pressed="true"]').waitFor();
    assert.equal(await pressed("Codex-A"), "false");
    assert.deepEqual(writes, ["Codex-B", "Codex-C"]);
    assert.equal(await model.inputValue(), "Codex-A");

    await menu.getByRole("button", { name: "Codex-B", exact: true }).focus();
    await page.keyboard.press("Tab");
    assert.equal(await star("Codex-B").evaluate(button => button === document.activeElement), true);
    await page.keyboard.press("Escape");
    await settings.getByRole("button", { name: "Claude", exact: true }).click();
    assert.equal(await model.inputValue(), "Claude-B");
    await settings.getByRole("button", { name: "Codex", exact: true }).click();
    assert.equal(await model.inputValue(), "Codex-B");
    assert.deepEqual(errors, ["Failed to load resource: the server responded with a status of 409 (Conflict)"]);
  } finally {
    firstWrite.resolve();
    secondWrite.resolve();
    await browser.close();
  }
});

test("a delayed model catalog supplies the confirmed default from the same snapshot", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(5_000);
    const catalog = snapshot();
    const workspace = catalog.workspaces[0];
    const codexModels = modelOptions("Codex-A");
    Object.assign(catalog.settings, {
      models: codexModels,
      codexStreamModelFallback: "Codex-A",
      modelOptionsByProvider: { codex: codexModels, claude: [] },
      providerModelDefaults: { claude: { model: "Claude-A", revision: 1 } },
    });
    const errors = await openFixture(page, { fixtureSnapshot: catalog, surface: "browser", localWeb: true });
    await page.route(url => url.pathname === "/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action !== "create-stream") return route.fallback();
      const stream = { id: "new-codex", name: "New Codex", ordinal: 3, threads: [],
        settings: { ...params.settings, model: "Codex-A" } };
      workspace.streams.push(stream);
      catalog.version = "fixture-created-codex";
      await page.evaluate(value => { window.__agentHubFixture.snapshot = value; }, catalog);
      return route.fulfill({ json: { ok: true, result: { ...catalog, createdStream: stream } } });
    });
    await page.locator('[data-action="stream-create"]:visible').first().click();
    const settings = page.locator("[data-dialog-settings]");
    await settings.getByRole("button", { name: "Claude", exact: true }).click();
    const model = settings.locator('select[data-dialog-options="model"]');
    assert.equal(await model.isDisabled(), true);

    catalog.version = "fixture-late-claude-catalog";
    catalog.settings.modelOptionsByProvider.claude = modelOptions("Claude-A", "Claude-B");
    catalog.settings.providerModelDefaults.claude = { model: "Claude-B", revision: 2 };
    await page.evaluate(value => {
      window.__agentHubFixture.snapshot = value;
      document.querySelector("[data-provider-connection-retry]").click();
    }, catalog);
    await model.locator('[value="Claude-B"]').waitFor({ state: "attached" });
    await settings.getByRole("button", { name: "Модель", exact: true }).click();
    const marker = page.locator('.themed-select-menu:popover-open [data-default-model][aria-pressed="true"]');
    assert.equal(await marker.getAttribute("data-default-model"), "Claude-B");
    assert.equal(await model.inputValue(), "Claude-B");
    await page.keyboard.press("Escape");

    const saved = page.waitForRequest(request => request.url().endsWith("/api/control")
      && request.postDataJSON()?.action === "update-stream-settings");
    await settings.locator("[data-stream-card-submit]").click();
    assert.equal((await saved).postDataJSON().params.settings.model, "Claude-B");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
