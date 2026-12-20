import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { summarizeReadyAnswers } from "../../src/application/ready-answer-projection.mjs";
import { DesktopReadModelService } from "../../src/interfaces/desktop/desktop-read-model-service.mjs";
import { DesktopTaskService } from "../../src/interfaces/desktop/desktop-task-service.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { TaskReadStateStore, taskHasUnreadAnswer } from "../../src/infrastructure/persistence/task-read-state-store.mjs";
import { launchBrowser, openFixture, snapshot, applyFixtureSnapshot, bridgeCalls } from "./composer-production.fixture.mjs";

for (const mode of ["auto", "manual"]) for (const order of ["history-first", "snapshot-first", "cached-first"]) test(
  `return from the old tail above three unread answers in ${mode}, ${order}`, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  if (mode === "manual") await page.addInitScript(() => localStorage.setItem("agent-hub.ready-read-mode", "manual"));
  const initial = snapshot();
  const task = initial.tasks[0];
  const item = index => ({ id: `turn-${index}`, completed: true, status: "completed", terminalRevision: 1,
    completedAt: new Date(Date.UTC(2026, 10, 30, 8, index)).toISOString(),
    answer: `Answer ${index}. ` + "Long paragraph. ".repeat(600) });
  const items = [item(0), item(1)];
  const history = { provider: task.provider, threadId: task.threadId, streamId: task.streamId, start: 0,
    end: 2, total: 2, messageTotal: 2, version: "before", items };
  Object.assign(task, { unread: false, readyAnswers: [], running: false, run: null });
  await openFixture(page, { fixtureSnapshot: initial, fixtureHistory: history, followSelection: true });
  const log = page.locator("[data-chat-log]");
  const old = log.locator('[data-turn-id="turn-1"][data-role=agent]');
  await old.waitFor();
  const scroll = page.locator("[data-chat-scroll]");
  await scroll.evaluate(node => { node.scrollTop = node.scrollHeight; });
  const offset = () => old.evaluate(node => node.getBoundingClientRect().top
    - node.closest("[data-chat-scroll]").getBoundingClientRect().top);
  const before = await offset();
  await page.locator('.stream-tabs-track [data-stream-tab-id="stream-b"]').click();
  await old.waitFor({ state: "detached" });
  items.push(item(2), item(3), item(4));
  const answers = items.slice(-3).map(i => ({ turnId: i.id, threadId: task.threadId, provider: task.provider,
    revision: 1, completedAt: i.completedAt }));
  const latest = answers.at(-1);
  const updated = await page.evaluate(() => window.__agentHubFixture.snapshot);
  Object.assign(updated.tasks.find(x => x.streamId === task.streamId), { unread: true, readyAnswers: answers,
    latestFinal: latest, lastAnswerTurnId: latest.turnId, lastAnswerAt: latest.completedAt });
  const publishHistory = () => page.evaluate(h => { window.__agentHubFixture.history = h; },
    { ...history, end: 5, total: 5, messageTotal: 5, version: "after" });
  if (order === "cached-first") {
    await page.evaluate(() => {
      const bridge = window.__agentHubVscode;
      const post = bridge.postMessage;
      bridge.postMessage = message => {
        const { params } = message;
        if (message.action !== "task-history" || params.streamId !== "stream-a"
          || params.refreshSource || params.knownVersion !== "before") return post(message);
        bridge.postMessage = post;
        queueMicrotask(() => {
          window.dispatchEvent(new MessageEvent("message", { data: { type: "agenthub:control-result",
            id: message.id, ok: true, result: { provider: params.provider, threadId: params.threadId,
              streamId: params.streamId, version: params.knownVersion, notModified: true } } }));
          requestAnimationFrame(() => { window.__cachedHistoryReturned = true; });
        });
      };
    });
  } else await publishHistory();
  if (order === "snapshot-first") await applyFixtureSnapshot(page, { ...updated, version: "return-with-three" });
  await page.locator('.stream-tabs-track [data-stream-tab-id="stream-a"]').click();
  const last = log.locator('[data-turn-id="turn-4"][data-role=agent]');
  if (order === "cached-first") {
    await page.waitForFunction(() => window.__cachedHistoryReturned);
    // A second read asks the provider to refresh, but still returns old data.
    await page.evaluate(h => { window.__agentHubFixture.history = h; },
      { ...history, items: items.slice(0, 2), sourceFresh: false, version: "source-unavailable" });
    const cached = await page.evaluate(() => window.__agentHubFixture.snapshot);
    Object.assign(cached.tasks.find(x => x.streamId === task.streamId),
      { lastAnswerTurnId: "turn-1", lastAnswerRevision: 1 });
    await applyFixtureSnapshot(page, { ...cached, version: "previous-final-confirmed" });
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("fixture:bridge-log") ?? "[]").some(call =>
      call.action === "task-history" && call.params.streamId === "stream-a"
      && call.params.knownVersion === "before" && call.params.refreshSource));
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await publishHistory();
  } else await last.waitFor();
  if (order !== "snapshot-first") {
    assert.ok(Math.abs((await offset()) - before) <= 2, "stay at old anchor before queue metadata arrives");
    const selected = await page.evaluate(() => window.__agentHubFixture.snapshot);
    Object.assign(selected.tasks.find(x => x.streamId === task.streamId), { unread: true, readyAnswers: answers,
      latestFinal: latest, lastAnswerTurnId: latest.turnId, lastAnswerAt: latest.completedAt });
    await applyFixtureSnapshot(page, { ...selected, version: "late-ready" });
  }
  await last.waitFor();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const after = await offset();
  assert.ok(Math.abs(after - before) <= 2, JSON.stringify({ before, after,
    saved: await page.evaluate(() => AgentHub.savedChatPosition("stream-a")) }));
  assert.equal(await page.locator("[data-chat-answer-list] [data-ready-turn]").count(), 3);
  assert.equal((await bridgeCalls(page, "mark-task-read")).length, 0);
});

