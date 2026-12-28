import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createAttachmentStorageName } from "../../src/domain/attachment-files.mjs";
import { fitTaskHistoryPayload } from "../../src/domain/response-budget.mjs";
import { turnActivityPreview, turnActivitySeries } from "../../src/domain/run-activity.mjs";
import { createDesktopTaskHistoryFactory } from "../../src/interfaces/desktop/desktop-task-history.mjs";
import { DesktopTaskService } from "../../src/interfaces/desktop/desktop-task-service.mjs";
import { MiniAppServer } from "../../src/interfaces/web/mini-app-server.mjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("an addressed completed turn outside the page opens its citation and hands off to pagination", { timeout: 35_000 },
  () => checkAddressedCitationAfterPagination("final"));
test("a paginated commentary item cannot inherit the addressed final citation", { timeout: 35_000 },
  () => checkAddressedCitationAfterPagination("commentary"));

test("a range citation opens the exact user message in the previous Thread", { timeout: 35_000 }, async () => {
  const provider = "codex";
  const threadId = "previous-thread";
  const turnId = "previous-turn";
  const itemId = "original-user";
  const clientUserMessageId = "original-command";
  const quote = "Same fragment";
  const text = `${quote}. Before the second ${quote}.`;
  const hash = value => "sha256:" + createHash("sha256").update(value).digest("hex");
  const identity = { provider, threadId, turnId, itemId, role: "user",
    messageKey: ["client", provider, threadId, clientUserMessageId, "user"].join("\u001f"), clientUserMessageId };
  const source = { version: 1, ...identity, surfaceKind: "message-body", surfaceIndex: 0,
    start: text.lastIndexOf(quote), end: text.lastIndexOf(quote) + quote.length,
    contentHash: hash(JSON.stringify({ version: 1, ...identity, turnId: "", itemId: "", text, reasoning: "", activityGroups: [] })),
    surfaceHash: hash(text), selectionHash: hash(quote) };
  await checkRetainedUserRange({ source, originalText: text, quote });
});

