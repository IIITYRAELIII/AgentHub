import { launchTestChromium } from "../../src/infrastructure/process/test-chromium.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";

const WEB_APP_ROOT = new URL("../../assets/web-app/", import.meta.url);
const THEMES = (await readdir(new URL("themes/", WEB_APP_ROOT), { withFileTypes: true }))
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
const TEST_THEME_CATALOG = JSON.stringify(THEMES.map((id) => ({
  id,
  name: id,
  color: "#080b11",
  aliases: [],
  assets: {},
  backgrounds: [{ id: "none", name: "Нет", assetUrl: "", preload: false }],
})));

function contentType(pathname) {
  if (/\.css$/u.test(pathname)) return "text/css; charset=utf-8";
  if (/\.(?:js|mjs)$/u.test(pathname)) return "text/javascript; charset=utf-8";
  if (/\.png$/u.test(pathname)) return "image/png";
  return "application/octet-stream";
}

async function openFixture(page, { grouping = 'off' } = {}) {
  if (grouping != null) await page.addInitScript((value) => {
    if (localStorage.getItem('agent-hub.dashboard.group-workspaces') == null) {
      localStorage.setItem('agent-hub.dashboard.group-workspaces', value);
    }
  }, grouping);
  await page.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.hostname !== "agent-hub.test") return route.abort();
    if (requestUrl.pathname === "/") {
      const source = await readFile(new URL("index.html", WEB_APP_ROOT), "utf8");
      const body = source
        .replace(/\s*<script src="https:\/\/telegram\.org\/[^>]+><\/script>/u, "")
        .replace(/\s*<script src="\/browser-device-auth\.js" defer><\/script>/u, "")
        .replace(/\s*<script src="\/hub-client\.js" defer><\/script>/u, "")
        .replace("<!-- agent-hub-theme-styles -->", THEMES.map((id) => `<link rel="stylesheet" href="/themes/${id}/theme.css">`).join(""))
        .replace("</head>", `<script type="application/json" data-theme-catalog>${TEST_THEME_CATALOG}</script></head>`);
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body });
    }
    if (requestUrl.pathname === "/work-log.css") {
      return route.fulfill({
        status: 200,
        contentType: "text/css; charset=utf-8",
        body: await readFile(new URL("../../work-log.css", import.meta.url)),
      });
    }
    const relative = decodeURIComponent(requestUrl.pathname).replace(/^\/+/, "");
    if (!relative || relative.split("/").some((part) => !part || part === "." || part === "..")) {
      return route.fulfill({ status: 404, body: "Not found" });
    }
    try {
      return route.fulfill({
        status: 200,
        contentType: contentType(relative),
        body: await readFile(new URL(relative, WEB_APP_ROOT)),
      });
    } catch {
      return route.fulfill({ status: 404, body: "Not found" });
    }
  });
  await page.goto("http://agent-hub.test/", { waitUntil: "load" });
  await page.waitForFunction(() => window.AgentHub && window.AgentHubTaskBoard);
  await page.evaluate(() => {
    window.__boardActions = [];
    document.addEventListener("agenthub:board-action", (event) => {
      window.__boardActions.push(JSON.parse(JSON.stringify(event.detail)));
    });
  });
}

const workspaces = [
  { id: "one", name: "Agent HUB", streams: [{ id: "stream", name: "Nova", displayName: "Nova" }] },
  { id: "two", name: "DevOps", streams: [] },
];
const task = (id, values = {}) => ({
  id, taskNumber: `HUB-${id}`, title: `Задача ${id}`, text: `Задача ${id}`,
  description: "Описание задачи", bucket: "workspace", workspaceId: "one",
  workflowStatus: "new", status: "open", revision: 1, attachments: [], checklist: [],
  ...values,
});
const tasks = [
  task("1"), task("2", { workflowStatus: "testing" }),
  task("3", { workspaceId: "two", workflowStatus: "in_progress" }),
  task("4", { bucket: "notes", workspaceId: null }),
  task("5", { bucket: "backlog", workspaceId: null }),
  task("6", { workflowStatus: "done" }),
  task("7", { status: "done", workflowStatus: "done" }),
];

test("Dashboard renders current cards on first reveal and updates only addressed rows", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    for (const width of [1280, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 840 } });
      try {
        await openFixture(page, { grouping: "on" });
        const evidence = await page.evaluate(async ({ tasks, workspaces }) => {
          const root = document.documentElement;
          const board = document.querySelector("[data-task-board-columns]");
          const rail = document.querySelector("[data-workspace-task-list]");
          const card = (id) => board.querySelector(`[data-board-task-id="${id}"]`);
          const title = (id) => card(id)?.querySelector(".board-task-title")?.textContent;
          const view = (name) => document.querySelector(`[data-view-button="${name}"]`).click();
          const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
          const boardApi = window.AgentHubTaskBoard;
          const payload = { tasks, workspaces, selectedWorkspaceId: "one", selectedStreamId: "stream" };
          boardApi.setSnapshot(payload);
          const initial = { view: root.dataset.view, surface: root.dataset.surface,
            boardCards: board.querySelectorAll("[data-board-task-id]").length,
            railCards: rail.querySelectorAll("[data-board-task-id]").length };
          const patchTask = (updates) => {
            payload.tasks = payload.tasks.map(task => task.id === "1"
              ? { ...task, ...updates, revision: task.revision + 1 } : task);
            boardApi.setSnapshot(payload);
          };
          patchTask({ title: "Latest before reveal" });
          view("dashboard");
          await frame();
          const first = { view: root.dataset.view, title: title("1"),
            cards: board.querySelectorAll("[data-board-task-id]").length };
          const railBefore = rail.querySelector('[data-board-task-id="1"]');
          const other = card("2");
          const column = other.closest("[data-board-column-id]");
          other.focus();
          patchTask({ title: "Visible update" });
          const update = { title: title("1"), keepsOther: card("2") === other,
            keepsColumn: card("2").closest("[data-board-column-id]") === column,
            keepsFocus: document.activeElement === other,
            hiddenRailChanged: rail.querySelector('[data-board-task-id="1"]') !== railBefore };
          view("chat");
          patchTask({ title: "First hidden update" });
          patchTask({ title: "Second hidden update" });
          const boardTitleWhileHidden = title("1");
          view("dashboard");
          await frame();
          const afterHidden = { title: title("1"), keepsOther: card("2") === other };
          patchTask({ workflowStatus: "testing" });
          const afterMove = { status: card("1").querySelector("[data-workflow-status]").dataset.workflowStatus,
            cards: board.querySelectorAll("[data-board-task-id]").length };
          return { initial, first, update, boardTitleWhileHidden, afterHidden, afterMove };
        }, { tasks, workspaces });
        assert.equal(evidence.initial.view, "chat");
        assert.equal(evidence.initial.boardCards, 0);
        assert.equal(evidence.initial.railCards, evidence.initial.surface === "mobile" ? 0 : 3);
        assert.deepEqual(evidence.first, { view: "dashboard", title: "Latest before reveal", cards: 6 });
        assert.deepEqual(evidence.update, { title: "Visible update", keepsOther: true, keepsColumn: true,
          keepsFocus: true, hiddenRailChanged: false });
        assert.equal(evidence.boardTitleWhileHidden, "Visible update");
        assert.deepEqual(evidence.afterHidden, { title: "Second hidden update", keepsOther: true });
        assert.deepEqual(evidence.afterMove, { status: "testing", cards: 6 });
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test("Collapsed separate task column defers card updates but keeps its count current", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    await page.addInitScript(() => localStorage.setItem("agent-hub:activity-tasks-always-separate-column:v1", "true"));
    await openFixture(page);
    const evidence = await page.evaluate(async ({ tasks, workspaces }) => {
      const panel = document.querySelector("[data-workspace-task-panel]");
      const toggle = document.querySelector("[data-activity-task-toggle]");
      const heading = toggle.querySelector("[data-activity-task-heading]");
      const card = (id) => panel.querySelector(`[data-board-task-id="${id}"]`);
      const title = (id) => card(id)?.querySelector(".board-task-title")?.textContent;
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const snapshot = { tasks, workspaces, selectedWorkspaceId: "one", selectedStreamId: "stream" };
      const update = (id, values) => {
        snapshot.tasks = snapshot.tasks.map(task => task.id === id
          ? { ...task, ...values, revision: task.revision + 1 } : task);
        window.AgentHubTaskBoard.setSnapshot(snapshot);
      };
      window.AgentHubTaskBoard.setSnapshot(snapshot);
      await frame();
      const target = card("1");
      const neighbor = card("2");
      const initial = { ready: !!target && !!neighbor, count: heading.textContent, toggleVisible: !toggle.hidden };
      const records = [];
      const observer = new MutationObserver(batch => records.push(...batch));
      observer.observe(panel, { childList: true, subtree: true });
      const readHidden = () => ({
        display: getComputedStyle(panel).display, count: heading.textContent,
        replaces: records.splice(0).length, keepsTarget: card("1") === target,
      });
      toggle.click();
      await frame();
      update("1", { title: "First hidden update" });
      await frame();
      const first = readHidden();
      update("1", { title: "Second hidden update" });
      await frame();
      const second = readHidden();
      toggle.click();
      await frame();
      const reopened = { display: getComputedStyle(panel).display,
        title: title("1"), keepsNeighbor: card("2") === neighbor };
      toggle.click();
      await frame();
      records.length = 0;
      update("2", { status: "done" });
      await frame();
      const changedCount = { writes: records.length, count: heading.textContent, keepsNeighbor: card("2") === neighbor };
      toggle.click();
      await frame();
      const afterCount = { title: title("1"), neighborRemoved: !card("2") };
      observer.disconnect();
      return { initial, first, second, reopened, changedCount, afterCount };
    }, { tasks: [task("1"), task("2")], workspaces });
    assert.deepEqual(evidence.initial, { ready: true, count: "Задачи (2)", toggleVisible: true });
    for (const hidden of [evidence.first, evidence.second]) {
      assert.deepEqual(hidden, { display: "none", count: "Задачи (2)", replaces: 0, keepsTarget: true });
    }
    assert.notEqual(evidence.reopened.display, "none");
    assert.equal(evidence.reopened.title, "Second hidden update");
    assert.equal(evidence.reopened.keepsNeighbor, true);
    assert.deepEqual(evidence.changedCount, { writes: 0, count: "Задачи (1)", keepsNeighbor: true });
    assert.deepEqual(evidence.afterCount, { title: "Second hidden update", neighborRemoved: true });
  } finally {
    await browser.close();
  }
});

