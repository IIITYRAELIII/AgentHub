import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, writeFile, readFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { bridgeCalls, launchBrowser, openFixture, snapshot, task } from "./composer-production.fixture.mjs";
import { openClientEventFixture } from "./client-event.fixture.mjs";
import { fitTaskHistoryPayload } from "../../src/domain/response-budget.mjs";
import { TaskReadStateStore, taskHasUnreadAnswer } from "../../src/infrastructure/persistence/task-read-state-store.mjs";
import { DesktopReadModelService } from "../../src/interfaces/desktop/desktop-read-model-service.mjs";

const assetOverrides = process.env.AGENT_HUB_TEST_OVERRIDE_WEB_APP_ROOT
  ? Object.fromEntries(await Promise.all(["app.js", "hub-client.js"].map(async name => [name,
    await readFile(path.join(process.env.AGENT_HUB_TEST_OVERRIDE_WEB_APP_ROOT, name)),
  ]))) : {};

const history = (suffix, revision = 1) => ({
  streamId: `stream-${suffix}`, provider: "codex", threadId: `thread-${suffix}`,
  start: 0, end: 12, total: 12, messageTotal: 24, nextBefore: null,
  version: `history-${suffix}-${revision}`,
  items: Array.from({ length: 12 }, (_, index) => ({
    id: `turn-${suffix}-${index}`, completed: true, terminalRevision: revision,
    messages: [{ role: "user", itemId: `user-${suffix}-${index}`, text: `Question ${suffix}/${index}` },
      { role: "agent", itemId: `final-${suffix}-${index}`, phase: "final",
        text: `Loaded answer ${suffix}/${index}${revision > 1 ? ` revision ${revision}` : ""}\n\n${"Retained complete text. ".repeat(30)}` }],
  })),
});

for (const surface of ["web", "vscode"]) {
  test(`repeated active Workspace and Stream preserve the chat in ${surface}`, { timeout: 30_000 }, async t => {
    const browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const traces = [];
    try {
      const fixtureSnapshot = snapshot();
      fixtureSnapshot.tasks.push({
        ...task("stream-c"), workspaceId: "workspace-2", workspaceName: "Other workspace",
      });
      fixtureSnapshot.workspaces.push({
        id: "workspace-2", name: "Other workspace", kind: "project",
        streams: [{ id: "stream-c", name: "Stream C", ordinal: 1, threads: [{ id: "thread-c" }] }],
      });
      const errors = await openFixture(page, {
        surface, fixtureSnapshot, fixtureHistory: history("a"), initialHash: "#/chat/stream/stream-a", assetOverrides,
        beforeNavigation: () => page.route("**/api/command-trace/client-events", async route => {
          traces.push(...route.request().postDataJSON().events);
          await route.fulfill({ json: { ok: true } });
        }),
      });
      const log = page.locator("[data-chat-log]");
      const anchor = log.locator('[data-turn-id="turn-a-5"]').first();
      const composer = page.locator("[data-composer-input]").first();
      const tab = suffix => page.locator(`.stream-tabs-track [data-stream-tab-id="stream-${suffix}"]`);
      const workspace = page.locator('[data-workspace-select="workspace-1"]').first();
      await anchor.waitFor();
      await composer.fill("Draft to keep");
      await anchor.evaluate(node => {
        const scroll = document.querySelector("[data-chat-scroll]");
        scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
        scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
        window.__repeatChatProbe = { node, scroll, changes: 0 };
        new MutationObserver(records => { window.__repeatChatProbe.changes += records.length; })
          .observe(node.parentNode, { childList: true });
      });
      const state = () => anchor.evaluate(node => {
        const probe = window.__repeatChatProbe;
        return { preserved: probe.node === node, scrollTop: probe.scroll.scrollTop, changes: probe.changes };
      });
      const requests = async () => ({
        select: (await bridgeCalls(page, "select-task")).length,
        history: (await bridgeCalls(page, "task-history")).length,
        open: (await bridgeCalls(page, "open-task")).length,
      });
      const settle = async () => {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await page.waitForFunction(() => window.AgentHubCommandTrace.diagnostics().paintPending === 0);
        for (let batch = 0; batch < 16; batch++) {
          await page.waitForFunction(() => !window.AgentHubCommandTrace.diagnostics().flushing);
          await page.evaluate(() => window.AgentHubCommandTrace.flush());
          if (await page.evaluate(() => window.AgentHubCommandTrace.diagnostics().pending === 0)) break;
        }
      };
      await settle();
      const original = await state();
      assert.ok(original.scrollTop > 0);
      const measurements = [];
      for (const [action, target] of [["workspace", workspace], ["stream", tab("a")]]) {
        const before = await requests();
        const traceIndex = traces.length;
        await target.click();
        await settle();
        const after = await requests();
        const clickTraces = traces.slice(traceIndex);
        const events = clickTraces.filter(event => event.stage === "ui-render" && event.outcome === "succeeded");
        const entry = {
          action, select: after.select - before.select, history: after.history - before.history,
          open: after.open - before.open,
          chat: events.filter(event => event.metadata?.action === "chat").length,
          paint: events.filter(event => ["stream-shell-paint", "history-page-paint"].includes(event.metadata?.action)).length,
        };
        const click = clickTraces.find(event => event.metadata?.action === action && event.metadata.trigger === "click");
        measurements.push({ ...entry, correlated: clickTraces.some(event => Boolean(click)
          && event.commandId === click.commandId && event.metadata?.action === `${action}-open`) });
        t.diagnostic(JSON.stringify({ surface, ...entry, clickId: click?.commandId }));
        assert.deepEqual(await state(), original);
        assert.equal(await composer.inputValue(), "Draft to keep");
      }
      assert.deepEqual(measurements, ["workspace", "stream"].map(action => ({
        action, select: 0, history: 0, open: 0, chat: 0, paint: 0, correlated: true,
      })));

      const previousSelection = (await requests()).select;
      const traceIndex = traces.length;
      await tab("b").click();
      await page.waitForFunction(() => document.querySelector("[data-chat-log]").dataset.messageOwnerKey === "stream-b");
      await settle();
      assert.ok((await requests()).select > previousSelection);
      const switchTrace = traces.slice(traceIndex);
      const switchId = switchTrace.find(event => event.metadata?.action === "stream-open")?.commandId;
      assert.ok(switchId);
      assert.ok(switchTrace.some(event => event.commandId === switchId && event.metadata?.action === "history-page-paint"));
      assert.ok((await bridgeCalls(page, "task-history")).some(call =>
        call.params.streamId === "stream-b" && call.params.clientTraceId === switchId));
      await page.locator('[data-workspace-select="workspace-2"]').first().click();
      await page.waitForFunction(() => document.querySelector("[data-chat-log]").dataset.messageOwnerKey === "stream-c");
      await workspace.click();
      await page.waitForFunction(() => document.querySelector("[data-chat-log]").dataset.messageOwnerKey === "stream-b");
      await tab("a").click();
      await anchor.waitFor();
      assert.equal(await composer.inputValue(), "Draft to keep");
      assert.deepEqual(errors, []);
    } finally {
      await page.unrouteAll({ behavior: "wait" });
      await browser.close();
    }
  });
}

