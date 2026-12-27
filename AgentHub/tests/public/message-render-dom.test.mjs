import { launchTestChromium } from "../../src/infrastructure/process/test-chromium.mjs";
import assert from "node:assert/strict";
import { mkdir, readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { readCodexTracePageInWorker } from "../../src/providers/codex/codex-rollout-activity-worker-client.mjs";
import path from "node:path";
import test from "node:test";
import { codexAssistantResponseProjection } from "../../src/domain/codex-response-annotation.mjs";
import { claudeTranscriptHistory } from "../../src/application/task-history.mjs";
import { PreTurnInstructionStore } from "../../src/infrastructure/persistence/pre-turn-instruction-store.mjs";
import { fileURLToPath } from "node:url";
import { codexTraceEntry, parseCodexRolloutActivity } from "../../src/providers/codex/codex-rollout-activity.mjs";
import { codexRolloutHistory } from "../../src/interfaces/telegram/task-view-controller.mjs";
import { row, message, start, turnId } from "../providers/codex/codex-rollout-answer.fixture.mjs";
import { clientPerformanceTraceSpans } from "../../src/application/client-performance-trace.mjs";
import { applyFixtureSnapshot, openFixture, snapshot } from "./composer-production.fixture.mjs";

const WEB_APP_ROOT = new URL("../../assets/web-app/", import.meta.url);
const TEST_THEME_CATALOG = JSON.stringify([{
  id: "orbit",
  name: "Orbit",
  color: "#080b11",
  aliases: [],
  assets: {},
  backgrounds: [{ id: "none", name: "Нет", assetUrl: "", preload: false }],
}]);

let browser;

function isUnservedRuntimeProbe(message) {
  const url = message.location().url;
  if (message.type() !== "error" || !message.text().includes("404 (Not Found)") || !URL.canParse(url)) return false;
  const { origin, pathname } = new URL(url);
  // These routed DOM fixtures supply assets and message data, with no health or SSE service.
  return origin === "http://127.0.0.1" && (pathname === "/health" || pathname === "/events");
}

function webAssetContentType(pathname) {
  if (/\.css$/u.test(pathname)) return "text/css; charset=utf-8";
  if (/\.(?:js|mjs)$/u.test(pathname)) return "text/javascript; charset=utf-8";
  if (/\.png$/u.test(pathname)) return "image/png";
  return "application/octet-stream";
}

async function openWebApp(page) {
  await page.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.hostname !== "127.0.0.1") {
      await route.abort();
      return;
    }
    if (requestUrl.pathname === "/") {
      const source = await readFile(new URL("index.html", WEB_APP_ROOT), "utf8");
      const body = source
        .replace(/\s*<script src="https:\/\/telegram\.org\/[^>]+><\/script>/u, "")
        .replace(/\s*<script src="\/browser-device-auth\.js" defer><\/script>/u, "")
        .replace(/\s*<script src="\/hub-client\.js" defer><\/script>/u, "")
        .replace("</head>", `<script type="application/json" data-theme-catalog>${TEST_THEME_CATALOG}</script></head>`);
      await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body });
      return;
    }
    if (requestUrl.pathname === "/health") {
      await route.fulfill({ status: 200, json: { ready: true } });
      return;
    }
    if (requestUrl.pathname === "/work-log.css") {
      await route.fulfill({
        status: 200,
        contentType: "text/css; charset=utf-8",
        body: await readFile(new URL("../../work-log.css", import.meta.url)),
      });
      return;
    }
    const relative = decodeURIComponent(requestUrl.pathname).replace(/^\/+/, "");
    if (!relative || relative.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
      await route.fulfill({ status: 404, body: "Not found" });
      return;
    }
    try {
      await route.fulfill({
        status: 200,
        contentType: webAssetContentType(relative),
        body: await readFile(new URL(relative, WEB_APP_ROOT)),
      });
    } catch {
      await route.fulfill({ status: 404, body: "Not found" });
    }
  });
  await page.goto("http://127.0.0.1/", { waitUntil: "load" });
  await page.waitForFunction(() => typeof window.AgentHub === "object");
}

async function seedMessages(page, messages, taskPatch = {}) {
  await page.evaluate(({ values, taskPatch }) => {
    window.AgentHub.setWorkspaces([{ id: "workspace-1", name: "Agent HUB", title: "Agent HUB" }]);
    window.AgentHub.setTasks([{
      id: "task-1",
      threadId: "thread-1",
      workspaceId: "workspace-1",
      workspaceName: "Agent HUB",
      streamId: "stream-1",
      streamName: "Chat",
      streamOrdinal: 1,
      title: "Chat",
      provider: "codex",
      agentLabel: "Codex",
      modelLabel: "Sol",
      status: "ready",
      statusLabel: "Готов",
      unread: false,
      running: false,
      selected: true,
      ...taskPatch,
    }]);
    window.AgentHub.setMessages("task-1", values);
  }, { values: messages, taskPatch });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

test.before(async () => {
  const { chromium } = await import("playwright");
  browser = await launchTestChromium(chromium, { headless: true });
});

test.after(async () => {
  await browser?.close();
});

async function textCaret(paragraph, offset) {
  return paragraph.evaluate((node, offset) => {
    const range = document.createRange();
    range.setStart(node.firstChild, offset);
    range.collapse(true);
    const rect = range.getBoundingClientRect();
    return { x: rect.left, y: (rect.top + rect.bottom) / 2 };
  }, offset);
}

async function dragTextSelection(page, paragraph, { start = 7, end = 18, backward = false, endParagraph = paragraph } = {}) {
  await paragraph.scrollIntoViewIfNeeded();
  const [left, right] = await Promise.all([textCaret(paragraph, start), textCaret(endParagraph, end)]);
  const [anchor, focus] = backward ? [right, left] : [left, right];
  await page.mouse.move(anchor.x, anchor.y);
  await page.mouse.down();
  await page.mouse.move(focus.x, focus.y, { steps: 6 });
  await page.mouse.up();
}

async function browserSelection(page) {
  return page.evaluate(() => {
    const selection = getSelection();
    const boundary = (node, offset) => {
      const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
      const surface = element.closest(".msg-body, .turn-trace-reasoning");
      return {
        node: node.nodeName, offset,
        item: surface?.dataset.traceGroupId || surface?.closest("[data-item-id]")?.dataset.itemId || null,
      };
    };
    return {
      text: selection.toString(),
      anchor: selection.anchorNode ? boundary(selection.anchorNode, selection.anchorOffset) : null,
      focus: selection.focusNode ? boundary(selection.focusNode, selection.focusOffset) : null,
    };
  });
}

test("mouse selection in an OpenCode intermediate answer survives live timeline updates", async (t) => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  try {
    await openWebApp(page);
    const turn = { provider: "opencode", threadId: "thread-1", turnId: "turn-1" };
    const user = { ...turn, id: "prompt", itemId: "prompt", role: "user", text: "Prompt" };
    await seedMessages(page, [user], { provider: "opencode", agentLabel: "OpenCode" });
    const selected = { id: "partial_answer:part-1:0", sourceItemId: "part-1", phase: "partial_answer",
      reasoning: "Before exact range after.", activities: [] };
    const live = { ...turn, itemId: "answer", author: "OpenCode", activityGroups: [selected] };
    const body = page.locator('[data-live-trace] [data-trace-group-id="partial_answer:part-1:0"] p');
    const applyLive = (value) => page.evaluate(value => window.AgentHub.setLive("task-1", value), value);
    await applyLive(live);
    await dragTextSelection(page, body, { backward: true });
    const expected = {
      text: "exact range",
      anchor: { node: "#text", offset: 18, item: selected.id },
      focus: { node: "#text", offset: 7, item: selected.id },
    };
    assert.deepEqual(await browserSelection(page), expected);
    const later = { id: "partial_answer:part-2:0", sourceItemId: "part-2", phase: "partial_answer",
      reasoning: "Later intermediate text.", activities: [] };
    await applyLive({ ...live, activityGroups: [selected, later] });
    await page.getByText("Later intermediate text.", { exact: true }).waitFor();
    const afterAppend = await browserSelection(page);
    t.diagnostic(`Intermediate answer after live update: ${JSON.stringify(afterAppend)}`);
    assert.deepEqual(afterAppend, expected, "selection after adding a later timeline item");
    const commentary = { ...selected, id: "commentary:part-1:0", phase: "commentary" };
    const service = { ...turn, id: "steer", itemId: "steer", role: "user", turnUserSlot: "steer",
      kind: "interstream", text: "Service follow-up below." };
    await applyLive({ ...live, activityGroups: [commentary, later] });
    await page.evaluate(rows => window.AgentHub.setMessagesPreservingScroll("task-1", rows), [user, service]);
    await page.getByText("Service follow-up below.", { exact: true }).waitFor();
    assert.deepEqual(await browserSelection(page), {
      text: expected.text, anchor: { ...expected.anchor, item: commentary.id },
      focus: { ...expected.focus, item: commentary.id },
    });
    await page.evaluate(({ turn, user, service, commentary }) => {
      const app = window.AgentHub;
      app.preserveChatSelection(() => {
        app.setLive("task-1", null);
        app.setMessagesPreservingScroll("task-1", [user, service, {
          ...turn, id: "final", itemId: "answer", role: "agent", terminalRevision: 1,
          text: "Durable final below.", activityGroups: [commentary],
        }]);
      });
    }, { turn, user, service, commentary });
    const retained = page.locator(`[data-chat-log] [data-trace-group-id="${commentary.id}"] p`);
    await retained.waitFor();
    assert.deepEqual(await browserSelection(page), {
      text: expected.text, anchor: { ...expected.anchor, item: commentary.id },
      focus: { ...expected.focus, item: commentary.id },
    }, "completed turn keeps the selected intermediate source visible");
    await retained.click();
    assert.equal((await browserSelection(page)).text, "", "an ordinary click clears the selection");
  } finally {
    await page.close();
  }
});

test("mouse selection in a completed OpenCode answer survives history refresh and new messages", async (t) => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  try {
    await openWebApp(page);
    const turn = { provider: "opencode", threadId: "thread-1", turnId: "old-turn" };
    const answer = { ...turn, id: "completed", itemId: "native-final", role: "agent",
      terminalRevision: 1, text: "Before exact range after." };
    await seedMessages(page, [answer], { provider: "opencode", agentLabel: "OpenCode" });
    const body = page.locator('[data-message-id="completed"] .msg-body p');
    await dragTextSelection(page, body);
    const expected = {
      text: "exact range",
      anchor: { node: "#text", offset: 7, item: "native-final" },
      focus: { node: "#text", offset: 18, item: "native-final" },
    };
    assert.deepEqual(await browserSelection(page), expected);
    const originalRange = await page.evaluateHandle(() => getSelection().getRangeAt(0));
    const next = { ...turn, id: "next", turnId: "next-turn", itemId: "next", role: "user", text: "Next prompt" };
    const refresh = (messages) => page.evaluate(
      messages => window.AgentHub.setMessagesPreservingScroll("task-1", messages), messages,
    );
    await refresh([answer, next]);
    await page.getByText("Next prompt", { exact: true }).waitFor();
    assert.deepEqual(await browserSelection(page), expected, "plain append keeps both endpoints");
    assert.equal(await originalRange.evaluate(range => getSelection().getRangeAt(0) === range), true);
    await originalRange.dispose();
    await refresh([{ ...answer, activityGroups: [{ id: "tool-result", reasoning: "Retained details" }] }, next]);
    const afterRefresh = await browserSelection(page);
    t.diagnostic(`Completed answer after history replacement: ${JSON.stringify(afterRefresh)}`);
    assert.deepEqual(afterRefresh, expected, "history hydration replaces the card around the same body");
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
    await page.keyboard.press("Control+C");
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expected.text);
    const point = await textCaret(body, 11);
    await page.mouse.click(point.x, point.y, { button: "right" });
    await page.locator('[data-annotation-context-menu] [data-action="annotate-selection"]').click();
    await page.getByText(expected.text, { exact: true }).waitFor();
    await dragTextSelection(page, body);
    await refresh([{ ...answer, text: "Other! exact range after." }, next]);
    assert.equal((await browserSelection(page)).text, "", "a rewritten original body does not inherit the range");
    await dragTextSelection(page, body);
    await refresh([{ ...answer, itemId: "foreign", text: "Other! exact range after." }, next]);
    assert.equal((await browserSelection(page)).text, "", "the same text in another native item does not inherit the range");
  } finally {
    await page.close();
  }
});