async function exposeAnswerEnd(end) {
  await end.evaluate(node => new Promise(resolve => {
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.intersectionRatio === 1)) return;
      observer.disconnect();
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }, { threshold: 1 });
    observer.observe(node);
    node.scrollIntoView({ block: "center" });
  }));
}

test("single-chat navigation cancels reads for the previous stream before the next answer loads", { timeout: 30000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const initial = snapshot();
  const [a, b] = initial.tasks;
  const finalFor = (task, turnId) => ({ provider: task.provider, threadId: task.threadId,
    turnId, revision: 1, completedAt: task.lastAnswerAt });
  const final = finalFor(a, "old-stream-final");
  const history = { provider: a.provider, threadId: a.threadId, streamId: a.streamId,
    start: 0, end: 1, total: 1, messageTotal: 1, version: "first", items: [{ id: final.turnId,
      completed: true, terminalRevision: 1, status: "completed", completedAt: final.completedAt,
      answer: "Long answer. ".repeat(1800) }] };
  await openFixture(page, { fixtureSnapshot: initial, fixtureHistory: history });
  const end = page.locator('[data-chat-log] [data-turn-id="old-stream-final"] > [data-answer-end]');
  await end.waitFor({ state: "attached" });
  const scroll = page.locator("[data-chat-scroll]");
  await scroll.hover();
  await page.mouse.wheel(0, -16000);
  await page.waitForFunction(() => document.querySelector("[data-chat-scroll]").scrollTop < 5);
  Object.assign(a, { unread: true, readyAnswers: [final], latestFinal: final, lastAnswerTurnId: final.turnId });
  const queue = [finalFor(b, "first"), finalFor(b, "last")];
  Object.assign(b, { unread: true, readyAnswers: queue, latestFinal: queue[1], lastAnswerTurnId: "last" });
  await applyFixtureSnapshot(page, { ...initial, version: "ready" });
  assert.deepEqual(await bridgeCalls(page, "mark-task-read"), [], "queue arrived above the answer end");
  await page.evaluate(() => {
    const bridge = window.__agentHubVscode;
    const send = bridge.postMessage;
    bridge.postMessage = m => {
      if (m.action === "open-turn" && m.params.streamId === "stream-b") window.__heldOpen = true;
      else send(m);
    };
  });
  await page.locator('.stream-tabs-track [data-stream-tab-id="stream-b"]').click();
  await page.waitForFunction(() => window.__heldOpen);
  assert.equal(await page.locator("[data-active-stream]").getAttribute("data-stream-chat-task-id"), "stream-a");
  assert.equal(await page.evaluate(() => document.hasFocus()), true);
  await exposeAnswerEnd(end);
  assert.deepEqual(await bridgeCalls(page, "mark-task-read"), []);
});

