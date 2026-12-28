import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { AsyncUserQuestionService, asyncQuestionFromItem } from "../../src/application/async-user-question-service.mjs";
import { AsyncUserQuestionStore } from "../../src/infrastructure/persistence/async-user-question-store.mjs";
import { launchBrowser, openFixture, snapshot, applyFixtureSnapshot, bridgeCalls } from "./composer-production.fixture.mjs";

function question(key, streamId, overrides = {}) {
  return { key, kind: "async-user-input", streamId, threadId: "source-thread", turnId: "source-turn", itemId: key,
    state: "pending", text: "Можно ответить, пока агент продолжает работу.",
    questions: [{ id: "0", header: "Профиль", question: "Какой профиль использовать?",
      options: [{ label: "Первый", description: "" }, { label: "Второй", description: "" }] }], ...overrides };
}

test("collapsed questions remain collapsed when returning to the same Stream without reloading", { timeout: 30000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(5000);

  const initial = snapshot();
  initial.pendingApprovals = [
    question("ordinary-a", "stream-a"),
    question("dialog-a", "stream-a", { dialog: { title: "Test dialog" } }),
    question("ordinary-b", "stream-b"),
  ];
  await openFixture(page, { fixtureSnapshot: initial });

  const a = page.locator('[data-approvals] .approval[data-approval-id="ordinary-a"]');
  const dialog = page.locator('[data-approvals] .approval[data-approval-id="dialog-a"]');
  const headers = [a.locator(".question-header"), dialog.locator(".question-header")];
  const initialDocument = await page.evaluate(() => (window.__s3PageIdentity = "initial-document"));
  await a.locator("[data-approval-other]").fill("Свой профиль");
  for (const header of headers) await header.click();
  const expanded = () => Promise.all(headers.map(header => header.getAttribute("aria-expanded")));
  assert.deepEqual(await expanded(), ["false", "false"]);
  await page.locator('[data-stream-task-id="stream-b"]').first().click();
  await page.locator('[data-approvals] .approval[data-approval-id="ordinary-b"]').waitFor();
  assert.equal(await a.count(), 0);

  await page.locator('[data-stream-task-id="stream-a"]').first().click();
  await a.waitFor();
  await dialog.waitFor();
  assert.equal(await page.evaluate(() => window.__s3PageIdentity), initialDocument);
  assert.equal((await bridgeCalls(page, "resolve-approval")).length, 0);
  const reopened = await expanded();
  const draft = await a.locator("[data-approval-other]").inputValue();
  assert.equal(draft, "Свой профиль");
  assert.deepEqual(reopened, ["false", "false"]);
  await headers[1].click();
  await dialog.locator("[data-approval-other]").fill("Сохранить текст");
  await dialog.getByLabel("Второй").check();
  await page.locator('[data-stream-task-id="stream-b"]').first().click();
  await page.locator('[data-approval-id="ordinary-b"] .question-header').waitFor();
  await page.locator('[data-stream-task-id="stream-a"]').first().click();
  assert.deepEqual(await expanded(), ["false", "true"]);
  assert.ok(await dialog.getByLabel("Второй").isChecked());
  const custom = dialog.locator("[data-approval-other]");
  assert.equal(await custom.inputValue(), "Сохранить текст");
  assert.equal(await custom.evaluate(node => getComputedStyle(node).textDecorationLine), "line-through");
  await custom.fill("Исправление");
  assert.equal(await dialog.getByLabel("Второй").isChecked(), false);
});

