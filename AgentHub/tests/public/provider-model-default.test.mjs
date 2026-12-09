import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const modelOptions = (...values) => values.map(value => ({ value, label: value }));
const notApplied = ({ provider, model, clientTraceId }, message) => ({
  ok: true, result: { outcome: "not-applied", provider, model, operationId: clientTraceId, message },
});

for (const [outcome, saveBeforeResult, expected] of [
  ["confirmed", true, "Codex-B"],
  ["refused", true, "Codex-A"],
  ["refused", false, "Codex-A"],
  ["manual", true, "Codex-C"],
  ["lost reply", true, "Codex-B"],
  ["lost reply and readback", true, "Codex-C"],
  ["late commit", true, "Codex-B"],
  ["post-commit HTTP 400", true, "Codex-B"],
]) {
  test(`new draft saves ${expected} when the default write is ${outcome} (early save: ${saveBeforeResult})`,
    { timeout: 30_000 }, async () => {
      const browser = await launchBrowser();
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const created = Promise.withResolvers();
      const readbackStarted = Promise.withResolvers();
      const releaseReadback = Promise.withResolvers();
      const lateCommit = outcome === "late commit";
      const postCommitError = outcome === "post-commit HTTP 400";
      const needsReadback = outcome.startsWith("lost reply") || lateCommit || postCommitError;
      let originalWriteId;
      try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        page.setDefaultTimeout(5_000);
        const catalog = snapshot();
        const workspace = catalog.workspaces[0];
        const models = modelOptions("Codex-A", "Codex-B", "Codex-C");
        catalog.tasks[0].streamSettings = workspace.streams[0].settings = { provider: "codex", model: "Codex-C" };
        Object.assign(catalog.settings, { models, modelOptionsByProvider: { codex: models },
          codexStreamModelFallback: "Codex-A", providerModelDefaults: { codex: { model: "Codex-A", revision: 1 } } });
        await openFixture(page, { fixtureSnapshot: catalog, surface: "browser", localWeb: true });
        const writes = [];
        await page.route(url => url.pathname === "/api/control", async route => {
          const { action, params } = route.request().postDataJSON();
          if (action === "save-provider-model-default") {
            originalWriteId = params.clientTraceId;
            started.resolve();
            await release.promise;
            if (needsReadback) {
              if (!lateCommit) catalog.settings.providerModelDefaults.codex = { model: "Codex-B", revision: 2 };
              if (postCommitError) {
                return route.fulfill({ status: 400, json: { ok: false, error: "Outer receipt failed after commit" } });
              }
              return route.abort("connectionreset");
            }
            if (outcome === "confirmed") {
              return route.fulfill({ json: { ok: true, result: { provider: "codex", model: "Codex-B", revision: 2 } } });
            }
            return route.fulfill({ json: notApplied(params, "Synthetic default refusal") });
          }
          if (action === "provider-model-default-outcome") {
            assert.equal(params.provider, "codex");
            assert.equal(params.operationId, originalWriteId);
            assert.equal(params.clientTraceId, originalWriteId);
            readbackStarted.resolve();
            await releaseReadback.promise;
            if (outcome === "lost reply and readback") return route.abort("connectionreset");
            const current = catalog.settings.providerModelDefaults.codex = { model: "Codex-B", revision: 2 };
            const receipt = { provider: "codex", ...current };
            return route.fulfill({ json: { ok: true, result: { receipt, current } } });
          }
          if (action !== "create-stream") return route.fallback();
          writes.push(params.settings.model);
          const stream = { id: params.creationId, name: "New Codex", ordinal: 3, threads: [], settings: params.settings };
          workspace.streams.push(stream);
          catalog.version = "created-after-default-write";
          await route.fulfill({ json: { ok: true, result: { ...catalog, createdStream: stream } } });
          created.resolve();
        });

        await page.locator("[data-dialog-settings-toggle]").click();
        const card = page.locator("[data-dialog-settings]");
        const picker = card.getByRole("button", { name: "Модель", exact: true });
        const menu = page.locator(".themed-select-menu:popover-open");
        const model = card.locator('select[data-dialog-options="model"]');
        const submit = card.locator("[data-stream-card-submit]");
        await picker.click();
        const star = menu.locator('[data-default-model="Codex-B"]');
        await menu.getByRole("button", { name: "Codex-B", exact: true }).hover();
        await star.click();
        await started.promise;
        assert.equal(await star.getAttribute("aria-pressed"), "true");
        assert.equal(await model.inputValue(), "Codex-C");
        await page.keyboard.press("Escape");
        await card.getByRole("button", { name: "Отмена", exact: true }).click();
        await page.locator('[data-action="stream-create"]:visible').first().click();
        assert.equal(await model.inputValue(), "Codex-B");

        if (outcome === "manual") {
          await picker.click();
          await menu.getByRole("button", { name: "Codex-C", exact: true }).click();
          await submit.click();
          await created.promise;
          release.resolve();
        } else if (saveBeforeResult) {
          await submit.click();
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.equal(await card.getAttribute("aria-busy"), "true");
          assert.deepEqual(writes, []);
          release.resolve();
          if (needsReadback) {
            await readbackStarted.promise;
            if (lateCommit) {
              assert.equal(catalog.settings.providerModelDefaults.codex.model, "Codex-A");
              await page.evaluate(value => {
                window.__agentHubFixture.snapshot = value;
                document.querySelector("[data-provider-connection-retry]").click();
              }, { ...catalog, version: "older-snapshot-during-write" });
            }
            assert.deepEqual(writes, []);
            releaseReadback.resolve();
            if (outcome === "lost reply and readback") {
              await card.getByRole("alert").waitFor();
              assert.equal(await card.getAttribute("aria-busy"), null);
              assert.deepEqual(writes, []);
              await picker.click();
              await menu.getByRole("button", { name: "Codex-C", exact: true }).click();
              await submit.click();
            }
          }
        } else {
          release.resolve();
          await page.getByText("Synthetic default refusal", { exact: true }).first().waitFor();
          assert.equal(await model.inputValue(), expected);
          await submit.click();
        }

        await card.waitFor({ state: "hidden" });
        assert.deepEqual(writes, [expected]);
      } finally {
        releaseReadback.resolve();
        release.resolve();
        await browser.close();
      }
    });
}

