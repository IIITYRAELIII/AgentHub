import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseCodexRolloutActivity } from "../../src/providers/codex/codex-rollout-activity.mjs";
import { readCodexAnnotationSourceInWorker, readCodexTracePageInWorker } from "../../src/providers/codex/codex-rollout-activity-worker-client.mjs";
import { startCodexAgentMessage, completeCodexAgentMessage, codexAgentMessageSourceText } from "../../src/providers/codex/codex-agent-message-reducer.mjs";
import { upsertRunReasoningBlock } from "../../src/domain/run-activity.mjs";
import { fitTaskHistoryPayload } from "../../src/domain/response-budget.mjs";
import { withDurableMessageMetadata } from "../../src/domain/stream-message-pin.mjs";
import {
  bindResponseAnnotationTarget,
  codexAnnotationPromptReferences,
  codexAssistantResponseProjection,
} from "../../src/domain/codex-response-annotation.mjs";
import { createObservedTaskRun } from "../../src/domain/task-runs.mjs";
import { createDesktopSnapshotFactory } from "../../src/interfaces/desktop/desktop-snapshot.mjs";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { JournalDatabase } from "../../src/infrastructure/persistence/journal-database.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { TaskReadStateStore } from "../../src/infrastructure/persistence/task-read-state-store.mjs";
import { ManagedRunHistoryService } from "../../src/application/managed-run-history-service.mjs";
import { TurnEndDeliveryService } from "../../src/application/turn-end-delivery-service.mjs";
import { createDesktopHistoryProjection, createDesktopTaskHistoryFactory } from "../../src/interfaces/desktop/desktop-task-history.mjs";
import { mergeActiveTaskHistory, mergeCompletedTaskHistory } from "../../src/application/task-history.mjs";
import { codexRolloutHistory, TaskViewController } from "../../src/interfaces/telegram/task-view-controller.mjs";
import { row, message, start, turnId, observer } from "../providers/codex/codex-rollout-answer.fixture.mjs";
import { applyFixtureSnapshot, bridgeCalls, launchBrowser, openFixture, setSelectedTask, snapshot, submit } from "./composer-production.fixture.mjs";

const user = (id, comment, leadingAnnotations = []) => row("response_item", { type: "message", role: "user", id,
  internal_chat_message_metadata_passthrough: { turn_id: turnId },
  content: [{ type: "input_text", text: `<response-annotations>${JSON.stringify([
    ...leadingAnnotations, { text: `Exact source ${id}`, annotation: comment },
  ])}</response-annotations>\n<user-request>Check ${id}</user-request>` }],
});
const marked = (text, index = 1) => `${text} :agent-annotation{index="${index}"}`;
const binding = { provider: "codex", threadId: "thread-a", turnId, streamId: "stream-a",
  observer: true, exactTurnObserver: true, status: "running", operationKind: "user-turn" };
const { desktopRunSnapshot } = createDesktopSnapshotFactory({
  runs: { titleFor: () => "Steered answer" }, context: { latestUsage: () => null, compactionFor: () => null },
});
function liveSnapshot(run, version) {
  const value = snapshot(); value.version = version; value.tasks[0].running = true;
  value.tasks[0].run = { ...desktopRunSnapshot(run, { operationKind: "user-turn" }), projectionState: "active" };
  return value;
}
const historyFor = activity => ({ provider: "codex", threadId: "thread-a", streamId: "stream-a",
  start: 0, end: 1, total: 1, messageTotal: 1, version: "citation-context",
  items: codexRolloutHistory(activity) });
const batchMarker = batch => `:agent-annotation{index="1" batch="${batch}"}`;
function compactCitationInput(batch, itemId, selected) {
  const { clientUserMessageId } = codexAssistantResponseProjection(batchMarker(batch)).responseAnnotationReferences[0].target;
  const responseAnnotations = [{ text: selected, annotation: "" }];
  const instruction = `To refer to an item from this message, use :agent-annotation{index="N" batch="${clientUserMessageId}"} with the item's 1-based position in this list. Keep the batch ID, even when other messages also have an item at that position.`;
  const prompt = `# Response annotations:\n${instruction}\n<response-annotations>\n${JSON.stringify(responseAnnotations)}\n</response-annotations>`;
  const text = codexAnnotationPromptReferences(prompt, clientUserMessageId, 1);
  assert.ok(text.includes(batchMarker(batch)));
  return { role: "user", itemId, clientUserMessageId, text, responseAnnotations };
}

test("a live final and its retained alias quote the same canonical body across handoff", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5_000);
    const text = "First exact fragment, then the second fragment.";
    const identity = { provider: binding.provider, threadId: binding.threadId, turnId,
      itemId: "ordinary-final", role: "agent" };
    const history = { ...binding, start: 0, end: 1, total: 1, version: "final-body-handoff", items: [{
      id: turnId, status: "completed", completed: true, messages: [
        { role: "user", itemId: "ordinary-prompt", text: "Summarize." },
        { ...identity, phase: "final_answer", text },
      ],
    }] };
    const errors = await openFixture(page, { fixtureHistory: history, surface: "browser", localWeb: true });
    await page.evaluate(() => {
      window.AgentHub.showSelectedTask();
      window.__quoteSourceTrace = [];
      window.AgentHubCommandTrace.bindReporter(async ({ events }) => window.__quoteSourceTrace.push(...events));
    });
    const retained = page.locator('[data-chat-log] article[data-item-id="ordinary-final"] .msg-body');
    await retained.waitFor();
    const live = page.locator("[data-chat-live] [data-live-body]");
    const addLive = (owner, body) => page.evaluate(({ owner, body }) => window.AgentHub.setLive("stream-a", {
      ...owner, text: body, responsePhase: "final_answer",
    }), { owner, body });
    const menu = page.locator('[data-action="annotate-selection"]');
    const quote = async (surface, start, end, beforeAccept) => {
      await surface.scrollIntoViewIfNeeded();
      await surface.evaluate((node, { start, end }) => {
        const range = window.AgentHubMessageDisclosure.domRangeFromOffsets(node, start, end);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      }, { start, end });
      await surface.click({ button: "right", position: { x: 8, y: 8 } });
      await menu.waitFor();
      if (beforeAccept) await beforeAccept();
      await menu.click();
    };
    const draft = () => page.evaluate(() => composerDraftState("stream-a").annotations);
    const cards = page.locator("[data-annotations] .annotation-quote");
    const first = "First exact fragment";
    await addLive(identity, text);
    assert.notEqual(await live.evaluate(node => node.closest("[data-message-key]").dataset.messageKey),
      await retained.evaluate(node => node.closest("[data-message-key]:not([data-message-key=''])").dataset.messageKey));
    await quote(live, 0, first.length);
    await cards.filter({ hasText: first }).waitFor();
    const firstSource = (await draft())[0].source;
    assert.deepEqual([firstSource.threadId, firstSource.turnId, firstSource.itemId, firstSource.start, firstSource.end],
      [identity.threadId, identity.turnId, identity.itemId, 0, first.length]);

    const refused = page.getByText("Не удалось подтвердить источник выделенного фрагмента.", { exact: true });
    await quote(live, 0, first.length, () => addLive({ ...identity, itemId: "next-final" }, text + " A different ending."));
    await refused.waitFor();
    assert.equal((await draft()).length, 1, "a reused live DOM node cannot supply another item's surface hash");

    await addLive(identity, text.replace("second", "stale"));
    await quote(live, 0, first.length);
    await refused.waitFor();
    assert.equal((await draft()).length, 1);

    await page.evaluate(() => window.AgentHub.setLive("stream-a", null));
    const second = "the second fragment";
    const start = text.indexOf(second);
    await quote(retained, start, start + second.length, () => page.evaluate(message => {
      window.AgentHub.setMessages("stream-a", [message]);
    }, { id: "history-repaint", ...identity, text }));
    await cards.filter({ hasText: second }).waitFor();
    const secondSource = (await draft())[1].source;
    assert.deepEqual([secondSource.messageKey, secondSource.contentHash, secondSource.surfaceHash],
      [firstSource.messageKey, firstSource.contentHash, firstSource.surfaceHash]);
    assert.notEqual(secondSource.selectionHash, firstSource.selectionHash);

    await quote(retained, 0, first.length, () => page.evaluate(message => {
      window.AgentHub.setMessages("stream-a", [message]);
    }, { id: "unrelated-repaint", ...identity, itemId: "unrelated-final", text }));
    await refused.waitFor();
    assert.equal((await draft()).length, 2, "identical text from another native item cannot take over the selection");
    const decisions = await page.evaluate(async () => {
      for (let batch = 0; batch < 12; batch += 1) await window.AgentHubCommandTrace.flush();
      return window.__quoteSourceTrace.filter(event => event.metadata?.action === "annotation-source")
        .map(event => event.metadata.decision).filter(Boolean);
    });
    assert.deepEqual(decisions, ["source-replaced", "source-body-changed", "source-projection-missing"]);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

for (const role of ["user", "agent"]) {
  test(`retained pinnable ${role} body preserves quote identity across history replacement`, { timeout: 30_000 }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(5_000);
      const { provider, threadId } = binding;
      const text = "The exact fragment is visible in saved history.";
      const fragment = "The exact fragment";
      const turn = withDurableMessageMetadata({
        id: turnId, status: "completed", completed: true, messages: [
          { role: "user", itemId: "saved-user", clientUserMessageId: "saved-user-command", text },
          { role: "agent", itemId: "saved-agent", phase: "final_answer", text },
        ],
      }, binding);
      const pinnedHistory = { ...binding, start: 0, end: 1, total: 1, version: "pinnable-bodies", items: [turn] };
      const original = turn.messages.find(message => message.role === role);
      assert.equal(original.pinEligible, true);
      const errors = await openFixture(page, { fixtureHistory: pinnedHistory, surface: "browser", localWeb: true });
      await page.evaluate(() => {
        window.AgentHub.showSelectedTask();
        window.__quoteSourceTrace = [];
        window.__quotePinIntents = [];
        window.AgentHubCommandTrace.bindReporter(async ({ events }) => window.__quoteSourceTrace.push(...events));
        document.addEventListener("agenthub:intent", event => {
          if (event.detail.type === "message-pin:set") window.__quotePinIntents.push(event.detail.messageKey);
        });
      });
      const stack = page.locator(`[data-chat-log] .msg-stack-${role}`).filter({
        has: page.locator(`article[data-item-id="${original.itemId}"]`),
      });
      const article = stack.locator(`article[data-item-id="${original.itemId}"]`);
      const body = article.locator(".msg-body");
      await body.waitFor();
      assert.equal(await article.getAttribute("data-message-key"), original.messageKey);
      assert.notEqual(await stack.getAttribute("data-message-key"), original.messageKey);
      await stack.locator("[data-message-pin]").press("Enter");
      assert.deepEqual(await page.evaluate(() => window.__quotePinIntents), [original.messageKey]);
      const messages = turn.messages.map(message => ({ ...message, provider, threadId, turnId,
        id: `reloaded:${message.itemId}`, projectionState: "completed" }));
      const menu = page.locator('[data-action="annotate-selection"]');
      const openMenu = async (end = fragment.length) => {
        await body.scrollIntoViewIfNeeded();
        await body.evaluate((node, offset) => {
          const range = window.AgentHubMessageDisclosure.domRangeFromOffsets(node, 0, offset);
          getSelection().removeAllRanges();
          getSelection().addRange(range);
        }, end);
        await body.click({ button: "right", position: { x: 8, y: 8 } });
        await menu.waitFor();
      };
      const cards = page.locator("[data-annotations] .annotation-quote");
      const firstText = "The exact";
      await openMenu(firstText.length);
      await menu.click();
      await cards.getByText(firstText, { exact: true }).waitFor();
      const [cold] = await page.evaluate(() => composerDraftState("stream-a").annotations);
      await openMenu();
      await page.evaluate(next => window.AgentHub.setMessages("stream-a", next), messages);
      await menu.click();
      await cards.getByText(fragment, { exact: true }).waitFor();
      const [, annotation] = await page.evaluate(() => composerDraftState("stream-a").annotations);
      assert.equal(annotation.source.role, role);
      assert.equal(annotation.source.version, role === "user" ? 1 : 2);
      assert.equal(annotation.source.threadId, threadId);
      if (role === "user") assert.equal(annotation.source.clientUserMessageId, original.clientUserMessageId);
      else assert.deepEqual([annotation.source.turnId, annotation.source.itemId], [turnId, original.itemId]);
      assert.deepEqual([annotation.source.messageKey, annotation.source.contentHash, annotation.source.surfaceHash],
        [cold.source.messageKey, cold.source.contentHash, cold.source.surfaceHash]);

      await page.evaluate(({ next, annotation }) => {
        window.AgentHub.setMessages("stream-a", [...next, {
          id: "quoting-message", role: "user", text: "Open the saved citation.",
          responseAnnotations: [{ text: annotation.quote, source: annotation.source }],
        }]);
      }, { next: messages, annotation });
      await page.locator('[data-message-id="quoting-message"] [data-response-annotation-source]').click();
      const highlight = body.locator(".msg-source-citation-highlight");
      await highlight.waitFor();
      assert.equal(await highlight.innerText(), fragment);

      await page.evaluate(next => window.AgentHub.setMessages("stream-a", next), messages);
      await openMenu();
      await page.evaluate(({ next, role }) => {
        window.AgentHub.setMessages("stream-a", next.map(message => message.role === role ? {
          ...message, id: "unrelated-body", itemId: "unrelated-item",
          ...(role === "user" ? { clientUserMessageId: "unrelated-command" } : {}),
        } : message));
      }, { next: messages, role });
      await menu.click();
      await page.getByText("Не удалось подтвердить источник выделенного фрагмента.", { exact: true }).waitFor();
      assert.equal((await page.evaluate(() => composerDraftState("stream-a").annotations)).length, 2);
      const decisions = await page.evaluate(async () => {
        for (let batch = 0; batch < 12; batch += 1) await window.AgentHubCommandTrace.flush();
        return window.__quoteSourceTrace.filter(event => event.metadata?.action === "annotation-source")
          .map(event => event.metadata.decision).filter(Boolean);
      });
      assert.deepEqual(decisions, ["source-projection-missing"]);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}


test("an accepted user message can be quoted before its turn is known and reopened from history", { timeout: 25_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4_000);
    const fragment = "не хочу.";
    const seedText = "First source. Second source.";
    const seed = { id: "seed-turn", status: "completed", completed: true, messages: [
      { role: "user", itemId: "seed-user", text: "Start" },
      { role: "agent", itemId: "seed-agent", text: seedText, phase: "final_answer" },
    ] };
    const history = (...items) => ({
      provider: "codex", threadId: "thread-a", streamId: "stream-a",
      start: 0, end: items.length, total: items.length, version: "quote-user-history", items,
    });
    const errors = await openFixture(page, { fixtureHistory: history(seed), surface: "browser", localWeb: true });
    await page.evaluate(() => {
      localStorage.setItem("fixture:send-mode", "accept");
      window.AgentHub.showSelectedTask();
    });

    const annotate = async (target, start, end) => {
      await target.scrollIntoViewIfNeeded();
      await target.evaluate((node, { start, end }) => {
        const range = window.AgentHubMessageDisclosure.domRangeFromOffsets(node, start, end);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      }, { start, end });
      await target.click({ button: "right", position: { x: 8, y: 8 } });
      await page.locator('[data-action="annotate-selection"]').click();
    };
    const seedBody = page.locator('[data-item-id="seed-agent"] .msg-body');
    await annotate(seedBody, 0, "First source.".length);
    const comments = page.locator("[data-annotation-comment-index]");
    await comments.nth(0).fill(fragment);
    await annotate(seedBody, seedText.indexOf("Second"), seedText.length);
    await comments.nth(1).fill(fragment);
    const submissions = () => bridgeCalls(page, "send-message");
    const waitForSubmission = async count => {
      await page.waitForFunction(count =>
        window.__agentHubFixture.log.filter(record => record.action === "send-message").length === count, count);
      return (await submissions()).at(-1).params;
    };
    await submit(page, { text: "Compare these two comments" });
    const first = await waitForSubmission(1);
    assert.equal(first.responseAnnotations.length, 2);

    const running = snapshot([{
      id: `item-${first.clientUserMessageId}`, provider: "codex", threadId: "thread-a", streamId: "stream-a",
      accepted: true, providerAccepted: true, clientProjectionIntent: "conversation",
      clientUserMessageId: first.clientUserMessageId,
    }]);
    running.version = "quote-before-provider-turn";
    running.tasks[0].running = true;
    running.tasks[0].run = { id: "run-before-turn", status: "running", operationKind: "user-turn",
      projectionState: "active", providerAccepted: true, clientUserMessageId: first.clientUserMessageId, stage: "running" };
    await applyFixtureSnapshot(page, running);
    await page.locator("[data-chat-live] [data-live-stage]").waitFor();

    const sent = page.locator(`[data-chat-log] article[data-client-user-message-id="${first.clientUserMessageId}"]`);
    const selected = sent.locator('[data-response-annotation-index="2"] .msg-annotation-comment p');
    await selected.waitFor();
    assert.equal(await sent.getAttribute("data-item-id"), `item-${first.clientUserMessageId}`);
    assert.equal(await sent.getAttribute("data-turn-id"), "");
    await annotate(selected, 0, fragment.length);
    const card = page.locator("[data-annotations] .annotation-quote").getByText(fragment, { exact: true });
    const refusal = page.getByText("Не удалось подтвердить источник выделенного фрагмента.", { exact: true });
    await card.or(refusal).waitFor();
    assert.equal(await refusal.count(), 0, "an accepted user source with an incomplete provider locator must be quotable");
    const [annotation] = await page.evaluate(() => composerDraftState("stream-a").annotations);
    assert.deepEqual([annotation.source.provider, annotation.source.threadId, annotation.source.clientUserMessageId,
      annotation.source.turnId, annotation.source.itemId], ["codex", "thread-a", first.clientUserMessageId, "", ""]);

    await submit(page, { text: "Open the second comment" });
    const followup = await waitForSubmission(2);
    assert.deepEqual(followup.responseAnnotations, [{ text: fragment, annotation: "", source: annotation.source }]);

    const completed = (id, itemId, command) => ({ id, status: "completed", completed: true, messages: [
      { role: "user", itemId, clientUserMessageId: command.clientUserMessageId,
        text: command.text, responseAnnotations: command.responseAnnotations },
      { role: "agent", itemId: `${id}-agent`, text: "Done.", phase: "final_answer" },
    ] });
    const reopened = await browser.newPage();
    reopened.setDefaultTimeout(4_000);
    const reopenErrors = await openFixture(reopened, { surface: "browser", localWeb: true,
      fixtureHistory: history(seed, completed("confirmed-turn", "confirmed-item", first),
        completed("followup-turn", "followup-item", followup)) });
    await reopened.evaluate(() => window.AgentHub.showSelectedTask());
    await reopened.locator('[data-item-id="followup-item"] [data-response-annotation-source]').click();
    const source = reopened.locator('[data-item-id="confirmed-item"]');
    const highlight = source.locator(".msg-source-citation-highlight");
    await highlight.waitFor();
    assert.equal(await highlight.textContent(), fragment);
    assert.equal(await highlight.evaluate(node => node.closest("[data-response-annotation-index]").dataset.responseAnnotationIndex), "2");
    assert.equal(await reopened.locator(".msg-source-citation-highlight").count(), 1);
    assert.deepEqual([...errors, ...reopenErrors], []);
  } finally { await browser.close(); }
});

