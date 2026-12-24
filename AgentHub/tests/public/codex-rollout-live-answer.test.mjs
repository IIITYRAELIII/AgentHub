import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import os from "node:os";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { createDesktopTaskHistoryFactory } from "../../src/interfaces/desktop/desktop-task-history.mjs";
import { mergeActiveTaskHistory, mergeCompletedTaskHistory } from "../../src/application/task-history.mjs";
import { createManagedTaskRun, createObservedTaskRun } from "../../src/domain/task-runs.mjs";
import { mergeCanonicalUserMessages } from "../../src/domain/canonical-user-messages.mjs";
import { createDesktopSnapshotFactory } from "../../src/interfaces/desktop/desktop-snapshot.mjs";
import { codexRolloutHistory } from "../../src/interfaces/telegram/task-view-controller.mjs";
import { parseCodexRolloutActivity, readCodexRolloutActivity } from "../../src/providers/codex/codex-rollout-activity.mjs";
import { message, observer, row, start, turnId } from "../providers/codex/codex-rollout-answer.fixture.mjs";
import { applyFixtureSnapshot, launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";
import { openClientEventFixture } from "./client-event.fixture.mjs";

const { loadThemeRegistry } = createRequire(import.meta.url)("../../theme-registry.cjs");

async function checkTurnCard(card) {
  const view = await card.evaluate((article) => {
    const history = article.querySelector(":scope > details[data-turn-history], :scope > [data-live-trace] > [data-turn-history]");
    const body = article.querySelector(":scope > .msg-body");
    const { backgroundColor, backgroundImage, borderTopWidth } = getComputedStyle(article);
    return { historyInside: Boolean(history), bodyAfter: Boolean(history?.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING),
      backgroundColor, backgroundImage, borderTopWidth };
  });
  assert.equal(view.historyInside, true);
  assert.equal(view.bodyAfter, true);
  assert.ok(view.backgroundImage !== "none" || view.backgroundColor !== "rgba(0, 0, 0, 0)",
    "the themed answer card has a visible background");
  assert.notEqual(view.borderTopWidth, "0px", "the answer keeps its themed border");
  return view;
}

test("rollout observer through desktop and shipped client renders exact commentary and final owners", async () => {
  const text = "Equal text belongs to distinct provider items.";
  const source = start() + message("comment-one", "commentary", text);
  let activity = parseCodexRolloutActivity(source);
  const service = observer(async () => activity);
  const binding = { provider: "codex", threadId: "thread-a", turnId,
    observer: true, exactTurnObserver: true, status: "running", operationKind: "user-turn" };
  const initial = await service.read(binding);
  const run = createObservedTaskRun(binding, initial);
  service.applyObserved(run, initial);
  const { desktopRunSnapshot } = createDesktopSnapshotFactory({
    runs: { titleFor: () => "Synthetic turn" },
    context: { latestUsage: () => null, compactionFor: () => null },
  });
  const value = snapshot();
  value.tasks[0].running = true;
  value.tasks[0].run = { ...desktopRunSnapshot(run, { operationKind: "user-turn" }), projectionState: "active" };
  assert.equal(value.tasks[0].run.response, "");
  assert.equal(value.tasks[0].run.responseItemId, "comment-one");
  assert.equal(value.tasks[0].run.responsePhase, "commentary");
  const history = { provider: "codex", threadId: "thread-a", streamId: "stream-a",
    start: 0, end: 1, total: 1, messageTotal: 1, version: "rollout-first",
    items: codexRolloutHistory(activity) };
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = await openFixture(page, { fixtureSnapshot: value, fixtureHistory: history });
    await page.locator("[data-stream-task-id='stream-a']").first().click();
    const card = page.locator("[data-chat-live]");
    const layout = page.locator("[data-live-turn-layout]");
    await page.waitForFunction(() => document.querySelector("[data-live-turn-layout]")?.innerText
      .includes("Equal text belongs to distinct provider items."));
    assert.equal((await layout.innerText()).split(text).length - 1, 1);
    assert.equal(await card.locator("[data-live-body]").isVisible(), false);
    if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await page.screenshot({
      path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "rollout-commentary.png"),
    });

    activity = parseCodexRolloutActivity(source + message("comment-two", "commentary", text));
    service.applyObserved(run, await service.read(run));
    const next = structuredClone(value);
    next.version = "rollout-second";
    next.tasks[0].run = { ...desktopRunSnapshot(run, { operationKind: "user-turn" }), projectionState: "active" };
    await applyFixtureSnapshot(page, next);
    await page.waitForFunction(() => document.querySelectorAll("[data-live-turn-layout] .turn-trace-reasoning").length === 2);
    assert.equal((await layout.innerText()).split(text).length - 1, 2,
      "two equal commentary items remain distinct");

    activity = parseCodexRolloutActivity(source + message("comment-two", "commentary", text)
      + message("final-one", "final_answer", text));
    service.applyObserved(run, await service.read(run));
    const final = structuredClone(next);
    final.version = "rollout-final-item";
    final.tasks[0].run = { ...desktopRunSnapshot(run, { operationKind: "user-turn" }), projectionState: "active" };
    await applyFixtureSnapshot(page, final);
    await page.waitForFunction(() => !document.querySelector("[data-chat-live] [data-live-body]").hidden);
    assert.equal(await card.locator("[data-live-body]").innerText(), text);
    assert.equal((await layout.innerText()).split(text).length - 1, 3,
      "the distinct streaming final remains visible beside both commentary items");
    assert.deepEqual(errors, []);
    if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await page.screenshot({
      path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "rollout-streaming-final.png"),
    });
  } finally {
    await browser.close();
  }
});

async function followCollapsedInterStreamCitation({ page, control, itemId }) {
  const report = page.locator('article[data-item-id="' + itemId + '"]');
  const disclosure = report.getByRole("button", { name: "Показать ещё", exact: true });
  assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
  assert.equal(await report.locator(".msg-annotation-content").count(), 0);

  await control.focus();
  await page.keyboard.press("Enter");
  await report.locator('.msg-annotation-content.is-citation-target[data-response-annotation-index="1"]').waitFor();
  assert.equal(await report.getByRole("button", { name: "Свернуть", exact: true }).getAttribute("aria-expanded"), "true");
}

