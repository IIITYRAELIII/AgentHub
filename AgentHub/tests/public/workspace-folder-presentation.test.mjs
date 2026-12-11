import assert from "node:assert/strict";
import test from "node:test";
import { bridgeCalls, launchBrowser, openFixture, snapshot, task } from "./composer-production.fixture.mjs";

const folders = [
  { id: "folder-a", name: "Alpha", revision: 1 },
  { id: "folder-b", name: "Beta", revision: 1 },
];
const now = Date.now();
function catalogFixture() {
  const data = snapshot();
  const members = folders.flatMap(folder => Array.from({ length: 6 }, (_, index) => {
    const id = folder.id + "-" + index;
    return {
      id, kind: "user", name: folder.name + " " + (6 - index),
      settings: { catalogFolder: folder.name },
      streams: [{ id: id + "-stream", name: "Main", ordinal: 1, threads: [{ id: id + "-thread", provider: "codex" }] }],
    };
  }));
  data.workspaces[0].kind = "user";
  data.workspaces.push(...members);
  data.workspaceFolders = { version: 1, revision: "folders-v1", folders };
  data.settings.activityRecentMinutes = 15;
  data.tasks.push(...members.map(workspace => {
    const stream = workspace.streams[0];
    const index = Number(workspace.id.at(-1));
    const at = now - (index + 1) * 60_000;
    return {
      ...task(stream.id), id: stream.id, selected: false, threadId: stream.threads[0].id,
      workspaceId: workspace.id, workspaceName: workspace.name, workspaceKind: "user",
      workspaceSettings: workspace.settings, title: workspace.name,
      streamName: "Main", streamOrdinal: 1, lastAnswerAt: new Date(at).toISOString(),
      lastActivity: new Date(at).toISOString(), running: index !== 4,
      run: index !== 4 ? { turnId: stream.id, operationKind: "user-turn", projectionState: "active",
        startedAt: new Date(at).toISOString() } : undefined,
    };
  }));
  return data;
}

