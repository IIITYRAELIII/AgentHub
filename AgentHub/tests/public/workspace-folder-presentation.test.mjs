import assert from "node:assert/strict";
import test from "node:test";
import { CommandTraceService } from "../../src/application/command-trace-service.mjs";
import { launchBrowser, openFixture, snapshot, task } from "./composer-production.fixture.mjs";
import { catalogFixture as sqliteCatalogFixture } from "./workspace-folder.fixture.mjs";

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

function folderServer(data) {
  return sqliteCatalogFixture({
    baseSnapshot: data,
    initialize(store) {
      for (const { id, name } of data.workspaceFolders.folders) {
        store.workspaceFolderCommand({ requestId: id, action: "create", payload: { name } });
      }
      for (const workspace of data.workspaces) {
        const { id, name, settings } = workspace;
        store.createWorkspace({ id, name, settings });
        for (const stream of workspace.streams) store.createStream({ id: stream.id, name: stream.name, workspaceId: id });
      }
    },
  });
}

test("Dialogs shares recent Streams with compact folders and restores independent folder preferences", async t => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const data = catalogFixture();
    // Exercise filling from Recent without requiring active unread members.
    data.tasks = data.tasks.map(task => task.run
      ? { ...task, running: false, unread: true, run: null } : task);
    const server = await folderServer(data);
    t.after(() => server.close());
    await openFixture(page, { surface: "web", fixtureSnapshot: server.snapshot(), folderControlHandler: server.control });
    const [alpha, beta] = server.raw.workspaceFolderCatalog().folders;
    const rail = page.locator("[data-task-list]");
    const folder = id => rail.locator('[data-workspace-folder-id="' + (id === "a" ? alpha.id : beta.id) + '"]');
    const heading = id => folder(id).locator("summary");
    const headingPoint = async id => {
      const position = await page.waitForFunction(folderId => {
        const bounds = document.querySelector('[data-workspace-folder-id="' + CSS.escape(folderId) + '"] summary')?.getBoundingClientRect();
        return bounds?.width && bounds.height ? { x: bounds.x, y: bounds.y } : false;
      }, id === "a" ? alpha.id : beta.id);
      return position.jsonValue();
    };
    const toggle = id => folder(id).locator("[data-folder-members-toggle]");
    const order = () => rail.locator(":scope > [data-workspace-folder-id]")
      .evaluateAll(rows => rows.map(row => row.dataset.workspaceFolderName));
    const ids = id => folder(id).locator("[data-folder-member]")
      .evaluateAll(rows => rows.map(row => row.dataset.workspaceSelect.at(-1)));
    const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const publish = tasks => {
      data.tasks = tasks;
      return page.evaluate(tasks => { window.AgentHub.setTasks(tasks); }, tasks);
    };
    const normalized = data.tasks.map(value => ({ ...value, id: value.id || value.streamId }));
    await publish(normalized);
    assert.deepEqual(await order(), ["Alpha", "Beta"]);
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

    await publish(normalized.map(value => value.id === "folder-a-1-stream" ? { ...value, unread: false } : value));
    assert.deepEqual(await ids("a"), ["0", "1", "4"]);
    const fourRecent = normalized.map(value => value.workspaceId?.startsWith("folder-a-") && Number(value.workspaceId.at(-1)) >= 2
      ? { ...value, unread: false } : value);
    await publish([...fourRecent, { ...fourRecent.find(value => value.id === "folder-a-4-stream"),
      id: "another-recent", streamId: "another-recent", threadId: "another-recent-thread" }]);
    assert.deepEqual(await ids("a"), ["2", "3", "4", "5"]);

    await publish(normalized.map(value => value.id === "folder-a-4-stream" ? { ...value, unread: true }
      : value.id === "folder-a-5-stream" ? { ...value, unread: false } : value));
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
      ? { ...value, unread: false, lastActivity: new Date(now - 3600_000 - Number(value.workspaceId.at(-1)) * 1000).toISOString() }
      : value);
    await publish(quiet);
    await heading("b").click();
    assert.equal(await folder("b").locator("details").evaluate(node => node.open), false);
    assert.equal(await toggle("b").isVisible(), false);
    await page.waitForFunction(id => Object.keys(localStorage).some(key =>
      key.startsWith("agent-hub:workspace-collapsed-folders:") &&
      JSON.parse(localStorage.getItem(key)).includes("folder-id:" + id)), beta.id);
    await publish(quiet.map(value => value.id === "folder-b-5-stream"
      ? { ...value, lastActivity: new Date(now).toISOString() } : value));
    assert.equal(await folder("b").locator("details").evaluate(node => node.open), false);
    assert.equal(await right.locator('[data-activity-task-id="folder-b-5-stream"]').count(), 1);
    await heading("b").click();
    assert.ok((await ids("b")).includes("5"));

    const reorderRequests = () => server.calls.filter(call => call.params?.action === "reorder");
    await page.evaluate(() => document.addEventListener("dragstart", event => {
      window.folderDragSource = event.target.closest("summary");
    }, true));
    for (const cancel of [true, false]) {
      await page.evaluate(() => { window.folderDragSource = null; });
      const from = await headingPoint("b");
      await page.mouse.move(from.x + 15, from.y + 9);
      await page.mouse.down();
      await page.mouse.move(from.x + 32, from.y + 12, { steps: 3 });
      await page.waitForFunction(() => window.folderDragSource?.hasAttribute("data-folder-order-source"));
      const sourceConnected = await page.evaluate(lastActivity => {
        window.AgentHub.patchTask("folder-b-0-stream", { lastActivity, unread: true });
        return window.folderDragSource.isConnected;
      }, new Date(now + Number(cancel)).toISOString());
      assert.equal(sourceConnected, true, "an activity update preserves the folder heading during drag");
      const to = await headingPoint("a");
      await page.mouse.move(to.x + 15, to.y + 3, { steps: 8 });
      await page.mouse.move(to.x + 16, to.y + 3);
      assert.equal(await heading("a").getAttribute("data-folder-order-target"), "before");
      assert.equal(reorderRequests().length, 0);
      if (cancel) await page.keyboard.press("Escape");
      await page.mouse.up();
      await paint();
      assert.equal(await rail.locator("[data-folder-order-target]").count(), 0);
      if (cancel) {
        assert.deepEqual(await order(), ["Alpha", "Beta"]);
        assert.equal(reorderRequests().length, 0);
      }
    }
    await page.waitForFunction(() => document.querySelector("[data-task-list] > [data-workspace-folder-id]")?.dataset.workspaceFolderName === "Beta"
      && !JSON.parse(localStorage.getItem("agent-hub:folder-operations:v1:web") ?? "[]").some(record => record.input.action === "reorder"));
    assert.deepEqual(await order(), ["Beta", "Alpha"]);
    assert.equal(reorderRequests().length, 1);
    await publish(normalized);
    assert.deepEqual(await order(), ["Beta", "Alpha"]);
    assert.equal(reorderRequests().length, 1);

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
    assert.deepEqual(await order(), ["Beta", "Alpha"]);
    assert.deepEqual(await ids("a"), ["0", "1", "2", "3", "4", "5"]);
    assert.deepEqual(await ids("b"), ["0", "1", "4"]);

    await page.evaluate(ids => localStorage.setItem("agent-hub:folder-operations:v1:web:order",
      JSON.stringify(ids)), [alpha.id, beta.id]);
    await page.reload();
    await heading("a").waitFor();
    assert.deepEqual(await order(), ["Beta", "Alpha"]);
    assert.equal(reorderRequests().length, 1);
  } finally { await browser.close(); }
});