test("a visible unfocused single chat cannot read a different stream's ready answer", { timeout: 30000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 2800, height: 900 } });
  const initial = snapshot();
  const task = initial.tasks[1];
  const final = { provider: task.provider, threadId: task.threadId, turnId: "queued", revision: 1,
    completedAt: task.lastAnswerAt };
  const history = { provider: task.provider, threadId: task.threadId, streamId: task.streamId,
    start: 0, end: 1, total: 1, messageTotal: 1, version: "queued", items: [{ id: final.turnId,
      completed: true, terminalRevision: 1, status: "completed", completedAt: final.completedAt,
      answer: "Long answer. ".repeat(1800) }] };
  await openFixture(page, { fixtureSnapshot: initial, fixtureHistory: history });
  Object.assign(task, { unread: true, readyAnswers: [final], latestFinal: final, lastAnswerTurnId: final.turnId });
  await applyFixtureSnapshot(page, { ...initial, version: "other-stream-ready" });
  const reads = doc => doc.evaluate(() => window.__agentHubFixture.log.filter(m => m.action === "mark-task-read"));
  const selected = doc => doc.locator("[data-active-stream]").getAttribute("data-stream-chat-task-id");
  assert.equal(await selected(page), "stream-a");
  assert.deepEqual(await reads(page), []);

  // Two single-chat documents can both be visible. Moving real DOM focus
  // between them lets Chromium supply hasFocus and intersection independently.
  await page.evaluate(() => {
    const frame = document.createElement("iframe");
    frame.name = "other-chat";
    frame.src = location.origin;
    frame.style.cssText = "position:fixed;right:0;top:0;width:1400px;height:850px;z-index:99999";
    document.body.append(frame);
  });
  const other = page.frameLocator('[name="other-chat"]');
  await other.locator('.stream-tabs-track [data-stream-tab-id="stream-b"]').click();
  const frame = page.frame({ name: "other-chat" });
  const end = frame.locator('[data-chat-log] [data-turn-id="queued"] > [data-answer-end]');
  await end.waitFor({ state: "attached" });
  await page.locator('.stream-tabs-track [data-stream-tab-id="stream-a"]').click();
  assert.equal(await selected(page), "stream-a");
  assert.equal(await selected(frame), "stream-b");
  assert.equal(await frame.evaluate(() => document.hasFocus()), false);
  await exposeAnswerEnd(end);
  assert.deepEqual(await reads(frame), []);
  await frame.locator('.stream-tabs-track [data-stream-tab-id="stream-b"]').focus();
  await frame.waitForFunction(() => window.__agentHubFixture.log.some(m => m.action === "mark-task-read"));
  assert.deepEqual((await reads(frame)).map(m => [m.params.streamId, m.params.final.turnId]), [["stream-b", "queued"]]);
});

test("the browser requests an addressed ready answer page over HTTP", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem("agent-hub.ready-read-mode", "manual"));
  const initial = snapshot();
  const task = initial.tasks[1];
  const address = { provider: task.provider, threadId: task.threadId };
  const first = { ...address, turnId: "first", revision: 1, completedAt: "2026-09-04T08:01:00Z", title: "First answer" };
  const last = { ...address, turnId: "last", revision: 2, completedAt: "2026-09-04T08:02:00Z", title: "Last answer" };
  Object.assign(task, summarizeReadyAnswers({ readyAnswers: [first, last], unread: true, latestFinal: last }));
  const errors = await openFixture(page, { fixtureSnapshot: initial, surface: "web", localWeb: true, followSelection: true });
  assert.equal(await page.evaluate(() => typeof window.__agentHubVscode), "undefined");
  await page.route("**/api/control**", async route => {
    const body = route.request().postDataJSON();
    if (body?.action !== "snapshot" || body.params?.view !== "ready-answers-page") return route.fallback();
    await route.fulfill({ json: { ok: true, result: { answers: [last], next: null } } });
  });
  await page.locator('.stream-tabs-track [data-stream-tab-id="stream-b"]').click();
  const list = page.locator("[data-chat-answer-list]");
  await list.locator("[data-ready-turn=first]").waitFor();
  const more = list.getByRole("button", { name: "Ещё ответы" });
  const [request] = await Promise.all([
    page.waitForRequest(request => {
      const url = new URL(request.url());
      if (url.pathname === "/api/snapshot") return url.searchParams.get("snapshotProtocol") === "3";
      return url.pathname === "/api/control" && request.postDataJSON()?.params?.view === "ready-answers-page";
    }, { timeout: 5000 }),
    more.click(),
  ]);
  assert.equal(request.method(), "POST");
  assert.equal(new URL(request.url()).pathname, "/api/control");
  const { action, params } = request.postDataJSON();
  assert.equal(action, "snapshot");
  assert.deepEqual({ view: params.view, provider: params.provider, threadId: params.threadId,
    streamId: params.streamId, after: params.after },
  { view: "ready-answers-page", ...address, streamId: task.streamId, after: first });
  await list.locator("[data-ready-turn=last]").waitFor();
  assert.deepEqual(await list.locator("button").allTextContents(), ["First answer", "Last answer"]);
  assert.deepEqual(errors, []);
});