test("a retained exact body opens beyond the current page and a wrong hash shows a result", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-citation-source-"));
  const filePath = path.join(directory, "tasks.json");
  const browser = await launchBrowser();
  const store = new LocalTaskSyncStore({ filePath });
  try {
    await store.load();
    const body = "Original body beyond this page.";
    const candidate = { provider: "codex", threadId: "thread-a", turnId: "retained-turn",
      itemId: "retained-turn:rollout-agent:final", role: "agent" };
    const messageKey = ["provider", candidate.provider, candidate.threadId, candidate.turnId,
      candidate.itemId, candidate.role].join("\u001f");
    const digest = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
    const quote = "Original body";
    const source = { version: 1, ...candidate, messageKey, surfaceKind: "message-body",
      surfaceIndex: 0, start: 0, end: quote.length,
      contentHash: digest(JSON.stringify({ version: 1, ...candidate, messageKey, text: body,
        reasoning: "", activityGroups: [] })),
      surfaceHash: digest(body), selectionHash: digest(quote) };
    const binding = { provider: "codex", threadId: "thread-a", streamId: "stream-a", projectRoot: directory };
    const retainedTurn = { id: candidate.turnId, prompt: "Original request", answer: body,
      status: "completed", completed: true, messages: [
        { itemId: candidate.itemId, role: "agent", text: body, phase: "final_answer" },
      ] };
    const requests = [];
    const api = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => "codex", threadId: () => "thread-a", chatId: () => 42 },
      catalog: { entries: () => [binding], refresh: () => assert.fail("addressed read refreshes the catalog") },
      historyReader: { readTurn: identity => store.historyTurn(identity),
        readPage: (refs, options) => store.readHistoryPage(refs, options) },
      responseBudget: { fit: fitTaskHistoryPayload },
    });
    const bodyIdentity = { ...candidate, turnId: "heavy-turn", itemId: "heavy-turn:rollout-agent:final" };
    const bodyKey = ["provider", bodyIdentity.provider, bodyIdentity.threadId, bodyIdentity.turnId,
      bodyIdentity.itemId, bodyIdentity.role].join("\u001f");
    const bodySource = { ...source, ...bodyIdentity, version: 2, messageKey: bodyKey,
      contentHash: digest(JSON.stringify({ version: 2, ...bodyIdentity, messageKey: bodyKey, text: body })) };
    await store.recordHistory(binding, [retainedTurn, { id: bodyIdentity.turnId, prompt: "Earlier trace", answer: body,
      status: "completed", completed: true,
      activityGroups: Array.from({ length: 8 }, (_, index) => ({
        id: `reasoning-${index}`, reasoning: "界".repeat(40_000), activities: [],
      })),
      messages: [{ itemId: bodyIdentity.itemId, role: "agent", text: body, phase: "final_answer" }],
    }]);
    const retainedBytes = store.historyTurn(bodyIdentity).activityGroups
      .reduce((count, group) => count + Buffer.byteLength(group.reasoning), 0);
    assert.ok(retainedBytes > 850_000);
    const annotations = [{ text: quote, annotation: "", source },
      { text: quote, annotation: "", source: { ...source, selectionHash: digest("wrong range") } },
      { text: quote, annotation: "", source: bodySource }];
    const obsolete = { id: candidate.turnId, completed: true, messages: [
      { role: "agent", itemId: "older-agent-projection", phase: "final_answer", text: "Older projection of the same turn" },
    ] };
    const history = { ...binding, start: 0, end: 2, total: 2, messageTotal: 2, nextBefore: null,
      version: "exact-quote", items: [obsolete, { id: "quoting-turn", completed: true, messages: [
        { role: "user", itemId: "quoting-item", text: "Check the source", responseAnnotations: annotations },
      ] }] };
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(5_000);
    const errors = await openFixture(page, { fixtureHistory: history, surface: "browser", localWeb: true,
      annotationSourceReader: params => { requests.push(params); return api({ ...params, maxResponseBytes: 850_000 }); },
      focusedHistoryReader: params => api(params),
    });
    await page.evaluate(() => window.AgentHub.showSelectedTask());
    const citation = (index) => page.locator(`[data-response-annotation-source][data-response-annotation-index="${index}"]`);
    const recovered = page.getByRole("article", { name: "Исходное сообщение цитаты" });
    await page.locator('[data-item-id="older-agent-projection"]').waitFor();
    assert.equal(await page.locator('[data-item-id="' + candidate.itemId + '"]').count(), 0);
    await citation(1).click();
    const selected = page.locator(".msg-source-citation-highlight");
    await selected.waitFor();
    assert.equal(await selected.innerText(), quote);
    assert.equal(await recovered.count(), 0);
    assert.equal(await selected.locator("xpath=ancestor::article[1]").getAttribute("data-item-id"), candidate.itemId);
    assert.equal(await page.locator('[data-item-id="' + candidate.itemId + '"]').count(), 1);
    assert.equal(requests[0].annotationSource.itemId, candidate.itemId);
    assert.equal(requests[0].streamId, binding.streamId);
    await citation(2).click();
    await page.getByText("Не удалось подтвердить исходный фрагмент цитаты.", { exact: true }).waitFor();
    assert.equal(await recovered.count(), 0);
    await page.reload();
    await page.evaluate(() => window.AgentHub.showSelectedTask());
    await citation(3).click();
    const highlight = page.locator(".msg-source-citation-highlight");
    const refused = page.getByText("Не удалось подтвердить исходный фрагмент цитаты.", { exact: true });
    await highlight.or(refused).waitFor();
    assert.equal(await highlight.count(), 1, "long neighboring trace must not hide a verified v2 body");
    assert.equal(requests.length, 3);
    assert.equal(requests[2].annotationSource.version, 2);
    assert.deepEqual(errors, []);

    const neighbors = Array.from({ length: 42 }, (_, index) => ({
      id: "intervening-turn-" + index, completed: true, messages: [
        { role: "user", itemId: "intervening-user-" + index, text: "Other turn " + index },
      ],
    }));
    const loadedItems = [retainedTurn, ...neighbors, history.items.at(-1)];
    const loaded = { ...history, items: loadedItems, end: loadedItems.length, total: loadedItems.length,
      messageTotal: loadedItems.length, version: "exact-quote-loaded-outside-render-window" };
    const offscreen = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    offscreen.setDefaultTimeout(5_000);
    const offscreenErrors = await openFixture(offscreen, { fixtureHistory: loaded, surface: "browser", localWeb: true,
      annotationSourceReader: () => assert.fail("the exact original is already in loaded history") });
    await offscreen.evaluate(() => window.AgentHub.showSelectedTask());
    assert.equal(await offscreen.locator('[data-item-id="' + candidate.itemId + '"]').count(), 0);
    await offscreen.locator('[data-response-annotation-source][data-response-annotation-index="1"]').click();
    const olderHighlight = offscreen.locator(".msg-source-citation-highlight");
    await olderHighlight.waitFor();
    assert.equal(await olderHighlight.innerText(), quote);
    assert.equal(await offscreen.locator('[data-item-id="' + candidate.itemId + '"]').count(), 1);
    assert.deepEqual(offscreenErrors, []);
  } finally {
    store.close();
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a cold saved native final opens its proven retained body and verifies each range after reload", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-citation-native-final-"));
  const store = new LocalTaskSyncStore({ filePath: path.join(directory, "tasks.json") });
  const browser = await launchBrowser();
  try {
    await store.load();
    const owner = { provider: "codex", threadId: "thread-a", streamId: "stream-a", projectRoot: directory };
    const sourceTurn = "source-turn";
    const native = "msg_original-final";
    const retained = sourceTurn + ":rollout-agent:final";
    const text = "Open the portal and verify the service.";
    const file = path.join(directory, "rollout.jsonl");
    const event = (type, fields = {}) => ({ type: "event_msg", payload: { type, turn_id: sourceTurn, ...fields } });
    await writeFile(file, [
      { type: "session_meta", payload: { id: owner.threadId } },
      event("task_started"),
      event("item_completed", { thread_id: owner.threadId, item: { type: "AgentMessage",
        id: native, phase: "final_answer", content: [{ type: "text", text }] } }),
      event("task_complete", { last_agent_message: text }),
    ].map(row => JSON.stringify(row) + "\n").join(""));
    await store.recordHistory(owner, [{ id: sourceTurn, completed: true, status: "completed", answer: text,
      messages: [{ itemId: retained, role: "agent", phase: "final_answer", text }] }]);
    const reads = [];
    let readTurn = key => store.historyTurn(key);
    const api = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => owner.provider, threadId: () => owner.threadId, chatId: () => 42 },
      catalog: { entries: () => [owner] },
      historyReader: {
        readTurn: key => readTurn(key),
        readPage: (refs, options) => store.readHistoryPage(refs, options),
        readCodexAnnotationSource: key => { reads.push(key); return readCodexAnnotationSourceInWorker(file, key); },
      },
      responseBudget: { fit: fitTaskHistoryPayload },
    });
    const hash = value => "sha256:" + createHash("sha256").update(value).digest("hex");
    const source = (quote, itemId = native, turnId = sourceTurn, threadId = owner.threadId) => {
      const identity = { provider: owner.provider, threadId, turnId, itemId, role: "agent" };
      const messageKey = ["provider", owner.provider, threadId, turnId, itemId, "agent"].join("\u001f");
      const start = text.indexOf(quote);
      return { version: 2, ...identity, messageKey, surfaceKind: "message-body", surfaceIndex: 0,
        start, end: start + quote.length, selectionHash: hash(quote), surfaceHash: hash(text),
        contentHash: hash(JSON.stringify({ version: 2, ...identity, messageKey, text })) };
    };
    const direct = source("service", retained);
    const exact = (await api({ ...owner, annotationSource: direct })).annotationSource;
    assert.equal(exact.itemId, retained);
    assert.equal(exact.retainedItemId, undefined);
    assert.equal(reads.length, 0, "direct retained link does not read the rollout");
    assert.equal((await api({ ...owner, annotationSource: source("portal", native, "other-turn") })).annotationSource, null);
    await assert.rejects(api({ ...owner, annotationSource: source("portal", native, sourceTurn, "other-thread") }),
      /Invalid annotation source identity/u);
    const good = source("portal");
    const stored = store.historyTurn({ ...owner, turnId: sourceTurn });
    readTurn = () => ({ ...stored, messages: [{ ...stored.messages[0], text: "Changed after capture." }] });
    assert.equal((await api({ ...owner, annotationSource: good })).annotationSource, null);
    readTurn = () => ({ ...stored, messages: [...stored.messages,
      { itemId: "msg_different-final", role: "agent", phase: "final_answer", text }] });
    assert.equal((await api({ ...owner, annotationSource: good })).annotationSource, null);
    readTurn = key => store.historyTurn(key);
    assert.equal((await api({ ...owner, annotationSource: good })).annotationSource.retainedItemId, retained);
    const cases = [
      ["portal", good], ["service", source("service")], ["service", direct],
      ["unknown item", source("portal", "msg_other")],
      ["changed content", { ...good, contentHash: hash("changed body") }],
      ["changed surface", { ...good, surfaceHash: hash("changed surface") }],
      ["changed range", { ...good, start: good.start + 1 }],
    ];
    const history = { ...owner, start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "native-citation",
      items: [{ id: "quoting-turn", completed: true, messages: [{
        role: "user", itemId: "quoting-item", text: "Open original fragments",
        responseAnnotations: cases.map(([text, source]) => ({ text, source })),
      }] }] };
    const page = await browser.newPage();
    page.setDefaultTimeout(5_000);
    const errors = await openFixture(page, { fixtureHistory: history, surface: "browser", localWeb: true,
      annotationSourceReader: params => api(params),
      focusedHistoryReader: params => api(params),
    });
    const click = index => page.locator(`[data-response-annotation-source][data-response-annotation-index="${index}"]`).click();
    const highlight = page.locator(".msg-source-citation-highlight");
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await page.evaluate(() => window.AgentHub.showSelectedTask());
      for (const [index, quote] of [[1, "portal"], [2, "service"], [3, "service"]]) {
        await click(index);
        await highlight.waitFor();
        assert.equal(await highlight.innerText(), quote);
        assert.equal(await page.locator('article[aria-label="Исходное сообщение цитаты"]').count(), 0);
        assert.equal(await highlight.locator("xpath=ancestor::article[1]").getAttribute("data-item-id"), retained);
      }
    }
    const refused = page.getByText("Не удалось подтвердить исходный фрагмент цитаты.", { exact: true });
    for (const index of [4, 5, 6, 7]) {
      await click(index);
      await refused.or(highlight).waitFor();
      assert.equal(await highlight.count(), 0);
      if (index !== 7) await refused.waitFor({ state: "hidden" });
    }
    assert.deepEqual(errors, []);
    assert.equal(store.historyTurn({ ...owner, turnId: sourceTurn }).messages[0].itemId, retained);
  } finally {
    await browser.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a journal-only turn returns to chat and its saved rollout citation opens the native final", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-citation-missing-turn-"));
  const filePath = path.join(directory, "tasks.json");
  const journal = new JournalDatabase(path.join(directory, "journal.sqlite"));
  const terminalStore = new ProviderTurnTerminalStore({ dataDir: directory });
  let store = new LocalTaskSyncStore({ filePath });
  const browser = await launchBrowser();
  try {
    await store.load();
    const owner = { provider: "codex", threadId: "thread-a", streamId: "stream-a", projectRoot: directory };
    const sourceTurn = "source-turn";
    const native = "msg_recovered-final";
    const rolloutItem = sourceTurn + ":rollout-agent:final";
    const text = "Items 516–519 include the original excerpt.";
    const quote = "516–519";
    const startedAt = "2026-08-05T11:00:00.000Z";
    const completedAt = "2026-08-05T11:01:00.000Z";
    const prompt = "Synthetic original request";
    const original = { ...owner, turnId: sourceTurn, status: "completed", finalAnswer: text, startedAt, completedAt };
    const run = { ...original, promptPreview: prompt, responseItemId: native, operationKind: "user-turn" };
    await terminalStore.commit({ ...original, payload: { completion: original, history: run } });
    await journal.upsertRecords([{ ...original, taskThreadId: owner.threadId, prompt, body: text }]);

    const identity = { provider: owner.provider, threadId: owner.threadId, turnId: sourceTurn, itemId: rolloutItem, role: "agent" };
    const messageKey = ["provider", owner.provider, owner.threadId, sourceTurn, rolloutItem, "agent"].join("\u001f");
    const sha = value => "sha256:" + createHash("sha256").update(value).digest("hex");
    const start = text.indexOf(quote);
    const source = { version: 2, ...identity, messageKey, surfaceKind: "message-body", surfaceIndex: 0,
      start, end: start + quote.length, selectionHash: sha(quote), surfaceHash: sha(text),
      contentHash: sha(JSON.stringify({ version: 2, ...identity, messageKey, text })) };
    const quoteTurn = { id: "quoting-turn", completed: true, status: "completed",
      completedAt: "2026-08-05T11:03:00.000Z", messages: [
        { role: "user", itemId: "quoting-item", text: "Open original excerpt", responseAnnotations: [
          { text: quote, source }, { text: quote, source: { ...source, start: start + 1 } },
        ] },
        { role: "agent", itemId: "later-answer", phase: "final", text },
      ] };
    await store.recordHistory(owner, [quoteTurn]);
    assert.equal(store.historyTurn(original), null);
    const rollout = path.join(directory, "rollout.jsonl");
    const event = (type, fields = {}) => ({ type: "event_msg", payload: { type, turn_id: sourceTurn, ...fields } });
    await writeFile(rollout, [
      { type: "session_meta", payload: { id: owner.threadId } },
      event("task_started"),
      event("item_completed", { thread_id: owner.threadId, item: { type: "AgentMessage",
        id: native, phase: "final_answer", content: [{ type: "text", text }] } }),
      event("task_complete", { last_agent_message: text }),
    ].map(record => JSON.stringify(record) + "\n").join(""));

    const createApi = () => {
      const managed = new ManagedRunHistoryService({
        taskSyncStore: store, mergeActiveHistory: mergeActiveTaskHistory,
        nowIso: () => completedAt, nowMs: () => Date.parse(completedAt),
      });
      const delivery = new TurnEndDeliveryService({
        persistHistory: (...args) => managed.persist(...args),
        readHistoryProjection: key => store.historyTurn(key),
        readHistoryTerminal: key => terminalStore.get(key, { maximumPayloadBytes: 1024 * 1024 }),
        projectTurn: () => assert.fail("chat recovery never projects the Journal"),
      });
      const projection = createDesktopHistoryProjection({ taskSyncStore: store, turnEndDelivery: delivery,
        warn: (...args) => assert.fail(args.join(" ")) });
      return createDesktopTaskHistoryFactory({
        selection: { activeProvider: () => owner.provider, threadId: () => owner.threadId, chatId: () => 42 },
        catalog: { entries: () => [owner] },
        historyReader: { readPage: projection.readHistoryPage, readTurn: projection.readExactHistoryTurn,
          waitForRecovery: projection.waitForHistoryRecovery,
          read: () => ({ history: store.history(owner) }),
          readCodexAnnotationSource: key => readCodexAnnotationSourceInWorker(rollout, key) },
        runs: { forTask: () => null },
        historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
        responseBudget: { fit: fitTaskHistoryPayload },
      });
    };
    let api = createApi();
    const stages = [];
    const historyTiming = {
      sync: (stage, operation) => { stages.push(stage); return operation(); },
      measure: async (stage, operation) => { stages.push(stage); return operation(); },
      sqliteMutation: stage => metrics => { stages.push({ stage, ...metrics }); },
    };
    const { DatabaseSync } = await import("node:sqlite");
    const writerLock = new DatabaseSync(path.join(directory, "journal.sqlite"));
    writerLock.exec("BEGIN IMMEDIATE");
    const predecessor = store.recordCatalog([{ ...owner, title: "Catalog update ahead of recovery" }]);
    const writerReleased = Promise.withResolvers();
    let lockHeld = true;
    const releaseWriter = () => {
      if (!lockHeld) return;
      writerLock.exec("ROLLBACK");
      writerLock.close();
      lockHeld = false;
      writerReleased.resolve();
    };
    const automaticRelease = setTimeout(releaseWriter, 750);
    const read = async (label, options) => {
      const start = performance.now();
      const page = await api({ ...owner, limit: 1, ...options }, { historyTiming });
      t.diagnostic(`${label}: ${(performance.now() - start).toFixed(1)} ms, writerHeld=${lockHeld}, total=${page.total}`);
      return { page, lockHeld };
    };
    try {
      const cold = await read("cold", { coldHistory: true });
      assert.equal(cold.lockHeld, true);
      assert.equal(cold.page.recoveryDeferred, true);
      assert.deepEqual(cold.page.items.map(turn => turn.id), [quoteTurn.id]);
      assert.ok(!stages.includes("history-missing-turn-candidates"));
      for (const { page: provisional, lockHeld: held } of await Promise.all([
        read("ordinary"), read("repeat ordinary"),
      ])) {
        assert.equal(held, true);
        assert.equal(provisional.recoveryDeferred, true);
        assert.equal(provisional.total, 1);
        assert.equal(provisional.items[0].id, quoteTurn.id);
        assert.equal(store.historyTurn(original), null);
      }
      assert.equal(stages.filter(stage => stage === "history-missing-turn-replay").length, 1);
      await writerReleased.promise;
    } finally {
      clearTimeout(automaticRelease);
      releaseWriter();
      await predecessor;
    }
    const recovery = await api({ ...owner, waitForHistoryRecovery: true }, { historyTiming });
    assert.equal(recovery.recoveryPending, false);
    const pageData = await api({ ...owner, limit: 1, recoveryReadback: true }, { historyTiming });
    assert.equal(pageData.recoveryDeferred, undefined);
    for (const stage of ["history-missing-turn-candidates", "history-missing-turn-replay", "history-missing-turn-terminal-read"]) {
      assert.ok(stages.includes(stage), stage);
    }
    const writer = stages.find(entry => entry.stage === "history-missing-turn-replay-sqlite");
    assert.equal(writer?.outcome, "ok");
    assert.ok(Number.isFinite(writer.queueWaitMs));
    t.diagnostic(`replay SQLite: queueWait=${writer.queueWaitMs.toFixed(1)} ms, execution=${writer.executionMs.toFixed(1)} ms`);
    assert.equal(pageData.items[0].id, quoteTurn.id);
    assert.equal(pageData.total, 2);
    const previous = await api({ ...owner, limit: 1, before: pageData.nextBefore });
    assert.equal(previous.items[0].id, sourceTurn);
    assert.deepEqual(previous.items[0].messages.map(message => message.role), ["user", "agent"]);
    assert.equal(previous.items[0].messages[1].itemId, native);
    assert.equal(previous.items[0].messages[1].text, text);
    await store.close();
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    api = createApi();
    const full = await api({ ...owner, limit: 10, recoveryReadback: true });
    assert.deepEqual(full.items.map(turn => turn.id), [sourceTurn, quoteTurn.id]);
    assert.equal((await api({ ...owner, annotationSource: source })).annotationSource.itemId, rolloutItem);

    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(5_000);
    const errors = await openFixture(page, { fixtureHistory: full, surface: "browser", localWeb: true,
      annotationSourceReader: params => api(params),
    });
    const click = index => page.locator(`[data-response-annotation-source][data-response-annotation-index="${index}"]`).click();
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await page.evaluate(() => window.AgentHub.showSelectedTask());
      const originalPrompt = page.getByText(prompt, { exact: true });
      await originalPrompt.waitFor();
      assert.equal(await originalPrompt.count(), 1);
      await click(1);
      const highlight = page.locator(".msg-source-citation-highlight");
      await highlight.waitFor();
      assert.equal(await highlight.innerText(), quote);
    }
    await click(2);
    await page.getByText("Не удалось подтвердить исходный фрагмент цитаты.", { exact: true }).waitFor();
    assert.equal(await page.locator(".msg-source-citation-highlight").count(), 0);
    assert.deepEqual(errors, []);

    const delayed = { ...original, turnId: "older-source", startedAt: "2026-08-05T10:00:00.000Z",
      completedAt: "2026-08-05T10:01:00.000Z" };
    await terminalStore.commit({ ...delayed, payload: { completion: delayed,
      history: { ...delayed, promptPreview: "Older request", responseItemId: "msg_older-final" } } });
    assert.equal(store.historyTurn(delayed), null);
    const exact = { ...source, turnId: delayed.turnId, itemId: "msg_older-final",
      messageKey: ["provider", owner.provider, owner.threadId, delayed.turnId, "msg_older-final", "agent"].join("") };
    assert.equal((await api({ ...owner, annotationSource: exact })).annotationSource.text, text);
    assert.deepEqual(store.history(owner).map(turn => turn.id), [delayed.turnId, sourceTurn, quoteTurn.id]);
  } finally {
    await browser.close();
    await store.close();
    await journal.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("saved citations verify receipt-backed response cards after SQLite reopen and reload", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-citation-card-source-"));
  const filePath = path.join(directory, "tasks.json");
  let store = new LocalTaskSyncStore({ filePath });
  const browser = await launchBrowser();
  try {
    const tail = "Exact ending.";
    const fragment = "Previously selected fragment";
    const userText = "User request for the response card";
    const selectedBinding = { ...binding, projectRoot: directory };
    const identity = { provider: binding.provider, threadId: binding.threadId, turnId: "source-turn",
      itemId: "source-final", role: "agent" };
    const messageKey = ["provider", identity.provider, identity.threadId, identity.turnId, identity.itemId, identity.role]
      .join("\u001f");
    const digest = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
    const projection = codexAssistantResponseProjection(
      'Before. :agent-annotation{index="1" batch="source-command"}\n\n' + tail,
    );
    const sourceTurn = { id: identity.turnId, completed: true, status: "completed", answer: projection.text,
      messages: [
        { role: "user", itemId: "source-user", clientUserMessageId: "source-command", text: "Retained user item",
          responseAnnotations: [{ text: fragment }] },
        { role: "agent", itemId: identity.itemId, phase: "final_answer", text: projection.text,
          responseAnnotationReferences: projection.responseAnnotationReferences },
      ] };
    const historyOf = (item, version) => ({ ...selectedBinding, start: 0, end: 1, total: 1, version, items: [item] });
    const api = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => "codex", threadId: () => binding.threadId, chatId: () => 42 },
      catalog: { entries: () => [selectedBinding] },
      historyReader: { readTurn: key => store.historyTurn(key), read: async key => ({ history: store.history(key) }) },
      runs: { list: () => [] },
      responseBudget: { fit: fitTaskHistoryPayload },
      receipts: { forMessage: key => key.provider === identity.provider && key.threadId === identity.threadId
          && key.clientUserMessageId === "source-command"
        ? { ...key, result: { responseAnnotationRequest: userText } }
        : null },
    });
    const readHistory = () => api({ ...selectedBinding, refreshSource: false, includeActive: false });
    await store.load();
    await store.recordHistory(selectedBinding, [sourceTurn]);
    const sourceHistory = await readHistory();
    assert.equal(sourceHistory.items[0].messages[0].responseAnnotationRequest, userText);
    const visible = await browser.newPage();
    visible.setDefaultTimeout(5_000);
    let rendered;
    try {
      await openFixture(visible, { fixtureHistory: sourceHistory });
      await visible.evaluate(() => window.AgentHub.showSelectedTask());
      const body = visible.locator("[data-chat-log] article.msg-agent .msg-body");
      await body.getByText(userText, { exact: true }).waitFor();
      rendered = await body.textContent();
      assert.equal(rendered.includes(fragment), false);
    } finally { await visible.close(); }
    const locator = surface => {
      const start = surface.indexOf(tail);
      assert.ok(start > 0);
      return { version: 2, ...identity, messageKey, surfaceKind: "message-body", surfaceIndex: 0, start,
        end: start + tail.length, surfaceHash: digest(surface), selectionHash: digest(tail),
        contentHash: digest(JSON.stringify({ version: 2, ...identity, messageKey, text: projection.text })) };
    };
    const earlier = locator(rendered.replace(userText, fragment));
    const current = locator(rendered);
    assert.notEqual(earlier.surfaceHash, current.surfaceHash);
    assert.notEqual(earlier.start, current.start);
    const quotingTurn = { id: "quoting-turn", completed: true, status: "completed", messages: [
      { role: "user", itemId: "quoting-user", text: "Open retained response",
        responseAnnotations: [earlier, current].map(source => ({ text: tail, source })) },
    ] };
    await store.recordHistory(selectedBinding, [sourceTurn, quotingTurn]);
    store.close();
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    assert.equal(store.historyTurn(identity).messages[0].responseAnnotationRequest, undefined);
    const savedQuote = store.historyTurn({ ...selectedBinding, turnId: quotingTurn.id });
    const fullHistory = await readHistory();
    const onPage = await browser.newPage();
    onPage.setDefaultTimeout(5_000);
    try {
      const onPageErrors = await openFixture(onPage, { fixtureHistory: fullHistory, surface: "browser", localWeb: true,
        annotationSourceReader: () => assert.fail("the exact retained surface is already in the current page") });
      await onPage.evaluate(() => window.AgentHub.showSelectedTask());
      await onPage.locator('[data-response-annotation-source][data-response-annotation-index="1"]').click();
      const highlight = onPage.locator(".msg-source-citation-highlight");
      await highlight.waitFor();
      assert.equal(await highlight.innerText(), tail);
      assert.deepEqual(onPageErrors, []);
    } finally { await onPage.close(); }
    const page = await browser.newPage();
    page.setDefaultTimeout(5_000);
    const unbounded = await api({ ...selectedBinding, annotationSource: earlier });
    const priorContext = structuredClone(unbounded);
    delete priorContext.annotationSource.precedingAnnotations[0].text;
    const priorBudget = Buffer.byteLength(JSON.stringify(priorContext));
    const errors = await openFixture(page, { fixtureHistory: historyOf(savedQuote, "quoting"),
      surface: "browser", localWeb: true, annotationSourceReader: params => api({
        ...params, ...(params.annotationSource.surfaceHash === earlier.surfaceHash ? { maxResponseBytes: priorBudget } : {}),
      }), focusedHistoryReader: params => api(params) });
    const recovered = page.getByRole("article", { name: "Исходное сообщение цитаты" });
    for (const [index, reload] of [[1, false], [2, true]]) {
      if (reload) await page.reload();
      await page.evaluate(() => window.AgentHub.showSelectedTask());
      await page.locator(`[data-response-annotation-source][data-response-annotation-index="${index}"]`).click();
      const highlight = page.locator(".msg-source-citation-highlight");
      const refusal = page.getByText("Не удалось подтвердить исходный фрагмент цитаты.", { exact: true });
      await highlight.or(refusal).waitFor();
      assert.equal(await highlight.count(), 1, `saved citation ${index} opens the exact source`);
      assert.equal(await highlight.innerText(), tail);
      assert.equal(await recovered.count(), 0);
    }
    assert.deepEqual(errors, []);
  } finally {
    store.close();
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("two local indices across annotated steers keep their explicit batch through history", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-citation-batches-"));
  const filePath = path.join(directory, "tasks.json");
  const browser = await launchBrowser();
  let store = new LocalTaskSyncStore({ filePath });
  try {
    await store.load();
    const user = (id, text, quote, annotation) => ({ role: "user", itemId: `provider-${id}`, clientUserMessageId: id,
      text, responseAnnotationRequest: text, responseAnnotations: [{ text: quote, annotation }] });
    const a = user("e23438cc-d783-46ab-becf-3cdc9a42d957", "Review A", "Selected fragment A", "Comment A");
    a.responseAnnotations.push({ text: "Selected fragment A2", annotation: "Comment A2" },
      { text: "Selected fragment A3", annotation: "Comment A3" });
    const b = user("75d1cc07-317a-4268-8852-2243796750be", "и иконку сделай", "Управление Agent Hub", " ");
    const markers = ({ clientUserMessageId, responseAnnotations }) => {
      const instruction = `To refer to an item from this message, use :agent-annotation{index="N" batch="${clientUserMessageId}"} with the item's 1-based position in this list. Keep the batch ID, even when other messages also have an item at that position.`;
      const prompt = `# Response annotations:\nInstructions.\n${instruction}\n<response-annotations>\n${JSON.stringify(responseAnnotations)}\n</response-annotations>`;
      const providerInput = codexAnnotationPromptReferences(prompt, clientUserMessageId, responseAnnotations.length);
      return [...providerInput.matchAll(/^Item [1-9]: (.+)$/gmu)].map(match => match[1]);
    };
    const [a1, a2, a3] = markers(a);
    const [b1] = markers(b);
    const [foreign1] = markers({ ...b, clientUserMessageId: "5c71eba4-ccda-46ed-8164-d5207e48c9a0" });
    assert.ok(a1 && a2 && a3 && b1 && foreign1);
    const projection = bindResponseAnnotationTarget(codexAssistantResponseProjection(
      `A ${a1}\nB ${b1}\nA ${a2}\nA ${a3}\nOld :agent-annotation{index="4"}\nForeign ${foreign1}`,
    ), { byIndex: [null, null], origin: "native-item" });
    const legacy = bindResponseAnnotationTarget(codexAssistantResponseProjection('Old :agent-annotation{index="1"}'),
      { unresolved: true, origin: "native-item" });
    const completed = (id, output) => ({
      id, status: "completed", completed: true, answer: output.text,
      messages: [a, b, { itemId: `final-${id}`, role: "agent", phase: "final_answer", text: output.text,
        responseAnnotationReferences: output.responseAnnotationReferences }],
    });
    const assertAddressedCards = async (page, surface) => {
      const links = surface.locator("button[data-response-citation-target]");
      await links.nth(3).waitFor();
      assert.deepEqual(await links.locator(".msg-response-citation-quote").allTextContents(),
        ["Comment A", "и иконку сделай", "Comment A2", "Comment A3"]);
      assert.notEqual(await links.nth(0).getAttribute("data-response-citation-target"),
        await links.nth(1).getAttribute("data-response-citation-target"));
      await links.nth(1).click();
      const target = page.locator(".msg-annotation-content.is-citation-target");
      await target.waitFor();
      assert.match(await target.innerText(), /Управление Agent Hub/u);
    };
    const live = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    live.setDefaultTimeout(5_000);
    const activeHistory = { ...binding, start: 0, end: 1, total: 1, messageTotal: 2, version: "live-batches",
      items: [{ id: turnId, active: true, messages: [a, b] }] };
    try {
      const errors = await openFixture(live, { fixtureHistory: activeHistory, fixtureSnapshot: liveSnapshot({
        ...binding, id: "batch-run", userMessages: [a, b], responseItemId: "live-final",
        responsePhase: "final_answer", responseText: projection.text,
        responseAnnotationReferences: projection.responseAnnotationReferences,
      }, "batch-run") });
      await live.evaluate(() => window.AgentHub.showSelectedTask());
      await assertAddressedCards(live, live.locator("[data-live-body]"));
      assert.deepEqual(errors, []);
    } finally { await live.close(); }
    const old = completed("legacy-turn", legacy);
    // User command identity is unique across turns.
    old.messages = old.messages.map(message => message.role === "user" ? {
      ...message, itemId: `legacy-${message.itemId}`, clientUserMessageId: `legacy-${message.clientUserMessageId}`,
    } : message);
    await store.recordHistory({ ...binding, projectRoot: directory }, [old, completed("batch-turn", projection)]);
    store.close();
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    const history = { ...binding, start: 0, end: 2, total: 2, messageTotal: 6, nextBefore: null,
      version: "explicit-batch", items: store.history(binding) };
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(5_000);
    const errors = await openFixture(page, { fixtureHistory: history });
    await page.evaluate(() => window.AgentHub.showSelectedTask());
    const prompt = await page.evaluate(({ id, annotations }) => (
      window.AgentHubMessageLifecycle.responseAnnotationPrompt("Review", annotations, id)
    ), { id: a.clientUserMessageId, annotations: a.responseAnnotations });
    assert.ok(prompt.includes(`:agent-annotation{index="N" batch="${a.clientUserMessageId}"}`));
    await assertAddressedCards(page, page.locator("[data-chat-log]"));
    await page.reload();
    await page.evaluate(() => window.AgentHub.showSelectedTask());
    await assertAddressedCards(page, page.locator("[data-chat-log]"));
    const neutral = page.getByRole("group", { name: "Цитата 1. Не удалось однозначно определить цитату" });
    assert.equal(await neutral.count(), 2);
    assert.deepEqual(await neutral.allTextContents(), ["Цитата 1", "Цитата 1"]);
    assert.match(await neutral.first().locator("[data-citation-unavailable]").evaluate(node =>
      getComputedStyle(node, "::after").content), /Не удалось однозначно определить цитату/u);
    assert.deepEqual(errors, []);
  } finally {
    store.close();
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("real quote clicks acknowledge immediately and paint the exact card after live completion", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-live-quote-"));
  const file = path.join(directory, "rollout.jsonl");
  const browser = await launchBrowser();
  try {
    const quote = "A native 🦊 fragment.";
    const native = message("quote-item", "commentary", quote);
    const activity = parseCodexRolloutActivity(start() + native);
    const service = observer(async () => activity);
    const observed = await service.read(binding);
    const run = createObservedTaskRun({ ...binding, userMessages: observed.userMessages }, observed);
    service.applyObserved(run, observed);
    const group = activity.activityGroups[turnId][0];
    const full = quote + " More reasoning.";
    await writeFile(file, row("session_meta", { id: binding.threadId })
      + start() + message("quote-item", "commentary", full));

    const owner = new TaskViewController({
      findCodexRolloutPath: async () => file,
      readCodexTracePage: readCodexTracePageInWorker,
    });
    const serverEvents = [];
    const requests = [];
    const gate = Promise.withResolvers();
    const api = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => binding.provider, threadId: () => binding.threadId, chatId: () => 42 },
      catalog: { entries: () => [{ ...binding, title: "Quote source" }] },
      historyReader: { refresh: (source, options) => owner.readHistory(source, options) },
      commandTrace: { recordBestEffort: event => serverEvents.push(event) },
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    page.setDefaultTimeout(5_000);
    const errors = await openFixture(page, {
      fixtureSnapshot: liveSnapshot(run, "quote-live"), fixtureHistory: historyFor(activity),
      localWeb: true, surface: "browser",
      tracePageReader: async params => {
        requests.push(params);
        if (requests.length === 1) await gate.promise;
        return api(params, { source: "test-fixture" });
      },
    });
    await page.evaluate(() => {
      window.AgentHub.showSelectedTask();
      window.__quoteTraceEvents = [];
      window.AgentHubCommandTrace.bindReporter(async ({ events }) => window.__quoteTraceEvents.push(...events));
    });
    const live = page.locator("[data-chat-live] .turn-trace-reasoning").first();
    const menu = page.locator('[data-action="annotate-selection"]');
    const pending = page.getByText("Проверяем источник цитаты…", { exact: true });
    const card = page.locator("[data-annotations] .annotation-quote");
    const input = page.locator("[data-composer-input]");
    const send = page.locator("[data-composer-send]");
    await page.evaluate(() => {
      window.__quoteSends = [];
      document.addEventListener("agenthub:intent", ({ detail }) => {
        if (detail.type === "message:send") window.__quoteSends.push(detail.annotations);
      });
    });
    async function openMenu(surface, length) {
      await surface.scrollIntoViewIfNeeded();
      await surface.evaluate((node, end) => {
        const range = window.AgentHubMessageDisclosure.domRangeFromOffsets(node, 0, end ?? node.textContent.length);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      }, length);
      await surface.click({ button: "right", position: { x: 10, y: 8 } });
      await menu.waitFor({ state: "visible" });
    }

    await input.fill("Draft before quote");
    await openMenu(live, quote.length);
    await menu.click();
    await pending.waitFor();
    assert.equal(await card.textContent(), quote, "first click must show the complete text before the worker answers");
    assert.ok(await card.isVisible());
    assert.ok(await send.isDisabled());
    assert.deepEqual(await page.evaluate(() => {
      document.querySelector("[data-composer]").requestSubmit();
      return [composerDraftState("stream-a").annotations, window.__quoteSends];
    }), [[], []], "the visible preview must not enter the draft or be sent without an exact source");
    await openMenu(live, quote.length);
    await menu.click();
    assert.equal(requests.length, 1, "a repeated click while pending must share the current UI action");

    const completed = { id: "final-source", role: "agent", provider: "codex", threadId: binding.threadId,
      turnId, itemId: "native-final", text: "Final response.", activityGroups: [{ ...group, reasoning: full }] };
    await page.evaluate(({ completed, group }) => {
      window.AgentHub.setLive("stream-a", { ...completed, activityGroups: [{ ...group, reasoning: group.reasoning + " More reasoning." }] });
    }, { completed, group });
    await input.fill("Draft edited while waiting");
    await input.press("Home");
    const beforeCursor = await input.evaluate(node => node.selectionStart);
    const terminalHistory = historyFor(parseCodexRolloutActivity(start()
      + message("quote-item", "commentary", full)
      + message(completed.itemId, "final_answer", completed.text)
      + row("event_msg", { type: "task_complete", turn_id: turnId, last_agent_message: completed.text })));
    await page.evaluate(({ completed, terminalHistory }) => {
      const fixture = window.__agentHubFixture;
      fixture.history = terminalHistory;
      fixture.snapshot.version = "quote-completed";
      fixture.snapshot.tasks[0].running = false;
      delete fixture.snapshot.tasks[0].run;
      window.AgentHub.setMessages("stream-a", [completed]);
      window.AgentHub.setLive("stream-a", null);
    }, { completed, terminalHistory });
    gate.resolve();
    await card.waitFor();
    await pending.waitFor({ state: "hidden" });
    assert.equal(await card.textContent(), quote);
    assert.equal(await input.inputValue(), "Draft edited while waiting");
    assert.deepEqual(await input.evaluate(node => [document.activeElement === node, node.selectionStart]), [true, beforeCursor]);
    const saved = await page.evaluate(() => composerDraftState("stream-a").annotations[0].source);
    assert.deepEqual([saved.provider, saved.threadId, saved.turnId, saved.itemId, saved.traceGroupId, saved.start, saved.end],
      ["codex", binding.threadId, turnId, group.sourceItemId, group.id, 0, quote.length]);
    for (const hash of [saved.contentHash, saved.surfaceHash, saved.selectionHash]) assert.match(hash, /^sha256:[a-f0-9]{64}$/u);

    const commandId = requests[0].clientTraceId;
    assert.match(commandId, /^[a-f0-9-]{36}$/u);
    assert.deepEqual(serverEvents.map(event => event.stage), ["trace-history-binding", "trace-source-locate",
      "trace-worker-wait", "trace-source-read", "trace-worker-return", "trace-history-presentation"]);
    assert.ok(serverEvents.every(event => event.commandId === commandId && event.outcome === "succeeded"
      && Number.isFinite(event.monotonicDurationMs) && event.metadata.provider === binding.provider
      && event.metadata.streamId === binding.streamId && event.metadata.threadId === binding.threadId
      && event.metadata.turnId === turnId));
    const sourceRead = serverEvents.find(event => event.stage === "trace-source-read").metadata;
    assert.equal(sourceRead.scope, "turn-range");
    assert.ok(sourceRead.seekReadBytes > 0 && sourceRead.sourceReadBytes > 0);
    const clientEvents = await page.evaluate(async id => {
      for (let i = 0; i < 30; i += 1) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        await window.AgentHubCommandTrace.flush();
        if (window.__quoteTraceEvents.some(event => event.commandId === id && event.metadata?.action === "annotation-card"
          && event.outcome === "succeeded")) break;
      }
      return window.__quoteTraceEvents.filter(event => event.commandId === id);
    }, commandId);
    for (const action of ["annotation-preview", "annotation-source", "annotation-draft", "annotation-card",
      "http-history-local-session", "http-history-device-session"]) {
      assert.ok(clientEvents.some(event => event.metadata?.action === action && event.outcome === "succeeded"), action);
    }
    assert.ok(clientEvents.some(event => event.stage === "client-ack"));
    assert.doesNotMatch(JSON.stringify({ clientEvents, serverEvents }), /native 🦊 fragment|rollout\.jsonl/u);
    t.diagnostic(JSON.stringify({ commandId,
      client: clientEvents.filter(event => event.outcome === "succeeded" && event.metadata?.action?.startsWith("annotation-"))
        .map(event => ({ action: event.metadata.action, ms: event.monotonicDurationMs })),
      server: serverEvents.map(event => ({ stage: event.stage, ms: event.monotonicDurationMs })),
    }));

    const paintedAt = action => clientEvents.find(event => event.metadata?.action === action
      && event.outcome === "succeeded").monotonicDurationMs;
    assert.ok(paintedAt("annotation-preview") < paintedAt("annotation-card"));
    assert.equal(await card.count(), 1);
    assert.ok(await send.isEnabled());
    await page.evaluate(() => localStorage.setItem("fixture:send-mode", "accept"));
    await send.click();
    await page.waitForFunction(() => window.__agentHubFixture.log.some(record => record.action === "send-message"));
    const sent = await page.evaluate(() => ({
      intents: window.__quoteSends,
      submissions: window.__agentHubFixture.log.filter(record => record.action === "send-message"),
    }));
    assert.deepEqual(sent.intents, [[{ quote, annotation: "", source: saved }]]);
    assert.equal(sent.submissions.length, 1);
    assert.deepEqual(sent.submissions[0].params.responseAnnotations, [{ text: quote, annotation: "", source: saved }]);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a long provisional quote is discarded on dismissal, Stream change or ambiguous native source", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-provisional-quote-"));
  const file = path.join(directory, "rollout.jsonl");
  const browser = await launchBrowser();
  try {
    const quote = "Long visible source 🦊. ".repeat(100).trimEnd();
    const item = message("provisional-item", "commentary", quote);
    const activity = parseCodexRolloutActivity(start() + item);
    const service = observer(async () => activity);
    const observed = await service.read(binding);
    const run = createObservedTaskRun({ ...binding, userMessages: observed.userMessages }, observed);
    service.applyObserved(run, observed);
    const head = row("session_meta", { id: "01a0ea85-db2c-7bd3-bfad-2634824c6069" }) + start();
    for (const outcome of ["dismissed", "switched", "ambiguous"]) {
      await writeFile(file, head + item + (outcome === "ambiguous" ? item : ""));
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      await openFixture(page, {
        fixtureSnapshot: liveSnapshot(run, "provisional"), fixtureHistory: historyFor(activity),
        localWeb: true, surface: "browser",
        tracePageReader: async ({ tracePage }) => {
          entered.resolve();
          await release.promise;
          return { provider: binding.provider, threadId: binding.threadId,
            tracePage: await readCodexTracePageInWorker(file, tracePage) };
        },
      });
      await page.evaluate(() => window.AgentHub.showSelectedTask());
      const surface = page.locator("[data-chat-live] .turn-trace-reasoning").first();
      await surface.waitFor();
      await surface.evaluate(node => {
        const range = window.AgentHubMessageDisclosure.domRangeFromOffsets(node, 0, node.textContent.length);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        window.__provisionalQuote = window.AgentHub.addSelectedAnnotation();
      });
      await entered.promise;
      const card = page.locator("[data-annotations] .annotation-quote");
      assert.ok(await card.isVisible());
      assert.equal(await card.textContent(), quote);
      if (outcome === "dismissed") {
        await page.getByRole("button", { name: "Убрать аннотацию" }).click();
      } else if (outcome === "switched") {
        await setSelectedTask(page, "stream-b");
      }
      if (outcome !== "ambiguous") await card.waitFor({ state: "hidden" });
      release.resolve();
      assert.equal(await page.evaluate(() => window.__provisionalQuote), false);
      await card.waitFor({ state: "hidden" });
      assert.deepEqual(await page.evaluate(() => [
        composerDraftState("stream-a").annotations, composerDraftState("stream-b").annotations,
      ]), [[], []]);
      if (outcome === "ambiguous") {
        await page.getByText("Не удалось подтвердить источник выделенного фрагмента.", { exact: true }).waitFor();
      }
      await page.close();
    }
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("same-turn steer B cannot replace commentary A before or after SQLite reload", { timeout: 70_000 }, async (t) => {
  const first = start() + user("user-A", "Comment A") + message("answer-A", "commentary", `${marked("Answer A.")}\n\nUntruncated native tail.`);
  let activity = parseCodexRolloutActivity(first);
  const service = observer(async () => activity);
  const initial = await service.read(binding);
  const run = createObservedTaskRun({ ...binding, userMessages: initial.userMessages }, initial); service.applyObserved(run, initial);
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub469-steer-"));
  const filePath = path.join(directory, "tasks.json");
  const nativePath = path.join(directory, "rollout.jsonl");
  const traceApi = createDesktopTaskHistoryFactory({
    selection: { activeProvider: () => "codex", threadId: () => "thread-a", chatId: () => 42 },
    catalog: { entries: () => [{ ...binding, title: "Steer source" }] },
    historyReader: { refresh: async (_binding, { tracePage }) => readCodexTracePageInWorker(nativePath, tracePage) },
  });
  let store = new LocalTaskSyncStore({ filePath });
  const browser = await launchBrowser();
  try {
    for (const { width, surface } of [{ width: 1280, surface: "vscode" }, { width: 390, surface: "vscode" },
      { width: 520, surface: "vscode" }, { width: 390, surface: "browser" }]) {
      activity = parseCodexRolloutActivity(first);
      const opened = await service.read(binding);
      Object.assign(run, createObservedTaskRun({ ...binding, userMessages: opened.userMessages }, opened)); service.applyObserved(run, opened);
      const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390 });
      page.setDefaultTimeout(3_000);
      try {
        const errors = await openFixture(page, { fixtureSnapshot: liveSnapshot(run, `A-${width}`), fixtureHistory: historyFor(activity),
          localWeb: true, tracePageReader: params => traceApi(params) });
        await page.evaluate(() => window.AgentHub.showSelectedTask());
        const a = page.locator('[data-chat-live] [data-trace-group-id="commentary:answer-A"] [data-response-citation-index="1"]');
        await a.waitFor(); assert.match(await a.innerText(), /Comment A/u);
        activity = parseCodexRolloutActivity(first + user("user-B", "Comment B")
          + message("answer-B", "commentary", marked("Answer B.")));
        const steered = await service.read(run);
        Object.assign(run, createObservedTaskRun({ ...binding, userMessages: steered.userMessages }, steered)); service.applyObserved(run, steered);
        await applyFixtureSnapshot(page, liveSnapshot(run, `B-${width}`));
        const b = page.locator('[data-chat-live] [data-trace-group-id="commentary:answer-B"]');
        const ambiguous = b.locator(".msg-response-citation.is-fallback");
        await ambiguous.waitFor();
        assert.equal(await ambiguous.textContent(), "Цитата 1");
        assert.equal(await b.locator("[data-response-citation-target]").count(), 0);
        assert.match(await a.innerText(), /Comment A/u, "an earlier native item retains its original user entity");
        assert.doesNotMatch(await a.innerText(), /Comment B/u);
        assert.doesNotMatch(await b.innerText(), /Comment A|Comment B/u);
        await writeFile(nativePath, row("session_meta", { id: "01a0ea85-db2c-7bd3-bfad-2634824c6069" }) + first + row("response_item", { type: "custom_tool_call_output", call_id: "old-call",
          output: "large output ".repeat(350_000) }) + user("user-B", "Comment B")
          + message("answer-B", "commentary", marked("Answer B.")));
        const quoted = await page.evaluate(async () => {
          const events = [];
          window.AgentHubCommandTrace.bindReporter(async batch => { events.push(...batch.events); });
          const surface = document.querySelector('[data-chat-live] [data-trace-group-id="commentary:answer-A"]');
          const range = window.AgentHubMessageDisclosure.domRangeFromOffsets(surface, 0, "Answer A.".length);
          getSelection().removeAllRanges(); getSelection().addRange(range);
          const accepted = await addAnnotation(selectedQuotableSelection());
          for (let i = 0; i < 4 && window.AgentHubCommandTrace.diagnostics().pending; i += 1) await window.AgentHubCommandTrace.flush();
          return { accepted, draft: composerDraftState("stream-a"), events: events.filter(e => e.metadata?.action === "annotation-source"),
            secure: isSecureContext && Boolean(crypto.subtle) };
        });
        assert.equal(quoted.secure, true, "the source/range hashes use native browser SHA-256");
        assert.equal(quoted.accepted, true, `a current-turn exact item can be quoted after steer and large tool output: ${JSON.stringify(quoted.events)}`);
        assert.equal(quoted.draft.annotations[0].source.itemId, "answer-A");
        const validation = quoted.events.find(event => event.outcome === "succeeded");
        assert.ok(validation && Number.isFinite(validation.monotonicDurationMs));
        assert.doesNotMatch(JSON.stringify(quoted.events), /Answer A|Comment A|Comment B/u);
        t.diagnostic(JSON.stringify({ width, commandId: validation.commandId, quoteValidationMs: validation.monotonicDurationMs }));
        const rawGroups = structuredClone(run.activityGroups);
        activity = parseCodexRolloutActivity(first + user("user-B", "Comment B")
          + message("answer-B", "commentary", marked("Answer B."))
          + message("answer-final", "final_answer", marked("Final answer."))
          + row("event_msg", { type: "task_complete", turn_id: turnId, last_agent_message: marked("Final answer.") }));
        await store.load();
        const saved = codexRolloutHistory(activity);
        saved[0].activityGroups = saved[0].activityGroups.map(group => group.sourceItemId === "answer-A"
          ? { ...group, reasoning: group.reasoning.split("\n\n")[0] } : group);
        await store.recordHistory({ ...binding, projectRoot: directory }, [...saved, {
          id: "followup-turn", completed: true, status: "completed", prompt: "Recheck A", messages: [{
            role: "user", itemId: "followup-user", text: "Recheck A", responseAnnotations: [{
              text: quoted.draft.annotations[0].quote, annotation: "Quoted live A", source: quoted.draft.annotations[0].source,
            }],
          }],
        }]);
        store.close(); store = new LocalTaskSyncStore({ filePath }); await store.load();
        const before = structuredClone(store.history(binding));
        const api = createDesktopTaskHistoryFactory({
          selection: { activeProvider: () => "codex", threadId: () => "thread-a", chatId: () => 42 },
          catalog: { entries: () => [{ ...binding, title: "Steer history" }] },
          historyReader: { read: async () => ({ history: store.history(binding) }), refresh: async () => ({ groups: rawGroups }) },
          runs: { forTask: () => null }, receipts: { forMessage: () => null, forTurn: () => null },
          historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
          responseBudget: { fit: value => value },
        });
        const history = await api({ provider: "codex", threadId: "thread-a", includeActive: false });
        const idle = snapshot(); idle.version = `saved-${width}`;
        const cold = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390 });
        cold.setDefaultTimeout(3_000);
        try {
          const coldErrors = await openFixture(cold, { fixtureHistory: history, fixtureSnapshot: idle,
            localWeb: true, surface, tracePageReader: params => traceApi(params) });
          for (const reload of [false, true]) {
            if (reload) await cold.reload({ waitUntil: "load" });
            await cold.evaluate(() => window.AgentHub.showSelectedTask());
            const details = cold.locator("details.turn-trace"), summary = details.locator("summary").first();
            const actions = cold.locator('.msg-stack-user .msg-actions').first();
            for (const action of ["reply", "edit"]) {
              const button = actions.locator(`[data-message-${action}]`);
              await button.focus();
              assert.equal(await button.evaluate(node => document.activeElement === node), true);
              if (width <= 760) {
                const rect = await button.boundingBox(); assert.ok(rect.width >= 44 && rect.height >= 44);
              }
            }
            await summary.scrollIntoViewIfNeeded();
            const hit = await summary.evaluate(node => {
              const r = node.getBoundingClientRect(), target = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
              return { owns: node === target || node.contains(target), target: target?.tagName };
            });
            assert.equal(hit.owns, true, `summary hit target ${width}/${surface}/${reload}: ${JSON.stringify(hit)}`);
            if (width <= 760) assert.equal(await actions.evaluate(node => {
              const row = node.getBoundingClientRect(), stack = node.closest('.msg-stack').getBoundingClientRect();
              return row.top >= stack.top - 1 && row.bottom <= stack.bottom + 1
                && row.left >= stack.left - 1 && row.right <= stack.right + 1;
            }), true, "actions stay within their own message stack");
            t.diagnostic(JSON.stringify({ width, surface, reload, summaryHit: hit.owns }));
            if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await cold.screenshot({ path: path.join(
              process.env.AGENT_HUB_QA_SCREENSHOT_DIR, `hit-${width}-${surface}-${reload ? "reload" : "cold"}.png`) });
            await summary.focus(); await cold.keyboard.press("Space");
            assert.equal(await details.evaluate(node => node.open), true);
            await cold.keyboard.press("Space"); assert.equal(await details.evaluate(node => node.open), false);
            await summary.click(); assert.equal(await details.evaluate(node => node.open), true);
            const savedA = details.locator('[data-trace-group-id="commentary:answer-A"] [data-response-citation-index="1"]');
            await savedA.waitFor(); assert.match(await savedA.innerText(), /Comment A/u);
            assert.doesNotMatch(await savedA.innerText(), /Comment B/u);
            await savedA.focus(); await cold.keyboard.press("Enter");
            await cold.locator(".msg-annotation-content.is-citation-target").waitFor();
            const sourceLink = cold.locator(".msg-annotation-content[data-response-annotation-source]");
            await sourceLink.click();
            const recovered = cold.locator("[data-citation-trace]");
            await recovered.locator(".msg-source-citation-highlight").waitFor();
            assert.equal((await recovered.locator(".msg-source-citation-highlight").allTextContents()).join(""), "Answer A.");
            assert.match(await recovered.innerText(), /Comment A/u);
            assert.doesNotMatch(await recovered.innerText(), /Comment B|Quoted live A/u);
          }
          assert.deepEqual(coldErrors, []);
          if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await cold.screenshot({ path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, `steer-source-${width}-${surface}.png`) });
        } finally { await cold.close(); }
        assert.deepEqual(store.history(binding), before);
        assert.equal(await page.title(), "Agent Hub"); assert.deepEqual(errors, []);
        if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, `steer-citation-${width}.png`) });
      } finally { await page.close(); }
    }
  } finally { await browser.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
});