async function checkRetainedUserRange({ source, originalText, quote }) {
  const catalog = snapshot();
  const binding = catalog.tasks[0];
  const { provider, streamId, threadId: headThreadId } = binding;
  const replyItemId = "reply-final";
  const label = "Цитата 1";
  catalog.workspaces[0].streams[0].threads = [{ id: source.threadId }, { id: headThreadId }];
  const completed = (id, threadId, messages) => ({ id, provider, threadId, status: "completed", completed: true,
    terminalRevision: 1, startedAt: "2026-12-01T10:00:00Z", completedAt: "2026-12-01T10:00:05Z", messages });
  const quoted = completed("reply-turn", headThreadId, [
    { role: "user", itemId: "reply-user", clientUserMessageId: "reply-command", turnUserSlot: "root", text: "Check this",
      responseAnnotations: [{ text: quote, annotation: "Check this", source }] },
    { role: "agent", itemId: replyItemId, phase: "final", text: label,
      responseAnnotationReferences: [{ index: 1, position: { start: 0, end: label.length },
        target: { explicitBatch: true, batchScoped: true, clientUserMessageId: "reply-command" } }] },
  ]);
  const history = { provider, threadId: headThreadId, streamId, items: [quoted],
    start: 0, end: 1, total: 1, messageTotal: 2, nextBefore: null, version: "head" };
  const user = { role: "user", itemId: source.itemId, clientUserMessageId: source.clientUserMessageId, text: originalText };
  const sameText = { ...user, itemId: "neighbor-user", clientUserMessageId: "neighbor-command" };
  const browser = await launchBrowser();
  try {
    for (const scenario of ["exact", "neighbor-only", "changed-body"]) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(5_000);
      try {
        const reads = [];
        const taskHistory = createDesktopTaskHistoryFactory({
          selection: { activeProvider: () => provider, threadId: () => headThreadId, chatId: () => null },
          catalog: { entries: () => catalog.tasks, threadsForStream: () => [{ ...binding, threadId: source.threadId }, binding] },
          historyReader: {
            read: () => assert.fail("the citation must not scan the provider Thread"),
            readPage: async () => ({ total: 0, messageTotal: 0, start: 0, end: 0, items: [] }),
            readTurn: identity => {
              reads.push(identity);
              const messages = scenario === "neighbor-only" ? [sameText] : [
                scenario === "changed-body" ? { ...user, text: user.text + " Changed." } : user,
                sameText,
              ];
              return completed(source.turnId, source.threadId, messages);
            },
          },
          runs: { forTask: () => null }, historyMerger: { mergeActive() {}, mergeCompleted() {} },
          responseBudget: { fit: fitTaskHistoryPayload },
        });
        await openFixture(page, { fixtureOrigin: "http://127.0.0.1",
          fixtureSnapshot: catalog, fixtureHistory: history, focusedHistoryReader: taskHistory });
        const answer = page.locator(`[data-item-id="${replyItemId}"]`);
        await answer.locator("button[data-response-citation-target]").click();
        const original = page.locator(`[data-item-id="${source.itemId}"]`);
        assert.equal(await original.count(), 0);
        await page.locator(".msg-annotation-content.is-citation-target[data-response-annotation-source]").click();
        const highlight = original.locator(".msg-source-citation-highlight");
        const refusal = page.getByText("Не удалось подтвердить исходный фрагмент цитаты.", { exact: true });
        await highlight.or(refusal).waitFor();
        assert.deepEqual(reads.map(({ provider, threadId, turnId }) => ({ provider, threadId, turnId })),
          [{ provider, threadId: source.threadId, turnId: source.turnId }]);
        if (scenario !== "exact") {
          assert.equal(await refusal.isVisible(), true);
          assert.equal(await original.count(), 0);
          assert.equal(await page.locator('[data-item-id="neighbor-user"]').count(), 0);
          continue;
        }
        assert.equal(await original.count(), 1);
        assert.equal(await highlight.textContent(), quote);
        assert.equal(await page.locator('[data-item-id="neighbor-user"] .msg-source-citation-highlight').count(), 0);
        assert.equal(await highlight.evaluate(node => {
          const before = document.createRange();
          before.selectNodeContents(node.closest(".msg-body"));
          before.setEndBefore(node);
          return before.toString().length;
        }), source.start);
        assert.equal(await answer.count(), 1);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
}

test("a cold addressed turn keeps its exact focus until the first catalog arrives", { timeout: 30_000 }, async () => {
  const catalog = snapshot();
  const { provider, threadId, streamId } = catalog.tasks[0];
  const turnId = "old-direct-target";
  const label = "Цитата 1";
  const source = { role: "user", itemId: "old-source", clientUserMessageId: "old-direct-command",
    turnUserSlot: "root", text: "Old request",
    responseAnnotations: [{ text: "Exact source", annotation: "Exact comment" }] };
  const final = { role: "agent", itemId: "old-final", phase: "final", text: label,
    responseAnnotationReferences: [{ index: 1, position: { start: 0, end: label.length },
      target: { explicitBatch: true, batchScoped: true, clientUserMessageId: source.clientUserMessageId } }] };
  const turn = (id, offset, messages) => ({
    id, provider, threadId, status: "completed", completed: true, terminalRevision: 1,
    startedAt: new Date(Date.UTC(2026, 11, 1, 0, offset)).toISOString(),
    completedAt: new Date(Date.UTC(2026, 11, 1, 0, offset, 20)).toISOString(), messages,
  });
  const recent = Array.from({ length: 20 }, (_, index) => turn("recent-" + index, index + 1, [
    { role: "user", itemId: "request-" + index, text: "New request " + index },
    { role: "agent", itemId: "answer-" + index, phase: "final", text: "New answer " + index },
  ]));
  const focusedItem = turn(turnId, 0, [source, final]);
  const history = { provider, threadId, streamId, items: recent, focusedItem,
    start: 1, end: 21, total: 21, messageTotal: 42, nextBefore: 1, version: "recent-history" };
  catalog.tasks[0].context = { compaction: { operationId: "recent-compaction", status: "failed",
    completedAt: "2026-12-01T00:21:00.000Z" } };
  const allowCatalog = Promise.withResolvers();
  const catalogRequested = Promise.withResolvers();
  const calls = { open: 0, history: [] };
  const secret = "g".repeat(43);
  const server = new MiniAppServer({
    host: "127.0.0.1", port: 0, localAccessSecret: secret,
    journalDatabase: { subscribe: () => () => {} },
    health: { snapshot: () => ({ live: true, ready: true, status: "ready" }) },
    controlHandler: async ({ action, params }) => {
      if (action === "open-turn") {
        calls.open++;
        assert.equal(params.turnId, turnId);
        return { snapshot: null, snapshotDeferred: true, history,
          focusedTurn: { provider, taskThreadId: threadId, turnThreadId: threadId, turnId,
            status: "completed", terminalRevision: 1 } };
      }
      if (action === "snapshot") {
        catalogRequested.resolve();
        await allowCatalog.promise;
        return catalog;
      }
      if (action === "task-history") {
        if (params.streamId !== streamId) return {};
        calls.history.push({ before: params.before, focusTurnId: params.focusTurnId,
          annotationSource: Boolean(params.annotationSource) });
        return { ...history, items: [focusedItem], focusedItem: null, start: 0, end: 1, nextBefore: null };
      }
      if (action === "runtime-health") return { ok: true, ready: true };
      return {};
    },
  });
  let browser;
  try {
    const { url } = await server.start();
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 1320, height: 900 } });
    assert.equal((await context.request.post(url + "api/local-session", {
      headers: { Authorization: "local " + secret }, data: {},
    })).status(), 200);
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
    await page.goto(url + "#/chat/codex/" + threadId + "/turn/" + threadId + "/" + turnId);
    await catalogRequested.promise;
    assert.equal(calls.open, 1);
    assert.equal(await page.locator("[data-chat-log] [data-turn-id]").count(), 0);
    allowCatalog.resolve();
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      const answer = page.locator('[data-chat-log] [data-item-id="old-final"]');
      await answer.waitFor();
      assert.equal(await answer.evaluate(node => document.activeElement === node), true);
      await answer.locator("button[data-response-citation-target]").click();
      await page.locator('[data-item-id="old-source"] .msg-annotation-content.is-citation-target')
        .getByText("Exact source", { exact: true }).waitFor();
      assert.equal(await answer.count(), 1);
      assert.equal(calls.open, reload ? 2 : 1);
      await page.waitForFunction(() => document.querySelector("[data-history-loader]")?.hidden);
      assert.deepEqual(calls.history, Array.from({ length: reload ? 2 : 1 }, () => ({
        before: 1, focusTurnId: undefined, annotationSource: false,
      })));
    }
    assert.deepEqual(errors, []);
  } finally {
    allowCatalog.resolve();
    await browser?.close();
    await server.close();
  }
});