test("Dialogs shares recent Streams with compact folders and restores independent folder preferences", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const data = catalogFixture();
    await openFixture(page, { surface: "web", fixtureSnapshot: data });
    const rail = page.locator("[data-task-list]");
    const folder = id => rail.locator('[data-workspace-folder-id="folder-' + id + '"]');
    const heading = id => folder(id).locator("summary");
    const headingPoint = id => heading(id).evaluate(node => {
      const { x, y } = node.getBoundingClientRect();
      return { x, y };
    });
    const toggle = id => folder(id).locator("[data-folder-members-toggle]");
    const order = () => rail.locator(":scope > [data-workspace-folder-id]")
      .evaluateAll(rows => rows.map(row => row.dataset.workspaceFolderId));
    const ids = id => folder(id).locator("[data-folder-member]")
      .evaluateAll(rows => rows.map(row => row.dataset.workspaceSelect.at(-1)));
    const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const publish = tasks => page.evaluate(tasks => { window.AgentHub.setTasks(tasks); }, tasks);
    const normalized = data.tasks.map(value => ({ ...value, id: value.id || value.streamId }));
    await publish(normalized);
    assert.deepEqual(await order(), ["folder-a", "folder-b"]);
    assert.deepEqual(await ids("a"), ["0", "1", "4"]);
    assert.deepEqual(await ids("b"), ["0", "1", "4"]);
    const right = page.locator("[data-activity-recent-list]");
    assert.equal(await right.locator('[data-activity-task-id="folder-a-4-stream"]').count(), 1);
    assert.equal(await right.locator('[data-activity-task-id="folder-a-3-stream"]').count(), 0);
    await page.evaluate(() => window.AgentHub.setSelection({ activityRecentMinutes: 0 }));
    assert.deepEqual(await ids("a"), ["0", "1", "2"]);
    assert.equal(await right.locator("[data-activity-task-id]").count(), 0);
    await page.evaluate(() => window.AgentHub.setSelection({ activityRecentMinutes: 15 }));
    assert.deepEqual(await ids("a"), ["0", "1", "4"]);

    const filter = page.locator("[data-task-filter]");
    const setFilter = value => filter.evaluate((input, value) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);
    assert.equal(await filter.isVisible(), false);
    await setFilter("Alpha 1");
    assert.equal(await rail.locator('[data-workspace-select="folder-a-5"]').count(), 1);
    await setFilter("");
    assert.deepEqual(await ids("a"), ["0", "1", "4"]);

    await publish(normalized.map(value => value.id === "folder-a-1-stream" ? { ...value, running: false } : value));
    assert.deepEqual(await ids("a"), ["0", "1", "4"]);
    const fourRecent = normalized.map(value => value.workspaceId?.startsWith("folder-a-") && Number(value.workspaceId.at(-1)) >= 2
      ? { ...value, running: false } : value);
    await publish([...fourRecent, { ...fourRecent.find(value => value.id === "folder-a-4-stream"),
      id: "another-recent", streamId: "another-recent", threadId: "another-recent-thread" }]);
    assert.deepEqual(await ids("a"), ["2", "3", "4", "5"]);

    await publish(normalized.map(value => value.id === "folder-a-4-stream" ? { ...value, running: true }
      : value.id === "folder-a-5-stream" ? { ...value, running: false } : value));
    assert.deepEqual(await ids("a"), ["0", "1", "5"]);
    assert.equal(await right.locator('[data-activity-task-id="folder-a-5-stream"]').count(), 1);
    const tabGap = await toggle("a").evaluate(button => {
      const frame = button.closest("[data-workspace-folder-id]").querySelector("details");
      return button.getBoundingClientRect().top - frame.getBoundingClientRect().bottom;
    });
    assert.ok(tabGap >= 0 && tabGap <= 1);
    await toggle("a").click();
    assert.deepEqual(await ids("a"), ["0", "1", "2", "3", "4", "5"]);
    assert.deepEqual(await ids("b"), ["0", "1", "4"]);
    assert.equal(await toggle("a").getAttribute("aria-expanded"), "true");
    assert.equal(await toggle("a").evaluate(node => node === document.activeElement), true);
    await toggle("a").click();
    assert.deepEqual(await ids("a"), ["0", "1", "5"]);
    await toggle("a").click();

    const quiet = normalized.map(value => value.workspaceId?.startsWith("folder-b-")
      ? { ...value, running: false, lastActivity: new Date(now - 3600_000 - Number(value.workspaceId.at(-1)) * 1000).toISOString() }
      : value);
    await publish(quiet);
    await heading("b").click();
    assert.equal(await folder("b").locator("details").evaluate(node => node.open), false);
    assert.equal(await toggle("b").isVisible(), false);
    await page.waitForFunction(() => Object.keys(localStorage).some(key =>
      key.startsWith("agent-hub:workspace-collapsed-folders:") &&
      JSON.parse(localStorage.getItem(key)).includes("folder-id:folder-b")));
    await publish(quiet.map(value => value.id === "folder-b-5-stream"
      ? { ...value, lastActivity: new Date(now).toISOString() } : value));
    assert.equal(await folder("b").locator("details").evaluate(node => node.open), false);
    assert.equal(await right.locator('[data-activity-task-id="folder-b-5-stream"]').count(), 1);
    await heading("b").click();
    assert.ok((await ids("b")).includes("5"));

    // Native drag uses only a local presentation preference. The checked
    // membership owner is exercised separately by the catalog drag suite.
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      window.folderOrderWrites = 0;
      window.orderWritesDuringDrag = [];
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("agent-hub:folder-operations:") && key.endsWith(":order")) window.folderOrderWrites += 1;
        return original.call(this, key, value);
      };
      document.addEventListener("dragover", () => window.orderWritesDuringDrag.push(window.folderOrderWrites));
    });
    for (const cancel of [true, false]) {
      const from = await headingPoint("b");
      await page.mouse.move(from.x + 15, from.y + 9);
      await page.mouse.down();
      await page.mouse.move(from.x + 32, from.y + 12, { steps: 3 });
      const dragSource = heading("b").and(page.locator("[data-folder-order-source]"));
      await dragSource.waitFor();
      const source = await dragSource.elementHandle();
      await page.evaluate(lastActivity => {
        window.AgentHub.patchTask("folder-b-0-stream", { lastActivity, unread: true });
      }, new Date(now + Number(cancel)).toISOString());
      assert.equal(await source.evaluate(node => node.isConnected), false);
      await source.dispose();
      const to = await headingPoint("a");
      await page.mouse.move(to.x + 15, to.y + 3, { steps: 8 });
      await page.mouse.move(to.x + 16, to.y + 3);
      assert.equal(await heading("a").getAttribute("data-folder-order-target"), "before");
      if (cancel) await page.keyboard.press("Escape");
      await page.mouse.up();
      await paint();
      assert.equal(await rail.locator("[data-folder-order-target]").count(), 0);
      if (cancel) {
        assert.deepEqual(await order(), ["folder-a", "folder-b"]);
        assert.equal(await page.evaluate(() => window.folderOrderWrites), 0);
      }
    }
    await paint();
    assert.deepEqual(await order(), ["folder-b", "folder-a"]);
    assert.deepEqual(await page.evaluate(() => ({
      writes: window.folderOrderWrites,
      savedDuringDrag: window.orderWritesDuringDrag.some(Boolean),
    })), { writes: 1, savedDuringDrag: false });
    assert.equal((await bridgeCalls(page)).filter(call => call.action.includes("workspace-folder")).length, 0);
    await publish(normalized);
    assert.deepEqual(await order(), ["folder-b", "folder-a"]);
    assert.equal(await page.evaluate(() => window.folderOrderWrites), 1);

    await page.locator('[data-view-button="dashboard"]').click();
    const board = page.locator("[data-task-board-scopes]");
    await board.locator('[data-board-folder="folder:Alpha"]').waitFor();
    assert.deepEqual(await board.locator("[data-board-folder]").evaluateAll(rows => rows.map(row => row.dataset.boardFolder)),
      ["folder:Beta", "folder:Alpha"]);
    assert.equal(await board.locator("[data-folder-members-toggle]").count(), 0);
    const boardFolder = board.locator('[data-board-folder="folder:Alpha"]');
    const boardToggle = boardFolder.locator("[data-board-folder-toggle]");
    if (await boardToggle.getAttribute("aria-expanded") === "false") await boardToggle.click();
    assert.equal(await boardFolder.locator('[data-board-scope^="workspace:"]').count(), 6);

    await page.locator('[data-view-button="chat"]').click();
    await page.reload();
    await heading("a").waitFor();
    await page.waitForFunction(() => window.AgentHub.composerRecoveryDiagnostics().restored);
    await publish(normalized);
    assert.deepEqual(await order(), ["folder-b", "folder-a"]);
    assert.deepEqual(await ids("a"), ["0", "1", "2", "3", "4", "5"]);
    assert.deepEqual(await ids("b"), ["0", "1", "4"]);

    await page.evaluate(() => localStorage.setItem("agent-hub:folder-operations:v1:web:order",
      JSON.stringify(["folder-b", "folder-a"])));
    await page.reload();
    await heading("a").waitFor();
    assert.deepEqual(await order(), ["folder-b", "folder-a"]);
  } finally { await browser.close(); }
});