test("adjacent Codex steer records keep one bubble at the partial rollout snapshot", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-adjacent-steer-"));
  const rollout = path.join(directory, "rollout.jsonl");
  const binding = { provider: "codex", threadId: "thread-a", streamId: "stream-a", turnId,
    status: "running", operationKind: "user-turn" };
  const { threadId, streamId } = binding;
  const text = "Keep the current setting.";
  let ordinal = 121820;
  const record = (type, payload) => JSON.stringify({ ordinal: ordinal++, type, payload }) + "\n";
  const rawUser = (id, value) => record("response_item", { type: "message", role: "user", id,
    internal_chat_message_metadata_passthrough: { turn_id: turnId, content_item_kinds: ["user.text"],
      content_item_metadata: [{ provenance: { type: "user" } }] },
    content: [{ type: "input_text", text: value }] });
  const completeUser = (id, clientId, value) => record("event_msg", {
    type: "item_completed", thread_id: threadId, turn_id: turnId,
    item: { id, type: "UserMessage", client_id: clientId, content: [{ type: "text", text: value }] },
  });
  const read = () => readCodexRolloutActivity(rollout, { freshnessMs: Number.POSITIVE_INFINITY });
  const service = observer(read);
  const { desktopRunSnapshot } = createDesktopSnapshotFactory({
    runs: { titleFor: () => "Adjacent clarification" },
    context: { latestUsage: () => null, compactionFor: () => null },
  });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(5_000);
    await writeFile(rollout, record("session_meta", { id: threadId })
      + record("event_msg", { type: "task_started", turn_id: turnId })
      + rawUser("msg-root", "Review the setting.") + completeUser("native-root", "root-command", "Review the setting."));
    const startedAt = new Date().toISOString();
    const run = createManagedTaskRun({ ...binding, startedAt, clientUserMessageId: "root-command",
      providerStart: { state: "observed", turnId, acceptedAt: startedAt } });
    const threadResult = { thread: { id: threadId, path: rollout, status: { type: "active" } } };
    const project = async (version) => {
      const activity = await read();
      const observation = await service.read(run, { threadResult });
      service.applyObserved(run, observation);
      run.userMessages = mergeCanonicalUserMessages(run.userMessages, observation.userMessages, {
        currentSnapshotAuthority: run.userMessageSnapshotAuthority,
        snapshotAuthority: observation.userMessageSnapshotAuthority,
      });
      run.userMessageSnapshotAuthority = observation.userMessageSnapshotAuthority;
      const state = snapshot();
      state.version = version;
      if (observation.active) Object.assign(state.tasks[0], { running: true,
        run: { ...desktopRunSnapshot(run, { operationKind: "user-turn" }), projectionState: "active" } });
      return { state, history: { ...binding, items: codexRolloutHistory(activity),
        start: 0, end: 1, total: 1, version } };
    };
    const initial = await project("initial");
    const errors = await openClientEventFixture(page, { surface: "web", localWeb: true,
      fixtureSnapshot: initial.state, fixtureHistory: initial.history });
    await page.locator("[data-stream-task-id='stream-a']").first().click();
    const composer = page.locator("[data-composer-input]");
    const bubbles = page.locator(".msg-user-bubble:visible").filter({ hasText: text });
    const bubbleIds = () => bubbles.evaluateAll(nodes => nodes.map(node => node.closest("[data-item-id]")?.dataset.itemId));
    let pending;
    await page.route(/\/api\/control(?:\?.*)?$/u, async route => {
      const request = route.request().postDataJSON();
      if (request.action !== "send-message") return route.fallback();
      pending.resolve({ route, id: request.params.clientUserMessageId, mode: request.params.followUpMode });
    });
    const sendSteer = async (expectedBubbles) => {
      pending = Promise.withResolvers();
      await composer.fill(text);
      await composer.press("Meta+Enter");
      const { route, id, mode } = await pending.promise;
      assert.equal(mode, "steer");
      const pendingCard = page.locator(".queue-item").filter({ hasText: text });
      assert.equal(await bubbles.or(pendingCard).count(), expectedBubbles,
        "the busy Stream projects one pending input before ACK");
      await route.fulfill({ json: { ok: true, result: { accepted: true, steered: true,
        provider: "codex", streamId, threadId, turnId, runId: run.id, clientUserMessageId: id } } });
      // The accepted steer is added to the active run as soon as the RPC
      // returns, independently of the rollout UserMessage completion.
      run.userMessages.push({ role: "user", clientUserMessageId: id, text, time: new Date().toISOString() });
      return id;
    };
    const show = async (version) => {
      const { state, history } = await project(version);
      await page.evaluate(({ state, history }) => {
        Object.assign(window.__agentHubFixture, { snapshot: state, history });
        document.querySelector("[data-provider-connection-retry]").click();
      }, { state, history });
      await page.waitForFunction(value => window.__clientAppliedVersion === value, version);
      return history;
    };

    const firstId = await sendSteer(1);
    await show("accepted-steer");
    const counts = [await bubbles.count()];
    await appendFile(rollout, rawUser("msg-steer-a", text));
    await show("partial-rollout");
    counts.push(await bubbles.count());
    const partialIds = await bubbleIds();
    if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await page.screenshot({
      path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "adjacent-steer-partial.png"),
    });
    await appendFile(rollout, completeUser("native-steer-a", firstId, text));
    await show("provider-confirmed");
    counts.push(await bubbles.count());
    const secondId = await sendSteer(2);
    assert.notEqual(firstId, secondId);
    await show("second-accepted");
    counts.push(await bubbles.count());
    await appendFile(rollout, rawUser("msg-steer-b", text));
    await show("second-partial");
    counts.push(await bubbles.count());
    await appendFile(rollout, completeUser("native-steer-b", secondId, text));
    await show("second-confirmed");
    counts.push(await bubbles.count());

    await appendFile(rollout, record("event_msg", { type: "task_complete", turn_id: turnId, last_agent_message: "Reviewed." }));
    const saved = await show("terminal");
    const users = saved.items[0].messages.filter(item => item.role === "user");
    assert.deepEqual(users.map(item => item.clientUserMessageId), ["root-command", firstId, secondId]);
    assert.notEqual(users[1].sourceOccurrenceId, users[2].sourceOccurrenceId);
    const expandBoth = async view => {
      const inputs = view.locator("[data-chat-log] .turn-inputs .turn-input > summary");
      await inputs.nth(1).waitFor();
      assert.equal(await inputs.count(), 2);
      await inputs.first().click();
      await inputs.last().click();
    };
    await expandBoth(page);
    counts.push(await bubbles.count());
    assert.deepEqual(counts, [1, 1, 1, 2, 2, 2, 2], `partial rollout DOM item IDs: ${partialIds.join(", ")}`);
    // The cold rollout fixture has no per-user receipt timestamps. Assert
    // identity in the DOM and provider ordering in the source projection above.
    assert.deepEqual(new Set(await bubbleIds()), new Set([firstId, secondId]));
    const reloaded = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const reloadErrors = await openFixture(reloaded, { surface: "web", localWeb: true, fixtureHistory: saved });
    await reloaded.locator("[data-stream-task-id='stream-a']").first().click();
    await expandBoth(reloaded);
    assert.equal(await reloaded.locator(".msg-user-bubble:visible").filter({ hasText: text }).count(), 2);
    assert.deepEqual(errors, []);
    assert.deepEqual(reloadErrors, []);
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function checkCodexReplyBeforeSteer(delivery) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-interleaved-steer-"));
  const rollout = path.join(directory, "rollout.jsonl");
  const filePath = path.join(directory, "tasks.json");
  const binding = { provider: "codex", threadId: "thread-a", streamId: "stream-a", turnId,
    projectRoot: directory, observer: true, exactTurnObserver: true, status: "running" };
  const rootId = "root-command";
  const steerId = "steer-command";
  const nativeSteerId = "native-steer-echo";
  const commentaryId = "ordinary-commentary";
  const commentaryText = "I'm checking the setting.";
  const replyId = delivery === "async" ? "call_async_reply" : "native_partial_reply";
  const replyText = "I checked the setting and will continue.";
  const annotation = { text: "Selected source", annotation: "Correct this setting." };
  const steer = `# Response annotations:\n<response-annotations>\n${JSON.stringify([annotation])}\n</response-annotations>`;
  const png = { id: "00000000-0000-4000-8000-000000000044.png", name: "check.png", type: "image/png" };
  const receipts = { forMessage: (message) => message.clientUserMessageId === steerId
    ? { ...binding, clientUserMessageId: steerId, result: { attachments: [png] } } : null };
  let ordinal = 2570;
  const record = (type, payload) => JSON.stringify({ ordinal: ordinal++, type, payload }) + "\n";
  const user = (id, text) => record("response_item", { type: "message", role: "user", id,
    internal_chat_message_metadata_passthrough: { turn_id: turnId }, content: [{ type: "input_text", text }] });
  const completed = (item) => record("event_msg", { type: "item_completed",
    thread_id: binding.threadId, turn_id: turnId, item });
  const userCompleted = (id, text) => completed({ type: "UserMessage", id: `provider:${id}`, client_id: id,
    content: [{ type: "text", text }] });
  const read = () => readCodexRolloutActivity(rollout, { freshnessMs: Number.POSITIVE_INFINITY });
  const service = observer(read);
  const { desktopRunSnapshot } = createDesktopSnapshotFactory({
    runs: { titleFor: () => "Interleaved clarification" },
    context: { latestUsage: () => null, compactionFor: () => null }, receipts,
  });
  const historyDTO = (items, version) => ({ ...binding, items, start: 0, end: 1, total: 1, version });
  const htmlUser = (page, id) => page.locator(`[data-item-id="${id}"] .msg-user-bubble`).filter({ visible: true });
  const replyBody = (card) => card.locator(`[data-turn-history-item="${replyId}"] .turn-trace-reasoning`);
  async function answerStyle(card) {
    return card.evaluate(node => {
      const styles = (element, properties) => {
        const computed = getComputedStyle(element);
        return Object.fromEntries(properties.map(property => [property, computed[property]]));
      };
      return {
        card: styles(node, ["backgroundColor", "backgroundImage", "borderColor", "borderRadius",
          "borderTopWidth", "paddingBlockStart", "paddingInlineStart", "boxShadow"]),
        body: styles(node.querySelector(":scope > .msg-body"), ["color", "fontSize", "lineHeight", "paddingInlineStart"]),
      };
    });
  }
  async function checkReply(card) {
    const reply = replyBody(card);
    await reply.filter({ hasText: replyText }).waitFor();
    assert.equal(await reply.count(), 1);
    const commentary = card.locator(`[data-turn-history-item="${commentaryId}"] .turn-trace-reasoning`);
    await commentary.filter({ hasText: commentaryText }).waitFor();
    assert.equal(await commentary.evaluate(node => !!node.closest("[data-turn-history-item]").querySelector(".msg")), false);
    const answer = card.locator(`[data-turn-history-item="${replyId}"] .msg-agent`);
    assert.equal(await answer.count(), 1, "the intermediate reply uses the answer card inside the timeline");
    assert.equal(await answer.getByText("Промежуточный ответ", { exact: true }).count(), 0);
    assert.equal(await answer.locator(":scope > .msg-head").count(), 0, "there is no empty header above the reply");
    assert.equal(await answer.locator("[data-answer-end]").count(), 0);
    const style = await answerStyle(answer);
    assert.notEqual(style.body.fontSize, await commentary.evaluate(node => getComputedStyle(node).fontSize),
      "ordinary commentary keeps trace typography");
    return style;
  }
  const assertReplyBeforeSteer = async (card) => {
    const reply = replyBody(card);
    assert.equal(await reply.evaluate((node, id) => {
      const steer = node.closest("[data-turn-history]")?.parentElement.querySelector(`[data-item-id="${id}"]`);
      return Boolean(steer && node.compareDocumentPosition(steer) & Node.DOCUMENT_POSITION_FOLLOWING);
    }, steerId), true);
  };
  let store;
  let browser;
  try {
    await writeFile(rollout, record("session_meta", { id: binding.threadId })
      + record("event_msg", { type: "task_started", turn_id: turnId })
      + user("native-root", "Check the setting.") + userCompleted(rootId, "Check the setting.")
      + record("response_item", { type: "message", role: "assistant", id: commentaryId, phase: "commentary",
        internal_chat_message_metadata_passthrough: { turn_id: turnId },
        content: [{ type: "output_text", text: commentaryText }] })
      + (delivery === "async"
        ? completed({ type: "AgentMessage", id: replyId, phase: "final_answer", delivery: "async",
          content: [{ type: "Text", text: replyText }] })
        : record("response_item", { type: "message", role: "assistant", id: replyId, phase: "partial_answer",
          internal_chat_message_metadata_passthrough: { turn_id: turnId },
          content: [{ type: "output_text", text: replyText }] }))
      + completed({ type: "CommandExecution", id: "exec-in-flight", status: "completed" }));
    const first = await service.read(binding);
    const run = createObservedTaskRun(binding, first);
    run.clientUserMessageId = rootId;
    run.promptPreview = first.prompt;
    const project = (observation, version) => {
      service.applyObserved(run, observation);
      run.userMessages = mergeCanonicalUserMessages(run.userMessages, observation.userMessages, {
        currentSnapshotAuthority: run.userMessageSnapshotAuthority,
        snapshotAuthority: observation.userMessageSnapshotAuthority,
      });
      run.userMessageSnapshotAuthority = observation.userMessageSnapshotAuthority;
      const state = snapshot();
      state.version = version;
      Object.assign(state.tasks[0], { running: true,
        run: { ...desktopRunSnapshot(run, { operationKind: "user-turn" }), projectionState: "active" } });
      return state;
    };
    const liveBefore = project(first, "before-user-completed");
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    await store.recordHistory(binding, codexRolloutHistory(await read()));
    const activeHistory = historyDTO(store.history(binding), "active-before-user-completed");
    assert.deepEqual(first.userMessages.map(user => user.clientUserMessageId), [rootId]);
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(4_000);
    const errors = await openFixture(page, { fixtureSnapshot: liveBefore, fixtureHistory: activeHistory });
    await page.locator("[data-stream-task-id='stream-a']").first().click();
    await htmlUser(page, rootId).waitFor();
    assert.equal(await htmlUser(page, nativeSteerId).count(), 0);
    const liveCard = page.locator("[data-chat-live]");
    const liveStyle = await checkReply(liveCard);
    if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) {
      await liveCard.screenshot({ path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, `${delivery}-reply-live.png`) });
    }

    await appendFile(rollout, user(nativeSteerId, steer) + userCompleted(steerId, steer));
    const bound = await service.read(run);
    const liveAfter = project(bound, "after-user-completed");
    await store.recordHistory(binding, codexRolloutHistory(await read()));
    const active = historyDTO(store.history(binding), "active-with-user-id");
    assert.deepEqual(active.items[0].messages.filter(message => message.role === "user")
      .map(message => message.clientUserMessageId), [rootId, steerId]);
    await page.evaluate((value) => { window.__agentHubFixture.history = value; }, active);
    await applyFixtureSnapshot(page, liveAfter);
    await htmlUser(page, steerId).waitFor();
    await assertReplyBeforeSteer(liveCard);
    assert.deepEqual(await checkReply(liveCard), liveStyle);
    assert.equal(await htmlUser(page, steerId).count(), 1);
    assert.equal(await htmlUser(page, nativeSteerId).count(), 0);
    assert.deepEqual(run.userMessages.map((user) => user.clientUserMessageId), [rootId, steerId]);
    const sourceOccurrenceId = run.userMessages[1].sourceOccurrenceId;
    assert.ok(sourceOccurrenceId);
    assert.deepEqual(liveAfter.tasks[0].run.userMessages[1].attachments, [png]);

    const final = `Result.\n\n:agent-annotation{index="1" batch="${steerId}"}`;
    await appendFile(rollout, record("event_msg", { type: "task_complete", turn_id: turnId, last_agent_message: final }));
    const cold = await readCodexRolloutActivity(rollout, { reparseTail: true });
    const turns = codexRolloutHistory(cold);
    assert.equal(turns[0].messages[1].sourceOccurrenceId, sourceOccurrenceId);
    await store.recordHistory(binding, turns);
    store.close();
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    const historyApi = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => binding.provider, threadId: () => binding.threadId, chatId: () => 42 },
      catalog: { entries: () => [{ ...binding, title: "Interleaved clarification" }] },
      historyReader: { read: async () => ({ history: store.history(binding) }) },
      runs: { forTask: () => null }, receipts,
      historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
      responseBudget: { fit: value => value },
    });
    const saved = await historyApi({ ...binding, includeActive: false });
    const savedUsers = saved.items[0].messages.filter(message => message.role === "user");
    assert.deepEqual(savedUsers.map(message => message.clientUserMessageId), [rootId, steerId]);
    assert.equal(savedUsers[1].sourceOccurrenceId, sourceOccurrenceId);
    assert.deepEqual(savedUsers[1].attachments, [png]);

    const assertSaved = async (view, { checkCollapsed = true } = {}) => {
      const answer = view.locator("[data-chat-log] article[data-role='agent']")
        .filter({ hasText: "Result." });
      const finalBody = answer.locator(":scope > .msg-body").filter({ hasText: "Result." });
      await finalBody.locator("[data-response-citation-index='1']").waitFor();
      assert.equal(await answer.locator(":scope > .msg-head .msg-author").count(), 1);
      assert.equal(await answer.locator(":scope > [data-answer-end]").count(), 1);
      const history = answer.locator("details[data-turn-history]");
      const open = await history.evaluate(node => node.open);
      if (checkCollapsed) {
        assert.equal(open, false);
        assert.equal(await replyBody(answer).filter({ visible: true }).count(), 0);
      }
      if (!open) await history.locator("summary").click();
      const input = history.locator(".turn-input");
      await input.waitFor();
      if (!await input.evaluate(node => node.open)) await input.locator("summary").click();
      await htmlUser(view, steerId).waitFor();
      await assertReplyBeforeSteer(answer);
      const retainedStyle = await checkReply(answer);
      const finalStyle = await answerStyle(answer);
      assert.deepEqual(retainedStyle, finalStyle);
      assert.deepEqual(liveStyle, finalStyle);
      assert.equal(await htmlUser(view, steerId).count(), 1);
      assert.equal(await htmlUser(view, nativeSteerId).count(), 0);
      await input.locator("summary").click();
      assert.equal(await htmlUser(view, steerId).count(), 0);
      await answer.locator("[data-response-citation-index='1']").click();
      await view.locator(`[data-item-id="${steerId}"] .is-citation-target`).waitFor();
    };
    await page.evaluate((value) => { window.__agentHubFixture.history = value; }, saved);
    const idle = snapshot();
    idle.version = "steer-terminal";
    await applyFixtureSnapshot(page, idle);
    await assertSaved(page);
    await page.locator("[data-stream-task-id='stream-b']:visible").first().click();
    await page.getByText("Result.", { exact: false }).waitFor({ state: "hidden" });
    await page.locator("[data-stream-task-id='stream-a']:visible").first().click();
    await assertSaved(page, { checkCollapsed: false });
    const reloaded = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    reloaded.setDefaultTimeout(4_000);
    const reloadErrors = await openFixture(reloaded, { fixtureHistory: saved });
    await reloaded.reload({ waitUntil: "load" });
    await reloaded.locator("[data-stream-task-id='stream-a']").first().click();
    await assertSaved(reloaded);
    if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) {
      await reloaded.locator("[data-chat-log] article[data-role='agent']")
        .filter({ hasText: "Result." }).screenshot({
          path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, `${delivery}-reply-after-reload.png`),
        });
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(reloadErrors, []);
  } finally {
    await browser?.close();
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
}