test("mouse selection in the last line does not grow into newly inserted history rows", async (t) => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  try {
    await openWebApp(page);
    const turn = { provider: "opencode", threadId: "thread-1", turnId: "old-turn" };
    const answer = { ...turn, id: "completed", itemId: "native-final", role: "agent",
      traceOnly: true, terminalRevision: 1, text: "Before exact range" };
    const tail = { ...turn, id: "tail", itemId: "tail-marker", turnId: "marker", role: "system",
      kind: "maintenance", text: "Tail marker" };
    await seedMessages(page, [answer, tail], { provider: "opencode", agentLabel: "OpenCode" });
    const paragraph = (id) => page.locator(`[data-message-id="${id}"] .msg-body p`);
    await dragTextSelection(page, paragraph("completed"), { end: 0, endParagraph: paragraph("tail") });
    assert.deepEqual(await browserSelection(page), {
      text: "exact range\n\n",
      anchor: { node: "#text", offset: 7, item: "native-final" },
      focus: { node: "P", offset: 0, item: "tail-marker" },
    });
    assert.equal(await page.evaluate(() => getSelection().getRangeAt(0).toString()), "exact range");
    const next = { ...turn, id: "next", turnId: "next-turn", itemId: "next", role: "user", text: "Next prompt" };
    const later = { ...next, id: "later", itemId: "later", role: "agent", text: "Later response" };
    await page.evaluate(messages => window.AgentHub.setMessagesPreservingScroll("task-1", messages),
      [answer, next, later, tail]);
    await page.getByText("Later response", { exact: true }).waitFor();
    const afterInsert = await browserSelection(page);
    t.diagnostic(`Last line after inserted rows: ${JSON.stringify(afterInsert)}`);
    assert.deepEqual(afterInsert, {
      text: "exact range",
      anchor: { node: "#text", offset: 7, item: "native-final" },
      focus: { node: "#text", offset: 18, item: "native-final" },
    });
  } finally {
    await page.close();
  }
});

test("mouse selection in a live OpenCode final survives the durable history response on a narrow viewport", {
  timeout: 15_000,
}, async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(4_000);
  try {
    const value = snapshot();
    const binding = { provider: "opencode", threadId: "thread-a", streamId: "stream-a" };
    const text = "Before exact range after.";
    const turnId = "open-code-finished";
    const user = { role: "user", itemId: "prompt", clientUserMessageId: "client-prompt", text: "Prompt" };
    const final = { role: "agent", itemId: "answer", phase: "final", text };
    Object.assign(value.tasks[0], binding, { running: true, run: {
      turnId, operationKind: "user-turn", projectionState: "active", responsePhase: "final_answer",
      responseItemId: final.itemId, response: text, clientUserMessageId: user.clientUserMessageId,
      userMessages: [user],
    } });
    Object.assign(value.selected, binding);
    const activeHistory = { ...binding, version: "active", start: 0, end: 1, total: 1, messageTotal: 1,
      items: [{ id: turnId, active: true, completed: false, messages: [user] }] };
    const errors = await openFixture(page, { fixtureSnapshot: value, fixtureHistory: activeHistory });
    await page.locator('[data-mobile-button="chat"]').click();
    const live = page.locator("[data-chat-live] [data-live-body] p");
    await live.waitFor();
    await dragTextSelection(page, live);
    const before = await browserSelection(page);
    assert.equal(before.text, "exact range");
    assert.equal(before.anchor.offset, 7);
    assert.equal(before.focus.offset, 18);

    const history = { ...activeHistory, version: "durable", messageTotal: 2,
      items: [{ id: turnId, completed: true, terminalRevision: 1, messages: [user, final] }] };
    await page.evaluate(history => {
      window.__agentHubFixture.history = history;
      location.hash = "#/chat/opencode/thread-a";
    }, history);
    await page.locator('[data-chat-log] [data-item-id="answer"] .msg-body p').waitFor();
    assert.equal(await page.locator("[data-chat-live]").isVisible(), false);
    assert.deepEqual(await browserSelection(page), {
      text: before.text, anchor: { ...before.anchor, item: final.itemId }, focus: { ...before.focus, item: final.itemId },
    });
    const next = structuredClone(value);
    next.version = "settled";
    next.tasks[0].running = false;
    delete next.tasks[0].run;
    await applyFixtureSnapshot(page, next);
    assert.equal((await browserSelection(page)).text, before.text);
    await page.reload();
    assert.equal((await browserSelection(page)).text, "");
    assert.deepEqual(errors, []);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.close();
  }
});

test("rollout citation controls survive SQLite, Desktop history and cold mobile reopen", { timeout: 30_000 }, async () => {
  const { codexRolloutHistory } = await import("../../src/interfaces/telegram/task-view-controller.mjs");
  const { createDesktopTaskHistoryFactory } = await import("../../src/interfaces/desktop/desktop-task-history.mjs");
  const { mergeActiveTaskHistory, mergeCompletedTaskHistory } = await import("../../src/application/task-history.mjs");
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-rollout-citations-"));
  const filePath = path.join(directory, "tasks.json");
  const binding = { provider: "codex", threadId: "thread-1", streamId: "stream-1", projectRoot: directory };
  const projection = codexAssistantResponseProjection('An answer\n\n:agent-annotation{index="1"} First explanation\n\n:agent-annotation{index="2"} Second explanation');
  const annotations = [
    { text: "First quoted text", annotation: "First question" },
    { text: "Second quoted text", annotation: "Second question" },
  ];
  const generated = codexRolloutHistory({
    userMessages: { "rollout-citation-turn": [{ itemId: "quoted-user", clientUserMessageId: "quoted-client", text: "Explain", responseAnnotations: annotations }] },
    finalMessages: { "rollout-citation-turn": projection.text },
    responseAnnotationReferences: { "rollout-citation-turn": projection.responseAnnotationReferences },
  });
  let store = new LocalTaskSyncStore({ filePath });
  try {
    await store.load();
    await store.recordHistory(binding, generated);
    store.close();
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    const api = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => "codex", threadId: () => binding.threadId, chatId: () => 42 },
      catalog: { entries: () => [{ ...binding, title: "Chat" }] },
      historyReader: { read: async () => ({ history: store.history(binding) }) },
      runs: { forTask: () => null }, receipts: { forMessage: () => null, forTurn: () => null },
      historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
      responseBudget: { fit: payload => payload },
    });
    const history = await api({ provider: binding.provider, threadId: binding.threadId, includeActive: false });
    assert.deepEqual(history.items[0].messages.at(-1).responseAnnotationReferences, projection.responseAnnotationReferences);
    for (const width of [1280, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => {
        if (isUnservedRuntimeProbe(message)) return;
        if (["error", "warning"].includes(message.type())) errors.push(message.text());
      });
      try {
        await openWebApp(page);
        for (const cold of [false, true]) {
          if (cold) { await page.reload({ waitUntil: "load" }); await page.waitForFunction(() => Boolean(window.AgentHub)); }
          const messages = await page.evaluate(payload => payload.items.flatMap(turn => (
            window.AgentHubMessageLifecycle.historicalMessagesForDisplay(turn).map(message => ({
              ...message, id: `${payload.provider}:${payload.threadId}:${turn.id}:${message.itemId}:${message.role}`,
              provider: payload.provider, threadId: payload.threadId, turnId: turn.id,
            }))
          )), history);
          await seedMessages(page, messages);
          if (width < 600) await page.evaluate(() => window.AgentHub.showSelectedTask());
          for (const index of [1, 2]) {
            const control = page.locator(`[data-response-citation-index="${index}"]`);
            assert.equal(await control.evaluate(node => node.tagName), "BUTTON");
            assert.equal(await control.isVisible(), true);
            await control.focus();
            await page.keyboard.press("Enter");
            const target = page.locator(".msg-annotation-content").nth(index - 1);
            assert.equal(await target.isVisible(), true);
            assert.ok((await target.textContent()).includes(annotations[index - 1].annotation));
          }
        }
        assert.match(await page.title(), /Agent Hub/u);
        assert.equal(page.url(), "http://127.0.0.1/");
        assert.equal(await page.locator("vite-error-overlay, #webpack-dev-server-client-overlay").count(), 0);
        assert.deepEqual(errors, []);
        if (process.env.AGENT_HUB_QA_SCREENSHOT) await page.screenshot({ path: `${process.env.AGENT_HUB_QA_SCREENSHOT}-rollout-${width}.png` });
      } finally { await page.close(); }
    }
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test("unchanged selected history repairs a foreign physical message owner", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await openWebApp(page);
    const messages = [{ id: "owned-final", itemId: "owned-final", role: "agent", text: "Exact owned answer" }];
    await seedMessages(page, messages);
    for (const method of ["setMessages", "setMessagesPreservingScroll"]) {
      await page.evaluate(({ method, messages }) => {
        const log = document.querySelector("[data-chat-log]");
        log.dataset.messageOwnerKey = "foreign-task";
        log.replaceChildren(Object.assign(document.createElement("p"), { textContent: "Foreign answer" }));
        window.AgentHub[method]("task-1", messages);
      }, { method, messages });
      await page.getByText("Exact owned answer", { exact: true }).waitFor({ state: "visible" });
      assert.equal(await page.locator("[data-chat-log]").getAttribute("data-message-owner-key"), "task-1");
      assert.equal(await page.getByText("Foreign answer", { exact: true }).count(), 0);
    }
  } finally { await page.close(); }
});

