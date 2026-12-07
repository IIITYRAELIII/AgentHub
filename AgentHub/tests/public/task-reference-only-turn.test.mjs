import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mergeActiveTaskHistory, mergeCompletedTaskHistory } from "../../src/application/task-history.mjs";
import { fitTaskHistoryPayload } from "../../src/domain/response-budget.mjs";
import { messageWithTaskReferences } from "../../src/domain/task-board-task.mjs";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { createDesktopSnapshotFactory } from "../../src/interfaces/desktop/desktop-snapshot.mjs";
import { createDesktopTaskHistoryFactory } from "../../src/interfaces/desktop/desktop-task-history.mjs";
import { TaskViewController } from "../../src/interfaces/telegram/task-view-controller.mjs";
import { parseCodexRolloutActivity } from "../../src/providers/codex/codex-rollout-activity.mjs";
import { applyFixtureSnapshot, launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const turnId = "01aa0000-0000-7000-8000-000000000001";
const clientUserMessageId = "queued-card-only";
const startedAt = "2026-09-04T08:03:00.000Z";
const completedAt = "2026-09-04T08:03:20.000Z";
const card = { kind: "task", taskId: "card-only", title: "Referenced card", workflowStatus: "new", intent: "context" };
const prompt = messageWithTaskReferences("", [card]);
const answer = "Answer about the referenced card";
const commentary = "I will look at the reference.";
const user = { role: "user", itemId: "exact-input", clientUserMessageId, text: prompt, attachments: [card] };

function rollout(completed) {
  const event = (type, fields, timestamp = startedAt) => ({
    timestamp, type: "event_msg", payload: { type, turn_id: turnId, ...fields },
  });
  const input = (text) => ({
    timestamp: startedAt, type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  });
  const entries = [
    event("task_started", {}),
    input("<environment_context>\n</environment_context>"),
    input(prompt),
    event("agent_message", { message: commentary, phase: "commentary" }),
  ];
  if (completed) entries.push(
    event("agent_message", { message: answer, phase: "final_answer" }, completedAt),
    event("task_complete", { last_agent_message: answer }, completedAt),
  );
  return parseCodexRolloutActivity(entries.map((entry) => JSON.stringify(entry)).join("\n"));
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-task-reference-turn-"));
  const filePath = path.join(directory, "tasks.json");
  let store = new LocalTaskSyncStore({ filePath });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await store.load();
  const binding = { provider: "codex", threadId: "thread-a", streamId: "stream-a", projectRoot: directory, chatId: 42 };
  const activeRun = { ...binding, id: "card-run", turnId, clientUserMessageId, startedAt, status: "running",
    promptPreview: prompt, userMessages: [user], messageAttachments: [card] };
  const readPage = (run = null) => createDesktopTaskHistoryFactory({
    selection: { activeProvider: () => binding.provider, threadId: () => binding.threadId, chatId: () => binding.chatId },
    catalog: { entries: () => [binding] },
    historyReader: { readPage: (keys, options) => store.readHistoryPage(keys, options) },
    runs: { forTask: () => run },
    historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
    responseBudget: { fit: fitTaskHistoryPayload },
  })(binding);
  const refresh = (completed, activeRun) => new TaskViewController({
    taskSyncStore: store,
    findCodexRolloutPath: async () => "fixture-provider-source",
    readCodexRolloutActivity: async () => rollout(completed),
    readCodexSnapshot: async () => activeRun ?? { active: false },
  }).readHistory(binding);
  return {
    readPage, refresh, activeRun,
    async commit() {
      await store.recordHistory(binding, [{
        id: turnId, prompt, answer, status: "completed", completed: true, completedAtRevision: 1,
        startedAt, completedAt, messages: [user, { role: "agent", itemId: "exact-final", phase: "final", text: answer }],
      }]);
      store.close();
      store = new LocalTaskSyncStore({ filePath });
      await store.load();
      return readPage();
    },
  };
}

test("the Task reference is the only prompt through Codex observation and SQLite history", async (t) => {
  const history = await fixture(t);
  await history.refresh(false);
  const early = await history.readPage();
  const overlapping = await history.readPage(history.activeRun);
  await history.refresh(false, {
    active: true, turnId, clientUserMessageId, startedAt, prompt, userMessages: [user], attachments: [card],
  });
  const active = await history.readPage();
  const retained = await history.commit();
  const users = (page) => page.items.find((item) => item.id === turnId)?.messages.filter((message) => message.role === "user") ?? [];
  const canonical = { id: clientUserMessageId, text: "", cards: [card.taskId] };
  assert.deepEqual([early, overlapping, active, retained].map((page) => users(page).map((message) => ({
    id: message.clientUserMessageId ?? null, text: message.text,
    cards: message.attachments.map(({ taskId }) => taskId),
  }))), [
    [],
    [canonical],
    [canonical],
    [canonical],
  ]);
});

test("queued Task reference stays before its answer through live, history and reload", { timeout: 30_000 }, async (t) => {
  const history = await fixture(t);
  await history.refresh(false);
  const early = await history.readPage();
  const queued = snapshot();
  const command = { provider: "codex", threadId: "thread-a", streamId: "stream-a", clientUserMessageId };
  queued.deferredInputs = [{
    ...command, id: "card-entry", state: "queued", conflictKind: "task-running", text: "", attachments: [card],
  }];
  const live = snapshot([{ ...command, accepted: true, runId: "card-run", turnId }]);
  live.version = "card-live";
  live.tasks[0].running = true;
  live.tasks[0].run = {
    turnId, clientUserMessageId, startedAt, operationKind: "user-turn", projectionState: "active",
    providerStart: { state: "observed", turnId }, stage: "working",
    userMessages: [{ ...user, itemId: "live-input", text: "" }],
    response: answer, responseItemId: "exact-final", responsePhase: "final",
    activityGroups: [{ id: "progress", phase: "commentary", reasoning: commentary, activities: [] }],
  };
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(7_500);
  const errors = await openFixture(page, { fixtureSnapshot: queued, fixtureHistory: early });
  const queueRow = page.locator(".queue-item[data-queue-id='card-entry']");
  await queueRow.waitFor({ state: "visible" });
  assert.equal(await queueRow.locator(".attachment-task-reference").count(), 1);
  const inspect = (surface) => surface.locator("[data-chat-pane]").evaluate((pane) => {
    const messages = [...pane.querySelectorAll("[data-chat-log] .msg-user")];
    return {
      userCount: messages.length,
      cardCount: messages.flatMap((message) => [...message.querySelectorAll(".attachment-task-reference")]).length,
      insideAnswer: messages.some((message) => message.parentElement.closest(".msg-agent")),
      misplaced: messages.some((message) => {
        const answer = pane.querySelector("[data-chat-log] .msg-agent, [data-chat-live]:not([hidden])");
        return answer && !(message.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING);
      }),
    };
  });
  await applyFixtureSnapshot(page, live);
  await queueRow.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.querySelector("[data-chat-live]")?.hidden === false);
  const liveFrame = await inspect(page);
  t.diagnostic(`Live: ${JSON.stringify(liveFrame)}`);
  const overlapping = await history.readPage(history.activeRun);
  await page.evaluate((value) => { window.__agentHubFixture.history = value; }, overlapping);
  await page.locator("[data-stream-task-id='stream-b']").first().click();
  await page.locator("[data-stream-task-id='stream-a']").first().click();
  await page.locator("[data-chat-log] .msg-user[data-message-id*='exact-input']").waitFor({ state: "attached" });
  const overlappingFrame = await inspect(page);
  t.diagnostic(`Live and history: ${JSON.stringify(overlappingFrame)}`);

  const terminal = await history.commit();
  await page.evaluate((value) => { window.__agentHubFixture.history = value; }, terminal);
  const completed = snapshot();
  completed.version = "card-completed";
  completed.tasks[0].lastAnswer = answer;
  completed.tasks[0].lastAnswerTurnId = turnId;
  completed.tasks[0].latestFinal = { provider: "codex", threadId: "thread-a", turnId, revision: 1 };
  await applyFixtureSnapshot(page, completed);
  await page.evaluate(() => window.AgentHub.showSelectedTask());
  await page.waitForFunction(() => document.querySelector("[data-chat-log]")?.textContent.includes("Answer about the referenced card"));
  const terminalFrame = await inspect(page);
  t.diagnostic(`Terminal: ${JSON.stringify(terminalFrame)}`);
  const reloaded = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  reloaded.setDefaultTimeout(7_500);
  const coldErrors = await openFixture(reloaded, { fixtureSnapshot: completed, fixtureHistory: terminal });
  await reloaded.reload();
  await reloaded.waitForFunction(() => document.querySelector("[data-chat-log]")?.textContent.includes("Answer about the referenced card"));
  const reloadFrame = await inspect(reloaded);
  t.diagnostic(`Reload: ${JSON.stringify(reloadFrame)}`);
  assert.deepEqual([liveFrame, overlappingFrame, terminalFrame, reloadFrame], Array.from({ length: 4 }, () => ({
    userCount: 1, cardCount: 1, insideAnswer: false, misplaced: false,
  })));
  assert.deepEqual(errors, []);
  assert.deepEqual(coldErrors, []);
});