test("Chat task sections share a Workspace split and collapse independently", { timeout: 45_000 }, async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
      localStorage.setItem("agent-hub:activity-tasks-always-separate-column:v1", "true");
    });
    await openFixture(page);
    const panel = page.locator("[data-workspace-task-panel]");
    const split = panel.getByRole("separator");
    const streamToggle = panel.locator("[data-stream-task-toggle]");
    const workspaceToggle = panel.locator("[data-workspace-task-toggle]");
    const height = () => panel.evaluate(element => {
      const stream = element.querySelector("[data-stream-task-section]").getBoundingClientRect().height;
      const workspace = element.querySelector("[data-workspace-task-section]").getBoundingClientRect().height;
      return +(stream / (stream + workspace)).toFixed(2);
    });
    const setTasks = (rows) => page.evaluate(({ tasks, workspaces }) => {
      const chats = [["one", "stream"], ["one", "another"], ["two", "other"]].map(([workspaceId, streamId]) => ({
        id: streamId, title: streamId, workspaceId, streamId, streamName: streamId,
        provider: "codex", threadId: streamId, selected: streamId === "stream",
      }));
      document.documentElement.dataset.view = "chat";
      window.AgentHub.setTasks(chats);
      window.AgentHubTaskBoard.setSnapshot({
        tasks, workspaces, selectedWorkspaceId: "one", selectedStreamId: "stream",
      });
    }, { tasks: [
      ...rows,
      task("other-stream", { workspaceId: "two", streamId: "other" }),
      task("other-workspace", { workspaceId: "two" }),
    ], workspaces });
    const select = streamId => page.evaluate(id => window.AgentHub.selectTask(id), streamId);
    const few = [task("1", { streamId: "stream" }), task("2")];
    const dense = [...few, ...Array.from({ length: 28 }, (_, i) => task(`more-${i}`, { streamId: "stream" }))];
    await setTasks(few);
    await split.waitFor({ state: "visible" });
    assert.equal(await height(), 0.5);
    const { x, y, width, height: handleHeight } = await split.boundingBox();
    await page.mouse.move(x + width / 2, y + handleHeight / 2);
    await page.mouse.down();
    await page.mouse.move(x + width / 2, y + handleHeight / 2 + 99, { steps: 6 });
    await page.mouse.up();
    const saved = await height();
    assert.ok(saved > 0.6 && saved < 0.8, `drag visibly resized both lists: ${saved}`);
    const geometry = () => panel.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const rail = element.closest("[data-activity-rail]");
      return { top: rect.top, height: rect.height, stacked: rail.hasAttribute("data-activity-headings-stacked"),
        divider: element.querySelector("[data-workspace-task-resizer]").getBoundingClientRect().top };
    });
    const before = await geometry();
    await setTasks(dense);
    assert.equal(await height(), saved);
    const after = await geometry();
    assert.ok(Math.abs(after.divider - before.divider) < 1, "card count keeps divider pixel position " + JSON.stringify({ before, after }));
    assert.equal(await panel.locator("[data-stream-task-list]").evaluate(list => list.scrollHeight > list.clientHeight), true);

    await streamToggle.click();
    assert.equal(await streamToggle.getAttribute("aria-expanded"), "false");
    assert.equal(await workspaceToggle.getAttribute("aria-expanded"), "true");
    assert.equal(await split.isVisible(), false);
    await select("another");
    assert.equal(await streamToggle.getAttribute("aria-expanded"), "false");
    await select("other");
    assert.equal(await streamToggle.getAttribute("aria-expanded"), "true");
    assert.equal(await workspaceToggle.getAttribute("aria-expanded"), "true");
    assert.equal(await panel.locator('[data-stream-task-list] [data-board-task-id="other-stream"]').isVisible(), true);
    await workspaceToggle.click();
    assert.equal(await split.isVisible(), false);
    await select("stream");
    assert.equal(await streamToggle.getAttribute("aria-expanded"), "false");
    assert.equal(await workspaceToggle.getAttribute("aria-expanded"), "true");
    assert.equal(await panel.locator("[data-workspace-task-list] [data-board-task-id]").count(), dense.length);
    await streamToggle.click();
    assert.equal(await height(), saved);
    await workspaceToggle.click();
    assert.equal(await workspaceToggle.getAttribute("aria-expanded"), "false");
    assert.equal(await streamToggle.getAttribute("aria-expanded"), "true");
    await workspaceToggle.click();
    assert.equal(await height(), saved);
    await select("other");
    assert.equal(await streamToggle.getAttribute("aria-expanded"), "true");
    assert.equal(await workspaceToggle.getAttribute("aria-expanded"), "false");
    await workspaceToggle.click();
    assert.equal(await height(), 0.5);
    await split.press("ArrowUp");
    assert.equal(await height(), 0.45);
    await workspaceToggle.click();
    await select("stream");
    assert.equal(await height(), saved);
    await streamToggle.click();

    await page.reload({ waitUntil: "load" });
    await setTasks(dense);
    assert.equal(await streamToggle.getAttribute("aria-expanded"), "false");
    assert.equal(await panel.locator("[data-stream-task-list] [data-board-task-id]").count(), 0);
    assert.equal(await panel.locator("[data-workspace-task-list] [data-board-task-id]").count(), dense.length);
    await select("other");
    assert.equal(await streamToggle.getAttribute("aria-expanded"), "true");
    assert.equal(await workspaceToggle.getAttribute("aria-expanded"), "false");
    await select("stream");
    assert.equal(await streamToggle.getAttribute("aria-expanded"), "false");
    assert.equal(await workspaceToggle.getAttribute("aria-expanded"), "true");
    await streamToggle.click();
    assert.equal(await height(), saved);
    await page.setViewportSize({ width: 1100, height: 540 });
    assert.equal(await height(), saved);
    assert.equal(await split.isVisible(), true);
    if (process.env.HUB615_SCREENSHOT) await page.screenshot({ path: process.env.HUB615_SCREENSHOT });
    await select("other");
    await workspaceToggle.click();
    assert.equal(await height(), 0.45);
    assert.match(await page.title(), /Agent Hub/);
    assert.equal(new URL(page.url()).hostname, "agent-hub.test");
    assert.deepEqual(errors, []);

    await page.evaluate(() => document.dispatchEvent(new CustomEvent("agenthub:stream-view-settings-change", {
      detail: { key: "activityTasksSeparateColumn", value: false },
    })));
    await setTasks(few);
    await page.waitForFunction(() => document.documentElement.dataset.activityTaskColumn !== "separate");
    const combined = await geometry();
    await setTasks(dense);
    assert.deepEqual(await geometry(), combined);
    assert.equal(await height(), saved);
  } finally {
    await browser.close();
  }
});

test("Chat and Dashboard drag use the durable Task order and retain the Stream", { timeout: 45_000 }, async (t) => {
  const { chromium } = await import("playwright");
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-task-panel-order-"));
  const databaseFile = path.join(directory, "board.sqlite");
  let store = new TaskBoardStore({ databaseFile });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const create = (text) => store.create({ text, bucket: "workspace", workspaceId: "one", taskPrefix: "HUB" });
  const start = (record) => store.claim(record.id, {
    workspaceId: "one", streamId: "stream", provider: "codex",
    threadId: "fixture-thread", turnId: record.id, operationId: `claim-${record.id}`,
  });
  const older = start(create("Older stream task"));
  const workspaceTask = create("Workspace task");
  const newer = start(create("Newer stream task"));
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    await page.addInitScript(() => localStorage.setItem("agent-hub:activity-tasks-always-separate-column:v1", "true"));
    await openFixture(page);
    await page.evaluate(() => window.AgentHub.setTasks([{
      id: "stream", title: "Nova", workspaceId: "one", streamId: "stream", streamName: "Nova",
      provider: "codex", threadId: "fixture-thread", selected: true,
    }]));
    const payload = () => ({
      tasks: store.list({ includeDone: false }),
      workspaces, selectedWorkspaceId: "one", selectedStreamId: "stream",
    });
    const snapshot = () => page.evaluate(data => window.AgentHubTaskBoard.setSnapshot(data), payload());
    const applyMove = async (id, beforeId) => {
      const move = await page.evaluate(() => window.__boardActions.filter(action => action.type === "move").at(-1));
      assert.equal(move?.id, id);
      assert.equal(move.beforeId, beforeId);
      assert.equal(move.bucket, "workspace");
      assert.equal(move.workspaceId, "one");
      store.move(move.id, move);
      await snapshot();
      await page.evaluate(move => window.AgentHubTaskBoard.finishAction({ ...move, succeeded: true }), move);
    };
    const byId = (root, id) => root.locator(`[data-board-task-id="${id}"]`);
    const ids = (root) => root.locator("[data-board-task-id]").evaluateAll(cards => cards.map(card => card.dataset.boardTaskId));
    const stream = page.locator("[data-stream-task-list]");
    const other = page.locator("[data-workspace-task-list]");
    const streamToggle = page.locator("[data-stream-task-toggle]");
    await snapshot();
    assert.deepEqual(await ids(stream), [newer.id, older.id]);
    await byId(stream, newer.id).dragTo(byId(other, workspaceTask.id));
    assert.deepEqual(await page.evaluate(() => window.__boardActions.filter(action => action.type === "move")), []);
    const olderCard = byId(stream, older.id);
    const box = await olderCard.boundingBox();
    await byId(stream, newer.id).dragTo(olderCard, {
      targetPosition: { x: 16, y: Math.floor(box.height * 0.8) },
    });
    await applyMove(newer.id, null);
    assert.equal(store.task(newer.id).streamId, "stream");
    assert.deepEqual(await ids(stream), [older.id, newer.id]);

    await streamToggle.click();
    assert.deepEqual(await ids(stream), []);
    assert.deepEqual(await ids(other), [workspaceTask.id, older.id, newer.id]);
    await byId(other, newer.id).dragTo(byId(other, workspaceTask.id), {
      targetPosition: { x: 16, y: 5 },
    });
    await applyMove(newer.id, workspaceTask.id);
    assert.equal(store.task(newer.id).streamId, "stream");
    assert.deepEqual(await ids(other), [newer.id, workspaceTask.id, older.id]);

    await page.locator('[data-view-button="dashboard"]').click();
    await page.locator('[data-task-board-view="workspaces"]').click();
    const column = page.locator('[data-board-column-id="workspace:one"]');
    assert.deepEqual(await ids(column), [newer.id, workspaceTask.id, older.id]);
    await byId(column, newer.id).dragTo(byId(column, older.id));
    await applyMove(newer.id, older.id);
    assert.equal(store.task(newer.id).streamId, "stream");

    const newest = start(create("Newest Stream task"));
    store.close();
    store = new TaskBoardStore({ databaseFile });
    await snapshot();
    assert.deepEqual(await ids(column), [newest.id, workspaceTask.id, newer.id, older.id]);
    await page.locator('[data-view-button="chat"]').click();
    assert.equal(await streamToggle.getAttribute("aria-expanded"), "false");
    assert.deepEqual(await ids(other), [newest.id, workspaceTask.id, newer.id, older.id]);
    await streamToggle.click();
    assert.deepEqual(await ids(stream), [newest.id, newer.id, older.id]);
    assert.deepEqual(await ids(other), [workspaceTask.id]);
  } finally { await browser.close(); }
});

async function setBoard(page, boardWorkspaces = workspaces) {
  await page.evaluate(({ tasks, workspaces }) => {
    document.documentElement.dataset.view = "dashboard";
    window.AgentHubTaskBoard.setSnapshot({ tasks, workspaces, columnOrder: ["notes", "workspace:two", "workspace:one"] });
  }, { tasks, workspaces: boardWorkspaces });
}