test("positioned annotations interleave four nonsorted answers through stream history and reload", {timeout:45000}, async()=>{
  const raw='# Зачем нужна история Git\n\nИстория Git сохраняет изменения. 🦊 :agent-annotation{index="2"}\n\nЗависимости можно переиспользовать. :codex-annotation{index="1"}\n\nВременные копии удаляются после проверки. :agent-annotation{index="3"}\n\nМедиа принадлежит открытой задаче. :codex-annotation{index="4"}';
  for(const width of [1366,390]) for(const provider of ['codex','claude']) {
    const page=await browser.newPage({viewport:{width,height:1000}}); const diagnostics=[];
    page.setDefaultTimeout(3000);
    page.on('pageerror',e=>diagnostics.push(e.message));
    page.on('console',m=>{
      if(isUnservedRuntimeProbe(m)) return;
      if(['error','warning'].includes(m.type())) diagnostics.push(m.text());
    });
    try {
      await openWebApp(page);
      const source={id:'placement-source',provider,threadId:'thread-1',turnId:'original',itemId:'original-item',role:'agent',text:'Dependencies; Git; Cleanup; Media.'};
      await seedMessages(page,[source],{provider,agentLabel:provider});
      const annotations=await page.evaluate(async(source)=>{
        const api=window.AgentHubMessageDisclosure, surface=document.querySelector('[data-message-id="placement-source"] .msg-body');
        const text=surface.textContent;
        return Promise.all(['Dependencies','Git','Cleanup','Media'].map(async(word)=>{
          const start=text.indexOf(word),end=start+word.length;
          return {text:word,annotation:'Question '+word,source:{version:1,...api.responseAnnotationSourceIdentity(source),surfaceKind:'message-body',surfaceIndex:0,start,end,
            contentHash:await api.responseAnnotationSha256(api.responseAnnotationSourceContent(source)),surfaceHash:await api.responseAnnotationSha256(text),selectionHash:await api.responseAnnotationSha256(word)}};
        }));
      },source);
      const user={id:'placement-user',provider,threadId:'thread-1',turnId:'reply',itemId:'user',role:'user',text:'User :agent-annotation{index="4"}',responseAnnotationRequest:'User :agent-annotation{index="4"}',responseAnnotations:annotations};
      const project=(answer)=>provider==='codex'?codexAssistantResponseProjection(answer):(()=>{
        const h=claudeTranscriptHistory([{type:'user',uuid:'u',message:{role:'user',content:'Check'}},{type:'assistant',uuid:'a',message:{role:'assistant',content:[{type:'text',text:answer}]}}].map(JSON.stringify).join('\n'))[0];
        return {text:h.answer,responseAnnotationReferences:h.messages[1].responseAnnotationReferences};
      })();
      const answer=(value)=>({id:'placement-answer',provider,threadId:'thread-1',turnId:'reply',itemId:'answer',role:'agent',...project(value)});
      const sequence=(selector='[data-message-id="placement-answer"] .msg-body')=>page.locator(selector).evaluate(body=>Array.from(body.querySelectorAll('h1,p,[data-response-citation-index]')).map(n=>n.dataset.responseCitationIndex?'quote'+n.dataset.responseCitationIndex:n.textContent.trim()));
      const expected=['Зачем нужна история Git','История Git сохраняет изменения. 🦊','quote2','Зависимости можно переиспользовать.','quote1','Временные копии удаляются после проверки.','quote3','Медиа принадлежит открытой задаче.','quote4'];
      // Stream a complete first card, then an incomplete next marker: no all-top relocation or raw prefix.
      const boundary=raw.indexOf(':codex-annotation');
      await seedMessages(page,[source,user],{provider,agentLabel:provider,running:true});
      if(width===390) await page.evaluate(()=>window.AgentHub.showSelectedTask());
      for(const partial of [raw.slice(0,boundary),raw.slice(0,boundary+':codex-annotation{index="'.length),raw]) {
        await page.evaluate(value=>window.AgentHub.setLive('task-1',value),answer(partial));
        const values=await sequence('[data-live-body]');
        assert.deepEqual(values.slice(0,3),expected.slice(0,3));
        assert.doesNotMatch(await page.locator('[data-live-body]').textContent(),/:agent-annotation|:codex-annotation/u);
      }
      assert.deepEqual(await sequence('[data-live-body]'),expected);
      await page.evaluate(()=>window.AgentHub.setLive('task-1',null));
      await seedMessages(page,[source,user,answer(raw)],{provider,agentLabel:provider});
      assert.deepEqual(await sequence(),expected);
      assert.equal(await page.locator('[data-message-id="placement-answer"] .msg-body').evaluate(n=>Array.from(n.childNodes).filter(c=>c.nodeType===Node.TEXT_NODE).map(c=>c.textContent).join('').trim()),'');
      const retained=JSON.parse(JSON.stringify([source,user,answer(raw)]));
      // Reload/reconnect from retained structured message metadata, with no original marker parser in the browser.
      await page.reload({waitUntil:'load'}); await page.waitForFunction(()=>typeof window.AgentHub==='object');
      await seedMessages(page,retained,{provider,agentLabel:provider});
      if(width===390) await page.evaluate(()=>window.AgentHub.showSelectedTask());
      assert.deepEqual(await sequence(),expected);
      assert.ok((await page.locator('[data-message-id="placement-user"]').textContent()).includes(user.text));
      for(const index of [2,1,3,4]) {
        await page.locator(`[data-message-id="placement-answer"] [data-response-citation-index="${index}"]`).click();
        const target=page.locator('[data-message-id="placement-user"] .msg-annotation-content').nth(index-1);
        assert.equal(await target.getAttribute('data-response-annotation-source')!==null,true);
        await target.click();
        assert.equal((await page.locator('[data-message-id="placement-source"] .msg-source-citation-highlight').allTextContents()).join(''),annotations[index-1].text);
      }
      assert.match(await page.title(),/Agent Hub/iu); assert.equal(page.url(),'http://127.0.0.1/');
      if(process.env.AGENT_HUB_QA_SCREENSHOT) {
        await page.locator('[data-message-id="placement-answer"]').scrollIntoViewIfNeeded();
        await page.screenshot({path:`${process.env.AGENT_HUB_QA_SCREENSHOT}-placement-${provider}-${width}.png`});
      }
      assert.deepEqual(diagnostics,[]);
    } finally {await page.close();}
  }
});