for (const action of ["workspace", "stream"]) {
  test(`repeated ${action} selection retries an explicitly refused switch`, { timeout: 30_000 }, async () => {
    const browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const fixtureSnapshot = snapshot();
    if (action === "workspace") {
      Object.assign(fixtureSnapshot.tasks[1], { workspaceId: "workspace-2", workspaceName: "Other workspace" });
      const [streamB] = fixtureSnapshot.workspaces[0].streams.splice(1);
      fixtureSnapshot.workspaces.push({
        id: "workspace-2", name: "Other workspace", kind: "project", streams: [streamB],
      });
    }
    try {
      const errors = await openFixture(page, {
        fixtureSnapshot, fixtureHistory: history("a"), initialHash: "#/chat/stream/stream-a",
        assetOverrides, followSelection: true,
      });
      const log = page.locator("[data-chat-log]");
      await log.locator('[data-turn-id="turn-a-11"]').first().waitFor();
      await page.evaluate(b => {
        const fixture = window.__agentHubFixture;
        const bridge = window.__agentHubVscode;
        const post = bridge.postMessage.bind(bridge);
        window.__refusedSelection = [];
        bridge.postMessage = message => {
          if (message.params?.streamId === "stream-b") {
            if (message.action === "task-history") fixture.history = b;
            if (message.action === "select-task") {
              const requests = window.__refusedSelection;
              requests.push(message);
              if (requests.length === 1) return; // Hold an older response across a newer attempt.
              if (requests.length === 2) {
                queueMicrotask(() => window.dispatchEvent(new MessageEvent("message", { data: {
                  type: "agenthub:control-result", id: message.id, ok: false, error: "Fixture selection refused",
                } })));
                return;
              }
            }
          }
          return post(message);
        };
      }, history("b"));
      const target = action === "workspace" ? page.locator('[data-workspace-select="workspace-2"]').first()
        : page.locator('.stream-tabs-track [data-stream-tab-id="stream-b"]');
      await target.click();
      await log.locator('[data-turn-id="turn-b-11"]').first().waitFor();
      await target.click();
      await page.getByText("Fixture selection refused", { exact: true }).waitFor();
      await page.evaluate(() => {
        const [older] = window.__refusedSelection;
        window.dispatchEvent(new MessageEvent("message", { data: {
          type: "agenthub:control-result", id: older.id, ok: true,
          result: { selectionChanged: true, snapshotDeferred: true },
        } }));
      });
      assert.equal(await page.evaluate(() => window.__agentHubFixture.snapshot.selected.streamId), "stream-a");
      await target.click();
      await page.waitForFunction(() => window.__agentHubFixture.snapshot.selected.streamId === "stream-b");
      assert.equal(await page.evaluate(() => window.__refusedSelection.length), 3);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

test("a disjoint refresh keeps the visible reading anchor and pages through the gap", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const cursors = [];
  let total = 60;
  const turns = Array.from({ length: 91 }, (_, i) => ({
    id: `b-${i}`, completed: true, messages: [
      { role: "agent", phase: "final", itemId: `answer-${i}`, text: `Answer ${i}. ${"Sample paragraph. ".repeat(40)}` },
    ],
  }));
  try {
    const errors = await openClientEventFixture(page, { surface: "web", fixtureHistory: history("a"), assetOverrides });
    await page.route("**/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action !== "task-history" || params.streamId !== "stream-b") return route.fallback();
      const end = params.before ?? total;
      const start = Math.max(0, end - params.limit);
      if (params.before != null) cursors.push(params.before);
      return route.fulfill({ json: { ok: true, result: {
        provider: "codex", threadId: "thread-b", streamId: "stream-b",
        start, end, total, nextBefore: start || null, messageTotal: total,
        version: `tail-${total}`, items: turns.slice(start, end),
      } } });
    });
    const tab = suffix => page.locator(`.stream-tabs-track [data-stream-tab-id="stream-${suffix}"]`);
    const log = page.locator("[data-chat-log]");
    const load = page.locator("[data-history-load]");
    const anchor = log.locator('[data-turn-id="b-12"]').first();
    const offset = node => node.getBoundingClientRect().top
      - document.querySelector("[data-chat-scroll]").getBoundingClientRect().top;
    await tab("b").click();
    await log.locator('[data-turn-id="b-59"]').first().waitFor();
    await load.click();
    await anchor.evaluate(node => {
      const scroll = document.querySelector("[data-chat-scroll]");
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    });
    const initialOffset = await anchor.evaluate(offset);
    assert.ok(Math.abs(initialOffset) <= 2, "the reader is positioned at turn 12");
    await tab("a").click();
    await log.locator('[data-turn-id="turn-a-11"]').first().waitFor();
    total = 91;
    await tab("b").click();
    await log.locator('[data-turn-id="b-90"]').first().waitFor({ state: "attached" });
    const ids = () => page.evaluate(() => window.__clientProjectionFixture.messages["stream-b"].map(m => m.turnId));
    assert.deepEqual(await ids(), turns.filter((_, i) => i !== 60).map(turn => turn.id));
    assert.ok(Math.abs(await anchor.evaluate(offset) - initialOffset) <= 2, "same visible message and pixel offset");
    // The first click can reveal a virtualized local prefix. The next one
    // must request the missing interval using the newer range's cursor.
    if (!await log.locator('[data-turn-id="b-0"]').count()) {
      await load.evaluate(button => button.click());
      await log.locator('[data-turn-id="b-0"]').first().waitFor({ state: "attached" });
    }
    await load.evaluate(button => button.click());
    await page.waitForFunction(() => window.__clientProjectionFixture.messages["stream-b"].length === 91);
    assert.deepEqual(cursors, [30, 61]);
    assert.deepEqual(await ids(), turns.map(turn => turn.id));
    assert.ok(Math.abs(await anchor.evaluate(offset) - initialOffset) <= 2, "filling the gap keeps the reader in place");
    assert.equal(await page.evaluate(() => window.__clientProjectionFixture.pagination["stream-b"].hasOlder), false);
    if (process.env.AGENT_HUB_UI_EVIDENCE_DIR) {
      await mkdir(process.env.AGENT_HUB_UI_EVIDENCE_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.AGENT_HUB_UI_EVIDENCE_DIR, "retained-gap-loaded.png") });
    }
    assert.deepEqual(errors, []);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await browser.close();
  }
});

test("a metadata-only history refresh keeps the first visible chat and reading anchor", { timeout: 30_000 }, async t => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const initial = { ...history("b"), version: "first-page", itemsVersion: "items-1" };
  const refreshed = { ...initial, version: "metadata-only", messageTotal: 25 };
  const updated = { ...history("b", 2), version: "changed-page", itemsVersion: "items-2" };
  const selection = snapshot();
  selection.version = "selection-with-catalog-change";
  selection.tasks[0].selected = false;
  selection.tasks[1].selected = true;
  selection.tasks[1].workspaceName = "Workspace from selection";
  selection.workspaces[0].name = "Workspace from selection";
  Object.assign(selection.selected, { streamId: "stream-b", threadId: "thread-b" });
  const knownVersions = [];
  let releaseRefresh;
  const waitForRefresh = new Promise(resolve => { releaseRefresh = resolve; });
  let followups = 0;
  try {
    const errors = await openClientEventFixture(page, { surface: "web", fixtureHistory: history("a"), assetOverrides });
    await page.route(url => url.pathname === "/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action === "select-task" && params.streamId === "stream-b" && followups === 0) {
        return route.fulfill({ json: { ok: true, result: selection } });
      }
      if (action !== "task-history" || params.streamId !== "stream-b") return route.fallback();
      let result = initial;
      if (params.knownVersion) {
        knownVersions.push(params.knownVersion);
        if (++followups === 1) {
          await waitForRefresh;
          result = refreshed;
        } else result = updated;
      }
      return route.fulfill({ json: { ok: true, result } });
    });
    const tab = suffix => page.locator(`.stream-tabs-track [data-stream-tab-id="stream-${suffix}"]`);
    const log = page.locator("[data-chat-log]");
    await page.evaluate(() => {
      const setTasks = window.AgentHub.setTasks.bind(window.AgentHub);
      window.AgentHub.setTasks = (tasks, ...rest) => {
        if (tasks.some(task => task.workspaceName === "Workspace from selection")) {
          window.__selectionFollowedFirstFrame ??= Number.isFinite(window.__firstHistoryVisibleMs);
        }
        return setTasks(tasks, ...rest);
      };
      document.addEventListener("click", event => {
        if (!event.target.closest('[data-stream-tab-id="stream-b"]')) return;
        const click = performance.now();
        const observe = () => {
          const viewport = document.querySelector("[data-chat-scroll]");
          const answer = viewport?.querySelector('[data-turn-id="turn-b-11"].msg-agent');
          const box = answer?.getBoundingClientRect();
          const area = viewport?.getBoundingClientRect();
          if (box && box.bottom > area.top && box.top < area.bottom) {
            window.__firstHistoryVisibleMs = performance.now() - click;
          } else if (performance.now() - click < 5000) requestAnimationFrame(observe);
        };
        requestAnimationFrame(observe);
      }, { capture: true });
    });
    await tab("b").click();
    await page.waitForFunction(() => Number.isFinite(window.__firstHistoryVisibleMs));
    const anchor = log.locator('[data-turn-id="turn-b-5"]').first();
    await anchor.evaluate(node => {
      const scroll = document.querySelector("[data-chat-scroll]");
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      window.__historyBeforeMetadata = {
        messages: window.__clientProjectionFixture.messages["stream-b"],
        offset: node.getBoundingClientRect().top - scroll.getBoundingClientRect().top,
      };
    });
    releaseRefresh();
    await page.waitForFunction(() => window.__clientProjectionFixture.pagination["stream-b"]?.messageTotal === 25);
    await page.waitForFunction(() => typeof window.__selectionFollowedFirstFrame === "boolean");
    const result = await anchor.evaluate(node => ({
      firstVisibleMs: window.__firstHistoryVisibleMs,
      projectedAgain: window.__clientProjectionFixture.messages["stream-b"] !== window.__historyBeforeMetadata.messages,
      selectionFollowedFirstFrame: window.__selectionFollowedFirstFrame,
      anchorDelta: node.getBoundingClientRect().top - node.closest("[data-chat-scroll]").getBoundingClientRect().top
        - window.__historyBeforeMetadata.offset,
    }));
    t.diagnostic(JSON.stringify(result));
    await tab("a").click();
    await log.locator('[data-turn-id="turn-a-11"]').first().waitFor();
    await tab("b").click();
    await log.getByText("Loaded answer b/5 revision 2", { exact: false }).first().waitFor({ state: "attached" });
    assert.ok(knownVersions.includes("metadata-only"));
    assert.equal(result.projectedAgain, false);
    assert.equal(result.selectionFollowedFirstFrame, true);
    assert.ok(Math.abs(result.anchorDelta) <= 2);
    assert.deepEqual(errors, []);
  } finally {
    releaseRefresh();
    await page.unrouteAll({ behavior: "wait" });
    await browser.close();
  }
});