test("A single folder shares its slot across browsers with conflicting legacy settings", async t => {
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
    const server = await folderServer(data);
    t.after(() => server.close());
    const savedBefore = server.snapshot();
    const [fb] = savedBefore.workspaceFolders.folders;
    const observer = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    for (const [client, slot] of [[page, 1], [observer, 3]]) {
      await client.addInitScript(placement => localStorage.setItem("agent-hub:folder-operations:v1:web:order",
        JSON.stringify([placement])), { id: fb.id, slot });
    }
    await openFixture(page, { surface: "web", fixtureSnapshot: savedBefore, folderControlHandler: server.control });
    let heldObserverSnapshot;
    let holdObserverWrite;
    await openFixture(observer, { surface: "web", fixtureSnapshot: savedBefore, folderControlHandler: async message => {
      if (heldObserverSnapshot && message.action === "snapshot") return heldObserverSnapshot;
      if (message.params?.action === "reorder" && holdObserverWrite) await holdObserverWrite.promise;
      return server.control(message);
    } });
    const rail = page.locator("[data-task-list]");
    const folder = rail.locator('[data-workspace-folder-name="FB"]');
    const heading = folder.locator("summary");
    const art = rail.locator(':scope > [data-workspace-select="art"]');
    const chat = rail.locator(':scope > [data-workspace-select="chat"]');
    const readOrder = client => client.locator("[data-task-list] > [data-workspace-select], [data-task-list] > [data-workspace-folder-id]")
      .evaluateAll(rows => rows.map(row => row.dataset.workspaceSelect ?? row.dataset.workspaceFolderName));
    const order = () => readOrder(page);
    const reorderRequests = () => server.calls.filter(call => call.params?.action === "reorder");
    const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await chat.waitFor();
    const initial = ["FB", "art", "chat", "workspace-1"];
    const placed = ["art", "FB", "chat", "workspace-1"];
    assert.deepEqual(await order(), initial);
    await observer.locator('[data-workspace-select="chat"]').waitFor();
    assert.deepEqual(await readOrder(observer), initial);
    assert.equal(reorderRequests().length, 0);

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
      assert.equal(reorderRequests().length, 0);
      if (cancel) await page.keyboard.press("Escape");
      await page.mouse.up();
      await paint();
      assert.equal(await rail.locator("[data-folder-order-target]").count(), 0);
      assert.equal(await rail.locator(".task-drop-indicator:popover-open").count(), 0);
      if (cancel) assert.deepEqual(await order(), initial);
    }
    const waitPlaced = client => client.locator('[data-task-list] > [data-workspace-select="art"] + [data-workspace-folder-id]').waitFor();
    await waitPlaced(page);
    assert.deepEqual(await order(), placed);
    assert.equal(reorderRequests().length, 1);
    await waitPlaced(observer);
    assert.deepEqual(await readOrder(observer), placed);

    await page.evaluate(() => window.AgentHub.patchTask("chat-stream", { lastActivity: new Date().toISOString() }));
    assert.deepEqual(await order(), ["chat", "FB", "art", "workspace-1"]);
    assert.equal(reorderRequests().length, 1);
    await page.waitForFunction(() => !JSON.parse(localStorage.getItem("agent-hub:folder-operations:v1:web") ?? "[]")
      .some(record => record.input.action === "reorder"));
    await page.reload();
    await waitPlaced(page);
    assert.deepEqual(await order(), placed);

    await page.locator('[data-view-button="dashboard"]').click();
    const board = page.locator(".task-board-workspace-catalog");
    await board.locator('[data-board-folder="folder:FB"]').waitFor();
    assert.deepEqual(await board.locator(":scope > li").evaluateAll(rows =>
      rows.slice(0, 4).map(row => row.dataset.boardFolder ?? row.querySelector("[data-board-scope]").dataset.boardScope)),
    ["workspace:art", "folder:FB", "workspace:chat", "workspace:workspace-1"]);

    const dropAfter = async (client, workspaceId) => {
      const source = client.locator('[data-workspace-folder-name="FB"] summary');
      const from = await source.boundingBox();
      const to = await client.locator('[data-workspace-select="' + workspaceId + '"]').boundingBox();
      await client.mouse.move(from.x + 15, from.y + 9);
      await client.mouse.down();
      await client.mouse.move(from.x + 32, from.y + 12, { steps: 3 });
      await source.and(client.locator("[data-folder-order-source]")).waitFor();
      await client.mouse.move(to.x + 15, to.y + to.height - 3, { steps: 8 });
      await client.mouse.move(to.x + 16, to.y + to.height - 3);
      await client.mouse.up();
    };
    heldObserverSnapshot = server.snapshot();
    await page.locator('[data-view-button="chat"]').click();
    await dropAfter(page, "chat");
    const waitAfterChat = client => client.locator('[data-task-list] > [data-workspace-select="chat"] + [data-workspace-folder-id]').waitFor();
    await waitAfterChat(page);

    // Attempt a competing placement from the same revision used by the winning drop.
    assert.deepEqual(await readOrder(observer), placed);
    holdObserverWrite = Promise.withResolvers();
    try {
      await dropAfter(observer, "workspace-1");
      assert.deepEqual(await readOrder(observer), ["art", "chat", "workspace-1", "FB"]);
    } finally { holdObserverWrite.resolve(); }
    await observer.getByRole("alert").filter({ hasText: "Порядок или состав папок изменился" }).waitFor();
    assert.equal(reorderRequests().length, 3);
    assert.equal(reorderRequests()[1].params.payload.expectedRevision, reorderRequests()[2].params.payload.expectedRevision);
    assert.deepEqual(server.raw.workspaceFolderCatalog().placements, [{ id: fb.id, slot: 2 }]);
    heldObserverSnapshot = null;
    await waitAfterChat(observer);
    await observer.reload();
    await waitAfterChat(observer);
    assert.deepEqual(await readOrder(observer), ["art", "chat", "FB", "workspace-1"]);
    assert.equal(reorderRequests().length, 3);
  } finally { await browser.close(); }
});

