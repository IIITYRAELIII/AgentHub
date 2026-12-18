import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fitTaskHistoryPayload } from "../../src/domain/response-budget.mjs";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { createDesktopTaskHistoryFactory } from "../../src/interfaces/desktop/desktop-task-history.mjs";
import { DesktopTaskService } from "../../src/interfaces/desktop/desktop-task-service.mjs";
import { MiniAppServer } from "../../src/interfaces/web/mini-app-server.mjs";
import { launchBrowser, snapshot } from "./composer-production.fixture.mjs";

const marker = '"hub-result"';
const fileName = "Report (review).txt";
const fileLabel = "Report with a deliberately long file name for the compact results column (review).txt";
const cfeName = "WebsiteIntegration.cfe";
const cfePath = "D:/1C Project/Output/" + cfeName;
const label = index => index === 16 ? fileLabel : index === 15 ? cfeName : "Результат " + index;

function fixtureTurn(index) {
  const threadId = index < 8 ? "thread-retained" : "thread-a";
  const day = index < 12 ? 14 : 15;
  const time = new Date(Date.UTC(2026, 11, day, 12, index)).toISOString();
  const completedAt = new Date(Date.UTC(2026, 11, day, 13, index)).toISOString();
  const destination = index === 16 ? `<./${fileName}:2>`
    : index === 15 ? "<file:///" + cfePath.replaceAll(" ", "%20") + ">"
      : "https://example.com/" + index;
  const file = `[${label(index)}](${destination} ${marker})`;
  const literal = `[Литерал](https://example.com/literal ${marker})`;
  const other = index === 16 ? [
    '[Обычная](https://example.com/ordinary "Hub-result")',
    '[Обычный файл](./Standard.txt "Подсказка файла")',
    '\x60' + literal + '\x60',
    '\\' + literal,
    "!" + literal,
    "~~~text\n" + literal + "\n~~~",
  ] : index === 5 ? [`**[Результат 6](https://example.com/6 ${marker})**`] : [];
  return {
    id: "turn-" + index, provider: "codex", threadId, time, startedAt: time, completedAt,
    completed: true, status: "completed", terminalRevision: 1,
    messages: [
      { itemId: "prompt-" + index, role: "user", text: index === 16 ? literal : "Запрос " + index },
      { itemId: "answer-" + index, role: "agent", phase: "final_answer",
        time, text: index <= 16 && index !== 6 ? [file, ...other].join("\n\n") : "Ответ без результата " + index },
    ],
  };
}