test("Busy and archived Task cards offer reassignment and address the original revision", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 860 } });
      try {
        const errors = [];
        page.on("pageerror", error => errors.push(error.message));
        await openFixture(page);
        const entries = [task("1", { status: "started", streamId: "old", revision: 7, workflowStatus: "testing" }),
          task("2", { status: "done", streamId: "next", revision: 11, workflowStatus: "awaiting_implementation" }),
          task("3", { status: "started", streamId: "next", revision: 12, workflowStatus: "testing",
            assignedStartPending: true })];
        await page.evaluate(tasks => {
          document.documentElement.dataset.view = "dashboard";
          window.AgentHubTaskBoard.setSnapshot({
            tasks, workspaces: [{ id: "one", name: "Agent HUB", streams: [{ id: "old", name: "Old" }, { id: "next", name: "Next" }] }],
            conversations: [{ streamId: "old", running: true }], deferredInputs: [{ streamId: "old" }],
          });
        }, entries);
        for (const entry of entries) {
          if (entry.status === "done") await page.locator("[data-task-board-completed-toggle]").click();
          await page.locator(`[data-board-task-id="${entry.id}"]`).first().click();
          const card = page.locator("[data-task-card-modal]");
          assert.equal(await card.locator("[data-task-archive-trigger]").count(), entry.status === "done" ? 0 : 1);
          const assignedStart = card.getByRole("button", { name: "Запустить в назначенном Stream" });
          assert.equal(await assignedStart.count(), entry.assignedStartPending ? 1 : 0);
          if (entry.assignedStartPending) {
            if (process.env.AGENT_HUB_QA_SCREENSHOT) {
              await page.screenshot({ path: process.env.AGENT_HUB_QA_SCREENSHOT.replace(".png", "-assigned-" + width + ".png") });
            }
            await assignedStart.click();
            assert.deepEqual(await page.evaluate(() => {
              const { provider, ...action } = window.__boardActions.at(-1);
              return action;
            }), { type: "start", id: entry.id, workspaceId: "one", streamId: entry.streamId,
              expectedRevision: entry.revision, clientUserMessageId: "board-task:3:assigned:12" });
            await page.locator(`[data-board-task-id="${entry.id}"]`).first().click();
          }
          await card.getByRole("button", { name: "Переназначить…" }).click();
          const picker = page.locator("[data-task-start-modal]");
          const other = entry.streamId === "old" ? "next" : "old";
          const next = picker.getByRole("button", { name: other === "next" ? /Next/u : /Old/u });
          assert.equal(await next.isEnabled(), true);
          assert.equal(await picker.locator("[data-task-start-submit]").isEnabled(), true);
          if (process.env.AGENT_HUB_QA_SCREENSHOT && entry.id === "1") {
            await page.screenshot({ path: process.env.AGENT_HUB_QA_SCREENSHOT.replace(".png", "-" + width + ".png") });
          }
          await next.click();
          const { clientUserMessageId, provider, ...action } = await page.evaluate(() => window.__boardActions.at(-1));
          assert.ok(clientUserMessageId.startsWith(`board-task:${entry.id}:`));
          assert.ok(provider);
          assert.deepEqual(action, { type: "start", id: entry.id, workspaceId: "one",
            streamId: other, reassign: true, expectedRevision: entry.revision });
          if (entry.status === "done") await page.locator("[data-task-board-completed-toggle]").click();
        }
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test("Task card opens exact journal links and fences on-demand Git previews", { timeout: 30_000 }, async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.setDefaultTimeout(5_000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await openFixture(page);
      await page.evaluate(({ tasks, workspaces }) => {
        document.documentElement.dataset.view = "dashboard";
        tasks[0].workLog = [
          { provider: "codex", threadId: "old-thread", taskThreadId: "parent-thread", turnId: "exact-turn",
            summary: "Ревью без правок", status: "completed", createdAt: "2026-09-15T00:00:00Z" },
          { provider: "claude", summary: "Старая запись без адреса", status: "completed" },
        ];
        window.AgentHubTaskBoard.setSnapshot({ tasks, workspaces });
      }, { tasks, workspaces });
      await page.locator('[data-board-task-id="1"]').first().click();
      const panel = page.locator(".task-card-modal");
      assert.equal(await panel.getByText("Изменённые файлы", { exact: true }).count(), 0);
      const link = panel.getByRole("link", { name: "Ревью без правок" });
      assert.equal(await link.count(), 1);
      assert.equal(await link.getAttribute("href"), "#/chat/codex/parent-thread/turn/old-thread/exact-turn");
      await panel.getByRole("button", { name: "Git Diff", exact: true }).click();
      const first = await page.evaluate(() => window.__boardActions.at(-1));
      assert.equal(first.type, "diff");
      assert.equal(first.id, "1");
      await panel.getByRole("button", { name: "Git Diff", exact: true }).click();
      const second = await page.evaluate(() => window.__boardActions.at(-1));
      await page.evaluate(({ first, second }) => {
        window.AgentHubTaskBoard.showDiff({ ...second, result: { repositories: [
          { branch: "HUB-1", projectRoot: "task/worktree", text: "diff --git a/app.js b/app.js\n+new code" },
        ], truncated: true } });
        window.AgentHubTaskBoard.showDiff({ ...first, error: "stale error" });
      }, { first, second });
      const diff = panel.locator("[data-task-card-diff]");
      assert.match(await diff.textContent(), /new code/u);
      assert.match(await diff.textContent(), /Показана часть diff/u);
      assert.doesNotMatch(await diff.textContent(), /stale error/u);
      if (process.env.AGENT_HUB_QA_SCREENSHOT) {
        await page.screenshot({ path: process.env.AGENT_HUB_QA_SCREENSHOT.replace(".png", "-" + width + ".png") });
      }
      await link.click();
      assert.match(page.url(), /#\/chat\/codex\/parent-thread\/turn\/old-thread\/exact-turn$/u);
      await page.locator('[data-view-button="dashboard"]:visible, [data-mobile-dialogs-tab="dashboard"]:visible').first().click();
      await page.waitForFunction(() => document.documentElement.dataset.view === "dashboard");
      await page.locator('[data-board-task-id="2"]').first().click();
      await page.evaluate((old) => window.AgentHubTaskBoard.showDiff({
        ...old, error: "wrong Task",
      }), second);
      assert.equal(await panel.locator("[data-task-card-diff]").isVisible(), false);
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

test("Task details keep a compact scrollable description and expand it within the card", { timeout: 30_000 }, async (t) => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 600 }]) {
      const page = await browser.newPage({ viewport });
      page.setDefaultTimeout(5_000);
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await openFixture(page);
      const full = task("1", {
        title: "Full task title", streamId: "stream", workflowStatus: "testing",
        description: ["Full task title", ...Array.from({ length: 100 }, (_, index) =>
          `Paragraph ${index + 1}: full description.`)].join("\n"),
      });
      const short = task("2", { title: "Short task", description: "Short description.", workflowStatus: "testing" });
      await page.evaluate(({ full, short, workspaces }) => {
        document.documentElement.dataset.view = "dashboard";
        window.AgentHubTaskBoard.setSnapshot({ tasks: [full, short], workspaces });
        window.AgentHub.openStream = (workspaceId, streamId) => { window.__executorLink = [workspaceId, streamId]; };
      }, { full, short, workspaces });
      await page.locator('[data-task-board-columns] [data-board-task-id="1"]').click();
      const card = page.locator("[data-task-card-modal]");
      const header = card.locator(":scope > header");
      const title = header.getByRole("heading", { name: full.title, exact: true });
      const executor = card.getByRole("button", { name: /Nova/u });
      const status = card.getByRole("button", { name: "Статус задачи", exact: true });
      const text = card.getByRole("region", { name: "Запрос и заметки" });
      const toggle = card.locator("[data-task-card-description-toggle]");
      const editor = card.locator("[data-task-card-description]");
      const measure = () => text.evaluate(element => {
        const content = element.closest("[data-task-card-modal]");
        const button = element.nextElementSibling;
        const block = element.parentElement;
        const region = element.getBoundingClientRect();
        const control = button.getBoundingClientRect();
        return {
          height: region.height, scrollHeight: element.scrollHeight, scrollTop: element.scrollTop,
          contentScrollTop: content.scrollTop, buttonTop: control.top, textBottom: region.bottom,
          bottomRoom: content.getBoundingClientRect().bottom - control.bottom,
          rightRoom: block.getBoundingClientRect().right - control.right,
        };
      });
      await page.waitForFunction(() => document.querySelector("[data-task-card-modal]").open);
      assert.equal(await title.isVisible(), true);
      assert.equal(await header.getByText(full.taskNumber, { exact: true }).isVisible(), true);
      assert.equal(await card.getByText(full.title, { exact: true }).count(), 1);
      assert.equal(await card.getByText(full.taskNumber, { exact: true }).count(), 1);
      assert.equal(await editor.isVisible(), false);
      const [titleBox, executorBox, statusBox] = await Promise.all([title.boundingBox(), executor.boundingBox(), status.boundingBox()]);
      assert.ok(titleBox.y + titleBox.height <= executorBox.y && titleBox.y + titleBox.height <= statusBox.y);
      assert.ok(executorBox.x + executorBox.width < statusBox.x);
      assert.ok(Math.abs(executorBox.y - statusBox.y) < 14);
      assert.equal(await text.textContent(), full.description);
      const compact = await measure();
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      assert.ok(compact.height <= 128 && compact.scrollHeight > compact.height);
      assert.ok(compact.buttonTop >= compact.textBottom && compact.bottomRoom >= -1 && compact.rightRoom < 15);
      if (process.env.AGENT_HUB_QA_SCREENSHOT) {
        await card.screenshot({ path: process.env.AGENT_HUB_QA_SCREENSHOT.replace(".png", `-${viewport.width}-compact.png`) });
      }
      await text.press("PageDown");
      await page.waitForFunction(() => document.querySelector("[data-task-preview-description]").scrollTop > 0);
      const scrolled = await measure();
      assert.equal(scrolled.buttonTop, compact.buttonTop);
      assert.equal(scrolled.contentScrollTop, compact.contentScrollTop);

      await toggle.click();
      await page.waitForFunction(height => document.querySelector("[data-task-preview-description]").clientHeight > height + 40, compact.height);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const expanded = await measure();
      assert.equal(await toggle.textContent(), "Свернуть");
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      assert.ok(expanded.bottomRoom >= -1 && expanded.bottomRoom < 32, JSON.stringify(expanded));
      assert.ok(expanded.scrollHeight > expanded.height && expanded.buttonTop > scrolled.buttonTop);
      t.diagnostic(`${viewport.width}×${viewport.height}: description ${compact.height}px → ${expanded.height}px; button ${expanded.bottomRoom.toFixed(1)}px from dialog bottom`);
      if (process.env.AGENT_HUB_QA_SCREENSHOT) {
        await card.screenshot({ path: process.env.AGENT_HUB_QA_SCREENSHOT.replace(".png", `-${viewport.width}-expanded.png`) });
      }
      await status.click();
      await page.getByRole("listbox", { name: "Статус задачи" }).getByRole("option", { name: "In progress" }).click();
      assert.deepEqual(await page.evaluate(() => window.__boardActions.at(-1)), { id: "1", type: "status", status: "in_progress" });
      await page.evaluate(({ full, short, workspaces }) => {
        window.AgentHubTaskBoard.setSnapshot({
          tasks: [{ ...full, revision: 2, workflowStatus: "in_progress" }, short], workspaces,
        });
        window.AgentHubTaskBoard.finishAction({ id: "1", type: "status", succeeded: true });
      }, { full, short, workspaces });
      assert.equal((await status.textContent()).trim(), "In progress");
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");

      await toggle.click();
      await page.waitForFunction(height => document.querySelector("[data-task-preview-description]").clientHeight <= height, compact.height);
      assert.equal(await toggle.textContent(), "Раскрыть");
      await card.getByRole("button", { name: "Изменить" }).click();
      assert.equal(await editor.inputValue(), full.description);
      assert.equal(await toggle.isVisible(), false);
      await editor.fill(full.description + "\nSaved tail.");
      await card.getByRole("button", { name: "Сохранить изменения" }).click();
      const update = await page.evaluate(() => window.__boardActions.at(-1));
      assert.equal(update.type, "update");
      assert.equal(update.description, full.description + "\nSaved tail.");
      await page.evaluate(() => window.AgentHubTaskBoard.finishAction({ id: "1", type: "update", succeeded: true }));
      await page.locator('[data-task-board-columns] [data-board-task-id="1"]').click();
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      await executor.click();
      assert.deepEqual(await page.evaluate(() => window.__executorLink), ["one", "stream"]);
      assert.equal(await card.isVisible(), false);
      await page.locator('[data-task-board-columns] [data-board-task-id="2"]').click();
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      assert.equal(await card.getByRole("button", { name: "Не назначен" }).isDisabled(), true);
      assert.equal(await text.textContent(), "Short description.");
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
});

test("Task previews expand independently and reset on another card", { timeout: 35_000 }, async (t) => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  t.after(() => browser.close());
  for (const width of [1440, 390]) {
    const mobile = width === 390;
    const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(5000);
    await openFixture(page);
    const fields = ["requirements", "specification", "description"];
    const texts = Object.fromEntries(fields.map(key => [key, (key + " long text\n").repeat(100).trim()]));
    const refresh = revision => page.evaluate(({ tasks, workspaces }) => {
      document.documentElement.dataset.view = "dashboard";
      window.AgentHubTaskBoard.setSnapshot({ tasks, workspaces });
    }, { tasks: [task("1", { ...texts, revision }), task("2", texts)], workspaces });
    await refresh(1);
    const press = locator => mobile ? locator.tap() : locator.click();
    const open = id => press(page.locator('[data-task-board-columns] [data-board-task-id="' + id + '"]'));
    await open("1");
    const card = page.locator("[data-task-card-modal]");
    const toggle = key => card.locator("[data-task-card-" + key + "-toggle]");
    const region = key => card.locator("[data-task-preview-" + key + "]");
    const states = () => Promise.all(fields.map(key => toggle(key).getAttribute("aria-expanded")));
    const layout = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    for (const key of fields) {
      const field = region(key);
      assert.equal(await toggle(key).getAttribute("aria-controls"), await field.getAttribute("id"));
      assert.equal(await toggle(key).innerText(), "Раскрыть");
      const compact = await field.evaluate(el => el.clientHeight);
      await press(toggle(key));
      await layout();
      assert.equal(await toggle(key).innerText(), "Свернуть");
      const height = await field.evaluate(el => el.clientHeight);
      assert.ok(height > compact + 40, key + " at " + width + ": " + compact + " → " + height);
      assert.ok(await toggle(key).evaluate(el => {
        const rect = el.getBoundingClientRect();
        return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === el;
      }), key + " toggle is reachable at " + width);
    }
    await refresh(2);
    await layout();
    assert.deepEqual(await states(), ["true", "true", "true"]);
    await press(toggle("specification"));
    await layout();
    assert.deepEqual(await states(), ["true", "false", "true"]);
    assert.ok(await region("requirements").evaluate(el => el.clientHeight > 128));
    await page.keyboard.press("Escape");
    await open("2");
    assert.deepEqual(await states(), ["false", "false", "false"]);
    await page.close();
  }
});

