import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';
import { launchBrowser, openFixture, snapshot, bridgeCalls } from './composer-production.fixture.mjs';

async function choose(page, selector, value) {
  if (selector === '[data-task-board-scope-trigger]') {
    if (page.viewportSize().width < 960) await page.locator(selector).click();
    await page.locator('[data-task-board-scopes] [data-board-scope="' + value + '"]').click();
    return;
  }
  const button = page.locator(selector).locator('..').getByRole('button');
  await button.click();
  const menu = await button.getAttribute('aria-controls');
  await page.locator(`#${menu} [data-value="${value}"]`).click();
}

test("choosing Done on an open Dashboard card sends the explicit manual mode", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const data = snapshot();
    data.boardTasks = [tasks[1]];
    const diagnostics = await openFixture(page, { fixtureSnapshot: data });
    await page.locator('[data-view-button="dashboard"]').click();
    await page.locator('[data-task-board] [data-board-task-id="card-1"]').click();
    await choose(page, '[data-task-card-status]', 'done');
    await page.waitForFunction(() => window.__agentHubFixture.log.some(entry => entry.action === "board-task-status"));
    const calls = await bridgeCalls(page, "board-task-status");
    assert.equal(calls.length, 1);
    const { id, status, statusMode, responseView } = calls[0].params;
    assert.deepEqual({ id, status, statusMode, responseView },
      { id: "card-1", status: "done", statusMode: "manual", responseView: "task-board" });
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});

const tasks = Array.from({ length: 35 }, (_, i) => ({
  id: `card-${i}`, taskNumber: `HUB-${i + 1}`, title: `Задача ${i + 1}`,
  description: 'Сохранённое описание', status: 'open', revision: 1,
  bucket: i === 0 ? 'backlog' : 'workspace', workspaceId: i === 0 ? null : 'workspace-1',
  workflowStatus: i % 2 ? 'testing' : 'new', attachments: [], checklist: [],
}));

for (const width of [1600, 390]) test(`status filter shows one full-width column at ${width}px`, { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const data = snapshot();
    data.boardTasks = tasks;
    const diagnostics = await openFixture(page, { fixtureSnapshot: data });
    await page.locator(width < 960 ? '[data-mobile-button="dashboard"]' : '[data-view-button="dashboard"]').click();
    const board = page.locator('[data-task-board]');
    for (const view of ['statuses', 'workspaces', 'list']) {
      await board.locator('[data-task-board-view="' + view + '"]').click();
      assert.equal(await board.locator('.task-board-scope-control').isVisible(), width < 960);
      assert.equal(await board.locator('.task-board-sidebar').isVisible(), width >= 960);
    }
    await board.locator('[data-task-board-view="statuses"]').click();
    for (const grouped of [false, true]) {
      await board.locator('[data-task-board-grouping-toggle]').setChecked(grouped);
      await choose(page, '[data-task-board-status-filter]', 'testing');
      assert.equal(await board.locator('.task-board-column.is-backlog').count(), 0);
      const headings = grouped ? board.locator('.task-board-matrix-head .task-board-column')
        : board.locator('.task-board-status-columns > .task-board-column');
      assert.equal(await headings.count(), 1);
      assert.equal(await headings.first().getAttribute('data-board-destination'), 'status:all:testing');
      assert.equal(await board.locator('[data-board-task-id]').count(), 17);
      const host = await board.locator('.task-board-columns').boundingBox();
      const column = await headings.first().boundingBox();
      assert.ok(column.width >= host.width - 45, JSON.stringify({ host, column }));
      await choose(page, '[data-task-board-status-filter]', 'done');
      assert.equal(await headings.count(), 1, 'empty selected status keeps its heading');
      assert.equal(await board.locator('[data-board-task-id]').count(), 0);
      await choose(page, '[data-task-board-status-filter]', 'new');
      assert.equal(await board.locator('[data-board-task-id]').count(), 18, 'matching Backlog tasks remain visible');
      if (grouped) assert.equal(await board.locator('[data-task-board-group="backlog"] .task-board-lane-heading').textContent(), 'Бэклог1');
      await choose(page, '[data-task-board-status-filter]', 'all');
      assert.equal(await headings.count(), grouped ? 5 : 6, 'all statuses restores the board');
      assert.equal(await board.locator('.task-board-column.is-backlog').count(), 1);
      const band = await board.evaluate(root => {
        const toolbar = root.querySelector('.task-board-toolbar').getBoundingClientRect();
        const nodes = Array.from(root.querySelectorAll('.task-board-column-head'));
        const headers = nodes.map(node => node.getBoundingClientRect());
        const cells = root.querySelectorAll('.task-board-lane .task-board-lane-cell');
        return {
          left: headers[0].left - toolbar.left,
          top: headers[0].top - toolbar.bottom,
          dividers: headers.slice(0, -1).map((rect, i) => {
            const column = i && cells.length ? cells[i - 1] : nodes[i].parentElement;
            return rect.right - column.getBoundingClientRect().right;
          }),
          offsets: headers.slice(1).map((rect, i) => [rect.left - headers[i].right, rect.top - headers[0].top]),
        };
      });
      assert.equal(band.left, 0);
      assert.equal(band.top, 0);
      assert.deepEqual(band.dividers, [0, 0, 0, 0, 0]);
      assert.deepEqual(band.offsets, Array.from({ length: 5 }, () => [0, 0]));
    }
    assert.deepEqual(diagnostics, []);
  } finally {
    await browser.close();
  }
});