test("4+1+1 batches keep unique links and an intact list through live, final and reload", { timeout: 45_000 }, async () => {
  const provider = "codex";
  const threadId = "thread-1";
  const users = [4, 1, 1].map((count, batch) => row("response_item", {
    type: "message", role: "user", id: `user-${batch}`,
    internal_chat_message_metadata_passthrough: { turn_id: turnId },
    content: [{ type: "input_text", text: `<response-annotations>${JSON.stringify(Array.from({ length: count },
      (_, index) => ({ text: `Selection ${batch + 1}.${index + 1}`, annotation: index ? "" : `Batch ${batch + 1} note` })))
    }</response-annotations>\n<user-request>Batch ${batch + 1}</user-request>` }],
  })).join("");
  const raw = [1, 2, 3, 4, 1, 1].map((index, offset) =>
    `${offset < 5 ? "- " : ""}:agent-annotation{index="${index}"} Answer ${offset + 1}`)
    .join("\n") + '\n\n```text\n:agent-annotation{index="4"}\n```';
  const [turn] = codexRolloutHistory(parseCodexRolloutActivity(start() + users + message("batch-answer", "final_answer", raw)
    + row("event_msg", { type: "task_complete", turn_id: turnId, last_agent_message: raw })));
  const messages = turn.messages.map(item => ({ ...item, id: item.itemId, provider, threadId, turnId }));
  const sources = messages.filter(item => item.role === "user");
  const answer = { ...messages.find(item => item.role === "agent"), id: "batch-answer" };
  assert.equal(sources.length, 3);
  assert.deepEqual(sources.map(item => item.responseAnnotations.length), [4, 1, 1]);
  assert.equal(answer.responseAnnotationReferences[0].target.unresolved, true);

  const legacyText = Array.from({ length: 4 }, (_, i) => `- \nЦитата ${i + 1}\nAnswer ${i + 1}`)
    .join("\n") + '\n- Answer 5\nAnswer 6\n\n```text\n:agent-annotation{index="4"}\n```';
  const legacy = { ...answer, text: legacyText, responseAnnotationReferences: Array.from({ length: 4 }, (_, i) => {
    const label = `Цитата ${i + 1}`;
    const start = legacyText.indexOf(label);
    return { index: i + 1, position: { start, end: start + label.length },
      target: { itemId: sources[2].itemId, origin: "native-item" } };
  }) };

  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 860 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const showChat = () => page.evaluate(() => window.AgentHub.showSelectedTask());
    const assertVisible = async (body) => {
      assert.deepEqual(await body.locator("ul > li").evaluateAll(items => items.map(item =>
        item.textContent.match(/Answer [1-5]/u)?.[0])), ["Answer 1", "Answer 2", "Answer 3", "Answer 4", "Answer 5"]);
      assert.equal(await body.locator("ul").count(), 1);
      assert.deepEqual(await body.locator("button[data-response-citation-index]").evaluateAll(buttons =>
        buttons.map(button => button.dataset.responseCitationIndex)), ["2", "3", "4"]);
      assert.equal(await body.locator(".msg-response-citation.is-fallback").count(), 1);
      assert.equal(await body.locator(".msg-response-citation.is-fallback").evaluate(node => getComputedStyle(node).borderTopWidth), "0px");
      const text = await body.textContent();
      assert.match(text, /Answer 6/u);
      assert.match(text, /Selection 1\.2/u);
      assert.doesNotMatch(text, /Batch [23] note/u);
      assert.doesNotMatch(text, /(^|\n)\s*-\s*($|\n)/u);
      assert.match(await body.locator("pre").textContent(), /:agent-annotation\{index="4"\}/u);
    };
    try {
      await openWebApp(page);
      await seedMessages(page, sources, { running: true });
      if (width === 390) await showChat();
      await page.evaluate(value => window.AgentHub.setLive("task-1", { ...value, id: undefined, responsePhase: "final" }), answer);
      await assertVisible(page.locator("[data-live-body]"));

      await page.evaluate(() => window.AgentHub.setLive("task-1", null));
      await seedMessages(page, [...sources, answer]);
      if (width === 390) await showChat();
      const body = page.locator('[data-message-id="batch-answer"] .msg-body');
      await assertVisible(body);
      await body.locator('button[data-response-citation-index="2"]').click();
      await page.locator(`[data-message-id="${sources[0].itemId}"] [data-response-annotation-index="2"].is-citation-target`).waitFor();

      await page.reload();
      await seedMessages(page, JSON.parse(JSON.stringify([...sources, legacy])));
      if (width === 390) await showChat();
      await assertVisible(body);
      assert.equal(await page.title(), "Agent Hub");
      assert.equal(page.url(), "http://127.0.0.1/");
      assert.deepEqual(errors, []);
      if (process.env.AGENT_HUB_QA_SCREENSHOT) {
        await body.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${process.env.AGENT_HUB_QA_SCREENSHOT}-citation-batches-${width}.png` });
      }
    } finally { await page.close(); }
  }
});

test("generic annotation aliases render one exact source link for each provider on desktop and mobile", {timeout:30000}, async()=>{
  for(const width of [1366,390]) for(const provider of ['codex','claude']) {
    const page=await browser.newPage({viewport:{width,height:850}}); const diagnostics=[];
    page.setDefaultTimeout(3000);
    page.on('pageerror',e=>diagnostics.push(e.message));
    page.on('console',m=>{
      if(isUnservedRuntimeProbe(m)) return;
      if(['error','warning'].includes(m.type())) diagnostics.push({text:m.text(),location:m.location()});
    });
    try {
      await openWebApp(page);
      const raw=':agent-annotation{index="1"} Checked :codex-annotation{index="1"} once.\n`literal :agent-annotation{index="2"}`';
      const projected=provider==='codex'?codexAssistantResponseProjection(raw):(()=>{
        const history=claudeTranscriptHistory([
          {type:'user',uuid:'u',message:{role:'user',content:'Check'}},
          {type:'assistant',uuid:'a',message:{role:'assistant',content:[{type:'text',text:raw}]}}
        ].map(JSON.stringify).join('\n'));
        return {text:history[0].answer,responseAnnotationReferences:history[0].messages[1].responseAnnotationReferences};
      })();
      const source={id:'generic-source',provider,threadId:'thread-1',turnId:'original-turn',itemId:'original-item',role:'agent',text:'Original **exact** selection 🦊.'};
      await seedMessages(page,[source],{provider,agentLabel:provider});
      const locator=await page.evaluate(async(source)=>{
        const api=window.AgentHubMessageDisclosure;
        const surface=document.querySelector('[data-message-id="generic-source"] .msg-body');
        const text=surface.textContent; const start=text.indexOf('exact'); const end=start+'exact selection 🦊.'.length;
        return {version:1,...api.responseAnnotationSourceIdentity(source),surfaceKind:'message-body',surfaceIndex:0,start,end,
          contentHash:await api.responseAnnotationSha256(api.responseAnnotationSourceContent(source)),surfaceHash:await api.responseAnnotationSha256(text),selectionHash:await api.responseAnnotationSha256(text.slice(start,end))};
      },source);
      const user={id:'generic-user',provider,threadId:'thread-1',turnId:'reply-turn',itemId:'user-item',role:'user',text:'Literal :agent-annotation{index="2"}',responseAnnotationRequest:'Literal :agent-annotation{index="2"}',responseAnnotations:[{text:'exact selection 🦊.',annotation:'Check this comment',source:locator}]};
      const answer={id:'generic-answer',provider,threadId:'thread-1',turnId:'reply-turn',itemId:'answer-item',role:'agent',...projected};
      await seedMessages(page,[source,user,answer],{provider,agentLabel:provider});
      if(width===390) await page.evaluate(()=>window.AgentHub.showSelectedTask());
      const article=page.locator('[data-message-id="generic-answer"]');
      assert.equal(await article.locator('[data-response-citation-index="1"]').count(),1);
      assert.equal(await article.locator('[data-response-citation-index="2"]').count(),0);
      assert.ok((await article.textContent()).includes('literal :agent-annotation{index="2"}'));
      assert.ok((await page.locator('[data-message-id="generic-user"]').textContent()).includes(user.text));
      await article.locator('[data-response-citation-index="1"]').click();
      await page.locator('[data-message-id="generic-user"] .msg-annotation-content.is-citation-target').waitFor();
      assert.equal(await page.locator('[data-message-id="generic-user"] .msg-annotation-content').evaluate(n=>n.classList.contains('is-citation-target')),true);
      await page.locator('[data-message-id="generic-user"] [data-response-annotation-source]').click();
      assert.equal((await page.locator('[data-message-id="generic-source"] .msg-source-citation-highlight').allTextContents()).join(''),'exact selection 🦊.');
      assert.match(await page.title(),/Agent Hub/iu); assert.equal(new URL(page.url()).hostname,'127.0.0.1');
      if(process.env.AGENT_HUB_QA_SCREENSHOT) await page.screenshot({path:`${process.env.AGENT_HUB_QA_SCREENSHOT}-generic-${provider}-${width}.png`});
      assert.deepEqual(diagnostics,[]);
    } finally {await page.close();}
  }
});

test("generic annotation canonical Guide reaches the read-only rendered editor and neutral prompt roundtrip",{timeout:15000},async()=>{
  const page=await browser.newPage();
  const temp=await mkdtemp(path.join(os.tmpdir(),'guide-editor-'));
  try {
    const store=new PreTurnInstructionStore({guideFile:fileURLToPath(new URL('../../AGENT_HUB_GUIDE.md',import.meta.url)),globalFile:path.join(temp,'global.md')});
    await store.loadGuide(); const snapshot=await store.snapshot();
    await openWebApp(page);
    await page.evaluate(snapshot=>{
      document.addEventListener('agenthub:pre-turn-instructions-read', event => {
        window.AgentHubPreTurnInstructionsEditor.finishGuideRead(event.detail.guideVisit, { snapshot });
      }, { once: true });
      document.querySelector('[data-agent-hub-guide]').open = true;
    },snapshot);
    await page.locator('[data-agent-hub-guide] input[role="switch"]').first().waitFor({ state: 'attached' });
    const observed=await page.evaluate(()=>{
      const sections=[...document.querySelectorAll('[data-agent-hub-guide] [data-guide-section]')].map(row=>({
        content:row.querySelector('pre').textContent,
        readOnly:row.querySelector('input').disabled,
      }));
      const api=window.AgentHubMessageLifecycle;
      const prompt=api.responseAnnotationPrompt('Check',[{text:'Exact quote',annotation:'Exact comment'}]);
      return {sections,prompt,
        modern:api.embeddedResponseAnnotations(prompt),legacy:api.embeddedResponseAnnotations(prompt.replace('## My request:','## My request for Codex:'))};
    });
    assert.deepEqual(observed.sections,snapshot.guideSections.map(({content})=>({content,readOnly:true})));
    assert.equal(observed.sections.map(({content})=>content).join('\n').split('Reuse installed dependencies when the lockfile, runtime and platform requirements match; do not create a copy per Task. After successful transfer and verification, remove temporary Git bundles and copies through their owning cleanup mechanism; preserve unique work and required evidence.').length,2);
    assert.ok(observed.prompt.includes('earlier assistant response')); assert.ok(observed.prompt.includes('## My request:\nCheck'));
    assert.deepEqual(observed.modern,observed.legacy); assert.equal(observed.modern.request,'Check');
    assert.deepEqual(observed.modern.annotations,[{text:'Exact quote',annotation:'Exact comment'}]);
  } finally {await page.close();await rm(temp,{recursive:true,force:true});}
});



test("bounded trace archive loads only on demand and citations recover an evicted exact group", { timeout: 20_000 }, async () => {
  const page = await browser.newPage();
  try {
    await openWebApp(page);
    const message = { id: "trace-source", provider: "codex", threadId: "thread-1",
      turnId: "turn-trace", itemId: "item-trace", role: "agent", text: "Answer",
      activityGroups: [{ id: "reasoning:last", reasoning: "Последний этап", activities: [], omittedGroupsBefore: 600 }] };
    await seedMessages(page, [message]);
    await page.evaluate(() => {
      window.__traceRequests = [];
      window.__archiveActionRequests = [];
      window.__tracePaints = [];
      window.AgentHubCommandTrace.bindReporter(({ events }) => window.__tracePaints.push(...events));
      window.__archiveActionRequests = [];
      window.AgentHub.on("history:trace-page", ({ identity, tracePage, commandId, resolve }) => {
        window.__traceRequests.push({ identity, tracePage, commandId });
        const first = !tracePage.offset;
        resolve({ turnId: tracePage.turnId, offset: tracePage.offset || 0,
          nextOffset: first ? 50 : null, sourceSize: 12345, generation: "generation", sourceHash: "hash",
          groups: [{ id: first ? "reasoning:first" : "reasoning:last",
             reasoning: first ? "Ранний точный фрагмент" : "Последний этап", activityCount: 2 }] });
      });
      window.AgentHub.on("history:activity-page", ({ activityPage, resolve }) => {
        window.__archiveActionRequests.push(activityPage);
        resolve({ ...activityPage, generation: "action-list", nextOffset: activityPage.offset ? null : 1,
          entries: [{ id: "action-" + activityPage.offset, label: "Действие " + activityPage.offset }] });
      });
    });
    const article = page.locator('[data-message-id="trace-source"]');
    await article.locator("details.turn-trace > summary").click();
    assert.equal(await page.evaluate(() => window.__traceRequests.length), 0);
    const archive = article.locator(".turn-trace-archive");
    await archive.locator("summary").click();
    await archive.getByText("Ранний точный фрагмент", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__archiveActionRequests), []);
    await archive.locator("details.activity-feed > summary").click();
    await archive.getByText("Действие 0", { exact: true }).waitFor();
    await archive.getByRole("button", { name: "Ещё действия" }).click();
    await archive.getByText("Действие 1", { exact: true }).waitFor();
    const actionRequests = await page.evaluate(() => window.__archiveActionRequests);
    const archiveSource = { sourceSize: 12345, generation: "generation", sourceHash: "hash" };
    assert.deepEqual(actionRequests, [
      { turnId: "turn-trace", scope: "archive", groupId: "reasoning:first", offset: 0, summaryOnly: true, archiveSource },
      { turnId: "turn-trace", scope: "archive", groupId: "reasoning:first", offset: 1, generation: "action-list", summaryOnly: true, archiveSource },
    ]);
    await archive.getByRole("button", { name: "Далее", exact: true }).click();
    await archive.getByText("Последний этап", { exact: true }).waitFor();
    assert.equal(await archive.getByText("Ранний точный фрагмент", { exact: true }).count(), 0);
    const requests = await page.evaluate(() => window.__traceRequests);
    assert.equal(requests[0].identity.streamId, "stream-1");
    assert.equal(requests[0].tracePage.sourceProof, "turn-range-v1");
    assert.equal(requests[1].tracePage.sourceHash, "hash");
    assert.equal(requests[1].tracePage.sourceSize, 12345);

    // Build a real locator for an early block which is absent from the preview.
    const annotation = await page.evaluate(async (message) => {
      const api = window.AgentHubMessageDisclosure;
      const text = "Ранний точный фрагмент";
      const group = { id: "reasoning:first", reasoning: text, activities: [] };
      const source = { version: 1, ...api.responseAnnotationSourceIdentity(message),
        surfaceKind: "trace-reasoning", surfaceIndex: 0, traceGroupId: group.id, start: 0, end: text.length };
      source.contentHash = await api.responseAnnotationSha256(api.responseAnnotationSourceContent(
        { ...message, activityGroups: [group] }, source));
      source.surfaceHash = source.selectionHash = await api.responseAnnotationSha256(text);
      return { text, annotation: "Источник", source };
    }, message);
    await seedMessages(page, [message, { id: "trace-quote", role: "user", text: "Проверить",
      responseAnnotations: [annotation], responseAnnotationRequest: "Проверить" }]);
    await page.locator('[data-message-id="trace-quote"] [data-response-annotation-source]').click();
    await article.locator(".msg-source-citation-highlight").waitFor();
    assert.equal(await article.locator(".msg-source-citation-highlight").textContent(), annotation.text);
    const citation = (await page.evaluate(() => window.__traceRequests)).at(-1);
    assert.equal(citation.tracePage.groupId, "reasoning:first");
    await page.waitForFunction(async ({ pageId, citationId }) => {
      await window.AgentHubCommandTrace.flush();
      const painted = (id, action) => window.__tracePaints.some(event => event.commandId === id
        && event.outcome === "succeeded" && event.metadata?.action === action);
      return painted(pageId, "trace-page-paint") && painted(citationId, "trace-citation-paint");
    }, { pageId: requests[0].commandId, citationId: citation.commandId });
  } finally { await page.close(); }
});

async function expectRejectedTraceCitation(page, selector) {
  await page.evaluate(() => {
    window.__traceCitationEvents = [];
    window.AgentHubCommandTrace.bindReporter(({ events }) => window.__traceCitationEvents.push(...events));
  });
  await page.locator(selector).click();
  await page.waitForFunction(async () => {
    await window.AgentHubCommandTrace.flush();
    return window.__traceCitationEvents.some(event => event.outcome === "failed"
      && event.metadata?.action === "trace-citation-paint");
  });
}

test("long trace citations survive persistence reload, shortened preview and omission", { timeout: 40_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub239-citation-"));
  const page = await browser.newPage();
  let store;
  try {
    const reasoning = "Selected exact text. " + "x".repeat(100_000);
    const group = { id: "commentary:long-analysis", reasoning, activities: [] };
    const task = { provider: "codex", threadId: "thread-1", projectRoot: directory };
    const filePath = path.join(directory, "task-sync.json");
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    await store.recordHistory(task, [{ id: "turn-long", answer: "Answer", completed: true,
      status: "completed", activityGroups: [group] }], {}, Date.now());
    store.close();
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    const preview = store.history(task)[0].activityGroups[0];
    assert.equal(preview.reasoning.length, 40_000);
    assert.equal(preview.id, group.id);
    const rollout = path.join(directory, "rollout.jsonl");
    const raw = [
      { type: "session_meta", payload: { id: "thread-1" } },
      { type: "response_item", payload: { type: "message", id: "long-analysis", role: "assistant",
        phase: "analysis", content: [{ type: "output_text", text: reasoning }],
        internal_chat_message_metadata_passthrough: { turn_id: "turn-long" } } },
    ].map(value => JSON.stringify(value)).join("\n") + "\n";
    await writeFile(rollout, raw, "utf8");
    await page.exposeFunction("readExactTrace", params => readCodexTracePageInWorker(rollout, params));
    await openWebApp(page);
    await page.evaluate(() => {
      window.__traceReads = 0;
      window.AgentHub.on("history:trace-page", ({ tracePage, resolve, reject }) => {
        window.__traceReads += 1;
        window.readExactTrace(tracePage).then(resolve, reject);
      });
    });
    const message = { id: "long-source", ...task, turnId: "turn-long", itemId: "long-item",
      role: "agent", text: "Answer", activityGroups: [preview] };
    await seedMessages(page, [message]);
    await page.locator('[data-message-id="long-source"] details.turn-trace > summary').click();
    await page.locator('[data-message-id="long-source"] .turn-trace-reasoning').waitFor();
    // Execute the actual composer quote path against the persisted DOM preview.
    const annotation = await page.evaluate(async () => {
      const article = document.querySelector('[data-message-id="long-source"]');
      const surface = article.querySelector(".turn-trace-reasoning");
      return responseAnnotationFromSelection({ message: article, surface,
        quote: "Selected exact text.", offsets: { start: 0, end: 20 } });
    });
    assert.ok(annotation?.source);
    assert.equal(await page.evaluate(() => window.__traceReads), 1);
    const quote = { id: "long-quote", role: "user", text: "Check",
      responseAnnotations: [{ ...annotation, text: annotation.quote }] };
    for (const activityGroups of [[preview], []]) {
      await seedMessages(page, [{ ...message, activityGroups }, quote]);
      const readsBefore = await page.evaluate(() => window.__traceReads);
      await page.locator('[data-message-id="long-quote"] [data-response-annotation-source]').click();
      const highlighted = page.locator('[data-message-id="long-source"] .msg-source-citation-highlight');
      await highlighted.waitFor();
      assert.equal(await highlighted.textContent(), annotation.quote);
      assert.equal(await page.evaluate(() => window.__traceReads), readsBefore + 1);
      assert.ok((await page.locator('[data-citation-trace] .turn-trace-reasoning').textContent()).length > 100_000);
    }
    // Same exact ID but changed content cannot be highlighted or silently rebound.
    await writeFile(rollout, raw.replace("Selected exact text.", "Changed exact text."), "utf8");
    await seedMessages(page, [{ ...message, activityGroups: [] }, quote]);
    await page.locator('[data-message-id="long-source"]').evaluate(article => {
      article.querySelector("[data-citation-trace]")?.remove();
    });
    await expectRejectedTraceCitation(page, '[data-message-id="long-quote"] [data-response-annotation-source]');
    assert.equal(await page.locator(".msg-source-citation-highlight").count(), 0);
    await seedMessages(page, [message]);
    await page.locator('[data-message-id="long-source"] details.turn-trace > summary').click();
    await page.locator('[data-message-id="long-source"] .turn-trace-reasoning').waitFor();
    const changedSelection = await page.evaluate(() => {
      const article = document.querySelector('[data-message-id="long-source"]');
      return responseAnnotationFromSelection({ message: article,
        surface: article.querySelector(".turn-trace-reasoning"),
        quote: "Selected exact text.", offsets: { start: 0, end: 20 } });
    });
    assert.equal(changedSelection, null);
  } finally {
    store?.close();
    await page.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Markdown details safely render historical and new messages with native disclosure and contained JSON", { timeout: 20_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (isUnservedRuntimeProbe(message)) return;
    if (["error", "warning"].includes(message.type())) errors.push(`${message.text()} ${message.location().url}`);
  });
  try {
    await openWebApp(page);
    const json = JSON.stringify({ payload: "x".repeat(360), literal: "</details><script>bad()</script>" }, null, 2);
    const text = [
      "Ответ с подробностями",
      "<details open onclick=bad()>",
      '<summary onmouseover="bad()">Данные **JSON**</summary>',
      "", "Пояснение внутри блока.", "", "- Первый пункт", "- Второй пункт", "",
      "```json", json, "</details>", "```", "",
      "[Опасная ссылка](javascript:bad)", '<img src=x onerror="bad()">',
      "<script>bad()</script>", "</details>", "Текст после блока.",
      "", "```html", "<details><summary>Literal</summary></details>", "```",
    ].join("\n");
    const historical = { id: "details-history", role: "agent", provider: "codex", threadId: "thread-1",
      turnId: "history-turn", itemId: "history-item", text };
    await seedMessages(page, [historical]);
    const details = page.locator('.msg-agent .markdown-details').first();
    assert.equal(await details.count(), 1);
    assert.equal(await details.evaluate((node) => node.open), false);
    assert.equal(await details.locator("summary").textContent(), "Данные JSON");
    assert.equal(await details.locator("summary strong").textContent(), "JSON");
    assert.equal(await details.locator("p").first().isVisible(), false);
    await details.locator("summary").click();
    assert.equal(await details.evaluate((node) => node.open), true);
    assert.equal(await details.locator("li").count(), 2);
    assert.equal(await details.locator("code.language-json").textContent(), `${json}\n</details>`);
    assert.equal(await details.locator("script, img, [onclick], [onmouseover], [onerror], a[href^='javascript:']").count(), 0);
    assert.equal(await page.locator('.msg-agent code.language-html').textContent(), '<details><summary>Literal</summary></details>');
    assert.equal(await page.locator('.msg-agent .msg-body > p').last().textContent(), 'Текст после блока.');
    const next = { ...historical, id: "details-new", turnId: "new-turn", itemId: "new-item", text: '<details><summary>Новый ответ</summary>\nАбзац нового ответа.\n</details>' };
    await seedMessages(page, [historical, next]);
    assert.equal(await details.evaluate((node) => node.open), true);
    assert.equal(await page.locator('.msg-agent .markdown-details').last().evaluate((node) => node.open), false);
    await seedMessages(page, [{ ...historical, text: `${text}\nДополнение того же сообщения.` }, next]);
    assert.equal(await details.evaluate((node) => node.open), true);
    await details.locator("summary").focus();
    await page.keyboard.press("Enter");
    assert.equal(await details.evaluate((node) => node.open), false);
    await page.keyboard.press("Space");
    assert.equal(await details.evaluate((node) => node.open), true);
    for (const width of [1366, 390]) {
      await page.setViewportSize({ width, height: 900 });
      if (width === 390) await page.evaluate(() => window.AgentHub.showSelectedTask());
      // Measure the completed responsive layout, after resize/view paint work.
      await page.evaluate(() => new Promise((resolve) => (
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      )));
      const geometry = await details.locator("pre").evaluate((node) => ({
        wide: node.scrollWidth > node.clientWidth,
        outside: node.getBoundingClientRect().right > innerWidth + 1,
        pageOverflow: document.documentElement.scrollWidth > innerWidth + 1,
      }));
      if (process.env.AGENT_HUB_QA_SCREENSHOT) await page.screenshot({
        path: `${process.env.AGENT_HUB_QA_SCREENSHOT}-details-${width}.png`, fullPage: false,
      });
      const overflow = await page.evaluate(() => ({
        viewport: innerWidth,
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        elements: [...document.querySelectorAll("body *")]
          .filter((node) => node.getBoundingClientRect().right > innerWidth + 1)
          .slice(0, 16).map((node) => ({
            tag: node.tagName, classes: String(node.className).slice(0, 160),
            left: node.getBoundingClientRect().left,
            right: node.getBoundingClientRect().right,
            width: node.getBoundingClientRect().width,
          })),
      }));
      assert.deepEqual(geometry, { wide: true, outside: false, pageOverflow: false },
        JSON.stringify({ width, ...overflow }));
    }
    assert.equal(new URL(page.url()).hostname, "127.0.0.1");
    assert.match(await page.title(), /Agent Hub/iu);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("Markdown details nesting and code literals do not consume later ordinary text", { timeout: 20_000 }, async () => {
  const page = await browser.newPage();
  try {
    await openWebApp(page);
    const text = [
      '`<details><summary>inline literal</summary></details>`', '',
      '````html', '<details>', '<summary>fenced literal</summary>', '```', '</details>', '````', '',
      '<details><summary>Внешний</summary>', 'Абзац.',
      '<details>', '<summary>', 'Внутренний', '**блок**', '</summary>', '- Пункт', '</details>',
      'Ещё абзац.', '</details>', 'Обычный текст после обоих блоков.',
    ].join('\n');
    await seedMessages(page, [{ id: 'nested', role: 'agent', text }]);
    const details = page.locator('.msg-agent .markdown-details');
    assert.equal(await details.count(), 2);
    assert.equal(await page.locator('.msg-agent code').first().textContent(), '<details><summary>inline literal</summary></details>');
    assert.equal(await page.locator('.msg-agent code.language-html').textContent(), '<details>\n<summary>fenced literal</summary>\n```\n</details>');
    await details.first().locator(':scope > summary').click();
    assert.equal(await details.last().evaluate((node) => node.open), false);
    await details.last().locator('summary').click();
    assert.match(await details.last().locator('summary').textContent(), /Внутренний\s+блок/u);
    assert.equal(await details.last().locator('li').textContent(), 'Пункт');
    assert.equal(await page.locator('.msg-agent .msg-body > p').last().textContent(), 'Обычный текст после обоих блоков.');
    const deeplyNested = Array(40).fill('<details><summary>Вложенный</summary>').join('\n')
      + '\nСодержимое\n' + Array(40).fill('</details>').join('\n') + '\nПосле глубокой вложенности.';
    await seedMessages(page, [{ id: 'bounded', role: 'agent', text: deeplyNested }]);
    assert.equal(await page.locator('.msg-agent .markdown-details').count(), 32);
    assert.equal(await page.locator('.msg-agent .msg-body > p').last().textContent(), 'После глубокой вложенности.');
  } finally {
    await page.close();
  }
});