for (const width of [1280, 390]) test("Hub dialog shows arbitrary questions and clears the Stream indicator at " + width, { timeout: 30000 }, async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-dialog-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new AsyncUserQuestionStore({ dataDir });
  await store.load();
  const sent = [];
  const target = { provider: "opencode", streamId: "stream-a", threadId: "thread-a" };
  const service = new AsyncUserQuestionService({ store, resolveTarget: async () => target,
    sendAnswer: async params => { sent.push(params); return { accepted: true }; } });
  const genre = "Что слушаем?\nВыбери жанр музыки для поездки.\nМожешь предложить свой вариант.";
  const { id } = await service.openDialog({ ...target, requestId: "music", title: "Музыка для поездки",
    text: "Соберу плейлист на два часа.\nМожно выбрать жанр или предложить свой.",
    questions: [{ title: genre, options: ["Джаз", "Рок", "Электроника"] }, { title: "Кого добавить?" }] });
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const mobile = width === 390;
  const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: mobile, hasTouch: mobile });
  page.setDefaultTimeout(5000);
  const initial = snapshot();
  initial.pendingApprovals = service.snapshot();
  const errors = await openFixture(page, { fixtureSnapshot: initial, surface: "web",
    beforeNavigation: () => page.route("**/api/control*", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action !== "resolve-approval") return route.fallback();
      const result = await service.resolve(params.key, params.decision, params);
      await route.fulfill({ json: { ok: true, result } });
    }) });
  if (mobile) await page.locator('[data-mobile-dialogs-tab="chat"]').click();
  const card = page.locator("[data-approvals] .approval-dialog");
  await card.waitFor();
  assert.equal(await card.getAttribute("data-approval-id"), id);
  assert.equal(await card.locator(".approval-kind").textContent(), "Диалог");
  assert.equal(await card.getByRole("button", { name: "Закрыть диалог" }).isVisible(), true);
  assert.equal(await card.locator(".approval-text").innerText(), initial.pendingApprovals[0].text);
  const toggle = card.locator("legend button");
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await card.locator(".approval-head strong").textContent(), "Музыка для поездки");
  assert.deepEqual(await card.locator("legend").allTextContents(), [genre, "Кого добавить?"]);
  const icon = page.locator('[data-stream-tabs-track] [data-stream-tab-id="stream-a"] [aria-label="Открытый вопрос"]');
  if (!mobile) await icon.waitFor();
  await card.getByLabel("Рок").check();
  await card.getByPlaceholder("Свой ответ").last().fill("ДДТ");
  const header = card.locator(".question-header");
  const toggleCard = () => mobile ? header.tap() : header.click();
  const chat = page.locator("[data-chat-scroll]");
  const previousHeight = (await chat.boundingBox()).height;
  await toggleCard();
  assert.equal(await header.getAttribute("aria-expanded"), "false");
  assert.ok((await card.boundingBox()).height < 55);
  assert.ok((await chat.boundingBox()).height > previousHeight);
  assert.ok(await card.locator("fieldset").first().isHidden());
  assert.ok(await card.locator(".approval-actions").isHidden());
  if (!mobile) assert.ok(await icon.isVisible());
  await page.evaluate(() => window.AgentHub.setMessages("stream-a", [{
    id: "history", role: "agent", threadId: "thread-a", turnId: "history", text: "Длинная переписка. ".repeat(600),
  }]));
  await page.waitForFunction(() => document.querySelector("[data-chat-scroll]").scrollTop > 200);
  const bottom = await chat.evaluate(node => node.scrollTop);
  await chat.hover();
  await page.mouse.wheel(0, -180);
  await page.waitForFunction(y => document.querySelector("[data-chat-scroll]").scrollTop < y - 50, bottom);
  assert.equal(await header.getAttribute("aria-expanded"), "false");
  await page.evaluate(() => localStorage.setItem("fixture:send-mode", "accept"));
  await page.locator("[data-composer-input]").fill("Отдельное сообщение");
  await page.locator("[data-composer-send]").click();
  await page.waitForFunction(() => window.__agentHubFixture.log.some(entry => entry.action === "send-message"));
  assert.equal((await bridgeCalls(page, "send-message"))[0].params.text, "Отдельное сообщение");
  assert.equal(await header.getAttribute("aria-expanded"), "false");
  await toggleCard();
  assert.equal(await card.getByLabel("Рок").isChecked(), true);
  assert.equal(await card.getByPlaceholder("Свой ответ").last().inputValue(), "ДДТ");
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(sent.length, 0);
  await card.getByRole("button", { name: "Отправить ответ" }).click();
  await card.waitFor({ state: "detached" });
  if (!mobile) await icon.waitFor({ state: "detached" });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].displayText.endsWith(genre + "\nОтвет: Рок\n\nКого добавить?\nОтвет: ДДТ"));
  assert.deepEqual(errors, []);
});

