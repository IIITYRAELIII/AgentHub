import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("Stream snapshots preserve the rendered cards for selection metadata and show visible changes", { timeout: 20_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(5000);
    const current = snapshot();
    const task = current.tasks[0];
    const stream = current.workspaces[0].streams[0];
    const models = [{ value: "gpt-test", label: "Initial model" }, { value: "gpt-next", label: "Next model" }];
    const reasoning = [{ value: "medium", label: "Medium" }, { value: "high", label: "High" }];
    task.model = "gpt-test";
    stream.settings = { provider: "codex", model: "gpt-test", reasoning: "medium", mode: "default" };
    Object.assign(current.settings, {
      models, modelOptionsByProvider: { codex: models },
      reasoningOptions: reasoning, reasoningOptionsByProvider: { codex: reasoning },
      modeOptions: [{ value: "default", label: "Work" }, { value: "plan", label: "Plan" }],
    });
    const errors = await openFixture(page, { fixtureSnapshot: current, surface: "web", localWeb: true });
    const model = label => page.locator(`[data-stream-header-model][title="${label}"]`);
    await model("Initial model").waitFor();

    await page.evaluate(() => {
      const surfaces = ["[data-task-list]", "[data-stream-tabs]", "[data-stream-chat-header]", "[data-chat-log]"];
      const observer = new MutationObserver(() => {});
      for (const selector of surfaces) {
        observer.observe(document.querySelector(selector), { childList: true, subtree: true });
      }
      const api = window.AgentHub;
      const setTasks = api.setTasks;
      window.snapshotCardUpdates = [];
      api.setTasks = function (...args) {
        observer.takeRecords();
        const result = setTasks.apply(this, args);
        window.snapshotCardUpdates.push(observer.takeRecords().length);
        return result;
      };
    });

    async function publish(version, history) {
      current.version = version;
      await page.evaluate(({ value, history }) => {
        window.snapshotCardUpdates.length = 0;
        window.__agentHubFixture.snapshot = value;
        if (history) window.__agentHubFixture.history = history;
        document.querySelector("[data-provider-connection-retry]").click();
      }, { value: current, history });
      await page.waitForFunction(() => window.snapshotCardUpdates.length > 0);
    }

    Object.assign(current.selected, { reasoning: "High", mode: "Plan" });
    await publish("selection-metadata");
    assert.deepEqual(await page.evaluate(() => window.snapshotCardUpdates), [0]);

    stream.settings.model = "gpt-next";
    await publish("changed-model");
    await model("Next model").waitFor();

    const binding = { provider: "codex", streamId: "stream-a", threadId: "thread-a" };
    const answer = "A fresh final from the selected Stream";
    const final = {
      ...binding, turnId: "turn-final", revision: 1, status: "completed", completedAt: new Date().toISOString(),
    };
    Object.assign(task, {
      latestFinal: final, readyAnswers: [final], unread: true,
      lastAnswer: answer, lastAnswerTurnId: final.turnId, lastAnswerRevision: final.revision,
    });
    await publish("new-final", {
      ...binding, start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "final-history",
      items: [{
        id: final.turnId, status: "completed", completed: true, terminalRevision: final.revision,
        messages: [{ role: "agent", itemId: "final-item", phase: "final", text: answer }],
      }],
    });
    await page.locator("[data-chat-log]").getByText(answer, { exact: true }).waitFor();

    await page.locator("[data-dialog-settings-toggle]").click();
    const card = page.locator("[data-dialog-settings]");
    const reasoningPicker = card.locator('[data-dialog-options="reasoning"]');
    const modePicker = card.locator('[data-dialog-options="mode"]');
    assert.equal(await reasoningPicker.inputValue(), "medium");
    assert.equal(await modePicker.inputValue(), "default");
    await reasoningPicker.selectOption("high", { force: true });
    await modePicker.selectOption("plan", { force: true });
    await page.route("**/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action !== "update-stream-settings") return route.fallback();
      Object.assign(stream.settings, params.settings);
      current.version = "saved-settings";
      await route.fulfill({ json: { ok: true, result: current } });
    });
    const saved = page.waitForRequest(request => request.postDataJSON()?.action === "update-stream-settings");
    await card.locator("[data-stream-card-submit]").click();
    const { streamId, settings, mergeSettings } = (await saved).postDataJSON().params;
    assert.deepEqual({ streamId, settings, mergeSettings }, {
      streamId: "stream-a", settings: { reasoning: "high", mode: "plan" }, mergeSettings: true,
    });
    await card.waitFor({ state: "hidden" });
    await page.locator("[data-dialog-settings-toggle]").click();
    assert.equal(await reasoningPicker.inputValue(), "high");
    assert.equal(await modePicker.inputValue(), "plan");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
