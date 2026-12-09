import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const defaultModel = "gpt-5.6-terra";
const chosenModel = "gpt-6.2-sol";
const completedAt = "2026-12-05T20:00:00.000Z";
const streamId = "fixture-new-stream";
const threadId = "fixture-new-thread";
const firstAnswer = "The first canonical answer";
const completionError = /reading 'liveFinalItemId'/u;

function completeTask(task, turnId, answer) {
  Object.assign(task, {
    lastAnswer: answer, lastAnswerAt: completedAt, lastAnswerTurnId: turnId, lastAnswerRevision: 1,
    latestFinal: { provider: task.provider, threadId: task.threadId, turnId, revision: 1, completedAt },
  });
}

for (const saveVia of ["form", "close confirmation"]) {
  test(`new Codex Stream handles a cold terminal snapshot when saving from ${saveVia}`, { timeout: 30_000 }, async () => {
    const catalog = snapshot();
    const { workspaceId } = catalog.tasks[0];
    const models = [defaultModel, chosenModel].map(value => ({ value, label: value }));
    Object.assign(catalog.settings, { model: defaultModel, models, modelOptionsByProvider: { codex: models } });
    const workspace = catalog.workspaces[0];
    const stream = { id: streamId, name: "Fresh Codex fixture", ordinal: 3, threads: [],
      settings: { provider: "codex", model: defaultModel } };
    const task = { provider: "codex", threadId, streamId, workspaceId, title: stream.name, selected: true };
    const creationWrites = [];
    const sends = [];
    let version = 0;
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(5_000);
      const diagnostics = await openFixture(page, { fixtureSnapshot: catalog, surface: "browser", localWeb: true });
      await page.route(url => url.pathname === "/api/control", async route => {
        const { action, params } = route.request().postDataJSON();
        let result;
        switch (action) {
          case "create-stream":
            assert.equal(params.workspaceId, workspaceId);
            creationWrites.push(params);
            stream.settings = params.settings;
            workspace.streams.push(stream);
            completeTask(catalog.tasks[1], "neighbor-turn", "Neighbor answer");
            result = { createdStream: stream };
            break;
          case "new-task":
            assert.equal(params.streamId, streamId);
            assert.equal(params.settings.model, chosenModel);
            stream.threads = [{ id: threadId }];
            catalog.tasks[0].selected = false;
            catalog.tasks.push(task);
            catalog.selected = { streamId, threadId, provider: "codex" };
            result = { createdTask: task };
            break;
          case "send-message":
            assert.equal(params.streamId, streamId);
            assert.equal(params.threadId, threadId);
            sends.push(params.displayText);
            completeTask(task, "first-turn", firstAnswer);
            break;
          default:
            return route.fallback();
        }
        catalog.version = `new-stream-${++version}`;
        await page.evaluate(value => { window.__agentHubFixture.snapshot = value; }, catalog);
        await route.fulfill({ json: { ok: true, result: action === "send-message"
          ? { accepted: true, provider: "codex", streamId, threadId, turnId: "first-turn",
            clientUserMessageId: params.clientUserMessageId }
          : { ...catalog, ...result } } });
      });
      const settings = page.locator("[data-dialog-settings]");
      const assertNoCompletionError = async () => {
        const toasts = await page.evaluate(() => window.__toastHistory);
        assert.doesNotMatch(toasts.join("\n"), completionError);
        assert.deepEqual(diagnostics, []);
      };

      await page.locator('[data-action="stream-create"]:visible').first().click();
      await page.waitForFunction(() => document.querySelector("[data-dialog-settings]").open
        || window.__toastHistory.some(text => text.includes("liveFinalItemId")));
      await assertNoCompletionError();
      await settings.waitFor();
      assert.equal(stream.threads.length, 0);
      const model = settings.locator('select[data-dialog-options="model"]');
      assert.equal(await model.inputValue(), defaultModel);
      await settings.getByRole("button", { name: "Модель", exact: true }).click();
      await page.locator(`.themed-select-menu:popover-open .themed-select-option[data-value="${chosenModel}"]`).click();
      assert.equal(await model.inputValue(), chosenModel);
      assert.deepEqual(creationWrites, []);
      if (saveVia === "close confirmation") {
        await settings.locator("[data-dialog-settings-close]").click();
        await page.getByRole("dialog", { name: "Сохранить новый поток?" })
          .getByRole("button", { name: "Сохранить", exact: true }).click();
      } else {
        await settings.locator("[data-stream-card-submit]").click();
      }
      await settings.waitFor({ state: "hidden" });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await assertNoCompletionError();
      assert.deepEqual(creationWrites.map(write => write.settings.model), [chosenModel]);
      assert.equal(stream.threads.length, 0);
      assert.equal(await page.locator("[data-chat-log] [data-role=agent]").count(), 0);
      await page.locator("[data-composer-input]").fill("First question");
      await page.locator("[data-composer-send]").click();
      const final = page.locator('[data-chat-log] [data-role=agent][data-turn-id="first-turn"]');
      await final.getByText(firstAnswer, { exact: true }).waitFor().catch(async error => {
        const toasts = await page.evaluate(() => window.__toastHistory);
        throw new Error(JSON.stringify({ sends, toasts, diagnostics }), { cause: error });
      });
      assert.equal(await final.count(), 1);
      assert.equal(await final.getAttribute("data-terminal-revision"), "1");
      assert.deepEqual(sends, ["First question"]);
      await assertNoCompletionError();
    } finally {
      await browser.close();
    }
  });
}