test("Task status label follows the card immediately and its first frame shows the compact description", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.setDefaultTimeout(5000);
    const data = snapshot();
    const first = { ...tasks.find(task => task.bucket === "workspace"), workflowStatus: "testing" };
    const target = { ...first, id: "awaited-card", taskNumber: "HUB-630", title: "Awaited card",
      workflowStatus: "awaiting_implementation", revision: 24, detailsRevision: "24:5:3",
      detailsDeferred: true, presentationDeferred: true, descriptionPreview: "First lines of the description" };
    data.boardTasks = [first, target];
    await openFixture(page, { fixtureSnapshot: data });
    await page.evaluate(() => {
      const bridge = window.__agentHubVscode;
      const post = bridge.postMessage.bind(bridge);
      window.__cardReads = [];
      bridge.postMessage = message => {
        if (message.action === "board-task-read") return window.__cardReads.push(message);
        post(message);
      };
    });
    await page.locator('[data-view-button="dashboard"]').click();
    await page.locator(`[data-task-board] [data-board-task-id="${first.id}"]`).click();
    const status = page.locator("[data-task-card-status]");
    const menuButton = status.locator("..").getByRole("button");
    await menuButton.click();
    await page.keyboard.press("Escape");
    await page.locator('[data-task-card-close]').click();
    await page.evaluate(id => document.dispatchEvent(new CustomEvent("agenthub:task-reference-open", {
      detail: { taskId: id },
    })), target.id);
    const preview = page.locator("[data-task-preview-description]");
    assert.equal(await status.inputValue(), "awaiting_implementation");
    assert.equal(await menuButton.innerText(), "Awaiting implementation");
    assert.equal(await preview.innerText(), target.descriptionPreview);
    await page.waitForFunction(() => window.__cardReads.length === 1);
    await menuButton.click();
    await page.keyboard.press("Escape");
    assert.equal(await menuButton.innerText(), "Awaiting implementation");
    assert.deepEqual(await bridgeCalls(page, "board-task-status"), []);
    await page.evaluate(value => {
      const request = window.__cardReads[0];
      window.dispatchEvent(new MessageEvent("message", {
        data: { type: "agenthub:control-result", id: request.id, ok: true, result: { task: value } },
      }));
    }, { ...target, presentationDeferred: false, detailsDeferred: false,
      description: "Exact long description ".repeat(1600) });
    await page.waitForFunction(() => document.querySelector("[data-task-preview-description]").textContent.startsWith("Exact long description"));
    assert.equal(await menuButton.innerText(), "Awaiting implementation");
    await page.locator("[data-task-card-edit-toggle]").click();
    const editor = page.locator("[data-task-card-description]");
    await editor.fill("Unsubmitted draft");
    await page.evaluate(({ first, target, workspaces }) => window.AgentHubTaskBoard.setSnapshot({
      tasks: [first, { ...target, revision: 25, detailsRevision: "25:6:3", workflowStatus: "done" }], workspaces,
    }), { first, target, workspaces: data.workspaces });
    assert.equal(await editor.inputValue(), "Unsubmitted draft");
    assert.equal(await status.inputValue(), "done");
    assert.equal(await menuButton.innerText(), "Done");
    assert.deepEqual(await bridgeCalls(page, "board-task-status"), []);
  } finally { await browser.close(); }
});