for (const delivery of ["async", "partial_answer"]) {
  test(`Codex preserves ${delivery} reply order through a later steer and reload`, { timeout: 30_000 },
    () => checkCodexReplyBeforeSteer(delivery));
}

test("commentary citation reaches the quoted user through live and streaming final", { timeout: 30_000 }, async () => {
  const raw = 'The correction is ready. :agent-annotation{index="1"}';
  const literal = 'Example `:agent-annotation{index="2"}`\n\n```text\n:agent-annotation{index="3"}\n```';
  const source = start() + message("quoted-comment", "commentary", raw + '\n\n' + literal);
  let activity = parseCodexRolloutActivity(source);
  const service = observer(async () => activity);
  const binding = { provider: "codex", threadId: "thread-a", turnId,
    observer: true, exactTurnObserver: true, status: "running", operationKind: "user-turn" };
  const initial = await service.read(binding);
  const run = createObservedTaskRun(binding, initial);
  service.applyObserved(run, initial);
  const { desktopRunSnapshot } = createDesktopSnapshotFactory({
    runs: { titleFor: () => "Quoted reply" },
    context: { latestUsage: () => null, compactionFor: () => null },
  });
  const user = { id: 'quoted-user', role: 'user', itemId: 'quoted-user', provider: 'codex', kind: "interstream", author: "S8",
    threadId: 'thread-a', turnId, text: 'Check this change',
    responseAnnotations: [{ text: 'Apply the correction', annotation: 'Is this ready?' }] };
  const live = desktopRunSnapshot(run, { operationKind: 'user-turn' });
  const partial = desktopRunSnapshot({ ...run, activityGroups: parseCodexRolloutActivity(
    start() + message('quoted-comment', 'commentary', raw.slice(0, -2)),
  ).activityGroups[turnId] }, { operationKind: 'user-turn' });
  const rawGroups = structuredClone(run.activityGroups);
  const history = { provider: 'codex', threadId: 'thread-a', streamId: 'stream-a',
    start: 0, end: 1, total: 1, messageTotal: 1, version: 'quoted-live',
    items: [{ id: turnId, active: true, completed: false, messages: [user] }] };
  const browser = await launchBrowser();
  try {
    for (const width of [1280, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 },
        isMobile: width === 390, hasTouch: width === 390 });
      page.setDefaultTimeout(3_000);
      try {
        const value = snapshot();
        value.tasks[0].running = true;
        value.tasks[0].run = { ...partial, projectionState: 'active' };
        const errors = await openFixture(page, { fixtureSnapshot: value, fixtureHistory: history });
        if (width === 390) await page.evaluate(() => window.AgentHub.showSelectedTask());
        else await page.locator("[data-stream-task-id='stream-a']").first().click();
        const trace = page.locator('[data-live-turn-layout] [data-turn-history] .turn-trace-reasoning');
        await trace.waitFor({ state: 'visible' });
        await checkTurnCard(page.locator("[data-chat-live]"));
        assert.equal((await trace.innerText()).includes(':agent-annotation'), false);
        assert.equal(await trace.locator('[data-response-citation-index="1"]').count(), 0);
        value.version = 'quoted-full-commentary';
        value.tasks[0].run = { ...live, projectionState: 'active' };
        await applyFixtureSnapshot(page, value);
        await trace.locator('[data-response-citation-index="1"]').waitFor({ state: 'visible' });
        assert.equal(await trace.locator('[data-response-citation-index="1"]').count(), 1);
        assert.ok(!(await trace.innerText()).includes(raw));
        assert.ok((await trace.locator('code').allTextContents()).includes(':agent-annotation{index="2"}'));
        assert.ok((await trace.locator('code').allTextContents()).some(text => text.includes(':agent-annotation{index="3"}')));
        const link = trace.locator('[data-response-citation-index="1"]');
        await followCollapsedInterStreamCitation({ page, control: link, itemId: user.itemId });
        const next = structuredClone(value);
        next.version = 'quoted-final';
        activity = parseCodexRolloutActivity(source + message('quoted-final', 'final_answer', raw));
        service.applyObserved(run, await service.read(run));
        next.tasks[0].run = { ...desktopRunSnapshot(run, { operationKind: 'user-turn' }), projectionState: 'active' };
        await applyFixtureSnapshot(page, next);
        await page.locator('[data-live-body] [data-response-citation-index="1"]').waitFor({ state: 'visible' });
        assert.equal(await trace.locator('[data-response-citation-index="1"]').count(), 1);
        if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await page.screenshot({
          path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, `commentary-citation-${width}.png`),
        });
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
  assert.deepEqual(run.activityGroups, rawGroups, 'presentation never rewrites canonical trace groups');
});

