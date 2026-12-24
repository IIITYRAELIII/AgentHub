import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { DesktopSystemService } from "../../src/interfaces/desktop/desktop-system-service.mjs";
import { fitTaskHistoryPayload } from "../../src/domain/response-budget.mjs";
import { DesktopTaskService } from "../../src/interfaces/desktop/desktop-task-service.mjs";
import { createDesktopTaskHistoryFactory } from "../../src/interfaces/desktop/desktop-task-history.mjs";

const workspaceId = "workspace-1";
const current = { provider: "codex", threadId: "thread-a", streamId: "stream-a", workspaceId };
const former = { ...current, threadId: "thread-old" };
const other = { ...current, threadId: "thread-b", streamId: "stream-b" };
const turn = (suffix, day, text = "workspace needle") => ({
  id: "turn-" + suffix,
  status: "completed",
  completed: true,
  startedAt: `2026-09-${day}T01:00:00Z`,
  completedAt: `2026-09-${day}T01:01:00Z`,
  messages: [{ role: "user", itemId: `user-${suffix}`, text: "Question " + suffix },
    { role: "agent", itemId: `hit-${suffix}`, phase: "commentary", text: text + " " + suffix },
    { role: "agent", itemId: `final-${suffix}`, phase: "final_answer", text: "Answer " + suffix }],
});

