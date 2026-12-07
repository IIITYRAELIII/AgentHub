import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { mergeActiveTaskHistory, mergeCompletedTaskHistory } from "../../src/application/task-history.mjs";
import { fitTaskHistoryPayload } from "../../src/domain/response-budget.mjs";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { TaskReadStateStore } from "../../src/infrastructure/persistence/task-read-state-store.mjs";
import { createDesktopTaskHistoryFactory } from "../../src/interfaces/desktop/desktop-task-history.mjs";
import { createDesktopSnapshotFactory } from "../../src/interfaces/desktop/desktop-snapshot.mjs";
import { DesktopTaskService } from "../../src/interfaces/desktop/desktop-task-service.mjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const completedAt = "2026-11-22T10:00:00.000Z";
const body = "Fixture answer\n\nЦитата 1\n\nFirst reply.\n\nЦитата 1\n\nSecond reply.";
const commands = ["citation-packet-a", "citation-packet-b"];
const annotations = ["A", "B"].map(key => ({ text: "Selection " + key, annotation: "Comment " + key }));
const packet = (id, index) => ({
  role: "user", itemId: id + "-user-" + index, clientUserMessageId: commands[index] + "-" + id,
  text: "# Response annotations:\n\n<response-annotations>\n" + JSON.stringify([annotations[index]])
    + "\n</response-annotations>\n\n## My request:\n",
});
const references = users => {
  let start = 0;
  return users.map(user => {
    start = body.indexOf("Цитата 1", start);
    const position = { start, end: start + "Цитата 1".length };
    start = position.end;
    return { index: 1, position, target: { explicitBatch: true, batchScoped: true,
      clientUserMessageId: user.clientUserMessageId } };
  });
};

