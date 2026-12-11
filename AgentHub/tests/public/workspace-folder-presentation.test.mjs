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
    await filter.fill("Alpha 1");
    assert.equal(await rail.locator('[data-workspace-select="folder-a-5"]').count(), 1);
    await filter.fill("");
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
      const source = await heading("b").elementHandle();
      const from = await source.boundingBox();
      await page.mouse.move(from.x + 15, from.y + 9);
      await page.mouse.down();
      await page.mouse.move(from.x + 32, from.y + 12, { steps: 3 });
      await heading("b").and(page.locator("[data-folder-order-source]")).waitFor();
      await page.evaluate(lastActivity => {
        window.AgentHub.patchTask("folder-b-0-stream", { lastActivity, unread: true });
      }, new Date(now + Number(cancel)).toISOString());
      assert.equal(await source.evaluate(node => node.isConnected), false);
      await source.dispose();
      const to = await heading("a").boundingBox();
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
  } finally { await browser.close(); }
});