async function fixture(t, surface, { preload = false, unaddressedItems = false, links = false } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "hub556-search-"));
  const store = new LocalTaskSyncStore({ filePath: path.join(dir, "sync.json"), databaseFile: path.join(dir, "journal.sqlite"), historyLimit: 20 });
  const browser = await launchBrowser();
  const indexing = Promise.withResolvers();
  const releaseIndex = indexing.resolve;
  const release = [];
  let search;
  t.after(async () => {
    releaseIndex();
    for (const open of release) open();
    try { await browser.close(); } finally {
      try { await search?.messageSearchIndexTail; } finally {
        store.close();
        await rm(dir, { recursive: true, force: true });
      }
    }
  });
  await store.load();
  const historical = turn("historical", "01");
  const intermediate = turn("intermediate", "02");
  const currentTurns = Array.from({ length: unaddressedItems ? 4 : 42 }, (_, i) => turn("recent-" + i, "03"));
  if (preload) {
    currentTurns[22].messages[0].text = "indexed user target";
    currentTurns[23].messages.unshift({ role: "user", itemId: "extra-user", text: "Another user item" });
  }
  if (unaddressedItems) {
    historical.messages.splice(2, 0, { role: "agent", itemId: "", text: "Unaddressed note" });
    intermediate.startedAt = "2026-09-01T00:00:00Z";
    intermediate.completedAt = "2026-09-01T00:01:00Z";
    intermediate.messages[0].itemId = "";
  }
  const otherTurn = turn("other", "04");
  if (links) {
    currentTurns.at(-1).messages.at(-1).text += [
      "[Старый ход](http://127.0.0.1:8787/#/chat/codex/thread-old/turn/thread-old/turn-historical)",
      "[Сообщение в другом чате](#/chat/codex/thread-b/turn/thread-b/turn-other/message/agent/hit-other)",
      "[Внешняя ссылка](https://external.example/#/chat/codex/thread-b/turn/thread-b/turn-other)",
    ].map(link => "\n\n" + link).join("");
    historical.messages.at(-1).text += "\n\n[Из старого хода](#/chat/codex/thread-b/turn/thread-b/turn-other/message/agent/hit-other)";
  }
  await store.recordHistory(former, [historical]);
  await store.recordHistory(current, [intermediate, ...currentTurns]);
  await store.recordHistory(other, [otherTurn]);
  store.markMessageSearchThread(former);
  store.markMessageSearchThread(current);
  if (links) store.markMessageSearchThread(other);
  assert.equal(store.history(current).some(item => item.id === intermediate.id), unaddressedItems);
  const model = snapshot();
  model.workspaces[0].streams[0].threads = [current, former];
  model.workspaces[0].streams[1].threads = [other];
  search = new DesktopSystemService({
    workspaceHierarchy: () => model.workspaces,
    searchMessages: args => store.searchMessages(args),
    messageSearchStatus: refs => store.messageSearchStatus(refs),
    markMessageSearchThread: (ref, status) => store.markMessageSearchThread(ref, status),
    refreshHistory: () => indexing.promise,
  });
  const calls = [];
  const responses = [];
  const held = new Map();
  let unavailableItem = null;
  const threadsForStream = id => id === current.streamId ? [former, current] : [other];
  const taskHistory = createDesktopTaskHistoryFactory({
    selection: { activeProvider: () => current.provider, threadId: () => current.threadId, chatId: () => null },
    catalog: { entries: () => [current, other], threadsForStream },
    historyReader: {
      readPage: (refs, params) => store.historyPage(refs, params),
      readTurn: identity => store.historyTurn(identity),
    },
    runs: { forTask: () => null },
    responseBudget: { fit: fitTaskHistoryPayload },
  });
  const desktop = new DesktopTaskService({
    catalog: () => [current, other],
    refreshCatalog: async () => [current, other],
    threadsForStream,
    currentThread: id => id === current.streamId ? current : other,
    samePath: (a, b) => a === b,
    searchMessage: params => params.itemId === unavailableItem ? null : store.searchMessage(params),
    readTurn: async identity => {
      if (!links || identity.threadId !== former.threadId || identity.turnId !== historical.id) return null;
      const item = store.historyTurn(identity);
      return {
        threadId: identity.threadId, prompt: item.messages[0].text, body: item.messages.at(-1).text,
        status: item.status, startedAt: item.startedAt, completedAt: item.completedAt,
      };
    },
    taskHistory,
    commandTaskTarget: args => args,
    dispatchCommand: async (_command, args) => ({
      ...model, selected: { ...model.selected, ...args }, tasks: model.tasks.map(task => ({
        ...task, selected: task.streamId === args.streamId,
      })),
    }),
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(5_000);
  await page.exposeFunction("__hub556Control", async ({ action, params }) => {
    try {
      if (action === "workspace-message-search") return { ok: true, result: await search.workspaceMessageSearch(params) };
      calls.push(params);
      const result = await desktop.openTurn(params);
      if (params.preferFastFocus) {
        assert.equal(result.snapshotDeferred, true);
        assert.equal(result.historyContextDeferred, true);
        assert.ok(result.history.items.length <= 1);
      }
      if (held.has(params.itemId)) await held.get(params.itemId);
      const streamId = params.streamId ?? (params.taskThreadId === other.threadId ? other.streamId : current.streamId);
      assert.equal(result.history.streamId, streamId);
      assert.equal(result.history.threadId, streamId === current.streamId ? current.threadId : other.threadId);
      if (params.itemId === "hit-historical") {
        assert.equal(result.history.items.some(turn => turn.id === params.turnId), unaddressedItems);
        assert.equal(result.history.focusedItem?.id, params.turnId);
        assert.equal(result.history.focusedItem?.threadId, former.threadId);
        if (unaddressedItems) {
          assert.ok(result.history.focusedItem.messages.some(message => !message.itemId && message.text === "Unaddressed note"));
          const neighbor = result.history.items.find(turn => turn.threadId === current.threadId && turn.id === intermediate.id);
          assert.ok(neighbor?.messages.some(message => !message.itemId && message.role === "user"));
        }
      }
      responses.push(result.focusedMessage?.itemId ?? result.focusedTurn.turnId);
      return { ok: true, result };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
  const fixtureHistory = preload ? await taskHistory({ ...current, limit: 20, refreshSource: false }) : null;
  const diagnostics = await openFixture(page, {
    fixtureSnapshot: model, fixtureHistory, surface, directTransport: surface === "web",
  });
  await page.evaluate(() => {
    const bridge = window.__fixtureBridge;
    const post = bridge.postMessage.bind(bridge);
    window.__hub556Sent = [];
    window.__hub556Delivered = [];
    bridge.postMessage = message => {
      if (!["workspace-message-search", "workspace-message-open", "open-turn"].includes(message.action)) return post(message);
      if (message.action === "workspace-message-open") window.__hub556Sent.push(message.params.itemId);
      void window.__hub556Control(message).then(outcome => {
        if (message.action === "workspace-message-open") {
          window.__hub556Delivered.push({ itemId: message.params.itemId, ok: outcome.ok });
        }
        window.dispatchEvent(new MessageEvent("message", {
          data: { ...outcome, id: message.id, type: "agenthub:control-result" },
        }));
      });
    };
  });
  const dialog = page.locator("[data-workspace-message-search]");
  const hit = suffix => dialog.getByRole("button").filter({ hasText: "workspace needle " + suffix });
  const target = suffix => page.locator(`[data-chat-log] [data-item-id="hit-${suffix}"]`);
  const find = async () => {
    await page.locator("[data-workspace-message-search-toggle]").click();
    await dialog.locator("[data-workspace-message-search-input]").fill("workspace needle");
    await dialog.locator("[data-workspace-message-search-result]").first().waitFor();
    assert.match(await dialog.locator("[data-workspace-message-search-status]").textContent(), /2.*3/);
  };
  return { page, dialog, hit, target, find, calls, responses, diagnostics,
    unavailable: itemId => { unavailableItem = itemId; },
    hold: itemId => {
      const gate = Promise.withResolvers();
      held.set(itemId, gate.promise);
      release.push(gate.resolve);
      return gate.resolve;
    },
  };
}

async function exactTarget(f, suffix, provider, threadId) {
  const item = f.target(suffix);
  await item.waitFor();
  assert.equal(await item.getAttribute("data-provider"), provider);
  assert.equal(await item.getAttribute("data-thread-id"), threadId);
  assert.equal(await item.evaluate((node) => {
    const chat = node.closest("[data-chat-scroll]").getBoundingClientRect();
    const box = node.getBoundingClientRect();
    return document.activeElement === node && box.top < chat.bottom && box.bottom > chat.top;
  }), true, "the exact item owns focus and intersects the chat viewport");
  assert.equal(await f.dialog.isVisible(), false);
  assert.deepEqual(f.diagnostics, []);
}

async function assertHistoricalOrder(f) {
  const messages = f.page.locator('[data-chat-log] [data-thread-id="thread-old"][data-item-id]');
  assert.deepEqual(await messages.evaluateAll(nodes => nodes.map(node => node.dataset.itemId)),
    ["user-historical", "hit-historical", "final-historical"]);
}

for (const surface of ["web", "vscode"]) {
  test(`workspace search opens a former Thread from page two while indexing in ${surface}`, { timeout: 40_000 }, async t => {
    const f = await fixture(t, surface);
    await f.find();
    const firstHit = f.dialog.locator("[data-workspace-message-search-result]").first();
    const input = f.dialog.locator("[data-workspace-message-search-input]");
    assert.equal(await firstHit.getAttribute("title"), "Открыть сообщение");
    await f.page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 42 }));
    assert.equal(await firstHit.getAttribute("title"), "Open message");
    assert.equal(await input.inputValue(), "workspace needle");
    assert.equal(await input.evaluate(element => element === document.activeElement), true);
    await f.dialog.locator("[data-workspace-message-search-more]").click();
    await f.hit("historical").click();
    await exactTarget(f, "historical", former.provider, former.threadId);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].itemId, "hit-historical");
    assert.equal(f.calls[0].taskThreadId, former.threadId);
    assert.deepEqual(f.responses, ["hit-historical"]);
    await assertHistoricalOrder(f);
  });

  test(`workspace search ignores unaddressed items in other turns as order anchors in ${surface}`, { timeout: 40_000 }, async t => {
    const f = await fixture(t, surface, { unaddressedItems: true });
    await f.find();
    await f.hit("historical").click();
    await exactTarget(f, "historical", former.provider, former.threadId);
    await assertHistoricalOrder(f);
  });
}