test("Folder drop paints before its receipt and checks the same request after a lost response", async () => {
  const serverSpans = [], clientSpans = [];
  const commandTrace = new CommandTraceService({ store: { appendBestEffort: (span) => serverSpans.push(span) } });
  const server = await sqliteCatalogFixture({ commandTrace });
  const browser = await launchBrowser();
  let releaseReply, releaseWriter;
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    let lost = false, sent, committed, replyReleased;
    const state = server.snapshot();
    state.server.process = { instanceId: "drop-test", releaseId: "drop-test" };
    const railOrder = () => [...document.querySelectorAll("[data-task-list] > :is([data-workspace-select], [data-workspace-folder-id])")]
      .map(row => row.dataset.workspaceSelect ?? row.dataset.workspaceFolderName);
    await openFixture(page, { surface: "web", fixtureSnapshot: state, folderControlHandler: async message => {
      if (message.action !== "mutate-workspace-folder" || message.params?.action !== "reorder") return server.control(message);
      sent.resolve(message.params);
      const response = await server.control(message);
      committed.resolve(response.workspaceFolderOperation);
      await releaseReply.promise;
      replyReleased = true;
      if (lost) throw new Error("Synthetic lost response after commit");
      return response;
    } });
    await page.route("**/api/command-trace/client-events", async route => {
      clientSpans.push(...route.request().postDataJSON().events);
      await route.fulfill({ status: 200, body: "{}" });
    });
    const folder = page.locator('[data-workspace-folder-name="Пустая"] summary');
    const anchor = page.locator('[data-task-list] > [data-workspace-select="workspace-1"]');
    await folder.waitFor();
    const initial = ["Клиенты","Пустая","workspace-1"];
    const placed = ["Клиенты","workspace-1","Пустая"];
    assert.deepEqual(await page.evaluate(railOrder), initial);
    for (lost of [false, true]) {
      const expected = lost ? initial : placed;
      const previous = lost ? placed : initial;
      assert.deepEqual(await page.evaluate(railOrder), previous);
      const oldSnapshot = server.snapshot();
      sent = Promise.withResolvers(); committed = Promise.withResolvers();
      releaseReply = Promise.withResolvers(); releaseWriter = Promise.withResolvers(); replyReleased = false;
      const gate = releaseWriter;
      const waitingWrite = server.raw.runMutation(() => gate.promise);
      await page.evaluate(() => document.addEventListener("drop", () => {
        const started = performance.now();
        window.folderDropFrame = null;
        requestAnimationFrame(() => {
          const rows = [...document.querySelectorAll("[data-task-list] > :is([data-workspace-select], [data-workspace-folder-id])")];
          window.folderDropFrame = { milliseconds: performance.now() - started,
            order: rows.map(row => row.dataset.workspaceSelect ?? row.dataset.workspaceFolderName) };
        });
      }, { capture: true, once: true }));
      const from = await folder.boundingBox(), to = await anchor.boundingBox();
      const y = lost ? to.y + 3 : to.y + to.height - 3;
      await page.mouse.move(from.x + 15, from.y + 9);
      await page.mouse.down();
      await page.mouse.move(from.x + 31, from.y + 12, { steps: 3 });
      await folder.and(page.locator("[data-folder-order-source]")).waitFor();
      await page.mouse.move(to.x + 15, y, { steps: 8 });
      await page.mouse.move(to.x + 16, y);
      await page.mouse.up();
      const input = await sent.promise;
      await page.waitForFunction(() => window.folderDropFrame);
      const firstFrame = await page.evaluate(() => window.folderDropFrame);
      assert.deepEqual(firstFrame.order, expected);
      assert.equal(input.requestId, input.clientTraceId);
      assert.deepEqual(server.raw.workspaceFolderCatalog(), oldSnapshot.workspaceFolders);

      // The background response still carries the pre-drop catalog.
      await page.evaluate(({workspaces,workspaceFolders}) =>
        window.AgentHub.setWorkspaces(workspaces, [], workspaceFolders), oldSnapshot);
      assert.deepEqual(await page.evaluate(railOrder), expected);
      assert.equal(replyReleased, false);
      for (let attempt = 0; attempt < 50 && server.raw.mutationDiagnostics().queued < 2; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(server.raw.mutationDiagnostics().queued, 2);
      releaseWriter.resolve(); await waitingWrite;
      assert.equal((await committed.promise).status, "succeeded");
      assert.equal(replyReleased, false);
      assert.deepEqual(await page.evaluate(railOrder), expected);
      releaseReply.resolve();
      await page.waitForFunction((id) => !JSON.parse(localStorage.getItem("agent-hub:folder-operations:v1:web") ?? "[]")
        .some(operation => operation.input.requestId === id), input.requestId, { timeout: 7000 }).catch(async error => {
        const pending = await page.evaluate(() => JSON.parse(localStorage.getItem("agent-hub:folder-operations:v1:web") ?? "[]"));
        throw new Error(`Folder receipt did not settle: ${JSON.stringify({pending, calls:server.calls.slice(-10)})}`, { cause: error });
      });
      assert.deepEqual(await page.evaluate(railOrder), expected);
      const calls = server.calls.filter(call => call.params?.requestId === input.requestId);
      assert.deepEqual(calls.map(call => call.action), lost
        ? ["mutate-workspace-folder","workspace-folder-result"] : ["mutate-workspace-folder"]);
      assert.ok(calls.every(call => call.params.clientTraceId === input.requestId));
      assert.equal(await page.getByText("Порядок папок сохранён.", { exact: true }).count(), 0);
      const serverTrace = serverSpans.filter(span => span.commandId === input.requestId);
      assert.ok(serverTrace.some(span => span.stage === "catalog-command-queue" && span.outcome === "succeeded"));
      const sqlite = serverTrace.find(span => span.stage === "workspace-folder-order-sqlite");
      assert.ok(sqlite?.metadata.queueDepth >= 1 && sqlite.metadata.queueWaitMs > 0 && sqlite.metadata.persistenceMs >= 0);
      // The collector batches the paint and transport acknowledgement.
      const sameId = () => clientSpans.filter(span => span.commandId === input.requestId);
      const finished = (action) => sameId().some(span => span.metadata?.action === action && span.outcome === "succeeded");
      for (let attempt = 0; attempt < 80 && !finished("folder-order-reconcile"); attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.ok(finished("folder-order-first-paint"));
      assert.ok(finished("folder-order-reconcile"));
      assert.ok(sameId().some(span => span.stage === "client-ack" && span.outcome === (lost ? "failed" : "succeeded")));
      console.log(JSON.stringify({ requestId: input.requestId, lost, dropToFirstFrameMs: firstFrame.milliseconds,
        commandQueueMs: serverTrace.find(span => span.stage === "catalog-command-queue" && span.outcome === "succeeded")?.monotonicDurationMs,
        sqlite: sqlite.metadata, client: sameId().filter(span => span.outcome !== "started").map(span =>
          [span.stage,span.metadata?.action,span.outcome,span.monotonicDurationMs ?? span.timing?.clientAckMonotonicMs - span.timing?.controlStartedMonotonicMs]) }));
    }
  } finally {
    releaseWriter?.resolve(); releaseReply?.resolve();
    await browser.close(); await server.close();
  }
});

test("A compact folder fills to its minimum and retains running and Recent Workspaces across chats", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const data = catalogFixture();
    const runningWorkspace = "folder-a-1";
    const recentIds = ["folder-a-0","folder-a-2","folder-a-3"];
    const withRunning = ["folder-a-0",runningWorkspace,"folder-a-2","folder-a-3"];
    const original = data.tasks;
    const project = (selectedId, running, completedRecent = false, includeRecent = true) => original.map(value => {
      const isRunningWorkspace = value.workspaceId === runningWorkspace;
      const runs = isRunningWorkspace && running;
      const relevant = includeRecent && recentIds.includes(value.workspaceId) || isRunningWorkspace && (runs || completedRecent);
      return { ...value, id: value.id ?? value.streamId, selected: (value.id ?? value.streamId) === selectedId, running: runs, unread: false,
        run: runs ? value.run : null,
        ...(relevant ? {} : { lastActivity: new Date(now - 3600_000).toISOString() }) };
    });
    data.tasks = project("stream-a", true);
    await openFixture(page, { surface: "web", fixtureSnapshot: data });
    await page.evaluate(() => window.AgentHub.setSelection({ activityRecentMinutes: 15 }));
    const folder = page.locator('[data-workspace-folder-name="Alpha"]');
    const ids = () => folder.locator("[data-folder-member]").evaluateAll(rows => rows.map(row => row.dataset.workspaceSelect));
    const recent = page.locator("[data-activity-recent-list]");
    const active = page.locator("[data-activity-stream-list]");
    const toggle = folder.locator("[data-folder-members-toggle]");
    const publish = (selectedId, running, completedRecent, includeRecent) => page.evaluate(next => {
      const target = next.find(task => task.selected);
      Object.assign(window.__agentHubFixture.snapshot, { tasks: next,
        selected: { streamId: target.streamId, threadId: target.threadId, provider: target.provider } });
      window.AgentHub.setTasks(next);
    }, project(selectedId, running, completedRecent, includeRecent));
    const publishMinimum = (minimum, advanceFolderRevision = true) => {
      const catalog = data.workspaceFolders;
      data.workspaceFolders = { ...catalog, revision: `minimum-${minimum}`,
        folders: catalog.folders.map(entry => entry.name === "Alpha"
          ? { ...entry, revision: entry.revision + Number(advanceFolderRevision), minimumVisibleWorkspaces: minimum } : entry) };
      return page.evaluate(({ workspaces, workspaceFolders }) => {
        window.__agentHubFixture.snapshot.workspaceFolders = workspaceFolders;
        window.AgentHub.setWorkspaces(workspaces, [], workspaceFolders);
      }, data);
    };
    await publish("stream-a", true);
    assert.deepEqual(await ids(), withRunning);
    assert.equal(await folder.locator('[data-workspace-select="folder-a-1"]').getAttribute("aria-pressed"), "false");
    assert.equal(await active.locator('[data-activity-task-id="folder-a-1-stream"]').count(), 1);
    assert.equal(await recent.locator('[data-activity-task-id="folder-a-1-stream"]').count(), 0);
    await toggle.click();
    assert.equal((await ids()).length, 6);
    await toggle.click();
    assert.deepEqual(await ids(), withRunning);
    await publishMinimum(0);
    await publish("folder-a-4-stream", true);
    assert.deepEqual(await ids(), withRunning);
    await publish("folder-a-1-stream", false, true);
    assert.equal(await active.locator('[data-activity-task-id="folder-a-1-stream"]').count(), 0);
    assert.equal(await recent.locator('[data-activity-task-id="folder-a-1-stream"]').count(), 1);
    assert.deepEqual(await ids(), withRunning);
    await publish("folder-a-1-stream", false);
    assert.equal(await recent.locator('[data-activity-task-id="folder-a-1-stream"]').count(), 0);
    assert.deepEqual(await ids(), recentIds);
    await publish("stream-a", false, false, false);
    assert.deepEqual(await ids(), []);
    assert.equal(await folder.locator(".task-workspace-folder-empty").count(), 0);
    assert.equal(await toggle.isVisible(), true);
    await toggle.click();
    const all = await ids();
    assert.equal(all.length, 6);
    await toggle.click();
    await publishMinimum(5, false); // A catalog read can observe a direct SQLite update.
    assert.deepEqual(await ids(), all.slice(0, 5));
  } finally { await browser.close(); }
});