test("A single folder can be dropped between standalone Workspaces and retains its slot", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const data = snapshot();
    data.workspaceFolders = { version: 1, revision: "folders-v1", folders: [{ id: "folder-fb", name: "FB", revision: 1 }] };
    for (const [id, name] of [["art", "Art"], ["chat", "Chat"]]) {
      const streamId = id + "-stream";
      const threadId = id + "-thread";
      data.workspaces.push({ id, name, kind: "user", streams: [{ id: streamId, name: "Main", ordinal: 1, threads: [{ id: threadId }] }] });
      data.tasks.push({ ...task(streamId), workspaceId: id, workspaceName: name, workspaceKind: "user", threadId });
    }
    await openFixture(page, { surface: "web", fixtureSnapshot: data });
    const rail = page.locator("[data-task-list]");
    const folder = rail.locator('[data-workspace-folder-id="folder-fb"]');
    const heading = folder.locator("summary");
    const art = rail.locator(':scope > [data-workspace-select="art"]');
    const chat = rail.locator(':scope > [data-workspace-select="chat"]');
    const order = () => rail.locator(":scope > [data-workspace-select], :scope > [data-workspace-folder-id]")
      .evaluateAll(rows => rows.map(row => row.dataset.workspaceSelect ?? row.dataset.workspaceFolderId));
    const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await chat.waitFor();
    assert.deepEqual(await order(), ["folder-fb", "art", "chat", "workspace-1"]);
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      window.folderOrderWrites = 0;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("agent-hub:folder-operations:") && key.endsWith(":order")) window.folderOrderWrites++;
        return original.call(this, key, value);
      };
    });

    for (const cancel of [true, false]) {
      const from = await heading.boundingBox();
      await page.mouse.move(from.x + 15, from.y + 9);
      await page.mouse.down();
      await page.mouse.move(from.x + 32, from.y + 12, { steps: 3 });
      await heading.and(page.locator("[data-folder-order-source]")).waitFor();
      const to = await chat.boundingBox();
      const artBox = await art.boundingBox();
      const y = to.y > artBox.y + artBox.height ? (to.y + artBox.y + artBox.height) / 2 : to.y + 3;
      await page.mouse.move(to.x + 15, y, { steps: 8 });
      await page.mouse.move(to.x + 16, y);
      assert.equal(await chat.getAttribute("data-folder-order-target"), "before");
      const marker = await chat.locator(".task-drop-indicator:popover-open").boundingBox();
      assert.ok(marker.height >= 28);
      assert.ok(Math.abs(marker.y + marker.height / 2 - (artBox.y + artBox.height + to.y) / 2) <= 1);
      assert.equal(await page.evaluate(() => window.folderOrderWrites), 0);
      if (cancel) await page.keyboard.press("Escape");
      await page.mouse.up();
      await paint();
      assert.equal(await rail.locator("[data-folder-order-target]").count(), 0);
      assert.equal(await rail.locator(".task-drop-indicator:popover-open").count(), 0);
      if (cancel) assert.deepEqual(await order(), ["folder-fb", "art", "chat", "workspace-1"]);
    }
    assert.deepEqual(await order(), ["art", "folder-fb", "chat", "workspace-1"]);
    assert.equal(await page.evaluate(() => window.folderOrderWrites), 1);
    assert.equal((await bridgeCalls(page)).filter(call => call.action.includes("workspace-folder")).length, 0);

    await page.evaluate(() => window.AgentHub.patchTask("chat-stream", { lastActivity: new Date().toISOString() }));
    assert.deepEqual(await order(), ["chat", "folder-fb", "art", "workspace-1"]);
    assert.equal(await page.evaluate(() => window.folderOrderWrites), 1);
    await page.reload();
    await chat.waitFor();
    assert.deepEqual(await order(), ["art", "folder-fb", "chat", "workspace-1"]);

    await page.locator('[data-view-button="dashboard"]').click();
    const board = page.locator(".task-board-workspace-catalog");
    await board.locator('[data-board-folder="folder:FB"]').waitFor();
    assert.deepEqual(await board.locator(":scope > li").evaluateAll(rows =>
      rows.map(row => row.dataset.boardFolder ?? row.querySelector("[data-board-scope]").dataset.boardScope)),
    ["workspace:art", "folder:FB", "workspace:chat", "workspace:workspace-1"]);
  } finally { await browser.close(); }
});