test("estimated compaction detail remains available on the rendered activity", async () => {
  const page = await browser.newPage();
  try {
    await openWebApp(page);
    await seedMessages(page, [{ id: "answer-after-compaction", role: "agent", text: "Ответ",
      activities: [{ id: "compaction", type: "compaction", status: "completed", label: "Свёртка завершена успешно",
        detail: "77% → ≈14% · Предварительная оценка провайдера после свёртки" }] }]);
    await page.locator('.msg-agent .activity-feed > summary').click();
    assert.match(await page.locator('.activity-item[data-type="compaction"]').getAttribute("title"), /≈14%.*Предварительная оценка провайдера/u);
  } finally { await page.close(); }
});

test("long annotated message mounts full Markdown only while expanded and actions keep original text", async () => {
  const page = await browser.newPage();
  try {
    await openWebApp(page);
    const fullText = `${"Большой пользовательский отчёт без потерь. ".repeat(140)}\n\n[Полный Markdown](https://example.test/full)`;
    await page.evaluate(() => {
      window.__messageEvents = { copies: [], sends: [] };
      window.AgentHub.on("clipboard:write", (detail) => window.__messageEvents.copies.push(detail));
      window.AgentHub.on("message:send", (detail) => window.__messageEvents.sends.push(detail));
    });
    await seedMessages(page, [{
      id: "long-user",
      role: "user",
      author: "Вы",
      text: fullText,
      responseAnnotations: [{ text: "Фрагмент", annotation: "Проверь внимательно" }],
      responseAnnotationRequest: fullText,
    }, {
      id: "agent-answer",
      role: "agent",
      author: "Codex",
      text: "Ответ готов",
    }]);

    const article = page.locator('[data-message-id="long-user"]');
    const disclosure = article.locator("[data-message-disclosure]");
    assert.equal(await article.locator(".msg-deferred-preview").count(), 1);
    assert.ok((await article.locator(".msg-deferred-preview").textContent()).length <= 1_602);
    assert.equal(await article.locator(".msg-annotations").count(), 0);
    assert.equal(await article.locator('a[href="https://example.test/full"]').count(), 0);

    await disclosure.click();
    assert.equal(await article.locator(".msg-deferred-preview").count(), 0);
    assert.equal(await article.locator(".msg-annotations").count(), 1);
    assert.equal(await article.locator('a[href="https://example.test/full"]').count(), 1);

    await disclosure.click();
    assert.equal(await article.locator(".msg-deferred-preview").count(), 1);
    assert.equal(await article.locator(".msg-annotations").count(), 0);
    assert.equal(await article.locator('a[href="https://example.test/full"]').count(), 0);

    await page.locator('.msg-stack:has([data-message-id="long-user"]) [data-message-copy]').click();
    await page.locator('.msg-stack:has([data-message-id="agent-answer"]) [data-message-repeat]').dispatchEvent("click");
    await page.locator('.msg-stack:has([data-message-id="long-user"]) [data-message-edit]').click();
    assert.equal(await page.locator("[data-composer-input]").inputValue(), fullText);
    const events = await page.evaluate(() => window.__messageEvents);
    assert.equal(events.copies[0].text, fullText);
    assert.equal(events.sends[0].text, fullText.trim());
  } finally {
    await page.close();
  }
});