test("a sparse attachment-only root keeps the distinct retained steer and file", { timeout: 30_000 }, async (t) => {
  const steer = {
    role: "user", itemId: "native-steer", clientUserMessageId: "separate-steer-command",
    turnUserSlot: "steer", text: "Separate steer text",
    attachments: [{ id: "00000000-0000-4000-8000-000000000042", name: "steer-notes.txt", type: "text/plain" }],
  };
  const history = {
    provider: "codex", threadId: "thread-a", streamId: "stream-a",
    total: 1, start: 0, end: 1, nextBefore: null, version: "steer-only-page",
    items: [{ id: turnId, active: true, status: "inProgress", messages: [steer] }],
  };
  const live = snapshot();
  live.version = "sparse-live-with-card";
  live.tasks[0].running = true;
  live.tasks[0].run = {
    turnId, clientUserMessageId, startedAt, prompt: "", userMessages: [], attachments: [card],
    operationKind: "user-turn", projectionState: "active", stage: "working",
    providerStart: { state: "observed", turnId },
    activityGroups: [{ id: "progress", phase: "commentary", reasoning: commentary, activities: [] }],
  };
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(7_500);
  const errors = await openFixture(page, { fixtureHistory: history });
  const chat = page.locator("[data-chat-pane]");
  const retained = chat.locator(".msg-user[data-message-id*='native-steer']");
  await retained.waitFor({ state: "attached" });
  await applyFixtureSnapshot(page, live);
  await page.waitForFunction(() => document.querySelector("[data-chat-live]")?.hidden === false);
  const rows = chat.locator(".msg-user");
  assert.equal(await rows.count(), 2);
  assert.equal(await rows.first().locator(".attachment-task-reference").count(), 1);
  assert.equal(await retained.locator(".attachment-task-reference").count(), 0);
  assert.match(await retained.textContent(), /Separate steer text/u);
  assert.match(await retained.textContent(), /steer-notes\.txt/u);
  t.diagnostic(await retained.evaluate((message) => message.closest("[data-chat-live]") ? "Steer retained in live turn history" : "Steer retained in chat history"));
  assert.deepEqual(errors, []);
});

