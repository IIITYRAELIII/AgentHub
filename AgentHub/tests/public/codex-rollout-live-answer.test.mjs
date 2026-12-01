import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { createDesktopTaskHistoryFactory } from "../../src/interfaces/desktop/desktop-task-history.mjs";
import { mergeActiveTaskHistory, mergeCompletedTaskHistory } from "../../src/application/task-history.mjs";
import { createObservedTaskRun } from "../../src/domain/task-runs.mjs";
import { mergeCanonicalUserMessages } from "../../src/domain/canonical-user-messages.mjs";
import { createDesktopSnapshotFactory } from "../../src/interfaces/desktop/desktop-snapshot.mjs";
import { codexRolloutHistory } from "../../src/interfaces/telegram/task-view-controller.mjs";
import { parseCodexRolloutActivity } from "../../src/providers/codex/codex-rollout-activity.mjs";
import { message, observer, row, start, turnId } from "../providers/codex/codex-rollout-answer.fixture.mjs";
import { applyFixtureSnapshot, launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const { loadThemeRegistry } = createRequire(import.meta.url)("../../theme-registry.cjs");

async function checkExchangeLayout(card, { narrow = false } = {}) {
  const view = await card.evaluate((article) => {
    const layout = article.closest("[data-turn-layout]");
    const panel = layout.querySelector("[data-turn-exchange]");
    const bounds = node => {
      const { x, y, right, bottom } = node.getBoundingClientRect();
      return { x, y, right, bottom };
    };
    const { backgroundColor, backgroundImage, borderTopWidth } = getComputedStyle(article);
    return { card: bounds(article), panel: bounds(panel), layout: bounds(layout),
      backgroundColor, backgroundImage, borderTopWidth };
  });
  const { card: main, panel, layout, backgroundColor, backgroundImage, borderTopWidth } = view;
  if (narrow) {
    assert.ok(main.bottom <= panel.y + 1, "the narrow layout keeps the main answer above the disclosure");
  } else {
    assert.ok(panel.right <= main.x + 1, "the disclosure fits left of the main answer");
    assert.ok(Math.abs(panel.y - main.y) <= 1, "the two desktop columns start on the same row");
  }
  for (const rect of [main, panel]) {
    assert.ok(rect.x >= layout.x - 1 && rect.right <= layout.right + 1,
      "the answer and disclosure both fit inside the turn");
  }
  assert.ok(backgroundImage !== "none" || backgroundColor !== "rgba(0, 0, 0, 0)",
    "the themed answer card has a visible background");
  assert.notEqual(borderTopWidth, "0px", "the answer keeps its themed border");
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
  const user = { id: 'quoted-user', role: 'user', itemId: 'quoted-user', provider: 'codex',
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
        const trace = page.locator('[data-live-turn-layout] [data-turn-exchange] .turn-trace-reasoning');
        await trace.waitFor({ state: 'visible' });
        await checkExchangeLayout(page.locator("[data-chat-live]"), { narrow: width === 390 });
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
        await link.focus(); await page.keyboard.press('Enter');
        await page.locator('.msg-annotation-content.is-citation-target').waitFor();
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
  const user = { role: 'user', itemId: 'saved-user', text: 'Check the saved reply',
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
          const disclosure = view.locator('details[data-turn-exchange]');
          await disclosure.locator('summary').click();
          const trace = disclosure.locator('.turn-trace-reasoning');
          const control = trace.locator('[data-response-citation-index="1"]');
          await control.waitFor({ state: 'visible' });
          assert.ok((await control.innerText()).includes('Please check'));
          assert.equal((await control.innerText()).includes('Wrong later target'), false);
          assert.equal((await trace.innerText()).includes(':agent-annotation'), false);
          await control.focus(); await view.keyboard.press('Enter');
          await view.locator('.msg-annotation-content.is-citation-target').waitFor();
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



test("a stage-only live card keeps the theme surface before an exchange", { timeout: 25_000 }, async () => {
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
        assert.equal(await page.locator("[data-live-turn-layout] [data-turn-exchange]").count(), 0);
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
      } finally { await page.close(); }
    }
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
    + message("phase-part-two", "partial_answer", shared);
  const commentaryOrder = ["phase-comment", "phase-browser-control"];
  const exchangeOrder = [...commentaryOrder, "steer-one", "phase-part-one", "steer-two", "phase-part-two"];
  const exchangeIds = (panel) => panel.locator("[data-turn-exchange-item]")
    .evaluateAll(nodes => nodes.map(node => node.dataset.turnExchangeItem));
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
    const exchange = page.locator("[data-live-turn-layout] [data-turn-exchange]");
    await exchange.getByText(shared, { exact: true }).waitFor();
    await exchange.getByText(browserControl, { exact: true }).waitFor();
    assert.equal(await page.getByText(browserControl, { exact: true }).count(), 1);
    assert.equal(await exchange.getByText("По ходу работы", { exact: true }).count(), 0);
    assert.equal(await page.locator("html").getAttribute("data-theme"), "nexus");
    const waiting = await checkExchangeLayout(card);
    assert.match(waiting.backgroundImage, /^linear-gradient\(/u);
    assert.match(waiting.backgroundColor, /^rgb\(/u, "Nexus has a solid base");
    assert.equal(await card.locator("[data-live-body]").isVisible(), false);

    await exchange.locator("summary").click();
    await applyFixtureSnapshot(page, await twoActiveTurns(partial, "phase-partial"));
    await exchange.locator('[data-turn-exchange-item="steer-two"]').waitFor({ state: "attached" });
    assert.equal(await exchange.evaluate(node => node.open), false);
    await page.locator("[data-stream-task-id='stream-b']").first().click();
    await exchange.getByText("Progress in the other turn.", { exact: true }).waitFor();
    assert.equal(await exchange.evaluate(node => node.open), true);
    await page.locator("[data-stream-task-id='stream-a']").first().click();
    await exchange.locator('[data-turn-exchange-item="steer-two"]').waitFor({ state: "attached" });
    assert.equal(await exchange.evaluate(node => node.open), false);
    await exchange.locator("summary").click();
    await exchange.locator('[data-turn-exchange-item="steer-two"]').waitFor();
    await exchange.getByText("Промежуточный ответ", { exact: true }).nth(1).waitFor();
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
    const blocks = card.locator(".turn-trace-block");
    await blocks.nth(1).locator("summary").click();
    await blocks.nth(1).getByText("second_check", { exact: false }).first().waitFor();

    await applyFixtureSnapshot(page, await project(final, "phase-final"));
    await card.locator("[data-live-body]").getByText("A separate final.").waitFor();
    const streaming = await checkExchangeLayout(card);
    assert.equal(streaming.backgroundImage, waiting.backgroundImage);
    assert.equal(streaming.backgroundColor, waiting.backgroundColor);
    assert.ok(streaming.card.bottom < streaming.panel.bottom, "the answer does not stretch to the height of the disclosure");
    assert.equal(await exchange.getByText(shared, { exact: true }).count(), 3);
    assert.equal(await exchange.evaluate(node => node.open), true);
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
        const historyPanel = page.locator("[data-chat-log] [data-turn-exchange]");
        await historyPanel.waitFor();
        assert.equal(await historyPanel.evaluate(node => node.open), false);
        const settledCard = page.locator("[data-chat-log] [data-turn-layout] article[data-role='agent']")
          .filter({ hasText: "A separate final." });
        const retained = await checkExchangeLayout(settledCard);
        assert.equal(retained.backgroundImage, streaming.backgroundImage);
        assert.equal(retained.backgroundColor, streaming.backgroundColor);
        if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) await page.screenshot({
          path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "phased-output-settled.png"),
        });
        await historyPanel.locator("summary").click();
        assert.deepEqual(await exchangeIds(historyPanel), exchangeOrder);
      }
      const saved = await browser.newPage({ viewport: { width: 390, height: 900 }, isMobile: true, hasTouch: true });
      saved.setDefaultTimeout(4_000);
      const savedErrors = await openFixture(saved, { fixtureHistory: history, themeRegistry: nexus });
      for (const reload of [false, true]) {
        if (reload) await saved.reload({ waitUntil: "load" });
        await saved.evaluate(() => window.AgentHub.showSelectedTask());
        const panel = saved.locator("[data-chat-log] [data-turn-exchange]");
        await panel.waitFor();
        assert.equal(await panel.evaluate(node => node.open), !expectedFinal);
        if (expectedFinal) {
          const savedCard = saved.locator("[data-chat-log] [data-turn-layout] article[data-role='agent']")
            .filter({ hasText: "A separate final." });
          const mobile = await checkExchangeLayout(savedCard, { narrow: true });
          assert.equal(mobile.backgroundImage, streaming.backgroundImage);
          await panel.locator("summary").click();
        }
        assert.deepEqual(await exchangeIds(panel), partialCount ? exchangeOrder : commentaryOrder);
        if (partialCount) {
          const actions = await panel.locator('[data-turn-exchange-item="steer-one"] .msg-actions').boundingBox();
          const following = await panel.locator('[data-turn-exchange-item="phase-part-one"]').boundingBox();
          assert.ok(actions.y + actions.height <= following.y, "input actions cannot cover the following answer");
        }
        assert.equal(await panel.getByText("По ходу работы", { exact: true }).count(), 0);
        assert.equal(await panel.getByText(browserControl, { exact: true }).count(), 1);
        assert.equal(await saved.getByText(browserControl, { exact: true }).count(), 1);
        assert.equal(await saved.getByText("Промежуточный ответ", { exact: true }).count(), partialCount);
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