test("commentary citations survive SQLite history and addressed trace pages without rewriting source", { timeout: 30_000 }, async () => {
  const raw = 'A saved reply. :agent-annotation{index="1"}';
  const activity = parseCodexRolloutActivity(start() + message('saved-comment', 'commentary', raw));
  const groups = activity.activityGroups[turnId];
  const user = { role: 'user', itemId: 'saved-user', kind: "interstream", author: "S8", text: 'Check the saved reply',
    responseAnnotations: [{ text: 'Exact quoted change', annotation: 'Please check' }] };
  const directory = await mkdtemp(path.join(os.tmpdir(), 'hub-comment-citation-'));
  const binding = { provider: 'codex', threadId: 'thread-a', streamId: 'stream-a', projectRoot: directory };
  const filePath = path.join(directory, 'tasks.json');
  let store = new LocalTaskSyncStore({ filePath });
  let browser;
  try {
    await store.load();
    await store.recordHistory(binding, [{ id: turnId, completed: true, status: 'completed',
      prompt: user.text, answer: 'Final saved answer', activityGroups: groups,
      messages: [user, { role: 'agent', itemId: 'saved-final', text: 'Final saved answer' }] },
    { id: 'later-turn', completed: true, status: 'completed', prompt: 'A later question',
      messages: [{ role: 'user', itemId: 'later-user', text: 'A later question',
        responseAnnotations: [{ text: 'Unrelated later quote', annotation: 'Wrong later target' }] }] }]);
    store.close(); store = new LocalTaskSyncStore({ filePath }); await store.load();
    const before = structuredClone(store.history(binding));
    const page = { groups, generation: 'exact-generation', sourceHash: 'source-hash', sourceSize: 123, nextOffset: null };
    const api = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => 'codex', threadId: () => binding.threadId, chatId: () => 42 },
      catalog: { entries: () => [{ ...binding, title: 'Saved chat' }] },
      historyReader: { read: async () => ({ history: store.history(binding) }), refresh: async () => page },
      runs: { forTask: () => null }, receipts: { forMessage: () => null, forTurn: () => null },
      historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
      responseBudget: { fit: value => value },
    });
    const history = await api({ provider: 'codex', threadId: binding.threadId, includeActive: false });
    const detail = await api({ provider: 'codex', threadId: binding.threadId, tracePage: { turnId, offset: 0 } });
    assert.equal(detail.tracePage.generation, page.generation);
    assert.equal(detail.tracePage.sourceHash, page.sourceHash);
    assert.equal(detail.tracePage.groups[0].reasoning, raw);
    assert.equal(detail.tracePage.groups[0].responseAnnotationPresentation.text.includes(':agent-annotation'), false);
    assert.deepEqual(page.groups, groups, 'addressed read never alters its source');
    browser = await launchBrowser();
    for (const width of [1280, 390]) {
      const view = await browser.newPage({ viewport: { width, height: 900 }, isMobile: width === 390, hasTouch: width === 390 });
      view.setDefaultTimeout(3_000);
      try {
        const errors = await openFixture(view, { fixtureHistory: history });
        for (const reload of [false, true]) {
          if (reload) await view.reload({ waitUntil: 'load' });
          if (width === 390) await view.evaluate(() => window.AgentHub.showSelectedTask());
          else await view.locator("[data-stream-task-id='stream-a']").first().click();
          const disclosure = view.locator('details[data-turn-history]');
          await disclosure.locator('summary').click();
          const trace = disclosure.locator('.turn-trace-reasoning');
          const control = trace.locator('[data-response-citation-index="1"]');
          await control.waitFor({ state: 'visible' });
          assert.ok((await control.innerText()).includes('Please check'));
          assert.equal((await control.innerText()).includes('Wrong later target'), false);
          assert.equal((await trace.innerText()).includes(':agent-annotation'), false);
          await followCollapsedInterStreamCitation({ page: view, control, itemId: user.itemId });
        }
        assert.equal(await view.title(), 'Agent Hub');
        assert.deepEqual(errors, []);
        if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await view.screenshot({
          path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, `commentary-history-${width}.png`),
        });
      } finally { await view.close(); }
    }
    assert.deepEqual(store.history(binding), before, 'read/render/reload retain stored canonical source');
  } finally {
    await browser?.close(); store.close(); await rm(directory, { recursive: true, force: true });
  }
});

