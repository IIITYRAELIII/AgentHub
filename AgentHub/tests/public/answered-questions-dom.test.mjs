import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { AsyncUserQuestionService } from "../../src/application/async-user-question-service.mjs";
import { AsyncUserQuestionStore } from "../../src/infrastructure/persistence/async-user-question-store.mjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

for (const [dialog, liveFirst] of [[true, false], [false, false], [true, true], [false, true]]) test(
  (dialog ? "dialog" : "question") + (liveFirst ? " renders before ACK and in a new document with lookup held"
    : " keeps a typed label distinct from the chosen button after retry and reload"), { timeout: 30000 }, async t => {
  await mkdir("WIP", { recursive: true });
  const dataDir = await mkdtemp(path.resolve("WIP", "answer-origin-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const target = { provider: "codex", streamId: "stream-a", threadId: "thread-a" };
  const sent = [];
  async function reopen() {
    const store = new AsyncUserQuestionStore({ dataDir });
    await store.load();
    return new AsyncUserQuestionService({ store, resolveTarget: async () => target,
      sendAnswer: async params => { sent.push(params); return { accepted: sent.length > 1 }; } });
  }
  let service = await reopen();
  const questions = [{ title: "Туда?", options: ["Курьером", "Почтой"] },
    { title: "Обратно?", options: ["Курьером", "Курьером"] }];
  if (dialog) await service.openDialog({ ...target, requestId: "delivery", title: "Доставка", questions });
  else await service.observe({ type: "agentMessage", id: "delivery", questions }, { ...target, turnId: "source" });
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const mobile = !dialog;
  const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1280, height: 844 }, isMobile: mobile, hasTouch: mobile });
  page.setDefaultTimeout(5000);
  let lookups = 0;
  const accepted = Promise.withResolvers();
  const ack = Promise.withResolvers();
  const lookup = Promise.withResolvers();
  t.after(() => { ack.resolve(); lookup.resolve(); });
  const observePreview = () => {
    window.answerPreviewSeen = false;
    new MutationObserver(() => {
      if (document.querySelector("[data-answer-preview], .turn-input-loading")) window.answerPreviewSeen = true;
    }).observe(document, { childList: true, subtree: true });
  };
  await page.addInitScript(observePreview);
  const initial = snapshot();
  initial.pendingApprovals = service.snapshot();
  const errors = await openFixture(page, { fixtureSnapshot: initial, surface: "web", localWeb: true,
    beforeNavigation: () => page.route("**/api/control*", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action === "read-question-answers") {
        lookups++;
        if (liveFirst) await lookup.promise;
        return route.fulfill({ json: { ok: true, result: service.readAnswers(params) } });
      }
      if (action !== "resolve-approval") return route.fallback();
      try {
        const result = await service.resolve(params.key, params.decision, params);
        accepted.resolve();
        if (liveFirst) await ack.promise;
        await route.fulfill({ json: { ok: true, result } });
      } catch (error) {
        await route.fulfill({ json: { ok: false, error: error.message } });
      }
    }) });
  const chat = page.locator('[data-mobile-dialogs-tab="chat"]');
  if (mobile) await chat.click();
  const form = page.locator("[data-approvals] .approval");
  const fields = form.locator("fieldset");
  const own = fields.first().locator("[data-approval-other]");
  if (dialog) await fields.first().getByLabel("Курьером").check();
  await own.fill("Курьером");
  await fields.last().locator("input[type=radio]").last().check();
  const response = page.waitForResponse(r => r.url().includes("/api/control") && r.request().postDataJSON()?.action === "resolve-approval");
  await form.locator("[data-action=approval-submit]").click();
  assert.match((await (await response).json()).error, /Приём ответа/u);
  service = await reopen();
  await page.evaluate(value => localStorage.setItem("fixture:snapshot", JSON.stringify(value)),
    { ...initial, version: "retry", pendingApprovals: service.snapshot() });
  await page.reload();
  if (mobile) await chat.click();
  const retry = form.getByRole("button", { name: "Повторить отправку" });
  await retry.waitFor();
  assert.equal(await fields.first().locator(":checked").count(), 0);
  assert.equal(await own.inputValue(), "Курьером");
  assert.ok(await fields.last().locator("input[type=radio]").last().isChecked());
  await retry.click();
  await accepted.promise;
  if (!liveFirst) await form.waitFor({ state: "detached" });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0]);
  service = await reopen();
  await page.evaluate(value => localStorage.setItem("fixture:snapshot", JSON.stringify(value)), snapshot());
  const { clientUserMessageId, displayText } = sent[0];
  const live = snapshot();
  live.version = "live-submitted";
  const identity = { ...target, clientUserMessageId };
  const [answer] = service.readAnswers({ messages: [identity] });
  if (liveFirst) live.questionAnswers = [{ ...identity, answer }];
  Object.assign(live.tasks[0], { running: true, run: { turnId: "live", clientUserMessageId,
    operationKind: "user-turn", projectionState: "active", stage: "working", prompt: displayText,
    userMessages: [{ role: "user", itemId: "root", turnUserSlot: "root", clientUserMessageId, text: displayText }] } });
  await page.evaluate(value => {
    window.__agentHubFixture.snapshot = value;
    document.querySelector("[data-provider-connection-retry]").click();
  }, live);
  await page.locator("[data-answer-kind] .turn-input-pair").first().waitFor();
  const livePreview = await page.evaluate(() => window.answerPreviewSeen);
  const liveLookups = lookups;
  if (liveFirst) {
    assert.equal(livePreview, false);
    assert.equal(liveLookups, 0);
    const kind = dialog ? "dialog" : "question";
    assert.equal(await page.locator("[data-answer-kind]").getAttribute("data-answer-kind"), kind);
    const cachedKey = JSON.stringify([target.provider, target.threadId, target.streamId, clientUserMessageId]);
    const poll = page.waitForRequest(request => {
      const url = new URL(request.url());
      return url.pathname === "/api/snapshot" && url.searchParams.getAll("knownQuestionAnswer").includes(cachedKey);
    }, { timeout: 5000 });
    await page.evaluate(() => document.querySelector("[data-provider-connection-retry]").click());
    await poll;
    ack.resolve();
    await page.evaluate(value => localStorage.setItem("fixture:snapshot", JSON.stringify(value)), live);
    await page.reload();
    if (mobile) await chat.click();
    await page.locator('[data-answer-kind="' + kind + '"] .turn-input-pair').first().waitFor();
    assert.equal(await page.evaluate(() => window.answerPreviewSeen), false);
    assert.equal(lookups, 0);
    assert.deepEqual(errors, []);
    return;
  }
  await page.addInitScript(stored => document.addEventListener("DOMContentLoaded", () => {
    window.__agentHubFixture.history = stored;
  }), { ...target, start: 0, end: 1, total: 1, messageTotal: 2, nextBefore: null, version: "origin",
    questionAnswers: [{ ...identity, answer }],
    items: [{ id: "history", completed: true, terminalRevision: 1, messages: [
      { role: "user", itemId: "user", clientUserMessageId, text: displayText },
      { role: "agent", itemId: "agent", phase: "final", text: "Получено" },
    ] }] });
  await page.reload();
  if (mobile) await chat.click();
  const archive = page.locator(".answered-card");
  const summary = page.locator(".turn-input > summary");
  await summary.locator(".turn-input-pair").first().waitFor();
  const result = { livePreview, liveLookups, historyPreview: await page.evaluate(() => window.answerPreviewSeen),
    historyLookups: lookups - liveLookups };
  t.diagnostic(JSON.stringify(result));
  assert.deepEqual(result, { livePreview: false, liveLookups: 0, historyPreview: false, historyLookups: 0 });
  assert.deepEqual(await summary.locator(".turn-input-pair").allTextContents(),
    ["Туда? · Курьером", "Обратно? · Курьером"]);
  await summary.locator(".turn-input-pair").last().click();
  assert.equal(await summary.locator(".turn-input-rows").isVisible(), false);
  await archive.waitFor();
  assert.deepEqual(await archive.locator(".approval-choice").allTextContents(),
    ["Курьером", "Почтой", "Ответ: Курьером", "Курьером", "✓Курьером"]);
  assert.deepEqual(errors, []);
});