for (const width of [1600, 390]) test(`board filters and list work at ${width}px`, { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(5000);
    const data = snapshot();
    data.boardTasks = tasks;
    const diagnostics = await openFixture(page, { fixtureSnapshot: data });
    await page.locator(width < 960 ? '[data-mobile-button="dashboard"]' : '[data-view-button="dashboard"]').click();
    const board = page.locator('[data-task-board]');
    const cards = board.locator('[data-board-task-id]');
    assert.equal(await board.locator('[data-task-board-view="list"]').isVisible(), true);
    if (width < 960) assert.equal(await board.locator('[data-task-board-view="list"]').getAttribute('aria-pressed'), 'true');
    else await board.locator('[data-task-board-view="list"]').click();
    assert.equal(await cards.count(), 35);
    await choose(page, '[data-task-board-status-filter]', 'testing');
    assert.equal(await cards.count(), 17);
    await choose(page, '[data-task-board-scope-trigger]', 'backlog');
    assert.equal(await cards.count(), 0);
    await choose(page, '[data-task-board-status-filter]', 'all');
    assert.equal(await cards.count(), 1);
    await choose(page, '[data-task-board-scope-trigger]', 'workspace:workspace-1');
    assert.equal(await cards.count(), 34);
    await board.getByRole('button', { name: 'Создать', exact: true }).click();
    assert.equal(await board.locator('.task-board-inline-create textarea').isVisible(), true);
    await board.getByRole('button', { name: 'Отмена', exact: true }).click();
    await cards.last().scrollIntoViewIfNeeded();
    assert.equal(await cards.last().isVisible(), true);
    const fits = await board.evaluate(node => ({
      page: document.documentElement.scrollWidth <= innerWidth,
      list: node.querySelector('.task-board-column-list').scrollWidth <= node.querySelector('.task-board-column-list').clientWidth + 1,
    }));
    assert.deepEqual(fits, { page: true, list: true });
    await cards.first().click();
    assert.equal(await page.locator('[data-task-card-modal]').isVisible(), true);
    assert.equal(await page.locator('[data-task-card-status]').locator('..').getByRole('button').isVisible(), true);
    await page.locator('[data-task-card-close]').click();
    await board.locator('[data-task-board-view="workspaces"]').click();
    assert.equal(await cards.count(), 35, 'Workspace view filters Workspaces and keeps the separate Backlog');
    await board.locator('[data-task-board-view="list"]').click();
    await page.reload();
    await page.locator(width < 960 ? '[data-mobile-button="dashboard"]' : '[data-view-button="dashboard"]').click();
    assert.equal(await board.locator('[data-task-board-view="list"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await cards.count(), 35);
    if (process.env.AGENT_HUB_QA_DIR) {
      await mkdir(process.env.AGENT_HUB_QA_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.AGENT_HUB_QA_DIR, `dashboard-${width}.png`) });
    }
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});