test("cold Workspace selection dispatches history before replacing the chat and finishes the catalog after paint",
  { timeout: 30_000 }, t => verifyColdWorkspaceSelection(t));

test("cold Workspace selection dispatches history before rendering its locally available messages",
  { timeout: 30_000 }, t => verifyColdWorkspaceSelection(t, { localMessages: true }));

async function verifyColdWorkspaceSelection(t, { localMessages = false } = {}) {
  const browser = await launchBrowser();
  const historyArrived = Promise.withResolvers();
  const releaseHistory = Promise.withResolvers();
  const releaseSelection = Promise.withResolvers();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const initial = snapshot();
    const second = initial.tasks[1];
    second.workspaceId = "workspace-2";
    second.workspaceName = "Other workspace";
    const stream = initial.workspaces[0].streams.pop();
    initial.workspaces.push({ id: second.workspaceId, name: second.workspaceName, kind: "project", streams: [stream] });
    const events = [];
    const errors = await openClientEventFixture(page, {
      surface: "web", localWeb: true, fixtureSnapshot: initial, fixtureHistory: history("a"), assetOverrides,
    });
    await page.route("**/api/command-trace/client-events", async route => {
      events.push(...route.request().postDataJSON().events);
      await route.fulfill({ json: { ok: true } });
    });
    await page.route("**/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (params.streamId !== "stream-b") return route.fallback();
      if (action === "task-history") {
        if (params.coldHistory) {
          historyArrived.resolve(params.clientTraceId);
          await releaseHistory.promise;
        }
        return route.fulfill({ json: { ok: true, result: history("b") } });
      }
      if (action === "select-task") {
        await releaseSelection.promise;
        return route.fulfill({ json: { ok: true, result: { snapshotDeferred: true } } });
      }
      return route.fallback();
    });
    const log = page.locator("[data-chat-log]");
    await log.locator('[data-turn-id="turn-a-0"]').first().waitFor();
    await page.evaluate(() => {
      const original = window.fetch;
      window.fetch = function (input, options) {
        if (typeof input === "string" && input.startsWith("/api/control") && typeof options?.body === "string") {
          const { action, params } = JSON.parse(options.body);
          if (action === "task-history" && params.coldHistory && params.streamId === "stream-b") {
            window.__coldDispatch = {
              id: params.clientTraceId,
              owner: document.querySelector("[data-chat-log]").dataset.messageOwnerKey,
              ms: performance.now() - window.__coldClickStarted,
            };
          }
        }
        return original.call(this, input, options);
      };
      document.addEventListener("click", event => {
        if (event.target.closest('[data-workspace-select="workspace-2"]')) {
          window.__coldClickStarted = performance.now();
        }
      }, { capture: true });
    });
    const live = page.locator("[data-chat-live]");
    await page.evaluate(() => window.AgentHub.setLive("stream-a", {
      provider: "codex", threadId: "thread-a", turnId: "active-a", text: "Live reply in A",
    }));
    await live.filter({ hasText: "Live reply in A" }).waitFor();
    if (localMessages) {
      await page.evaluate(() => window.AgentHub.setMessages("stream-b", [{
        id: "local-message-b", role: "user", text: "Locally available message in B",
      }]));
    }
    await page.evaluate(() => {
      const viewport = document.querySelector("[data-chat-scroll]");
      const log = document.querySelector("[data-chat-log]");
      const loading = () => log.dataset.messageOwnerKey === "stream-b" && log.querySelector(".chat-log-empty");
      const properties = ["scrollHeight", "scrollTop", "clientHeight"];
      const geometry = [];
      window.__coldLoadingGeometry = geometry;
      const observer = new MutationObserver(() => {
        if (!loading()) return;
        observer.disconnect();
        for (const property of properties) delete viewport[property];
      });
      observer.observe(log, { childList: true });
      // Measure only the synchronous work to install the loading chat.
      for (const property of properties) {
        const { get, set } = Object.getOwnPropertyDescriptor(Element.prototype, property);
        Object.defineProperty(viewport, property, {
          configurable: true,
          get() {
            if (loading()) geometry.push(property);
            return get.call(this);
          },
          ...(set && { set(value) {
            if (loading()) geometry.push(property + "=");
            set.call(this, value);
          } }),
        });
      }
    });
    const target = page.locator('[data-workspace-select="workspace-2"]').first();
    await target.click();
    const id = await historyArrived.promise;
    const dispatch = await page.evaluate(() => window.__coldDispatch);
    assert.equal(dispatch.id, id);
    t.diagnostic(JSON.stringify({ dispatch }));
    assert.equal(dispatch.owner, "stream-a", "history is dispatched while the original chat DOM is still mounted");
    await page.waitForFunction(() => document.querySelector('[data-workspace-select="workspace-2"]').hasAttribute("data-selected"));
    if (localMessages) {
      await log.getByText("Locally available message in B", { exact: true }).waitFor();
    } else {
      await page.locator('[data-chat-log][data-message-owner-key="stream-b"] .chat-log-empty').waitFor();
      assert.equal(await log.locator("[data-message-id]").count(), 0, "the previous Stream must not appear in the loading chat");
      assert.deepEqual(await page.evaluate(() => window.__coldLoadingGeometry), [],
        "installing the loader must not measure or write the empty viewport");
    }
    assert.equal(await live.isHidden(), true, "the live reply from the previous Stream must be hidden");
    releaseHistory.resolve();
    await log.locator('[data-turn-id="turn-b-11"]').first().waitFor();
    await page.waitForFunction(() => window.AgentHubCommandTrace.diagnostics().paintPending === 0);
    for (let count = 0; count < 16; count++) {
      await page.waitForFunction(() => !window.AgentHubCommandTrace.diagnostics().flushing);
      await page.evaluate(() => window.AgentHubCommandTrace.flush());
      if (await page.evaluate(() => window.AgentHubCommandTrace.diagnostics().pending === 0)) break;
    }
    const spans = events.filter(event => event.commandId === id && event.outcome === "succeeded");
    const paint = spans.find(event => event.metadata?.action === "history-page-paint"
      && event.metadata.trigger === "cold-page");
    const catalog = spans.find(event => event.metadata?.action === "history-catalog-selection");
    assert.ok(paint && catalog, "history paint and catalog update share the original click ID");
    assert.ok(catalog.observedAtMs >= paint.observedAtMs);
    t.diagnostic(JSON.stringify({ id, dispatchMs: dispatch.ms, firstPaintMs: paint.monotonicDurationMs,
      catalogDoneMs: catalog.observedAtMs - paint.observedAtMs + paint.monotonicDurationMs }));
    assert.deepEqual(errors, []);
  } finally {
    releaseHistory.resolve();
    releaseSelection.resolve();
    await browser.close();
  }
}