test("completed reasoning and tools exist only while their disclosure is open", async () => {
  const page = await browser.newPage();
  try {
    await openWebApp(page);
    await seedMessages(page, [{
      id: "agent-trace",
      role: "agent",
      author: "Codex",
      text: "Итог",
      activityGroups: [{
        id: "trace-1",
        reasoning: "# Скрытое рассуждение",
        activities: [{
          id: "tool-1",
          type: "tool",
          status: "completed",
          label: "Скрытый инструмент",
          detail: "Результат инструмента",
        }],
      }],
    }]);

    const trace = page.locator('[data-message-id="agent-trace"] details.turn-trace');
    assert.equal(await trace.getAttribute("open"), null);
    assert.equal(await trace.locator(".turn-trace-reasoning").count(), 0);
    assert.equal(await trace.locator(".activity-item").count(), 0);

    await trace.locator(":scope > summary").click();
    await trace.locator(".turn-trace-reasoning").waitFor();
    assert.equal(await trace.locator(".turn-trace-reasoning").textContent(), "Скрытое рассуждение");
    await trace.locator(".activity-item").waitFor();
    assert.match(await trace.locator(".activity-item").textContent(), /Скрытый инструмент/u);

    await trace.locator(":scope > summary").click();
    await page.waitForFunction(() => !document.querySelector('[data-message-id="agent-trace"] .turn-trace-reasoning'));
    assert.equal(await trace.locator(".turn-trace-reasoning").count(), 0);
    assert.equal(await trace.locator(".activity-item").count(), 0);
    assert.equal(await trace.locator("[data-deferred-disclosure-content]").evaluate((node) => node.childElementCount), 0);
  } finally {
    await page.close();
  }
});

test("triple-click quotes the last paragraph with exact source and rejects foreign selected text", { timeout: 25_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await openWebApp(page);
    const message = {
      id: "triple-source", provider: "codex", threadId: "thread-1",
      turnId: "triple-turn", itemId: "triple-item", role: "agent",
      text: "Заголовок\n\nСредний **абзац** сообщения.\n\nПоследний **абзац** с emoji 🦊.",
    };
    await seedMessages(page, [message, {
      ...message, id: "triple-other", turnId: "other-turn", itemId: "other-item", text: "Чужой текст.",
    }]);
    await page.evaluate(() => {
      window.__quoteSends = [];
      window.AgentHub.on("message:send", (detail) => window.__quoteSends.push(detail));
    });
    const body = page.locator('[data-message-id="triple-source"] .msg-body');
    const menu = page.locator("[data-annotation-context-menu]");
    for (const [index, expected] of [[1, "Средний абзац сообщения."], [2, "Последний абзац с emoji 🦊."]]) {
      const paragraph = body.locator("p").nth(index);
      await paragraph.click({ clickCount: 3, position: { x: 20, y: 8 } });
      assert.equal((await page.evaluate(() => getSelection().toString())).trim(), expected);
      if (index === 2) assert.equal(await body.evaluate((node) => (
        node.contains(getSelection().getRangeAt(0).endContainer)
      )), false, "exercise the native paragraph boundary outside the source");
      await paragraph.click({ button: "right", position: { x: 20, y: 8 } });
      await menu.waitFor({ state: "visible" });
      if (index === 2 && process.env.AGENT_HUB_QA_SCREENSHOT) await page.screenshot({
        path: `${process.env.AGENT_HUB_QA_SCREENSHOT}-triple-click.png`, fullPage: false,
      });
      await menu.locator('[data-action="annotate-selection"]').click();
      await page.waitForFunction((count) => document.querySelectorAll("[data-annotations] .annotation-quote").length === count, index);
      assert.equal(await page.locator("[data-annotations] .annotation-quote").last().textContent(), expected);
    }
    // Neither a second source nor selected action labels may be clipped away.
    for (const endKind of ["message", "control"]) {
      await page.evaluate((endKind) => {
        const start = document.querySelector('[data-message-id="triple-source"] .msg-body p:last-child');
        const end = endKind === "message"
          ? document.querySelector('[data-message-id="triple-other"] .msg-body p')
          : document.querySelector('.msg-stack:has([data-message-id="triple-source"]) [data-message-copy]');
        const range = document.createRange();
        range.setStart(start.firstChild, 0);
        range.setEnd(end, end.childNodes.length);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      }, endKind);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await body.dispatchEvent("contextmenu", { button: 2 });
      assert.equal(await menu.isVisible(), false);
      assert.equal(await page.locator("[data-annotations] .annotation-quote").count(), 2);
    }
    await page.locator("[data-composer-input]").fill("Проверь цитаты");
    await page.locator("[data-composer-input]").press("Enter");
    await page.waitForFunction(() => window.__quoteSends.length === 1);
    const verified = await page.evaluate(async (message) => {
      const api = window.AgentHubMessageDisclosure;
      const surface = document.querySelector('[data-message-id="triple-source"] .msg-body');
      return Promise.all(window.__quoteSends[0].annotations.map(async ({ quote, source }) => {
        const range = api.domRangeFromOffsets(surface, source.start, source.end);
        return {
          quote, exact: range.toString() === quote,
          identity: source.messageKey === api.responseAnnotationSourceIdentity(message).messageKey,
          hashes: api.responseAnnotationSourceHashesMatch(source, {
            contentHash: await api.responseAnnotationSha256(api.responseAnnotationSourceContent(message)),
            surfaceHash: await api.responseAnnotationSha256(surface.textContent),
            selectionHash: await api.responseAnnotationSha256(quote),
          }),
        };
      }));
    }, message);
    assert.deepEqual(verified, ["Средний абзац сообщения.", "Последний абзац с emoji 🦊."].map((quote) => (
      { quote, exact: true, identity: true, hashes: true }
    )));
    assert.match(await page.title(), /Agent Hub/iu);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("citation navigation materializes a deferred source before range lookup", async () => {
  const page = await browser.newPage();
  try {
    await openWebApp(page);
    const selectedText = "ЦЕЛЕВОЙ ФРАГМЕНТ В КОНЦЕ";
    const sourceText = `${"Длинный исходный текст. ".repeat(220)}${selectedText}`;
    await page.evaluate(async ({ selectedText, sourceText }) => {
      const message = {
        id: "source-user",
        provider: "codex",
        threadId: "thread-1",
        turnId: "turn-source",
        itemId: "item-source",
        role: "user",
        author: "Вы",
        text: sourceText,
      };
      const disclosure = window.AgentHubMessageDisclosure;
      const identity = disclosure.responseAnnotationSourceIdentity(message);
      const start = sourceText.indexOf(selectedText);
      const source = {
        version: 1,
        ...identity,
        surfaceKind: "message-body",
        surfaceIndex: 0,
        start,
        end: start + selectedText.length,
        contentHash: await disclosure.responseAnnotationSha256(
          disclosure.responseAnnotationSourceContent(message),
        ),
        surfaceHash: await disclosure.responseAnnotationSha256(sourceText),
        selectionHash: await disclosure.responseAnnotationSha256(selectedText),
      };
      window.AgentHub.setWorkspaces([{ id: "workspace-1", name: "Agent HUB", title: "Agent HUB" }]);
      window.AgentHub.setTasks([{
        id: "task-1",
        threadId: "thread-1",
        workspaceId: "workspace-1",
        workspaceName: "Agent HUB",
        streamId: "stream-1",
        streamName: "Chat",
        streamOrdinal: 1,
        title: "Chat",
        provider: "codex",
        agentLabel: "Codex",
        modelLabel: "Sol",
        status: "ready",
        statusLabel: "Готов",
        selected: true,
      }]);
      window.AgentHub.setMessages("task-1", [message, {
        id: "annotation-user",
        role: "user",
        author: "Вы",
        text: "Проверь источник",
        responseAnnotations: [{
          text: selectedText,
          annotation: "Проверить точный источник",
          source,
        }],
        responseAnnotationRequest: "Проверь источник",
      }]);
    }, { selectedText, sourceText });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    const sourceArticle = page.locator('[data-message-id="source-user"]');
    assert.equal(await sourceArticle.locator(".msg-deferred-preview").count(), 1);
    assert.equal((await sourceArticle.locator(".msg-body").textContent()).includes(selectedText), false);
    await page.locator('[data-message-id="annotation-user"] [data-response-annotation-source]').click();
    await sourceArticle.locator(".msg-source-citation-highlight").waitFor();
    assert.equal(await sourceArticle.locator(".msg-deferred-preview").count(), 0);
    assert.equal(await sourceArticle.locator(".msg-body").getAttribute("data-response-citation-source-focus"), "");
    assert.equal(await sourceArticle.locator(".msg-source-citation-highlight").textContent(), selectedText);
    const sourceBody = sourceArticle.locator(".msg-body");
    assert.equal(await sourceBody.getAttribute("aria-label"), "Цитируемый фрагмент: " + selectedText);
    await sourceArticle.locator(".msg-source-citation-highlight").waitFor({ state: "detached" });
    assert.equal(await sourceBody.getAttribute("aria-label"), null);
    await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 1 }));
    assert.equal(await page.locator("html").getAttribute("lang"), "en");
    assert.equal(await sourceBody.getAttribute("aria-label"), null);
  } finally {
    await page.close();
  }
});

test("active commentary selection reads beyond old compaction and survives DOM replacement and reload", {timeout:25000}, async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'hub237-active-source-'));
  const file=path.join(directory,'rollout.jsonl');
  const reasoning='Да. Поручу исправить **повторное использование** и применить его в текущем операторе.';
  const native={type:'response_item',payload:{type:'message',id:'current-commentary',role:'assistant',phase:'commentary',content:[{type:'output_text',text:reasoning}],internal_chat_message_metadata_passthrough:{turn_id:'current-turn'}}};
  const group=codexTraceEntry(native);
  const page=await browser.newPage({viewport:{width:1366,height:850}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  try {
    await writeFile(file,[{type:'session_meta',payload:{id:'thread-1'}},{type:'compacted',payload:{replacement_history:[{text:'x'.repeat(4*1024*1024+1)}]}},{type:'event_msg',payload:{type:'task_started',turn_id:'current-turn'}},native].map(x=>JSON.stringify(x)).join('\n')+'\n');
    await page.exposeFunction('readCurrentTrace',request=>readCodexTracePageInWorker(file,request));
    await openWebApp(page);await seedMessages(page,[],{running:true,status:'running'});
    await page.evaluate(group=>{
      const live={provider:'codex',threadId:'thread-1',turnId:'current-turn',itemId:'current-commentary',text:'',activityGroups:[group]};
      window.__sourceLive=live;
      window.AgentHub.on('history:trace-page',async({tracePage,resolve,reject})=>{
        window.AgentHub.setLive('task-1',{...live,activityGroups:[group,{id:'commentary:next',reasoning:'Next stage',activities:[]}]});
        try{resolve(await window.readCurrentTrace(tracePage));}catch(e){reject(e);}
      });
      window.AgentHub.setLive('task-1',live);
    },group);
    await page.locator('[data-live-trace] .turn-trace-reasoning').first().waitFor();
    const result=await page.evaluate(async()=>{
      const surface=document.querySelector('[data-live-trace] .turn-trace-reasoning');
      const text=surface.textContent;const range=window.AgentHubMessageDisclosure.domRangeFromOffsets(surface,0,text.length);
      getSelection().removeAllRanges();getSelection().addRange(range);
      return {accepted:await addAnnotation(selectedQuotableSelection()),text,detached:!surface.isConnected};
    });
    assert.equal(result.accepted,true,'the real trace reader must resolve current commentary despite older compacted history');
    assert.equal(result.detached,true,'exercise actual live DOM replacement while the source is pending');
    assert.equal(await page.locator('[data-annotations] .annotation-quote').textContent(),result.text);
    const draft=await page.evaluate(()=>composerDraftSnapshot('task-1'));
    assert.equal(draft.annotations[0].source.itemId,'current-commentary');
    const source={...await page.evaluate(()=>window.__sourceLive),id:'source',role:'agent',text:'Completed'};
    const user={id:'quote',role:'user',text:'Проверить',responseAnnotations:draft.annotations.map(x=>({...x,text:x.quote}))};
    await page.reload();await page.waitForFunction(()=>window.AgentHub);await seedMessages(page,[source,user]);
    await page.evaluate(()=>window.AgentHub.on('history:trace-page',({tracePage,resolve,reject})=>window.readCurrentTrace(tracePage).then(resolve,reject)));
    await page.locator('[data-message-id="quote"] [data-response-annotation-source]').click();
    const highlighted=page.locator('[data-message-id="source"] .msg-source-citation-highlight');await highlighted.first().waitFor();
    assert.equal((await highlighted.allTextContents()).join(''),result.text);
    assert.equal(await page.title(),'Agent Hub');assert.equal(page.url(),'http://127.0.0.1/');assert.deepEqual(errors,[]);
    if(process.env.AGENT_HUB_QA_SCREENSHOT)await page.screenshot({path:`${process.env.AGENT_HUB_QA_SCREENSHOT}-current-compaction.png`});
  } finally {await page.close();await rm(directory,{recursive:true,force:true});}
});