for (const width of [1280, 390]) test("only long dialog questions fold to two lines at " + width, { timeout: 30000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const mobile = width === 390;
  const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: mobile, hasTouch: mobile });
  page.setDefaultTimeout(5000);
  const initial = snapshot();
  const first = "Что включить в начале поездки?\nПервый час едем по городу.\nПотом выезжаем на трассу.";
  const second = "Что послушаем по дороге домой? Можно собрать новый плейлист из любимых песен всей компании. "
    + "Пусть каждый выберет пару треков, а мы добавим их по очереди, чтобы все успели услышать свою музыку до конца поездки.";
  const intro = "Плейлист на выходные.\nДва дня в пути.\n\nВыбери жанр или напиши свой вариант.";
  initial.pendingApprovals = [question("route", "stream-a", { dialog: { title: "Музыка для поездки" }, text: intro,
    questions: [
      { id: "0", question: first, options: [{ label: "Джаз" }, { label: "Рок" }] },
      { id: "1", question: second, options: [{ label: "Акустика" }] },
      { id: "2", question: "Сделать перерыв?\nЧерез час", options: [{ label: "Да" }, { label: "Нет" }] },
    ] })];
  const errors = await openFixture(page, { fixtureSnapshot: initial, surface: mobile ? "web" : "vscode" });
  if (mobile) await page.locator('[data-mobile-dialogs-tab="chat"]').click();
  const card = page.locator('[data-approvals] .approval-dialog[data-approval-id="route"]');
  assert.equal(await card.locator(".approval-text").innerText(), intro);
  const blocks = card.locator("legend button");
  const a = blocks.first(), b = blocks.last();
  await a.waitFor();
  assert.deepEqual(await blocks.allTextContents(), [first, second]);
  const lines = block => block.locator("span").evaluate(el =>
    Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
  assert.equal(await lines(a), 2);
  assert.equal(await lines(b), 2);
  await card.getByLabel("Рок").check();
  const draft = card.getByPlaceholder("Свой ответ").nth(1);
  await draft.fill("ДДТ");
  assert.equal(await lines(a), 2);
  assert.equal(await lines(b), 2);
  if (mobile) {
    await a.tap();
  } else {
    await a.hover();
    assert.equal(await lines(a), 3);
    await page.mouse.move(1, 1);
    assert.equal(await lines(a), 2);
    await a.hover();
    await page.mouse.down();
    await page.mouse.up();
    await page.mouse.move(1, 1);
  }
  assert.equal(await lines(a), 3);
  assert.equal(await lines(b), 2);
  if (!mobile) {
    const changed = structuredClone(initial);
    changed.version = "neighbor-added";
    changed.pendingApprovals.push(question("neighbor", "stream-a"));
    await applyFixtureSnapshot(page, changed);
    await page.locator('[data-approvals] [data-approval-id="neighbor"]').first().waitFor();
  }
  if (mobile) await b.tap();
  else await b.press("Enter");
  assert.ok(await lines(b) > 2);
  assert.equal(await lines(a), 3);
  if (mobile) await a.tap();
  else await a.click();
  assert.equal(await lines(a), 2);
  assert.ok(await lines(b) > 2);
  assert.equal(await card.getByLabel("Рок").isChecked(), true);
  assert.equal(await draft.inputValue(), "ДДТ");
  assert.equal(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  assert.equal((await bridgeCalls(page, "resolve-approval")).length, 0);
  assert.deepEqual(errors, []);
});

async function classicScrollbarPage(t) {
  // The shared headless browser hides classic scrollbars.
  const { chromium } = await import(process.env.AGENT_HUB_TEST_PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.AGENT_HUB_TEST_PLAYWRIGHT_MODULE).href : "playwright-core");
  const browser = await chromium.launch({
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
    ignoreDefaultArgs: ["--hide-scrollbars"],
  });
  t.after(() => browser.close());
  return browser.newPage({ viewport: { width: 1280, height: 844 } });
}