test("cold history replaces provisional order and cursor after terminal recovery", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const commands = [];
  let release;
  let canonicalStart;
  let writerCommitted = false;
  const waiterStarted = Promise.withResolvers();
  const writerHeld = new Promise(resolve => { release = resolve; });
  const complete = Array.from({ length: 41 }, (_, i) => ({
    id: `b-${i}`, completed: true, terminalRevision: 1, messages: [
      { role: "agent", phase: "final", itemId: `answer-${i}`,
        text: i >= 11 ? "答".repeat(i === 11 ? 39_900 : 39_300) : `Answer ${i}. ${"Sample paragraph. ".repeat(12)}` },
    ],
  }));
  try {
    const errors = await openClientEventFixture(page, {
      surface: "web", localWeb: true, fixtureHistory: history("a"), assetOverrides,
    });
    await page.route("**/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action !== "task-history" || params.streamId !== "stream-b") return route.fallback();
      commands.push(params);
      if (params.waitForHistoryRecovery) {
        waiterStarted.resolve();
        await writerHeld;
        return route.fulfill({ json: { ok: true, result: {
          provider: "codex", threadId: "thread-b", streamId: "stream-b", recoveryPending: false,
        } } });
      }
      const provisional = !writerCommitted && params.before == null;
      const turns = provisional ? complete.filter(turn => turn.id !== "b-20") : complete;
      const end = params.before ?? turns.length;
      const start = Math.max(0, end - params.limit);
      const result = fitTaskHistoryPayload({
        provider: "codex", threadId: "thread-b", streamId: "stream-b", start, end,
        total: turns.length, messageTotal: turns.length, nextBefore: start || null,
        version: provisional ? "provisional-b" : `canonical-b-${end}`,
        ...(provisional ? { recoveryDeferred: true } : {}), items: turns.slice(start, end),
      }, { maxBytes: 3_500_000, preferCompleteTail: params.coldHistory === true, includeTruncationProof: true });
      if (!provisional && params.before == null) {
        assert.equal(result.transportTruncated, true);
        assert.equal(result.end, 41);
        canonicalStart = result.start;
        // The release source can shorten a final. dev can instead preserve it
        // on the next page. Both policies move the canonical boundary.
        assert.ok(canonicalStart === 11 || canonicalStart === 12);
        if (canonicalStart === 11) {
          const final = result.items[0].messages[0];
          assert.ok(final.text.length < complete[11].messages[0].text.length);
          assert.match(final.transportOriginalTextSha256, /^[a-f0-9]{64}$/u);
        }
      }
      return route.fulfill({ json: { ok: true, result } });
    });
    await page.locator('.stream-tabs-track [data-stream-tab-id="stream-b"]').click();
    const log = page.locator("[data-chat-log]");
    await log.locator('[data-turn-id="b-40"]').first().waitFor();
    await waiterStarted.promise;
    const ids = () => page.evaluate(() => window.__clientProjectionFixture.messages["stream-b"].map(m => m.turnId));
    assert.deepEqual(await ids(), complete.filter(turn => turn.id !== "b-20").slice(-30).map(turn => turn.id));
    const readRetainedAnswer = () => page.evaluate(() => {
      const message = window.__clientProjectionFixture.messages["stream-b"].find(item => item.itemId === "answer-11");
      return { length: message?.text.length, hasProof: Boolean(message?.transportOriginalTextSha256) };
    });
    const completeAnswer = { length: complete[11].messages[0].text.length, hasProof: false };
    assert.deepEqual(await readRetainedAnswer(), completeAnswer);
    const anchor = log.locator('[data-turn-id="b-10"]').first();
    await anchor.evaluate(node => {
      const scroll = document.querySelector("[data-chat-scroll]");
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    });
    const control = page.locator("[data-history-load]");
    await control.click();
    assert.ok(commands.every(params => params.before == null), "a pending recovery cannot use the provisional cursor");
    writerCommitted = true;
    release();
    await page.waitForFunction(() => window.__clientProjectionFixture.messages["stream-b"].length === 41);
    assert.deepEqual(commands.filter(params => params.before != null).map(params => params.before), [canonicalStart, 10],
      "the anchor is read at the canonical boundary, then pagination starts before it");
    assert.deepEqual(await ids(), complete.map(turn => turn.id));
    assert.deepEqual(await readRetainedAnswer(), completeAnswer,
      "the existing hash proof preserves a fully loaded answer across shortened history");
    const first = commands.find(params => params.coldHistory);
    assert.ok(commands.some(params => params.refreshSource && params.clientTraceId === first.clientTraceId));
    assert.ok(commands.some(params => params.recoveryReadback && params.clientTraceId === first.clientTraceId));
    assert.deepEqual(errors, []);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
    await browser.close();
  }
});

test("DashBot replaces the provisional cursor after importing older turns", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const turns = Array.from({ length: 31 }, (_, index) => ({
    id: `dashbot-${index}`, completed: true, messages: [
      { role: "agent", phase: "final", itemId: `answer-${index}`, text: `Answer ${index}. ${"Sample paragraph. ".repeat(40)}` },
    ],
  }));
  const token = "dashbot-history-refresh";
  const provisional = { sourceFresh: false, recoveryDeferred: true, sourceRefreshId: token };
  const historyPage = (start, end, total, items, version, extra) => ({
    provider: "codex", threadId: "thread-b", streamId: "stream-b",
    start, end, total, nextBefore: start || null, messageTotal: total, items, version, ...extra,
  });
  const ready = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const cursors = [];
  try {
    const initial = snapshot();
    Object.assign(initial.tasks[1], { backgroundThread: true, running: false, run: null });
    const errors = await openClientEventFixture(page, { surface: "web", fixtureSnapshot: initial, assetOverrides });
    await page.route(/\/api\/control(?:\?|$)/u, async route => {
      const { action, params } = route.request().postDataJSON();
      if (action !== "task-history" || params.threadId !== "thread-b") return route.fallback();
      let result;
      if (params.before != null) {
        cursors.push(params.before);
        result = historyPage(0, 1, 31, turns.slice(0, 1), "older");
      } else if (params.coldHistory) {
        result = historyPage(0, 29, 29, turns.slice(1, 30), "cold", { sourceFresh: false });
      } else if (!params.sourceRefreshId) {
        result = historyPage(0, 30, 30, turns.slice(1), "tail", provisional);
      } else {
        assert.equal(params.sourceRefreshId, token);
        pending.resolve();
        await ready.promise;
        result = historyPage(1, 31, 31, turns.slice(1), "settled", { sourceFresh: true });
      }
      await route.fulfill({ json: { ok: true, result } });
    });
    const log = page.locator("[data-chat-log]");
    await page.locator('.stream-tabs-track [data-stream-tab-id="stream-b"]').click();
    await log.locator('[data-turn-id="dashbot-30"]').first().waitFor();
    await pending.promise;
    const anchor = log.locator('[data-turn-id="dashbot-15"]').first();
    const offset = node => node.getBoundingClientRect().top
      - document.querySelector("[data-chat-scroll]").getBoundingClientRect().top;
    await anchor.evaluate(node => {
      const scroll = document.querySelector("[data-chat-scroll]");
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    });
    const initialOffset = await anchor.evaluate(offset);
    ready.resolve();
    await page.waitForFunction(() => window.__clientProjectionFixture.pagination["stream-b"]?.hasOlder);
    assert.ok(Math.abs(await anchor.evaluate(offset) - initialOffset) <= 2);
    await page.locator("[data-history-load]").evaluate(button => button.click());
    await log.locator('[data-turn-id="dashbot-0"]').first().waitFor({ state: "attached" });
    assert.deepEqual(cursors, [1]);
    assert.deepEqual(errors, []);
  } finally {
    ready.resolve();
    await page.unrouteAll({ behavior: "wait" });
    await browser.close();
  }
});

test("a late history recovery cannot repaint the newly selected Thread", { timeout: 20_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const writer = Promise.withResolvers();
  const waiterStarted = Promise.withResolvers();
  const waiterFinished = Promise.withResolvers();
  const requests = [];
  let committed = false;
  const restored = history("b", 2);
  const provisional = { ...restored, version: "b-before-recovery", recoveryDeferred: true,
    items: restored.items.filter(turn => turn.id !== "turn-b-4") };
  Object.assign(provisional, { end: 11, total: 11, messageTotal: 22 });
  try {
    const errors = await openClientEventFixture(page, {
      surface: "web", localWeb: true, fixtureHistory: history("a"), assetOverrides,
    });
    await page.route("**/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (action !== "task-history" || params.streamId !== "stream-b") return route.fallback();
      requests.push(params);
      if (!params.waitForHistoryRecovery) return route.fulfill({ json: {
        ok: true, result: committed ? restored : provisional,
      } });
      waiterStarted.resolve();
      await writer.promise;
      try {
        await route.fulfill({ json: { ok: true, result: {
          provider: "codex", threadId: "thread-b", streamId: "stream-b", recoveryPending: false,
        } } });
      } finally {
        waiterFinished.resolve();
      }
    });
    const tab = suffix => page.locator(`.stream-tabs-track [data-stream-tab-id="stream-${suffix}"]`);
    const log = page.locator("[data-chat-log]");
    await tab("b").click();
    await log.locator('[data-turn-id="turn-b-11"]').first().waitFor();
    await waiterStarted.promise;
    await tab("a").click();
    await log.locator('[data-turn-id="turn-a-11"]').first().waitFor();
    committed = true;
    writer.resolve();
    await waiterFinished.promise;
    assert.equal(await log.locator('[data-turn-id="turn-b-4"]').count(), 0);
    assert.equal(requests.filter(params => params.recoveryReadback).length, 0);
    await tab("b").click();
    await log.locator('[data-turn-id="turn-b-4"][data-role="agent"]').waitFor();
    assert.equal(await log.locator('[data-turn-id="turn-b-4"][data-role="agent"]').count(), 1);
    assert.deepEqual(errors, []);
  } finally {
    writer.resolve();
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await browser.close();
  }
});