test("Standalone Workspaces follow active and recent Streams in Dialogs and Dashboard", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const data = snapshot();
    data.settings.activityRecentMinutes = 420;
    for (const [id, name, hours] of [["art", "Art", 20], ["chat", "Chat", 4], ["devops", "DevOps", 5]]) {
      const streamId = id + "-stream";
      const threadId = id + "-thread";
      const lastActivity = new Date(now - hours * 3600_000).toISOString();
      data.workspaces.push({ id, name, kind: "user", streams: [{ id: streamId, name: "Main", ordinal: 1, threads: [{ id: threadId }] }] });
      data.tasks.push({ ...task(streamId), workspaceId: id, workspaceName: name, workspaceKind: "user",
        threadId, lastActivity, lastAnswerAt: lastActivity });
    }
    data.tasks[0].running = true;
    data.tasks[0].lastActivity = new Date(now).toISOString();
    data.tasks[0].lastAnswerAt = data.tasks[0].lastActivity;
    data.tasks[0].run = { turnId: "active", operationKind: "user-turn", projectionState: "active", startedAt: data.tasks[0].lastActivity };
    await openFixture(page, { surface: "web", fixtureSnapshot: data });
    const rows = page.locator("[data-task-list] > [data-workspace-select]");
    const order = () => rows.evaluateAll(items => items.map(row => row.dataset.workspaceSelect));
    const recent = () => page.locator("[data-activity-recent-list] [data-activity-task-id]")
      .evaluateAll(items => items.map(row => row.dataset.activityTaskId));
    await rows.filter({ hasText: "DevOps" }).waitFor();
    assert.deepEqual(await recent(), ["chat-stream", "devops-stream"]);
    assert.deepEqual(await order(), ["workspace-1", "chat", "devops", "art"]);

    await page.evaluate(lastActivity => window.AgentHub.patchTask("devops-stream", { lastActivity }),
      new Date(now - 3.5 * 3600_000).toISOString());
    assert.deepEqual(await recent(), ["devops-stream", "chat-stream"]);
    assert.deepEqual(await order(), ["workspace-1", "devops", "chat", "art"]);
    await page.locator('[data-view-button="dashboard"]').click();
    const scopes = page.locator(".task-board-workspace-catalog [data-board-scope]");
    await scopes.first().waitFor();
    assert.deepEqual(await scopes.evaluateAll(items => items.map(row => row.dataset.boardScope)),
      ["workspace:workspace-1", "workspace:devops", "workspace:chat", "workspace:art"]);
  } finally { await browser.close(); }
});