test("a two-line dialog question fits again after narrowing and restoring the pane", { timeout: 30000 }, async t => {
  const page = await classicScrollbarPage(t);
  const initial = snapshot();
  initial.pendingApprovals = [question("resize", "stream-a", { dialog: { title: "Маршрут" },
    questions: [{ id: "0", question: "Первая строка\n" + "m".repeat(36), options: [{ label: "Да" }] }] })];
  const errors = await openFixture(page, { fixtureSnapshot: initial });
  const pane = page.locator("[data-approvals]");
  const title = pane.locator(".dialog-question-title");
  await title.waitFor();
  // Fit the second line with just two pixels to spare, independent of the font.
  const width = await title.evaluate(async el => {
    await document.fonts.ready;
    return Math.ceil(el.closest("[data-approvals]").getBoundingClientRect().width
      - el.closest("fieldset").clientWidth + el.closest("legend").getBoundingClientRect().width) + 2;
  });
  const resize = size => pane.evaluate(async (el, pixels) => {
    el.style.width = pixels + "px";
    // Let ResizeObserver and the subsequent layout frame settle.
    for (let i = 0; i < 4; i++) await new Promise(resolve => requestAnimationFrame(resolve));
    const text = el.querySelector(".dialog-question-title");
    return { width: text.closest("fieldset").clientWidth, folded: Boolean(text.closest("button")),
      lines: Math.round(text.clientHeight / parseFloat(getComputedStyle(text).lineHeight)) };
  }, size);
  const before = await resize(width);
  assert.equal(before.lines, 2);
  assert.equal(before.folded, false);
  await pane.getByPlaceholder("Свой ответ").fill("Черновик");
  assert.equal((await resize(width - 32)).folded, true);
  assert.deepEqual(await resize(width), before);
  assert.equal(await pane.getByPlaceholder("Свой ответ").inputValue(), "Черновик");
  assert.deepEqual(errors, []);
});

test("dialog hover stays open at the right edge when a scrollbar appears", { timeout: 30000 }, async t => {
  const page = await classicScrollbarPage(t);
  const initial = snapshot();
  initial.pendingApprovals = [question("long", "stream-a", { dialog: { title: "Маршрут" },
    questions: [{ id: "0", question: Array.from({ length: 35 }, (_, i) => "Остановка " + (i + 1)).join("\n"),
      options: [{ label: "Первая" }, { label: "Последняя" }] }] })];
  const errors = await openFixture(page, { fixtureSnapshot: initial });
  const block = page.locator(".dialog-passage");
  await block.waitFor();
  const rect = await block.boundingBox();
  const right = rect.x + rect.width;
  await page.mouse.move(right - 3, rect.y + rect.height / 2);
  const frames = await block.evaluate(async button => {
    const pane = button.closest("[data-approvals]");
    const samples = [];
    for (let i = 0; i < 12; i++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      samples.push({ right: button.getBoundingClientRect().right, expanded: button.getAttribute("aria-expanded"),
        scrollable: pane.scrollHeight > pane.clientHeight });
    }
    return samples;
  });
  for (const frame of frames) assert.deepEqual(frame, { right, expanded: "true", scrollable: true });
  await page.mouse.move(1, 1);
  assert.equal(await block.getAttribute("aria-expanded"), "false");
  assert.deepEqual(errors, []);
});

for (const width of [1280, 390]) test("chat agreement keeps the exact question and delivers point answers at " + width, { timeout: 30000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390 });
  page.setDefaultTimeout(5000);
  const initial = snapshot();
  const body = "Выгружать в CSV только строки, видимые после фильтрации.\nСохранять порядок колонок из отчёта.";
  const request = asyncQuestionFromItem({ type: "agentMessage", id: "proposal", questions: [
    { title: "Как разделять колонки?", options: ["Точка с запятой", "Запятая"] },
    { title: "Согласование: Экспорт отчёта\n" + body, options: ["Согласовать", "Доработать"] },
  ] }, { streamId: "stream-a", threadId: "thread-a", turnId: "turn-a" });
  initial.pendingApprovals = [request];
  const errors = await openFixture(page, { fixtureSnapshot: initial, surface: width === 390 ? "web" : "vscode" });
  if (width === 390) await page.locator('[data-mobile-dialogs-tab="chat"]').click();
  const card = page.locator("[data-approvals] .approval-dialog");
  await card.waitFor();
  assert.equal(await card.locator(".approval-text").innerText(), body);
  assert.equal(await card.locator(":checked").count(), 0);
  assert.equal(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  await card.getByLabel("Точка с запятой").check();
  const other = card.getByPlaceholder("Свой ответ").first();
  await other.fill("Табуляция");
  assert.equal(await card.locator(":checked").count(), 0);
  if (width === 1280) await applyFixtureSnapshot(page, { ...initial, version: "refresh-before-decision" });
  assert.equal(await other.inputValue(), "Табуляция");
  if (width === 390) await card.getByLabel("Запятая").check();
  const decision = width === 390 ? "Согласовать" : "Доработать";
  await card.getByLabel(decision).check();
  assert.equal((await bridgeCalls(page, "resolve-approval")).length, 0);
  await card.getByRole("button", { name: "Отправить решение" }).click();
  await page.waitForFunction(() => window.__agentHubFixture.log.some(entry => entry.action === "resolve-approval"));
  const [submitted] = await bridgeCalls(page, "resolve-approval");
  assert.equal(submitted.params.key, request.key);
  assert.deepEqual(submitted.params.answers, { "0": [width === 390 ? "Запятая" : "Табуляция"], "1": [decision],
    optionIndexes: { 0: width === 390 ? 1 : null, 1: width === 390 ? 0 : 1 } });
  assert.deepEqual(errors, []);
});