test("cached navigation paints before selection; manual mode waits for the explicit queue click", { timeout: 30000 }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-retained-read-"));
  const store = new TaskReadStateStore({ dataDir: directory });
  let revision = 1;
  let sequence = 0;
  let holdAck = false;
  let releaseAck;
  const ackGate = new Promise(resolve => { releaseAck = resolve; });
  const serverReads = [];
  const completedAt = "2026-11-05T00:00:00.000Z";
  const service = new DesktopReadModelService({
    resolveReadTask: ({ provider, threadId }) => snapshot().tasks.find(task => task.provider === provider && task.threadId === threadId),
    readStateStore: store, trustedDeviceUserId: () => "fixture-user", hasUnread: taskHasUnreadAnswer,
    lastTaskMessage: task => task.threadId === "thread-b" ? {
      provider: "codex", threadId: "thread-b", turnId: "turn-b-11", terminalRevision: revision, updatedAt: completedAt,
    } : null,
    snapshot: ({ projectTask = x => x } = {}) => {
      const value = snapshot();
      return { ...value, version: `retained-read-${++sequence}`, tasks: value.tasks.map(projectTask) };
    },
  });
  const browser = await launchBrowser();
  try {
    await store.initialize();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.addInitScript(() => localStorage.setItem("agent-hub.ready-read-mode", "manual"));
    page.setDefaultTimeout(5000);
    const traceBatches = [];
    await page.exposeFunction("__retainedReadAck", async params => {
      const row = { params, admittedAt: Date.now() }; serverReads.push(row);
      if (holdAck) await ackGate;
      row.result = await service.markTaskRead(params);
      row.completedAt = Date.now();
      return row.result;
    });
    await page.addInitScript(() => {
      let bridge;
      window.__critical = { reads: [], held: [], hold: false, acknowledgements: [] };
      Object.defineProperty(window, "__fixtureBridge", {
        configurable: true, get: () => bridge,
        set(value) {
          bridge = value;
          const original = value.postMessage.bind(value);
          const respond = (m, result) => window.dispatchEvent(new MessageEvent("message", {
            data: { type: "agenthub:control-result", id: m.id, ok: true, result },
          }));
          window.__critical.respond = respond;
          value.postMessage = message => {
            const p = window.__critical;
            if (message.action === "mark-task-read") {
              p.acknowledgements.push({ params: message.params, at: performance.now(),
                renderedRevision: [...document.querySelectorAll("[data-chat-log] [data-turn-id='turn-b-11']")]
                  .map(node => Number(node.dataset.terminalRevision)).filter(Boolean) });
              void window.__retainedReadAck(message.params).then(result => respond(message, result));
              return;
            }
            if (["open-task", "task-history", "select-task"].includes(message.action)) {
              p.reads.push({ action: message.action, params: message.params, at: performance.now() });
              if (p.hold && message.params.streamId === "stream-b") { p.held.push(message); return; }
              if (message.action === "select-task") { queueMicrotask(() => respond(message, window.__agentHubFixture.snapshot)); return; }
              window.__agentHubFixture.history = p.histories?.[message.params.streamId]
                ?? window.__agentHubFixture.history;
            }
            return original(message);
          };
        },
      });
    });
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot: await service.snapshot(), fixtureHistory: history("a"), assetOverrides });
    await page.route("**/api/command-trace/client-events", async route => {
      traceBatches.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
    });
    const drainTrace = async () => {
      for (let batch = 0; batch < 16; batch += 1) {
        await page.waitForFunction(() => !window.AgentHubCommandTrace.diagnostics().flushing);
        await page.evaluate(() => window.AgentHubCommandTrace.flush());
        if (await page.evaluate(() => window.AgentHubCommandTrace.diagnostics().pending === 0)) break;
      }
    };
    await page.evaluate(histories => { window.__critical.histories = histories; }, { "stream-a": history("a"), "stream-b": history("b") });
    const click = suffix => page.locator(`.stream-tabs-track [data-stream-tab-id="stream-${suffix}"]`).click();
    await click("b");
    await page.getByText("Loaded answer b/11", { exact: false }).first().waitFor();
    const answerButton = page.locator('[data-chat-answer-list] [data-ready-turn="turn-b-11"]');
    assert.equal(await page.evaluate(() => window.__critical.acknowledgements.length), 0);
    await answerButton.click();
    await page.waitForFunction(() => window.__critical.acknowledgements.length === 1);
    await page.waitForFunction(() => !document.querySelector(".stream-tabs-track [data-stream-task-id='stream-b']").hasAttribute("data-answer-ready"));
    await click("a");
    await page.getByText("Loaded answer a/11", { exact: false }).first().waitFor();
    revision = 2;
    holdAck = true;
    await page.evaluate(value => {
      window.__agentHubFixture.snapshot = value;
      document.querySelector("[data-provider-connection-retry]").click();
    }, await service.snapshot());
    await page.waitForFunction(() => document.querySelector(".stream-tabs-track [data-stream-task-id='stream-b']").hasAttribute("data-answer-ready"));
    await page.evaluate(() => { window.__critical.hold = true; });
    const started = await page.evaluate(() => performance.now());
    await click("b");
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const cached = await page.evaluate(start => ({ elapsedMs: performance.now() - start,
      visible: document.querySelector("[data-chat-log]").textContent.includes("Loaded answer b/11"),
      acks: window.__critical.acknowledgements.length,
      badge: document.querySelector(".stream-tabs-track [data-stream-task-id='stream-b']").hasAttribute("data-answer-ready"),
      held: window.__critical.held.map(m => ({ action: m.action, knownVersion: m.params.knownVersion ?? null })),
    }), started);
    assert.equal(cached.visible, true, "old complete page paints while both selection and conditional refresh are held");
    assert.equal(cached.acks, 1, "cached revision1 is not display evidence for unseen revision2");
    assert.equal(cached.badge, true);
    await page.waitForFunction(() => window.__critical.held.some(m => m.action === "task-history"));
    await page.evaluate(body => {
      const p = window.__critical;
      p.respond(p.held.find(m => m.action === "task-history"), body);
    }, history("b", 2));
    await page.getByText("Loaded answer b/11 revision 2", { exact: false }).first().waitFor();
    assert.equal(await page.evaluate(() => window.__critical.acknowledgements.length), 1);
    await drainTrace();
    await answerButton.click();
    await page.waitForFunction(() => window.__critical.acknowledgements.length === 2);
    const painted = await page.evaluate(start => ({ elapsedMs: performance.now() - start,
      badge: document.querySelector(".stream-tabs-track [data-stream-task-id='stream-b']").hasAttribute("data-answer-ready"),
      acknowledgement: window.__critical.acknowledgements[1],
    }), started);
    assert.equal(painted.badge, true, "a displayed final alone cannot clear before its durable exact receipt");
    assert.equal(serverReads[1].result, undefined);
    assert.equal(painted.acknowledgement.params.final.revision, 2);
    assert.ok(painted.acknowledgement.renderedRevision.includes(2));
    // Deliver the fixture's earlier traces before releasing the held read receipt.
    await drainTrace();
    releaseAck();
    await page.waitForFunction(() => !document.querySelector(".stream-tabs-track [data-stream-task-id='stream-b']").hasAttribute("data-answer-ready"));
    const clearedAtMs = await page.evaluate(start => performance.now() - start, started);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const durable = await service.snapshot();
    assert.equal(durable.tasks.find(task => task.threadId === "thread-b").unread, false);
    assert.equal(serverReads[1].result.marked, true);
    assert.notEqual(serverReads[0].params.clientTraceId, serverReads[1].params.clientTraceId);
    await drainTrace();
    const events = traceBatches.flatMap(batch => batch.events ?? []);
    const ackId = serverReads[1].params.clientTraceId;
    const ackEvents = events.filter(event => event.commandId === ackId);
    assert.ok(ackEvents.some(event => event.metadata?.action === "read-marker-view" && event.metadata?.render === "explicit"));
    assert.ok(ackEvents.some(event => event.metadata?.action === "read-marker-receipt" && event.metadata?.render === "confirmed"));
    assert.ok(ackEvents.some(event => event.metadata?.action === "read-marker-clear" && event.outcome === "succeeded"));
    assert.ok(events.some(event => event.metadata?.action === "history-page-paint"
      && event.metadata?.clientAssetRevision === "hub414.history.1" && event.outcome === "succeeded"));
    assert.doesNotMatch(JSON.stringify(events), /Loaded answer|Retained complete text|Question b/);
    t.diagnostic(JSON.stringify({ cached, painted, clearedAtMs, serverReads, errors }));
    if (process.env.AGENT_HUB_UI_EVIDENCE_DIR) {
      await mkdir(process.env.AGENT_HUB_UI_EVIDENCE_DIR, { recursive: true });
      await writeFile(path.join(process.env.AGENT_HUB_UI_EVIDENCE_DIR, "read-critical-path.json"),
        JSON.stringify({ cached, painted, clearedAtMs, serverReads, ackEvents, errors }, null, 2));
      await page.screenshot({ path: path.join(process.env.AGENT_HUB_UI_EVIDENCE_DIR, "exact-read-confirmed.png") });
    }
    assert.deepEqual(errors, []);
  } finally {
    releaseAck();
    await browser.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("recent canonical windows stay bounded and explicit close fences its late read", { timeout: 30000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1000 } });
    page.setDefaultTimeout(5000);
    const initial = snapshot();
    const prototype = initial.tasks[0];
    initial.tasks = Array.from({ length: 8 }, (_, index) => ({ ...prototype,
      streamId: `stream-${index}`, threadId: `thread-${index}`,
      streamName: `Chat ${index}`, streamDisplayName: `Chat ${index}`, streamOrdinal: index + 1,
      selected: index === 0,
    }));
    initial.workspaces[0].streams = initial.tasks.map(task => ({ id: task.streamId,
      name: task.streamName, ordinal: task.streamOrdinal, threads: [{ id: task.threadId }] }));
    initial.selected = { ...initial.selected, streamId: "stream-0", threadId: "thread-0" };
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot: initial,
      fixtureHistory: history("0"), expectedTaskId: "stream-0", assetOverrides });
    await page.evaluate(histories => {
      const p = window.__bounds = { histories, held: [], hold: false, released: [], reads: [] };
      const release = window.AgentHub.releaseTaskHistory.bind(window.AgentHub);
      window.AgentHub.releaseTaskHistory = id => {
        const result = release(id);
        if (result) p.released.push(id);
        return result;
      };
      const original = window.__fixtureBridge.postMessage.bind(window.__fixtureBridge);
      const respond = (m, result) => window.dispatchEvent(new MessageEvent("message", {
        data: { type: "agenthub:control-result", id: m.id, ok: true, result },
      }));
      p.respond = respond;
      window.__fixtureBridge.postMessage = m => {
        if (["open-task", "task-history", "select-task"].includes(m.action)) {
          p.reads.push({ action: m.action, streamId: m.params.streamId });
          if (p.hold) { p.held.push(m); return; }
          if (m.action === "select-task") { queueMicrotask(() => respond(m, window.__agentHubFixture.snapshot)); return; }
          window.__agentHubFixture.history = p.histories[m.params.streamId];
        }
        return original(m);
      };
    }, Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`stream-${i}`, history(String(i))])));
    const click = (id, options) => page.locator(`.stream-tabs-track [data-stream-tab-id="stream-${id}"]`).click(options);
    let firstPosition;
    const viewport = page.locator("[data-chat-scroll]");
    for (let i = 1; i < 8; i += 1) {
      await click(i);
      await page.getByText(`Loaded answer ${i}/11`, { exact: false }).first().waitFor();
      if (i === 1) firstPosition = await viewport.evaluate(node => {
        node.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
        node.scrollTop = Math.floor(node.scrollHeight / 3);
        return node.scrollTop;
      });
    }
    assert.deepEqual(await page.evaluate(() => [...new Set(window.__bounds.released)].sort()),
      ["stream-0", "stream-1", "stream-2", "stream-3"], "only the existing four-page recent working set survives replacement");
    await page.evaluate(() => { window.__bounds.hold = true; });
    await click(4);
    await page.getByText("Loaded answer 4/11", { exact: false }).first().waitFor();
    assert.equal(await page.evaluate(() => window.__bounds.held.some(m => m.action === "open-task")), false);
    await click(7, { modifiers: ["Control"] });
    await click(4, { modifiers: ["Control"] });
    await page.waitForFunction(() => window.__bounds.released.includes("stream-4"));
    await page.evaluate(body => {
      const p = window.__bounds;
      for (const m of p.held.filter(m => m.action === "task-history" && m.params.streamId === "stream-4")) p.respond(m, body);
    }, { ...history("4", 2), items: [{ id: "late-turn", completed: true, terminalRevision: 2,
      messages: [{ role: "agent", itemId: "late-final", phase: "final", text: "Late closed answer" }] }] });
    await click(4);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.getByText("Loaded answer 4/11", { exact: false }).count(), 0);
    assert.equal(await page.getByText("Late closed answer", { exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => window.__bounds.held.some(m => m.params.streamId === "stream-4"
      && (m.action === "open-task" || (m.action === "task-history" && m.params.includeActive == null)))), true,
    "an explicitly closed page needs a fresh canonical read before it can reappear");
    await page.evaluate(() => { window.__bounds.hold = false; });
    await click(1);
    await page.getByText("Loaded answer 1/11", { exact: false }).first().waitFor();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)))));
    assert.ok(firstPosition > 0);
    assert.ok(Math.abs(await viewport.evaluate(node => node.scrollTop) - firstPosition) <= 2,
      "pending tail layout must yield to the restored anchor after page eviction");
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("A-B-A-B reuses loaded canonical history before an unavailable selection response", { timeout: 30000 }, async (t) => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const traces = [];
    page.setDefaultTimeout(5000);
    const fixtureSnapshot = snapshot();
    Object.assign(fixtureSnapshot.settings, { streamCardGapEnabled: true, streamOrderMode: "manual" });
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot, fixtureHistory: history("a"), assetOverrides,
      beforeNavigation: () => page.route("**/api/command-trace/client-events", async route => {
        traces.push(...route.request().postDataJSON().events);
        await route.fulfill({ json: { ok: true } });
      }),
    });
    await page.evaluate(settings => window.AgentHub.setSelection(settings), fixtureSnapshot.settings);
    const strip = page.locator('[data-stream-tabs][data-stream-card-gap-mode="on"]');
    await strip.waitFor();
    const activeHistory = page.locator("[data-chat-log]");
    await activeHistory.locator('[data-turn-id="turn-a-0"]').first().waitFor();
    await page.evaluate(() => {
      window.__viewA = document.querySelector('[data-chat-log] [data-turn-id="turn-a-11"].msg-agent');
    });
    await page.evaluate((histories) => {
      const bridge = window.__fixtureBridge;
      const original = bridge.postMessage.bind(bridge);
      window.__reuse = { histories, hold: false, held: [], reads: [], clicks: [] };
      const starts = new Map();
      const fetch = window.fetch;
      window.__switchDispatches = [];
      document.addEventListener("agenthub:intent", event => {
        if (event.detail.type === "task:select") {
          starts.set(event.detail.selectionTraceId, event.detail.selectionStarted);
        }
      });
      window.fetch = function (input, options) {
        if (typeof input === "string" && input.startsWith("/api/control") && typeof options?.body === "string") {
          const { action, params } = JSON.parse(options.body);
          if (action === "select-task") window.__switchDispatches.push({
            id: params.clientTraceId, stream: params.streamId,
            owner: document.querySelector("[data-chat-log]").dataset.messageOwnerKey,
            ms: performance.now() - (starts.get(params.clientTraceId) ?? performance.now()),
          });
        }
        return fetch.call(this, input, options);
      };
      bridge.postMessage = (message) => {
        const p = window.__reuse;
        if (["open-task", "task-history", "select-task"].includes(message.action)) {
          p.reads.push({ action: message.action, params: message.params, at: performance.now() });
          if (p.hold) { p.held.push(message); return; }
          if (message.action === "select-task") {
            queueMicrotask(() => window.dispatchEvent(new MessageEvent("message", {
              data: { type: "agenthub:control-result", id: message.id, ok: true, result: window.__agentHubFixture.snapshot },
            })));
            return;
          }
          window.__agentHubFixture.history = p.histories[message.params.streamId];
        }
        return original(message);
      };
      window.__reuse.release = () => {
        for (const message of window.__reuse.held.splice(0)) {
          if (message.action === "select-task") {
            window.dispatchEvent(new MessageEvent("message", { data: {
              type: "agenthub:control-result", id: message.id, ok: true, result: window.__agentHubFixture.snapshot,
            } }));
            continue;
          }
          window.__agentHubFixture.history = window.__reuse.histories[message.params.streamId];
          original(message);
        }
      };
    }, { "stream-a": history("a"), "stream-b": history("b") });
    const click = (suffix) => page.locator(`.stream-tabs-track [data-stream-tab-id="stream-${suffix}"]`).click();
    await click("b");
    await activeHistory.locator('[data-turn-id="turn-b-0"]').first().waitFor();
    await page.evaluate(() => {
      window.__viewB = document.querySelector('[data-chat-log] [data-turn-id="turn-b-11"].msg-agent');
    });
    const coldRequests = await page.evaluate(() => window.__reuse.reads.filter(row => row.params.streamId === "stream-b")
      .map(row => ({ action: row.action, knownVersion: row.params.knownVersion ?? "" })));
    t.diagnostic(JSON.stringify({ coldRequests }));
    assert.equal(coldRequests.filter(row => row.action === "open-task" || !row.knownVersion).length, 1,
      "the cold page has one full-read owner; later conditional freshness checks remain allowed");
    await page.locator("[data-chat-scroll]").evaluate(node => {
      node.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      node.scrollTop = Math.floor(node.scrollHeight / 3);
    });
    const expectedScrollB = await page.locator("[data-chat-scroll]").evaluate(node => node.scrollTop);
    await page.evaluate(() => { window.__reuse.hold = true; });
    const evidence = [];
    for (const suffix of ["a", "b"]) {
      const start = await page.evaluate(() => performance.now());
      await click(suffix);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      evidence.push(await page.evaluate(({ suffix, start }) => ({
        suffix, elapsedMs: performance.now() - start,
        hasLoadedText: document.querySelector("[data-chat-log]").textContent.includes(`Loaded answer ${suffix}/11`),
        sameNode: Boolean(window[`__view${suffix.toUpperCase()}`]?.isConnected),
        scrollTop: document.querySelector("[data-chat-scroll]").scrollTop,
        held: window.__reuse.held.map(m => ({ action: m.action, streamId: m.params.streamId })),
        dividers: [...document.querySelectorAll(".stream-tab-group")].map(group => {
          const tab = group.querySelector(".stream-tab");
          const tabBox = tab.getBoundingClientRect();
          const groupBox = group.getBoundingClientRect();
          const innerRight = getComputedStyle(group, "::after");
          const innerLeft = group.querySelector(".stream-tab-divider") ?? group;
          const leftStyle = getComputedStyle(innerLeft, innerLeft === group ? "::before" : null);
          const left = innerLeft === group ? groupBox.left + parseFloat(leftStyle.left)
            : innerLeft.getBoundingClientRect().left;
          const right = groupBox.right - parseFloat(innerRight.right) - parseFloat(innerRight.width);
          const nextDivider = group.nextElementSibling?.querySelector(".stream-tab-divider");
          const track = group.parentElement;
          const sharedRight = nextDivider?.getBoundingClientRect().left
            ?? groupBox.right + parseFloat(getComputedStyle(track).columnGap);
          return {
            current: tab.hasAttribute("data-current"),
            rightVisible: innerRight.content !== "none" && innerRight.visibility === "visible",
            leftVisible: leftStyle.content !== "none" && leftStyle.visibility === "visible",
            edges: [tabBox.left, tabBox.right, left, right, sharedRight],
            clearance: [tabBox.left - left - parseFloat(leftStyle.width), sharedRight - tabBox.right],
          };
        }),
        firstExtraVisible: getComputedStyle(document.querySelector(".stream-tabs-controls"), "::after")
          .visibility === "visible",
      }), { suffix, start }));
    }
    t.diagnostic(JSON.stringify({ coldRequests, evidence, expectedScrollB, errors }));
    if (process.env.AGENT_HUB_UI_EVIDENCE_DIR) {
      await mkdir(process.env.AGENT_HUB_UI_EVIDENCE_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.AGENT_HUB_UI_EVIDENCE_DIR, "retained-chat-switch.png") });
      await writeFile(path.join(process.env.AGENT_HUB_UI_EVIDENCE_DIR, "retained-chat-switch.json"),
        JSON.stringify({ url: page.url(), title: await page.title(), viewport: page.viewportSize(), coldRequests, evidence, expectedScrollB, errors }, null, 2));
    }
    assert.deepEqual(evidence.map(row => row.hasLoadedText), [true, true], "both previously loaded chats must paint while selection/history I/O is held");
    assert.deepEqual(evidence.map(row => row.sameNode), [true, true], "warm switching reattaches the existing history nodes");
    assert.deepEqual(evidence.map(row => row.firstExtraVisible), [false, true],
      "the extra line beside the add button is only shown when the first tab is inactive");
    assert.deepEqual(evidence.map(row => row.dividers.map(({ edges, clearance, ...visibility }) => visibility)), [
      [{ current: true, rightVisible: false, leftVisible: true },
        { current: false, rightVisible: true, leftVisible: true }],
      [{ current: false, rightVisible: false, leftVisible: true },
        { current: true, rightVisible: false, leftVisible: true }],
    ], "the shared divider stays visible at the same boundary in both selections");
    assert.deepEqual(evidence[0].dividers.map(row => row.edges), evidence[1].dividers.map(row => row.edges),
      "switching tabs preserves the divider and tab positions");
    for (const { dividers } of evidence) {
      assert.deepEqual(dividers.map(row => row.clearance), [[3, 3], [3, 3]],
        "both strokes are separated from the first and next tab frames by the same gap");
    }
    assert.ok(Math.abs(evidence[1].scrollTop - expectedScrollB) <= 2, "ordinary re-entry restores the reader on the first retained paint");
    assert.equal(evidence[1].held.some(row => row.action === "open-task"), false, "cached repeats do not request another complete open-task page");
    const warmSelectionIds = await page.evaluate(() => window.__reuse.held
      .filter(message => message.action === "select-task").map(message => message.params.clientTraceId));
    await page.waitForFunction(() => window.AgentHubCommandTrace.diagnostics().paintPending === 0);
    for (let batch = 0; batch < 16; batch++) {
      await page.waitForFunction(() => !window.AgentHubCommandTrace.diagnostics().flushing);
      await page.evaluate(() => window.AgentHubCommandTrace.flush());
      if (await page.evaluate(() => window.AgentHubCommandTrace.diagnostics().pending === 0)) break;
    }
    const warmTraces = warmSelectionIds.map(id => {
      const spans = traces.filter(event => event.commandId === id && event.outcome === "succeeded");
      return {
        paint: spans.find(span => span.metadata?.action === "history-page-paint")?.monotonicDurationMs,
        projections: spans.filter(span => span.metadata?.action === "message-projection").length,
      };
    });
    const warmDispatches = await page.evaluate(ids => window.__switchDispatches
      .filter(event => ids.includes(event.id)), warmSelectionIds);
    t.diagnostic(JSON.stringify({ warmTraces, warmDispatches }));
    assert.deepEqual(warmDispatches.map(({ stream, owner }) => [stream, owner]),
      [["stream-a", "stream-b"], ["stream-b", "stream-a"]],
      "ordinary warm selection dispatches before replacing the outgoing chat");
    assert.equal(warmTraces.length, 2);
    for (const trace of warmTraces) {
      assert.equal(typeof trace.paint, "number");
      assert.equal(trace.projections, 0, "ordinary switching must reuse an unchanged conversation projection");
    }
    await page.evaluate(() => window.__reuse.release());
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok((await page.locator("[data-chat-log]").textContent()).includes("Loaded answer b/11"));
    assert.ok(Math.abs(await page.locator("[data-chat-scroll]").evaluate(node => node.scrollTop) - expectedScrollB) <= 2);
    // A changed deferred-input set invalidates the previously prepared conversation.
    // The target projection must be refreshed before the first local presentation.
    await page.evaluate(() => {
      const current = window.__agentHubFixture.snapshot;
      window.__agentHubFixture.snapshot = { ...current, version: "fixture-warm-queue-change", deferredInputs: [{
        id: "warm-queue-change", clientUserMessageId: "warm-queue-input", provider: "codex",
        streamId: "stream-b", threadId: "thread-b", state: "queued", text: "Queued in the outgoing chat",
        createdAt: "2026-09-09T15:51:41.497Z",
      }] };
      document.querySelector("[data-provider-connection-retry]").click();
    });
    await page.locator(".queue-item[data-queue-id='warm-queue-change']").first().waitFor({ state: "attached" });
    await page.evaluate(() => {
      const hub = window.AgentHub;
      const project = hub.setMessagesPreservingScroll.bind(hub);
      window.__warmProjections = [];
      hub.setMessagesPreservingScroll = (id, messages, options) => {
        if (id === "stream-a") window.__warmProjections.push({
          staged: options?.stageForSelection === true,
          owner: document.querySelector("[data-chat-log]").dataset.messageOwnerKey,
        });
        return project(id, messages, options);
      };
    });
    await click("a");
    await activeHistory.locator('[data-turn-id="turn-a-11"].msg-agent').waitFor();
    assert.deepEqual(await page.evaluate(() => window.__warmProjections), [{ staged: true, owner: "stream-b" }]);
    await page.evaluate(() => window.__reuse.release());
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("Stream switching paints a local tail first and cancels older batches on a new selection", { timeout: 30_000 }, async (t) => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot: snapshot(),
      fixtureHistory: history("a"), assetOverrides });
    const log = page.locator("[data-chat-log]");
    await log.locator('[data-turn-id="turn-a-0"]').first().waitFor();
    const readout = await page.evaluate(() => {
      const bridge = window.__fixtureBridge;
      const original = bridge.postMessage.bind(bridge);
      bridge.postMessage = message => {
        if (["open-task", "task-history", "select-task"].includes(message.action)) return;
        return original(message);
      };
      const seed = Array.from({ length: 40 }, (_, index) => ({
        id: `staged-${index}`, role: "agent", text: `Staged message ${index}`,
        provider: "codex", threadId: "thread-b", turnId: `staged-turn-${index}`,
      }));
      window.AgentHub.setMessages("stream-b", seed);
      const tab = suffix => document.querySelector(`.stream-tabs-track [data-stream-tab-id="stream-${suffix}"]`);
      const list = document.querySelector("[data-chat-log]");
      const count = () => list.querySelectorAll('[data-message-id^="staged-"]').length;
      const start = performance.now();
      tab("b").click();
      return { immediate: count(), hasLatest: Boolean(list.querySelector('[data-message-id="staged-39"]')),
        renderMs: performance.now() - start };
    });
    t.diagnostic(JSON.stringify(readout));
    assert.ok(readout.immediate > 0 && readout.immediate < 40, "only the visible tail should precede the first frame");
    assert.equal(readout.hasLatest, true);
    await log.locator('[data-message-id="staged-0"]').waitFor();
    assert.equal(await log.locator('[data-message-id^="staged-"]').count(), 40);
    const switches = await page.evaluate(async () => {
      const tab = suffix => document.querySelector(`.stream-tabs-track [data-stream-tab-id="stream-${suffix}"]`);
      const list = document.querySelector("[data-chat-log]");
      tab("a").click();
      window.AgentHub.patchMessage("stream-b", "staged-39", { text: "Updated offscreen" });
      tab("b").click();
      const latest = list.querySelector('[data-message-id="staged-39"]')?.textContent;
      tab("a").click();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      return { latest, leaked: Boolean(list.querySelector('[data-message-id^="staged-"]')),
        current: list.dataset.messageOwnerKey };
    });
    assert.match(switches.latest ?? "", /Updated offscreen/u);
    assert.deepEqual({ leaked: switches.leaked, current: switches.current }, { leaked: false, current: "stream-a" });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("exact navigation focuses a loaded item outside the first rendered batch", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot: snapshot(),
      fixtureHistory: history("a"), assetOverrides });
    const log = page.locator("[data-chat-log]");
    await log.locator('[data-turn-id="turn-a-0"]').first().waitFor();
    const result = await page.evaluate(async () => {
      const bridge = window.__fixtureBridge;
      const post = bridge.postMessage.bind(bridge);
      bridge.postMessage = message => {
        if (["open-task", "task-history", "select-task"].includes(message.action)) return;
        return post(message);
      };
      const messages = Array.from({ length: 40 }, (_, index) => ({
        id: `exact-${index}`, itemId: `item-${index}`, role: "agent", text: `Answer ${index}`,
        provider: "codex", threadId: "thread-b", turnId: `turn-b-${index}`, terminalRevision: 1,
      }));
      const list = document.querySelector("[data-chat-log]");
      const target = () => list.querySelector('[data-message-id="exact-6"]');
      window.AgentHub.setMessages("stream-b", messages);
      document.querySelector('.stream-tabs-track [data-stream-tab-id="stream-b"]').click();
      const targetInFirstBatch = Boolean(target());
      const firstCount = list.querySelectorAll("[data-message-id]").length;
      window.AgentHub.setMessagesForExactNavigation("stream-b", messages, {
        streamId: "stream-b", turnId: "turn-b-6", itemId: "item-6",
        turnTarget: { provider: "codex", threadId: "thread-b", turnId: "turn-b-6", revision: 1 },
      });
      const focused = document.activeElement?.dataset.messageId;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      return { targetInFirstBatch, firstCount, focused, stillFocused: target() === document.activeElement,
        highlighted: target()?.hasAttribute("data-pin-highlight"), count: list.querySelectorAll("[data-message-id]").length };
    });
    assert.ok(result.firstCount > 0 && result.firstCount < 40);
    assert.equal(result.targetInFirstBatch, false);
    assert.equal(result.focused, "exact-6");
    assert.equal(result.stillFocused, true);
    assert.equal(result.highlighted, true);
    assert.equal(result.count, 40);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("a retained page cannot acknowledge an unseen final in automatic mode", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-retained-auto-read-"));
  const store = new TaskReadStateStore({ dataDir: directory });
  const browser = await launchBrowser();
  const firstRead = Promise.withResolvers();
  const revisionTwoRead = Promise.withResolvers();
  const releaseRead = Promise.withResolvers();
  const confirmedRead = Promise.withResolvers();
  const reads = [];
  let revision = 1;
  let sequence = 0;
  const service = new DesktopReadModelService({
    resolveReadTask: ({ provider, threadId }) => snapshot().tasks.find(task => task.provider === provider && task.threadId === threadId),
    readStateStore: store, trustedDeviceUserId: () => "fixture-user", hasUnread: taskHasUnreadAnswer,
    lastTaskMessage: task => task.threadId === "thread-b" ? {
      provider: "codex", threadId: "thread-b", turnId: "turn-b-11",
      terminalRevision: revision, updatedAt: "2026-11-05T00:00:00.000Z",
    } : null,
    snapshot: ({ projectTask }) => {
      const value = snapshot();
      return { ...value, version: `retained-auto-read-${++sequence}`, tasks: value.tasks.map(projectTask) };
    },
  });
  try {
    await store.initialize();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(5000);
    await page.exposeFunction("__readRetainedFinal", async params => {
      reads.push(params);
      if (params.final.revision === 2) {
        revisionTwoRead.resolve(params);
        await releaseRead.promise;
      }
      const receipt = await service.markTaskRead(params);
      if (params.final.revision === 1) firstRead.resolve(receipt);
      else if (params.final.revision === 2) confirmedRead.resolve(receipt);
      return receipt;
    });
    await page.addInitScript(histories => {
      let bridge;
      const pending = [];
      window.__retainedAutoRead = {
        pending, hold: false,
        respond(message, result) {
          window.dispatchEvent(new MessageEvent("message", {
            data: { type: "agenthub:control-result", id: message.id, ok: true, result },
          }));
        },
      };
      Object.defineProperty(window, "__fixtureBridge", {
        configurable: true, get: () => bridge,
        set(value) {
          bridge = value;
          const send = value.postMessage.bind(value);
          const state = window.__retainedAutoRead;
          value.postMessage = message => {
            const streamId = message.params?.streamId;
            switch (message.action) {
              case "mark-task-read":
                void window.__readRetainedFinal(message.params).then(result => {
                  state.respond(message, result);
                  state.confirmedRevision = result.cursor?.answerRevision;
                });
                return;
              case "select-task":
              case "task-history":
              case "open-task":
                if (state.hold && streamId === "stream-b") { pending.push(message); return; }
                if (message.action === "select-task") {
                  queueMicrotask(() => state.respond(message, window.__agentHubFixture.snapshot));
                  return;
                }
                window.__agentHubFixture.history = histories[streamId];
                break;
            }
            return send(message);
          };
        },
      });
    }, { "stream-a": history("a"), "stream-b": history("b") });
    const fixtureSnapshot = await service.snapshot();
    const queueProjection = Array.isArray(fixtureSnapshot.tasks.find(task => task.threadId === "thread-b").readyAnswers);
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot, fixtureHistory: history("a"), assetOverrides });
    const traces = [];
    await page.route("**/api/command-trace/client-events", async route => {
      traces.push(...route.request().postDataJSON().events);
      await route.fulfill({ json: { ok: true } });
    });
    const drainTrace = async () => {
      for (let batch = 0; batch < 16; batch += 1) {
        await page.waitForFunction(() => !window.AgentHubCommandTrace.diagnostics().flushing);
        await page.evaluate(() => window.AgentHubCommandTrace.flush());
        if (await page.evaluate(() => window.AgentHubCommandTrace.diagnostics().pending === 0)) return;
      }
    };
    const click = suffix => page.locator(`.stream-tabs-track [data-stream-tab-id="stream-${suffix}"]`).click();
    const ready = page.locator(".stream-tabs-track [data-stream-task-id='stream-b'][data-answer-ready]");
    const final = page.locator("[data-chat-log] [data-turn-id='turn-b-11'][data-terminal-revision]");
    const scrollToFinalEnd = () => final.last().evaluate(node =>
      (node.querySelector("[data-answer-end]") ?? node).scrollIntoView({ block: "end" }));
    await click("b");
    await scrollToFinalEnd();
    assert.equal((await firstRead.promise).marked, true);
    await ready.waitFor({ state: "detached" });
    assert.deepEqual(reads.map(read => read.final.revision), [1]);
    await click("a");
    await page.getByText("Loaded answer a/11", { exact: false }).first().waitFor();

    revision = 2;
    await page.evaluate(value => {
      window.__agentHubFixture.snapshot = value;
      window.__retainedAutoRead.hold = true;
      document.querySelector("[data-provider-connection-retry]").click();
    }, await service.snapshot());
    await ready.waitFor();
    await click("b");
    await scrollToFinalEnd();
    await page.waitForFunction(() => window.__retainedAutoRead.pending.some(message => message.action === "task-history"));
    assert.equal(await final.last().getAttribute("data-terminal-revision"), "1");
    assert.deepEqual(reads.map(read => read.final.revision), [1]);
    await ready.waitFor();
    await drainTrace();

    await page.evaluate(body => {
      const state = window.__retainedAutoRead;
      state.respond(state.pending.find(message => message.action === "task-history"), body);
    }, history("b", 2));
    await page.getByText("Loaded answer b/11 revision 2", { exact: false }).first().waitFor();
    await scrollToFinalEnd();
    const request = await revisionTwoRead.promise;
    assert.equal(request.final.turnId, "turn-b-11");
    assert.notEqual(request.clientTraceId, reads[0].clientTraceId);
    assert.equal((await service.snapshot()).tasks.find(task => task.threadId === "thread-b").unread, true);
    if (queueProjection) {
      assert.equal(request.scope, "queue");
      assert.equal(await ready.count(), 1);
    }
    releaseRead.resolve();
    assert.equal((await confirmedRead.promise).marked, true);
    await ready.waitFor({ state: "detached" });
    await page.waitForFunction(() => window.__retainedAutoRead.confirmedRevision === 2);
    await page.waitForFunction(() => window.AgentHubCommandTrace.diagnostics().paintPending === 0);
    await drainTrace();
    const events = traces.filter(event => event.commandId === request.clientTraceId);
    assert.ok(events.some(event => event.metadata?.action === "read-marker-view"
      && event.metadata.render === (queueProjection ? "visible-end" : "viewed")),
    JSON.stringify({ events: events.map(event => ({ action: event.metadata?.action, render: event.metadata?.render })),
      traceCount: traces.length, stats: await page.evaluate(() => window.AgentHubCommandTrace.diagnostics()) }));
    assert.ok(events.some(event => event.metadata?.action === "read-marker-receipt" && event.metadata.render === "confirmed"));
    assert.ok(events.some(event => event.metadata?.action === "read-marker-clear" && event.outcome === "succeeded"));
    assert.deepEqual(reads.map(read => read.final.revision), [1, 2]);
    assert.equal((await service.snapshot()).tasks.find(task => task.threadId === "thread-b").unread, false);
    assert.deepEqual(errors, []);
  } finally {
    releaseRead.resolve();
    await browser.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