test("linked commentary can be quoted again and its exact source reopened after history reload", { timeout: 30_000 }, async () => {
  const raw = 'The correction is ready. :agent-annotation{index="1"}';
  const selectedText = 'The correction is ready.';
  const activity = parseCodexRolloutActivity(start() + message('requote-comment', 'commentary', raw));
  const group = {
    ...activity.activityGroups[turnId][0],
    responseAnnotationTarget: { itemId: "requote-user" },
    exchangeAfterUser: { itemId: "requote-user" },
  };
  const { desktopRunSnapshot } = createDesktopSnapshotFactory({
    runs: { titleFor: () => '' }, context: { latestUsage: () => null, compactionFor: () => null },
  });
  const live = desktopRunSnapshot({ id: 'requote-run', provider: 'codex', threadId: 'thread-a', turnId,
    status: 'running', responseText: '', responsePhase: 'commentary', activityGroups: [group] }, { operationKind: 'user-turn' });
  const firstUser = { role: 'user', itemId: 'requote-user', text: 'Check',
    responseAnnotations: [{ text: 'Original source', annotation: 'Exact user comment' }] };
  const value = snapshot(); value.tasks[0].running = true;
  value.tasks[0].run = { ...live, prompt: firstUser.text, userMessages: [firstUser], projectionState: 'active' };
  const initialHistory = { provider: 'codex', threadId: 'thread-a', streamId: 'stream-a', start: 0, end: 1,
    total: 1, messageTotal: 1, version: 'requote-live', items: [{ id: turnId, active: true, messages: [firstUser] }] };
  const browser = await launchBrowser();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'hub-comment-requote-'));
  const binding = { provider: 'codex', threadId: 'thread-a', streamId: 'stream-a', projectRoot: directory };
  const filePath = path.join(directory, 'tasks.json');
  let store = new LocalTaskSyncStore({ filePath });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(3_000);
    let annotation;
    try {
      const errors = await openFixture(page, { fixtureSnapshot: value, fixtureHistory: initialHistory });
      await page.locator('[data-stream-task-id="stream-a"]').first().click();
      await page.locator('[data-live-turn-layout] [data-response-citation-index="1"]').waitFor();
      const result = await page.evaluate(async ({ group, selectedText }) => {
        window.AgentHub.on('history:trace-page', ({ resolve }) => resolve({ groups: [group] }));
        const surface = document.querySelector('[data-live-turn-layout] .turn-trace-reasoning');
        const range = window.AgentHubMessageDisclosure.domRangeFromOffsets(surface, 0, selectedText.length);
        getSelection().removeAllRanges(); getSelection().addRange(range);
        const selection = selectedQuotableSelection();
        return { accepted: await addAnnotation(selection), draft: composerDraftState('stream-a') };
      }, { group: live.activityGroups[0], selectedText });
      assert.equal(result.accepted, true);
      annotation = result.draft.annotations[0];
      assert.equal(annotation.quote, selectedText);
      assert.equal(annotation.source.itemId, 'requote-comment');
      assert.deepEqual(errors, []);
    } finally { await page.close(); }

    await store.load();
    // The retained preview is shorter than the native source. Navigation must
    // read the exact full group, not weaken any source or rendered hash guard.
    await store.recordHistory(binding, [{ id: turnId, completed: true, status: 'completed',
      prompt: firstUser.text, answer: 'Saved final', activityGroups: [{ ...group, reasoning: selectedText }],
      messages: [firstUser, { role: 'agent', itemId: 'requote-final', text: 'Saved final' }] },
    { id: 'requote-followup', completed: true, status: 'completed', prompt: 'Check again', messages: [{
      role: 'user', itemId: 'followup-user', text: 'Check again',
      responseAnnotations: [{ text: annotation.quote, annotation: 'Quoted commentary', source: annotation.source }],
    }] }]);
    store.close(); store = new LocalTaskSyncStore({ filePath }); await store.load();
    const before = structuredClone(store.history(binding));
    const api = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => 'codex', threadId: () => binding.threadId, chatId: () => 42 },
      catalog: { entries: () => [{ ...binding, title: 'Requoted chat' }] },
      historyReader: { read: async () => ({ history: store.history(binding) }), refresh: async () => ({ groups: [group] }) },
      runs: { forTask: () => null }, receipts: { forMessage: () => null, forTurn: () => null },
      historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
      responseBudget: { fit: payload => payload },
    });
    const history = await api({ provider: 'codex', threadId: 'thread-a', includeActive: false });
    const fullPage = (await api({ provider: 'codex', threadId: 'thread-a', tracePage: { turnId, groupId: group.id } })).tracePage;
    assert.deepEqual(history.items[1].messages[0].responseAnnotations[0].source, annotation.source);
    for (const width of [1280, 390]) {
      const cold = await browser.newPage({ viewport: { width, height: 900 }, isMobile: width === 390, hasTouch: width === 390 });
      cold.setDefaultTimeout(3_000);
      try {
        const errors = await openFixture(cold, { fixtureHistory: history });
        for (const reload of [false, true]) {
          if (reload) await cold.reload({ waitUntil: 'load' });
          if (width === 390) await cold.evaluate(() => window.AgentHub.showSelectedTask());
          else await cold.locator('[data-stream-task-id="stream-a"]').first().click();
          await cold.evaluate(fullPage => window.AgentHub.on('history:trace-page', ({ resolve }) => resolve(fullPage)), fullPage);
          const quote = cold.locator('.msg-annotation-content[data-response-annotation-source]');
          await quote.click();
          await cold.locator('[data-citation-trace] .msg-source-citation-highlight').waitFor();
          assert.equal((await cold.locator('[data-citation-trace] .msg-source-citation-highlight').allTextContents()).join(''), selectedText);
          assert.ok((await cold.locator('[data-citation-trace]').innerText()).includes('Exact user comment'));
          assert.equal((await cold.locator('[data-citation-trace]').innerText()).includes('Quoted commentary'), false);
        }
        assert.deepEqual(errors, []);
        if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await cold.screenshot({
          path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, `requote-history-${width}.png`),
        });
      } finally { await cold.close(); }
    }
    assert.deepEqual(store.history(binding), before);
    assert.equal(group.reasoning, raw);
  } finally { await browser.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
});