test("workspace search coalesces a double click and renders an old indexed item beyond the chat tail", { timeout: 40_000 }, async t => {
  const f = await fixture(t, "web");
  await f.find();
  await f.dialog.locator("[data-workspace-message-search-more]").click();
  const release = f.hold("hit-intermediate");
  await f.hit("intermediate").dblclick();
  await f.page.waitForFunction(() => window.__hub556Sent.length > 0);
  assert.deepEqual(await f.page.evaluate(() => window.__hub556Sent), ["hit-intermediate"],
    "a double click starts one pending transition");
  release();
  await exactTarget(f, "intermediate", current.provider, current.threadId);
});

test("workspace search preserves results on an unavailable hit and commits only the newest click", { timeout: 40_000 }, async t => {
  const f = await fixture(t, "vscode");
  await f.find();
  const oldHit = f.hit("recent-41");
  f.unavailable("hit-other");
  await f.hit("other").click();
  await f.page.locator("[data-toast]").filter({ hasText: /не найдено в индексе/u }).waitFor();
  assert.equal(await f.dialog.isVisible(), true);
  const release = f.hold("hit-recent-41");
  await oldHit.click();
  await f.page.waitForFunction(() => window.__hub556Sent.includes("hit-recent-41"));
  f.unavailable(null);
  await f.hit("other").press("Enter");
  await exactTarget(f, "other", other.provider, other.threadId);
  release();
  await f.page.waitForFunction(() => window.__hub556Delivered.some(value => value.itemId === "hit-recent-41" && value.ok));
  assert.ok((await f.page.evaluate(() => location.hash)).includes("thread-b"));
  await f.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await f.target("recent-41").count(), 0);
  assert.deepEqual(f.responses, ["hit-other", "hit-recent-41"]);
});