test("async question cards retain drafts, follow Stream selection and retry only frozen answers", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(3_000);
  page.setDefaultNavigationTimeout(5_000);
  try {
    const initial = snapshot();
    initial.pendingApprovals = [question("question-a", "stream-a"), question("question-b", "stream-b")];
    const diagnostics = await openFixture(page, { fixtureSnapshot: initial });
    const card = page.locator('[data-approvals] .approval[data-approval-id="question-a"]');
    await card.waitFor({ state: "visible" });
    assert.equal(await card.locator(".approval-kind").textContent(), "Вопрос агента");
    assert.equal(await card.locator('input[type="radio"]:checked').count(), 0);
    assert.equal(await card.locator('[data-decision="once"], [data-decision="session"]').count(), 0);
    await card.locator("[data-approval-other]").fill("Свой профиль");
    const header = card.locator(".question-header");
    await header.press("Enter");
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    assert.equal(await header.locator("strong").innerText(), "Какой профиль использовать?");
    assert.ok((await card.boundingBox()).height < 55);
    await page.evaluate(() => { window.savedQuestionNode = document.querySelector('[data-approval-id="question-a"]'); });
    const changed = structuredClone(initial);
    changed.version = "neighbor-added";
    changed.pendingApprovals.push(question("neighbor", "stream-a"));
    await applyFixtureSnapshot(page, changed);
    await page.locator('[data-approvals] [data-approval-id="neighbor"]').first().waitFor();
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator('.approval[data-approval-id="neighbor"] .question-header').getAttribute("aria-expanded"), "true");
    await header.press("Space");
    assert.equal(await card.locator("[data-approval-other]").inputValue(), "Свой профиль");
    assert.equal(await page.evaluate(() => window.savedQuestionNode === document.querySelector('[data-approval-id="question-a"]')), true);
    assert.equal((await bridgeCalls(page, "resolve-approval")).length, 0);

    await page.locator('[data-stream-task-id="stream-b"]').first().click();
    const other = page.locator('[data-approvals] .approval[data-approval-id="question-b"]');
    await other.waitFor({ state: "visible" });
    assert.equal(await card.count(), 0);
    const frozen = structuredClone(changed);
    frozen.version = "frozen";
    frozen.pendingApprovals[1] = question("question-b", "stream-b", {
      state: "dispatching", answers: { "0": ["Сохранённый ответ"] },
    });
    await applyFixtureSnapshot(page, frozen);
    try {
      await other.getByRole("button", { name: "Повторить отправку" }).waitFor();
    } catch (error) {
      error.message += `; applied DOM ${JSON.stringify(await page.evaluate(() => ({
        selectedTask: document.querySelector("[data-chat-pane]")?.dataset.streamChatTaskId,
        cards: [...document.querySelectorAll("[data-approvals] [data-approval-id]")].map(node => ({
          id: node.dataset.approvalId,
          frozen: Boolean(node.querySelector("fieldset:disabled")),
          submit: node.querySelector("[data-action='approval-submit']")?.textContent,
        })),
        suppliedVersion: window.__agentHubFixture.snapshot.version,
      })))}`;
      throw error;
    }
    assert.equal(await other.locator("[data-approval-other]").inputValue(), "Сохранённый ответ");
    assert.equal(await other.locator("[data-approval-other]").isDisabled(), true);
    assert.equal(await other.locator('[data-decision="decline"]').count(), 0);
    assert.equal((await bridgeCalls(page, "resolve-approval")).length, 0);
    await other.getByRole("button", { name: "Повторить отправку" }).click();
    await page.waitForFunction(() => window.__agentHubFixture.log.some((entry) => entry.action === "resolve-approval"));
    const [request] = await bridgeCalls(page, "resolve-approval");
    assert.equal(request.params.key, "question-b");
    assert.equal(request.params.decision, "submit");
    assert.deepEqual(request.params.answers, { "0": ["Сохранённый ответ"] });
    const terminal = structuredClone(frozen);
    terminal.version = "submitted";
    terminal.pendingApprovals = terminal.pendingApprovals.filter((entry) => entry.key !== "question-b");
    await applyFixtureSnapshot(page, terminal);
    await other.waitFor({ state: "detached" });
    assert.equal(diagnostics.length, 0, diagnostics.join("\n"));
  } finally {
    await context.close();
    await browser.close();
  }
});