test("Dashboard activity ordering preserves an in-progress Task status drag", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const data = snapshot();
    data.settings.activityRecentMinutes = 0;
    data.tasks[0].lastAnswerAt = new Date(now).toISOString();
    data.workspaces.push({ id: "other", name: "Other", kind: "user", streams: [
      { id: "other-stream", name: "Main", ordinal: 1, threads: [{ id: "thread-other" }] },
    ] });
    data.tasks.push({ ...task("other-stream"), workspaceId: "other", workspaceName: "Other",
      threadId: "thread-other", lastAnswerAt: new Date(now - 3600_000).toISOString() });
    data.boardTasks = [{ id: "task-1", taskNumber: "SYN-1", title: "Move me",
      status: "open", workflowStatus: "new", bucket: "workspace", workspaceId: "workspace-1", revision: 1 }];
    await openFixture(page, { surface: "web", fixtureSnapshot: data });
    await page.locator('[data-view-button="dashboard"]').click();
    await page.locator('[data-task-board-view="statuses"]').click();
    const scopes = page.locator(".task-board-workspace-catalog [data-board-scope]");
    const card = page.locator('[data-board-task-id="task-1"]:visible');
    const target = page.locator(".is-status-testing:visible").first();
    await target.scrollIntoViewIfNeeded();
    await card.scrollIntoViewIfNeeded();
    assert.equal(await scopes.first().getAttribute("data-board-scope"), "workspace:workspace-1");
    const box = await card.boundingBox();
    const destination = await target.boundingBox();
    await page.evaluate(() => {
      window.boardStatusMoves = [];
      document.addEventListener("agenthub:board-action", ({ detail }) => {
        if (detail.type === "status") window.boardStatusMoves.push(detail);
      });
    });
    const cdp = await page.context().newCDPSession(page);
    const pen = (type, x, y, down) => cdp.send("Input.dispatchMouseEvent", {
      type, x, y, pointerType: "pen", button: type === "mouseMoved" ? "none" : "left",
      buttons: down ? 1 : 0, clickCount: 1,
    });
    const x = box.x + 25;
    const y = box.y + 20;
    await pen("mouseMoved", x, y, false);
    await pen("mousePressed", x, y, true);
    for (let dx = 2; dx <= 12; dx += 2) await pen("mouseMoved", x + dx, y, true);
    const dragging = card.and(page.locator(".is-pointer-dragging"));
    await dragging.waitFor();
    const source = await dragging.elementHandle();

    await page.evaluate(() => window.AgentHub.patchTask("other-stream", { unread: true }));
    assert.equal(await scopes.first().getAttribute("data-board-scope"), "workspace:other");
    assert.ok(await source.evaluate(node => node.isConnected && node.classList.contains("is-pointer-dragging")));
    const dropX = destination.x + 20;
    const dropY = destination.y + Math.min(60, destination.height / 2);
    await pen("mouseMoved", dropX, dropY, true);
    await pen("mouseReleased", dropX, dropY, false);
    assert.deepEqual(await page.evaluate(() => window.boardStatusMoves.map(({ id, status }) => ({ id, status }))),
      [{ id: "task-1", status: "testing" }]);
  } finally { await browser.close(); }
});