test("commentary references do not create a detached empty answer citation", { timeout: 20_000 }, async () => {
  const activity = parseCodexRolloutActivity(start() + user("user-A", "One exact comment")
    + message("first-item", "commentary", marked("First item."))
    + message("second-item", "commentary", marked("Second item.")));
  const service = observer(async () => activity); const initial = await service.read(binding);
  const run = createObservedTaskRun(binding, initial); service.applyObserved(run, initial);
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const errors = await openFixture(page, { fixtureSnapshot: liveSnapshot(run, "repeated-links"), fixtureHistory: historyFor(activity) });
    await page.evaluate(() => window.AgentHub.showSelectedTask());
    const card = page.locator("[data-chat-live]");
    await card.locator('[data-trace-group-id="commentary:second-item"]').waitFor();
    assert.equal(await card.locator('[data-response-citation-index="1"]').count(), 2, "distinct native references remain navigable");
    assert.equal((await card.innerText()).split("One exact comment").length - 1, 2, "two genuine native references survive; the empty answer owns none");
    for (const link of await card.locator('[data-response-citation-index="1"]').all()) {
      await link.focus(); await page.keyboard.press("Enter"); await page.locator(".msg-annotation-content.is-citation-target").waitFor();
    }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("native A survives late completion observation and SQLite history while a new final targets B", { timeout: 30_000 }, async () => {
  const a = { role: "user", itemId: "user-A", clientUserMessageId: "client-A", text: "Check A", responseAnnotations: [{ text: "same", annotation: "Comment A" }] };
  const firstB = { text: "another quote", annotation: "First comment in B" };
  const b = { ...a, itemId: "user-B", clientUserMessageId: "client-B", text: "Check B", responseAnnotations: [firstB, { text: "same", annotation: "Comment B" }] };
  const run = { ...binding, id: "native-run", userMessages: [a], responseItems: [] };
  const rawA = marked("Native answer A.");
  startCodexAgentMessage(run, { turnId, item: { id: "native-A", type: "agentMessage", phase: "commentary" } });
  run.userMessages.push(b);
  const item = completeCodexAgentMessage(run, { turnId, item: { id: "native-A", type: "agentMessage", phase: "commentary", text: rawA } });
  upsertRunReasoningBlock(run, { id: item.id, sourceItemId: item.id, kind: "commentary", text: codexAgentMessageSourceText(item), responseAnnotationTarget: item.responseAnnotationTarget });
  const records = start() + user("user-A", "Comment A") + user("user-B", "Comment B", [firstB])
    + message("native-A", "commentary", rawA);
  const activity = parseCodexRolloutActivity(records);
  const service = observer(async () => activity);
  const initialHistory = historyFor(activity); initialHistory.items[0].messages = [a, b];
  const browser = await launchBrowser();
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub469-native-observer-"));
  const filePath = path.join(directory, "tasks.json"); let store;
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(3_000);
    const errors = await openFixture(page, { fixtureSnapshot: liveSnapshot(run, "native-before-observation"), fixtureHistory: initialHistory });
    await page.evaluate(() => window.AgentHub.showSelectedTask());
    const aLink = page.locator('[data-chat-live] [data-trace-group-id="commentary:native-A"] [data-response-citation-index="1"]');
    await aLink.waitFor(); assert.match(await aLink.innerText(), /Comment A/u);
    assert.equal(await page.locator('[data-live-body] [data-response-citation-index="1"]').count(), 0,
      "native commentary never creates a second answer citation");
    service.applyObserved(run, await service.read(run));
    await applyFixtureSnapshot(page, liveSnapshot(run, "native-after-observation"));
    assert.match(await aLink.innerText(), /Comment A/u);
    assert.doesNotMatch(await aLink.innerText(), /Comment B/u);
    const finalText = 'New final B. :agent-annotation[index="2"]';
    startCodexAgentMessage(run, { turnId, item: { id: "native-B", type: "agentMessage", phase: "final_answer" } });
    completeCodexAgentMessage(run, { turnId, item: { id: "native-B", type: "agentMessage", phase: "final_answer", text: finalText } });
    await applyFixtureSnapshot(page, liveSnapshot(run, "native-final-B"));
    const bLink = page.locator('[data-live-body] [data-response-citation-index="2"]');
    await bLink.waitFor(); assert.match(await bLink.innerText(), /Comment B/u);
    assert.match(await aLink.innerText(), /Comment A/u);
    store = new LocalTaskSyncStore({ filePath }); await store.load();
    await store.recordHistory({ ...binding, projectRoot: directory }, [{ id: turnId, completed: true, status: "completed", answer: "New final B.",
      activityGroups: run.activityGroups, messages: [a, b, { role: "agent", itemId: "native-B", phase: "final_answer", text: run.responseText,
        responseAnnotationReferences: run.responseAnnotationReferences }] }]);
    store.close(); store = new LocalTaskSyncStore({ filePath }); await store.load();
    const api = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => "codex", threadId: () => "thread-a", chatId: () => 42 },
      catalog: { entries: () => [{ ...binding, title: "Native history" }] },
      historyReader: { read: async () => ({ history: store.history(binding) }) },
      runs: { forTask: () => null }, receipts: { forMessage: () => null, forTurn: () => null },
      historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory }, responseBudget: { fit: value => value },
    });
    const history = await api({ provider: "codex", threadId: "thread-a", includeActive: false });
    const cold = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }); cold.setDefaultTimeout(3_000);
    try {
      const coldErrors = await openFixture(cold, { fixtureHistory: history });
      for (const reload of [false, true]) {
        if (reload) await cold.reload({ waitUntil: "load" });
        await cold.evaluate(() => window.AgentHub.showSelectedTask());
        const trace = cold.locator("details.turn-trace"); await trace.locator("summary").click();
        assert.match(await trace.locator('[data-trace-group-id="commentary:native-A"] [data-response-citation-index="1"]').innerText(), /Comment A/u);
        assert.match(await cold.locator('.msg-agent > .msg-body [data-response-citation-index="2"]').last().innerText(), /Comment B/u);
      }
      assert.deepEqual(coldErrors, []);
      if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await cold.screenshot({ path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "late-native-source-390.png") });
    } finally { await cold.close(); }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); store?.close(); await rm(directory, { recursive: true, force: true }); }
});

