
import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot, task } from "./composer-production.fixture.mjs";

const tabOrder = (page) => page.locator("[data-stream-tabs] .stream-tab[data-stream-tab-id]").evaluateAll(
  (tabs) => tabs.map((tab) => tab.dataset.streamTabId),
);
const drag = (page, first, target, edge) => page.evaluate(({ first, target, edge }) => {
  const source = document.querySelector(first);
  const dataTransfer = new DataTransfer();
  source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
  const destination = document.querySelector(target);
  const rect = destination.getBoundingClientRect();
  const event = (type) => new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer,
    clientX: rect.left + rect.width * edge, clientY: rect.top + rect.height / 2 });
  destination.dispatchEvent(event("dragover"));
  const marker = document.querySelector("[data-stream-drop-marker]")?.dataset.streamDropMarker;
  destination.dispatchEvent(event("drop"));
  return { marker, cleared: !document.querySelector("[data-stream-drop-marker]") };
}, { first, target, edge });

const gapSeparatorCenter = async (leftTab) => leftTab.evaluate((tab) => {
  const leftGroup = tab.closest(".stream-tab-group");
  const rightDivider = leftGroup.nextElementSibling.querySelector(".stream-tab-divider");
  if (getComputedStyle(leftGroup, "::after").content === "none") {
    throw new Error("The fixture must render the trailing separator");
  }
  return (Math.round(leftGroup.getBoundingClientRect().right)
    + Math.round(rightDivider.getBoundingClientRect().left)) / 2;
});

test("A held Stream drag shares one centered marker across both tabs and their gap", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    const data = snapshot();
    data.tasks.push({ ...task("stream-c"), streamOrdinal: 3, selected: false });
    data.workspaces[0].streams.push({
      id: "stream-c", name: "Stream C", ordinal: 3, threads: [{ id: "thread-c" }],
    });
    const settings = { streamOrderMode: "manual", streamCardGapEnabled: true };
    Object.assign(data.settings, settings);
    const diagnostics = await openFixture(page, { fixtureSnapshot: data });
    await page.evaluate((settings) => window.AgentHub.setSelection(settings), settings);
    const { write } = await installHeldCatalogTransport(page);
    const tab = (suffix) => page.locator(`[data-stream-tabs-track] .stream-tab[data-stream-tab-id="stream-${suffix}"]`);
    const [left, right, source] = await Promise.all(["a", "b", "c"].map((suffix) => tab(suffix).boundingBox()));
    const leftEdge = left.x + left.width;
    const rightEdge = right.x;
    assert.ok(rightEdge - leftEdge > 1, "The fixture must render a gap between the tabs");
    const center = await gapSeparatorCenter(tab("a"));
    const y = left.y + left.height / 2;
    const marker = page.locator(".stream-drop-indicator");
    for (const cancel of [true, false]) {
      await page.mouse.move(source.x + source.width / 2, y);
      await page.mouse.down();
      const positions = [["left tab", leftEdge - 4], ["right tab", rightEdge + 4], ["gap", center]];
      for (const [label, x] of positions) {
        await page.mouse.move(x, y, { steps: 4 });
        await page.mouse.move(x, y + 1);
        assert.equal(await marker.count(), 1, label);
        const box = await marker.boundingBox();
        assert.ok(box && Math.abs(box.x + box.width / 2 - center) <= 0.05,
          `${label}: expected center ${center}, got ${box && box.x + box.width / 2}`);
      }
      if (cancel) await page.keyboard.press("Escape");
      await page.mouse.up();
      assert.equal(await marker.count(), 0);
      if (cancel) {
        assert.deepEqual(await tabOrder(page), ["stream-a", "stream-b", "stream-c"]);
        assert.equal(await page.evaluate(() => window.__catalogWrites.length), 0);
      }
    }
    assert.deepEqual(await tabOrder(page), ["stream-a", "stream-c", "stream-b"]);
    await write(0, {}, "Move refused");
    await page.waitForFunction(() => document.body.textContent.includes("Move refused"));
    const anchors = await page.evaluate(() => window.__catalogWrites.map(({ params }) => params.beforeStreamId));
    assert.deepEqual(anchors, ["stream-b"]);
    assert.deepEqual(await tabOrder(page), ["stream-a", "stream-b", "stream-c"]);
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});