function historyForTurn(turn, receipts = {}) {
  const provider = "codex";
  const threadId = "thread-a";
  return createDesktopTaskHistoryFactory({
    selection: { activeProvider: () => provider, threadId: () => threadId, chatId: () => 42 },
    catalog: { entries: () => [{ provider, threadId, streamId: "stream-a", chatId: 42 }] },
    historyReader: { readPage: () => ({
      items: [{ provider, threadId, turn }],
      total: 1, start: 0, end: 1, nextBefore: null, version: "fixture-history",
    }) },
    runs: { forTask: () => null },
    historyMerger: { mergeCompleted: mergeCompletedTaskHistory, mergeActive: mergeActiveTaskHistory },
    receipts,
    responseBudget: { fit: fitTaskHistoryPayload },
  })({ provider, threadId, streamId: "stream-a" });
}

test("mixed Task and image attachments survive the first live frame and history refresh", { timeout: 30_000 }, async (t) => {
  const request = "Check the image and the card.";
  const image = { id: "00000000-0000-4000-8000-000000000044.png", name: "screen.png", type: "image/png" };
  const rawPrompt = messageWithTaskReferences(request, [card]);
  const root = { ...user, text: rawPrompt, attachments: [image] };
  const run = {
    id: "mixed-run", provider: "codex", threadId: "thread-a", turnId, clientUserMessageId,
    startedAt, status: "running", promptPreview: rawPrompt, messageAttachments: [image],
  };
  const receipt = {
    provider: run.provider, threadId: run.threadId, clientUserMessageId,
    result: { attachments: [image, card] },
  };
  const context = { latestUsage: () => null, compactionFor: () => null };
  const runs = { titleFor: () => "Mixed attachments" };
  const { desktopRunSnapshot } = createDesktopSnapshotFactory({ context, runs });
  const first = desktopRunSnapshot(run);
  const observed = desktopRunSnapshot({ ...run, userMessages: [root] });
  const thinObserved = desktopRunSnapshot({ ...run, userMessages: [{ ...root, text: request }] });
  const afterReceipt = createDesktopSnapshotFactory({
    context, runs, receipts: { forMessage: () => receipt },
  }).desktopRunSnapshot({ ...run, userMessages: [root] });

  const history = await historyForTurn({
    id: turnId, prompt: request, answer, completed: true, startedAt, completedAt,
    messages: [{ ...root, text: request }, { role: "agent", itemId: "mixed-final", phase: "final", text: answer }],
  }, { forMessage: ({ clientUserMessageId: id }) => id === clientUserMessageId ? receipt : null });

  const visible = (attachments) => attachments.map((attachment) => attachment.id ?? attachment.taskId);
  assert.deepEqual([
    first.attachments, observed.userMessages[0].attachments, thinObserved.userMessages[0].attachments,
    afterReceipt.userMessages[0].attachments,
    history.items[0].messages[0].attachments,
  ].map(visible), Array.from({ length: 5 }, () => [image.id, card.taskId]));
  const fileOnly = desktopRunSnapshot({ ...run, promptPreview: request, userMessages: [{ ...root, text: request }] });
  assert.deepEqual(visible(fileOnly.userMessages[0].attachments), [image.id]);

  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(7_500);
  const live = snapshot();
  live.version = "mixed-live";
  live.tasks[0].running = true;
  live.tasks[0].run = {
    ...observed, operationKind: "user-turn", projectionState: "active",
    providerStart: { state: "observed", turnId }, progress: commentary,
  };
  const errors = await openFixture(page, { fixtureSnapshot: live });
  const checkCard = async (target) => {
    const message = target.locator("[data-chat-pane] .msg-user").filter({ hasText: request });
    await message.locator(".attachment-task-reference").waitFor({ state: "visible" });
    assert.equal(await message.count(), 1);
    assert.equal(await message.locator(".attachment-task-reference").count(), 1);
    assert.equal(await message.locator(".attachment-image").count(), 1);
  };
  await checkCard(page);
  await page.evaluate((value) => { window.__agentHubFixture.history = value; }, history);
  const completed = snapshot();
  completed.version = "mixed-completed";
  completed.tasks[0].lastAnswer = answer;
  completed.tasks[0].lastAnswerTurnId = turnId;
  await applyFixtureSnapshot(page, completed);
  await page.evaluate(() => window.AgentHub.showSelectedTask());
  const finalVisible = (surface) => surface.locator("[data-chat-log]").getByText(answer).waitFor({ state: "visible" });
  await finalVisible(page);
  await checkCard(page);

  const reloaded = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  reloaded.setDefaultTimeout(7_500);
  const coldErrors = await openFixture(reloaded, { fixtureSnapshot: completed, fixtureHistory: history });
  await reloaded.reload();
  await finalVisible(reloaded);
  await checkCard(reloaded);
  assert.deepEqual(errors, []);
  assert.deepEqual(coldErrors, []);
});