test("active commentary quote survives an exact group rerender while full source read is pending",{timeout:25000},async()=>{
  const page=await browser.newPage({viewport:{width:1366,height:850}});
  try {
    await openWebApp(page); await seedMessages(page,[],{running:true,status:'running'});
    const live={provider:'codex',threadId:'thread-1',turnId:'active-turn',itemId:'active-item',author:'Agent',text:'',
      activityGroups:[{id:'commentary:1',reasoning:'Сервисные карточки релизов остались открыты с устаревшими записями.',activities:[]}]};
    await page.evaluate(live=>{
      window.__activeQuoteLive=live;
      window.AgentHub.on('history:trace-page',({resolve})=>{window.__resolveActiveQuote=resolve;});
      window.AgentHub.setLive('task-1',live);
    },live);
    await page.locator('[data-live-trace] .turn-trace-reasoning').waitFor();
    await page.evaluate(()=>{
      const surface=document.querySelector('[data-live-trace] .turn-trace-reasoning');
      const message=surface.closest('[data-role]');
      window.__activeQuoteResult=responseAnnotationFromSelection({message,surface,quote:surface.textContent.trim(),offsets:{start:0,end:surface.textContent.trim().length}});
    });
    assert.equal(await page.evaluate(()=>typeof window.__resolveActiveQuote),'function');
    await page.evaluate(()=>{
      window.AgentHub.setLive('task-1',{...window.__activeQuoteLive,activityGroups:[...window.__activeQuoteLive.activityGroups,{id:'commentary:2',reasoning:'Next stage',activities:[]}]});
      window.__resolveActiveQuote({groups:window.__activeQuoteLive.activityGroups});
    });
    const result=await page.evaluate(()=>window.__activeQuoteResult);
    assert.ok(result?.source,'unchanged exact commentary must remain quotable after a neighboring group rerender');
    assert.equal(result.source.traceGroupId,'commentary:1'); assert.equal(result.source.itemId,'active-item');
    assert.equal(result.quote,live.activityGroups[0].reasoning);
  } finally {await page.close();}
});

test("active quote binds native reasoning before response item and survives draft send completed history and reload",{timeout:25000},async()=>{
  const group=codexTraceEntry({type:'response_item',payload:{type:'reasoning',id:'native-reasoning-source',summary:[{type:'summary_text',text:'Current **exact** commentary 🦊.'}]}});
  for(const width of [1366,390]) {
    const page=await browser.newPage({viewport:{width,height:850}}); page.setDefaultTimeout(4000);
    try {
      await openWebApp(page);await seedMessages(page,[],{running:true,status:'running'});
      if(width===390) await page.evaluate(()=>window.AgentHub.showSelectedTask());
      const live={provider:'codex',threadId:'thread-1',turnId:'quote-turn',itemId:null,author:'Agent',text:'',activityGroups:[group]};
      await page.evaluate(live=>{
        window.__quoteLive=live;window.__quoteSends=[];
        window.AgentHub.on('message:send',detail=>window.__quoteSends.push(detail));
        window.__removeNativeQuoteListener=window.AgentHub.on('history:trace-page',({identity,tracePage,resolve})=>{
          window.__nativeQuoteRequest={identity,tracePage};window.__nativeQuoteResolve=resolve;
        });
        window.AgentHub.setLive('task-1',live);
      },live);
      await page.locator('[data-live-trace] .turn-trace-reasoning').waitFor();
      await page.evaluate(()=>{
        const surface=document.querySelector('[data-live-trace] .turn-trace-reasoning');
        const api=window.AgentHubMessageDisclosure;const range=api.domRangeFromOffsets(surface,0,surface.textContent.length);
        getSelection().removeAllRanges();getSelection().addRange(range);
        window.__nativeQuotePending=addAnnotation(selectedQuotableSelection());
      });
      assert.equal(await page.evaluate(()=>typeof window.__nativeQuoteResolve),'function');
      await page.evaluate(()=>{
        window.AgentHub.setLive('task-1',{...window.__quoteLive,itemId:'later-answer-item',text:'Later answer',activityGroups:[...window.__quoteLive.activityGroups,{id:'reasoning:next',sourceItemId:'next',reasoning:'Next stage',activities:[]}]});
        window.AgentHub.setMessages('task-1',[{...window.__quoteLive,id:'completed-overlap',role:'agent',
          itemId:'final-answer-item',text:'Completed'}]);
        window.__nativeQuoteResolve({groups:window.__quoteLive.activityGroups});
      });
      assert.equal(await page.evaluate(()=>window.__nativeQuotePending),true);
      assert.equal(await page.locator('[data-annotations] .annotation-quote').textContent(),'Current exact commentary 🦊.');
      await page.locator('[data-annotation-comment-index="0"]').fill('Verify this exact source');
      await page.locator('[data-composer-input]').fill('Check'); await page.locator('[data-composer-input]').press('Enter');
      await page.waitForFunction(()=>window.__quoteSends.length===1);
      const sent=await page.evaluate(()=>window.__quoteSends[0]);const annotation=sent.annotations[0];
      assert.equal(annotation.source.itemId,'native-reasoning-source');assert.equal(annotation.source.traceGroupId,group.id);
      assert.equal(annotation.source.turnId,'quote-turn');assert.equal(annotation.source.provider,'codex');
      const verified=await page.evaluate(async({group,annotation})=>{
        const api=window.AgentHubMessageDisclosure;const message={provider:'codex',threadId:'thread-1',turnId:'quote-turn',itemId:'later-answer-item',role:'agent',activityGroups:[group]};
        const surface=document.querySelector('[data-live-trace] .turn-trace-reasoning');
        return api.responseAnnotationSourceHashesMatch(annotation.source,{contentHash:await api.responseAnnotationSha256(api.responseAnnotationSourceContent(message,annotation.source)),surfaceHash:await api.responseAnnotationSha256(surface.textContent),selectionHash:await api.responseAnnotationSha256(annotation.quote)});
      },{group,annotation});assert.equal(verified,true);
      const source={id:'completed-source',provider:'codex',threadId:'thread-1',turnId:'quote-turn',itemId:'later-answer-item',role:'agent',text:'Completed',activityGroups:[group]};
      const user={id:'quoted-user',role:'user',provider:'codex',threadId:'thread-1',turnId:'next-turn',itemId:'user-item',text:'Check',responseAnnotations:[{text:annotation.quote,annotation:annotation.annotation,source:annotation.source}]};
      const projection=codexAssistantResponseProjection(':codex-annotation{index="1"} Verified');
      const answer={id:'linked-answer',role:'agent',provider:'codex',threadId:'thread-1',turnId:'next-turn',itemId:'answer-item',...projection};
      await page.evaluate(({source,user,answer,group})=>{
        const preview={...group,reasoning:'Current **exact**'};
        window.AgentHub.setLive('task-1',{...window.__quoteLive,itemId:'later-answer-item',activityGroups:[preview]});
        window.AgentHub.setMessages('task-1',[{...source,itemId:'final-answer-item',activityGroups:[preview]},user,answer]);
        window.__removeNativeQuoteListener();
        window.__navigationReads=[];
        window.AgentHub.on('history:trace-page',({tracePage,resolve})=>{
          window.__navigationReads.push(tracePage);resolve({groups:[group]});
        });
      },{source,user,answer,group});
      const sourceLink=page.locator('[data-message-id="quoted-user"] [data-response-annotation-source]');
      await sourceLink.click();
      const overlapHighlight=page.locator('[data-message-id="completed-source"] .msg-source-citation-highlight');
      await overlapHighlight.first().waitFor();
      assert.equal((await overlapHighlight.allTextContents()).join(''),annotation.quote);
      assert.deepEqual(await page.evaluate(()=>window.__navigationReads),
        [{turnId:'quote-turn',groupId:group.id,sourceProof:'turn-range-v1'}]);
      await page.evaluate(({source,user,answer,group})=>{
        window.AgentHub.setMessages('task-1',[{...source,itemId:'final-answer-item',
          activityGroups:[{...group,reasoning:'Different rendered group'}]},user,answer]);
      },{source,user,answer,group});
      await expectRejectedTraceCitation(page, '[data-message-id="quoted-user"] [data-response-annotation-source]');
      assert.equal(await page.evaluate(()=>window.__navigationReads.length),1);
      await page.reload();await page.waitForFunction(()=>window.AgentHub);
      await seedMessages(page,[source,user,answer]);if(width===390) await page.evaluate(()=>window.AgentHub.showSelectedTask());
      await page.evaluate(group=>window.AgentHub.on('history:trace-page',({resolve})=>resolve({groups:[group]})),group);
      await page.locator('[data-message-id="linked-answer"] [data-response-citation-index="1"]').click();
      await page.locator('[data-message-id="quoted-user"] .is-citation-target').waitFor();
      await page.locator('[data-message-id="quoted-user"] [data-response-annotation-source]').click();
      await page.locator('[data-message-id="completed-source"] .msg-source-citation-highlight').first().waitFor();
      assert.equal((await page.locator('[data-message-id="completed-source"] .msg-source-citation-highlight').allTextContents()).join(''),annotation.quote);
      if(process.env.AGENT_HUB_QA_SCREENSHOT) await page.screenshot({path:`${process.env.AGENT_HUB_QA_SCREENSHOT}-active-quote-${width}.png`});
    } finally {await page.close();}
  }
});

test("active quote refuses missing foreign changed and mismatched sources with bounded payload-free reasons",{timeout:20000},async()=>{
  const page=await browser.newPage();
  try {
    await openWebApp(page);await seedMessages(page,[],{running:true,status:'running'});
    const results=await page.evaluate(async()=>{
      const events=[];window.AgentHubCommandTrace.bindReporter(async({events:batch})=>events.push(...batch));
      const group={id:'reasoning:native',sourceItemId:'native',reasoning:'Private selected content',activities:[]};
      const original={provider:'codex',threadId:'thread-1',turnId:'active-turn',itemId:null,text:'',activityGroups:[group]};
      let resolve,reject;window.AgentHub.on('history:trace-page',p=>{resolve=p.resolve;reject=p.reject;});
      const refusals=[];
      for(const kind of ['missing','foreign','changed-surface','new-native-item','wrong-page-item','wrong-group','wrong-range','read-failed']) {
        resolve=reject=null;
        const live=kind==='missing'?{...original,activityGroups:[{id:group.id,reasoning:group.reasoning,activities:[]}]}:original;
        window.AgentHub.setLive('task-1',live);
        const surface=document.querySelector('[data-live-trace] .turn-trace-reasoning');
        const promise=responseAnnotationFromSelection({message:surface.closest('[data-role]'),surface,quote:group.reasoning,offsets:{start:0,end:group.reasoning.length-(kind==='wrong-range'?1:0)}});
        if(resolve) {
          if(kind==='foreign')window.AgentHub.setLive('task-1',{...live,turnId:'foreign-turn'});
          if(kind==='changed-surface')window.AgentHub.setLive('task-1',{...live,activityGroups:[{...group,reasoning:'Changed private content'}]});
          if(kind==='new-native-item')window.AgentHub.setLive('task-1',{...live,activityGroups:[{...group,sourceItemId:'replacement'}]});
          if(kind==='read-failed')reject(new Error('private dependency details'));
          else resolve({groups:[{...group,...(kind==='wrong-page-item'?{sourceItemId:'foreign'}:{}),...(kind==='wrong-group'?{id:'foreign-group'}:{})}]});
        }
        refusals.push({kind,result:await promise});
      }
      for(let batch=0;batch<16;batch++) {
        await window.AgentHubCommandTrace.flush();
        const state=window.AgentHubCommandTrace.diagnostics();
        if(!state.pending&&!state.flushing)break;
      }
      return {refusals,events:events.filter(e=>e.metadata?.action==='annotation-source'),draftCount:document.querySelectorAll('[data-annotations] .annotation-quote').length};
    });
    assert.equal(results.draftCount,0);assert.ok(results.refusals.every(x=>x.result===null));
    assert.equal(results.events.length,8);
    const spans=clientPerformanceTraceSpans({events:results.events});
    assert.deepEqual(spans.map(x=>x.metadata.decision),['source-unavailable','source-replaced','source-replaced','source-replaced','source-item-mismatch','source-group-mismatch','selected-range-mismatch','source-read-failed']);
    assert.ok(spans.every(x=>x.outcome==='failed'));
    assert.doesNotMatch(JSON.stringify(results.events),/Private selected|Changed private|dependency details/u);
  } finally {await page.close();}
});