test("exact prior batch opens the saved comment in and outside the history window", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-prior-citation-"));
  const local = { ...binding, projectRoot: directory };
  const store = new LocalTaskSyncStore({ filePath: path.join(directory, "tasks.json") });
  const browser = await launchBrowser();
  try {
    await store.load();
    const makeFinal = (id, body, messages) => {
      const projection = codexAssistantResponseProjection(body);
      return { id, status: "completed", completed: true, answer: projection.text, messages: [...messages, {
        role: "agent", phase: "final_answer", itemId: "final-" + id, text: projection.text,
        responseAnnotationReferences: projection.responseAnnotationReferences,
      }] };
    };
    const priorCommand = "93361c06-a84a-4c28-9eaa-95d91d025cf1";
    const priorBatch = Buffer.from(priorCommand.replaceAll("-", ""), "hex").toString("base64url");
    const packet = { role: "user", itemId: "packet-origin", clientUserMessageId: priorCommand,
      text: "Earlier prompt", responseAnnotations: [{ text: "Retained selection", annotation: "Retained comment" }] };
    const earlier = makeFinal("first-turn", "First answer", [packet]);
    const old = `Earlier :agent-annotation{index="1" batch="~${priorBatch}"}`;
    const negative = '\nOld :agent-annotation{index="1"}\nForeign :agent-annotation{index="1" batch="other-thread-batch"}'
      + '\nFuture :agent-annotation{index="1" batch="future-command"}';
    const service = { role: "user", itemId: "service", clientUserMessageId: "service-command", text: "Service message" };
    const latest = makeFinal("second-turn", old + negative, [service]);
    await store.recordHistory(local, [earlier, latest, makeFinal("third-turn", "Third answer", [
      { ...packet, itemId: "future", clientUserMessageId: "future-command" },
    ])]);
    await store.recordHistory({ ...local, threadId: "foreign-thread" }, [
      makeFinal("foreign", "Foreign answer", [{ ...packet, clientUserMessageId: "other-thread-batch" }]),
    ]);
    const requests = [];
    const api = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => local.provider, threadId: () => local.threadId, chatId: () => 42 },
      catalog: { entries: () => [local] },
      historyReader: { readPage: (keys, options) => store.readHistoryPage(keys, options),
        read: () => assert.fail("Exact batch path must not scan full history"),
        readAnnotationBatch: key => { requests.push(key); return store.historyAnnotationBatch(key); } },
      runs: { list: () => [] },
      responseBudget: { fit: fitTaskHistoryPayload },
    });
    const readHistory = limit => api({ ...local, limit, before: 2, refreshSource: false, includeActive: false });
    const history = await readHistory(1);
    assert.deepEqual(history.items.map(item => item.id), ["second-turn"]);
    const matches = history.items[0].messages.at(-1).responseAnnotationBatches;
    assert.deepEqual(matches?.map(batch => [batch.turnId, batch.annotation.annotation]), [["first-turn", "Retained comment"]]);
    assert.deepEqual(requests.map(request => request.clientUserMessageId), [priorCommand, "other-thread-batch", "future-command"]);
    const inPage = await readHistory(2);
    delete inPage.items.find(item => item.id === "second-turn").messages.at(-1).responseAnnotationBatches;
    const exercise = async (dto, recovered) => {
      const page = await browser.newPage();
      try {
        page.setDefaultTimeout(4_000);
        const errors = await openFixture(page, { fixtureHistory: dto });
        const assertCard = async () => {
          await page.evaluate(() => window.AgentHub.showSelectedTask());
          const links = page.locator("[data-chat-log] button[data-response-citation-target]");
          await links.first().waitFor();
          assert.deepEqual(await links.locator(".msg-response-citation-quote").allTextContents(), ["Retained comment"]);
          assert.equal(await page.locator("[data-citation-unavailable]").count(), 2);
          await links.first().click();
          const target = page.locator(".msg-annotation-content.is-citation-target");
          await target.getByText("Retained selection").waitFor();
          assert.equal(await target.locator("xpath=ancestor::article[contains(@class,'msg-recovered-citation')]").count(), recovered ? 1 : 0);
        };
        await assertCard();
        await page.reload();
        await assertCard();
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    };
    await exercise(history, true);
    await exercise(inPage, false);
    // Inject a duplicate retained projection to exercise the read-side refusal.
    const db = new DatabaseSync(path.join(directory, "journal.sqlite"));
    try {
      assert.equal(db.prepare("UPDATE task_read_model_messages SET client_user_message_id = ? WHERE provider = ?"
        + " AND thread_id = ? AND role = 'user' AND item_id = ?").run(priorCommand, local.provider, local.threadId, "future").changes, 1);
    } finally { db.close(); }
    const ambiguous = await readHistory(1);
    assert.deepEqual(ambiguous.items[0].messages.at(-1).responseAnnotationBatches, [
      { index: 1, clientUserMessageId: priorCommand, ambiguous: true },
    ]);
  } finally {
    store.close();
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});