test("chat results page through the Stream, reuse file preview and focus the exact retained message", { timeout: 45_000 }, async t => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "hub-chat-results-")));
  const store = new LocalTaskSyncStore({ filePath: path.join(workspace, "task-sync.json") });
  t.after(() => {
    store.close();
    return rm(workspace, { recursive: true, force: true });
  });
  await writeFile(path.join(workspace, fileName), "first line\nexact source line\nlast line");
  const catalog = snapshot();
  const [head, other] = catalog.tasks;
  Object.assign(head, { projectRoot: workspace, sessionCwd: workspace, threadPosition: 2 });
  const retained = { ...head, threadId: "thread-retained", threadPosition: 1, selected: false };
  catalog.tasks.push(retained);
  catalog.workspaces[0].streams[0].threads.unshift({ id: retained.threadId, provider: retained.provider });
  const turns = Array.from({ length: 24 }, (_, index) => fixtureTurn(index));
  const durableTurns = structuredClone(turns);
  const longPrefix = "Retained paragraph.\n\n".repeat(10_020);
  durableTurns[16].messages[1].text = longPrefix + durableTurns[16].messages[1].text;
  durableTurns[15].answer = longPrefix + durableTurns[15].messages.pop().text;
  await store.load();
  const saveResults = (binding, values = turns) =>
    store.recordHistory(binding, values.filter(turn => turn.threadId === binding.threadId));
  await saveResults(retained);
  await saveResults(head);
  const durableHistory = createDesktopTaskHistoryFactory({
    selection: { activeProvider: () => head.provider, threadId: () => head.threadId, chatId: () => null },
    catalog: { entries: () => [head, retained, other], threadsForStream: id => id === head.streamId ? [retained, head] : [other] },
    historyReader: {
      read: async binding => ({ history: structuredClone(durableTurns.filter(turn => turn.threadId === binding.threadId)) }),
      readTurn: async ({ threadId, turnId }) => durableTurns.find(turn => turn.threadId === threadId && turn.id === turnId),
      readResults: (references, before) => store.chatResultPage(references, before),
    },
    runs: { forTask: () => null },
    historyMerger: { mergeActive() {}, mergeCompleted() {} },
    responseBudget: { fit: fitTaskHistoryPayload },
  });
  let useDurableHistory = false;
  const pageCalls = [];
  const openCalls = [];
  const olderStarted = Promise.withResolvers();
  const allowOlder = Promise.withResolvers();
  const headStarted = Promise.withResolvers();
  const allowHead = Promise.withResolvers();
  const refreshedHeadStarted = Promise.withResolvers();
  const allowRefreshedHead = Promise.withResolvers();
  let holdOlder = false;
  let holdHead = false;
  const taskHistory = async (params) => {
    const binding = params.streamId === other.streamId ? other : head;
    const items = binding === head ? turns : [];
    if (params.resultSources) {
      pageCalls.push({ threadId: params.threadId, streamId: params.streamId, before: params.before });
      if (holdOlder && params.before != null) {
        olderStarted.resolve();
        await allowOlder.promise;
      }
      if (holdHead && binding === head && params.before == null) {
        const refreshed = head.latestFinal?.revision === 2;
        (refreshed ? refreshedHeadStarted : headStarted).resolve();
        await (refreshed ? allowRefreshedHead : allowHead).promise;
      }
      return durableHistory(params);
    }
    const end = Math.min(params.before ?? items.length, items.length);
    const start = Math.max(0, end - Math.min(params.limit ?? 10, 10));
    const focusedItem = params.focusTurnId ? items.find(turn => turn.id === params.focusTurnId) : null;
    const pageItems = items.slice(start, end);
    return { provider: binding.provider, threadId: binding.threadId, streamId: binding.streamId,
      items: pageItems, ...(focusedItem ? { focusedItem } : {}),
      start, end, total: items.length, messageTotal: items.length * 2, nextBefore: start || null,
      version: `${binding.streamId}:${start}-${end}` };
  };
  const findTurn = ({ threadId, turnId }) => turns.find(turn => turn.threadId === threadId && turn.id === turnId);
  const service = new DesktopTaskService({
    catalog: () => catalog.tasks, refreshCatalog: async () => catalog.tasks,
    currentThread: id => id === head.streamId ? head : other,
    threadsForStream: id => id === head.streamId ? [retained, head] : [other],
    activateBinding: async () => ({ changed: true }), snapshot: async () => catalog,
    commandTaskTarget: value => value, samePath: (left, right) => left === right, chatId: () => null,
    readTurn: async identity => {
      const turn = findTurn(identity);
      return turn && { taskThreadId: turn.threadId, projectRoot: workspace, body: turn.messages[1].text,
        status: turn.status, completedAt: turn.completedAt, terminalRevision: 1 };
    },
    searchMessage: async identity => {
      const message = findTurn(identity)?.messages.find(item => item.itemId === identity.itemId);
      return message && { ...message, ...identity, turnThreadId: identity.threadId, occurredAt: message.time,
        attachmentNames: [] };
    },
    dispatchCommand: (_kind, params) => service.select(params),
    taskHistory,
  });
  const secret = "q".repeat(43);
  const server = new MiniAppServer({
    host: "127.0.0.1", port: 0, localAccessSecret: secret, workspaceFileRoots: [workspace],
    journalDatabase: { subscribe: () => () => {} },
    health: { snapshot: () => ({ live: true, ready: true, status: "ready" }) },
    controlHandler: async ({ action, params }) => {
      if (action === "snapshot") return catalog;
      if (action === "runtime-health") return { ok: true, ready: true };
      if (action === "task-history") {
        assert.equal(params.resultSource, undefined, "A results page must not read message-body chunks");
        if (useDurableHistory && params.streamId === head.streamId && !params.resultSources) return durableHistory(params);
        return taskHistory(params);
      }
      if (action === "open-task") return service.openTask(params);
      if (action === "select-task") return service.select(params);
      if (action === "open-turn") {
        openCalls.push(params);
        return service.openTurn(params);
      }
      return {};
    },
  });
  const { url } = await server.start();
  t.after(() => {
    allowOlder.resolve();
    allowHead.resolve();
    allowRefreshedHead.resolve();
    return server.close();
  });
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const openChat = async (viewport, theme) => {
    const context = await browser.newContext({
      viewport, timezoneId: "UTC", isMobile: viewport.width < 600, hasTouch: viewport.width < 600,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
    assert.equal((await context.request.post(url + "api/local-session", {
      headers: { Authorization: "local " + secret }, data: {},
    })).status(), 200);
    await page.goto(url + "#/chat/stream/stream-a");
    await page.locator('[data-chat-log] [data-item-id="answer-16"]').waitFor();
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    return { context, page, errors };
  };
  const names = (start, end) => Array.from({ length: end - start }, (_, index) => label(start + index));
  const results = page => page.getByRole("region", { name: "Результаты", exact: true });
  const links = page => results(page).locator("[data-chat-result] a[data-hub-result]");
  const headings = page => results(page).locator(".chat-results-day");
  const checkPanelTop = async page => {
    const top = await results(page).evaluate(panel => {
      const header = panel.ownerDocument.querySelector("[data-stream-chat-header]");
      const style = getComputedStyle(panel);
      return {
        corners: [style.borderTopLeftRadius, style.borderTopRightRadius],
        border: style.borderTopWidth,
        gap: panel.getBoundingClientRect().top - header.getBoundingClientRect().bottom,
      };
    });
    assert.deepEqual(top.corners, ["0px", "0px"]);
    assert.equal(top.border, "0px");
    assert.ok(Math.abs(top.gap) < 2);
  };
  const checkPanelBottom = async (page, panel) => {
    const button = await page.getByRole("button", { name: "Свернуть", exact: true }).boundingBox();
    const gap = button.y - panel.y - panel.height;
    assert.ok(Math.abs(gap) < 0.05, `Gap above collapse button: ${gap} CSS px`);
    assert.ok(Math.abs(panel.x + panel.width / 2 - button.x - button.width / 2) < 2);
    return button;
  };
  const count = (page, expected) => page.waitForFunction(expected => (
    document.querySelectorAll("[data-chat-result]").length === expected
  ), expected);
  const reopenResults = async (page, expected) => {
    const priorCalls = pageCalls.length;
    const retained = await page.getByRole("button", { name: "Результаты", exact: true }).evaluate(async toggle => {
      const started = performance.now();
      toggle.click();
      const panel = document.getElementById(toggle.getAttribute("aria-controls"));
      const firstFrame = {
        links: [...panel.querySelectorAll("[data-hub-result]")].map(link => link.textContent),
        loading: panel.querySelector("[data-chat-results-status]").textContent.includes("Загрузка"),
      };
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { ...firstFrame, elapsedMs: performance.now() - started };
    });
    assert.deepEqual(retained.links, expected);
    assert.equal(retained.loading, false);
    assert.equal(pageCalls.length, priorCalls);
    t.diagnostic(`Cached results visible on click with 0 requests, observed after ${retained.elapsedMs.toFixed(1)} ms`);
  };
  const checkResultToggleTint = async page => {
    const alpha = await page.locator("[data-chat-results-toggle]").evaluate(toggle => {
      const context = document.createElement("canvas").getContext("2d");
      context.fillStyle = getComputedStyle(toggle, "::before").backgroundColor;
      context.fillRect(0, 0, 1, 1);
      return context.getImageData(0, 0, 1, 1).data[3];
    });
    assert.ok(alpha > 0 && alpha < 255);
  };

  await t.test("collapsed Results button touches the light chat header", async () => {
    const measurements = [];
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const { page, context, errors } = await openChat(viewport, "nexus-sky");
      try {
        const toggle = page.getByRole("button", { name: "Результаты", exact: true });
        for (const zoom of [1, 0.9]) {
          await page.evaluate(zoom => { document.documentElement.style.zoom = zoom; }, zoom);
          const bounds = await toggle.evaluate(button => {
            const header = button.ownerDocument.querySelector("[data-stream-chat-header]");
            const { right, bottom } = header.getBoundingClientRect();
            const rect = button.getBoundingClientRect();
            return { gap: rect.top - bottom, insetRight: right - rect.right, x: rect.x, bottom };
          });
          measurements.push({ width: viewport.width, zoom, gap: bounds.gap, insetRight: bounds.insetRight });
          if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) {
            const x = Math.max(0, Math.floor(bounds.x) - 56);
            const clip = { x, y: Math.floor(bounds.bottom) - 34,
              width: Math.min(viewport.width - x, 230), height: 67 };
            await page.screenshot({ clip, path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR,
              `collapsed-${viewport.width}-${Math.round(zoom * 100)}.png`) });
          }
        }
        await checkResultToggleTint(page);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
    t.diagnostic(JSON.stringify(measurements));
    for (const { width, zoom, gap, insetRight } of measurements) {
      assert.ok(Math.abs(gap) < 0.05, `Gap below header at ${width}px, zoom ${zoom}: ${gap} CSS px`);
      assert.ok(insetRight >= 0 && insetRight < 20);
    }
  });

  await t.test("wide chat, file parity, pagination and exact retained focus", async () => {
    const { page, context, errors } = await openChat({ width: 1440, height: 900 }, "nexus-sky");
    try {
      await checkResultToggleTint(page);
      const source = page.locator('[data-chat-log] [data-item-id="answer-16"]');
      const inChat = source.getByRole("link", { name: fileLabel });
      const expectedPath = path.join(workspace, fileName).replaceAll("\\", "/");
      const cfeInChat = page.locator("[data-chat-log]").getByRole("link", { name: cfeName, exact: true });
      const scroll = page.locator("[data-chat-scroll]");
      const closed = await scroll.boundingBox();
      const toggle = page.getByRole("button", { name: "Результаты", exact: true });
      const toggleBounds = await toggle.boundingBox();
      assert.ok(closed.x + closed.width - toggleBounds.x - toggleBounds.width < 20);
      assert.equal(await inChat.locator("strong").textContent(), fileLabel);
      assert.equal(await inChat.getAttribute("title"), expectedPath);
      assert.equal(await cfeInChat.getAttribute("title"), cfePath);
      const ordinary = source.getByRole("link", { name: "Обычная", exact: true });
      assert.equal(await ordinary.locator("strong").count(), 0);
      assert.equal(await ordinary.getAttribute("title"), "Hub-result");
      assert.equal(await source.getByRole("link", { name: "Обычный файл", exact: true }).getAttribute("title"), "Подсказка файла");
      assert.deepEqual(pageCalls, []);
      assert.equal(await page.locator('[data-chat-log] [data-item-id="answer-3"]').count(), 0);
      await toggle.click();
      await count(page, 7);
      await checkPanelTop(page);
      assert.deepEqual(await links(page).allTextContents(), names(10, 17));
      assert.deepEqual(await headings(page).allTextContents(), ["14.12.2026", "15.12.2026"]);
      assert.equal(await headings(page).first().evaluate(node => getComputedStyle(node).textAlign), "center");
      assert.equal(await headings(page).nth(1).evaluate(node => node.nextElementSibling.querySelector("strong").textContent), label(12));
      assert.deepEqual(pageCalls.map(call => call.before), [undefined]);
      assert.ok(pageCalls.every(call => call.threadId === head.threadId && call.streamId === head.streamId));
      const opened = await scroll.boundingBox();
      const panel = await results(page).boundingBox();
      assert.ok(panel.x >= opened.x + opened.width && closed.width > opened.width);
      assert.ok(panel.width <= 18 * 16);
      await checkPanelBottom(page, panel);
      const listed = results(page).getByRole("link", { name: fileLabel, exact: true });
      const geometry = await listed.evaluate(link => ({
        truncated: link.scrollWidth > link.clientWidth && getComputedStyle(link).textOverflow === "ellipsis",
        timestamp: link.previousElementSibling.textContent,
      }));
      assert.deepEqual(geometry, { truncated: true, timestamp: "12:16" });
      await listed.hover();
      assert.equal(await listed.getAttribute("title"), expectedPath);
      assert.equal(await results(page).getByRole("link", { name: cfeName, exact: true }).getAttribute("title"), cfePath);
      assert.equal(await listed.getAttribute("data-agent-hub-local-link"), await inChat.getAttribute("data-agent-hub-local-link"));
      if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) {
        await page.screenshot({ path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "desktop.png") });
        await page.locator("[data-chat-results]").screenshot({
          path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "panel.png"),
        });
      }
      for (const link of [listed, inChat]) {
        const response = page.waitForResponse(response => new URL(response.url()).pathname === "/api/workspace-file");
        await link.click();
        const preview = await response;
        assert.equal(preview.status(), 200);
        assert.equal(new URL(preview.url()).searchParams.get("path"), expectedPath);
        const highlight = page.locator("[data-attachment-viewer-document] mark");
        await highlight.waitFor();
        assert.equal(await highlight.textContent(), "exact source line");
        await page.locator("[data-attachment-viewer-close]").first().click();
      }
      const more = results(page).getByRole("button", { name: "Ещё...", exact: true });
      assert.ok(await more.evaluate(button => button === button.parentElement.firstElementChild));
      holdOlder = true;
      await more.click();
      await olderStarted.promise;
      assert.equal(await more.isDisabled(), true);
      await more.evaluate(button => button.click());
      assert.equal(pageCalls.filter(call => typeof call.before === "string").length, 1);
      allowOlder.resolve();
      await count(page, 14);
      assert.deepEqual(await links(page).allTextContents(), names(3, 17));
      assert.deepEqual(await headings(page).allTextContents(), ["14.12.2026", "15.12.2026"]);
      await more.click();
      await count(page, 17);
      assert.equal(await more.isVisible(), false);
      assert.deepEqual(await links(page).allTextContents(), names(0, 17));
      const neighboringResults = results(page).locator("[data-chat-result-source]");
      assert.equal(await neighboringResults.nth(5).getAttribute("href"), await neighboringResults.nth(6).getAttribute("href"));
      assert.equal(pageCalls.length, 3);
      await page.getByRole("button", { name: "Свернуть", exact: true }).click();
      await reopenResults(page, names(0, 17));
      const old = results(page).locator("[data-chat-result]").nth(3).locator("[data-chat-result-source]");
      assert.equal(await old.locator("time").getAttribute("datetime"), turns[3].time);
      await old.click();
      const focused = page.locator('[data-chat-log] [data-item-id="answer-3"]:focus');
      await focused.waitFor();
      assert.match(new URL(page.url()).hash, /thread-retained\/turn\/thread-retained\/turn-3\/message\/agent\/answer-3$/u);
      assert.deepEqual(openCalls.map(({ taskThreadId, turnId, itemId }) => ({ taskThreadId, turnId, itemId })), [
        { taskThreadId: "thread-retained", turnId: "turn-3", itemId: "answer-3" },
      ]);
      assert.equal(await results(page).isVisible(), false);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  await t.test("narrow chat, collapse, and changing Stream", async () => {
    const { page, context, errors } = await openChat({ width: 390, height: 844 }, "graphite");
    const source = turns[16].messages[1];
    const savedText = source.text;
    const savedCatalogVersion = catalog.version;
    try {
      const beforeOpen = pageCalls.length;
      await page.getByRole("button", { name: "Результаты", exact: true }).click();
      await count(page, 7);
      await checkPanelTop(page);
      assert.deepEqual(await links(page).allTextContents(), names(10, 17));
      assert.equal(pageCalls.length, beforeOpen + 1);
      const panel = await results(page).boundingBox();
      const scroll = await page.locator("[data-chat-scroll]").boundingBox();
      assert.ok(panel.y + panel.height <= scroll.y && panel.x + panel.width <= 390);
      const collapseBounds = await checkPanelBottom(page, panel);
      assert.ok(collapseBounds.y + collapseBounds.height <= scroll.y);
      if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) {
        await page.screenshot({ path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "narrow.png") });
      }
      await page.getByRole("button", { name: "Свернуть", exact: true }).click();
      assert.equal(await results(page).isVisible(), false);
      await checkResultToggleTint(page);
      if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) {
        await page.screenshot({ path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "narrow-collapsed.png") });
      }
      holdHead = true;
      await reopenResults(page, names(10, 17));

      const finalIdentity = { provider: head.provider, threadId: head.threadId,
        turnId: turns[16].id, completedAt: turns[16].completedAt };
      head.latestFinal = { ...finalIdentity, revision: 1 };
      catalog.version = "fixture-final-1";
      await page.locator("[data-provider-connection-retry]").evaluate(button => button.click());
      await headStarted.promise;
      await page.getByRole("button", { name: "Свернуть", exact: true }).click();
      const loadingCalls = pageCalls.length;
      await page.getByRole("button", { name: "Результаты", exact: true }).click();
      await results(page).getByText("Загрузка результатов…").waitFor();
      assert.equal(pageCalls.length, loadingCalls);
      allowHead.resolve();
      await count(page, 7);

      source.text = "This revision has no result.";
      await saveResults(head);
      head.latestFinal = { ...finalIdentity, revision: 2 };
      catalog.version = "fixture-final-2";
      await page.locator("[data-provider-connection-retry]").evaluate(button => button.click());
      await refreshedHeadStarted.promise;
      assert.equal(await links(page).count(), 0);
      await page.evaluate(() => window.AgentHub.selectTask("stream-b"));
      await page.getByRole("button", { name: "Результаты", exact: true }).click();
      await results(page).getByText("Результатов пока нет.").waitFor();
      allowRefreshedHead.resolve();
      assert.equal(await links(page).count(), 0);
      assert.equal(pageCalls.at(-1).streamId, "stream-b");
      await page.getByRole("button", { name: "Свернуть", exact: true }).click();
      await reopenResults(page, []);
      holdHead = false;
      await page.evaluate(() => window.AgentHub.selectTask("stream-a"));
      await page.getByRole("button", { name: "Результаты", exact: true }).click();
      await count(page, 7);
      assert.deepEqual(await links(page).allTextContents(), names(9, 16));
      assert.deepEqual(errors, []);
    } finally {
      source.text = savedText;
      await saveResults(head);
      delete head.latestFinal;
      catalog.version = savedCatalogVersion;
      await context.close();
    }
  });

  await t.test("a revised answer in a retained Thread invalidates the Stream result cache", async () => {
    const oldTurn = turns[7];
    const oldLink = oldTurn.messages[1];
    const savedText = oldLink.text;
    const savedCatalogVersion = catalog.version;
    retained.lastAnswerAt = oldTurn.completedAt;
    retained.chatResultRevision = store.chatResultRevision(retained);
    retained.latestFinal = { provider: retained.provider, threadId: retained.threadId,
      turnId: oldTurn.id, revision: 1, completedAt: oldTurn.completedAt };
    const { page, context } = await openChat({ width: 1440, height: 900 }, "nexus-sky");
    try {
      await page.getByRole("button", { name: "Результаты", exact: true }).click();
      await count(page, 7);
      const more = results(page).getByRole("button", { name: "Ещё...", exact: true });
      await more.click();
      await count(page, 14);
      assert.deepEqual(await links(page).allTextContents(), names(3, 17));
      await page.getByRole("button", { name: "Свернуть", exact: true }).click();

      const revisedLabel = "Обновлённый архивный результат";
      oldLink.text = `[${revisedLabel}](https://example.com/revised ${marker})`;
      await saveResults(retained);
      retained.chatResultRevision = store.chatResultRevision(retained);
      catalog.version = "retained-answer-revision-2";
      await page.evaluate(version => new Promise(resolve => {
        const setTasks = window.AgentHub.setTasks;
        window.AgentHub.setTasks = function (tasks, context) {
          const value = setTasks.call(this, tasks, context);
          if (context?.snapshotVersion === version) {
            window.AgentHub.setTasks = setTasks;
            resolve();
          }
          return value;
        };
        document.querySelector("[data-provider-connection-retry]").click();
      }), catalog.version);

      await page.getByRole("button", { name: "Результаты", exact: true }).click();
      await count(page, 7);
      await more.click();
      await count(page, 14);
      assert.deepEqual(await links(page).allTextContents(), names(3, 17).map(name => name === label(7) ? revisedLabel : name));
    } finally {
      oldLink.text = savedText;
      await saveResults(retained);
      oldTurn.terminalRevision = 1;
      delete retained.lastAnswerAt;
      delete retained.latestFinal;
      delete retained.chatResultRevision;
      catalog.version = savedCatalogVersion;
      await context.close();
    }
  });

  await t.test("results after the history text limit keep their order and original message IDs", async () => {
    useDurableHistory = true;
    await saveResults(head, durableTurns);
    const ordinary = await durableHistory({ ...head, limit: 10 });
    const ordinarySource = ordinary.items.find(turn => turn.id === "turn-16").messages.find(item => item.itemId === "answer-16");
    assert.equal(ordinarySource.text.length, 200_000);
    assert.equal(ordinarySource.text.includes(marker), false);
    assert.equal(ordinarySource.resultText, undefined);
    const { page, context, errors } = await openChat({ width: 1440, height: 900 }, "nexus-sky");
    try {
      await page.evaluate(() => {
        const create = document.createElement.bind(document);
        const performanceSample = { paragraphs: 0, start: performance.now() };
        document.createElement = (tag, ...options) => {
          if (tag === "p") performanceSample.paragraphs++;
          return create(tag, ...options);
        };
        window.readResultSample = () => {
          document.createElement = create;
          return { paragraphs: performanceSample.paragraphs, elapsedMs: performance.now() - performanceSample.start };
        };
      });
      await page.getByRole("button", { name: "Результаты", exact: true }).click();
      await count(page, 7);
      const sample = await page.evaluate(() => window.readResultSample());
      t.diagnostic(`Long results rendered in ${sample.elapsedMs.toFixed(0)} ms, with ${sample.paragraphs} paragraph elements created`);
      assert.ok(sample.paragraphs < 1_000, "A results read must not build the body of each long message");
      assert.deepEqual(await links(page).allTextContents(), names(10, 17));
      const sourceLinks = results(page).locator("[data-chat-result-source]");
      assert.match(await sourceLinks.nth(5).getAttribute("href"), /\/turn-15\/message\/agent\/turn-15%3Aanswer$/u);
      assert.match(await sourceLinks.nth(6).getAttribute("href"), /\/turn-16\/message\/agent\/answer-16$/u);
      await results(page).getByRole("button", { name: "Ещё...", exact: true }).click();
      await count(page, 14);
      assert.deepEqual(await links(page).allTextContents(), names(3, 17));
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
});