test("only a matching submitted receipt closes a question before slow snapshot readback", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  page.setDefaultTimeout(3_000);
  try {
    const digest = "a".repeat(64);
    const key = "question:" + digest;
    const initial = snapshot();
    const previousThread = { ...initial.tasks[0], threadPosition: 1 };
    const head = { ...previousThread, threadId: "thread-a-new", threadPosition: 2, selected: false };
    initial.tasks = [previousThread, head, initial.tasks[1]];
    initial.workspaces[0].streams[0].threads.push({ id: head.threadId });
    initial.pendingApprovals = [
      question(key, "stream-a", { threadId: previousThread.threadId }),
      question("neighbor", "stream-a"),
      { key: "blocking-neighbor", kind: "command", text: "Подтверждение команды", runId: null },
    ];
    await openFixture(page, { fixtureSnapshot: initial });
    const card = page.locator('[data-approvals] .approval[data-approval-id="' + key + '"]');
    const blockingNeighbor = page.locator('[data-approvals] .approval[data-approval-id="blocking-neighbor"]');
    await card.waitFor({ state: "visible" });
    await blockingNeighbor.waitFor({ state: "visible" });
    await page.evaluate(() => {
      const vscode = window.__agentHubVscode;
      const send = vscode.postMessage.bind(vscode);
      window.questionReplies = [];
      window.questionSnapshots = [];
      vscode.postMessage = (message) => {
        if (message.action === "resolve-approval") return window.questionReplies.push(message);
        if (message.action === "snapshot") return window.questionSnapshots.push(message);
        return send(message);
      };
      window.replyToQuestionRequest = (message, result) => window.dispatchEvent(new MessageEvent("message", {
        data: { type: "agenthub:control-result", id: message.id, ok: true, result },
      }));
    });
    const input = card.locator("[data-approval-other]");
    const submit = card.getByRole("button", { name: "Ответить" });
    await input.fill("Мой ответ");
    await submit.click();
    await page.waitForFunction(() => window.questionReplies.length === 1);
    await page.evaluate(() => window.replyToQuestionRequest(window.questionReplies[0], {
      decision: "submitted", clientUserMessageId: "question-answer:" + "b".repeat(64),
    }));
    await page.waitForFunction(() => window.questionSnapshots.length > 0);
    assert.equal(await input.inputValue(), "Мой ответ");
    await page.evaluate(() => {
      const stale = window.__agentHubFixture.snapshot;
      window.questionSnapshots.splice(0).forEach(message => window.replyToQuestionRequest(message, stale));
    });
    await submit.click();
    await page.waitForFunction(() => window.questionReplies.length === 2);
    // While the response is unknown, a duplicate click cannot post again.
    await submit.click();
    assert.equal(await page.evaluate(() => window.questionReplies.length), 2);
    await page.evaluate((clientUserMessageId) => window.replyToQuestionRequest(window.questionReplies[1], {
      decision: "submitted", clientUserMessageId,
    }), "question-answer:" + digest);
    await card.waitFor({ state: "detached" });
    await page.waitForFunction(() => window.questionSnapshots.length > 0);
    const neighbor = page.locator('[data-approvals] .approval[data-approval-id="neighbor"]');
    await neighbor.waitFor();
    assert.equal(await blockingNeighbor.isVisible(), true);
    await page.evaluate(() => {
      const stale = { ...window.__agentHubFixture.snapshot, version: "late-question-snapshot" };
      window.questionSnapshots.splice(0).forEach(message => window.replyToQuestionRequest(message, stale));
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await card.count(), 0);
    await neighbor.waitFor();
    assert.equal(await blockingNeighbor.isVisible(), true);
  } finally { await browser.close(); }
});

