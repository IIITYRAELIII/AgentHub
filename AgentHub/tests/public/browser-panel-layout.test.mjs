import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { launchEmbeddedChromium } from "../../src/infrastructure/process/embedded-chromium.mjs";
import { CodexEmbeddedBrowser } from "../../src/providers/codex/codex-embedded-browser.mjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const cache = process.env.AGENT_HUB_TEST_CHROMIUM_CACHE;
const callers = ["a", "b", "c"].map((suffix, index) => ({
  provider: "codex", workspaceId: index === 2 ? "workspace-2" : "workspace-1", streamId: "stream-" + suffix,
}));

function layoutFixture() {
  const view = snapshot();
  const add = (suffix, workspace, label) => {
    const id = "stream-" + suffix;
    const threadId = "thread-" + suffix;
    view.tasks.push({ ...view.tasks[1], streamId: id, streamName: label, streamDisplayName: label,
      threadId, workspaceId: workspace.id, workspaceName: workspace.name });
    workspace.streams.push({ id, name: label, displayName: label, threads: [{ id: threadId }] });
  };
  const other = { id: "workspace-2", name: "Other workspace", kind: "project", streams: [] };
  view.workspaces.push(other);
  add("c", other, "Stream C");
  add("d", other, "No tabs");
  view.boardTasks.push({ id: "fixture-task", taskNumber: "FIX-1", title: "Workspace card",
    workspaceId: "workspace-1", status: "new", workflowStatus: "new", revision: 1 });
  return view;
}