test("the live card keeps its theme and shows a single current action at the bottom", { timeout: 30_000 }, async () => {
  const registry = loadThemeRegistry(process.env.AGENT_HUB_TEST_WEB_APP_ROOT
    ?? path.resolve(import.meta.dirname, "../../assets/web-app"));
  const value = snapshot();
  Object.assign(value.tasks[0], { running: true, run: {
    provider: "codex", threadId: "thread-a", streamId: "stream-a", turnId,
    projectionState: "active", operationKind: "user-turn", stage: "Этап завершён.",
  } });
  const browser = await launchBrowser();
  try {
    for (const [id, width] of [["nexus", 1280], ["orbit", 390]]) {
      const narrow = width === 390;
      const page = await browser.newPage({ viewport: { width, height: 900 }, isMobile: narrow, hasTouch: narrow });
      page.setDefaultTimeout(4_000);
      try {
        const errors = await openFixture(page, { fixtureSnapshot: value,
          themeRegistry: { ...registry, themes: registry.themes.filter(theme => theme.id === id) } });
        if (narrow) await page.evaluate(() => window.AgentHub.showSelectedTask());
        else await page.locator("[data-stream-task-id='stream-a']").first().click();
        const card = page.locator("[data-chat-live]");
        await card.getByText("Этап завершён.", { exact: true }).waitFor();
        assert.equal(await card.locator("[data-live-stage]").textContent(), "Готовит ответ");
        assert.equal(await card.locator("[data-live-body]").isVisible(), false);
        assert.equal(await page.locator("[data-live-turn-layout] [data-turn-history]").count(), 0);
        const metrics = await card.evaluate((node) => {
          const { backgroundColor, backgroundImage, borderTopWidth, paddingLeft } = getComputedStyle(node);
          return { backgroundColor, backgroundImage, borderTopWidth, paddingLeft,
            display: getComputedStyle(node.parentElement).display };
        });
        assert.equal(metrics.display, "contents");
        assert.ok(metrics.backgroundImage !== "none" || metrics.backgroundColor !== "rgba(0, 0, 0, 0)",
          `${id} stage displays its card background before any answer`);
        if (id === "nexus") assert.match(metrics.backgroundColor, /^rgb\(/u, "Nexus has a solid base");
        assert.notEqual(metrics.borderTopWidth, "0px");
        assert.notEqual(metrics.paddingLeft, "0px");
        assert.deepEqual(errors, []);
        if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await page.screenshot({
          path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, `stage-only-${id}.png`),
        });
        const working = structuredClone(value);
        working.version = "running-tool";
        Object.assign(working.tasks[0].run, {
          stage: "Проверяю текущий файл",
          response: "Текст ответа",
          responsePhase: "final_answer",
          activityGroups: [{ id: "commentary", reasoning: "Видимый комментарий", activities: [
            { id: "past", label: "Завершённый инструмент", detail: "previous_tool", status: "completed" },
            { id: "current", label: "Выполняется инструмент", detail: "current_tool", status: "running" },
          ] }],
        });
        await applyFixtureSnapshot(page, working);
        await card.getByText("Видимый комментарий", { exact: true }).waitFor();
        await card.getByText("Текст ответа", { exact: true }).waitFor();
        const action = card.locator("[data-live-stage-detail]:visible");
        assert.equal(await action.count(), 1);
        assert.equal(await action.textContent(), "Проверяю текущий файл");
        assert.equal(await action.evaluate(node => node === node.parentElement.lastElementChild), true);
        assert.equal(await card.locator(".activity-item, summary").count(), 0);
        assert.equal(await action.evaluate(node => getComputedStyle(node).whiteSpace), "nowrap");
        const next = structuredClone(working);
        next.version = "next-tool";
        next.tasks[0].run.stage = "";
        next.tasks[0].run.activityGroups[0].activities[1].status = "completed";
        next.tasks[0].run.activityGroups[0].activities.push({
          id: "next", label: "Выполняется инструмент", detail: "next_tool\nВнутренний вывод", status: "running",
        });
        await applyFixtureSnapshot(page, next);
        await card.getByText("Выполняется инструмент · next_tool", { exact: true }).waitFor();
        assert.equal(await action.count(), 1);
        assert.equal(await card.locator(".activity-item, summary").count(), 0);
        assert.deepEqual(errors, []);
        if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await page.screenshot({
          path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, `current-action-${id}.png`),
        });
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});

test("a tool-only live preview opens omitted commentary on demand", { timeout: 25_000 }, async () => {
  const fixtureSnapshot = snapshot();
  Object.assign(fixtureSnapshot.tasks[0], { running: true, run: {
    provider: "codex", threadId: "thread-a", streamId: "stream-a", turnId,
    projectionState: "active", operationKind: "user-turn", stage: "Ход выполняется",
    activityGroups: [{ id: "latest-tool", reasoning: "", omittedGroupsBefore: 2, activities: [
      { id: "current", label: "Выполняется инструмент", detail: "current_tool", status: "running" },
    ] }],
  } });
  const browser = await launchBrowser();
  try {
    for (const width of [1280, 390]) {
      const mobile = width === 390;
      const page = await browser.newPage({ viewport: { width, height: 900 }, isMobile: mobile, hasTouch: mobile });
      page.setDefaultTimeout(4_000);
      const reads = [];
      try {
        const errors = await openFixture(page, { fixtureSnapshot, tracePageReader: params => {
          reads.push(params);
          return { provider: params.provider, threadId: params.threadId, tracePage: {
            turnId: params.tracePage.turnId, offset: 0, generation: "fixture", sourceHash: "fixture",
            groups: [{ id: "old-commentary", reasoning: "Earlier visible agent commentary", phase: "commentary", activities: [] }],
          } };
        } });
        if (mobile) await page.evaluate(() => window.AgentHub.showSelectedTask());
        else await page.locator("[data-stream-task-id='stream-a']").first().click();
        const card = page.locator("[data-chat-live]");
        const action = card.getByText("Выполняется инструмент · current_tool", { exact: true });
        await action.waitFor();
        const archive = card.locator("details.turn-trace-archive");
        assert.equal(await archive.count(), 1);
        assert.equal(await archive.evaluate(node => node.open), false);
        assert.equal(await card.locator(".activity-item").count(), 0);
        assert.equal(await card.getByText("Earlier visible agent commentary", { exact: true }).count(), 0);
        assert.equal(reads.length, 0);

        await archive.getByText("Все этапы", { exact: true }).click();
        await archive.getByText("Earlier visible agent commentary", { exact: true }).waitFor();
        assert.equal(reads.length, 1);
        assert.deepEqual([reads[0].provider, reads[0].threadId, reads[0].tracePage.turnId, reads[0].tracePage.offset],
          ["codex", "thread-a", turnId, 0]);
        assert.equal(await action.count(), 1);
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});

test("late visible native reasoning stays before the tools and clarification that followed its start", { timeout: 20_000 }, async () => {
  const identity = { provider: "codex", threadId: "thread-a", turnId };
  const streamId = "stream-a";
  const sequence = "97a2d709-bb56-4fdc-8dcb-ffd31d7442ae";
  const root = { ...identity, id: "native-root", role: "user", text: "Initial prompt", turnUserSlot: "root" };
  const steer = { ...identity, id: "native-steer", role: "user", text: "Follow-up", turnUserSlot: "steer" };
  const users = [root, steer].map(user => ({ ...user, itemId: user.id, providerAccepted: true }));
  const tool = (id, detail, index, itemId) => ({
    id, detail, type: "command", label: "Tool", status: "completed",
    ...(Number.isInteger(index) ? { nativeOrder: { sequence, index }, exchangeAfterUser: { itemId } } : {}),
  });
  const first = tool("first", "Tool before follow-up", 1, root.id);
  const last = tool("last", "Tool after follow-up", 2, steer.id);
  const legacyFirst = tool("legacy-first", "Legacy entry one");
  const legacySecond = tool("legacy-second", "Legacy entry two");
  const summary = { id: "reasoning:late", sourceItemId: "late", reasoning: "Earlier reasoning received late",
    nativeOrder: { sequence, index: 0 }, exchangeAfterUser: { itemId: root.id }, activities: [] };
  const activities = entries => ({ id: "tool-group", reasoning: "", activities: entries });
  const raw = [activities([first, legacyFirst, last, legacySecond]), summary];
  const canonical = [{ ...summary, activities: [legacyFirst, first, legacySecond, last] }];
  const expected = [summary.reasoning, legacyFirst.detail, first.detail, legacySecond.detail, steer.text, last.detail];
  const readOrder = (panel) => panel.locator(".turn-trace-reasoning, .turn-history-user .msg-body, .activity-detail")
    .evaluateAll(entries => entries.map(entry => entry.innerText.trim()));
  const history = { ...identity, streamId, start: 0, end: 1, total: 1, messageTotal: 2,
    version: "native-order", items: [{ id: turnId, active: true, prompt: root.text, messages: users }] };
  const active = snapshot();
  Object.assign(active.tasks[0], { running: true, run: { ...identity, operationKind: "user-turn",
    projectionState: "active", stage: "Ход выполняется", activityGroups: raw, userMessages: users } });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = await openFixture(page, { fixtureSnapshot: active, fixtureHistory: history });
    await page.locator("[data-stream-task-id='stream-a']").first().click();
    const live = page.locator("[data-chat-live] [data-turn-history]");
    await live.getByText(summary.reasoning, { exact: true }).waitFor();
    await live.getByText(steer.text, { exact: true }).waitFor();
    assert.deepEqual(await readOrder(live), [summary.reasoning, steer.text]);
    await page.close();
    const cold = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const retainedErrors = await openFixture(cold, { fixtureHistory: {
      ...history, version: "native-order-saved", messageTotal: 3, items: [{ id: turnId, completed: true,
        prompt: root.text, answer: "A completed final", activityGroups: canonical,
        messages: [...users, { role: "agent", itemId: "saved", text: "A completed final" }] }],
    } });
    await cold.locator("[data-stream-task-id='stream-a']").first().click();
    const saved = cold.locator("details[data-turn-history]");
    await saved.locator("summary").click();
    await saved.getByText(summary.reasoning, { exact: true }).waitFor();
    await saved.locator(".turn-input > summary").click();
    assert.deepEqual(await readOrder(saved), expected);
    assert.equal(await cold.locator(".turn-input-preview").textContent(), steer.text);
    assert.deepEqual(errors, []);
    assert.deepEqual(retainedErrors, []);
  } finally { await browser.close(); }
});

test("phased Codex output stays ordered through tools, final delivery and interrupted history", { timeout: 45_000 }, async () => {
  const shared = "Equal text in separate provider items.";
  const browserControl = '::browser-complete{title="Проверил доступ к браузеру"}';
  const user = (id, text) => row("response_item", {
    type: "message", role: "user", id,
    internal_chat_message_metadata_passthrough: { turn_id: turnId },
    content: [{ type: "input_text", text }],
  });
  const tool = (id, name) => row("response_item", {
    type: "function_call", id, call_id: id, name,
    internal_chat_message_metadata_passthrough: { turn_id: turnId },
  });
  const commentary = start() + user("phase-user", "Show your progress.")
    + message("phase-comment", "commentary", shared)
    + message("phase-browser-control", "commentary", browserControl)
    + tool("phase-tool-a", "first_check");
  const partial = commentary + user("steer-one", "First follow-up.")
    + message("phase-part-one", "partial_answer", shared)
    + tool("phase-tool-b", "second_check") + user("steer-two", "Second follow-up.")
    + tool("phase-tool-c", "check_after_steer")
    + message("phase-part-two", "partial_answer", shared);
  const commentaryOrder = ["phase-comment", "phase-browser-control"];
  const exchangeOrder = [...commentaryOrder, "steer-one", "phase-part-one", "steer-two", "phase-part-two"];
  const checkFinalInputs = async (card) => {
    const timeline = card.locator("details[data-turn-history]");
    await assertToolOrder(timeline);
    const inputs = card.locator(":scope > details[data-turn-history] + .turn-inputs");
    assert.equal(await card.locator(":scope > .turn-inputs + .msg-body").count(), 1);
    assert.equal(await inputs.locator(".turn-input").count(), 0);
    const first = await timeline.locator(".turn-input").first().elementHandle();
    assert.equal(await timeline.locator(".turn-input[open]").count(), 0);
    await timeline.locator(".turn-input > summary").first().click();
    await timeline.locator(":scope > summary").click();
    await inputs.locator(".turn-input[open]").waitFor();
    assert.equal(await inputs.locator(".turn-input").first().evaluate((panel, ref) => panel === ref, first), true);
    assert.deepEqual(await exchangeIds(inputs), ["steer-one", "steer-two"]);
    assert.deepEqual(await inputs.locator(".turn-input-preview").allTextContents(), ["First follow-up.", "Second follow-up."]);
    assert.deepEqual(await inputs.locator(".turn-input .msg-author").allTextContents(), ["Вы", "Вы"]);
    assert.equal(await inputs.locator(".turn-input[open]").count(), 1);
    const toggles = inputs.locator(".turn-input > summary");
    await toggles.last().click();
    await assertRightAlignedFollowups(inputs);
    const actions = await inputs.locator(".msg-actions").first().boundingBox();
    const following = await toggles.last().boundingBox();
    assert.ok(actions.y + actions.height <= following.y);
    await timeline.locator(":scope > summary").click();
    await timeline.locator(".turn-input[open]").first().waitFor();
    assert.equal(await timeline.locator(".turn-input[open]").count(), 2);
    await assertRightAlignedFollowups(timeline);
    await assertToolOrder(timeline);
  };
  const exchangeIds = (panel) => panel.locator("[data-turn-history-item]")
    .evaluateAll(nodes => nodes.map(node => node.dataset.turnHistoryItem));
  const assertRightAlignedFollowups = async (panel) => {
    const bounds = await panel.evaluate((node) => {
      const { x, width } = (node.querySelector(".turn-history-items") ?? node).getBoundingClientRect();
      return { x, width };
    });
    assert.ok(bounds);
    for (const id of ["steer-one", "steer-two"]) {
      const bubble = await panel.locator(`[data-turn-history-item="${id}"] .msg-user-bubble`).boundingBox();
      assert.ok(bubble, `${id} is visible`);
      assert.ok(bubble.x > bounds.x + 12, `${id} is inset from the left of the timeline`);
      assert.ok(Math.abs(bubble.x + bubble.width - bounds.x - bounds.width) <= 2,
        `${id} is aligned to the right of the timeline (bubble: ${bubble.x + bubble.width}, timeline: ${bounds.x + bounds.width})`);
    }
  };
  const assertToolOrder = async (panel) => {
    assert.deepEqual(await panel.locator(".turn-history-items > *")
      .evaluateAll(nodes => nodes.map(node => node.dataset.turnHistoryItem ?? node.className)),
      [...commentaryOrder, "activity-feed", "steer-one", "phase-part-one", "activity-feed",
        "steer-two", "activity-feed", "phase-part-two"]);
  };
  const final = partial + message("phase-final", "final_answer", "A separate final.");
  let activity = parseCodexRolloutActivity(commentary);
  const service = observer(async () => activity);
  const binding = { provider: "codex", threadId: "thread-a", streamId: "stream-a", turnId,
    observer: true, exactTurnObserver: true, status: "running", operationKind: "user-turn" };
  const initial = await service.read(binding);
  const run = createObservedTaskRun(binding, initial);
  const { desktopRunSnapshot } = createDesktopSnapshotFactory({
    runs: { titleFor: () => "Phased turn" },
    context: { latestUsage: () => null, compactionFor: () => null },
  });
  async function project(source, version) {
    activity = parseCodexRolloutActivity(source);
    const observation = await service.read(run);
    service.applyObserved(run, observation);
    run.promptPreview ||= observation.prompt;
    run.userMessages = mergeCanonicalUserMessages(run.userMessages, observation.userMessages, {
      authority: observation.userMessageSnapshotAuthority,
    });
    const value = snapshot();
    value.version = version;
    value.tasks[0].running = true;
    value.tasks[0].run = { ...desktopRunSnapshot(run, { operationKind: "user-turn" }), projectionState: "active" };
    return value;
  }
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-phased-answer-"));
  let store;
  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(4_000);
    const themeRegistry = loadThemeRegistry(process.env.AGENT_HUB_TEST_WEB_APP_ROOT
      ?? path.resolve(import.meta.dirname, "../../assets/web-app"));
    const nexus = { ...themeRegistry, themes: themeRegistry.themes.filter(theme => theme.id === "nexus") };
    const twoActiveTurns = async (source, version) => {
      const value = await project(source, version);
      const { run: firstRun } = value.tasks[0];
      const other = value.tasks[1];
      const secondRun = {
        ...firstRun,
        streamId: other.streamId,
        threadId: other.threadId,
        turnId: "phase-other-turn",
        userMessages: [],
        prompt: "Other task",
        activityGroups: [{ id: "commentary:other", sourceItemId: "other", phase: "commentary",
          reasoning: "Progress in the other turn.", activities: [] }],
      };
      value.tasks[1] = { ...other, running: true, run: secondRun };
      return value;
    };
    const errors = await openFixture(page, { themeRegistry: nexus,
      fixtureSnapshot: await twoActiveTurns(commentary, "phase-comment"),
      fixtureHistory: { ...binding, start: 0, end: 1, total: 1, version: "phase-history", items: codexRolloutHistory(activity) } });
    await page.locator("[data-stream-task-id='stream-a']").first().click();
    const card = page.locator("[data-chat-live]");
    const exchange = page.locator("[data-live-turn-layout] [data-turn-history]");
    await exchange.getByText(shared, { exact: true }).waitFor();
    await exchange.getByText(browserControl, { exact: true }).waitFor();
    assert.equal(await page.getByText(browserControl, { exact: true }).count(), 1);
    assert.equal(await exchange.getByText("По ходу работы", { exact: true }).count(), 0);
    assert.equal(await page.locator("html").getAttribute("data-theme"), "nexus");
    const waiting = await checkTurnCard(card);
    assert.match(waiting.backgroundImage, /^linear-gradient\(/u);
    assert.match(waiting.backgroundColor, /^rgb\(/u, "Nexus has a solid base");
    assert.equal(await card.locator("[data-live-body]").isVisible(), false);

    assert.equal(await card.locator("details[data-turn-history]").count(), 0, "live history has no disclosure");
    assert.equal(await exchange.locator(".activity-feed > summary").count(), 1);
    await applyFixtureSnapshot(page, await twoActiveTurns(partial, "phase-partial"));
    await exchange.locator('[data-turn-history-item="steer-two"]').waitFor();
    await page.locator("[data-stream-task-id='stream-b']").first().click();
    await exchange.getByText("Progress in the other turn.", { exact: true }).waitFor();
    assert.equal(await exchange.getByText("Second follow-up.", { exact: true }).count(), 0);
    await page.locator("[data-stream-task-id='stream-a']").first().click();
    await exchange.locator('[data-turn-history-item="steer-two"]').waitFor();
    await exchange.locator('[data-turn-history-item="phase-part-two"] .msg-agent').waitFor();
    assert.deepEqual(await exchangeIds(exchange), exchangeOrder);
    assert.equal(await page.getByText("Show your progress.", { exact: true }).count(), 1);
    assert.equal(await page.getByText("First follow-up.", { exact: true }).count(), 1);
    assert.equal(await exchange.getByText(shared, { exact: true }).count(), 3);
    assert.equal(await card.locator("[data-live-body]").isVisible(), false);
    assert.equal(await page.getByText("Ответ готов", { exact: true }).count(), 0);
    assert.equal(await page.locator("[data-chat-stop]").filter({ visible: true }).count(), 1);
    const groups = await exchange.locator(".turn-trace-reasoning").evaluateAll(nodes => nodes.map(node => node.dataset.traceGroupId));
    assert.deepEqual(groups, [
      "commentary:phase-comment", "commentary:phase-browser-control",
      "partial_answer:phase-part-one", "partial_answer:phase-part-two",
    ]);
    assert.equal(await exchange.locator(".activity-item").count(), 0);
    await assertRightAlignedFollowups(exchange);

    await applyFixtureSnapshot(page, await project(final, "phase-final"));
    await card.locator("[data-live-body]").getByText("A separate final.").waitFor();
    const streaming = await checkTurnCard(card);
    assert.equal(streaming.backgroundImage, waiting.backgroundImage);
    assert.equal(streaming.backgroundColor, waiting.backgroundColor);
    assert.equal(await exchange.getByText(shared, { exact: true }).count(), 3);
    assert.equal(await exchange.locator(".activity-item").count(), 0);
    assert.equal(await card.locator("details[data-turn-history]").count(), 0);
    assert.equal(await exchange.locator(".activity-feed > summary").count(), 3);
    assert.equal(await page.getByText("Ответ готов", { exact: true }).count(), 0);
    assert.deepEqual(errors, []);
    if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await page.screenshot({
      path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "phased-output-live.png"),
    });

    const savedBinding = { ...binding, projectRoot: directory };
    const complete = row("event_msg", { type: "task_complete", turn_id: turnId, last_agent_message: "A separate final." });
    const interrupted = row("event_msg", { type: "turn_aborted", turn_id: turnId });
    for (const [terminal, expectedFinal, partialCount] of [
      [final + complete, true, 2], [partial + interrupted, false, 2], [commentary + interrupted, false, 0],
    ]) {
      const filePath = path.join(directory, `tasks-${expectedFinal}-${partialCount}.json`);
      const databaseFile = path.join(directory, `journal-${expectedFinal}-${partialCount}.sqlite`);
      store?.close();
      store = new LocalTaskSyncStore({ filePath, databaseFile });
      await store.load();
      await store.recordHistory(savedBinding, codexRolloutHistory(parseCodexRolloutActivity(terminal)));
      store.close();
      store = new LocalTaskSyncStore({ filePath, databaseFile });
      await store.load();
      const api = createDesktopTaskHistoryFactory({
        selection: { activeProvider: () => "codex", threadId: () => binding.threadId, chatId: () => 42 },
        catalog: { entries: () => [{ ...savedBinding, title: "Phased history" }] },
        historyReader: { read: async () => ({ history: store.history(savedBinding) }) },
        runs: { forTask: () => null }, receipts: { forMessage: () => null, forTurn: () => null },
        historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
        responseBudget: { fit: value => value },
      });
      const history = await api({ provider: "codex", threadId: binding.threadId, includeActive: false });
      assert.equal(history.items[0].completed, expectedFinal);
      if (expectedFinal) {
        await page.evaluate((history) => { window.__agentHubFixture.history = history; }, history);
        const settled = snapshot();
        settled.version = "phase-turn-completed";
        settled.tasks[0].running = false;
        settled.tasks[0].run = null;
        await applyFixtureSnapshot(page, settled);
        await page.locator("[data-chat-stop]").filter({ visible: true }).waitFor({ state: "detached" });
        const historyPanel = page.locator("[data-chat-log] [data-turn-history]");
        await historyPanel.waitFor();
        assert.equal(await historyPanel.evaluate(node => node.open), false);
        const settledCard = page.locator("[data-chat-log] article[data-role='agent']")
          .filter({ hasText: "A separate final." });
        const retained = await checkTurnCard(settledCard);
        assert.equal(retained.backgroundImage, streaming.backgroundImage);
        assert.equal(retained.backgroundColor, streaming.backgroundColor);
        if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await page.screenshot({
          path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "phased-output-settled.png"),
        });
        await historyPanel.locator(":scope > summary").click();
        await historyPanel.locator('[data-turn-history-item="phase-comment"]').waitFor();
        assert.match((await historyPanel.locator(":scope > summary").innerText()).replace(/\s+/gu, " "), /^Выполненные действия \(7\)$/u);
        assert.equal(await settledCard.locator(":scope > .msg-body").isVisible(), true);
        assert.equal(await settledCard.locator("details[data-turn-history]").count(), 1);
        assert.equal(await settledCard.locator(":scope > .msg-body").evaluate((body) => (
          window.AgentHubMessageDisclosure.responseAnnotationSurfaceLocator(body.parentElement, body).surfaceIndex
        )), 0, "nested follow-up bodies cannot change the final answer citation locator");
        assert.deepEqual(await exchangeIds(historyPanel), exchangeOrder);
        await checkFinalInputs(settledCard);
        if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await page.screenshot({
          path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "right-followups-history.png"),
        });
      }
      const saved = await browser.newPage({ viewport: { width: 390, height: 900 }, isMobile: true, hasTouch: true });
      saved.setDefaultTimeout(4_000);
      const savedErrors = await openFixture(saved, { fixtureHistory: history, themeRegistry: nexus });
      for (const reload of [false, true]) {
        if (reload) await saved.reload({ waitUntil: "load" });
        await saved.evaluate(() => window.AgentHub.showSelectedTask());
        const panel = saved.locator("[data-chat-log] [data-turn-history]");
        await panel.waitFor();
        assert.equal(await panel.evaluate(node => node.open), false);
        if (expectedFinal) {
          const savedCard = saved.locator("[data-chat-log] article[data-role='agent']")
            .filter({ hasText: "A separate final." });
          const mobile = await checkTurnCard(savedCard);
          assert.equal(mobile.backgroundImage, streaming.backgroundImage);
          assert.equal(await savedCard.locator(":scope > .msg-body").isVisible(), true);
        }
        await panel.locator(":scope > summary").click();
        await panel.locator('[data-turn-history-item="phase-comment"]').waitFor();
        assert.deepEqual(await exchangeIds(panel), expectedFinal || partialCount ? exchangeOrder : commentaryOrder);
        if (expectedFinal) {
          await checkFinalInputs(panel.locator(".."));
        } else if (partialCount) {
          await assertToolOrder(panel);
          await assertRightAlignedFollowups(panel);
          const actions = await panel.locator('[data-turn-history-item="steer-one"] .msg-actions').boundingBox();
          const following = await panel.locator('[data-turn-history-item="phase-part-one"]').boundingBox();
          assert.ok(actions.y + actions.height <= following.y, "input actions cannot cover the following answer");
        }
        assert.equal(await panel.getByText("По ходу работы", { exact: true }).count(), 0);
        assert.equal(await panel.getByText(browserControl, { exact: true }).count(), 1);
        assert.equal(await saved.getByText(browserControl, { exact: true }).count(), 1);
        assert.equal(await panel.locator('.msg-agent[data-phase="partial_answer"]').count(), partialCount);
        assert.equal(await panel.getByText("Промежуточный ответ", { exact: true }).count(), 0);
        assert.equal(await saved.getByText(shared, { exact: true }).count(), 1 + partialCount);
        assert.equal(await saved.getByText("A separate final.", { exact: true }).count(), expectedFinal ? 1 : 0);
        assert.equal(await saved.title(), "Agent Hub");
      }
      assert.deepEqual(savedErrors, []);
      if (!expectedFinal && partialCount && process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await saved.screenshot({
        path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "phased-output-interrupted.png"),
      });
      await saved.close();
    }
  } finally {
    await browser?.close();
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Inter-Stream follow-ups keep their compact disclosure in live and retained turn cards", { timeout: 30_000 }, async () => {
  const identity = { provider: "codex", threadId: "thread-a", turnId };
  const root = { ...identity, role: "user", itemId: "root", text: "Initial prompt", turnUserSlot: "root" };
  const followup = { ...identity, role: "user", itemId: "foreign-followup", turnUserSlot: "steer",
    kind: "interstream", author: "S8", text: "Short title\n\nBody only after expansion." };
  const direct = { ...identity, role: "user", itemId: "direct-followup", turnUserSlot: "steer",
    text: "My first paragraph.\n\nMy second paragraph." };
  const users = [root, followup, direct].map(user => ({ ...user, providerAccepted: true }));
  const history = { ...identity, streamId: "stream-a", start: 0, end: 1, total: 1, messageTotal: 3,
    version: "interstream-followups", items: [{ id: turnId, active: true, prompt: root.text, messages: users }] };
  const active = snapshot();
  Object.assign(active.tasks[0], { running: true, run: { ...identity, operationKind: "user-turn",
    projectionState: "active", stage: "Ход выполняется", userMessages: users } });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });
    const errors = await openFixture(page, { fixtureSnapshot: active, fixtureHistory: history });
    await page.evaluate(() => window.AgentHub.showSelectedTask());
    const live = page.locator("[data-chat-live] [data-turn-history]");
    const report = panel => panel.locator('[data-item-id="foreign-followup"]');
    const more = panel => report(panel).getByRole("button", { name: "Показать ещё", exact: true });
    await live.getByText("Служебное · S8", { exact: true }).waitFor();
    assert.equal(await more(live).getAttribute("aria-expanded"), "false");
    assert.equal(await report(live).getByText("Body only after expansion.", { exact: true }).count(), 0);
    const ordinary = live.locator('[data-item-id="direct-followup"]');
    await ordinary.getByText("My second paragraph.", { exact: true }).waitFor();
    assert.equal(await ordinary.locator("[data-message-disclosure]").count(), 0);

    await more(live).click();
    await report(live).getByText("Body only after expansion.", { exact: true }).waitFor();
    const next = structuredClone(active);
    next.version = "interstream-live-refresh";
    next.tasks[0].run.activityGroups = [{ id: "another-comment", phase: "commentary",
      reasoning: "New commentary after the report was opened.", activities: [] }];
    await applyFixtureSnapshot(page, next);
    await live.getByText("New commentary after the report was opened.", { exact: true }).waitFor();
    assert.equal(await report(live).getByRole("button", { name: "Свернуть" }).getAttribute("aria-expanded"), "true");

    const saved = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const savedErrors = await openFixture(saved, { fixtureHistory: { ...history,
      version: "interstream-retained", messageTotal: 4, items: [{ id: turnId, completed: true,
        prompt: root.text, answer: "The turn is finished.", messages: [...users,
          { role: "agent", itemId: "final", text: "The turn is finished." }] }],
    } });
    await saved.locator("[data-stream-task-id='stream-a']").first().click();
    const retained = saved.locator("details[data-turn-history]");
    await saved.locator(".turn-inputs .turn-input > summary").waitFor();
    assert.equal(await saved.locator(".turn-inputs [data-item-id='foreign-followup']").count(), 0);
    assert.equal(await retained.locator("[data-item-id='direct-followup']").count(), 0);
    assert.equal(await saved.locator(".turn-input-preview").textContent(), "My first paragraph. My second paragraph.");
    await retained.locator("summary").click();
    await retained.locator("[data-item-id='direct-followup']").waitFor();
    assert.equal(await more(retained).getAttribute("aria-expanded"), "false");
    assert.equal(await report(retained).getByText("Body only after expansion.", { exact: true }).count(), 0);
    await more(retained).click();
    await report(retained).getByText("Body only after expansion.", { exact: true }).waitFor();
    await retained.locator(":scope > summary").click();
    await saved.locator(".turn-inputs [data-item-id='direct-followup']").waitFor();
    assert.equal(await retained.locator("[data-item-id='foreign-followup']").count(), 1);
    assert.deepEqual(errors, []);
    assert.deepEqual(savedErrors, []);
  } finally { await browser.close(); }
});