test("clicking a retained live trace quote shows refusal when the native group is gone", { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-missing-native-quote-"));
  const file = path.join(directory, "rollout.jsonl");
  const page = await browser.newPage({ viewport: { width: 1366, height: 850 } });
  try {
    await writeFile(file, JSON.stringify({ type: "session_meta", payload: { id: "01a0ea85-db2c-7bd3-bfad-2634824c6069" } }) + "\n");
    await openWebApp(page);
    await seedMessages(page, [], { running: true, status: "running" });
    await page.exposeFunction("readMissingNativeGroup", request => readCodexTracePageInWorker(file, request));
    await page.evaluate(() => {
      window.AgentHub.on("history:trace-page", ({ tracePage, resolve, reject }) =>
        window.readMissingNativeGroup(tracePage).then(resolve, reject));
      window.AgentHub.setLive("task-1", { provider: "codex", threadId: "thread-1", turnId: "old-turn",
        itemId: null, activityGroups: [{ id: "reasoning:native-item", sourceItemId: "native-item",
          reasoning: "Previously visible native fragment.", activities: [] }] });
    });
    const surface = page.locator("[data-live-trace] .turn-trace-reasoning");
    await surface.scrollIntoViewIfNeeded();
    await surface.evaluate(node => {
      const range = window.AgentHubMessageDisclosure.domRangeFromOffsets(node, 0, node.textContent.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    await surface.click({ button: "right", position: { x: 10, y: 8 } });
    await page.locator('[data-action="annotate-selection"]').click();
    const card = page.locator("[data-annotations] .annotation");
    await card.getByRole("alert").getByText("Не удалось подтвердить источник выделенного фрагмента.", { exact: true }).waitFor();
    assert.equal(await card.locator(".annotation-quote").textContent(), "Previously visible native fragment.");
    assert.equal(await card.locator("textarea").count(), 0);
  } finally {
    await page.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a Thread change leaves an explanation for a waiting quote in the same Stream", { timeout: 15_000 }, async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  try {
    await openWebApp(page);
    await seedMessages(page, [], { running: true, status: "running" });
    const group = { id: "reasoning:native", sourceItemId: "native", reasoning: "Waiting quote", activities: [] };
    await page.evaluate(group => {
      window.AgentHub.on("history:trace-page", ({ resolve }) => { window.__resolveWaitingQuote = resolve; });
      window.AgentHub.setLive("task-1", { provider: "codex", threadId: "thread-1", turnId: "old-turn",
        itemId: null, activityGroups: [group] });
      const surface = document.querySelector("[data-live-trace] .turn-trace-reasoning");
      const range = window.AgentHubMessageDisclosure.domRangeFromOffsets(surface, 0, group.reasoning.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      window.__waitingQuote = addAnnotation(selectedQuotableSelection());
    }, group);
    const card = page.locator("[data-annotations] .annotation");
    await card.getByRole("status").waitFor();
    await page.evaluate(() => window.AgentHub.patchTask("task-1", { threadId: "thread-next" }));
    const alert = card.getByRole("alert");
    await alert.waitFor();
    assert.equal(await alert.textContent(), "Источник цитаты сменился. Выдели фрагмент заново.");
    assert.equal(await card.locator(".annotation-quote").textContent(), group.reasoning);
    await page.evaluate(group => window.__resolveWaitingQuote({ groups: [group] }), group);
    assert.equal(await page.evaluate(() => window.__waitingQuote), false);
    assert.equal(await alert.count(), 1);
    assert.equal(await card.locator("textarea").count(), 0);
    await page.locator("[data-composer-input]").fill("Ordinary draft");
    assert.equal(await page.locator("[data-composer] button[type=submit]").isEnabled(), true);
    await card.getByRole("button", { name: "Убрать аннотацию" }).click();
    assert.equal(await card.count(), 0);
  } finally { await page.close(); }
});

test("managed quote survives persistence, receipt absence, API, UI reload and history reopen", { timeout: 40_000 }, async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const { tmpdir } = await import("node:os");
  const { ManagedRunHistoryService } = await import("../../src/application/managed-run-history-service.mjs");
  const { mergeActiveTaskHistory, mergeCompletedTaskHistory } = await import("../../src/application/task-history.mjs");
  const { LocalTaskSyncStore } = await import("../../src/infrastructure/persistence/task-sync-store.mjs");
  const { createDesktopTaskHistoryFactory } = await import("../../src/interfaces/desktop/desktop-task-history.mjs");
  const directory = await mkdtemp(path.join(tmpdir(), "hub-quote-history-"));
  const filePath = path.join(directory, "tasks.json");
  const quote = "Изменения карточки отменены";
  const hash = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
  const source = {
    version: 1, provider: "codex", threadId: "thread-1", turnId: "source-turn", itemId: "source-item", role: "agent",
    messageKey: "provider\u001fcodex\u001fthread-1\u001fsource-turn\u001fsource-item\u001fagent",
    surfaceKind: "message-body", surfaceIndex: 0, start: 0, end: quote.length,
    contentHash: hash(JSON.stringify({ version: 1, provider: "codex", threadId: "thread-1",
      turnId: "source-turn", itemId: "source-item", role: "agent",
      messageKey: "provider\u001fcodex\u001fthread-1\u001fsource-turn\u001fsource-item\u001fagent",
      text: quote, reasoning: "", activityGroups: [] })),
    surfaceHash: hash(quote), selectionHash: hash(quote),
  };
  const annotations = [{ text: quote, annotation: "чё?", source }];
  const raw = `<response-annotations>${JSON.stringify(annotations)}</response-annotations>\n## My request for Codex:\n`;
  const run = { provider: "codex", threadId: "thread-1", projectRoot: directory, turnId: "quoted-turn",
    clientUserMessageId: "quoted-client", promptPreview: raw, responseText: "Готово",
    userMessages: [{ role: "user", itemId: "quoted-user", clientUserMessageId: "quoted-client", text: raw }],
    startedAt: "2026-09-13T21:14:11.537Z" };
  let store = new LocalTaskSyncStore({ filePath });
  try {
    await store.load();
    await store.recordHistory(run, [{ id: source.turnId, completed: true, active: false, status: "completed",
      answer: quote, messages: [{ role: "agent", phase: "final", itemId: source.itemId, text: quote }] }]);
    const service = new ManagedRunHistoryService({ taskSyncStore: store, mergeActiveHistory: mergeActiveTaskHistory,
      receiptForMessage: () => null, nowIso: () => "2026-09-13T21:14:13.000Z", nowMs: () => 123, hubExecutionOwner: "hub" });
    assert.equal((await service.persist(run, { active: false, status: "completed" })).failed, undefined);
    // Cold store and API owners: no intake receipt or warmed browser/API cache can supply the quote.
    const readHistory = async () => {
      store.close();
      store = new LocalTaskSyncStore({ filePath });
      await store.load();
      const api = createDesktopTaskHistoryFactory({
        selection: { activeProvider: () => "codex", threadId: () => run.threadId, chatId: () => 42 },
        catalog: { entries: () => [{ ...run, title: "Chat" }] },
        historyReader: { read: async () => ({ history: store.history(run) }) },
        runs: { forTask: () => null }, receipts: { forMessage: () => null, forTurn: () => null },
        historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
        responseBudget: { fit: (payload) => payload },
      });
      const history = await api({ provider: run.provider, threadId: run.threadId, includeActive: false });
      const user = history.items.find((turn) => turn.id === run.turnId).messages.find((message) => message.role === "user");
      assert.equal(user.clientUserMessageId, run.clientUserMessageId);
      assert.equal(user.text, "чё?");
      assert.deepEqual(user.responseAnnotations, annotations);
      assert.equal(user.responseAnnotationRequest, "");
      return history;
    };
    for (const viewport of [{ width: 1366, height: 900 }, { width: 390, height: 844 }]) {
      const page = await browser.newPage({ viewport });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (isUnservedRuntimeProbe(message)) return;
        if (["error", "warning"].includes(message.type())) errors.push(message.text());
      });
      try {
        await openWebApp(page);
        assert.equal(page.url(), "http://127.0.0.1/");
        assert.match(await page.title(), /Agent Hub/iu);
        const showHistory = async () => {
          const history = await readHistory();
          const messages = await page.evaluate((payload) => payload.items.flatMap((turn) => (
            window.AgentHubMessageLifecycle.historicalMessagesForDisplay(turn).map((message) => ({ ...message,
              id: `${payload.provider}:${payload.threadId}:${turn.id}:${message.itemId}:${message.role}`,
              provider: payload.provider, threadId: payload.threadId, turnId: turn.id,
            }))
          )), history);
          await seedMessages(page, messages);
          if (viewport.width < 600) await page.evaluate(() => window.AgentHub.showSelectedTask());
          const user = page.locator('[data-message-id="codex:thread-1:quoted-turn:quoted-user:user"]');
          await user.locator(".msg-annotation-quote").waitFor({ state: "visible" });
          assert.equal(await user.locator(".msg-annotation-quote").textContent(), quote);
          assert.equal(await user.locator(".msg-annotation-comment").textContent(), "чё?");
          assert.equal(await user.locator(".msg-annotation-request").count(), 0);
          assert.equal(await user.count(), 1);
          assert.equal(await page.locator("vite-error-overlay, nextjs-portal").count(), 0);
        };
        await showHistory();
        await page.reload({ waitUntil: "load" });
        await showHistory();
        // Existing terminal-ledger recovery retains the raw per-message envelope.
        // Exercise that cold durable shape too, without a new recovery mechanism.
        const retained = store.history(run);
        const oldUser = retained.find((turn) => turn.id === run.turnId).messages.find((message) => message.role === "user");
        oldUser.text = raw;
        delete oldUser.responseAnnotations;
        delete oldUser.responseAnnotationRequest;
        await store.recordHistory(run, retained);
        await page.evaluate(() => window.AgentHub.setMessages("task-1", []));
        assert.equal(await page.locator(".msg-annotation-quote").count(), 0);
        await showHistory();
        if (process.env.AGENT_HUB_TEST_SCREENSHOT_DIR) {
          await mkdir(process.env.AGENT_HUB_TEST_SCREENSHOT_DIR, { recursive: true });
          await page.screenshot({ path: path.join(process.env.AGENT_HUB_TEST_SCREENSHOT_DIR, `quote-reopen-${viewport.width}.png`) });
        }
        await page.locator('[data-message-id="codex:thread-1:quoted-turn:quoted-user:user"] [data-response-annotation-source]').click();
        await page.locator(".msg-source-citation-highlight").waitFor();
        assert.equal(await page.locator(".msg-source-citation-highlight").textContent(), quote);
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    }
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