test("Task modal adapts to long checklist text and expanded descriptions", { timeout: 30_000 }, async (t) => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5_000);
    await page.addInitScript(() => localStorage.setItem("agent-hub.dashboard.task-open", "modal"));
    await openFixture(page);
    const checklistText = "Check that the complete task details remain readable when the item contains an extended explanation. ".repeat(5).trim();
    const description = "The expanded description uses the available dialog width to reduce line wrapping. ".repeat(45).trim();
    const subjects = [
      task("1", { checklist: [{ id: "long", text: checklistText, completed: true }] }),
      task("2", { description }),
      task("3", { checklist: Array.from({ length: 16 }, (_, index) => ({ id: String(index), text: "Short item" })) }),
    ];
    await page.evaluate(({ subjects, workspaces }) => {
      document.documentElement.dataset.view = "dashboard";
      window.AgentHubTaskBoard.setSnapshot({ tasks: subjects, workspaces });
    }, { subjects, workspaces });
    const card = page.locator("[data-task-card-modal]");
    const toggle = card.locator("[data-task-card-description-toggle]");
    const afterLayout = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const open = async id => {
      await page.locator(`[data-task-board-columns] [data-board-task-id="${id}"]`).click();
      await afterLayout();
    };
    const close = () => page.keyboard.press("Escape");
    const geometry = () => card.evaluate(element => {
      const { width, left, right, bottom } = element.getBoundingClientRect();
      return { width, left, right, bottom, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth };
    });

    await open("2");
    const compact = await geometry();
    await toggle.click();
    await afterLayout();
    const expanded = await geometry();
    await toggle.click();
    await afterLayout();
    assert.equal((await geometry()).width, compact.width);
    await close();

    await open("3");
    assert.equal((await geometry()).width, compact.width, "many short items do not need a wider card");
    await close();
    await open("1");
    const checklist = await geometry();
    assert.equal(await card.locator(".task-checklist-text").textContent(), checklistText);
    t.diagnostic(`Desktop card widths: compact ${compact.width}px, expanded description ${expanded.width}px, long checklist ${checklist.width}px`);
    assert.ok(expanded.width > compact.width + 32, JSON.stringify(expanded));
    assert.ok(checklist.width > compact.width + 32, JSON.stringify(checklist));
    assert.equal(checklist.scrollWidth, checklist.clientWidth);

    await page.setViewportSize({ width: 390, height: 600 });
    await afterLayout();
    for (const id of ["1", "2"]) {
      if (id === "2") {
        await close();
        await open(id);
        await toggle.click();
        await afterLayout();
      }
      const mobile = await geometry();
      assert.ok(mobile.left >= 0 && mobile.right <= 390 && mobile.bottom <= 600, JSON.stringify(mobile));
      assert.equal(mobile.scrollWidth, mobile.clientWidth);
    }
  } finally { await browser.close(); }
});

test("the inert right panel keeps its compact description when the Task opens as a modal", { timeout: 20_000 }, async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.addInitScript(() => localStorage.setItem("agent-hub.dashboard.task-open", "both"));
    await openFixture(page);
    const description = "A paragraph of the Task description.\n".repeat(120);
    await page.evaluate(({ subject, workspaces }) => {
      document.documentElement.dataset.view = "dashboard";
      window.AgentHubTaskBoard.setSnapshot({ tasks: [subject], workspaces });
    }, { subject: task("1", { description }), workspaces });
    const item = page.locator('[data-task-board-columns] [data-board-task-id="1"]');
    const dialog = page.locator("[data-task-card-modal]");
    const backdrop = page.locator(".task-card-backdrop");
    const geometry = (card) => card.locator('.task-card-preview-description [role="region"]').evaluate(element => ({
      height: element.clientHeight,
      scrollHeight: element.scrollHeight,
      overflow: getComputedStyle(element).overflowY,
      whiteSpace: getComputedStyle(element).whiteSpace,
      buttonWithinCard: element.nextElementSibling.getBoundingClientRect().bottom
        <= element.closest(".task-card-modal").getBoundingClientRect().bottom,
    }));
    await item.click();
    assert.equal(await dialog.evaluate(element => element.matches(":modal")), false);
    const docked = await geometry(dialog);
    assert.ok(docked.scrollHeight > docked.height && docked.buttonWithinCard);
    await item.dblclick();
    assert.equal(await dialog.evaluate(element => element.matches(":modal")), true);
    assert.equal(await backdrop.evaluate(element => element.inert), true);
    assert.equal(await backdrop.getAttribute("aria-hidden"), "true");
    assert.deepEqual(await geometry(backdrop), docked);
  } finally { await browser.close(); }
});

test("deferred Task presentation cannot overwrite its description before an exact addressed read", { timeout: 20_000 }, async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await openFixture(page);
    const full = task("1", { description: "Complete retained description", detailsRevision: "revision-1" });
    const { description, ...summary } = full;
    await page.evaluate(({ summary, workspaces }) => {
      document.documentElement.dataset.view = "dashboard";
      window.AgentHubTaskBoard.setSnapshot({ tasks: [{ ...summary,
        detailsDeferred: true, presentationDeferred: true }], workspaces });
    }, { summary, workspaces });
    await page.locator('[data-board-task-id="1"]').first().click();
    await page.locator("[data-task-card-edit-toggle]").click();
    const editor = page.locator("[data-task-card-description]");
    assert.equal(await editor.isDisabled(), true);
    await page.locator("[data-task-card-editor]").evaluate(form => form.requestSubmit());
    assert.equal(await page.evaluate(() => window.__boardActions.filter(action => action.type === "update").length), 0);
    await page.evaluate(full => {
      const read = window.__boardActions.find(action => action.type === "read");
      window.AgentHubTaskBoard.showDetails({ ...read, result: { task: full } });
    }, full);
    assert.equal(await editor.isDisabled(), false);
    assert.equal(await editor.inputValue(), full.description);
    await editor.fill("User edited complete description");
    await page.locator("[data-task-card-editor]").evaluate(form => form.requestSubmit());
    assert.equal(await page.evaluate(() => window.__boardActions.find(action => action.type === "update").description),
      "User edited complete description");
  } finally {
    await browser.close();
  }
});

test("Task description editor submits text beyond the former character limit", { timeout: 20_000 }, async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await openFixture(page);
    await setBoard(page);
    await page.locator('[data-board-task-id="1"]').first().click();
    await page.locator("[data-task-card-edit-toggle]").click();
    const editor = page.locator("[data-task-card-description]");
    const description = "Полное описание 🚀 ".repeat(3_000).trim();
    await editor.fill("");
    await editor.focus();
    await page.keyboard.insertText(description);
    assert.equal(await editor.inputValue(), description);
    await page.locator(".task-card-modal").getByRole("button", { name: "Сохранить изменения", exact: true }).click();
    const action = await page.evaluate(() => window.__boardActions.at(-1));
    assert.equal(action.type, "update");
    assert.equal(action.description, description);
    if (process.env.AGENT_HUB_QA_SCREENSHOT) {
      await page.screenshot({ path: process.env.AGENT_HUB_QA_SCREENSHOT });
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("Task creation form submits complete long text", { timeout: 20_000 }, async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5_000);
    await openFixture(page);
    await setBoard(page);
    await page.locator("[data-task-board-settings-toggle]").click();
    await page.locator('[data-task-board-view="workspaces"]').click();
    await page.locator(".task-board-create-button").first().click();
    const input = page.locator(".task-board-inline-create textarea").first();
    const text = "Требования 🚀 ".repeat(3_000).trim();
    await input.focus();
    await page.keyboard.insertText(text);
    assert.equal(await input.inputValue(), text);
    await page.locator(".task-board-inline-create").first().getByRole("button", { name: "Добавить", exact: true }).click();
    const action = await page.evaluate(() => window.__boardActions.at(-1));
    assert.equal(action.type, "create");
    assert.equal(action.text, text);
  } finally {
    await browser.close();
  }
});

test("Blocked Dashboard status is red and retains its prerequisite across snapshots", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await openFixture(page);
      const blocked = task("42", { title: "Подключить фоны", workflowStatus: "blocked",
        blockedBy: { taskId: "41", taskNumber: "HUB-41" } });
      await page.evaluate(({ blocked, workspaces }) => {
        document.documentElement.dataset.view = "dashboard";
        window.AgentHubTaskBoard.setSnapshot({ tasks: [blocked], workspaces });
        document.querySelector('[data-task-board-view="statuses"]')?.click();
      }, { blocked, workspaces });
      const card = page.locator('[data-board-task-id="42"]').first();
      const badge = card.locator('[data-workflow-status="blocked"]');
      assert.equal(await badge.textContent(), "Blocked");
      assert.equal(await badge.evaluate((el) => getComputedStyle(el).color), "rgb(229, 72, 77)");
      assert.notEqual(await page.locator(".is-status-blocked .task-board-column-head h2").evaluate((el) => getComputedStyle(el).color), "rgb(229, 72, 77)");
      assert.notEqual(await card.locator(".board-task-blocked-reason").evaluate((el) => getComputedStyle(el).color), "rgb(229, 72, 77)");
      assert.equal(await card.locator(".board-task-blocked-reason").textContent(), "Ожидает релиза HUB-41");
      await card.click();
      assert.equal(await page.locator(".task-card-modal[open]").count(), 1);
      await page.keyboard.press("Escape");
      await page.evaluate(({ blocked, workspaces }) => window.AgentHubTaskBoard.setSnapshot({
        tasks: [{ ...blocked, revision: 2 }], workspaces,
      }), { blocked, workspaces });
      assert.equal(await badge.textContent(), "Blocked");
      await page.locator('[data-task-board-settings-toggle]').click();
      await page.locator('[data-task-board-view="workspaces"]').click();
      assert.equal(await badge.isVisible(), true);
      assert.equal(await badge.evaluate((el) => getComputedStyle(el).color), "rgb(229, 72, 77)");
      await page.screenshot({ path: path.join(os.tmpdir(), `hub235-blocked-${width}.png`) });
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
});