test("the model star follows the latest intent and rolls back only to a confirmed default", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const firstWrite = Promise.withResolvers();
  const secondWrite = Promise.withResolvers();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(5_000);
    const catalog = snapshot();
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
      if (["create-stream", "update-stream-settings"].includes(action)) settingsWrites += 1;
      if (action !== "save-provider-model-default") return route.fallback();
      writes.push(params.model);
      if (params.model === "Codex-B") {
        await firstWrite.promise;
        return route.fulfill({ json: { ok: true, result: { provider: "codex", model: "Codex-B", revision: 2 } } });
      }
      await secondWrite.promise;
      return route.fulfill({ json: notApplied(params, "Synthetic persistence refusal") });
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
    await menu.getByRole("button", { name: "Codex-A", exact: true }).click();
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
    const secondRequest = page.waitForRequest(request => request.postDataJSON()?.params?.model === "Codex-C");
    firstWrite.resolve();
    await secondRequest;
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
    assert.equal(settingsWrites, 0);
    assert.deepEqual(errors, []);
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
      const stream = { id: params.creationId, name: "New Claude", ordinal: 3, threads: [],
        settings: params.settings };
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
      && request.postDataJSON()?.action === "create-stream");
    await settings.locator("[data-stream-card-submit]").click();
    assert.equal((await saved).postDataJSON().params.settings.model, "Claude-B");
    await settings.waitFor({ state: "hidden" });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