test("status updates keep the existing Stream overflow layout during scroll", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const data = snapshot();
    data.settings.streamOrderMode = "manual";
    data.selected.streamOrderMode = "manual";
    for (let index = 2; index < 28; index++) {
      const streamId = "overflow-fixture-" + index;
      const threadId = "overflow-thread-" + index;
      const title = "Fixture stream " + index;
      data.tasks.push({ ...data.tasks[1], streamId, threadId, streamName: title,
        streamDisplayName: title, streamOrdinal: index + 1 });
      data.workspaces[0].streams.push({
        id: streamId, name: title, displayName: title, ordinal: index + 1, threads: [{ id: threadId }],
      });
    }
    const { loadThemeRegistry } = createRequire(import.meta.url)("../../theme-registry.cjs");
    const registry = loadThemeRegistry(fileURLToPath(new URL("../../assets/web-app/", import.meta.url)));
    const themeRegistry = { ...registry, themes: registry.themes.filter(theme => ["orbit", "nexus"].includes(theme.id)) };
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot: data, themeRegistry });
    const tabs = page.locator("[data-stream-tabs]");
    const overflow = tabs.locator("[data-stream-overflow-toggle]");
    await overflow.waitFor();
    await page.evaluate(() => {
      const entries = Array.from({ length: 40 }, (_, index) => ({
        id: "stream-overflow-answer-" + index, itemId: "stream-overflow-item-" + index,
        turnId: "turn-" + index, threadId: "thread-a", provider: "codex",
        role: "agent", phase: "final", terminalRevision: 1, time: "2026-12-26T14:00:00.000Z",
        text: ("A paragraph with **formatting** and [a link](https://example.test/).\n\n").repeat(12),
      }));
      window.AgentHub.setMessages("stream-a", entries);
      const scroll = document.querySelector("[data-chat-scroll]");
      scroll.scrollTop = Math.floor(scroll.scrollHeight / 2);
    });
    const scroll = page.locator("[data-chat-scroll]");
    const box = await scroll.boundingBox();
    assert.ok(box);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -180);
    const result = await page.evaluate(async () => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const bar = document.querySelector("[data-stream-tabs]");
      const visible = () => [...bar.querySelectorAll(".stream-tab-group:not([hidden]) > .stream-tab")]
        .map(tab => tab.dataset.streamTabId);
      const tasks = window.__agentHubFixture.snapshot.tasks.map(task => ({ ...task,
        id: task.streamId, lastActivity: task.lastAnswerAt,
      }));
      await frame();
      await frame();
      const before = visible();
      let writes = 0;
      const observer = new MutationObserver(records => { writes += records.length; });
      observer.observe(bar.querySelector("[data-stream-tabs-track]"), {
        subtree: true, attributes: true, attributeFilter: ["hidden"],
      });

      window.AgentHub.setTasks(tasks.map(task => task.id === "stream-a"
        ? { ...task, running: true, modelLabel: "Updated model hint" } : task));
      await frame();
      await frame();
      await frame();
      const preserved = JSON.stringify(before) === JSON.stringify(visible());
      const running = bar.querySelector(".stream-tab[data-stream-tab-id='stream-a']").hasAttribute("data-running");
      const statusWrites = writes;

      window.AgentHub.projectCatalogName("stream", { id: "stream-a", name: "A substantially longer Stream title" });
      await frame();
      await frame();
      await frame();
      const titleWrites = writes - statusWrites;
      observer.disconnect();
      return { statusWrites, preserved, running, titleWrites };
    });
    assert.equal(result.running, true);
    assert.equal(result.preserved, true);
    assert.equal(result.statusWrites, 0);
    assert.ok(result.titleWrites > 0);
    await tabs.locator(".stream-tab[data-stream-tab-id='stream-a'][title*='Updated model hint']").waitFor();

    const count = tabs.locator("[data-stream-tabs-overflow-count]");
    const wideCount = Number(await count.textContent());
    await page.setViewportSize({ width: 960, height: 900 });
    await page.waitForFunction(wide => Number(document.querySelector("[data-stream-tabs-overflow-count]").textContent) > wide,
      wideCount);
    await page.evaluate(() => {
      const theme = document.querySelector("[data-theme-select]");
      theme.value = [...theme.options].find(option => option.value !== theme.value).value;
      theme.dispatchEvent(new Event("change"));
      window.AgentHub.setSelection({ pinnedWorkspaceStreams: { "workspace-1": ["overflow-fixture-27"] } });
    });
    await tabs.locator(".stream-tab-group:not([hidden]) > .stream-tab[data-stream-tab-id='overflow-fixture-27'][data-pinned]").waitFor();
    await overflow.click();
    assert.ok(await tabs.locator(".stream-overflow-item:visible").count() > 0);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("status updates keep unaffected catalog rows connected during chat scroll", { timeout: 30_000 }, async t => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const data = snapshot();
    const others = Array.from({ length: 28 }, (_, index) => {
      const suffix = String(index).padStart(2, "0");
      return { ...data.tasks[1], streamId: `stream-${suffix}`, threadId: `thread-${suffix}`,
        workspaceId: `workspace-${suffix}-extra`, workspaceName: `Workspace ${suffix}` };
    });
    data.tasks.push(...others);
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot: data });
    await page.locator('[data-task-list] [data-workspace-id="workspace-27-extra"]').waitFor({ state: "attached" });
    const result = await page.evaluate(async () => {
      const list = document.querySelector("[data-task-list]");
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const tasks = window.__agentHubFixture.snapshot.tasks.map(task => ({
        ...task, id: task.streamId, lastActivity: task.lastAnswerAt,
      }));
      const ids = () => [...list.querySelectorAll("[data-workspace-id]")].map(row => row.dataset.workspaceId);
      window.AgentHub.setMessages("stream-a", Array.from({ length: 40 }, (_, index) => ({
        id: "catalog-answer-" + index, provider: "codex", threadId: "thread-a",
        turnId: "turn-" + index, role: "agent", text: "Scroll through this answer. ".repeat(120),
      })));
      const scroll = document.querySelector("[data-chat-scroll]");
      scroll.scrollTop = Math.floor(scroll.scrollHeight / 2);
      await frame();
      await frame();
      const stationary = list.querySelector('[data-workspace-id="workspace-27-extra"]');
      const animated = list.querySelector('[data-workspace-id="workspace-1"]');
      let removed = 0;
      let unchangedAttributes = 0;
      const observer = new MutationObserver(records => {
        removed += records.flatMap(record => [...record.removedNodes])
          .filter(node => node === stationary || node.contains(stationary)).length;
        unchangedAttributes += records.filter(record => record.type === "attributes" && record.target === stationary).length;
      });
      observer.observe(list, { attributes: true, childList: true, subtree: true });
      const work = [];
      const gaps = [];
      for (let cycle = 0; cycle < 8; cycle++) {
        const before = await frame();
        const started = performance.now();
        window.AgentHub.setTasks(tasks.map(task => task.id === "stream-a"
          ? { ...task, running: cycle % 2 === 0, modelLabel: "Model " + cycle } : task));
        work.push(performance.now() - started);
        scroll.scrollTop -= 60;
        gaps.push((await frame()) - before);
      }
      observer.disconnect();
      const retained = stationary === list.querySelector('[data-workspace-id="workspace-27-extra"]');
      const status = animated.hasAttribute("data-running");
      const originalFirst = ids()[0];
      const changed = tasks.map(task => task.id === "stream-27"
        ? { ...task, running: true, lastActivity: new Date().toISOString() } : task);
      changed.push({ ...tasks.at(-1), id: "new-stream", streamId: "new-stream", threadId: "new-thread",
        workspaceId: "new-workspace", workspaceName: "Added Workspace" });
      window.AgentHub.setTasks(changed);
      const promotedOrder = ids();
      const moves = new MutationObserver(() => {});
      moves.observe(list, { childList: true });
      window.AgentHub.setTasks([...tasks, changed.at(-1)]);
      const moved = moves.takeRecords().flatMap(record => [...record.removedNodes])
        .map(row => row.dataset?.workspaceId).filter(Boolean);
      moves.disconnect();
      const restoredOrder = ids();
      const member = id => ({ ...tasks.at(-1), id, streamId: id, threadId: id, workspaceId: id,
        workspaceSettings: { catalogFolder: "Fixture folder" }, workspaceName: id });
      window.AgentHub.setTasks([...tasks, member("folder-member-a")]);
      const memberRow = list.querySelector('[data-workspace-id="folder-member-a"]');
      const folderChanges = new MutationObserver(() => {});
      folderChanges.observe(list, { childList: true, subtree: true });
      window.AgentHub.setTasks([...tasks, member("folder-member-a"), member("folder-member-b")]);
      const folderRemoved = folderChanges.takeRecords().flatMap(record => [...record.removedNodes])
        .some(node => node === memberRow || node.contains(memberRow));
      folderChanges.disconnect();
      return { removed, unchangedAttributes, retained, status, originalFirst, promotedOrder,
        restoredOrder, moved, folderRemoved, folderAdded: ids().includes("folder-member-b"), work, gaps };
    });
    t.diagnostic(JSON.stringify(result));
    assert.equal(result.removed, 0);
    assert.equal(result.unchangedAttributes, 0);
    assert.equal(result.retained, true);
    assert.equal(result.status, false);
    const promoted = "workspace-27-extra";
    assert.equal(result.promotedOrder[0], promoted);
    assert.equal(result.restoredOrder[0], "new-workspace");
    assert.equal(result.restoredOrder[1], result.originalFirst);
    const unaffected = ids => ids.filter(id => id !== promoted);
    assert.deepEqual(unaffected(result.restoredOrder), unaffected(result.promotedOrder));
    assert.deepEqual(result.moved, [promoted]);
    assert.equal(result.folderRemoved, false);
    assert.equal(result.folderAdded, true);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('overflow Stream can be dragged into visible manual tab order', { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(5000);
    const data = snapshot();
    for (let i = 0; i < 15; i++) {
      const streamId = `extra-${i}`;
      data.tasks.push({ ...data.tasks[1], streamId, threadId: `thread-extra-${i}`, streamName: `Extra ${i}`, streamOrdinal: i + 3 });
      data.workspaces[0].streams.push({ id: streamId, name: `Extra ${i}`, displayName: `Extra ${i}`, ordinal: i + 3, threads: [{ id: `thread-extra-${i}` }] });
    }
    data.settings.streamOrderMode = 'manual';
    data.selected.streamOrderMode = 'manual';
    const diagnostics = await openFixture(page, { fixtureSnapshot: data });
    await page.evaluate(() => {
      window.__streamMoves = [];
      window.__dragSelections = [];
      document.addEventListener('agenthub:intent', event => {
        if (event.detail.type === 'stream:move') window.__streamMoves.push(event.detail);
        if (event.detail.type === 'task:select') window.__dragSelections.push(event.detail);
      });
    });
    await page.waitForFunction(() => document.documentElement.dataset.streamOrderMode === 'manual');
    const tabs = page.locator('[data-stream-tabs]:visible');
    const toggle = tabs.locator('[data-stream-overflow-toggle]');
    for (const width of [1100, 1440, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await toggle.waitFor();
      await page.waitForFunction(() => {
        const bar = document.querySelector('[data-stream-tabs]');
        const track = bar.querySelector('[data-stream-tabs-track]');
        const overflow = bar.querySelector('[data-stream-tabs-overflow]');
        const more = overflow.querySelector('[data-stream-overflow-toggle]');
        const lastTab = track.querySelector('.stream-tab-group:not([hidden]):has(+ [hidden])');
        const style = getComputedStyle(bar);
        const contentRight = bar.getBoundingClientRect().right
          - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
        return overflow === bar.lastElementChild
          && Math.abs(more.getBoundingClientRect().right - contentRight) < 1
          && lastTab && lastTab.getBoundingClientRect().right <= track.getBoundingClientRect().right + 1;
      });
    }
    await toggle.click();
    const source = page.locator('.stream-overflow-item:visible').first();
    const destination = page.locator('.stream-tab:visible[data-stream-tab-id]').first();
    const streamId = await source.getAttribute('data-stream-tab-id');
    const beforeStreamId = await destination.getAttribute('data-stream-tab-id');
    assert.equal(await source.getAttribute('draggable'), 'true');
    const from = await source.boundingBox();
    const to = await destination.boundingBox();
    await page.evaluate(() => {
      document.addEventListener('dragstart', (event) => {
        window.__nativeStreamDragSource = event.target;
      }, { once: true, capture: true });
    });
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2 - 20, from.y + from.height / 2, { steps: 4 });
    await page.waitForFunction(() => Boolean(window.__nativeStreamDragSource));
    const overflowDestination = tabs.locator('.stream-overflow-item:visible').nth(3);
    const hover = await overflowDestination.boundingBox();
    await page.mouse.move(hover.x + hover.width / 2, hover.y + 3, { steps: 8 });
    await page.mouse.move(hover.x + hover.width / 2 + 1, hover.y + 3);
    assert.equal(await overflowDestination.getAttribute('data-stream-drop-marker'), 'above');
    const marker = await overflowDestination.locator('.stream-drop-indicator').boundingBox();
    const [menuLeft, menuRight] = await tabs.locator('[data-stream-tabs-overflow-menu]').evaluate(menu => {
      const left = menu.getBoundingClientRect().left + menu.clientLeft;
      return [left, left + menu.clientWidth];
    });
    assert.ok(Math.abs(marker.x - menuLeft) < 1 && Math.abs(marker.x + marker.width - menuRight) < 1);
    assert.equal(await page.evaluate(() => window.__streamMoves.length), 0);
    await page.evaluate(({ streamId }) => {
      const fixture = window.__agentHubFixture.snapshot;
      const tasks = fixture.tasks.map((task) => ({
        ...task,
        id: task.streamId,
        ...(task.streamId === streamId ? {
          streamName: 'Updated during drag',
          streamDisplayName: 'Updated during drag',
        } : {}),
      }));
      const workspaces = fixture.workspaces.map(workspace => ({
        ...workspace,
        streams: workspace.streams.map(stream => stream.id === streamId
          ? { ...stream, name: 'Updated during drag', displayName: 'Updated during drag' }
          : stream),
      }));
      window.__agentHubFixture.snapshot = { ...fixture, version: 'drag-update', tasks, workspaces };
      window.AgentHub.setTasks(tasks);
    }, { streamId });
    assert.equal(await page.evaluate(() => window.__nativeStreamDragSource.isConnected), true,
      'a live catalog update keeps the native drag source attached');
    await page.mouse.move(to.x + 4, to.y + 12, { steps: 8 });
    await page.mouse.move(to.x + 5, to.y + 12);
    await page.mouse.up();
    const moves = await page.evaluate(() => window.__streamMoves);
    assert.equal(moves.length, 1);
    assert.equal(moves[0].streamId, streamId);
    assert.equal(moves[0].beforeStreamId, beforeStreamId);
    assert.equal(moves[0].workspaceId, 'workspace-1');
    await page.waitForFunction((id) => [...document.querySelectorAll('[data-stream-tab-id]')]
      .some((tab) => tab.dataset.streamTabId === id && tab.dataset.streamName === 'Updated during drag'), streamId);
    assert.deepEqual(await page.evaluate(() => window.__dragSelections), [], 'drag does not select its source');
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});