async function dropTask(page, taskId, target, { confirmMove = false } = {}) {
  const dataTransfer = await page.evaluateHandle((id) => {
    const transfer = new DataTransfer();
    window.AgentHubTaskReferences.beginDrag(transfer, { id, title: id });
    return transfer;
  }, taskId);
  await target.dispatchEvent("drop", { dataTransfer });
  await page.evaluate(() => window.AgentHubTaskReferences.endDrag());
  await dataTransfer.dispose();
  if (confirmMove) {
    await page.locator('[data-task-move-modal]').getByRole('button', { name: 'Перенести', exact: true }).click();
  }
  return page.evaluate(() => {
    const { requestId: _requestId, ...action } = window.__boardActions.at(-1) || {};
    return action;
  });
}

test("Status drops choose ownership, confirm Workspace changes and await the exact move result", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1752, height: 1000 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await openFixture(page, { grouping: 'on' });
    await setBoard(page);
    const target = page.locator('[data-task-board-group="workspace:two"] .is-status-testing');
    const source = page.locator('.is-backlog [data-board-task-id="5"]');
    await source.dragTo(target);
    const move = await page.evaluate(() => window.__boardActions.at(-1));
    assert.equal(move.type, 'move');
    assert.equal(move.id, '5');
    assert.equal(move.workspaceId, 'two');
    assert.ok(move.requestId);
    assert.equal(await page.evaluate(() => window.__boardActions.length), 1, 'status waits for the move receipt');
    await page.evaluate(move => window.AgentHubTaskBoard.finishAction({ ...move, requestId: 'other', succeeded: true }), move);
    assert.equal(await page.evaluate(() => window.__boardActions.length), 1, 'unrelated receipt cannot advance a move');
    await page.evaluate(({ move, tasks, workspaces }) => {
      const moved = tasks.map(task => task.id === '5' ? { ...task, bucket: 'workspace', workspaceId: 'two', revision: 2 } : task);
      window.AgentHubTaskBoard.setSnapshot({ tasks: moved, workspaces });
      window.AgentHubTaskBoard.finishAction({ ...move, succeeded: true });
      window.AgentHubTaskBoard.finishAction({ ...move, succeeded: true });
    }, { move, tasks, workspaces });
    const status = await page.evaluate(() => window.__boardActions.at(-1));
    assert.deepEqual(status, { type: 'status', id: '5', status: 'testing', requestId: move.requestId });
    assert.equal(await page.evaluate(() => window.__boardActions.length), 2, 'one status command even after a duplicate receipt');
    await page.evaluate(status => window.AgentHubTaskBoard.finishAction({ ...status, succeeded: false }), status);
    assert.equal(await page.getByText('Задача перенесена, но изменить статус не удалось. Текущий статус сохранён.', { exact: true }).isVisible(), true);
    assert.equal(await page.locator('[data-task-board-group="workspace:two"] .is-status-new [data-board-task-id="5"]').count(), 1, 'failed status retains the confirmed location and actual status');
    await setBoard(page);
    await page.evaluate(() => { window.__boardActions = []; });
    await page.locator('[data-task-board-group="workspace:one"] [data-board-task-id="1"]').dragTo(target);
    const dialog = page.locator('[data-task-move-modal]');
    assert.equal(await dialog.isVisible(), true);
    assert.match(await dialog.textContent(), /Agent HUB.*DevOps.*Привязка к потоку будет снята/su);
    assert.equal(await page.evaluate(() => window.__boardActions.length), 0);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => window.__boardActions.length), 0, 'Escape cancels without side effects');
    await dropTask(page, '1', target);
    await dialog.getByRole('button', { name: 'Перенести', exact: true }).click();
    assert.equal(await page.evaluate(() => window.__boardActions.length), 1);
    const crossMove = await page.evaluate(() => window.__boardActions.at(-1));
    assert.equal(crossMove.workspaceId, 'two');
    await page.evaluate(move => window.AgentHubTaskBoard.finishAction({ ...move, succeeded: false }), crossMove);
    assert.equal(await page.evaluate(() => window.__boardActions.length), 1, 'failed placement never sends a status command');
    assert.equal(await page.locator('[data-task-board-group="workspace:one"] [data-board-task-id="1"]').count(), 1);
    await dropTask(page, '1', target);
    await page.evaluate(({ tasks, workspaces }) => window.AgentHubTaskBoard.setSnapshot({
      tasks: tasks.map(task => task.id === '1' ? { ...task, revision: 9 } : task), workspaces,
    }), { tasks, workspaces });
    await dialog.getByRole('button', { name: 'Перенести', exact: true }).click();
    assert.equal(await page.evaluate(() => window.__boardActions.length), 1, 'changed Task invalidates the open confirmation');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("Flat status drop from Backlog asks for a Workspace only when the destination is ambiguous", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1752, height: 1000 } });
    await openFixture(page);
    await setBoard(page);
    const target = page.locator('[data-task-board-columns] .is-status-testing');
    await dropTask(page, '5', target);
    const dialog = page.locator('[data-task-move-modal]');
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await dialog.getByRole('button', { name: 'Перенести', exact: true }).isDisabled(), true);
    await dialog.getByRole('button', { name: 'Воркспейс назначения' }).click();
    await page.getByRole('option', { name: 'DevOps', exact: true }).click();
    await dialog.getByRole('button', { name: 'Перенести', exact: true }).click();
    const move = await page.evaluate(() => window.__boardActions.at(-1));
    assert.equal(move.workspaceId, 'two');
    await page.evaluate(move => window.AgentHubTaskBoard.finishAction({ ...move, succeeded: false }), move);
    await page.locator('[data-board-scope="workspace:one"]').click();
    await dropTask(page, '5', target);
    assert.equal(await dialog.count(), 0);
    assert.equal(await page.evaluate(() => window.__boardActions.at(-1).workspaceId), 'one');
  } finally { await browser.close(); }
});

test("Dashboard status labels can stay in English or follow the installation language", { timeout: 25_000 }, async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const preferenceKey = "agent-hub.task-status-language";
    await page.addInitScript(key => {
      if (!localStorage.getItem(key)) localStorage.setItem(key, "ru");
    }, preferenceKey);
    await openFixture(page);
    await setBoard(page);
    const useHubLanguage = (language, revision) => page.evaluate(({ language, revision }) => {
      window.AgentHubInterfaceLanguage.accept({ value: language, language, revision });
    }, { language, revision });
    const languageChoice = value => page.locator('[data-task-status-language="' + value + '"]');
    const testing = page.locator('[data-task-board-status-filter] option[value="testing"]');
    const backlog = page.locator('[data-board-column-id="backlog"] h2');
    const settings = page.locator("[data-task-board-settings-toggle]");
    await settings.click();
    assert.equal(await languageChoice("interface").getAttribute("aria-pressed"), "true");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), preferenceKey), "interface");
    await useHubLanguage("fr", 1);
    assert.equal(await languageChoice("interface").textContent(), "fr");
    assert.equal(await testing.textContent(), "En cours de test");
    assert.equal(await backlog.textContent(), "Carnet de tâches");
    await languageChoice("en").click();
    assert.equal(await testing.textContent(), "Testing");
    await useHubLanguage("de", 2);
    assert.equal(await languageChoice("interface").textContent(), "de");
    assert.equal(await testing.textContent(), "Testing");
    assert.equal(await backlog.textContent(), "Backlog");
    await languageChoice("interface").click();
    assert.equal(await testing.textContent(), "Im Test");
    await useHubLanguage("en", 3);
    assert.equal(await languageChoice("interface").textContent(), "en · Hub");
    assert.equal(await languageChoice("interface").getAttribute("aria-pressed"), "true");
    assert.equal(await page.evaluate(() => window.__boardActions.filter(action => action.type === "status").length), 0);
    await page.reload();
    await setBoard(page);
    await useHubLanguage("zh-Hans", 4);
    assert.equal(await languageChoice("interface").textContent(), "zh-Hans");
    assert.equal(await testing.textContent(), "测试中");
  } finally { await browser.close(); }
});

test("Dashboard keeps view and filters visible and restores Workspace grouping", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1487, height: 1058 } });
    await openFixture(page);
    await setBoard(page, workspaces.map((workspace) => ({ ...workspace, settings: { catalogFolder: 'Team' } })));
    const changeView = async (view) => {
      await page.getByRole('button', { name: 'Настройки доски', exact: true }).click();
      await page.locator(`[data-task-board-view="${view}"]`).click();
    };
    await page.locator('[data-board-scope="workspace:one"]').click();
    assert.equal(await page.locator('.task-board-toolbar [data-task-board-view]').count(), 3);
    assert.equal(await page.locator('[data-task-board-filter-controls] [data-task-status-language]').count(), 0);
    assert.equal(await page.locator('[data-task-board-completed-toggle]').isVisible(), true);
    await page.locator('[data-task-board-settings-toggle]').click();
    assert.equal(await page.locator('#task-board-settings').isVisible(), true);
    assert.equal(await page.locator('[data-task-status-language="interface"]').isVisible(), true);
    await page.locator('[data-task-board-view="workspaces"]').click();
    assert.equal(await page.locator('.task-board-sidebar').isVisible(), true);
    assert.equal(await page.locator('.task-board-scope-control').isVisible(), false);
    await page.locator('[data-board-scope="all"]').click();
    const columns = page.locator('[data-task-board-columns] .task-board-column');
    assert.deepEqual(await columns.locator('h2').allTextContents(), ['Бэклог', 'DevOps', 'Agent HUB', 'Заметки']);
    const workspace = page.locator('[data-task-board-columns] [data-board-destination="workspace:one"]');
    assert.equal(await workspace.locator('[data-board-task-id]').count(), 3);
    assert.equal(await workspace.locator('[data-board-task-id="2"] .board-task-status').isVisible(), true);
    const row = workspace.locator('[data-board-task-id="2"]');
    const statusBox = await row.locator('.board-task-status').boundingBox();
    const streamBox = await row.locator('.board-task-executor').boundingBox();
    assert.ok(statusBox.x >= streamBox.x + streamBox.width, 'status is to the right of the stream');
    assert.equal(statusBox.y, streamBox.y);
    await workspace.getByRole('button', { name: 'Создать', exact: true }).click();
    assert.equal(await workspace.locator('textarea').isVisible(), true);
    assert.deepEqual(await dropTask(page, '1', page.locator('[data-task-board-columns] [data-board-destination="workspace:two"]'), { confirmMove: true }),
      { type: 'move', id: '1', bucket: 'workspace', workspaceId: 'two', beforeId: null });
    await changeView('statuses');
    assert.equal(await page.locator('.task-board-sidebar').isVisible(), true);
    await page.locator('[data-board-scope="workspace:one"]').click();
    await page.locator('[data-board-scope="folder:Team"]').click();
    await changeView('workspaces');
    assert.equal(await columns.count(), 3, 'visible folder scope restricts Workspaces and keeps Backlog');
    await page.reload();
    await setBoard(page);
    assert.equal(await page.locator('[data-task-board-view="workspaces"]').getAttribute('aria-pressed'), 'true');
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.locator('.task-board-sidebar').isVisible(), false);
    assert.ok((await page.locator('[data-task-board-columns]').boundingBox()).y < 200);
    await changeView('statuses');
    assert.equal(await page.locator('.is-status-testing').count(), 1);
  } finally { await browser.close(); }
});