test("Codex recovers the citation changed only by case from the exact original input", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-case-citation-"));
  const local = { ...binding, projectRoot: directory };
  const makeStore = () => new LocalTaskSyncStore({ filePath: path.join(directory, "tasks.json") });
  let store = makeStore();
  const browser = await launchBrowser();
  try {
    await store.load();
    const marker = batchMarker;
    const original = "~TKlqzzo7THaiVKpt_tNqaQ";
    const changed = "~TKlqzzo7THAiVKpt_tNqaQ";
    const collision = "~TKlqzzo7ThaIVKpt_tNqaQ";
    const makePacket = compactCitationInput;
    const source = makePacket(original, "original-packet", "Original selected fragment");
    const other = makePacket(collision, "other-packet", "Other selected fragment");
    const rawAnswer = marker(changed);
    const run = { ...binding, id: "case-citation-live", userMessages: [source] };
    startCodexAgentMessage(run, { turnId, item: { type: "agentMessage", id: "live-final", phase: "final_answer" } });
    run.userMessages.push(other);
    completeCodexAgentMessage(run, { turnId, item: {
      type: "agentMessage", id: "live-final", phase: "final_answer", text: rawAnswer,
    } });
    const live = desktopRunSnapshot(run, { operationKind: "user-turn" });
    assert.equal(live.responseAnnotationReferences[0].target.clientUserMessageId, source.clientUserMessageId);

    const answer = codexAssistantResponseProjection(rawAnswer);
    const storedId = answer.responseAnnotationReferences[0].target.clientUserMessageId;
    assert.notEqual(storedId, source.clientUserMessageId);
    const final = { role: "agent", itemId: "case-final", phase: "final_answer", text: answer.text,
      responseAnnotationReferences: answer.responseAnnotationReferences };
    const completed = messages => ({ id: turnId, status: "completed", completed: true, answer: final.text, messages });
    await store.recordHistory(local, [completed([source, final])]);
    await store.close();
    store = makeStore();
    await store.load();
    const api = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => local.provider, threadId: () => local.threadId, chatId: () => 42 },
      catalog: { entries: () => [local] },
      historyReader: { readPage: (keys, options) => store.readHistoryPage(keys, options),
        readAnnotationBatch: key => store.historyAnnotationBatch(key),
        readCodexAnnotationSource: identity =>
          readCodexAnnotationSourceInWorker(path.join(directory, "legacy-final.jsonl"), identity),
        hasAnnotationCommand: key => store.hasHistoryAnnotationCommand(key) },
      runs: { forTask: () => null, list: () => [] },
      responseBudget: { fit: fitTaskHistoryPayload },
    });
    const readHistory = () => api({ ...local, refreshSource: false, includeActive: false });
    const saved = await readHistory();
    assert.equal(saved.items[0].messages.at(-1).responseAnnotationReferences[0].target.clientUserMessageId, source.clientUserMessageId);
    const unchanged = store.historyTurn({ ...local, turnId });
    assert.equal(unchanged.messages.at(-1).responseAnnotationReferences[0].target.clientUserMessageId, storedId);
    const page = await browser.newPage();
    page.setDefaultTimeout(5_000);
    const errors = await openFixture(page, { fixtureHistory: saved });
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await page.evaluate(() => window.AgentHub.showSelectedTask());
      await page.locator('[data-item-id="case-final"] button[data-response-citation-target]').click();
      await page.locator('[data-item-id="original-packet"] .msg-annotation-content.is-citation-target')
        .getByText("Original selected fragment", { exact: true }).waitFor();
    }
    assert.deepEqual(errors, []);
    await page.close();

    await store.recordHistory(local, [completed([source, other, final])]);
    const ambiguous = await readHistory();
    assert.equal(ambiguous.items[0].messages.at(-1).responseAnnotationReferences[0].target.clientUserMessageId, storedId);
    const negative = await browser.newPage();
    negative.setDefaultTimeout(5_000);
    const negativeErrors = await openFixture(negative, { fixtureHistory: ambiguous });
    await negative.evaluate(() => window.AgentHub.showSelectedTask());
    await negative.locator('[data-item-id="case-final"] [data-citation-unavailable]').waitFor();
    assert.deepEqual(negativeErrors, []);
    await negative.close();

    const exactAnswer = codexAssistantResponseProjection(marker(original));
    const exact = { ...final, responseAnnotationReferences: exactAnswer.responseAnnotationReferences };
    await store.recordHistory(local, [completed([source, other, exact])]);
    const control = await readHistory();
    assert.equal(control.items[0].messages.at(-1).responseAnnotationReferences[0].target.clientUserMessageId,
      source.clientUserMessageId);

    const literal = codexAssistantResponseProjection(marker(storedId));
    await store.recordHistory(local, [completed([source, { ...final,
      responseAnnotationReferences: literal.responseAnnotationReferences }])]);
    const literalControl = await readHistory();
    assert.equal(literalControl.items[0].messages.at(-1).responseAnnotationReferences[0].target.clientUserMessageId, storedId);

    const rollout = path.join(directory, "legacy-final.jsonl");
    const nativeFinal = { ...final, itemId: "msg_legacy-case-final", responseAnnotationReferences:
      literal.responseAnnotationReferences.map(({ target: { literalBatch, ...target }, ...reference }) => ({ ...reference, target })) };
    const writeNativeFinal = (text) => {
      const event = (type, fields = {}) => row("event_msg", { type, thread_id: local.threadId, turn_id: turnId, ...fields });
      return writeFile(rollout, row("session_meta", { id: local.threadId }) + event("task_started")
        + event("item_completed", { item: { type: "AgentMessage", id: nativeFinal.itemId, phase: "final_answer", content: text } })
        + event("task_complete", { last_agent_message: text }));
    };
    await store.recordHistory(local, [completed([source, nativeFinal])]);
    await store.close();
    store = makeStore();
    await store.load();
    assert.equal((await readHistory()).items[0].messages.at(-1).responseAnnotationReferences[0].target.clientUserMessageId,
      storedId, "a missing native answer must leave the legacy target unchanged");
    await writeNativeFinal(marker(storedId));
    assert.equal((await readHistory()).items[0].messages.at(-1).responseAnnotationReferences[0].target.clientUserMessageId,
      storedId, "a legacy literal must stay literal after SQLite is reopened");
    await writeNativeFinal("Another answer: " + rawAnswer);
    assert.equal((await readHistory()).items[0].messages.at(-1).responseAnnotationReferences[0].target.clientUserMessageId,
      storedId, "a native marker from a different body cannot retarget the saved answer");
    await writeNativeFinal(rawAnswer);
    assert.equal((await readHistory()).items[0].messages.at(-1).responseAnnotationReferences[0].target.clientUserMessageId,
      source.clientUserMessageId, "the native compact marker proves the legacy reference");

    const distinctBatch = "~" + Buffer.from("e23438ccd78346abbecf3cdc9a42d957", "hex").toString("base64url");
    const distinct = makePacket(distinctBatch, "distinct-packet", "Distinct selected fragment");
    const changedEnd = original.slice(0, -1) + "q";
    for (const [batches, targets] of [
      [[distinctBatch, changedEnd], [distinct, source]],
      [[changedEnd, distinctBatch], [source, distinct]],
    ]) {
      const both = codexAssistantResponseProjection(batches.map(marker).join("\n"));
      await store.recordHistory(local, [{ ...completed([source, distinct, { ...final, text: both.text,
        responseAnnotationReferences: both.responseAnnotationReferences }]), answer: both.text }]);
      const history = await readHistory();
      const references = history.items[0].messages.at(-1).responseAnnotationReferences;
      assert.deepEqual(references.map(reference => reference.target.clientUserMessageId), targets.map(target => target.clientUserMessageId));
      const bothPage = await browser.newPage();
      bothPage.setDefaultTimeout(5_000);
      const bothErrors = await openFixture(bothPage, { fixtureHistory: history });
      await bothPage.evaluate(() => window.AgentHub.showSelectedTask());
      const links = bothPage.locator('[data-item-id="case-final"] button[data-response-citation-target]');
      await links.nth(1).waitFor();
      assert.equal(await links.count(), 2);
      for (const [index, target] of targets.entries()) {
        await links.nth(index).click();
        await bothPage.locator(`[data-item-id="${target.itemId}"] .msg-annotation-content.is-citation-target`)
          .getByText(target.responseAnnotations[0].text, { exact: true }).waitFor();
      }
      assert.deepEqual(bothErrors, []);
      await bothPage.close();
    }
  } finally {
    await store.close();
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("cold history paints stored text before proving a legacy citation", { timeout: 45_000 }, async () => {
  const browser = await launchBrowser();
  const source = compactCitationInput("~TKlqzzo7THaiVKpt_tNqaQ", "cold-source", "Original selected fragment");
  const distinct = compactCitationInput("~TKlqzzo7ThaIVKpt_tNqaQ", "cold-ambiguous", "Different selected fragment");
  const marker = batchMarker("~TKlqzzo7THAiVKpt_tNqaQ");
  const paragraphs = Array.from({ length: 20 }, (_, i) => `Retained paragraph ${i + 1} of the answer.`);
  const native = codexAssistantResponseProjection(["Stored response before citation proof.", marker, ...paragraphs].join("\n\n"));
  const final = {
    role: "agent", itemId: "msg_cold-citation", phase: "final_answer", text: native.text,
    responseAnnotationReferences: native.responseAnnotationReferences.map(({ target: { compactBatch, ...target }, ...reference }) =>
      ({ ...reference, target })),
  };
  try {
    for (const scenario of ["recovered", "navigation", "superseded", "terminal-superseded", "ambiguous"]) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
      page.setDefaultTimeout(7_000);
      const directory = await mkdtemp(path.join(os.tmpdir(), "hub-cold-citation-terminal-"));
      const local = { ...binding, streamId: "stream-b", threadId: "thread-b", projectRoot: directory };
      const store = new LocalTaskSyncStore({ filePath: path.join(directory, "tasks.json") });
      const terminalStore = new ProviderTurnTerminalStore({ dataDir: directory });
      const readState = new TaskReadStateStore({ dataDir: directory });
      const historyProjection = createDesktopHistoryProjection({ taskSyncStore: store, readStateStore: readState, turnEndDelivery: {} });
      const completedAt = "2026-11-22T10:00:00.000Z";
      const commit = finalAnswer => terminalStore.commit({
        ...local, turnId, status: "completed", finalAnswer,
        lastMessage: { text: finalAnswer, updatedAt: completedAt },
        payload: { completion: { finalAnswer, completedAt }, history: { responseText: finalAnswer,
          responseItemId: final.itemId, clientUserMessageId: source.clientUserMessageId, userMessages: [source] } },
      });
      const held = Promise.withResolvers();
      const started = Promise.withResolvers();
      const followed = Promise.withResolvers();
      const clientEvents = [];
      const proofEvents = [];
      let traceId;
      let firstReadAt;
      const turn = { id: turnId, status: "completed", completed: true, completedAtRevision: 1, answer: final.text,
        messages: scenario === "ambiguous" ? [source, distinct, final] : [source, final] };
      const api = createDesktopTaskHistoryFactory({
        selection: { activeProvider: () => local.provider, threadId: () => local.threadId, chatId: () => 42 },
        catalog: { entries: () => [local] },
        historyReader: {
          readPage: (keys, options) => store.readHistoryPage(keys, options),
          readTurn: key => historyProjection.readExactHistoryTurn(key),
          supersededAnswer: key => readState.supersedes(key),
          refresh: () => ({ sourceFresh: true }),
          readCodexAnnotationSource: async () => {
            started.resolve();
            await held.promise;
            return { text: native.text.trim(), references: native.responseAnnotationReferences };
          },
        },
        runs: { forTask: () => null, list: () => [] },
        responseBudget: { fit: fitTaskHistoryPayload },
      });
      try {
        await readState.initialize();
        await store.load();
        assert.equal((await commit(final.text)).terminal.terminalRevision, 1);
        await store.recordHistory(local, [turn]);
        page.on("request", request => {
          if (request.url().endsWith("/api/command-trace/client-events")) clientEvents.push(...request.postDataJSON().events);
        });
        const errors = await openFixture(page, { surface: "web" });
        await page.route(url => url.pathname === "/api/control", async route => {
          const { action, params } = route.request().postDataJSON();
          if (action !== "task-history" || params.streamId !== local.streamId) return route.fallback();
          if (params.coldHistory) {
            traceId = params.clientTraceId;
            firstReadAt = performance.now();
          }
          const historyTiming = {
            sync: (_stage, read) => read(),
            measure: async (stage, read) => {
              if (stage !== "history-annotation-native-final") return read();
              proofEvents.push({ traceId: params.clientTraceId, phase: "started", at: performance.now() });
              const result = await read();
              proofEvents.push({ traceId: params.clientTraceId, phase: "finished", at: performance.now() });
              return result;
            },
          };
          try {
            const result = await api(params, { historyTiming });
            await route.fulfill({ json: { ok: true, result } }).catch(() => {});
            if (!params.coldHistory) followed.resolve(result);
          } catch (error) {
            followed.reject(error);
            await route.abort().catch(() => {});
          }
        });
        const select = id => page.locator(`[data-stream-task-id="${id}"]:visible`).first().click();
        await select(local.streamId);
        const article = page.locator('[data-item-id="msg_cold-citation"]');
        await article.getByText("Stored response before citation proof.", { exact: true }).waitFor();
        assert.ok(traceId);
        const link = article.locator("button[data-response-citation-target]");
        assert.equal(await link.count(), 0);
        if (scenario === "ambiguous") {
          await followed.promise;
          await article.locator("[data-citation-unavailable]").waitFor();
          assert.deepEqual(proofEvents, []);
          continue;
        }
        await started.promise;
        await page.evaluate(async () => {
          const trace = window.AgentHubCommandTrace;
          while (trace.diagnostics().pending || trace.diagnostics().flushing) await trace.flush();
        });
        const recordedPaint = clientEvents.find(event => event.commandId === traceId
          && event.metadata?.action === "history-page-paint" && event.metadata?.trigger === "cold-page" && event.outcome === "succeeded");
        assert.ok(recordedPaint, "first paint is traced while the native read is held");
        assert.deepEqual(proofEvents.map(event => [event.phase, event.traceId]), [["started", traceId]]);

        const viewport = page.locator("[data-chat-scroll]");
        await viewport.evaluate(node => {
          node.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
          node.scrollTop = Math.floor((node.scrollHeight - node.clientHeight) / 2);
        });
        const anchorOffset = node => node.getBoundingClientRect().top
          - node.closest("[data-chat-scroll]").getBoundingClientRect().top;
        const before = await article.evaluate(anchorOffset);
        if (scenario === "navigation") {
          await select("stream-a");
          await page.waitForFunction(() => document.querySelector("[data-chat-pane]")?.dataset.streamChatTaskId === "stream-a");
        } else if (scenario === "superseded") {
          const revised = { ...final, text: final.text.replace("Stored response", "Replacement response") };
          await store.recordHistory(local, [{ ...turn, completedAtRevision: 2, answer: revised.text, messages: [source, revised] }]);
        } else if (scenario === "terminal-superseded") {
          assert.equal((await commit("Durable replacement without the citation")).terminal.terminalRevision, 2);
          assert.equal(readState.supersedes({ ...local, turnId, revision: 1 }), true);
          assert.equal(store.historyTurn({ ...local, turnId }).completedAtRevision, 1);
        }
        held.resolve();
        const refreshed = await followed.promise;
        const finished = proofEvents.find(event => event.phase === "finished" && event.traceId === traceId);
        assert.ok(finished);
        if (scenario === "recovered") {
          await link.waitFor();
          const after = await article.evaluate(anchorOffset);
          assert.ok(before < 0 && Math.abs(after - before) <= 2, `citation update moved the message anchor: ${before} → ${after}`);
          console.log(JSON.stringify({ traceId, paintMsFromSelection: recordedPaint.monotonicDurationMs,
            proofCompleteMsFromFirstRequest: Math.round(finished.at - firstReadAt), anchorBefore: before, anchorAfter: after }));
          await link.click();
          await page.locator('[data-item-id="cold-source"] .msg-annotation-content.is-citation-target')
            .getByText("Original selected fragment", { exact: true }).waitFor();
          const focused = await api({ ...local, coldHistory: true, focusTurnId: turnId });
          assert.equal(focused.items[0].messages.at(-1).responseAnnotationReferences[0].target.clientUserMessageId,
            source.clientUserMessageId);
        } else if (scenario === "navigation") {
          assert.equal(await page.locator("[data-chat-pane]").getAttribute("data-stream-chat-task-id"), "stream-a");
          assert.equal(await article.count(), 0);
        } else {
          assert.notEqual(refreshed.items?.[0]?.messages.at(-1).responseAnnotationReferences[0].target.clientUserMessageId,
            source.clientUserMessageId);
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.equal(await link.count(), 0);
          if (scenario === "terminal-superseded") {
            assert.equal(store.historyTurn({ ...local, turnId }).completedAtRevision, 1);
            await article.locator("[data-citation-unavailable]").waitFor();
            console.log(JSON.stringify({ traceId, terminalRevision: 2, historyProjectionRevision: 1, staleCitationRendered: false }));
          }
        }
        assert.deepEqual(errors, []);
      } finally {
        held.resolve();
        await page.unrouteAll({ behavior: "ignoreErrors" });
        await page.close();
        await store.close();
        await readState.close();
        await rm(directory, { recursive: true, force: true });
      }
    }
  } finally { await browser.close(); }
});