test("Stream drop paints the destination before acknowledgement and rolls back a refusal", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    page.setDefaultTimeout(8_000);
    const data = snapshot();
    data.workspaces.push({ id: "empty", name: "Empty Workspace", kind: "project", streams: [] });
    data.boardLayout.columnOrder = ["workspace:workspace-1", "workspace:empty", "notes"];
    data.settings.streamOrderMode = "manual";
    const diagnostics = await openFixture(page, { fixtureSnapshot: data });
    await page.evaluate(() => {
      window.AgentHub.setSelection({ streamOrderMode: "manual" });
      const original = window.__fixtureBridge.postMessage.bind(window.__fixtureBridge);
      window.__fixtureBridge.postMessage = (message) => {
        if (message.action !== "move-stream") return original(message);
        window.__heldMove = structuredClone(message);
      };
      window.__finishMove = (ok) => {
        const { id, params } = window.__heldMove;
        const fixture = window.__agentHubFixture;
        if (ok) {
          const from = fixture.snapshot.workspaces[0];
          const target = fixture.snapshot.workspaces.find((item) => item.id === params.workspaceId);
          const index = from.streams.findIndex((item) => item.id === params.streamId);
          const [stream] = from.streams.splice(index, 1);
          target.streams.splice(params.beforeStreamId == null ? target.streams.length
            : target.streams.findIndex((item) => item.id === params.beforeStreamId), 0, stream);
          for (const workspace of new Set([from, target])) {
            workspace.streams.forEach((item, index) => {
              item.ordinal = index + 1;
              const task = fixture.snapshot.tasks.find((candidate) => candidate.streamId === item.id);
              Object.assign(task, { workspaceId: workspace.id, workspaceName: workspace.name, streamOrdinal: item.ordinal });
            });
          }
          fixture.snapshot.version += "-moved";
          localStorage.setItem("fixture:snapshot", JSON.stringify(fixture.snapshot));
        }
        window.__heldMove = null;
        window.dispatchEvent(new MessageEvent("message", { data: {
          type: "agenthub:control-result", id, ok, error: "Move refused",
          result: ok ? { catalogCommitted: true } : {},
        } }));
      };
    });
    const first = '[data-stream-tab-id="stream-a"]';
    const second = '[data-stream-tab-id="stream-b"]';
    const emptyWorkspace = '[data-workspace-select="empty"]';

    assert.deepEqual(await tabOrder(page), ["stream-a", "stream-b"]);
    assert.deepEqual(await drag(page, first, second, 0.75), { marker: "after", cleared: true });
    assert.deepEqual(await tabOrder(page), ["stream-b", "stream-a"]);
    await page.waitForFunction(() => window.__heldMove);
    assert.deepEqual(await page.evaluate(() => {
      const { streamId, workspaceId, beforeStreamId } = window.__heldMove.params;
      return { streamId, workspaceId, beforeStreamId };
    }), { streamId: "stream-a", workspaceId: "workspace-1", beforeStreamId: null });
    await page.evaluate(() => window.__finishMove(false));
    await page.waitForFunction(() => document.body.textContent.includes("Move refused"));
    assert.deepEqual(await tabOrder(page), ["stream-a", "stream-b"]);

    assert.deepEqual(await drag(page, first, emptyWorkspace, 0.5), { marker: "below", cleared: true });
    assert.equal(await page.locator("[data-stream-tabs]").getAttribute("data-workspace-id"), "empty");
    assert.deepEqual(await tabOrder(page), ["stream-a"]);
    await page.waitForFunction(() => window.__heldMove);
    assert.equal(await page.evaluate(() => window.__heldMove.params.workspaceId), "empty");
    await page.evaluate(() => window.__finishMove(true));
    await page.waitForFunction(() => window.__agentHubFixture.snapshot.tasks[0].workspaceId === "empty");
    await page.reload();
    await page.waitForFunction(() => document.querySelector("[data-stream-tabs]")?.dataset.workspaceId === "empty");
    assert.deepEqual(await tabOrder(page), ["stream-a"]);
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});