test("a sparse history page cannot give the root card to a steer", async () => {
  const image = { id: "steer.png", name: "steer.png", type: "image/png" };
  const steer = {
    role: "user", itemId: "steer-item", clientUserMessageId: "steer-command", turnUserSlot: "steer", text: "Separate steer",
    attachments: [image],
  };
  const root = { ...user, text: "Original request", attachments: [] };
  const receipt = { clientUserMessageId: steer.clientUserMessageId, result: { attachments: [image] } };
  const receipts = { forTurn: () => [receipt] };

  for (const active of [true, false]) {
    const turn = {
      id: turnId, clientUserMessageId, prompt: root.text, active, completed: !active,
      startedAt, attachments: [card], messages: [steer],
    };
    const sparse = await historyForTurn(turn, receipts);
    assert.deepEqual(sparse.items[0].messages.map(({ attachments }) => attachments), [[image]]);

    const complete = await historyForTurn({ ...turn, messages: [steer, root] }, receipts);
    assert.deepEqual(complete.items[0].messages.map(({ attachments }) => attachments), [[image], [card]]);

    const thin = await historyForTurn({ ...turn, messages: [{ ...steer, turnUserSlot: undefined }] });
    assert.deepEqual(thin.items[0].messages.map(({ attachments }) => attachments), [[image]]);
  }
});