test("one response citation click reveals its exact loaded annotation after a deferred snapshot", { timeout: 30_000 }, async () => {
  const { provider, threadId, streamId } = binding;
  const marker = "Цитата 1";
  const targetId = "citation-second-user";
  const startedAt = "2026-09-04T08:01:00.000Z";
  const completedAt = "2026-09-04T08:02:00.000Z";
  const answerItem = "citation-addressed-answer";
  const addressed = {
    ...binding, id: turnId, status: "completed", completed: true, terminalRevision: 1, startedAt, completedAt,
    prompt: "Addressed question", answer: marker,
    messages: [
      { role: "user", itemId: "citation-first-user", clientUserMessageId: "citation-first-user", text: "First question",
        responseAnnotations: [{ text: "Same source text", annotation: "First command comment" }] },
      { role: "user", itemId: targetId, clientUserMessageId: targetId, text: "Steered question",
        responseAnnotations: [{ text: "Same source text", annotation: "Exact command comment" }] },
      { role: "agent", itemId: answerItem, phase: "final_answer", text: marker, responseAnnotationReferences: [{
        index: 1, target: { clientUserMessageId: targetId, batchScoped: true, explicitBatch: true },
        position: { start: 0, end: marker.length },
      }] },
    ],
  };
  const newer = Array.from({ length: 20 }, (_, index) => {
    const id = "citation-newer-" + index;
    const time = new Date(Date.parse(completedAt) + 60_000 * (index + 1)).toISOString();
    return {
      provider, threadId, id, status: "completed", completed: true, terminalRevision: 1,
      startedAt: time, completedAt: time, prompt: "Recent question",
      messages: [
        { role: "user", itemId: id + "-user", clientUserMessageId: id + "-user", text: "Recent question" },
        ...(index < 4
          ? [{ role: "user", itemId: id + "-steer", clientUserMessageId: id + "-steer", text: "Recent steer" }]
          : []),
        { role: "agent", itemId: id + "-answer", phase: "final_answer", text: "Recent answer" },
      ],
    };
  });
  const model = snapshot();
  const historyVersion = "loaded-annotation-reveal";
  const browser = await launchBrowser();
  try {
    for (const olderInput of [null, "keyboard", "wheel-after-click"]) {
      const snapshotDeferred = olderInput !== null;
      const page = await browser.newPage({ viewport: { width: 1700, height: 1000 }, reducedMotion: "reduce" });
      let releaseSnapshot;
      const snapshotGate = new Promise(resolve => { releaseSnapshot = resolve; });
      try {
        const errors = await openFixture(page, { fixtureSnapshot: model, surface: "browser", localWeb: true });
        let opening = false;
        const historyRequests = [];
        await page.route("**/api/control", async route => {
          const { action } = route.request().postDataJSON();
          if (action === "open-turn") {
            opening = true;
            historyRequests.push(action);
            return route.fulfill({ json: { ok: true, result: {
              ...(snapshotDeferred ? { snapshot: null, snapshotDeferred } : { snapshot: model }),
              focusedTurn: { provider, taskThreadId: threadId, turnThreadId: threadId, turnId,
                title: "Addressed question", status: "completed", terminalRevision: 1, startedAt, completedAt },
              history: { provider, threadId, streamId, start: 180, end: 200, total: 200,
                version: historyVersion, items: newer, focusedItem: addressed },
            } } });
          }
          if (action === "snapshot" && opening && snapshotDeferred) {
            await snapshotGate;
            return route.fulfill({ json: { ok: true, result: model } });
          }
          if (action === "task-history") {
            historyRequests.push(action);
            return route.fulfill({ json: { ok: true, result: {
              provider, threadId, streamId, notModified: true, version: historyVersion,
            } } });
          }
          return route.fallback();
        });

        const url = new URL(page.url());
        url.searchParams.set("citationFixture", olderInput ?? "with-snapshot");
        url.hash = "#/chat/codex/" + threadId + "/turn/" + threadId + "/" + turnId;
        await page.goto(url.href, { waitUntil: "domcontentloaded" });
        const citation = page.locator('[data-chat-log] [data-item-id="' + answerItem + '"] button[data-response-citation-target]');
        await citation.waitFor({ timeout: 5_000 });
        const exactTarget = page.locator('[data-chat-log] .msg-annotation-content').filter({ hasText: "Exact command comment" });
        const earlierUser = page.locator('[data-chat-log] .msg-annotation-content').filter({ hasText: "First command comment" });
        assert.equal(await citation.getAttribute("data-response-citation-target"), "client\u001f" + targetId);
        assert.equal(await exactTarget.count(), snapshotDeferred ? 0 : 1);
        const requestsBeforeClick = historyRequests.length;

        await citation.click();
        await exactTarget.and(page.locator(".is-citation-target:focus")).waitFor({ timeout: 2_500 });
        await page.waitForFunction(() => {
          const target = document.activeElement;
          const scroll = document.querySelector("[data-chat-scroll]");
          if (!target?.matches(".is-citation-target") || !scroll) return false;
          const view = scroll.getBoundingClientRect();
          const rect = target.getBoundingClientRect();
          return rect.top >= view.top && rect.bottom <= view.bottom;
        }, undefined, { timeout: 1_500 });
        assert.equal(await exactTarget.count(), 1);
        assert.equal(await earlierUser.count(), snapshotDeferred ? 0 : 1);
        assert.equal(await page.locator(".msg-recovered-citation").count(), 0);
        assert.equal(historyRequests.length, requestsBeforeClick);
        if (olderInput) {
          await page.waitForFunction(() => document.querySelector("[data-chat-scroll]")?.scrollTop <= 1,
            undefined, { timeout: 1_500 });
          if (olderInput === "wheel-after-click") {
            await exactTarget.click();
            assert.equal(await earlierUser.count(), 0);
            await page.mouse.wheel(0, -600);
          } else {
            await page.keyboard.press("ArrowUp");
          }
          await earlierUser.waitFor({ timeout: 2_500 });
          assert.equal(historyRequests.length, requestsBeforeClick);
        }
        assert.deepEqual(errors, []);
      } finally {
        releaseSnapshot();
        await page.close();
      }
    }
  } finally { await browser.close(); }
});