test("A pinned boundary accepts the same drop from both tabs and their gap", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    const data = snapshot();
    data.tasks[1].streamOrdinal = 3;
    data.workspaces[0].streams[1].ordinal = 3;
    for (const [suffix, ordinal] of [["c", 2], ["d", 4]]) {
      const id = `stream-${suffix}`;
      data.tasks.push({ ...task(id), streamOrdinal: ordinal, selected: false });
      data.workspaces[0].streams.push({
        id, name: `Stream ${suffix.toUpperCase()}`, ordinal, threads: [{ id: `thread-${suffix}` }],
      });
    }
    const settings = { streamOrderMode: "manual", streamCardGapEnabled: true,
      pinnedWorkspaceStreams: { "workspace-1": ["stream-a", "stream-b"] } };
    Object.assign(data.settings, settings);
    const diagnostics = await openFixture(page, { fixtureSnapshot: data });
    await page.evaluate((settings) => window.AgentHub.setSelection(settings), settings);
    const { write } = await installHeldCatalogTransport(page);
    const originalOrder = ["stream-a", "stream-b", "stream-c", "stream-d"];
    const tab = (suffix) => page.locator(`[data-stream-tabs-track] .stream-tab[data-stream-tab-id="stream-${suffix}"]`);
    const marker = page.locator(".stream-drop-indicator");
    const centerOf = (box) => box.x + box.width / 2;
    const start = async () => {
      const source = await tab("a").boundingBox();
      await page.mouse.move(centerOf(source), source.y + source.height / 2);
      await page.mouse.down();
    };
    assert.deepEqual(await tabOrder(page), originalOrder);
    const [left, right] = await Promise.all([tab("b").boundingBox(), tab("c").boundingBox()]);
    const leftEdge = left.x + left.width;
    const rightEdge = right.x;
    assert.ok(rightEdge - leftEdge > 1, "The fixture must render a gap between the tabs");
    const center = await gapSeparatorCenter(tab("b"));
    const y = left.y + left.height / 2;
    const positions = [["pinned edge", leftEdge - 4], ["gap", center], ["ordinary edge", rightEdge + 4]];
    for (const [index, [label, x]] of positions.entries()) {
      await start();
      await page.mouse.move(x, y, { steps: 8 });
      await page.mouse.move(x, y + 1);
      assert.equal(await marker.count(), 1, label);
      const box = await marker.boundingBox();
      assert.ok(box && Math.abs(centerOf(box) - center) <= 0.05,
        `${label}: expected center ${center}, got ${box && centerOf(box)}`);
      await page.mouse.up();
      assert.equal(await marker.count(), 0, label);
      assert.deepEqual(await tabOrder(page), ["stream-b", "stream-a", "stream-c", "stream-d"], label);
      const error = `Move refused at ${label}`;
      await write(index, {}, error);
      await page.waitForFunction((error) => document.body.textContent.includes(error), error);
      assert.deepEqual(await tabOrder(page), originalOrder);
    }
    const insideOrdinaryGroup = rightEdge + right.width * 0.75;
    await start();
    await page.mouse.move(insideOrdinaryGroup, y, { steps: 8 });
    await page.mouse.move(insideOrdinaryGroup, y + 1);
    assert.equal(await marker.count(), 0);
    await page.mouse.up();
    assert.deepEqual(await tabOrder(page), originalOrder);
    const anchors = await page.evaluate(() => window.__catalogWrites.map(({ params }) => params.beforeStreamId));
    assert.deepEqual(anchors, ["stream-d", "stream-d", "stream-d"]);
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});