test("the new Stream draft can be discarded or retried without creating a tab early", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const firstRequest = Promise.withResolvers();
  const firstSave = Promise.withResolvers();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(5_000);
    const catalog = snapshot();
    const workspace = catalog.workspaces[0];
    const models = [defaultModel, chosenModel].map(value => ({ value, label: value }));
    Object.assign(catalog.settings, { provider: "claude", models,
      providerModelDefaults: { codex: { model: chosenModel, revision: 1 } },
      modelOptionsByProvider: { codex: models, claude: [{ value: "opus", label: "Opus" }] } });
    const diagnostics = await openFixture(page, { fixtureSnapshot: catalog, surface: "browser", localWeb: true });
    const creates = [];
    let threadRequests = 0;
    await page.route(url => url.pathname === "/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action === "new-task") threadRequests += 1;
      if (action !== "create-stream") return route.fallback();
      creates.push(params);
      if (creates.length === 1) {
        firstRequest.resolve();
        await firstSave.promise;
        return route.fulfill({ json: { ok: false, error: "Попробуй ещё раз" } });
      }
      const stream = { id: params.creationId, name: params.name, ordinal: 3, threads: [],
        settings: params.settings, developerRules: { content: params.rules } };
      workspace.streams.push(stream);
      catalog.version = "new-stream-retry-confirmed";
      await page.evaluate(value => { window.__agentHubFixture.snapshot = value; }, catalog);
      return route.fulfill({ json: { ok: true, result: { ...catalog, createdStream: stream } } });
    });

    const open = () => page.locator('[data-action="stream-create"]:visible').first().click();
    const card = page.getByRole("dialog", { name: "Новый поток" });
    const confirm = page.getByRole("dialog", { name: "Сохранить новый поток?" });
    const name = card.getByRole("textbox", { name: "Наименование" });
    const rules = card.locator("[data-dialog-stream-rules]");
    const model = card.locator('select[data-dialog-options="model"]');
    const submit = card.locator("[data-stream-card-submit]");
    const previousUrl = page.url();

    await open();
    assert.equal(await card.getByRole("button", { name: "Codex", exact: true }).getAttribute("aria-pressed"), "true");
    assert.equal(await model.inputValue(), chosenModel);
    await name.fill("Отменённый поток");
    await card.getByRole("button", { name: "Отмена", exact: true }).click();
    await card.waitFor({ state: "hidden" });
    assert.equal(await confirm.isVisible(), false);
    await open();
    await page.keyboard.press("Escape");
    await confirm.getByRole("button", { name: "Не сохранять", exact: true }).click();
    await card.waitFor({ state: "hidden" });
    assert.equal(page.url(), previousUrl);
    assert.deepEqual(creates, []);
    assert.equal(workspace.streams.length, 2);

    await open();
    await name.fill("Новый Claude");
    await rules.fill("Начальные правила");
    await card.getByRole("button", { name: "Claude", exact: true }).click();
    assert.equal(await model.inputValue(), "opus");
    await card.locator("[data-dialog-settings-close]").click();
    await confirm.getByRole("button", { name: "Продолжить редактирование" }).click();
    assert.equal(await name.inputValue(), "Новый Claude");
    assert.equal(await rules.inputValue(), "Начальные правила");
    assert.deepEqual(creates, []);

    await submit.evaluate(button => { button.click(); button.click(); });
    await firstRequest.promise;
    assert.equal(creates.length, 1);
    assert.equal(page.url(), previousUrl);
    firstSave.resolve();
    await card.getByRole("alert").getByText("Попробуй ещё раз").waitFor();
    assert.equal(await model.inputValue(), "opus");
    assert.equal(await name.inputValue(), "Новый Claude");
    assert.equal(await rules.inputValue(), "Начальные правила");
    assert.equal(workspace.streams.length, 2);
    await submit.click();
    await card.waitFor({ state: "hidden" });
    await page.waitForURL(/#\/chat\/stream\//u);
    assert.equal(creates.length, 2);
    assert.equal(creates[0].creationId, creates[1].creationId);
    assert.equal(creates[1].name, "Новый Claude");
    assert.equal(creates[1].rules, "Начальные правила");
    assert.equal(creates[1].settings.provider, "claude");
    assert.equal(creates[1].settings.model, "opus");
    assert.equal(threadRequests, 0);
    assert.equal(workspace.streams.length, 3);
    assert.deepEqual(diagnostics, []);
  } finally {
    firstSave.resolve();
    await browser.close();
  }
});
