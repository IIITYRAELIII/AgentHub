import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DesktopReadModelService } from "../../src/interfaces/desktop/desktop-read-model-service.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { TaskReadStateStore, taskHasUnreadAnswer } from "../../src/infrastructure/persistence/task-read-state-store.mjs";
import { launchBrowser, openFixture, snapshot, applyFixtureSnapshot } from "./composer-production.fixture.mjs";

for (const running of [false, true]) test(`${running ? "running tail acknowledges the observed prefix" : "idle Down scrolls and preserves the unread queue"}`, async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "hub-ready-queue-"));
  const terminals = new ProviderTurnTerminalStore({ dataDir });
  const store = new TaskReadStateStore({ dataDir });
  await store.initialize();
  const browser = await launchBrowser();
  t.after(async () => { await browser.close(); await store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const entry = { ...snapshot().tasks[1], running, run: running ? { operationKind: "user-turn", turnId: "working",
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
  const history = { provider: entry.provider, threadId: entry.threadId, streamId: entry.streamId, start: 0,
    end: items.length, total: items.length, version: "queued", items };
  const page = await browser.newPage();
  const reads = [];
  let holdRead;
  await page.exposeFunction("__queueRead", async p => {
    reads.push(p);
    if (holdRead) await holdRead;
    return service.markTaskRead(p);
  });
  const errors = await openFixture(page, {fixtureSnapshot: first});
  await page.evaluate(history => {
    const bridge = window.__agentHubVscode, original = bridge.postMessage;
    bridge.postMessage = m => {
      const respond = result => window.dispatchEvent(new MessageEvent("message", {
        data: { type: "agenthub:control-result", id: m.id, ok: true, result } }));
      if (m.action === "mark-task-read") {
        void window.__queueRead(m.params).then(result => {
          if (!window.__loseQueueAck) respond(result);
          else window.__persistedQueueRead = true;
        });
        return;
      }
      if (m.action === "open-turn") {
        const item = history.items.find(x => x.id === m.params.turnId);
        queueMicrotask(() => respond({history, snapshot: null, snapshotDeferred: true,
          focusedTurn: {turnId: item.id, provider: history.provider, taskThreadId: history.threadId,
            turnThreadId: history.threadId, answer: item.answer, status: item.status, terminalRevision: 1, completedAt: item.completedAt} }));
        return;
      }
      if (m.params?.streamId === history.streamId) window.__agentHubFixture.history = history;
      original(m);
    };
  }, history);
  await page.locator('.stream-tabs-track [data-stream-tab-id="stream-b"]').click();
  const list = page.locator("[data-chat-answer-list]");
  await list.locator("[data-ready-turn=mine]").waitFor();
  assert.deepEqual(await list.locator("button").allTextContents(), ["Первый ответ", "Второй ответ?", "Межпоточный ответ", "Межпоточный ответ"]);
  const visible = id => page.evaluate(id => {
    const r = document.querySelector('[data-chat-log] [data-role=agent][data-turn-id="' + id + '"]').getBoundingClientRect();
    const v = document.querySelector("[data-chat-scroll]").getBoundingClientRect();
    return r.top < v.bottom && r.bottom > v.top;
  }, id);
  assert.equal(await visible("mine"), true);
  assert.equal(reads.length, 0);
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
    await down.click();
    await page.waitForFunction(() => {
      const scroll = document.querySelector("[data-chat-scroll]");
      return scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 2;
    });
    const pendingIds = ["mine-next", "sub-one", "sub-two"];
    assert.deepEqual(reads.map(read => read.final.turnId), ["mine"]);
    assert.deepEqual((await service.snapshot()).tasks[1].readyAnswers.map(answer => answer.turnId), pendingIds);
    await applyFixtureSnapshot(page, { ...await service.snapshot(), version: "idle-after-down" });
    assert.deepEqual(await list.locator("button").evaluateAll(buttons => buttons.map(button => button.dataset.readyTurn)), pendingIds);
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
  let releaseRead;
  holdRead = new Promise(resolve => { releaseRead = resolve; });
  t.after(releaseRead);
  await working.click();
  const updatedAt = "2026-11-24T08:06:00Z";
  await terminals.commit({ provider: entry.provider, threadId: entry.threadId, turnId: "late",
    status: "completed", finalAnswer: "New answer", lastMessage: { text: "New answer", updatedAt }, payload: {} });
  await applyFixtureSnapshot(page, { ...await service.snapshot(), version: "answer-after-running-click" });
  await list.locator("[data-ready-turn=late]").waitFor();
  releaseRead();
  await list.locator("[data-ready-turn=sub-two]").waitFor({state:"detached"});
  assert.deepEqual(await list.locator("button").allTextContents(), ["New answer"]);
  assert.equal(await working.isVisible(), true);
  await page.waitForFunction(() => { const p=document.querySelector("[data-chat-scroll]"); return p.scrollHeight-p.clientHeight-p.scrollTop<2; });
  assert.deepEqual(reads.map(r => r.final.turnId), ["mine","mine-next","sub-one","sub-two"]);
  assert.deepEqual((await service.snapshot()).tasks[1].readyAnswers.map(answer => answer.turnId), ["late"]);
  assert.deepEqual(errors,[]);

});