test("Pinned Stream drops preserve catalog order and write through a held snapshot", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    page.setDefaultTimeout(8_000);
    const data = snapshot();
    data.tasks[1].streamOrdinal = 3;
    data.tasks.push({ ...task("stream-c"), streamOrdinal: 2, selected: false });
    const streams = data.workspaces[0].streams;
    streams[1].ordinal = 3;
    streams.push({ id: "stream-c", name: "Stream C", ordinal: 2, threads: [{ id: "thread-c" }] });
    Object.assign(data.settings, { streamOrderMode: "manual", pinnedWorkspaceStreams: {
      "workspace-1": ["stream-a", "stream-b"],
    } });
    const diagnostics = await openFixture(page, { fixtureSnapshot: data });
    await page.evaluate((settings) => {
      window.AgentHub.setSelection(settings);
      const fixture = window.__agentHubFixture;
      const bridge = window.__fixtureBridge;
      const original = bridge.postMessage.bind(bridge);
      const writes = [], reads = [];
      window.__catalogProbe = { writes, reads };
      const respond = (id, result) => window.dispatchEvent(new MessageEvent("message", {
        data: { type: "agenthub:control-result", id, ok: true, result },
      }));
      bridge.postMessage = (message) => {
        if (message.action === "move-stream") writes.push(message);
        else if (message.action === "snapshot" && writes.some((write) => (
          write.params.clientTraceId === message.params.clientTraceId
        ))) {
          reads.push({ ...message, snapshot: structuredClone(fixture.snapshot) });
        } else original(message);
      };
      window.__ackCatalogWrite = (index) => {
        const { id, params } = writes[index];
        const ordered = fixture.snapshot.workspaces[0].streams.slice().sort((a, b) => a.ordinal - b.ordinal);
        const [item] = ordered.splice(ordered.findIndex((stream) => stream.id === params.streamId), 1);
        const target = params.beforeStreamId == null ? ordered.length
          : ordered.findIndex((stream) => stream.id === params.beforeStreamId);
        ordered.splice(target, 0, item);
        ordered.forEach((stream, position) => {
          stream.ordinal = position + 1;
          fixture.snapshot.tasks.find((candidate) => candidate.streamId === stream.id).streamOrdinal = stream.ordinal;
        });
        fixture.snapshot.workspaces[0].streams = ordered;
        fixture.snapshot.version += "-moved";
        localStorage.setItem("fixture:snapshot", JSON.stringify(fixture.snapshot));
        respond(id, { catalogCommitted: true });
        return ordered.map((stream) => stream.id);
      };
      window.__releaseCatalogRead = (index) => respond(reads[index].id, reads[index].snapshot);
    }, { streamOrderMode: "manual", pinnedWorkspaceStreams: data.settings.pinnedWorkspaceStreams });
    const first = '[data-stream-tab-id="stream-a"]';
    const second = '[data-stream-tab-id="stream-b"]';
    assert.deepEqual(await tabOrder(page), ["stream-a", "stream-b", "stream-c"]);
    assert.equal((await drag(page, first, second, 0.75)).marker, "between");
    assert.deepEqual(await tabOrder(page), ["stream-b", "stream-a", "stream-c"]);
    await page.waitForFunction(() => window.__catalogProbe.writes.length === 1);

    // Keep write 1 unacknowledged while drop 2 is projected.
    assert.equal((await drag(page, first, second, 0.25)).marker, "before");
    assert.deepEqual(await tabOrder(page), ["stream-a", "stream-b", "stream-c"]);
    assert.equal(await page.evaluate(() => window.__catalogProbe.writes.length), 1);
    assert.deepEqual(await page.evaluate(() => window.__ackCatalogWrite(0)), ["stream-c", "stream-b", "stream-a"]);
    await page.waitForFunction(() => window.__catalogProbe.reads.length === 1);
    // Keep the first snapshot pending while write 2 is sent and saved.
    await page.waitForFunction(() => window.__catalogProbe.writes.length === 2);
    assert.deepEqual(await page.evaluate(() => window.__ackCatalogWrite(1)), ["stream-c", "stream-a", "stream-b"]);
    await page.evaluate(() => window.__releaseCatalogRead(0));
    await page.waitForFunction(() => window.__catalogProbe.reads.length === 2);
    assert.deepEqual(await tabOrder(page), ["stream-a", "stream-b", "stream-c"]);
    assert.deepEqual(await page.evaluate(() => {
      const { writes, reads } = window.__catalogProbe;
      return reads.map((read, index) => read.params.clientTraceId === writes[index].params.clientTraceId);
    }), [true, true]);
    await page.evaluate(() => window.__releaseCatalogRead(1));
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll("[data-stream-tabs] .stream-tab[data-stream-tab-id]").length === 3);
    assert.deepEqual(await tabOrder(page), ["stream-a", "stream-b", "stream-c"]);
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});