test("workspace search retains the indexed item beside another agent message in the same turn", { timeout: 40_000 }, async t => {
  const f = await fixture(t, "web");
  await f.find();
  await f.hit("other").click();
  await f.page.waitForFunction(() => window.__hub556Delivered.some(value => value.itemId === "hit-other" && value.ok));
  assert.deepEqual(f.responses, ["hit-other"]);
  await exactTarget(f, "other", other.provider, other.threadId);
  assert.equal(await f.page.locator("[data-chat-log] [data-item-id=final-other]").count(), 1);
});

test("workspace search renders a user hit from an unchanged cached page beyond the DOM tail", { timeout: 40_000 }, async t => {
  const f = await fixture(t, "web", { preload: true });
  await f.page.locator("[data-chat-log] [data-item-id=final-recent-22]").waitFor();
  const target = f.page.locator("[data-chat-log] [data-item-id=user-recent-22]");
  assert.equal(await target.count(), 0);
  await f.page.locator("[data-workspace-message-search-toggle]").click();
  await f.dialog.locator("[data-workspace-message-search-input]").fill("indexed user target");
  await f.dialog.getByRole("button").filter({ hasText: "indexed user target" }).click();
  await target.waitFor();
  assert.equal(await target.getAttribute("data-role"), "user");
  assert.equal(await target.evaluate(node => document.activeElement === node), true);
  assert.deepEqual(f.responses, ["user-recent-22"]);
  assert.deepEqual(f.diagnostics, []);
});

test("chat Markdown links focus retained turns and exact messages in the current page", { timeout: 35_000 }, async (t) => {
  const f = await fixture(t, "web", { links: true, preload: true });
  const external = f.page.getByRole("link", { name: "Внешняя ссылка" });
  await external.waitFor();
  assert.equal(await external.getAttribute("target"), "_blank");
  const pages = f.page.context().pages().length;
  const oldLink = f.page.getByRole("link", { name: "Старый ход" });
  assert.equal(await oldLink.getAttribute("target"), null);
  await oldLink.click();
  const old = f.page.locator('[data-chat-log] [data-thread-id="thread-old"][data-turn-id="turn-historical"]');
  await old.first().waitFor();
  assert.equal(await old.evaluateAll(nodes => nodes.includes(document.activeElement)), true);
  assert.equal(f.calls.at(-1).turnId, "turn-historical");
  assert.equal(f.page.context().pages().length, pages);
  await f.page.getByRole("link", { name: "Из старого хода" }).click();
  await exactTarget(f, "other", "codex", "thread-b");
  assert.equal(f.calls.at(-1).itemId, "hit-other");
  assert.equal(f.calls.at(-1).role, "agent");
  assert.equal(f.calls.at(-1).preferFastFocus, true);
  assert.match(new URL(f.page.url()).hash, /\/message\/agent\/hit-other$/u);
  assert.equal(f.page.context().pages().length, pages);
});

for (const supersede of [false, true]) {
  test(`hidden addressed navigation ${supersede ? "drops superseded context" : "loads context once when shown"}`,
    { timeout: 35_000 }, async (t) => {
      const { page } = await fixture(t, "web", { links: true, preload: true });
      await page.evaluate(() => {
        let hidden = false;
        Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => hidden ? "hidden" : "visible" });
        window.__setAddressedVisibility = (visible) => {
          hidden = !visible;
          document.dispatchEvent(new Event("visibilitychange"));
        };
        window.__addressedContextReads = [];
        const bridge = window.__fixtureBridge;
        const post = bridge.postMessage.bind(bridge);
        bridge.postMessage = (message) => {
          if (message.action === "task-history" && message.params.streamId === "stream-b") {
            window.__addressedContextReads.push(message.params.threadId);
          }
          return post(message);
        };
        const hideOnFocus = (event) => {
          if (event.target.dataset.itemId !== "hit-other") return;
          document.removeEventListener("focusin", hideOnFocus);
          requestAnimationFrame(() => window.__setAddressedVisibility(false));
        };
        document.addEventListener("focusin", hideOnFocus);
      });
      await page.getByRole("link", { name: "Сообщение в другом чате" }).click();
      await page.waitForFunction(() => document.hidden);
      assert.deepEqual(await page.evaluate(() => window.__addressedContextReads), []);
      if (supersede) {
        await page.evaluate(() => { location.hash = "#/chat/codex/thread-a"; });
        await page.waitForURL(/\/thread-a$/u);
      }
      await page.evaluate(() => {
        window.__setAddressedVisibility(true);
        return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      if (!supersede) await page.waitForFunction(() => window.__addressedContextReads.length > 0);
      await page.evaluate(() => {
        window.__setAddressedVisibility(false);
        window.__setAddressedVisibility(true);
        return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      assert.deepEqual(await page.evaluate(() => window.__addressedContextReads), supersede ? [] : ["thread-b"]);
    });
}