test("Dashboard saves each task opening mode and retains drafts when switching", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1487, height: 1058 } });
    await openFixture(page);
    await setBoard(page);
    const chooseMode = async (mode) => {
      await page.locator('[data-task-board-settings-toggle]').click();
      await page.locator(`[data-task-open-mode="${mode}"]`).click();
    };
    const row = page.locator('[data-task-board-columns] [data-board-task-id="1"]');
    const dialog = page.locator('[data-task-card-modal]');
    await chooseMode('modal');
    await row.dblclick();
    assert.equal(await dialog.evaluate((el) => el.matches(':modal')), true);
    assert.equal(await page.locator('.task-card-backdrop').count(), 0);
    assert.equal(await page.locator('[data-task-board]').evaluate((el) => el.classList.contains('has-open-task')), false);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-task-card-modal]').open);
    await chooseMode('side');
    await row.dblclick();
    assert.equal(await dialog.evaluate((el) => el.matches(':modal')), false);
    await row.press('Shift+Enter');
    assert.equal(await dialog.evaluate((el) => el.matches(':modal')), false);
    await page.locator('[data-task-card-edit-toggle]').click();
    await page.locator('[data-task-card-title]').fill('Сохранить черновик');
    await chooseMode('modal');
    assert.equal(await dialog.evaluate((el) => el.matches(':modal')), true);
    assert.equal(await page.locator('[data-task-card-title]').inputValue(), 'Сохранить черновик');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-task-card-modal]').open);
    await chooseMode('both');
    await row.dblclick();
    assert.equal(await dialog.evaluate((el) => el.matches(':modal')), true);
    assert.equal(await page.locator('.task-card-backdrop').isVisible(), true);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-task-card-modal]').matches(':modal'));
    assert.equal(await dialog.isVisible(), true);
    await page.keyboard.press('Escape');
    await chooseMode('side');
    await page.reload();
    await setBoard(page);
    await row.click();
    assert.equal(await dialog.evaluate((el) => el.matches(':modal')), false);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => document.querySelector('[data-task-card-modal]').matches(':modal'));
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-task-card-modal]').open);
    await page.locator('[data-task-board-settings-toggle]').click();
    const box = await page.locator('#task-board-settings').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390);
    assert.equal(await page.locator('[data-task-open-mode="side"]').getAttribute('aria-pressed'), 'true');
  } finally { await browser.close(); }
});

test("Native Task drag uses one bounded bitmap and delivers one Task in each board view", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    for (const view of ['grouped', 'flat', 'legacy']) {
      const page = await browser.newPage({ viewport: { width: 1752, height: 1000 } });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await openFixture(page, { grouping: view === 'grouped' ? 'on' : 'off' });
      await setBoard(page);
      await page.evaluate(() => {
        document.documentElement.dataset.theme = 'pulsar';
        document.documentElement.dataset.surface = 'browser';
        const textByCanvas = new WeakMap();
        const fill = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function(text, ...args) {
          const texts = textByCanvas.get(this.canvas) || [];
          texts.push(text); textByCanvas.set(this.canvas, texts);
          return fill.call(this, text, ...args);
        };
        const set = DataTransfer.prototype.setDragImage;
        DataTransfer.prototype.setDragImage = function(image, ...args) {
          window.__dragImage = { tag: image.tagName, width: image.width, height: image.height,
            texts: textByCanvas.get(image), dataUrl: image.toDataURL(),
            reference: window.AgentHubTaskReferences.fromTransfer(this) };
          return set.call(this, image, ...args);
        };
      });
      if (view === 'legacy') {
        await page.locator('[data-task-board-settings-toggle]').click();
        await page.locator('[data-task-board-view="workspaces"]').click();
      }
      const board = page.locator('[data-task-board-columns]');
      const source = board.locator('[data-board-task-id="1"]');
      const target = view === 'legacy' ? board.locator('[data-board-task-id="3"]')
        : view === 'grouped' ? page.locator('.task-board-matrix-head .is-status-testing')
          : board.locator('.is-status-testing .task-board-column-head');
      await source.dragTo(target);
      if (view === 'legacy') await page.getByRole('button', { name: 'Перенести', exact: true }).click();
      const image = await page.evaluate(() => window.__dragImage);
      assert.equal(image.tag, 'CANVAS', view);
      assert.equal(image.width, 360, view);
      assert.equal(image.height, 110, view);
      assert.equal(image.reference.taskId, '1', view);
      assert.ok(image.texts.includes('Задача 1'), view);
      assert.ok(!image.texts.some(text => /Задача [2-7]/u.test(text)), view);
      const actions = await page.evaluate(() => window.__boardActions);
      assert.equal(actions.length, 1, view);
      assert.equal(actions[0].id, '1', view);
      assert.equal(actions[0].type, view === 'legacy' ? 'move' : 'status', view);
      if (view !== 'legacy') assert.equal(actions[0].status, 'testing', view);
      assert.deepEqual(errors, [], view);
      await page.close();
    }
  } finally { await browser.close(); }
});

test("Backlog stays separate in every scope and hides status in docked and modal cards", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1487, height: 1058 } });
    await openFixture(page);
    await setBoard(page, workspaces.map((workspace) => ({ ...workspace, settings: { catalogFolder: "Team" } })));
    const board = page.locator('[data-task-board-columns]');
    assert.equal(await page.locator('[data-board-scope="all"] .task-workspace-folder-count').textContent(), '6');
    assert.equal(await page.locator('[data-board-scope="all"]').getAttribute('aria-label'), 'Все задачи, 6 текущих задач');
    for (const scope of ['all', 'workspace:one', 'folder:Team', 'notes']) {
      await page.locator(`[data-board-scope="${scope}"]`).click();
      assert.equal(await board.locator('[data-board-task-id="5"]').count(), 1);
      assert.equal(await board.locator('.is-backlog [data-board-task-id="5"]').count(), 1);
      assert.equal(await board.locator('[class*="is-status-"] [data-board-task-id="5"]').count(), 0);
    }
    const backlog = board.locator('[data-board-task-id="5"]');
    await backlog.click();
    const field = page.locator('[data-task-card-modal] .task-card-status-field');
    for (const theme of THEMES) {
      await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
      assert.equal(await backlog.locator('.board-task-status').isVisible(), false, theme);
      assert.equal(await field.isVisible(), false, theme);
    }
    await backlog.dblclick();
    assert.equal(await page.locator('[data-task-card-modal]').evaluate((el) => el.matches(':modal')), true);
    assert.equal(await field.isVisible(), false);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.locator('[data-board-scope="all"]').click();
    await board.locator('[data-board-task-id="1"]').click();
    assert.equal(await field.isVisible(), true, 'status returns for a Workspace task');
    assert.equal(await page.evaluate(() => window.__boardActions.length), 0, 'hiding status never changes task data');
  } finally { await browser.close(); }
});

test("Dashboard preserves scope, create, filter and native drop commands", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1487, height: 1058 } });
    await openFixture(page);
    await setBoard(page);
    const board = page.locator("[data-task-board-columns]");
    assert.equal(await board.locator(".task-board-column").count(), 7);
    assert.equal(await board.locator(".is-status-blocked").count(), 1);
    assert.equal(await board.locator(".is-backlog").count(), 1);
    assert.equal(await board.locator('[data-board-task-id="6"]').count(), 1, "workflow Done remains visible until closed");
    assert.equal(await board.locator('[data-board-task-id="1"]').getAttribute("draggable"), "true");
    const scopes = await page.locator("[data-task-board-scopes] button").allTextContents();
    assert.match(scopes[1], /Бэклог/u);
    assert.match(scopes[2], /Заметки/u);
    await page.getByRole("button", { name: /^Agent HUB,/u }).click();
    assert.equal(await board.locator('[data-board-task-id="3"]').count(), 0);
    assert.equal(await board.locator('[data-board-task-id="4"]').count(), 0);
    assert.equal(await board.locator('[data-board-task-id="5"]').count(), 1);
    await page.getByRole("button", { name: "Создать", exact: true }).click();
    assert.equal(await board.locator(".task-board-inline-create textarea").isVisible(), true);
    await page.getByRole("button", { name: /^Заметки,/u }).click();
    assert.equal(await board.locator('[data-board-task-id="4"]').count(), 1);
    assert.equal(await board.locator('[data-board-task-id="1"]').count(), 0);
    await page.getByRole("button", { name: /^Все задачи,/u }).click();
    assert.deepEqual(await dropTask(page, "1", page.locator('.is-status-testing')), { type: "status", id: "1", status: "testing" });
    const actionCount = await page.evaluate(() => window.__boardActions.length);
    await dropTask(page, "1", page.locator('.is-status-testing'));
    assert.equal(await page.evaluate(() => window.__boardActions.length), actionCount, "one pending status operation");
    await page.evaluate(() => window.AgentHubTaskBoard.finishAction({ type: "status", id: "1", succeeded: true }));
    await page.locator('[data-task-board-view="workspaces"]').click();
    assert.deepEqual(await dropTask(page, "1", board.locator('[data-board-destination="workspace:two"]'), { confirmMove: true }), { type: "move", id: "1", bucket: "workspace", workspaceId: "two", beforeId: null });
    await page.evaluate(() => window.AgentHubTaskBoard.finishAction({ ...window.__boardActions.at(-1), succeeded: true }));
    await page.getByRole("button", { name: /^Agent HUB,/u }).click();
    assert.deepEqual(await dropTask(page, "1", page.locator(".is-backlog")), { type: "move", id: "1", bucket: "backlog", beforeId: null });
    await page.getByRole("button", { name: /^Все задачи,/u }).click();
    await page.locator('[data-task-board-view="statuses"]').click();
    assert.equal(await page.locator("[data-task-board-filter-controls]").isVisible(), true);
    await page.locator('[data-task-board-settings-toggle]').click();
    await page.locator('[data-task-status-language="interface"]').click();
    await page.locator('[data-task-board-settings-toggle]').click();
    assert.match(await page.locator(".is-status-testing h2").textContent(), /Тест/u);
    await page.locator("[data-task-board-completed-toggle]").click();
    assert.equal(await board.locator(".board-task-card").count(), 1);
    assert.equal(await board.locator('[data-board-task-id="7"]').count(), 1);
  } finally { await browser.close(); }
});

