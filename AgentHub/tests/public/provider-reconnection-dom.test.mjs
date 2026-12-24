import assert from "node:assert/strict";
import test from "node:test";
import { providerConnectionView, setProviderConnection } from "../../src/domain/provider-turn-connection.mjs";
import { launchBrowser, setSelectedTask, snapshot } from "./composer-production.fixture.mjs";
import { openClientEventFixture } from "./client-event.fixture.mjs";

for (const [surface, width] of [["vscode", 1366], ["browser", 390]]) {
  test(`the ${surface} shows the exact live retry through reload and Stream changes`, { timeout: 35_000 }, async t => {
    const browser = await launchBrowser();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(7_500);
    const run = {
      id: "run-a", threadId: "thread-a", turnId: "turn-a", provider: "codex", status: "running",
      clientUserMessageId: "original-input", startedAt: new Date().toISOString(),
      operationKind: "user-turn", projectionState: "active", prompt: "Original question",
      stage: "Готовит ответ", response: "Partial response before retry",
      providerStart: { state: "observed", turnId: "turn-a", acceptedAt: new Date().toISOString() },
    };
    const project = (version, observing = true) => {
      const state = snapshot();
      state.version = version;
      if (observing) Object.assign(state.tasks[0], {
        running: true, runId: run.id, turnId: run.turnId,
        run: { ...structuredClone(run), providerConnection: providerConnectionView(run) },
      });
      return state;
    };
    setProviderConnection(run, { state: "retrying", reason: "timeout", attempt: 3, limit: 5, transport: "WebSocket" });
    const diagnostics = await openClientEventFixture(page, {
      fixtureSnapshot: project("retry-original"),
      fixtureHistory: { provider: "codex", threadId: "thread-a", streamId: "stream-a",
        start: 0, end: 1, total: 1, messageTotal: 1, version: "retry-history",
        items: [{ id: run.turnId, active: true, prompt: run.prompt, startedAt: run.startedAt,
          messages: [{ role: "user", itemId: "original-user", clientUserMessageId: run.clientUserMessageId, text: run.prompt }] }],
      },
      surface, localWeb: surface === "browser", followSelection: true,
    });
    const enterMobileChat = async () => {
      const tab = page.locator("[data-mobile-button='chat']");
      if (width < 600 && await tab.isVisible()) await tab.click();
    };
    await enterMobileChat();
    const status = page.locator("[data-live-stage]:visible");
    const card = status.locator("xpath=ancestor::article[1]");
    const retryLabel = "Провайдер не ответил вовремя · Codex · Переподключение · попытка 3/5 · WebSocket";
    await status.filter({ hasText: retryLabel }).waitFor();
    assert.match(await card.innerText(), /Partial response before retry/u);
    await page.reload({ waitUntil: "load" });
    await enterMobileChat();
    await status.filter({ hasText: retryLabel }).waitFor();
    const select = async id => {
      if (surface === "vscode") return setSelectedTask(page, id);
      await page.evaluate(id => { location.hash = `#/chat/stream/${id}`; }, id);
      await page.waitForFunction(id => document.querySelector("[data-chat-pane]")?.dataset.streamChatTaskId === id, id);
    };
    await select("stream-b");
    await status.filter({ hasText: retryLabel }).waitFor({ state: "hidden" });
    await select("stream-a");
    await status.filter({ hasText: retryLabel }).waitFor();
    const apply = value => page.evaluate(snapshot => {
      window.__agentHubFixture.snapshot = snapshot;
      localStorage.setItem("fixture:snapshot", JSON.stringify(snapshot));
      return window.__dispatchClientFixture("connection:retry");
    }, value);

    setProviderConnection(run, { state: "switching-http", attempt: 1, transport: "HTTP" });
    await apply(project("retry-http"));
    await status.filter({ hasText: "Перехожу на HTTP · попытка 1 · WebSocket → HTTP" }).waitFor();
    setProviderConnection(run, null);
    run.response += ". Continued in the same response";
    await apply(project("continued"));
    await status.filter({ hasText: "Перехожу на HTTP" }).waitFor({ state: "hidden" });
    await status.waitFor({ state: "visible" });
    assert.match(await card.innerText(), /Partial response before retry\. Continued in the same response/u);

    await apply(project("completed", false));
    await card.waitFor({ state: "hidden" });
    assert.deepEqual(diagnostics, []);
  });
}