for (const mode of ["manual-idle", "manual-running", "auto", "summary-manual", "summary-auto"]) test(`ready answer queue in ${mode} mode`, async t => {
  const running = mode === "manual-running";
  const summarized = mode.startsWith("summary");
  const automatic = mode.endsWith("auto");
  const dataDir = await mkdtemp(path.join(tmpdir(), "hub-ready-queue-"));
  const terminals = new ProviderTurnTerminalStore({ dataDir });
  const store = new TaskReadStateStore({ dataDir });
  await store.initialize();
  const browser = await launchBrowser();
  t.after(async () => { await browser.close(); await store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const entry = { ...snapshot().tasks[1], projectRoot: "C:/hub/data/task-worktrees/task/repo",
    running, run: running ? { operationKind: "user-turn", turnId: "working",
    prompt: "in progress", startedAt: "2026-11-24T08:05:00Z", projectionState: "active" } : null };
  const turnIds = ["mine", "mine-next", "sub-one", "sub-two"];
  let last;
  const items = [];
  for (const [index, turnId] of turnIds.entries()) {
    const updatedAt = new Date(Date.parse("2026-11-24T08:00:00Z") + index * 1000).toISOString();
    const origin = { workspaceId: "w", workspaceName: "W", streamId: "s", streamName: "S", requestId: turnId };
    const source = index >= 2 ? { messageOrigin: origin, clientUserMessageId: "mcp:" + turnId } : {};
    last = { turnId, updatedAt, terminalRevision: 1, interstreamOnly: index >= 2 };
    const heading = ["Первый ответ", "Второй ответ?", "Итог ревью", "Ещё один итог"][index];
    const answer = "## " + heading + "\n\n" + "Long answer. ".repeat(1800);
    await terminals.commit({ provider: entry.provider, threadId: entry.threadId, turnId, status: "completed",
      finalAnswer: answer, lastMessage: { text: answer, updatedAt }, payload: { history: source } });
    items.push({ id: turnId, completed: true, terminalRevision: 1, status: "completed", completedAt: updatedAt, answer });
  }
  const service = new DesktopReadModelService({ lastTaskMessage: task => task.threadId === entry.threadId ? last : null,
    resolveReadTask: p => p.threadId === entry.threadId && p.provider === entry.provider ? entry : null,
    trustedDeviceUserId: () => "local", hasUnread: taskHasUnreadAnswer, readStateStore: store,
    snapshot: ({ projectTask }) => { const s = snapshot(); s.tasks = [projectTask(s.tasks[0]), projectTask(entry)]; return s; } });
  const first = await service.snapshot();
  assert.deepEqual(first.tasks[1].readyAnswers.map(x => [x.turnId, !!x.interstreamOnly]), [
    ["mine", false], ["mine-next", false], ["sub-one", true], ["sub-two", true]]);
  const wireSnapshot = source => summarized ? {
    ...source, tasks: source.tasks.map(task => summarizeReadyAnswers(task)),
  } : source;
  const history = { provider: entry.provider, threadId: entry.threadId, streamId: entry.streamId, start: 0,
    end: items.length, total: items.length, version: "queued", items };
  const navigation = new DesktopTaskService({
    catalog: () => first.tasks, refreshCatalog: async () => first.tasks,
    currentThread: streamId => first.tasks.find(task => task.streamId === streamId),
    threadsForStream: streamId => first.tasks.filter(task => task.streamId === streamId),
    retainedManagedThread: key => key.provider === entry.provider && key.threadId === entry.threadId
      && (!key.streamId || key.streamId === entry.streamId) ? entry : null,
    taskHistory: async () => history,
    activateBinding: async () => ({ changed: true }), snapshot: async () => wireSnapshot(first),
    commandTaskTarget: value => value, samePath: (left, right) => left === right, chatId: () => null,
    // The oldest ready answer is retained in the journal under its accounting project.
    committedAnswer: key => key.turnId === "mine" ? null : store.committedAnswer(key),
    readTurn: key => {
      if (key.provider !== entry.provider || key.threadId !== entry.threadId) return null;
      const item = items.find(turn => turn.id === key.turnId);
      return item ? { ...key, taskThreadId: entry.threadId, projectRoot: "C:/workspace",
        body: item.answer, status: item.status, completedAt: item.completedAt, terminalRevision: item.terminalRevision } : null;
    },
    dispatchCommand: (_name, params) => navigation.select(params),
  });
  const page = await browser.newPage();
  await page.exposeFunction("__queueOpen", params => navigation.openTurn(params));
  if (!automatic) await page.addInitScript(() => localStorage.setItem("agent-hub.ready-read-mode", "manual"));
  const reads = [];
  let holdRead;
  await page.exposeFunction("__queueRead", async p => {
    reads.push(p);
    if (holdRead) await holdRead;
    return service.markTaskRead(p);
  });
  await page.exposeFunction("__queuePage", params => service.readyAnswersPage(params));
  const errors = await openFixture(page, {fixtureSnapshot: wireSnapshot(first)});
  await page.evaluate(history => {
    const bridge = window.__agentHubVscode, original = bridge.postMessage;
    bridge.postMessage = m => {
      const respond = result => window.dispatchEvent(new MessageEvent("message", {
        data: { type: "agenthub:control-result", id: m.id, ok: true, result } }));
      if (m.action === "mark-task-read") {
        void window.__queueRead(m.params).then(result => {
          if (m.params.final.turnId === "sub-one" && result.marked) window.__secondQueuedRead = true;
          if (!window.__loseQueueAck) respond(result);
          else window.__persistedQueueRead = true;
        });
        return;
      }
      if (m.action === "snapshot" && m.params.view === "ready-answers-page") {
        void window.__queuePage(m.params).then(respond);
        return;
      }
      if (m.action === "open-turn") {
        void window.__queueOpen(m.params).then(respond, error => window.dispatchEvent(new MessageEvent("message", {
          data: { type: "agenthub:control-result", id: m.id, ok: false, error: error.message },
        })));
        return;
      }
      if (m.params?.streamId === history.streamId) window.__agentHubFixture.history = history;
      original(m);
    };
  }, history);
  await page.locator('.stream-tabs-track [data-stream-tab-id="stream-b"]').click();
  const list = page.locator("[data-chat-answer-list]");
  await list.locator("[data-ready-turn=mine]").waitFor();
  if (summarized && !automatic) {
    assert.deepEqual(await list.locator("button").allTextContents(), ["Первый ответ", "Ещё ответы"]);
    await list.getByRole("button", { name: "Ещё ответы" }).click();
    await list.locator("[data-ready-turn=sub-two]").waitFor();
  }
  if (!summarized || !automatic) {
    assert.deepEqual(await list.locator("button").allTextContents(), ["Первый ответ", "Второй ответ?", "Межпоточный ответ", "Межпоточный ответ"]);
  }
  const visible = id => page.evaluate(id => {
    const r = document.querySelector('[data-chat-log] [data-role=agent][data-turn-id="' + id + '"]').getBoundingClientRect();
    const v = document.querySelector("[data-chat-scroll]").getBoundingClientRect();
    return r.top < v.bottom && r.bottom > v.top;
  }, id);
  assert.equal(await visible("mine"), true);
  assert.equal(reads.length, 0);
  if (automatic) {
    const setting = page.getByRole("group", { name: "Снятие отметок готовых ответов" });
    const auto = setting.getByRole("button", { name: "Авто", exact: true });
    const manual = setting.getByRole("button", { name: "Ручное" });
    const end = turn => page.locator(`[data-chat-log] [data-turn-id="${turn}"] > [data-answer-end]`);
    await end("mine").evaluate(node => node.scrollIntoView({ block: "center" }));
    await list.locator("[data-ready-turn=mine]").waitFor({ state: "detached" });
    assert.deepEqual(reads.map(read => read.final.turnId), ["mine"]);
    await page.locator('[data-panel-open="settings"]:visible').first().click();
    assert.equal(await auto.getAttribute("aria-pressed"), "true");
    await manual.click();
    assert.equal(await manual.getAttribute("aria-pressed"), "true");
    assert.equal(await auto.getAttribute("aria-pressed"), "false");
    await page.locator("[data-settings-panel] [data-panel-close]").click();
    await page.locator("[data-settings-panel]").waitFor({ state: "hidden" });
    await end("sub-one").evaluate(node => node.scrollIntoView({ block: "center" }));
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(reads.map(read => read.final.turnId), ["mine"]);
    assert.equal(await page.evaluate(() => localStorage.getItem("agent-hub.ready-read-mode")), "manual");
    await page.locator('[data-panel-open="settings"]:visible').first().click();
    await auto.click();
    await page.locator("[data-settings-panel] [data-panel-close]").click();
    await page.waitForFunction(() => window.__secondQueuedRead);
    await list.locator("[data-ready-turn=sub-one]").waitFor({ state: "detached" });
    assert.deepEqual(reads.map(read => read.final.turnId), ["mine", "sub-one"]);
    assert.deepEqual((await service.snapshot()).tasks[1].readyAnswers.map(answer => answer.turnId), ["sub-two"]);
    assert.deepEqual(errors, []);
    return;
  }
  await page.locator("[data-chat-scroll]").evaluate(scroll => { scroll.scrollTop = scroll.scrollHeight; });
  assert.equal(await visible("mine"), false);
  await list.locator("button").first().click();
  await list.locator("[data-ready-turn=mine]").waitFor({state:"detached"});
  assert.equal(await visible("mine"), true);
  assert.equal(await list.locator("button").first().getAttribute("data-ready-turn"), "mine-next");
  assert.deepEqual(reads.map(read => read.final.turnId), ["mine"]);
  if (!running) {
    const down = page.getByRole("button", { name: "Прокрутить чат вниз", exact: true });
    assert.equal(await down.innerText(), "Вниз");
    let releaseRead;
    holdRead = new Promise(resolve => { releaseRead = resolve; });
    t.after(releaseRead);
    await down.click();
    await page.waitForFunction(() => {
      const scroll = document.querySelector("[data-chat-scroll]");
      return scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 2;
    });
    assert.deepEqual(reads.map(read => read.final.turnId), ["mine", "sub-two"]);
    const updatedAt = "2026-11-24T08:06:00Z";
    await terminals.commit({ provider: entry.provider, threadId: entry.threadId, turnId: "late",
      status: "completed", finalAnswer: "New answer", lastMessage: { text: "New answer", updatedAt }, payload: {} });
    await applyFixtureSnapshot(page, wireSnapshot({ ...await service.snapshot(), version: "answer-after-down" }));
    if (summarized) await list.getByRole("button", { name: "Ещё ответы" }).click();
    await list.locator("[data-ready-turn=late]").waitFor();
    releaseRead();
    await list.locator("[data-ready-turn=sub-two]").waitFor({state: "detached"});
    assert.deepEqual(await list.locator("button").allTextContents(), ["New answer"]);
    assert.deepEqual((await service.snapshot()).tasks[1].readyAnswers.map(final => final.turnId), ["late"]);
    assert.deepEqual(errors, []);
    return;
  }
  await list.getByRole("button", { name: "Второй ответ?", exact: true }).click();
  await list.locator("[data-ready-turn=mine-next]").waitFor({state:"detached"});
  assert.equal(await visible("mine-next"), true);
  await page.evaluate(() => { window.__loseQueueAck = true; });
  await list.locator("[data-ready-turn=sub-one]").click();
  await page.waitForFunction(() => window.__persistedQueueRead === true);
  await applyFixtureSnapshot(page, { ...await service.snapshot(), version: "partial-cursor" });
  await page.evaluate(() => { window.__loseQueueAck = false; });
  await list.locator("[data-ready-turn=sub-one]").waitFor({state:"detached"});
  assert.equal(await visible("sub-one"), true);
  assert.deepEqual(await list.locator("button").allTextContents(), ["Межпоточный ответ"]);
  assert.equal((await service.markTaskRead(reads[2])).marked, true);
  assert.equal(store.get({accountId:"local",provider:entry.provider,threadId:entry.threadId}).answerTurnId, "sub-one");
  const late = {...first, version:"late-before-click"};
  await applyFixtureSnapshot(page, late);
  assert.equal(await list.locator("button").count(), 1);
  const working = page.locator("[data-chat-scroll-down][data-working]");
  await working.click();
  await list.locator("button").waitFor({state:"detached"});
  assert.equal(await working.isVisible(), true);
  await page.waitForFunction(() => { const p=document.querySelector("[data-chat-scroll]"); return p.scrollHeight-p.clientHeight-p.scrollTop<2; });
  assert.deepEqual(reads.map(r => r.final.turnId), ["mine","mine-next","sub-one","sub-two"]);
  assert.equal((await service.snapshot()).tasks[1].unread,false);
  assert.deepEqual(errors,[]);

});
