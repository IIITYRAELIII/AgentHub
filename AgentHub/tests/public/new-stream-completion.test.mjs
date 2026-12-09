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

for (const terminalArrival of ["creation", "settings close"]) {
  test(`new Codex Stream handles a cold terminal snapshot during ${terminalArrival}`, { timeout: 30_000 }, async () => {
    const catalog = snapshot();
    const { workspaceId } = catalog.tasks[0];
    const models = [defaultModel, chosenModel].map(value => ({ value, label: value }));
    Object.assign(catalog.settings, { model: defaultModel, models, modelOptionsByProvider: { codex: models } });
    const workspace = catalog.workspaces[0];
    const stream = { id: streamId, name: "Fresh Codex fixture", ordinal: 3, threads: [],
      settings: { provider: "codex", model: defaultModel } };
    const task = { provider: "codex", threadId, streamId, workspaceId, title: stream.name, selected: true };
    const settingsWrites = [];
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
            workspace.streams.push(stream);
            if (terminalArrival === "creation") completeTask(catalog.tasks[1], "neighbor-turn", "Neighbor answer");
            result = { createdStream: stream };
            break;
          case "update-stream-settings":
            assert.equal(params.streamId, streamId);
            settingsWrites.push(params.settings.model);
            stream.settings = { ...stream.settings, ...params.settings };
            if (terminalArrival === "settings close") {
              completeTask(catalog.tasks[1], "neighbor-turn", "Neighbor answer");
            }
            result = {};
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
      assert.deepEqual(settingsWrites, []);
      await settings.locator("[data-dialog-settings-close]").click();
      const closing = page.waitForResponse(response => response.url().endsWith("/api/control")
        && response.request().postDataJSON()?.action === "update-stream-settings");
      await page.locator("[data-settings-close-confirm]").getByRole("button", { name: "Да", exact: true }).click();
      await closing;
      await settings.waitFor({ state: "hidden" });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await assertNoCompletionError();
      assert.deepEqual(settingsWrites, [chosenModel]);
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