test("a trace selected in a saved message uses its outer history owner before and after reload", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-trace-outer-owner-"));
  const file = path.join(directory, "rollout.jsonl");
  const browser = await launchBrowser();
  try {
    const quote = "Exact commentary selected from history.";
    const source = start() + message("native-history-quote", "commentary", quote)
      + message("native-history-final", "final_answer", "Final response.")
      + row("event_msg", { type: "task_complete", turn_id: turnId, last_agent_message: "Final response." });
    await writeFile(file, row("session_meta", { id: binding.threadId }) + source);
    const activity = parseCodexRolloutActivity(source);
    const reader = new TaskViewController({ findCodexRolloutPath: async () => file,
      readCodexTracePage: readCodexTracePageInWorker });
    const api = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => binding.provider, threadId: () => binding.threadId, chatId: () => 42 },
      catalog: { entries: () => [{ ...binding, title: "History quote" }] },
      historyReader: { refresh: (target, options) => reader.readHistory(target, options) },
    });
    const history = historyFor(activity);
    history.items = history.items.map(turn => withDurableMessageMetadata({
      ...turn, activityTimeline: (turn.activityGroups ?? []).map((_, groupIndex) => ({ groupIndex })),
    }, binding));
    const requests = [];
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(4_000);
    const errors = await openFixture(page, { fixtureHistory: history, localWeb: true, surface: "browser",
      tracePageReader: params => { requests.push(params); return api(params, { source: "test-fixture" }); } });
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await page.evaluate(() => window.AgentHub.showSelectedTask());
      const details = page.locator("[data-chat-log] details.turn-trace").first();
      await details.locator("summary").first().click();
      const surface = details.locator(".turn-trace-reasoning").filter({ hasText: quote });
      await surface.scrollIntoViewIfNeeded();
      const owners = await surface.evaluate(node => {
        const article = node.closest(".msg-agent");
        return { inner: article?.dataset.messageKey, outer: article?.closest(".msg-stack")?.dataset.messageKey };
      });
      assert.ok(owners.inner && owners.outer && owners.inner !== owners.outer, JSON.stringify(owners));
      await surface.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      });
      const point = await page.evaluate(() => {
        const rect = getSelection().getRangeAt(0).getClientRects()[0];
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      });
      await page.mouse.click(point.x, point.y, { button: "right" });
      await page.locator('[data-action="annotate-selection"]').click();
      await page.locator("[data-annotations] .annotation-quote").getByText(quote, { exact: true }).waitFor();
      await page.getByText("Проверяем источник цитаты…", { exact: true }).waitFor({ state: "hidden" });
      const saved = await page.evaluate(() => composerDraftState("stream-a").annotations[0]?.source);
      assert.equal(saved?.itemId, "native-history-quote");
      await page.locator("[data-annotations] .annotation-remove").click();
    }
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map(request => [request.tracePage?.turnId, request.threadId]), [
      [turnId, binding.threadId], [turnId, binding.threadId],
    ]);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
});