test("the last submitted question updates existing indicators and moves its activity card", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  let releaseSnapshot;
  const snapshotGate = new Promise(resolve => { releaseSnapshot = resolve; });
  try {
    const key = "question:" + "c".repeat(64);
    const initial = snapshot();
    initial.settings.interfaceLanguage = { value: "ru", language: "ru", revision: 1 };
    initial.tasks[0].lastAnswerAt = new Date().toISOString();
    const workspace = initial.workspaces[0];
    for (let i = 0; i < 16; i++) {
      const id = "extra-" + i;
      const stream = { id, name: "Extra stream " + i, ordinal: i + 3, threads: [{ id: "thread-" + id }] };
      workspace.streams.push(stream);
      initial.tasks.push({ ...initial.tasks[1], streamId: id, threadId: "thread-" + id, streamName: stream.name,
        streamDisplayName: stream.name, streamOrdinal: stream.ordinal });
    }
    for (let i = 0; i < 36; i++) {
      const id = "workspace-" + (i + 2);
      const stream = { id: id + "-stream", name: "Other stream", ordinal: 1, threads: [{ id: id + "-thread" }] };
      initial.workspaces.push({ id, name: "Workspace " + (i + 2), kind: "user", streams: [stream] });
      initial.tasks.push({ ...initial.tasks[1], workspaceId: id, workspaceName: "Workspace " + (i + 2),
        streamId: stream.id, threadId: stream.threads[0].id });
    }
    initial.pendingApprovals = [question(key, "stream-a", { dialog: { title: "Test dialog" } })];
    const history = {
      streamId: "stream-a", provider: "codex", threadId: "thread-a",
      start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "long-history",
      items: [{ id: "history-turn", completed: true, terminalRevision: 1, messages: [{
        role: "agent", itemId: "history-item", phase: "final", text: "Retained history.\n\n".repeat(300),
      }] }],
    };
    let responses = 0;
    const errors = await openFixture(page, { fixtureSnapshot: initial, fixtureHistory: history, surface: "web", localWeb: true,
      beforeNavigation: () => page.route("**/api/control*", async route => {
        const { action, params } = route.request().postDataJSON();
        if (action === "snapshot" && responses > 0) await snapshotGate;
        if (action === "update-setting" && params.name === "interfaceLanguage") {
          const saved = { value: params.value, language: params.value, revision: 2 };
          initial.settings.interfaceLanguage = saved;
          return route.fulfill({ json: { ok: true, result: {
            ...initial, version: "language-after-dialog", setting: { name: "interfaceLanguage", interfaceLanguage: saved },
          } } });
        }
        if (action !== "resolve-approval") return route.fallback();
        assert.equal(params.key, key);
        responses++;
        await route.fulfill({ json: { ok: true, result: {
          decision: "submitted", clientUserMessageId: "question-answer:" + key.slice("question:".length),
        } } });
      }) });
    const card = page.locator('[data-approvals] .approval-dialog');
    const tab = page.locator('[data-stream-tabs-track] [data-stream-tab-id="stream-a"]');
    const icon = tab.locator(".stream-attention-question");
    const workspaceRow = page.locator('[data-task-list] [data-workspace-id="workspace-1"]');
    const activityCard = page.locator('[data-activity-task-id="stream-a"]');
    await icon.waitFor();
    assert.equal(await workspaceRow.locator(".stream-attention-question").count(), 1);
    await page.locator('[data-activity-stream-list] [data-activity-task-id="stream-a"]').waitFor();
    await page.locator("[data-stream-overflow-toggle]").waitFor();
    await page.getByText("Retained history.", { exact: true }).first().waitFor();
    await card.getByLabel("Второй").check();
    const composer = page.locator("[data-composer-input]");
    await composer.fill("Draft during the question");
    const scrollBefore = await page.evaluate(async () => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(`@keyframes test-stream-clock { from { opacity: .98 } to { opacity: 1 } }
        [data-activity-task-id="stream-a"] > .stream-tab-card { animation: test-stream-clock 20s linear infinite }`);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      const railCard = document.querySelector('[data-activity-task-id="stream-a"]');
      const animation = railCard.getAnimations({ subtree: true }).find(item => item.animationName === "test-stream-clock");
      animation.currentTime = 5000;
      window.questionElements = [document.querySelector('[data-workspace-id="workspace-1"]'),
        document.querySelector('[data-stream-tabs-track] [data-stream-tab-id="stream-a"]'), railCard];
      const chat = document.querySelector("[data-chat-scroll]");
      chat.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      chat.scrollTop = 300;
      const sidebar = document.querySelector("[data-task-list]");
      sidebar.scrollTop = 150;
      const trace = window.AgentHubCommandTrace;
      window.dialogRenderSpans = [];
      trace.bindReporter(async ({ events }) => window.dialogRenderSpans.push(...events));
      const patchTask = window.AgentHub.patchTask;
      window.AgentHub.patchTask = function (id, patch) {
        if (id !== "stream-a" || patch.openQuestion !== false) return patchTask.call(this, id, patch);
        const startedAt = Date.now();
        try { return patchTask.call(this, id, patch); }
        finally { window.questionPatchWindow = { startedAt, finishedAt: Date.now() }; }
      };
      await trace.flush();
      window.dialogRenderSpans.length = 0;
      return { chat: chat.scrollTop, sidebar: sidebar.scrollTop };
    });
    assert.ok(scrollBefore.chat >= 100 && scrollBefore.sidebar >= 100, JSON.stringify(scrollBefore));
    await card.locator('[data-action="approval-submit"]').click();
    await card.waitFor({ state: "detached" });
    await icon.waitFor({ state: "detached" });
    await page.locator('[data-activity-recent-list] [data-activity-task-id="stream-a"]').waitFor();
    assert.equal(await workspaceRow.locator(".stream-attention-question").count(), 0);
    assert.equal(await activityCard.locator(".stream-attention-question").count(), 0);
    const reused = await page.evaluate(() => {
      const [workspace, tab, activity] = window.questionElements;
      const clock = activity.getAnimations({ subtree: true }).find(item => item.animationName === "test-stream-clock");
      return { workspace: workspace.isConnected, tab: tab.isConnected, activity: activity.isConnected, time: clock?.currentTime };
    });
    assert.ok(reused.workspace && reused.tab && reused.activity && reused.time >= 5000, JSON.stringify(reused));
    const renderSpans = await page.evaluate(async () => {
      const trace = window.AgentHubCommandTrace;
      for (let frame = 0; frame < 10; frame++) {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await trace.flush();
        const spans = window.dialogRenderSpans.filter(span => span.stage === "ui-render" && span.outcome === "succeeded");
        if (spans.some(span => span.metadata?.action === "approval-answer-paint")) {
          const paint = spans.find(span => span.metadata.action === "approval-answer-paint");
          for (const action of ["approval-close-form", "approval-indicators"]) {
            if (!spans.some(span => span.metadata.action === action && span.commandId === paint.commandId)) {
              throw new Error("Missing step for the same answer: " + action);
            }
          }
          const { startedAt, finishedAt } = window.questionPatchWindow;
          return spans.filter(span => span.observedAtMs >= startedAt && span.observedAtMs <= finishedAt)
            .map(span => span.metadata.action);
        }
      }
      throw new Error("Missing frame after the answer");
    });
    assert.ok(!renderSpans.includes("chat"), JSON.stringify(renderSpans));
    assert.ok(!renderSpans.includes("task-list"), JSON.stringify(renderSpans));
    assert.equal(responses, 1);
    assert.equal(await composer.inputValue(), "Draft during the question");
    const finalTop = await page.locator("[data-chat-scroll]").evaluate(node => node.scrollTop);
    assert.ok(Math.abs(finalTop - scrollBefore.chat) <= 1, JSON.stringify({ scrollBefore, finalTop }));
    assert.equal(await page.locator("[data-task-list]").evaluate(node => node.scrollTop), scrollBefore.sidebar);

    await page.evaluate(() => { document.documentElement.style.zoom = "1.2"; });
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.locator("[data-interface-language]").evaluate(select => {
      select.value = "de";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForFunction(() => document.documentElement.lang === "de");
    const geometry = await page.evaluate(() => {
      const track = document.querySelector("[data-stream-tabs-track]");
      const groups = [...track.querySelectorAll(".stream-tab-group")];
      const overflow = document.querySelector("[data-stream-tabs-overflow]");
      const visible = groups.filter(group => !group.hidden);
      return { hidden: groups.length - visible.length, count: Number(overflow.querySelector("[data-stream-tabs-overflow-count]").textContent),
        right: visible.at(-1)?.getBoundingClientRect().right ?? 0, trackRight: track.getBoundingClientRect().right };
    });
    assert.ok(geometry.hidden > 0 && geometry.hidden === geometry.count && geometry.right <= geometry.trackRight + 2,
      JSON.stringify(geometry));
    assert.equal(await composer.inputValue(), "Draft during the question");
    assert.deepEqual(errors, []);
  } finally {
    releaseSnapshot();
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await browser.close();
  }
});