test("A Dashboard opened directly shares the expanded Chat folder's activity order", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.addInitScript(() => localStorage.setItem("agent-hub-navigation-tab-v1", "dashboard"));
    const data = catalogFixture();
    const alpha = data.workspaces.filter(workspace => workspace.settings?.catalogFolder === "Alpha");
    const older = new Date(now - 48 * 3600_000).toISOString();
    for (const workspace of alpha.slice(3)) {
      const entry = data.tasks.find(task => task.workspaceId === workspace.id);
      Object.assign(entry, { running: false, run: null, lastActivity: older, lastAnswerAt: older });
    }
    data.workspaces.push({ id: "empty", kind: "user", name: "Alpha 0", settings: { catalogFolder: "Alpha" }, streams: [] });
    data.boardTasks = [];
    await openFixture(page, { surface: "web", fixtureSnapshot: data });

    const dashboard = page.locator('[data-task-board-scopes] [data-board-folder="folder:Alpha"]');
    const chat = page.locator('[data-task-list] [data-workspace-folder-name="Alpha"]');
    const readBoard = () => dashboard.locator('[data-board-scope^="workspace:"]:visible')
      .evaluateAll(rows => rows.map(row => row.dataset.boardScope.slice("workspace:".length)));
    const readChat = () => chat.locator("[data-folder-member]:visible")
      .evaluateAll(rows => rows.map(row => row.dataset.workspaceSelect));
    const initial = ["folder-a-0", "folder-a-1", "folder-a-2", "folder-a-5", "folder-a-4", "folder-a-3", "empty"];

    await dashboard.waitFor();
    const boardToggle = dashboard.locator("[data-board-folder-toggle]");
    if (await boardToggle.getAttribute("aria-expanded") === "false") await boardToggle.click();
    assert.deepEqual(await readBoard(), initial);
    assert.equal(await dashboard.locator('[data-board-scope="workspace:empty"] .task-workspace-folder-count').innerText(), "0");

    await page.locator('[data-view-button="chat"]').click();
    await chat.locator("[data-folder-members-toggle]").click();
    assert.deepEqual(await readChat(), initial);
    await page.locator('[data-view-button="dashboard"]').click();

    const fresh = new Date(now + 1000).toISOString();
    Object.assign(data.tasks.find(task => task.workspaceId === "folder-a-3"),
      { lastActivity: fresh, lastAnswerAt: fresh, orderingActivityAtMs: Date.parse(fresh) });
    data.version = "fixture-folder-activity-update";
    await page.evaluate(next => {
      window.__agentHubFixture.snapshot = next;
      document.querySelector("[data-provider-connection-retry]").click();
    }, data);
    const changed = ["folder-a-3", ...initial.filter(id => id !== "folder-a-3")];
    await page.waitForFunction(() => document.querySelector(
      '[data-board-folder="folder:Alpha"] [data-board-scope^="workspace:"]'
    )?.dataset.boardScope === "workspace:folder-a-3");
    assert.deepEqual(await readBoard(), changed);
    await page.locator('[data-view-button="chat"]').click();
    assert.deepEqual(await readChat(), changed);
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