async function checkAddressedCitationAfterPagination(pagedPhase) {
  const initial = snapshot();
  const binding = initial.tasks[0];
  binding.projectRoot = "C:/hub/data/task-worktrees/task/repo";
  const artifact = "/C:/hub/data/task-artifacts/task/CHECKS.log";
  const { provider, threadId } = binding;
  const turnId = "older-cited-turn";
  const user = {
    role: "user", itemId: "exact-quoted-request", clientUserMessageId: "exact-citation-batch",
    turnUserSlot: "root", text: "Question with a quote",
    responseAnnotations: [{ text: "Addressed source fragment", annotation: "Exact comment" }],
  };
  const label = "Цитата 1";
  const final = {
    role: "agent", itemId: turnId + "-native-final", phase: "final_answer",
    text: label + "\n\n[CHECKS.log](" + artifact + ")",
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
        const pagedTurn = before && items.find(item => item.turn.id === turnId)?.turn;
        if (pagedTurn) {
          const [pagedUser, pagedFinal] = pagedTurn.messages;
          pagedFinal.phase = pagedPhase;
          delete pagedFinal.responseAnnotationReferences;
          if (pagedPhase === "final") delete pagedUser.responseAnnotations;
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
    retainedManagedThread: (key) => key.provider === provider && key.threadId === threadId
      && (!key.streamId || key.streamId === binding.streamId) ? binding : null,
    activateBinding: async () => ({ changed: true }), snapshot: async () => initial, taskHistory,
    commandTaskTarget: value => value, samePath: (left, right) => left === right, chatId: () => null,
    readTurn: async (key) => key.provider === provider && key.threadId === threadId && key.turnId === turnId ? ({
      ...key, taskThreadId: threadId, projectRoot: "C:/workspace", body: final.text, prompt: user.text, status: "completed",
      startedAt: target.startedAt, completedAt: target.completedAt, terminalRevision: 1,
    }) : null,
    searchMessage: (key) => key.provider === provider && key.threadId === threadId && key.turnId === turnId
      && key.itemId === final.itemId ? { ...key, turnThreadId: threadId, role: final.role,
      text: final.text, attachmentNames: [] } : null,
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
    const turnHash = "#/chat/codex/thread-a/turn/thread-a/" + turnId;
    const hash = pagedPhase === "commentary" ? turnHash + "/message/agent/" + final.itemId : turnHash;
    await page.evaluate(hash => { location.hash = hash; }, hash);
    const agent = page.locator('[data-chat-log] [data-turn-id="' + turnId + '"][data-role="agent"]');
    const citation = agent.locator("button[data-response-citation-target]");
    const quote = page.locator('[data-item-id="' + user.itemId + '"] .msg-annotation-content.is-citation-target');
    const check = async () => {
      await agent.waitFor();
      assert.equal(await agent.getAttribute("data-item-id"), final.itemId);
      assert.equal(await agent.getByRole("link", { name: "CHECKS.log" }).getAttribute("href"),
        "vscode://file" + artifact);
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

for (const projection of ["legacy-outside-page", "legacy-sparse-page", "versioned-agent-only"]) {
  test(`addressed turn opens the original user image with ${projection}`, { timeout: 30_000 }, async () => {
    const initial = snapshot();
    const { provider, threadId, streamId } = initial.tasks[0];
    const turnId = "old-restored-image";
    const itemId = "user-command:restored-image";
    const attachmentId = "04dff530-14f8-4a48-b1df-16e8308af291--aW1hZ2UucG5n.png";
    const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const attachment = { id: attachmentId, name: "image.png", type: "image/png", isImage: true };
    const user = { role: "user", itemId, clientUserMessageId: "restored-client", turnUserSlot: "root",
      text: projection === "versioned-agent-only" ? "" : "Original user request", attachments: [attachment] };
    const final = { role: "agent", itemId: "original-answer", phase: "final", text: "Original answer" };
    const target = { id: turnId, provider, threadId, status: "failed", completed: true,
      terminalRevision: projection === "versioned-agent-only" ? 1 : null,
      startedAt: "2026-10-22T19:30:00.000Z", completedAt: "2026-10-22T19:33:00.000Z", messages: [user, final] };
    const neighbor = { ...target, id: "newer-turn", terminalRevision: 1,
      messages: [{ ...final, itemId: "newer-answer", text: "Newer answer" }] };
    const sparse = { ...target, messages: projection === "versioned-agent-only"
      ? [final] : [{ ...user, attachments: [] }, final] };
    const outside = projection === "legacy-outside-page";
    const envelope = { provider, threadId, streamId, start: 1, end: 2, total: 2,
      messageTotal: 3, nextBefore: 1, version: "recent" };
    const firstHistory = { ...envelope, items: [outside ? neighbor : sparse] };
    const older = Promise.withResolvers();
    const openedRoutes = [];
    const browser = await launchBrowser();
    try {
      for (const messageRoute of [false, true]) {
        const page = await browser.newPage({ viewport: { width: 1320, height: 900 } });
        page.setDefaultTimeout(5_000);
        const hash = "#/chat/codex/" + threadId + "/turn/" + threadId + "/" + turnId
          + (messageRoute ? "/message/user/" + encodeURIComponent(itemId) : "");
        const errors = await openFixture(page, {
          fixtureSnapshot: initial, fixtureHistory: firstHistory,
          surface: "browser", localWeb: true, initialHash: hash,
          ...(process.env.AGENT_HUB_TURN_TEST_ASSETS
            ? { webAppRoot: pathToFileURL(process.env.AGENT_HUB_TURN_TEST_ASSETS + "/") } : {}),
          beforeNavigation: async () => {
            await page.route("**/api/message-attachment/" + attachmentId + "*", route =>
              route.fulfill({ contentType: "image/png", body: image }));
            await page.route("**/api/control", async route => {
              const { action, params } = route.request().postDataJSON();
              let result;
              if (action === "open-turn") {
                assert.equal(params.turnId, turnId);
                openedRoutes.push(params.itemId || "");
                const focusedTurn = { provider, taskThreadId: threadId, turnThreadId: threadId,
                  turnId, terminalRevision: 1, status: "failed", startedAt: target.startedAt,
                  completedAt: target.completedAt, prompt: user.text, answer: final.text,
                  ...(messageRoute ? { messages: [user], focusItemId: itemId } : {}) };
                const focusedMessage = { provider, threadId, turnThreadId: threadId, turnId,
                  itemId, role: "user", attachmentNames: [attachment.name] };
                result = { snapshot: initial, history: { ...firstHistory, focusedItem: target }, focusedTurn,
                  ...(messageRoute ? { focusedMessage } : {}) };
              } else if (action === "task-history" && params.before === 1) {
                await older.promise;
                result = { ...envelope, items: [outside ? target : { ...neighbor, id: "earlier-turn" }],
                  start: 0, end: 1, nextBefore: null, version: "earlier" };
              } else if (action === "task-history") {
                result = firstHistory;
              } else if (action === "open-attachment") {
                assert.equal(params.id, attachmentId);
                result = { ...attachment, url: "/api/message-attachment/" + attachmentId };
              } else {
                return route.fallback();
              }
              await route.fulfill({ json: { ok: true, result } });
            });
          },
        });
        await page.locator('[data-item-id="' + final.itemId + '"]').waitFor();
        const card = page.locator('[data-chat-log] [data-item-id="' + itemId + '"][data-role="user"]');
        const thumbnail = card.locator(".attachment-image");
        await thumbnail.waitFor();
        assert.equal(await card.count(), 1);
        assert.equal(await thumbnail.count(), 1);
        await thumbnail.click();
        const viewer = page.locator("[data-attachment-viewer-image]");
        await page.waitForFunction(() => document.querySelector("[data-attachment-viewer-image]")?.naturalWidth > 0);
        assert.equal(await viewer.getAttribute("src"), "/api/message-attachment/" + attachmentId);
        await page.locator("[data-attachment-viewer-close]").click();
        if (!messageRoute) {
          older.resolve();
          await page.waitForFunction(() => document.querySelector("[data-history-loader]")?.hidden);
          assert.deepEqual(await page.locator('[data-chat-log] [data-turn-id="' + turnId + '"]')
            .evaluateAll(cards => cards.map(card => card.dataset.itemId)), [itemId, final.itemId]);
          assert.equal(await thumbnail.count(), 1);
        }
        assert.deepEqual(errors, []);
        await page.close();
      }
      assert.deepEqual(openedRoutes, ["", itemId]);
    } finally {
      older.resolve();
      await browser.close();
    }
  });
}

test("interrupted history keeps the full ordered transcript on a direct link and reload", { timeout: 30_000 }, async (t) => {
  const catalog = snapshot();
  const { provider, threadId, streamId } = catalog.tasks[0];
  const turnId = "interrupted-exact-turn";
  const attachmentDirectory = await mkdtemp(path.join(tmpdir(), "hub-interrupted-attachment-"));
  t.after(() => rm(attachmentDirectory, { recursive: true, force: true }));
  const attachmentName = "Original report.txt";
  const attachmentId = createAttachmentStorageName(attachmentName, "interrupted-history-fixture");
  const attachmentText = "Exact file from the saved clarification";
  await writeFile(path.join(attachmentDirectory, attachmentId), attachmentText);
  // IDs and timings deliberately disagree with the saved sequence.
  const quote = "Цитата 1";
  const messages = [
    { role: "user", itemId: "root", clientUserMessageId: "original", text: "Original request" },
    { role: "agent", itemId: "comment-z", phase: "commentary", text: "First commentary" },
    { role: "user", itemId: "steer", clientUserMessageId: "follow-up", text: "Original clarification",
      responseAnnotationRequest: "Original clarification",
      responseAnnotations: [{ text: "Saved citation source", annotation: "Saved citation note" }],
       attachments: [{ id: attachmentId, name: attachmentName, type: "text/plain" }] },
    { role: "agent", itemId: "comment-m", phase: "commentary", text: "Middle commentary" },
    { role: "system", itemId: "system-notice", text: "Saved system event" },
    { role: "user", itemId: "service", kind: "interstream", text: "Incoming service message" },
    { role: "agent", itemId: "partial", phase: "partial_answer", text: quote,
      responseAnnotationReferences: [{ index: 1, position: { start: 0, end: quote.length },
        target: { explicitBatch: true, batchScoped: true, clientUserMessageId: "follow-up" } }] },
    { role: "agent", itemId: "comment-a", phase: "commentary", text: "Last commentary" },
  ];
  const user = itemId => ({ itemId });
  const tool = (id, afterUser) => ({ id, label: id, type: "read", exchangeAfterUser: user(afterUser) });
  const reasoning = { id: "reasoning:native-reasoning", phase: "reasoning",
    sourceItemId: "native-reasoning", reasoning: "Exact retained reasoning excerpt.",
    exchangeAfterUser: user("root"), activities: [tool("Read original files", "root")] };
  const evidence = { messages, activityGroups: [
    reasoning,
    { id: "comment-z", sourceItemId: "comment-z", phase: "commentary", reasoning: "First commentary",
      exchangeAfterUser: user("root"), activities: [tool("Call after reply", "root"), tool("Call after clarification", "steer")] },
    { id: "comment-m", sourceItemId: "comment-m", phase: "commentary", reasoning: "Middle commentary",
      exchangeAfterUser: user("steer"), activities: [tool("Call after incoming message", "service")] },
    { id: "partial", sourceItemId: "partial", phase: "partial_answer", reasoning: quote, exchangeAfterUser: user("service") },
    { id: "comment-a", sourceItemId: "comment-a", phase: "commentary", reasoning: "Last commentary",
      exchangeAfterUser: user("service") },
  ] };
  const { series } = turnActivitySeries(evidence);
  const item = { id: turnId, provider, threadId, active: false, completed: false,
    status: "unknown", localExecutionInterrupted: true, terminalRevision: null,
    startedAt: "2026-12-20T12:00:00Z", messages,
    ...turnActivityPreview(evidence),
  };
  const secret = "h".repeat(43);
  const calls = { open: 0, activity: 0, trace: [], writes: [] };
  const newer = { id: "newer-turn", provider, threadId, completed: true,
    startedAt: "2026-12-20T12:06:00Z",
    messages: [{ itemId: "newer-root", role: "user", text: "Newer ordinary page",
      responseAnnotationRequest: "Newer ordinary page" }],
  };
  const history = () => {
    const items = item.terminalProjectionPending ? [newer] : [item, newer];
    return { provider, threadId, streamId, items, start: 0, end: items.length, total: items.length,
      messageTotal: items.reduce((count, turn) => count + turn.messages.length, 0), nextBefore: null,
      version: item.completed ? "terminal" : item.terminalProjectionPending ? "terminal-pending" : "interrupted" };
  };
  const server = new MiniAppServer({
    host: "127.0.0.1", port: 0, localAccessSecret: secret, attachmentDirectory,
    journalDatabase: { subscribe: () => () => {} },
    health: { snapshot: () => ({ live: true, ready: true, status: "ready" }) },
    controlHandler: async ({ action, params }) => {
      if (action === "snapshot") return catalog;
      if (action === "runtime-health") return { ok: true, ready: true };
      if (action === "open-task") return { history: history(), snapshot: catalog };
      if (action === "open-turn") {
        assert.equal(params.turnId, turnId);
        calls.open++;
        const addressed = params.itemId ? messages.find(message => message.itemId === params.itemId) : null;
        return { history: { ...history(), focusedItem: item }, snapshot: null, snapshotDeferred: true,
          historyContextDeferred: true, focusedTurn: { provider, taskThreadId: threadId, turnThreadId: threadId, turnId,
            ...(item.terminalProjectionPending ? {
              terminalRevision: 1, status: "completed", startedAt: item.startedAt, completedAt: "2026-12-20T12:05:00Z",
              prompt: "Original request", answer: "Native journal terminal",
            } : {}),
            ...(addressed ? { messages: [addressed] } : {}) },
          ...(addressed ? { focusedMessage: { provider, threadId, turnId, itemId: addressed.itemId, role: addressed.role } } : {}) };
      }
      if (action === "task-history" && params.tracePage) {
        calls.trace.push({
          provider: params.provider, threadId: params.threadId, streamId: params.streamId,
          turnId: params.tracePage.turnId, groupId: params.tracePage.groupId,
        });
        return { provider, threadId, tracePage: { turnId, groups: [reasoning] } };
      }
      if (action === "task-history" && params.activityPage) {
        assert.equal(params.activityPage.turnId, turnId);
        assert.equal(params.activityPage.scope, "series");
        const entries = series.get(params.activityPage.groupId);
        assert.ok(entries?.length);
        calls.activity++;
        return { provider, threadId, streamId, turnId, activityPage: {
          ...params.activityPage, groupId: params.activityPage.groupId ?? "",
          generation: "saved-trace", nextOffset: null, entries } };
      }
      if (action === "task-history") return history();
      if (["send-message", "cancel-task", "deferred-input"].includes(action)) calls.writes.push(action);
      return {};
    },
  });
  let browser;
  try {
    const { url } = await server.start();
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 1320, height: 900 } });
    assert.equal((await context.request.post(url + "api/local-session", {
      headers: { Authorization: "local " + secret }, data: {},
    })).status(), 200);
    const page = await context.newPage();
    page.setDefaultTimeout(7_500);
    await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
    const address = url + "#/chat/codex/" + threadId + "/turn/" + threadId + "/" + turnId;
    const chat = page.locator("[data-chat-log]");
    const rows = chat.locator('[data-turn-id="interrupted-exact-turn"][data-item-id]');
    const turnStack = chat.locator(":scope > *").filter({ has: page.locator(
      '[data-turn-id="interrupted-exact-turn"][data-item-id]'
    ) });
    const card = turnStack.locator(":scope > [data-retained-turn-transcript]");
    const disclosure = card.locator(":scope > details[data-turn-history]");
    const finalPlaceholder = chat.getByText("Ход прерван", { exact: true });
    const historyLayout = article => article.evaluate(node => {
      const head = node.querySelector(":scope > .msg-head");
      const disclosure = node.querySelector(":scope > details[data-turn-history]");
      const list = disclosure.querySelector(":scope > .turn-history-items");
      const summary = disclosure.querySelector(":scope > summary");
      const tool = list.querySelector(":scope > details.activity-feed > summary");
      const commentary = [...list.querySelectorAll("p")].find(p => p.textContent === "First commentary");
      const body = node.querySelector(":scope > .msg-body");
      const style = (element, ...properties) => {
        const values = getComputedStyle(element);
        return properties.map(name => values[name]);
      };
      const left = node.getBoundingClientRect().left;
      return {
        padding: style(node, "padding", "borderRadius"),
        width: node.getBoundingClientRect().width,
        header: style(head, "fontFamily", "fontSize", "marginBottom"),
        headerHeight: head.getBoundingClientRect().height,
        disclosure: style(summary, "fontFamily", "fontSize", "height"),
        list: style(list, "gap", "margin", "padding", "borderLeftWidth"),
        commentary: style(commentary, "fontFamily", "fontSize", "lineHeight", "color"),
        tool: style(tool, "fontFamily", "fontSize", "height"),
        body: style(body, "fontFamily", "fontSize", "lineHeight", "paddingLeft"),
        insets: [head, summary, commentary, tool, body].map(element => element.getBoundingClientRect().left - left),
      };
    });
    async function checkCard(interrupted = true) {
      await disclosure.locator(":scope > summary").waitFor();
       assert.equal(await turnStack.count(), 1);
       assert.equal(await card.count(), 1);
      assert.equal(await card.locator(":scope > .msg-head").count(), 1);
      assert.equal(await card.locator(":scope > .msg-agent").count(), 0);
      assert.equal(await card.locator('[data-turn-status="interrupted"]').count(), Number(interrupted));
      assert.equal(await finalPlaceholder.isVisible(), interrupted);
      assert.equal(await chat.locator("[data-answer-end]").count(), 0);
    }
    async function checkCollapsed(interrupted = true) {
      await checkCard(interrupted);
      assert.equal(await disclosure.evaluate(node => node.open), false);
      assert.equal(await rows.first().isVisible(), false);
    }
    async function checkTranscript(interrupted = true) {
      await checkCard(interrupted);
      await chat.getByText("Last commentary", { exact: true }).waitFor();
      const reply = disclosure.locator(".msg-agent");
      assert.equal(await reply.count(), 1);
      assert.equal(await reply.getAttribute("data-item-id"), "partial");
      assert.equal(await reply.getByText("Промежуточный ответ", { exact: true }).count(), 0);
      assert.equal(await reply.locator(":scope > .msg-head:empty:visible").count(), 0);
      assert.deepEqual(await card.locator("[data-item-id]").evaluateAll(nodes => nodes.map(node => node.dataset.itemId)),
         messages.map(message => message.itemId));
      for (const { text } of messages) if (text !== quote) assert.equal(await card.getByText(text, { exact: true }).count(), 1, text);
      const ids = Object.fromEntries([...series].map(([id, [activity]]) => [activity.id, id]));
       const visibleOrder = await disclosure.locator(".turn-history-items > *").evaluateAll(nodes => nodes.map(node =>
        node.dataset.traceGroupId ?? node.dataset.itemId ?? node.querySelector("[data-item-id]")?.dataset.itemId
          ?? node.querySelector(".turn-trace-reasoning")?.dataset.traceGroupId));
      assert.deepEqual(visibleOrder, [
        "root", reasoning.id, ids["Read original files"], "comment-z", ids["Call after reply"], "steer",
        ids["Call after clarification"], "comment-m", "system-notice", "service", ids["Call after incoming message"],
        "partial", "comment-a",
      ]);
    }
    await page.goto(address);
    await checkCollapsed();
    await page.locator("[data-retained-turn-transcript]:focus").waitFor();
    assert.equal(calls.open, 1);
    assert.equal(calls.activity, 0);
    await disclosure.locator(":scope > summary").click();
    await checkTranscript();
    const interruptedLayout = await historyLayout(card);
    const historyCount = locator => locator.locator(":scope > summary .activity-disclosure-count")
      .evaluate(node => Number(node.textContent.match(/\d+/u)?.[0]));
    assert.equal(await historyCount(disclosure), 13);
    assert.equal(calls.activity, 0);
    const clarification = card.locator('[data-item-id="steer"]');
    await clarification.getByRole("button", { name: `Открыть ${attachmentName}` }).click();
    const viewer = page.locator("[data-attachment-viewer]");
    await viewer.getByText(attachmentText, { exact: true }).waitFor();
    await viewer.locator("[data-attachment-viewer-close]").click();
    await card.locator('[data-item-id="partial"] [data-response-citation-target]').click();
    await clarification.locator(".msg-annotation-content.is-citation-target")
      .getByText("Saved citation source", { exact: true }).waitFor();
    await disclosure.locator("details.activity-feed > summary").first().click();
    await chat.getByText("Read original files", { exact: true }).waitFor();
    assert.equal(calls.activity, 1);
    assert.deepEqual(calls.trace, []);
    const trace = card.locator(".turn-trace-reasoning").getByText(reasoning.reasoning, { exact: true });
    const added = await trace.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      return window.AgentHub.addSelectedAnnotation();
    });
    assert.equal(added, true);
    assert.deepEqual(calls.trace, [{ provider, threadId, streamId, turnId, groupId: reasoning.id }]);
    await page.locator("[data-annotations] .annotation-quote")
      .getByText(reasoning.reasoning, { exact: true }).waitFor();
    await checkTranscript();
    newer.messages[0].responseAnnotations = [await page.evaluate(async ({ provider, threadId, turnId, group }) => {
      const api = window.AgentHubMessageDisclosure;
      const message = { provider, threadId, turnId, itemId: group.sourceItemId, role: "agent", activityGroups: [group] };
      const text = group.reasoning;
      const source = { version: 1, ...api.responseAnnotationSourceIdentity(message),
        surfaceKind: "trace-reasoning", surfaceIndex: 0, traceGroupId: group.id, start: 0, end: text.length };
      source.contentHash = await api.responseAnnotationSha256(api.responseAnnotationSourceContent(message, source));
      source.surfaceHash = source.selectionHash = await api.responseAnnotationSha256(text);
      return { text, annotation: "Earlier reasoning", source };
    }, { provider, threadId, turnId, group: reasoning })];
    await page.reload();
    await checkCollapsed();
    assert.equal(calls.open, 2);
    assert.equal(calls.activity, 1);
    await chat.locator('[data-item-id="newer-root"] [data-response-annotation-source]').click();
    const highlightedSource = disclosure.locator(".turn-trace-reasoning .msg-source-citation-highlight");
    await highlightedSource.waitFor();
    assert.equal(await highlightedSource.textContent(), reasoning.reasoning);
    assert.equal(await disclosure.evaluate(node => node.open), true);
    assert.equal(calls.trace.length, 1, "a saved quote can find its exact visible group without a new read");
    await page.goto(url + "#/chat/codex/" + threadId);
    await page.reload();
    await checkCollapsed();
    assert.equal(calls.open, 2);
    await page.goto(address + "/message/agent/comment-a");
    await checkTranscript();
    await card.locator('[data-item-id="comment-a"]:focus').waitFor();
    await page.reload();
    await checkTranscript();
    await card.locator('[data-item-id="comment-a"]:focus').waitFor();
    assert.equal(calls.open, 4);
    assert.deepEqual(calls.writes, []);
    delete item.localExecutionInterrupted;
    item.terminalProjectionPending = true;
    await page.goto(address);
    await page.reload();
    await chat.getByText("Newer ordinary page", { exact: true }).waitFor();
    await checkCollapsed(false);
    await disclosure.locator(":scope > summary").click();
    await checkTranscript(false);
    assert.equal(await chat.getByText("Native journal terminal", { exact: true }).count(), 0);
    assert.equal(calls.activity, 1);
    delete item.terminalProjectionPending;
    item.completed = true;
    item.status = "completed";
    item.terminalRevision = 1;
    item.messages = [...messages, { role: "agent", itemId: "native-final", phase: "final", text: "Actual provider final" }];
    await page.goto(address);
    await page.reload();
    const final = rows.filter({ hasText: "Actual provider final" });
    await final.waitFor();
    assert.equal(await final.count(), 1);
    assert.equal(await final.getAttribute("data-item-id"), "native-final");
    assert.equal(await chat.locator('[data-turn-status="interrupted"]').count(), 0);
    const ordinaryDisclosure = final.locator(":scope > details[data-turn-history]");
    assert.equal(await ordinaryDisclosure.evaluate(node => node.open), false);
    assert.equal(await final.locator(":scope > .msg-body").textContent(), "Actual provider final");
    const actionCount = await historyCount(ordinaryDisclosure);
    assert.equal(actionCount, 10);
    await final.locator('.turn-inputs [data-item-id="steer"]').waitFor();
    await ordinaryDisclosure.locator(":scope > summary").click();
    await ordinaryDisclosure.getByText("First commentary", { exact: true }).waitFor();
    await ordinaryDisclosure.locator('[data-item-id="steer"]').waitFor();
    assert.equal(await historyCount(ordinaryDisclosure), actionCount);
    assert.equal(await ordinaryDisclosure.locator(".turn-history-items > *").count(), actionCount + 1);
    assert.deepEqual(await historyLayout(final), interruptedLayout, "ordinary and interrupted turn content use the same layout");

    Object.assign(item, { completed: false, status: "unknown", terminalRevision: null, localExecutionInterrupted: true,
      messages: [messages[0]], activityGroups: [{ ...reasoning, activities: [] }] });
    delete item.activityTimeline;
    await page.reload();
    await checkCollapsed();
    await disclosure.locator(":scope > summary").click();
    await trace.waitFor();
    assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(node => node.dataset.itemId)), ["root"]);
    assert.equal(await finalPlaceholder.isVisible(), true);
    await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 1 }));
    await card.locator(":scope > .msg-body").filter({ hasText: "Turn interrupted" }).waitFor();
    assert.equal(await rows.first().locator(".msg-author").textContent(), "You");
    await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "ru", language: "ru", revision: 2 }));
    await disclosure.locator(":scope > summary").click();
    await chat.locator('[data-item-id="newer-root"] [data-response-annotation-source]').click();
    await highlightedSource.waitFor();
    assert.equal(await highlightedSource.textContent(), reasoning.reasoning);
    assert.equal(calls.trace.length, 1, "the original reasoning remains the source of the saved quote");
    const quotedReasoning = await trace.evaluate(node => {
      const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode();
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, "Exact".length);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      return window.AgentHub.addSelectedAnnotation();
    });
    assert.equal(quotedReasoning, true);
    await page.locator("[data-annotations] .annotation-quote").getByText("Exact", { exact: true }).waitFor();
    assert.deepEqual(calls.trace[1], { provider, threadId, streamId, turnId, groupId: reasoning.id });
    assert.equal(await chat.locator("[data-answer-end]").count(), 0);
    assert.equal(calls.activity, 1);
    assert.deepEqual(calls.writes, []);

    Object.assign(item, turnActivityPreview(evidence), { messages });
    await page.goto(address + "/message/agent/comment-a");
    const commentary = card.locator('[data-item-id="comment-a"]').getByText("Last commentary", { exact: true });
    const quotedCommentary = await commentary.evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      return window.AgentHub.addSelectedAnnotation();
    });
    assert.equal(quotedCommentary, true);
    await page.locator("[data-annotations] .annotation-quote").getByText("Last commentary", { exact: true }).waitFor();
    assert.equal(calls.trace.length, 2, "a commentary item is quoted as its own message body");
  } finally {
    await browser?.close();
    await server.close();
  }
});

