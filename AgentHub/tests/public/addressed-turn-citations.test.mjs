import assert from "node:assert/strict";
import test from "node:test";
import { fitTaskHistoryPayload } from "../../src/domain/response-budget.mjs";
import { createDesktopTaskHistoryFactory } from "../../src/interfaces/desktop/desktop-task-history.mjs";
import { DesktopTaskService } from "../../src/interfaces/desktop/desktop-task-service.mjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("an addressed completed turn outside the page opens its citation and hands off to pagination", { timeout: 35_000 },
  () => checkAddressedCitationAfterPagination("final"));
test("a paginated commentary item cannot inherit the addressed final citation", { timeout: 35_000 },
  () => checkAddressedCitationAfterPagination("commentary"));

async function checkAddressedCitationAfterPagination(pagedPhase) {
  const initial = snapshot();
  const binding = initial.tasks[0];
  const { provider, threadId } = binding;
  const turnId = "older-cited-turn";
  const user = {
    role: "user", itemId: "exact-quoted-request", clientUserMessageId: "exact-citation-batch",
    turnUserSlot: "root", text: "Question with a quote",
    responseAnnotations: [{ text: "Addressed source fragment", annotation: "Exact comment" }],
  };
  const label = "Цитата 1";
  const final = {
    role: "agent", itemId: turnId + ":rollout-agent:final", phase: "final_answer", text: label,
    responseAnnotationReferences: [{
      index: 1, position: { start: 0, end: label.length },
      target: { clientUserMessageId: user.clientUserMessageId, explicitBatch: true, batchScoped: true },
    }],
  };
  const completed = (id, index, messages) => ({
    id, status: "completed", completed: true, terminalRevision: 1, messages,
    startedAt: new Date(Date.UTC(2026, 10, 30, 0, index)).toISOString(),
    completedAt: new Date(Date.UTC(2026, 10, 30, 0, index, 30)).toISOString(),
  });
  const target = completed(turnId, 0, [user, final]);
  // Both the addressed open and the normal viewport buffer exclude the target.
  const turns = [target, ...Array.from({ length: 30 }, (_, i) =>
    completed("recent-" + i, i + 1, [{
      role: "agent", itemId: "recent-final-" + i, phase: "final_answer", text: "Recent turn " + i,
    }]))];
  const calls = { pages: [], focused: [], opened: [] };
  const olderPage = Promise.withResolvers();
  const taskHistory = createDesktopTaskHistoryFactory({
    selection: { activeProvider: () => provider, threadId: () => threadId, chatId: () => null },
    catalog: { entries: () => initial.tasks, threadsForStream: () => [binding] },
    historyReader: {
      read: () => assert.fail("addressed open must not scan the Thread"),
      readPage: async (_bindings, { before, limit }) => {
        calls.pages.push(before ?? null);
        if (before) await olderPage.promise;
        const end = before ?? turns.length;
        const start = Math.max(0, end - limit);
        const items = turns.slice(start, end).map(turn => ({ provider, threadId, turn: structuredClone(turn) }));
        const pagedFinal = before && items.find(item => item.turn.id === turnId)?.turn.messages[1];
        if (pagedFinal) {
          pagedFinal.phase = pagedPhase;
          delete pagedFinal.responseAnnotationReferences;
        }
        return { total: turns.length, messageTotal: turns.length + 1, start, end, items };
      },
      readTurn: identity => {
        calls.focused.push(identity);
        return identity.provider === provider && identity.threadId === threadId && identity.turnId === turnId
          ? structuredClone(target) : null;
      },
    },
    runs: { forTask: () => null },
    historyMerger: { mergeActive() {}, mergeCompleted() {} },
    responseBudget: { fit: fitTaskHistoryPayload },
  });
  const service = new DesktopTaskService({
    catalog: () => initial.tasks, refreshCatalog: async () => initial.tasks,
    currentThread: () => binding, threadsForStream: () => [binding],
    activateBinding: async () => ({ changed: true }), snapshot: async () => initial, taskHistory,
    commandTaskTarget: value => value, samePath: (left, right) => left === right, chatId: () => null,
    readTurn: async () => ({
      taskThreadId: threadId, body: final.text, prompt: user.text, status: "completed",
      startedAt: target.startedAt, completedAt: target.completedAt, terminalRevision: 1,
    }),
    dispatchCommand: (_name, params) => service.select(params),
  });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(7_500);
    const errors = await openFixture(page, { fixtureSnapshot: initial, surface: "browser", localWeb: true });
    await page.route("**/api/control", async route => {
      const request = route.request().postDataJSON();
      if (request.action !== "open-turn" && request.action !== "task-history") return route.fallback();
      let result;
      if (request.action === "open-turn") {
        const start = calls.pages.length;
        result = await service.openTurn(request.params);
        calls.opened.push({ pageReads: calls.pages.length - start, inPage: result.history.items.some(item => item.id === turnId),
          focus: result.history.focusedItem?.id });
      } else {
        result = await taskHistory(request.params);
      }
      await route.fulfill({ json: { ok: true, result } });
    });
    const hash = "#/chat/codex/thread-a/turn/thread-a/" + turnId;
    await page.evaluate(hash => { location.hash = hash; }, hash);
    const agent = page.locator('[data-chat-log] [data-turn-id="' + turnId + '"][data-role="agent"]');
    const citation = agent.locator("button[data-response-citation-target]");
    const quote = page.locator('[data-item-id="' + user.itemId + '"] .msg-annotation-content.is-citation-target');
    const check = async () => {
      await agent.waitFor();
      assert.equal(await agent.getAttribute("data-item-id"), final.itemId);
      await citation.click();
      await quote.getByText(user.responseAnnotations[0].text, { exact: true }).waitFor();
      assert.equal(await agent.count(), 1);
    };
    await check();
    assert.deepEqual(calls.opened[0], { pageReads: 1, inPage: false, focus: turnId });
    const [focusedRead] = calls.focused;
    assert.deepEqual({ provider: focusedRead.provider, threadId: focusedRead.threadId, turnId: focusedRead.turnId },
      { provider, threadId, turnId });
    await page.reload();
    await check();
    await page.locator("[data-history-load]").evaluate(button => {
      if (!button.disabled && !button.closest("[hidden]")) button.click();
    });
    olderPage.resolve();
    await page.waitForFunction(() => document.querySelector("[data-history-loader]")?.hidden === true);
    assert.ok(calls.pages.some(before => before > 0));
    if (pagedPhase === "commentary") {
      await agent.waitFor();
      assert.equal(await agent.getAttribute("data-item-id"), final.itemId);
      assert.equal(await citation.count(), 0);
      assert.equal(await agent.count(), 1);
    } else await check();
    assert.deepEqual(errors, []);
  } finally {
    olderPage.resolve();
    await browser.close();
  }
}