test("an accepted attachment list controls Task cards in both message projections", async () => {
  const image = { id: "root.png", name: "root.png", type: "image/png" };
  const rawPrompt = messageWithTaskReferences("Check the image.", [card]);
  const root = { ...user, text: rawPrompt, attachments: [image, card] };
  const turn = { id: turnId, clientUserMessageId, prompt: rawPrompt, completed: true, messages: [root] };
  const run = {
    id: "accepted-attachments", provider: "codex", threadId: "thread-a", turnId, clientUserMessageId,
    startedAt, status: "running", promptPreview: rawPrompt, messageAttachments: [image, card], userMessages: [root],
  };
  const context = { latestUsage: () => null, compactionFor: () => null };
  const runs = { titleFor: () => "Accepted attachments" };
  const cases = [
    { result: { attachments: [image] }, active: [image], history: [image] },
    { result: { attachments: [] }, active: [], history: [image] },
    { result: {}, active: [image, card], history: [image, card] },
  ];
  for (const { result, active, history: expectedHistory } of cases) {
    const receipt = { provider: run.provider, threadId: run.threadId, clientUserMessageId, result };
    const receipts = { forTurn: () => [receipt] };
    const live = createDesktopSnapshotFactory({ context, runs, receipts }).desktopRunSnapshot(run);
    const history = await historyForTurn(turn, receipts);
    assert.deepEqual(live.attachments, active);
    assert.deepEqual(live.userMessages[0].attachments, active);
    assert.deepEqual(history.items[0].messages[0].attachments, expectedHistory);
  }

  const recovered = await historyForTurn({
    ...turn, userMessageAuthority: "terminal-ledger", userMessageRecoveryVersion: 2,
    messages: [{ ...root, attachments: [] }],
  });
  assert.deepEqual(recovered.items[0].messages[0].attachments, []);
});