test("tool parameters load on row open and are discarded on close", { timeout: 25_000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const identity = { provider: "codex", threadId: "thread-a", streamId: "stream-a" };
  page.setDefaultTimeout(4_000);
  const turnId = "lazy-tool-turn";
  const first = { id: "first-tool", type: "tool", label: "Инструмент завершён", detail: "exec_command", status: "completed" };
  const second = { ...first, id: "second-tool",
    execInput: 'await tools.exec_command({ cmd: "git status --short" });' };
  const search = { ...first, id: "search-tool", detail: "mcp__agent_hub__hub_messages_search",
    action: "searchMessages", parameters: "mode = phrase",
    execInput: 'await tools.mcp__agent_hub__hub_messages_search({ mode: "phrase" });' };
  const wrapper = { ...first, id: "code-wrapper", detail: "exec", action: "code",
    execInput: 'const summary = { status: "ready" };\ntext(summary);' };
  const mcp = { ...first, id: "mcp-wrapper", detail: "mcp__agent_hub__hub_tasks_list", action: "tool",
    execInput: 'const tasks = await tools.mcp__agent_hub__hub_tasks_list({ limit: 3 });\ntext(tasks);' };
  const shell = { ...first, id: "shell-wrapper", type: "command", detail: "shell_command", action: "command",
    execInput: 'await tools.shell_command(load("args"));' };
  const patch = { ...first, id: "patch-wrapper", type: "file", detail: "apply_patch", action: "changeFiles",
    execInput: 'await tools.apply_patch(load("args"));' };
  const missing = { ...first, id: "missing-command" };
  const calls = [first, second, search, wrapper, mcp, shell, patch, missing];
  const activityGroups = [{ id: "tool-series-group", activities: calls }];
  const held = Promise.withResolvers();
  const requests = [];
  const missingReads = [];
  const errors = await openFixture(page, { fixtureSnapshot: snapshot(),
    activityPageReader: async ({ activityPage, clientTraceId }) => {
      requests.push(activityPage.activityId);
      if (activityPage.activityId === missing.id) {
        missingReads.push(clientTraceId);
        if (missingReads.length === 1) throw new Error("Fixture read failed");
      }
      if (activityPage.activityId === first.id) await held.promise;
      const summarize = ({ id, type, status, action = "command", detail }) => ({ id, type, status, action, toolName: detail });
      const call = calls.find(({ id }) => id === activityPage.activityId);
      const entries = call ? [{ ...summarize(call),
        parameters: call === first ? "git diff" : call === second ? "git status --short" : call.parameters,
        execInput: call.execInput,
      }] : calls.map(summarize);
      return { ...identity, activityPage: { ...activityPage, generation: "tools-generation", entries, nextOffset: null } };
    },
  });
  await page.evaluate(() => {
    window.toolTestSpans = [];
    window.AgentHubCommandTrace.bindReporter(({ events }) => { window.toolTestSpans.push(...events); });
  });
  await page.evaluate(() => window.AgentHub.showSelectedTask());
  await page.evaluate(({ identity, turnId, preview }) => window.AgentHub.setLive("stream-a", {
    ...identity, turnId, ...preview, projectionState: "active", operationKind: "user-turn", text: "Working",
  }), { identity, turnId, preview: turnActivityPreview({ activityGroups }) });
  const group = page.locator("[data-chat-live] .activity-feed");
  await group.waitFor();
  await page.evaluate(() => { document.documentElement.lang = "en"; });
  assert.deepEqual(requests, []);
  await group.locator(":scope > summary").click();
  const rows = group.locator(".activity-tool-call");
  await rows.nth(1).waitFor();
  assert.deepEqual(requests, [undefined]);
  assert.doesNotMatch(await group.innerText(), /git status|exec_command/);
  await rows.nth(0).locator("summary").click();
  await rows.nth(1).locator("summary").click();
  await rows.nth(1).getByText("git status --short", { exact: true }).waitFor();
  assert.deepEqual(await rows.nth(1).locator(".activity-tool-detail > *").allTextContents(),
    ["git status --short", second.execInput]);
  assert.deepEqual(requests, [undefined, first.id, second.id]);
  await rows.nth(0).locator("summary").click();
  held.resolve();
  await rows.nth(1).locator("summary").click();
  await rows.nth(1).locator("pre").first().waitFor({ state: "detached" });
  assert.doesNotMatch(await group.textContent(), /git diff|git status/);
  await rows.nth(1).locator("summary").click();
  await rows.nth(1).getByText("git status --short", { exact: true }).waitFor();
  assert.deepEqual(requests, [undefined, first.id, second.id, second.id]);
  const searchRow = rows.nth(2);
  assert.equal(await searchRow.locator(".activity-tool-title").textContent(), "Searched messages");
  assert.doesNotMatch(await searchRow.textContent(), /mode = phrase|mcp__agent_hub/u);
  await searchRow.locator("summary").click();
  await searchRow.getByText("mode = phrase", { exact: true }).waitFor();
  assert.deepEqual(await searchRow.locator(".activity-tool-detail > *").allTextContents(), [search.execInput, search.parameters]);
  for (const [index, title, input] of [
    [3, "Ran code", wrapper.execInput], [4, mcp.detail, mcp.execInput],
    [5, "Ran a command", shell.execInput], [6, "Changed files", patch.execInput],
  ]) {
    const row = rows.nth(index);
    assert.equal(await row.locator(".activity-tool-title").textContent(), title);
    await row.locator("summary").click();
    await row.locator(".activity-tool-detail > pre").waitFor();
    assert.deepEqual(await row.locator(".activity-tool-detail > *").evaluateAll(nodes =>
      nodes.map(node => [node.tagName, node.textContent])), [["PRE", input]]);
    await row.locator("summary").click();
    await row.locator("pre").waitFor({ state: "detached" });
  }
  const missingRow = rows.nth(7);
  await missingRow.locator("summary").evaluate(node => node.scrollIntoView({ block: "center" }));
  await missingRow.locator("summary").click();
  await missingRow.getByText("Could not load the tool call", { exact: true }).waitFor();
  await page.waitForFunction(() => window.AgentHubCommandTrace.diagnostics().paintPending === 0);
  await missingRow.getByRole("button", { name: "Retry" }).click();
  await missingRow.getByText("The call record does not identify the command.", { exact: true }).waitFor();
  await page.waitForFunction(() => window.AgentHubCommandTrace.diagnostics().paintPending === 0);
  const spans = await page.evaluate(async () => {
    while (window.AgentHubCommandTrace.diagnostics().pending) await window.AgentHubCommandTrace.flush();
    return window.toolTestSpans;
  });
  assert.notEqual(missingReads[0], missingReads[1]);
  for (const [id, decision, outcome] of [[missingReads[0], "read-failed", "failed"], [missingReads[1], "unavailable", "succeeded"]]) {
    assert.ok(spans.some(span => span.commandId === id && span.stage === "ui-interaction"));
    assert.ok(spans.some(span => span.commandId === id && span.stage === "ui-render"
      && span.metadata.action === "tool-detail-paint" && span.metadata.decision === decision && span.outcome === outcome));
  }
  assert.deepEqual(requests, [undefined, first.id, second.id, second.id,
    search.id, wrapper.id, mcp.id, shell.id, patch.id, missing.id, missing.id]);
  assert.deepEqual(errors, []);
});