test("Browser sidebar shares Chromium pages, tracks Streams and restores both layouts", {
  skip: !cache && "set AGENT_HUB_TEST_CHROMIUM_CACHE to an isolated cache with the pinned Chromium",
  timeout: 50_000,
}, async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-browser-rail-"));
  const fixture = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      .end("<!doctype html><title>Fixture page</title><input aria-label='Entry' style='width:180px;height:40px'>");
  });
  const owner = new CodexEmbeddedBrowser({ dataDir, launch: (directory, signal) =>
    launchEmbeddedChromium(directory, signal, cache) });
  let browser;
  t.after(async () => {
    await browser?.close();
    await owner.stop();
    fixture.closeAllConnections();
    if (fixture.listening) await new Promise(resolve => fixture.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  await new Promise(resolve => fixture.listen(0, "127.0.0.1", resolve));
  const address = "http://127.0.0.1:" + fixture.address().port;
  const mcp = (caller, name, args) => owner.call(caller, { name, arguments: args });
  await owner.manage(callers[0], { action: "connect" });
  let state;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    ({ state } = await owner.manage(callers[0], { action: "status" }));
    if (state !== "starting") break;
    await delay(50);
  }
  assert.equal(state, "ready");
  for (const [index, caller] of callers.entries()) {
    const opened = await mcp(caller, "browser_tabs", { action: "new", url: address + "/tab-" + index });
    assert.equal(opened.isError, undefined);
  }

  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1660, height: 900 } });
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    if (localStorage.getItem("layout-fixture")) return;
    localStorage.setItem("layout-fixture", "1");
    localStorage.setItem("agent-hub:side-panel-widths:v1", JSON.stringify({ activity: 620 }));
    localStorage.setItem("agent-hub:activity-tasks-always-separate-column:v1", "true");
  });
  const diagnostics = await openFixture(page, { surface: "vscode", fixtureSnapshot: layoutFixture(), followSelection: true });
  let metadataReads = 0;
  await page.exposeFunction("__browserPanelFixture", async params => {
    if (params.action === "view" && !params.tabId) metadataReads += 1;
    try {
      return { result: await owner.panel(params) };
    } catch (error) { return { error: error.message }; }
  });
  const connectPanel = () => page.evaluate(() => window.AgentHubBrowserPanel.bind(async params => {
    const response = await window.__browserPanelFixture(params);
    if (response.error) throw new Error(response.error);
    return response.result;
  }));
  await connectPanel();
  const side = page.locator("[data-activity-browser]");
  const browserToggle = side.locator("[data-activity-browser-toggle]");
  const streams = page.locator("[data-activity-rail-toggle]");
  const recentStreams = page.locator("[data-activity-recent-toggle]");
  const tasks = page.locator("[data-workspace-task-panel]");
  const full = page.locator("[data-browser-full-host]");
  const panel = page.locator("[data-browser-panel]");
  const sidebarFrame = side.locator("[data-browser-frame]");
  const tabSelect = container => container.locator('[data-browser-tab-role="select"]');
  const currentId = container => container.locator('[data-browser-tab-role="select"][aria-pressed="true"]').getAttribute("data-browser-tab-id");
  const railWidth = () => page.locator("[data-activity-rail]").evaluate(node => Math.round(node.getBoundingClientRect().width));
  const panelHeight = () => side.locator("[data-browser-side-host]").evaluate(node => node.clientHeight);
  const select = id => page.evaluate(streamId => window.AgentHub.selectTask(streamId), id);
  const topBrowser = page.locator('[data-view-button="browser"]').first();
  const topChat = page.locator('[data-view-button="chat"]').first();

  await side.waitFor();
  await tasks.waitFor();
  assert.equal(await browserToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await streams.getAttribute("aria-expanded"), "true");
  const taskWidth = await railWidth();
  const arrow = page.locator("[data-activity-column-resizer]");
  await arrow.press("ArrowRight");
  const ratio = await page.evaluate(() => localStorage.getItem("agent-hub:activity-task-column-ratio:v1"));

  await browserToggle.click();
  await sidebarFrame.waitFor();
  await tasks.waitFor({ state: "hidden" });
  assert.equal(await streams.isVisible(), true);
  await recentStreams.click();
  assert.equal(await recentStreams.getAttribute("aria-expanded"), "false");
  await streams.click();
  assert.equal(await streams.getAttribute("aria-expanded"), "false");
  assert.equal(await tabSelect(side).count(), 1);
  assert.match(await tabSelect(side).textContent(), /\/tab-0/u);
  const originalId = await currentId(side);
  const before = await panelHeight();
  await side.getByRole("separator").press("ArrowDown");
  const resized = await panelHeight();
  assert.equal(resized, before + 24);
  const outerHandle = page.locator('[data-side-panel-resizer="activity"]');
  const bounds = await outerHandle.boundingBox();
  assert.ok(bounds && bounds.height > 0);
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 75);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2 - 62, bounds.y + 75, { steps: 4 });
  await page.mouse.up();
  const browserWidth = await railWidth();
  assert.notEqual(browserWidth, taskWidth);

  await page.waitForFunction(() => {
    const frame = document.querySelector("[data-activity-browser] [data-browser-frame]");
    return frame?.complete && frame.naturalWidth > 0;
  });
  const rect = await sidebarFrame.boundingBox();
  const dimensions = await sidebarFrame.evaluate(node => ({ width: node.naturalWidth, height: node.naturalHeight }));
  await sidebarFrame.click({ position: { x: 25 * rect.width / dimensions.width, y: 25 * rect.height / dimensions.height } });
  await side.locator("[data-browser-viewport]").press("Z");
  let agent;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    agent = await mcp(callers[0], "browser_snapshot", {});
    if (agent.content.some(part => part.text?.includes("Z"))) break;
    await delay(50);
  }
  assert.match(agent.content[0].text, /textbox "Entry"[^\n]*: Z\n/u);

  await topBrowser.click();
  await full.locator("[data-browser-frame]").waitFor();
  assert.equal(await currentId(full), originalId);
  assert.deepEqual(await full.locator("[data-browser-stream-group]").evaluateAll(nodes =>
    nodes.map(element => element.getAttribute("aria-label"))),
  ["Workspace — Stream A", "Workspace — Stream B", "Other workspace — Stream C"]);
  assert.equal(await panel.count(), 1);
  await full.locator("[data-browser-viewport]").press("Y");
  for (let attempt = 0; attempt < 20; attempt += 1) {
    agent = await mcp(callers[0], "browser_snapshot", {});
    if (agent.content.some(part => part.text?.includes("ZY"))) break;
    await delay(50);
  }
  assert.match(agent.content[0].text, /textbox "Entry"[^\n]*: ZY\n/u);

  await topChat.click();
  await sidebarFrame.waitFor();
  const priorMetadataReads = metadataReads;
  await browserToggle.click();
  await tasks.waitFor();
  await delay(350);
  assert.ok(metadataReads - priorMetadataReads <= 2,
    "a collapsed browser must not immediately repeat metadata requests");
  assert.equal(await streams.getAttribute("aria-expanded"), "true");
  assert.equal(await recentStreams.getAttribute("aria-expanded"), "true");
  assert.equal(await railWidth(), taskWidth);
  assert.equal(await page.evaluate(() => localStorage.getItem("agent-hub:activity-task-column-ratio:v1")), ratio);
  await browserToggle.click();
  await sidebarFrame.waitFor();
  assert.equal(await streams.getAttribute("aria-expanded"), "false");
  assert.equal(await panelHeight(), resized);
  assert.equal(await railWidth(), browserWidth);

  await page.reload({ waitUntil: "load" });
  await connectPanel();
  await sidebarFrame.waitFor();
  assert.equal(await browserToggle.getAttribute("aria-expanded"), "true");
  assert.equal(await streams.getAttribute("aria-expanded"), "false");
  assert.equal(await panelHeight(), resized);
  assert.equal(await railWidth(), browserWidth);
  assert.equal(await currentId(side), originalId);
  await streams.click();
  assert.equal(await recentStreams.getAttribute("aria-expanded"), "false");
  await streams.click();

  await select("stream-b");
  await tabSelect(side).filter({ hasText: /\/tab-1$/u }).waitFor();
  assert.equal(await tabSelect(side).count(), 1);
  await select("stream-c");
  await tabSelect(side).filter({ hasText: /\/tab-2$/u }).waitFor();
  assert.equal(await tabSelect(side).count(), 1);
  await select("stream-d");
  await side.waitFor({ state: "hidden" });
  assert.equal(await streams.getAttribute("aria-expanded"), "true");
  await select("stream-a");
  await sidebarFrame.waitFor();
  if (process.env.AGENT_HUB_TEST_BROWSER_RAIL_SCREENSHOT) {
    await page.screenshot({ path: process.env.AGENT_HUB_TEST_BROWSER_RAIL_SCREENSHOT });
  }
  await side.locator('[data-browser-tab-role="close"]').click();
  await side.waitFor({ state: "hidden" });
  await tasks.waitFor();
  assert.equal(await streams.getAttribute("aria-expanded"), "true");
  assert.deepEqual(diagnostics, []);
});