test("exact citation sources survive live, terminal history, direct open and reload", { timeout: 45_000 }, async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-exact-citation-source-"));
  const filePath = path.join(dataDir, "task-sync.json");
  const databaseFile = path.join(dataDir, "journal.sqlite");
  const store = new LocalTaskSyncStore({ filePath, databaseFile });
  const reader = new TaskReadStateStore({ dataDir });
  const terminal = new ProviderTurnTerminalStore({ dataDir });
  const initial = snapshot();
  const task = initial.tasks[0];
  const { provider, threadId, streamId } = task;
  const oldId = "retained-citation";
  const freshId = "new-citation";
  const identity = { provider, threadId, turnId: freshId };
  const oldUsers = [packet(oldId, 0), packet(oldId, 1)];
  const freshUsers = [packet(freshId, 0), packet(freshId, 1)];
  const freshReferences = references(freshUsers);
  const completed = (id, users, refs, itemId = id + "-final") => ({
    id, status: "completed", completed: true, completedAt, terminalRevision: 1, answer: body,
    messages: [...users, { role: "agent", itemId, phase: "final", text: body,
      ...(refs ? { responseAnnotationReferences: refs } : {}) }],
  });
  const retained = completed(oldId, oldUsers, references(oldUsers));
  const provisional = completed(freshId, freshUsers, undefined, freshId + ":agent:final");
  let currentSnapshot = initial;
  let latest = null;
  let browser;
  const historyCalls = [];
  let terminalReads = 0;
  let openCalls = 0;
  let omitClearedSource = false;
  const allowTerminalHistory = Promise.withResolvers();
  try {
    await reader.initialize();
    await store.load();
    await store.recordHistory(task, [retained]);
    // Emulate pre-fix storage for a retained source. Keeping the original raw
    // envelope reproduces the legacy projection after terminal identity repair.
    const keepLegacySourceRows = () => {
      const sqlite = new DatabaseSync(databaseFile);
      try {
        sqlite.prepare(`
          UPDATE task_read_model_messages SET response_annotations_json = '[]', response_annotation_request = ''
          WHERE provider = ? AND thread_id = ? AND role = 'user' AND client_user_message_id IN (?, ?)
        `).run(provider, threadId, ...oldUsers.map(user => user.clientUserMessageId));
      } finally { sqlite.close(); }
    };
    keepLegacySourceRows();
    const restored = store.historyTurn({ provider, threadId, turnId: oldId, requireUnique: true });
    const restoreCounts = restored.messages.filter(message => message.role === "user")
      .map(message => message.responseAnnotations?.length ?? 0);

    const taskHistory = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => provider, threadId: () => threadId, chatId: () => 1 },
      catalog: { entries: () => initial.tasks },
      historyReader: {
        readPage: (keys, opts) => store.historyPage(keys, opts),
        readTurn: key => store.historyTurn(key),
        committedAnswer: key => { terminalReads += 1; return reader.committedAnswer(key); },
      },
      latestMessage: key => key.threadId === threadId ? latest : null,
      historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
      receipts: {
        forMessage: key => key.provider === provider && key.threadId === threadId
          && key.clientUserMessageId === oldUsers[0].clientUserMessageId
          ? { ...key, result: { ...key, turnId: oldId, responseAnnotations: [annotations[0]] } }
          : null,
        forTurn: () => [],
      },
      runs: { forTask: () => null },
      responseBudget: { fit: fitTaskHistoryPayload },
    });
    const service = new DesktopTaskService({
      catalog: () => initial.tasks, refreshCatalog: async () => initial.tasks,
      snapshot: async () => currentSnapshot, activateBinding: async () => ({ changed: true }),
      currentThread: () => task, threadsForStream: () => [task], taskHistory,
      readTurn: key => {
        const turn = store.historyTurn(key);
        return turn && { taskThreadId: threadId, body: turn.answer, completedAt,
          status: "completed", terminalRevision: 1 };
      },
      dispatchCommand: (_name, params) => service.select(params),
      commandTaskTarget: value => value, samePath: (left, right) => left === right, chatId: () => null,
    });

    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(7000);
    const active = structuredClone(initial);
    active.version = "fixture-active";
    const { desktopRunSnapshot } = createDesktopSnapshotFactory({
      runs: { titleFor: () => "Citation source fixture" },
      context: { latestUsage: () => null, compactionFor: () => null },
    });
    const run = { ...identity, id: "fixture-run", status: "running", startedAt: completedAt,
      clientUserMessageId: freshUsers[0].clientUserMessageId, userMessages: freshUsers };
    const projectRun = value => ({ ...desktopRunSnapshot(value, { operationKind: "user-turn" }), projectionState: "active" });
    Object.assign(active.tasks[0], { running: true, run: projectRun(run) });
    currentSnapshot = active;
    const pending = await openFixture(page, { fixtureSnapshot: active, surface: "browser", localWeb: true });
    const firstTerminalRead = Promise.withResolvers();
    await page.route("**/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action !== "open-turn" && action !== "task-history") return route.fallback();
      const readsBefore = terminalReads;
      const result = action === "open-turn" ? await service.openTurn(params)
        : await taskHistory(omitClearedSource ? { ...params, knownVersion: "" } : params);
      if (action === "open-turn") openCalls += 1;
      else if (params.streamId === streamId) {
        historyCalls.push({ key: params.knownFinal, before: params.before, terminalReads: terminalReads - readsBefore });
        if (omitClearedSource) {
          const turn = result.items?.find(item => item.id === oldId);
          const user = turn?.messages.find(message => message.clientUserMessageId === oldUsers[0].clientUserMessageId);
          if (user) {
            assert.deepEqual(user.responseAnnotations, []);
            delete user.responseAnnotations;
            turn.messages.splice(-1, 0, {
              role: "user", itemId: "omission-readback", clientUserMessageId: "omission-readback", text: "Omitted source readback",
            });
            result.version = "fixture-omitted-clear";
          }
        }
      }
      const firstTerminal = params.streamId === streamId && params.before == null
        && action === "task-history" && currentSnapshot.version === "fixture-terminal";
      if (firstTerminal) await allowTerminalHistory.promise;
      await route.fulfill({ json: { ok: true, result } });
      if (firstTerminal) firstTerminalRead.resolve(result.items?.find(turn => turn.id === freshId));
    });
    const quotes = "button[data-response-citation-target] .msg-response-citation-quote";
    const liveQuotes = page.locator("[data-chat-live] " + quotes);
    const expected = annotations.map(value => value.annotation);
    const live = structuredClone(active);
    live.version = "fixture-live-final";
    const nativeItemId = freshId + "-native";
    live.tasks[0].run = projectRun({ ...run, responseText: body, responseItemId: nativeItemId, responseItems: [
      { id: nativeItemId, turnId: freshId, phase: "final_answer", status: "completed", text: body,
        responseAnnotationReferences: freshReferences },
    ] });
    const publish = async value => {
      const received = page.waitForResponse(async response => {
        if (new URL(response.url()).pathname !== "/api/snapshot") return false;
        return (await response.json()).version === value.version;
      });
      await Promise.all([received, page.evaluate(snapshot => {
        window.__agentHubFixture.snapshot = snapshot;
        localStorage.setItem("fixture:snapshot", JSON.stringify(snapshot));
        document.querySelector("[data-provider-connection-retry]").click();
      }, value)]);
    };
    await page.evaluate(() => {
      window.firstVisibleLive = new Promise(resolve => {
        const sample = () => {
          const body = document.querySelector("[data-chat-live] [data-live-body]");
          if (!body?.textContent.includes("Fixture answer") || !body.getClientRects().length) {
            requestAnimationFrame(sample);
            return;
          }
          resolve([...body.querySelectorAll("button[data-response-citation-target] .msg-response-citation-quote")]
            .map(quote => quote.textContent));
        };
        requestAnimationFrame(sample);
      });
    });
    await publish(live);
    await page.waitForFunction(() => [...document.querySelectorAll("[data-chat-live] [data-live-body]")]
      .some(body => body.textContent.includes("Fixture answer") && body.getClientRects().length));
    const liveFrame = await page.evaluate(() => window.firstVisibleLive);
    assert.deepEqual(liveFrame, expected);
    assert.deepEqual(await liveQuotes.allTextContents(), expected);

    await terminal.commit({ ...identity, status: "completed", finalAnswer: body, lastMessage: { text: body, updatedAt: completedAt },
      payload: {
        completion: { finalAnswer: body, completedAt, responseAnnotationReferences: freshReferences },
        history: { responseText: body, responseItemId: freshId + "-native",
          clientUserMessageId: freshUsers[0].clientUserMessageId, userMessages: freshUsers },
      } });
    await store.recordHistory(task, [retained, provisional]);
    keepLegacySourceRows();
    historyCalls.length = 0;
    currentSnapshot = structuredClone(initial);
    currentSnapshot.version = "fixture-terminal";
    Object.assign(currentSnapshot.tasks[0], {
      lastAnswer: "", lastAnswerTurnId: freshId, lastAnswerRevision: 1,
      latestFinal: { ...identity, revision: 1 },
    });
    await publish(currentSnapshot);
    await page.locator("[data-chat-live]").waitFor({ state: "hidden" });
    const promoted = page.locator('[data-chat-log] [data-role="agent"][data-turn-id="' + freshId + '"]');
    await promoted.waitFor();
    assert.deepEqual(await promoted.locator(quotes).allTextContents(), expected);
    allowTerminalHistory.resolve();
    const first = await firstTerminalRead.promise;
    const final = page.locator('[data-chat-log] [data-role="agent"][data-item-id="' + freshId + ':agent:final"]');
    await final.waitFor();
    const terminalFrame = await final.locator(quotes).allTextContents();
    console.log(JSON.stringify({ restoreCounts, terminalFrame, firstRefs: first?.messages.at(-1)?.responseAnnotationReferences?.length,
      historyCalls, terminalReads }));
    assert.deepEqual(terminalFrame, expected);
    assert.deepEqual(first.messages.at(-1).responseAnnotationReferences, freshReferences);
    assert.deepEqual(restoreCounts, [1, 1]);
    assert.deepEqual(historyCalls, [{ key: { ...identity, revision: 1 }, before: undefined, terminalReads: 1 }]);

    assert.deepEqual(store.historyAnnotationBatch({ ...identity, clientUserMessageId: oldUsers[1].clientUserMessageId })
      ?.responseAnnotations, [annotations[1]]);
    const published = completed(freshId, freshUsers, freshReferences, nativeItemId);
    const address = "#/chat/codex/" + threadId + "/turn/" + threadId + "/" + oldId;
    await page.evaluate(hash => { location.hash = hash; }, address);
    const oldFinal = page.locator('[data-chat-log] [data-item-id="' + oldId + '-final"]');
    const oldQuote = page.locator('[data-item-id="' + oldUsers[1].itemId + '"] .msg-annotation-content.is-citation-target');
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await oldFinal.waitFor();
      assert.deepEqual(await oldFinal.locator(quotes).allTextContents(), expected);
      await oldFinal.locator("button[data-response-citation-target]").nth(1).click();
      await oldQuote.getByText("Selection B", { exact: true }).waitFor();
    }
    assert.equal(openCalls, 2);

    latest = { ...identity, text: body, updatedAt: completedAt, terminalRevision: 1 };
    const cleared = completed(oldId, [{ ...oldUsers[0], responseAnnotations: [] }, oldUsers[1]], references(oldUsers));
    const refreshOld = async () => {
      const expectedRead = page.waitForResponse(response => {
        if (new URL(response.url()).pathname !== "/api/control") return false;
        const request = response.request().postDataJSON();
        return request?.action === "task-history" && request.params.streamId === streamId && request.params.before == null;
      });
      await Promise.all([expectedRead, (async () => {
        await page.locator('[data-stream-task-id="stream-b"]:visible').first().click();
        await page.locator('[data-stream-task-id="stream-a"]:visible').first().click();
      })()]);
    };
    await store.recordHistory(task, [cleared, published]);
    const readback = await taskHistory({ provider, threadId, streamId });
    const firstSource = readback.items.find(turn => turn.id === oldId).messages[0];
    assert.deepEqual(firstSource.responseAnnotations, []);
    await refreshOld();
    await oldFinal.locator(quotes).filter({ hasText: "Comment A" }).waitFor({ state: "detached" });
    assert.deepEqual(await oldFinal.locator(quotes).allTextContents(), ["Comment B"]);
    await store.recordHistory(task, [retained, published]);
    assert.deepEqual(store.historyTurn({ provider, threadId, turnId: oldId }).messages[0].responseAnnotations, []);
    omitClearedSource = true;
    await refreshOld();
    await page.locator('[data-chat-log] [data-item-id="omission-readback"]').waitFor();
    assert.deepEqual(await oldFinal.locator(quotes).allTextContents(), ["Comment B"]);
    assert.equal(terminalReads, 1, "indexed history, direct reads and quote clicks need no other terminal read");
    assert.deepEqual(pending, []);
  } finally {
    allowTerminalHistory.resolve();
    await browser?.close();
    await reader.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