test("Dashboard detail is a theme-safe grid panel and becomes a modal on narrow screens", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1487, height: 1058 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await openFixture(page);
    await setBoard(page, [...workspaces, ...Array.from({ length: 20 }, (_, index) => ({
      id: `extra-${index}`, name: `Дополнительный Workspace ${index}`, streams: [],
    }))]);
    await page.locator('[data-task-board-columns] [data-board-task-id="1"]').click();
    const dialog = page.locator("[data-task-card-modal]");
    for (const theme of THEMES) {
      await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
      const boxes = await page.evaluate(() => {
        const box = (selector) => {
          const r = document.querySelector(selector).getBoundingClientRect();
          return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width };
        };
        return { board: box("[data-task-board-columns]"), detail: box("[data-task-card-modal]"), toolbar: box(".task-board-toolbar"),
          filter: box("[data-task-board-completed-toggle]"), scopes: box("[data-task-board-scopes]"),
          modal: document.querySelector("[data-task-card-modal]").matches(":modal") };
      });
      assert.equal(boxes.modal, false, theme);
      assert.ok(boxes.board.right <= boxes.detail.x + 1, `${theme}: board does not overlap detail`);
      assert.ok(Math.abs(boxes.board.y - boxes.detail.y) < 1, `${theme}: aligned top boundaries`);
      assert.ok(boxes.toolbar.bottom <= boxes.board.y + 1, `${theme}: controls are above the board`);
      assert.ok(boxes.toolbar.x >= boxes.board.x - 1, `${theme}: controls align with board`);
      assert.ok(boxes.filter.right <= boxes.toolbar.right, `${theme}: filters stay inside toolbar with many Workspaces`);
      assert.ok(boxes.scopes.right <= boxes.board.x + 1, `${theme}: Workspace catalog stays beside board`);
      assert.ok(boxes.board.x >= 8 && boxes.detail.right < 1487, `${theme}: small outer gutters`);
      assert.equal(await page.locator('.task-board-row-head').first().evaluate((el) => {
        const cells = [...el.children].map((child) => child.getBoundingClientRect());
        return cells.every((cell, index) => index === 0 || cells[index - 1].right <= cell.x);
      }), true, `${theme}: metadata headings do not overlap`);
      assert.equal(await page.locator("[data-task-preview-title]").textContent(), "Задача 1");
    }
    await page.locator("[data-task-card-edit-toggle]").click();
    await page.locator("[data-task-card-title]").fill("Черновик без потери");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => document.querySelector("[data-task-card-modal]").matches(":modal"));
    assert.equal(await dialog.evaluate((el) => el.matches(":modal")), true);
    assert.equal(await page.locator("[data-task-card-title]").inputValue(), "Черновик без потери");
    const mobile = await dialog.boundingBox();
    assert.ok(mobile.x >= 0 && mobile.x + mobile.width <= 391);
    await page.setViewportSize({ width: 1487, height: 1058 });
    await page.waitForFunction(() => !document.querySelector("[data-task-card-modal]").matches(":modal"));
    assert.equal(await dialog.evaluate((el) => el.matches(":modal")), false);
    assert.equal(await page.locator("[data-task-card-title]").inputValue(), "Черновик без потери");
    await page.keyboard.press("Escape");
    assert.equal(await dialog.isVisible(), false);
    assert.equal(await page.locator('[data-task-board-columns] [data-board-task-id="1"]').evaluate((el) => document.activeElement === el), true);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("Dashboard groups existing folders, selects their Workspaces and opens the standard card on double click", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1487, height: 1058 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await openFixture(page);
    const groupedWorkspaces = workspaces.map((workspace) => ({ ...workspace, settings: { catalogFolder: "Команда" } }));
    await setBoard(page, groupedWorkspaces);
    const rows = page.locator("[data-task-board-columns]");
    const first = rows.locator('[data-board-task-id="1"]');
    assert.equal(await first.locator(".board-task-workspace").textContent(), "Agent HUB");
    const metadata = await first.evaluate((el) => {
      const box = (selector) => el.querySelector(selector).getBoundingClientRect().toJSON();
      return { id: box('.board-task-number'), workspace: box('.board-task-workspace'),
        stream: box('.board-task-executor'), title: box('.board-task-title') };
    });
    assert.equal(metadata.id.y, metadata.workspace.y);
    assert.equal(metadata.id.y, metadata.stream.y);
    assert.ok(metadata.id.right <= metadata.workspace.x);
    assert.ok(metadata.workspace.right <= metadata.stream.x);
    assert.ok(metadata.title.y >= metadata.workspace.bottom);
    assert.equal(metadata.title.x, metadata.id.x);
    const sidebar = page.locator('.task-board-sidebar');
    const sidebarBox = await sidebar.boundingBox();
    assert.ok(sidebarBox.x >= 8);
    assert.ok(sidebarBox.x + sidebarBox.width <= (await rows.boundingBox()).x);
    const folder = page.locator('[data-board-scope="folder:Команда"]');
    await folder.click();
    assert.equal(await rows.locator('[data-board-task-id="4"]').count(), 0);
    assert.equal(await rows.locator('[data-board-task-id="3"]').count(), 1);
    assert.equal(await rows.locator('.is-backlog').count(), 1);
    const toggle = page.locator('[data-board-folder-toggle="folder:Команда"]');
    const member = sidebar.locator('[data-board-scope="workspace:one"]');
    await toggle.click();
    assert.equal(await member.isVisible(), false);
    await toggle.click();
    assert.equal(await member.isVisible(), true);
    await member.click();
    assert.equal(await rows.locator('[data-board-task-id="3"]').count(), 0);
    assert.equal(await first.locator('.board-task-workspace').textContent(), '');
    await first.click();
    const dialog = page.locator("[data-task-card-modal]");
    assert.equal(await dialog.evaluate((el) => el.matches(":modal")), false);
    await first.dblclick();
    assert.equal(await dialog.evaluate((el) => el.matches(":modal")), true);
    assert.equal(await dialog.locator("[data-task-preview-title]").isVisible(), true);
    const backdrop = page.locator('.task-card-backdrop');
    assert.equal(await backdrop.isVisible(), true, 'right panel remains visible beneath the modal');
    assert.equal(await backdrop.getAttribute('inert'), '');
    assert.deepEqual(await backdrop.locator('[id], [data-task-card-title]').evaluateAll((elements) => elements.map((el) => ({ tag: el.tagName, id: el.id, data: el.getAttribute('data-task-card-title') }))), [], 'one editor identity');
    const dockBefore = await backdrop.boundingBox();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-task-card-modal]').matches(':modal'));
    assert.equal(await dialog.isVisible(), true, 'modal dismissal retains the right panel');
    assert.equal(await dialog.evaluate((el) => el.matches(':modal')), false);
    assert.equal(await backdrop.count(), 0);
    assert.equal((await dialog.boundingBox()).x, dockBefore.x);
    await page.keyboard.press('Escape');
    assert.equal(await dialog.isVisible(), false);
    await rows.locator('[data-board-task-id="2"]').dblclick();
    assert.equal(await dialog.evaluate((el) => el.matches(':modal')), true, 'double click from a later column with the panel closed');
    await dialog.getByRole("button", { name: "Изменить" }).click();
    assert.equal(await page.locator('[data-task-card-title]').inputValue(), 'Задача 2');
    await page.locator('[data-task-card-title]').fill('Черновик в модальной карточке');
    await page.locator('[data-task-card-close]').click();
    assert.equal(await dialog.evaluate((el) => el.matches(':modal')), false);
    assert.equal(await page.locator('[data-task-card-title]').inputValue(), 'Черновик в модальной карточке');
    await page.keyboard.press('Escape');
    await first.press('Shift+Enter');
    assert.equal(await dialog.evaluate((el) => el.matches(':modal')), true);
    await page.mouse.click(2, 2);
    assert.equal(await dialog.isVisible(), true, 'outside dismissal retains the panel');
    assert.equal(await dialog.evaluate((el) => el.matches(':modal')), false);
    await page.keyboard.press('Escape');
    await page.locator('[data-board-scope="all"]').click();
    await page.locator('[data-task-board-view="workspaces"]').click();
    assert.equal(await sidebar.locator('[data-board-scope="folder:Команда"]').getAttribute('data-board-destination'), null);
    assert.deepEqual(await dropTask(page, '1', sidebar.locator('[data-board-destination="workspace:two"]'), { confirmMove: true }),
      { type: 'move', id: '1', bucket: 'workspace', workspaceId: 'two', beforeId: null });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await sidebar.isVisible(), false);
    const mobileScope = page.locator('[data-task-board-scope-trigger]');
    const mobileControl = await mobileScope.locator('..').boundingBox();
    assert.ok(mobileControl.x >= 0 && mobileControl.x + mobileControl.width <= 390);
    await mobileScope.click();
    await page.locator('[data-task-board-scopes] [data-board-scope="workspace:two"]').click();
    assert.equal(await rows.locator('[data-board-task-id="1"]').count(), 0);
    assert.equal(await rows.locator('[data-board-task-id="3"]').count(), 1);
    await setBoard(page, workspaces);
    assert.equal(await page.locator(".task-board-folder").count(), 0);
    await page.setViewportSize({ width: 1487, height: 1058 });
    await page.locator('[data-board-scope="all"]').click();
    const clickPoint = await first.boundingBox();
    await first.click();
    const previousRow = await first.elementHandle();
    await setBoard(page, [...workspaces, { id: "three", name: "Another", streams: [] }]);
    assert.equal(await previousRow.evaluate((el) => el.isConnected), false);
    const secondClick = { detail: 2, button: 0, clientX: clickPoint.x + clickPoint.width / 2, clientY: clickPoint.y + clickPoint.height / 2 };
    await first.dispatchEvent('click', secondClick);
    await first.dispatchEvent('dblclick', secondClick);
    assert.equal(await dialog.evaluate((el) => el.matches(":modal")), false, "a replaced row cannot inherit a double click");
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});



test("Status matrix groups by Workspace, preserves navigation and supports the optional flat view", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1752, height: 1000 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await openFixture(page, { grouping: null });
    await setBoard(page);
    const board = page.locator('[data-task-board-columns]');
    const matrix = page.locator('[data-task-board-matrix]');
    const one = page.locator('[data-task-board-group="workspace:one"]');
    const two = page.locator('[data-task-board-group="workspace:two"]');
    const settings = page.locator('[data-task-board-settings-toggle]');
    const switchGrouping = async () => {
      await settings.click();
      await page.getByLabel('Группировать по воркспейсам', { exact: true }).click();
    };
    assert.equal(await matrix.isVisible(), true, 'grouped by default');
    assert.deepEqual(await page.locator('.task-board-lane-heading > span:first-child').allTextContents(), ['DevOps', 'Agent HUB', 'Заметки']);
    assert.equal(await board.locator('[data-board-task-id]').count(), 6);
    assert.equal(await one.locator('[data-board-task-id]').count(), 3);
    assert.equal(await two.locator('[data-board-task-id]').count(), 1);
    assert.equal(await board.locator('.is-backlog [data-board-task-id="5"]').count(), 1);
    assert.equal(await matrix.locator('[data-board-task-id="5"]').count(), 0);
    assert.equal(await page.locator('.task-board-matrix-head .is-status-new .task-board-count').textContent(), '2');
    const first = one.locator('[data-board-task-id="1"]');
    for (const theme of THEMES) {
      await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
      const cells = await one.locator('.task-board-lane-cell').evaluateAll((els) => els.map(el => el.getBoundingClientRect().toJSON()));
      const heads = await page.locator('.task-board-status-heading').evaluateAll((els) => els.map(el => el.getBoundingClientRect().toJSON()));
      assert.ok(cells.every((cell, i) => Math.abs(cell.x - heads[i].x) < 1 && Math.abs(cell.width - heads[i].width) < 8), theme);
      assert.ok(cells.every((cell) => Math.abs(cell.y - cells[0].y) < 1 && Math.abs(cell.bottom - cells[0].bottom) < 1), theme);
      const meta = await first.evaluate(el => ['.board-task-number', '.board-task-workspace', '.board-task-executor'].map(s => el.querySelector(s).getBoundingClientRect().toJSON()));
      assert.ok(meta[0].right <= meta[1].x && meta[1].right <= meta[2].x, theme);
      assert.notEqual(await first.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)', theme);
    }
    await first.dblclick();
    const dialog = page.locator('[data-task-card-modal]');
    assert.equal(await dialog.evaluate(el => el.matches(':modal')), true);
    await page.keyboard.press('Escape');
    assert.equal(await dialog.isVisible(), true);
    await page.keyboard.press('Escape');
    await one.locator('summary').click();
    assert.equal(await first.isVisible(), false);
    await setBoard(page);
    assert.equal(await first.isVisible(), false, 'collapse survives snapshot');
    await one.locator('summary').click();
    assert.equal(await first.isVisible(), true);
    assert.deepEqual(await dropTask(page, '1', one.locator('.is-status-testing')),
      { type: 'status', id: '1', status: 'testing' });
    await page.evaluate(() => window.AgentHubTaskBoard.finishAction({ type: 'status', id: '1', succeeded: true }));
    const actionCount = await page.evaluate(() => window.__boardActions.length);
    await dropTask(page, '1', two.locator('.is-status-testing'));
    assert.equal(await page.locator('[data-task-move-modal]').isVisible(), true);
    await page.getByRole('button', { name: 'Отмена', exact: true }).click();
    assert.equal(await page.evaluate(() => window.__boardActions.length), actionCount, 'cancelling a cross-Workspace drop sends no command');
    await dropTask(page, '5', one.locator('.is-status-testing'));
    assert.equal(await page.evaluate(() => window.__boardActions.at(-1).type), 'move', 'backlog first moves into the target Workspace');
    await page.getByRole('button', { name: 'Создать задачу в Agent HUB', exact: true }).click();
    assert.equal(await one.locator('textarea').isVisible(), true);
    await page.locator('[data-board-scope="workspace:one"]').click();
    assert.equal(await page.locator('.task-board-lane').count(), 1);
    assert.equal(await first.locator('.board-task-workspace').textContent(), '');
    await switchGrouping();
    assert.equal(await matrix.count(), 0);
    assert.equal(await board.locator('.is-status-testing').count(), 1);
    await page.reload();
    await setBoard(page);
    assert.equal(await matrix.count(), 0, 'grouping preference survives reload');
    await switchGrouping();
    assert.equal(await matrix.isVisible(), true);
    await settings.click();
    await page.locator('[data-task-board-view="workspaces"]').click();
    await settings.click();
    assert.equal(await page.locator('[data-task-board-grouping-setting]').isVisible(), false);
    await page.locator('[data-task-board-view="statuses"]').click();
    assert.equal(await matrix.isVisible(), true);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok((await board.boundingBox()).x + (await board.boundingBox()).width <= 391);
    await matrix.evaluate(el => { el.scrollLeft = 300; el.scrollTop = 80; });
    const scroll = await matrix.evaluate(el => ({ x: el.scrollLeft, y: el.scrollTop }));
    assert.ok(scroll.x > 0, 'optional mobile Kanban remains horizontally scrollable');
    await setBoard(page);
    assert.deepEqual(await matrix.evaluate(el => ({ x: el.scrollLeft, y: el.scrollTop })), scroll);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});