async function installHeldCatalogTransport(page) {
  await page.evaluate(() => {
    window.AgentHub.setSelection({ streamOrderMode: "manual" });
    const bridge = window.__fixtureBridge;
    const send = bridge.postMessage.bind(bridge);
    const writes = [], reads = [];
    window.__catalogWrites = writes;
    window.__catalogReads = reads;
    window.__catalogReply = (id, result, error) => window.dispatchEvent(new MessageEvent("message", {
      data: { type: "agenthub:control-result", id, ok: !error, error, result },
    }));
    bridge.postMessage = (message) => {
      if (["rename-stream", "move-stream"].includes(message.action)) writes.push(message);
      else if (message.action === "snapshot") reads.push(message);
      else send(message);
    };
  });
  const read = async (result) => {
    await page.waitForFunction(() => window.__catalogReads.length > 0);
    await page.evaluate((snapshot) => window.__catalogReply(window.__catalogReads.shift().id, snapshot), result);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  const askRead = () => page.evaluate(() => document.querySelector("[data-provider-connection-retry]").click());
  const write = async (index, result, error) => {
    await page.waitForFunction((index) => window.__catalogWrites.length > index, index);
    await page.evaluate(({ index, result, error }) => (
      window.__catalogReply(window.__catalogWrites[index].id, result, error)
    ), { index, result, error });
  };
  const rename = async (name) => {
    await page.locator("[data-dialog-settings-toggle]").click();
    await page.locator("[data-dialog-stream-name]").fill(name);
    await page.locator("[data-stream-card-submit]").click();
  };
  const tabs = page.locator("[data-stream-tabs]");
  const first = "[data-stream-tab-id='stream-a']";
  const name = () => tabs.locator(first).first().getAttribute("data-stream-name");
  return { read, askRead, write, rename, tabs, first, name };
}

test("Catalog readback keeps Stream tabs through old snapshots and overlapping writes", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    page.setDefaultTimeout(8_000);
    const original = { ...snapshot(), catalogRevision: "4:1" };
    original.settings.streamOrderMode = "manual";
    original.workspaces.push({ id: "empty", name: "Empty Workspace", kind: "project", streams: [] });
    const diagnostics = await openFixture(page, { fixtureSnapshot: original });
    const { read, askRead, write, rename, tabs, first, name } = await installHeldCatalogTransport(page);

    await rename("Stream A1");
    assert.equal(await name(), "Stream A1");
    await askRead();
    await read({ ...original, version: "read-before-ack" });
    assert.equal(await name(), "Stream A1");

    await write(0, { catalogCommitted: true, catalogRevision: "4:2",
      catalogName: { id: "stream-a", name: "Stream A1" } });
    await page.locator("[data-dialog-settings]").waitFor({ state: "hidden" });
    await read({ notModified: true, version: "read-before-ack" });
    assert.equal(await name(), "Stream A1");

    await rename("Stream A2");
    assert.equal(await name(), "Stream A2");
    await write(1, {}, "Rename refused");
    await page.waitForFunction(() => document.body.textContent.includes("Rename refused"));
    assert.equal(await name(), "Stream A1");
    await page.locator("[data-stream-card-cancel]").click();

    await askRead();
    await read({ ...original, version: "late-after-ack" });
    assert.equal(await name(), "Stream A1");
    const renamed = structuredClone(original);
    renamed.catalogRevision = "4:2";
    renamed.version = "renamed";
    // The conversation mirror can still show the original name.
    Object.assign(renamed.workspaces[0].streams[0], { name: "Stream A1", displayName: "Stream A1" });
    await askRead();
    await read(renamed);
    assert.equal(await name(), "Stream A1");
    await askRead();
    await read({ ...original, version: "late-after-confirmation" });
    assert.equal(await name(), "Stream A1");

    assert.equal((await drag(page, first, "[data-workspace-select='empty']", 0.5)).marker, "below");
    assert.equal(await tabs.getAttribute("data-workspace-id"), "empty");
    await write(2, { catalogCommitted: true, catalogRevision: "5:2" });
    await read({ ...renamed, version: "read-before-move" });
    assert.equal(await tabs.getAttribute("data-workspace-id"), "empty");
    const moved = structuredClone(renamed);
    moved.catalogRevision = "5:2";
    moved.version = "moved";
    const movedStream = moved.workspaces[0].streams.shift();
    moved.workspaces[1].streams.push(movedStream);
    await askRead();
    await read(moved);
    assert.equal(await tabs.getAttribute("data-workspace-id"), "empty");
    await askRead();
    await read({ ...renamed, version: "late-after-move-confirmation" });
    assert.equal(await tabs.getAttribute("data-workspace-id"), "empty");
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});