for (const width of [1280, 390]) test("read-only answers in live chat and retained history at " + width, { timeout: 35000 }, async t => {
  await mkdir("WIP", { recursive: true });
  const dataDir = await mkdtemp(path.resolve("WIP", "answer-history-"));
  const catalog = new WorkspaceCatalogStore({ databaseFile: path.join(dataDir, "journal.sqlite") });
  t.after(async () => { catalog.close(); await rm(dataDir, { recursive: true, force: true }); });
  await catalog.load();
  const store = new AsyncUserQuestionStore({ dataDir });
  await store.load();
  const sent = [];
  const target = { provider: "codex", streamId: "stream-a", threadId: "thread-a" };
  const service = new AsyncUserQuestionService({ store, resolveTarget: async () => target,
    sendAnswer: async params => { sent.push(params); return { accepted: true }; } });
  const from = { ...target, threadId: "older-thread", turnId: "older-turn" };
  const ordinary = await service.observe({ type: "agentMessage", id: "ordinary",
    questions: [{ title: "Как открыть?", options: ["Сразу", "Позже"] }] }, from);
  await service.resolve(ordinary.key, "submit", { answers: { 0: ["Позже"] } });
  const body = "**Обсуждение** [Правило](#/context/rule/builtin-task-requirements)";
  const { id } = await service.openDialog({ ...from, requestId: "dialog", title: "Сроки",
    text: body, questions: [{ title: "Когда?\nЕсть варианты.\nУкажи день.", options: ["Сегодня", "Завтра"] },
      { title: "Время?" }] });
  await service.resolve(id, "submit", { answers: { 0: ["Сегодня"], 1: ["После обеда"], dialogId: id,
    commentSurfaces: { body: "Обсуждение Правило" },
    comments: [{ part: "body", start: 0, end: 10, quote: "Обсуждение", comment: "Нужны подробности" }] } });
  const notes = await service.openDialog({ ...from, requestId: "notes", title: "Только замечания",
    questions: [{ title: "Принять?", options: ["Да", "Нет"] }] });
  await service.resolve(notes.id, "submit", { answers: { dialogId: notes.id, commentSurfaces: { 0: "Принять?" },
    comments: [{ part: "0", start: 0, end: 7, quote: "Принять", comment: "Надо доработать" }] } });
  const second = await service.observe({ type: "agentMessage", id: "another-question",
    questions: [{ title: "Перенести?", options: ["Сейчас", "Позже"] }] }, from);
  await service.resolve(second.key, "submit", { answers: { 0: ["Позже"] } });
  const prompts = ["Убрать скачок плашек этим способом?", "Сделать фон кнопки и панели комментария непрозрачным?"];
  const fix = "Исправить так";
  const fixes = await service.openDialog({ ...from, requestId: "fixes", title: "Две правки",
    questions: prompts.map(title => ({ title, options: [fix] })) });
  await service.resolve(fixes.id, "submit", { answers: { 0: [fix], 1: [fix], dialogId: fixes.id } });
  const longReply = "Предлагаю другой вариант. ".repeat(20).trim();
  const long = await service.observe({ type: "agentMessage", id: "long-question",
    questions: [{ title: "Как исправить?" }] }, from);
  await service.resolve(long.key, "submit", { answers: { 0: [longReply] } });
  const formatted = await service.openDialog({ ...from, requestId: "formatted", title: "Уточнения",
    questions: [{ title: "Первый абзац.\n\n**Второй** аб**за**ц?" }, { title: "Что?" }] });
  await service.resolve(formatted.id, "submit", { answers: { 0: [fix], 1: ["Предлагаю другой вариант."],
    dialogId: formatted.id } });
  const readStore = new AsyncUserQuestionStore({ dataDir });
  await readStore.load();
  const reader = new AsyncUserQuestionService({ store: readStore });
  const answer = sent[1];
  assert.deepEqual(reader.readAnswers({ messages: [{ ...answer, threadId: "older-thread" },
    { ...answer, provider: "opencode" }, { ...answer, streamId: "stream-b" }] }), [null, null, null]);
  const initial = snapshot();
  Object.assign(initial.tasks[0], { running: true, run: { turnId: "live", clientUserMessageId: answer.clientUserMessageId,
    operationKind: "user-turn", projectionState: "active", stage: "working", prompt: answer.displayText } });
  const steer = { role: "user", itemId: "steer", turnUserSlot: "steer", clientUserMessageId: sent[2].clientUserMessageId,
    text: sent[2].displayText };
  initial.tasks[0].run.userMessages = [
    { role: "user", itemId: "root", turnUserSlot: "root", clientUserMessageId: answer.clientUserMessageId, text: answer.displayText },
    steer,
  ];
  const turns = [sent[0], { clientUserMessageId: "question-answer:" + "f".repeat(64), displayText: "Ответ на диалог [legacy]\nСтарый ответ" },
    { clientUserMessageId: "other", displayText: "Ответ на диалог [dialog]" }];
  function history() {
    return { ...target, start: 0, end: turns.length, total: turns.length, messageTotal: turns.length * 2 + Number(turns.length === 4),
      nextBefore: null, version: "answers-" + turns.length, items: turns.map(({ clientUserMessageId, displayText }, i) => ({
        ...(i === 3 ? { activityGroups: [
          { id: "reasoning:before", sourceItemId: "before", reasoning: "Сначала", phase: "commentary", activities: [] },
          { id: "reasoning:after", sourceItemId: "after", reasoning: "После", phase: "commentary", activities: [],
            exchangeAfterUser: { itemId: "steer" } },
        ] } : {}),
        id: i === 3 ? "live" : "history-" + i, completed: true, terminalRevision: 1, messages: [
          { role: "user", itemId: "user-" + i, clientUserMessageId, text: displayText },
          ...(i === 3 ? [steer] : []),
          { role: "agent", itemId: "agent-" + i, phase: "final", text: "Получено " + i },
        ],
      })) };
  }
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const mobile = width === 390;
  const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: mobile, hasTouch: mobile });
  await page.addInitScript(() => {
    const width = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");
    window.closedFieldReads = 0;
    Object.defineProperty(Element.prototype, "clientWidth", { ...width, get() {
      if (this.matches(".turn-input:not([open]) .answered-card fieldset")) window.closedFieldReads++;
      return width.get.call(this);
    } });
  });
  page.setDefaultTimeout(5000);
  let holdAnswers = Promise.withResolvers();
  let formReads = 0;
  const firstFormRead = Promise.withResolvers();
  const answerReads = new Map();
  const errors = await openFixture(page, { fixtureSnapshot: initial, fixtureHistory: history(), followSelection: true,
    surface: "web", localWeb: true, beforeNavigation: () => page.route("**/api/control*", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action === "read-context-rules") {
        const result = params.ruleId ? catalog.contextSharedRule(params.ruleId) : catalog.contextRulesCatalog();
        return route.fulfill({ json: { ok: true, result } });
      }
      if (action !== "read-question-answers") return route.fallback();
      formReads++;
      firstFormRead.resolve();
      for (const { clientUserMessageId } of params.messages) {
        answerReads.set(clientUserMessageId, (answerReads.get(clientUserMessageId) ?? 0) + 1);
      }
      if (holdAnswers) await holdAnswers.promise;
      await route.fulfill({ json: { ok: true, result: reader.readAnswers(params) } });
    }) });
  const chat = page.locator("[data-chat-scroll]");
  const dialog = chat.locator('[data-answer-kind="dialog"]').filter({ hasText: "Сроки" });

  const question = chat.locator('[data-answer-kind="question"]');
  const verify = async (retained = false, switched = false) => {
    const commentOnly = chat.locator((retained ? "[data-chat-log] " : ".live-turn-layout ") + '[data-answer-kind="dialog"]')
      .filter({ hasText: "Только замечания" });
    await dialog.waitFor();
    await question.waitFor();
    await commentOnly.waitFor();
    assert.equal(await dialog.evaluate(node => Boolean(node.closest(".msg-agent"))), false);
    if (retained) {
      assert.equal(await commentOnly.evaluate(node => Boolean(node.closest(".msg-agent > .turn-inputs"))), true);
      assert.equal(await chat.locator('details[data-turn-history] [data-item-id="steer"]').count(), 0);
    }
    for (const [article, preview] of [[commentOnly, ["Надо доработать"]], [question, ["Как открыть? · Позже"]],
      [dialog, ["Когда? Есть варианты. Укажи день. · Сегодня", "Время? · После обеда"]]]) {
      const summary = article.locator(".turn-input > summary");
      assert.deepEqual(await summary.locator(".turn-input-preview, .turn-input-pair").allTextContents(), preview);
      if (await article.locator(".turn-input").evaluate(node => node.open)) {
        assert.ok(switched);
        await summary.click();
      }
      assert.ok(await summary.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      assert.ok(await summary.evaluate(node => {
        let bottom = node.querySelector(".msg-author").getBoundingClientRect().bottom;
        return [...node.querySelectorAll(".turn-input-pair")].every(pair => {
          const rect = pair.getBoundingClientRect();
          const reply = pair.querySelector("strong");
          const below = rect.top >= bottom;
          bottom = rect.bottom;
          return below && rect.height > 0 && pair.scrollWidth <= pair.clientWidth + 1
            && reply.scrollWidth <= reply.clientWidth + 1;
        });
      }));
      assert.equal(await article.locator(".answered-card").isVisible(), false);
      if (mobile) await summary.tap(); else await summary.click();
    }
    assert.equal(await commentOnly.locator(".answered-selected").count(), 0);
    assert.equal(await commentOnly.locator(".answered-skip").textContent(), "Без ответа");
    assert.match(await commentOnly.innerText(), /Надо доработать/);
    assert.equal(await chat.locator(".answered-card:visible").count(), 3);
    await commentOnly.locator(".turn-input > summary").click();
    assert.equal(await chat.locator(".answered-card:visible").count(), 2);
    await commentOnly.locator(".turn-input > summary").click();
    assert.equal(await dialog.locator(".msg-author").textContent(), "Диалог");
    assert.equal(await question.locator(".answered-selected").textContent(), "✓Позже");
    assert.equal(await dialog.locator(".approval-text strong").textContent(), "Обсуждение");
    assert.equal(await dialog.locator(".approval-text a").textContent(), "Правило");
    assert.equal(await dialog.locator(".approval-text a").getAttribute("href"), "#/context/rule/builtin-task-requirements");
    assert.equal(await dialog.locator("blockquote").textContent(), "Обсуждение");
    assert.match(await dialog.innerText(), /Нужны подробности/);
    assert.deepEqual(await dialog.locator(".approval-choice").allTextContents(), ["✓Сегодня", "Завтра", "Ответ: После обеда"]);
    assert.equal(await chat.locator("[data-answer-kind] :is(input,textarea,[data-action=approval-submit]), .msg-stack:has([data-answer-kind]) [data-message-edit]").count(), 0);
    assert.equal(await legacy.locator(".turn-input-loading").count(), 0);
    assert.match(await legacy.innerText(), /Старый ответ/);
    assert.match(await chat.innerText(), /Ответ на диалог \[dialog\]/);
    const toggle = dialog.locator(".dialog-passage");
    await toggle.waitFor();
    const wasOpen = await toggle.getAttribute("aria-pressed") === "true";
    if (mobile) await toggle.tap(); else {
      await page.mouse.move(5, 5);
      await toggle.hover();
      await toggle.click();
    }
    assert.equal(await toggle.getAttribute("aria-expanded"), String(!wasOpen));
    assert.ok(await dialog.locator(".answered-card").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  };
  if (mobile) await page.locator('[data-mobile-dialogs-tab="chat"]').click();
  async function switchTo(id) {
    if (mobile) await page.locator("[data-mobile-stream-switch]").tap();
    await page.locator(mobile ? '[data-mobile-stream-id="' + id + '"]:visible'
      : '[data-stream-task-id="' + id + '"]:visible').first().click();
  }
  const firstAnswer = chat.locator('.live-turn-layout [data-item-id="steer"]');
  await firstAnswer.locator(".turn-input").waitFor();
  await firstFormRead.promise;
  const legacy = chat.locator('[data-chat-log] [data-item-id="user-1"]');
  await legacy.locator(".turn-input-loading").waitFor();
  assert.equal(await legacy.locator(".msg-user-bubble").isVisible(), false);
  assert.doesNotMatch(await chat.innerText(), /Старый ответ/);
  const height = await firstAnswer.evaluate(node => node.offsetHeight);
  assert.match(await firstAnswer.locator("summary").innerText(), /Только замечания/u);
  assert.equal(await firstAnswer.locator("summary .msg-author").isVisible(), false);
  assert.equal(await firstAnswer.locator(".turn-input-loading").count(), 0);
  await firstAnswer.locator("summary").click();
  assert.match(await firstAnswer.innerText(), /Надо доработать/u);
  await firstAnswer.locator("summary").click();
  const composer = page.locator("[data-composer-input]");
  await composer.fill("Draft while the saved form is loading");
  assert.equal(await composer.inputValue(), "Draft while the saved form is loading");
  const frames = await chat.evaluate(async node => {
    const times = [];
    let left = 5;
    await new Promise(resolve => {
      const frame = now => {
        times.push(now);
        node.scrollTop -= 12;
        if (--left) requestAnimationFrame(frame);
        else resolve();
      };
      requestAnimationFrame(frame);
    });
    return times.slice(1).map((time, index) => time - times[index]);
  });
  assert.equal(frames.length, 4);
  t.diagnostic(JSON.stringify({ kind: "answer-card-held", width, frameMs: frames }));
  await switchTo("stream-b");
  await firstAnswer.waitFor({ state: "hidden" });
  await switchTo("stream-a");
  await firstAnswer.locator("summary").waitFor();
  assert.equal(answerReads.get(steer.clientUserMessageId), 1, "same exact answer joins its pending request");
  await composer.fill("");
  const firstPanel = firstAnswer.locator(".turn-input");
  await firstPanel.locator("summary").click();
  assert.ok(await firstPanel.evaluate(node => node.open));
  const heldUpdate = structuredClone(initial);
  heldUpdate.version = "new-message-during-answer-read";
  heldUpdate.tasks[0].run.userMessages.push({ role: "user", itemId: "while-held", turnUserSlot: "steer",
    clientUserMessageId: "while-held-command", text: "A new input while the saved form is loading" });
  await page.evaluate(value => {
    window.__agentHubFixture.snapshot = value;
    localStorage.setItem("fixture:snapshot", JSON.stringify(value));
    document.querySelector("[data-provider-connection-retry]").click();
  }, heldUpdate);
  await chat.locator('.live-turn-layout [data-item-id="while-held"]').waitFor();
  assert.ok(await firstPanel.evaluate(node => node.open), "rerender retains the open preview during the read");
  await firstPanel.locator("summary").click();
  holdAnswers.resolve();
  holdAnswers = null;
  await firstAnswer.locator(".answered-card").waitFor({ state: "attached" });
  assert.equal(await firstPanel.evaluate(node => node.open), false, "hydration retains a user's newer close");
  assert.equal(answerReads.get(steer.clientUserMessageId), 1);
  assert.equal(await firstAnswer.evaluate(node => node.offsetHeight), height);
  const checkFolded = async () => {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => window.closedFieldReads), 0);
  };
  await checkFolded();
  await verify();
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 1 }));
  assert.equal(await dialog.locator(".msg-author").textContent(), "Dialog");
  assert.equal(await question.locator(".msg-author").textContent(), "Question");
  assert.equal(await dialog.locator(".answered-selected strong").getAttribute("aria-label"), "Selected");
  assert.deepEqual(await dialog.locator(".approval-choice").allTextContents(), ["✓Сегодня", "Завтра", "Answer: После обеда"]);
  assert.deepEqual(await dialog.locator(".turn-input-pair").allTextContents(),
    ["Когда? Есть варианты. Укажи день. · Сегодня", "Время? · После обеда"]);
  await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "ru", language: "ru", revision: 2 }));
  const heading = dialog.locator(".turn-input > summary");
  await heading.click();
  await page.setViewportSize({ width: width - 48, height: 844 });
  await checkFolded();
  await heading.click();
  await dialog.locator(".dialog-passage").waitFor();
  await page.setViewportSize({ width, height: 844 });
  await checkFolded();
  assert.equal(await dialog.locator(".dialog-passage").getAttribute("aria-pressed"), "true");
  await switchTo("stream-b");
  await dialog.waitFor({ state: "detached" });
  await switchTo("stream-a");
  await verify(false, true);

  const live = chat.locator(".live-turn-layout");
  const notesPanel = live.locator('[data-item-id="steer"] .turn-input');
  const questionPanel = live.locator('[data-item-id="second"] .turn-input');
  const next = structuredClone(initial);
  const advance = async (itemId, clientUserMessageId, text) => {
    next.version = "same-turn-" + itemId;
    next.tasks[0].run.userMessages.push({ role: "user", itemId, turnUserSlot: "steer", clientUserMessageId, text,
      time: new Date().toISOString() });
    await page.evaluate(value => {
      window.__agentHubFixture.snapshot = value;
      localStorage.setItem("fixture:snapshot", JSON.stringify(value));
      document.querySelector("[data-provider-connection-retry]").click();
    }, next);
    await live.locator(`[data-item-id="${itemId}"]`).waitFor();
  };
  const openPanels = async () => {
    await notesPanel.waitFor();
    await questionPanel.waitFor();
    return live.locator(".turn-input").evaluateAll(panels =>
      Object.fromEntries(panels.map(panel => [panel.parentElement.dataset.itemId, panel.open])));
  };
  holdAnswers = Promise.withResolvers();
  await advance("second", sent[3].clientUserMessageId, sent[3].displayText);
  assert.deepEqual(await openPanels(), { steer: true, second: false });
  await questionPanel.locator("summary").click();
  holdAnswers.resolve();
  holdAnswers = null;
  await questionPanel.locator(".turn-input-pair").waitFor({ state: "attached" });
  assert.ok(await questionPanel.evaluate(node => node.open), "hydration retains an open preview");
  assert.equal(answerReads.get(sent[3].clientUserMessageId), 1);
  await questionPanel.locator("summary").click();
  assert.equal(await questionPanel.locator(".turn-input-pair").textContent(), "Перенести? · Позже");
  await notesPanel.locator("summary").click();
  await questionPanel.locator("summary").click();
  await live.evaluate(node => {
    const samples = [];
    const measure = () => {
      samples.push(["steer", "second"].map(id =>
        node.querySelector(`[data-item-id="${id}"]`)?.offsetHeight));
      node.frame = requestAnimationFrame(measure);
    };
    node.samples = samples;
    measure();
  });
  holdAnswers = Promise.withResolvers();
  try {
    await advance("later", "later-client", "Продолжай");
    assert.deepEqual(await openPanels(), { steer: false, second: true });
    await advance("again", "again-client", "Продолжай");
    const frames = await live.evaluate(async node => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      cancelAnimationFrame(node.frame);
      return node.samples;
    });
    assert.ok(frames.length > 1);
    for (const sizes of frames) assert.deepEqual(sizes, frames[0], "no intermediate full-text frame");
  } finally {
    holdAnswers.resolve();
    holdAnswers = null;
  }
  assert.deepEqual(await openPanels(), { steer: false, second: true });
  await notesPanel.locator("summary").click();
  await advance("last", "last-client", "Ещё одно уточнение");
  assert.deepEqual(await openPanels(), { steer: true, second: true });

  await advance("fixes", sent[4].clientUserMessageId, sent[4].displayText);
  const fixesSummary = live.locator('[data-item-id="fixes"] .turn-input > summary');
  await fixesSummary.locator(".turn-input-pair").first().waitFor();
  assert.ok(await fixesSummary.evaluate(node => {
    const author = node.querySelector(".msg-author").getBoundingClientRect();
    const time = node.querySelector(".msg-time").getBoundingClientRect();
    const first = node.querySelector(".turn-input-pair").getBoundingClientRect();
    return time.width > 0 && time.left > author.right && time.top < author.bottom && time.bottom <= first.top;
  }));
  assert.deepEqual(await fixesSummary.locator(".turn-input-pair").allTextContents(),
    prompts.map(prompt => prompt + " · " + fix));
  assert.ok(await fixesSummary.locator(".turn-input-pair strong").evaluateAll(nodes =>
    nodes.every(node => node.clientWidth > 0 && node.scrollWidth <= node.clientWidth + 1)));
  if (mobile) assert.ok(await fixesSummary.locator(".turn-input-question").last().evaluate(node =>
    node.clientWidth > 0 && node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === "ellipsis"));
  if (process.env.AGENT_HUB_TEST_SCREENSHOT) {
    await fixesSummary.screenshot({ path: path.resolve("WIP", "pairs-" + width + ".png") });
  }
  await advance("long", sent[5].clientUserMessageId, sent[5].displayText);
  const longForm = live.locator('[data-item-id="long"] .turn-input');
  assert.ok(await longForm.locator(".turn-input-pair strong").evaluate(node =>
    node.clientWidth > 0 && node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === "ellipsis"));
  await longForm.locator("summary").click();
  assert.equal(await longForm.locator(".answered-selected").textContent(), "Ответ: " + longReply);

  await advance("formatted", sent[6].clientUserMessageId, sent[6].displayText);
  const formattedForm = live.locator('[data-item-id="formatted"] .turn-input');
  await formattedForm.waitFor();
  const pairs = formattedForm.locator(".turn-input-pair");
  assert.deepEqual(await pairs.allTextContents(),
    ["Первый абзац. Второй абзац? · " + fix, "Что? · Предлагаю другой вариант."]);
  const geometry = await pairs.last().evaluate(row => {
    const [question, separator, answer] = row.children;
    return { available: row.clientWidth, needed: question.scrollWidth + separator.scrollWidth + answer.scrollWidth,
      questionFits: question.scrollWidth <= question.clientWidth + 1,
      answerFits: answer.scrollWidth <= answer.clientWidth + 1 };
  });
  assert.ok(geometry.needed <= geometry.available && geometry.questionFits && geometry.answerFits,
    JSON.stringify(geometry));
  await pairs.first().click();
  assert.equal(await formattedForm.locator(".dialog-question-title p strong").last().textContent(), "за");

  turns.push(answer);
  await page.evaluate(value => localStorage.setItem("fixture:snapshot", JSON.stringify(value)), snapshot());
  await page.addInitScript(stored => {
    document.addEventListener("DOMContentLoaded", () => { window.__agentHubFixture.history = stored; });
  }, history());
  await page.reload();
  if (mobile) await page.locator('[data-mobile-dialogs-tab="chat"]').click();
  await dialog.locator(".turn-input > summary").waitFor();
  await checkFolded();
  await verify(true);
  const final = chat.locator(".msg-agent").filter({ hasText: "Получено 3" });
  const timeline = final.locator(":scope > details[data-turn-history]");
  const panel = final.locator('[data-item-id="steer"] .turn-input');
  const original = await panel.elementHandle();
  const reads = formReads;
  await timeline.locator(":scope > summary").click();
  await timeline.locator('[data-item-id="steer"] .answered-card').waitFor();
  assert.deepEqual(await timeline.locator("[data-turn-history-item]").evaluateAll(
    nodes => nodes.map(node => node.dataset.turnHistoryItem)), ["before", "steer", "after"]);
  await timeline.locator(":scope > summary").click();
  await final.locator(".turn-inputs .answered-card").waitFor();
  assert.equal(await panel.evaluate((node, ref) => node === ref && node.open, original), true);
  assert.equal(formReads, reads);
  if (process.env.AGENT_HUB_TEST_SCREENSHOT) {
    await dialog.screenshot({ path: path.resolve("WIP", "answer-" + width + ".png") });
  }
  const link = dialog.getByRole("link", { name: "Правило", exact: true });
  if (mobile) await link.tap(); else await link.click();
  const rule = catalog.contextSharedRule("builtin-task-requirements");
  await page.getByRole("heading", { name: rule.name, exact: true }).waitFor();
  assert.equal(await page.locator("[data-context-shared] textarea").inputValue(), rule.content);
  assert.equal(sent.length, 7);
  assert.deepEqual(errors, []);
});