test("Status card surfaces survive theme overrides for open, started and completed Tasks", async () => {
  const { chromium } = await import('playwright');
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1752, height: 1000 } });
    await openFixture(page);
    await page.evaluate(({ tasks, workspaces }) => {
      document.documentElement.dataset.view = 'dashboard';
      document.documentElement.dataset.surface = 'browser';
      window.AgentHubTaskBoard.setSnapshot({ tasks, workspaces });
    }, { tasks: [task('open'), task('started', { status: 'started' }), task('closed', { status: 'done', workflowStatus: 'done' })], workspaces });
    const board = page.locator('[data-task-board-columns]');
    const surfaces = async () => board.locator('.board-task-card').evaluateAll(els => els.map(el => {
      const style = getComputedStyle(el);
      const context = document.createElement('canvas').getContext('2d');
      context.fillStyle = style.backgroundColor;
      context.fillRect(0, 0, 1, 1);
      return { background: style.backgroundColor, alpha: context.getImageData(0, 0, 1, 1).data[3],
        border: parseFloat(style.borderTopWidth), radius: parseFloat(style.borderTopLeftRadius) };
    }));
    for (const grouped of [false, true]) {
      if (grouped) {
        await page.locator('[data-task-board-settings-toggle]').click();
        await page.getByLabel('Группировать по воркспейсам', { exact: true }).click();
      }
      for (const theme of THEMES) {
        await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
        const cards = await surfaces();
        assert.equal(cards.length, 2);
        assert.equal(cards[0].background, cards[1].background, `${theme}: started and open share a surface`);
        for (const card of cards) {
          assert.ok(card.alpha >= 240, `${theme}: solid background`);
          assert.ok(card.border >= 1 && card.radius >= 5, `${theme}: card outline and rounding`);
        }
      }
      await page.locator('[data-task-board-completed-toggle]').click();
      for (const theme of THEMES) {
        await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
        const cards = await surfaces();
        assert.equal(cards.length, 1);
        assert.ok(cards[0].alpha >= 240 && cards[0].border >= 1 && cards[0].radius >= 5, `${theme}: closed surface`);
      }
      await page.locator('[data-task-board-completed-toggle]').click();
    }
    await page.evaluate(() => { document.documentElement.dataset.theme = 'pulsar'; });
    await board.locator('[data-board-task-id="started"]').dblclick();
    assert.equal(await page.locator('[data-task-card-modal]').evaluate(el => el.matches(':modal')), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('[data-task-card-modal]').isVisible(), true);
  } finally { await browser.close(); }
});


test("Chat rail keeps only headings and controls when its four lists are empty", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 840 } });
    await openFixture(page);
    const update = rows => page.evaluate(({ rows, workspaces }) => {
      document.documentElement.dataset.view = "chat";
      const current = { id: "stream", streamId: "stream", threadId: "stream", workspaceId: "one",
        streamName: "Nova", provider: "codex", selected: true };
      window.AgentHub.setTasks(rows.length ? [
        { ...current, running: true, startedAt: new Date().toISOString() },
        { ...current, id: "other", streamId: "other", threadId: "other", streamName: "Other",
          selected: false, lastActivity: new Date().toISOString() },
      ] : [current]);
      window.AgentHubTaskBoard.setSnapshot({
        tasks: rows, workspaces, selectedWorkspaceId: "one", selectedStreamId: "stream",
      });
    }, { rows, workspaces });
    const assertEmpty = async () => {
      const sections = page.locator("[data-activity-stream-column] section, [data-workspace-task-panel] section");
      assert.equal(await sections.count(), 4);
      for (const section of await sections.all()) {
        const header = section.locator("header");
        assert.ok(await header.locator("strong").isVisible());
        assert.ok(await header.locator("button").first().isVisible());
        assert.equal((await section.innerText()).trim(), (await header.innerText()).trim());
      }
    };
    await update([]);
    await assertEmpty();
    await update([task("1", { streamId: "stream" }), task("2")]);
    assert.ok(await page.locator('[data-activity-stream-list] [data-activity-task-id="stream"]').isVisible());
    assert.ok(await page.locator('[data-activity-recent-list] [data-activity-task-id="other"]').isVisible());
    assert.ok(await page.locator('[data-stream-task-list] [data-board-task-id="1"]').isVisible());
    assert.ok(await page.locator('[data-workspace-task-list] [data-board-task-id="2"]').isVisible());
    await update([]);
    await assertEmpty();
  } finally {
    await browser.close();
  }
});

test("activity rail keeps running effects and drags compact Tasks into the composer", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 2048, height: 1100 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await openFixture(page);
    await page.evaluate(({ tasks, workspaces }) => {
      document.documentElement.dataset.view = "chat";
      document.documentElement.dataset.streamStatusEffect = "dynamic";
      window.AgentHub.setTasks([{
        id: "conversation", workspaceId: "one", workspaceName: "Hub",
        streamId: "stream", streamName: "Sirius", title: "Hub", provider: "codex",
        running: true, selected: true, startedAt: new Date().toISOString(),
        run: { turnId: "turn1", operationKind: "user-turn",
          providerStart: { turnId: "turn1", state: "observed" } },
      }]);
      window.AgentHubTaskBoard.setSnapshot({ tasks: [tasks[0]], workspaces });
      window.AgentHubTaskBoard.setSelectedWorkspace("one");
    }, { tasks, workspaces });
    const effect = await page.locator(".activity-stream-item[data-running]")
      .evaluate((element) => {
        const layer = element.querySelector(".stream-effect-layer");
        return layer && getComputedStyle(layer.querySelector(".stream-run-track")).animationName;
      });
    assert.equal(effect, "stream-track-clockwise");
    const source = await page.locator(".board-task-card.is-compact").first().boundingBox();
    const target = await page.locator(".chat-pane").boundingBox();
    await page.mouse.move(source.x + 30, source.y + 25);
    await page.mouse.down();
    await page.mouse.move(source.x + 33, source.y + 25);
    await page.mouse.move(source.x + 38, source.y + 25);
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 15 });
    await page.mouse.up();
    const reference = page.locator(".attachment-task-reference");
    await reference.waitFor({ state: "visible" });
    assert.equal(await reference.count(), 1);
    assert.match(await reference.innerText(), /HUB-1/u);
    assert.equal(await page.locator("[data-toast].visible").count(), 0);
    if (process.env.AGENT_HUB_TEST_SCREENSHOT) await page.screenshot({ path: process.env.AGENT_HUB_TEST_SCREENSHOT });
    await page.evaluate(({ tasks, workspaces }) => {
      document.documentElement.dataset.view = "dashboard";
      window.AgentHubTaskBoard.setSnapshot({ tasks: [{ ...tasks[0], triageStatus: "failed", triageError: "Historical failure" }], workspaces });
    }, { tasks, workspaces });
    await page.locator("[data-board-task-id]:visible").first().dblclick();
    assert.equal(await page.getByRole("button", { name: "Повторить Spark", exact: true }).count(), 0);
    assert.deepEqual(await page.evaluate(() => window.__boardActions), []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});


test("activity rail clips running effects to each card without horizontal overflow", async () => {
  const { chromium } = await import("playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 2048, height: 1100 } });
    await openFixture(page);
    await page.evaluate(() => {
      document.documentElement.dataset.view = "chat";
      document.documentElement.dataset.streamStatusStyle = "edge";
      window.AgentHub.setTasks(["Sirius", "S3"].map((name, index) => ({
        id: `conversation-${index}`, workspaceId: "one", workspaceName: "Agent HUB",
        streamId: `stream-${index}`, streamName: name, title: "Agent HUB", provider: "codex",
        running: true, selected: !index, startedAt: new Date().toISOString(),
        run: { turnId: `turn-${index}`, operationKind: "user-turn",
          providerStart: { turnId: `turn-${index}`, state: "observed" } },
      })));
    });
    const checks = await page.evaluate(() => ["static", "dynamic"].flatMap((effect) => {
      document.documentElement.dataset.streamStatusEffect = effect;
      return [0, 500, 1200].map((time) => {
        for (const animation of document.getAnimations()) { animation.pause(); animation.currentTime = time; }
        return {
          effect, time,
          cards: [...document.querySelectorAll(".activity-stream-item[data-running]")].map((card) => {
            const outer = card.getBoundingClientRect();
            const layer = card.querySelector(".stream-effect-layer").getBoundingClientRect();
            return { clipped: getComputedStyle(card).overflow === "hidden",
              inside: layer.left >= outer.left && layer.top >= outer.top
                && layer.right <= outer.right && layer.bottom <= outer.bottom };
          }),
          overflow: [...document.querySelectorAll(".activity-rail, .activity-stream-list")]
            .some((element) => element.scrollWidth > element.clientWidth + 1),
        };
      });
    }));
    for (const check of checks) {
      assert.equal(check.cards.length, 2);
      assert.ok(check.cards.every((card) => card.clipped && card.inside), `${check.effect}/${check.time}: animation escapes its card`);
      assert.equal(check.overflow, false, `${check.effect}/${check.time}: horizontal scrollbar`);
    }
  } finally {
    await browser.close();
  }
});