test("Legacy catalog readback discards earlier acknowledged names together", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    page.setDefaultTimeout(8_000);
    const original = snapshot();
    const diagnostics = await openFixture(page, { fixtureSnapshot: original });
    const { read, askRead, write, rename, name } = await installHeldCatalogTransport(page);
    const renameAck = (name) => ({ catalogCommitted: true, catalogName: { id: "stream-a", name } });

    await rename("Stream A1");
    await write(0, renameAck("Stream A1"));
    await page.locator("[data-dialog-settings]").waitFor({ state: "hidden" });
    await page.waitForFunction(() => window.__catalogReads.length === 1);
    await rename("Stream A2");
    await write(1, renameAck("Stream A2"));
    await page.locator("[data-dialog-settings]").waitFor({ state: "hidden" });
    await read({ notModified: true, version: original.version });
    assert.equal(await name(), "Stream A2");

    const settled = structuredClone(original);
    settled.version = "legacy-renamed";
    Object.assign(settled.workspaces[0].streams[0], { name: "Stream A2", displayName: "Stream A2" });
    Object.assign(settled.tasks[0], { streamName: "Stream A2", streamDisplayName: "Stream A2" });
    await rename("Stream A3");
    await read(settled);
    assert.equal(await name(), "Stream A3");
    await write(2, {}, "Rename refused");
    await page.waitForFunction(() => document.body.textContent.includes("Rename refused"));
    assert.equal(await name(), "Stream A2");
    await page.locator("[data-stream-card-cancel]").click();
    await askRead();
    await read({ notModified: true, version: settled.version });
    assert.equal(await name(), "Stream A2");
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});

test("Legacy catalog readback settles dependent moves without dropping a pending move", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1660, height: 900 } });
    page.setDefaultTimeout(8_000);
    const original = snapshot();
    for (const [suffix, ordinal] of [["c", 3], ["d", 4]]) {
      const id = `stream-${suffix}`;
      original.tasks.push({ ...task(id), streamOrdinal: ordinal, selected: false });
      original.workspaces[0].streams.push({
        id, name: `Stream ${suffix.toUpperCase()}`, ordinal, threads: [{ id: `thread-${suffix}` }],
      });
    }
    original.settings.streamOrderMode = "manual";
    const diagnostics = await openFixture(page, { fixtureSnapshot: original });
    const { read, askRead, write } = await installHeldCatalogTransport(page);
    const tab = suffix => `[data-stream-tabs] [data-stream-tab-id="stream-${suffix}"]`;
    const assertOrder = async (...suffixes) => {
      assert.deepEqual(await tabOrder(page), suffixes.map(suffix => `stream-${suffix}`));
    };
    const ack = { catalogCommitted: true };

    await assertOrder("a", "b", "c", "d");
    await drag(page, tab("d"), tab("b"), 0.25);
    await write(0, ack);
    await page.waitForFunction(() => window.__catalogReads.length === 1);
    await drag(page, tab("b"), tab("c"), 0.75);
    await write(1, ack);
    await read({ notModified: true, version: original.version });
    await assertOrder("a", "d", "c", "b");
    await read({ ...original, version: "late-before-both-moves" });
    await assertOrder("a", "d", "c", "b");

    await drag(page, tab("a"), tab("c"), 0.75);
    await assertOrder("d", "c", "a", "b");
    const settled = structuredClone(original);
    settled.version = "legacy-dependent-moves";
    const streams = new Map(settled.workspaces[0].streams.map(stream => [stream.id, stream]));
    settled.workspaces[0].streams = ["a", "d", "c", "b"].map((suffix, index) => {
      const id = `stream-${suffix}`;
      settled.tasks.find(item => item.streamId === id).streamOrdinal = index + 1;
      return { ...streams.get(id), ordinal: index + 1 };
    });
    await askRead();
    await read(settled);
    await assertOrder("d", "c", "a", "b");
    await write(2, {}, "Move refused");
    await page.waitForFunction(() => document.body.textContent.includes("Move refused"));
    await assertOrder("a", "d", "c", "b");
    await askRead();
    await read({ notModified: true, version: settled.version });
    await assertOrder("a", "d", "c", "b");
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});
