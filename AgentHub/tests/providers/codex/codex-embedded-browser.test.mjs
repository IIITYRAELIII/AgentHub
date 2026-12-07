import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { CodexEmbeddedBrowser } from "../../../src/providers/codex/codex-embedded-browser.mjs";
import { launchEmbeddedChromium } from "../../../src/infrastructure/process/embedded-chromium.mjs";

const alpha = { provider: "codex", workspaceId: "workspace", streamId: "alpha" };
const beta = { ...alpha, streamId: "beta" };
const useBrowser = process.env.AGENT_HUB_TEST_CHROMIUM_CACHE;

async function waitReady(owner) {
  for (let i = 0; i < 80; i++) {
    const status = await owner.manage(alpha, { action: "status" });
    if (status.state === "ready") return;
    assert.notEqual(status.state, "failed", status.error);
    await delay(50);
  }
  assert.fail("Chromium did not reach ready state");
}

function call(owner, caller, name, args) {
  return owner.call(caller, { name, arguments: args });
}

function resultText(result) { return result.content.map(part => part.text ?? "").join("\n"); }

test("one embedded Chromium shares human and agent tabs and keeps the Hub profile", {
  skip: useBrowser ? false : "set AGENT_HUB_TEST_CHROMIUM_CACHE to an isolated cache with the pinned Chromium",
  timeout: 65_000,
}, async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-embedded-browser-"));
  const fixture = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    const saved = request.headers.cookie?.includes("hubfixture=kept") ?? false;
    if (request.url === "/remember") response.setHeader("Set-Cookie", "hubfixture=kept; Path=/; Max-Age=3600");
    response.end(`<!doctype html><title>Shared browser fixture</title><p>${saved ? "Profile remembered" : "Fresh profile"}</p>
      <label>Name <input></label><button onclick="this.textContent='Agent clicked'">Test button</button>
      <a href="/popup" target="_blank">Open popup</a>`);
  });
  await new Promise(resolve => fixture.listen(0, "127.0.0.1", resolve));
  const address = `http://127.0.0.1:${fixture.address().port}`;
  let context;
  let launches = 0;
  const owner = new CodexEmbeddedBrowser({ dataDir, launch: async (directory, signal) => {
    launches++;
    context = await launchEmbeddedChromium(directory, signal, useBrowser);
    return context;
  } });
  t.after(async () => {
    await owner.stop();
    fixture.closeAllConnections();
    await new Promise(resolve => fixture.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  const [one, two] = await Promise.all([
    owner.manage(alpha, { action: "connect" }), owner.panel({ action: "start" }),
  ]);
  assert.equal(one.state, "starting");
  assert.equal(two.state, "starting");
  await waitReady(owner);
  assert.equal(launches, 1);
  assert.equal((await owner.manage(beta, { action: "connect" })).state, "ready");
  assert.equal(launches, 1);
  assert.deepEqual((await owner.panel({ action: "view" })).tabs, []);

  const human = (await owner.panel({ action: "new", url: address + "/remember", streamId: alpha.streamId })).selected;
  const agent = await call(owner, alpha, "browser_tabs", { action: "new", url: address + "/work" });
  assert.equal(agent.isError, undefined, resultText(agent));
  const { tabs } = await owner.panel({ action: "view" });
  assert.deepEqual(tabs.map(tab => tab.url), [address + "/remember", address + "/work"]);
  assert.deepEqual(tabs.map(tab => tab.streamId), [alpha.streamId, alpha.streamId]);
  const { frame } = await owner.panel({ action: "view", tabId: tabs[1].id });
  assert.equal(Buffer.from(frame.jpeg, "base64").subarray(0, 3).toString("hex"), "ffd8ff");
  assert.equal((await owner.panel({ action: "view", tabId: tabs[1].id, frameId: frame.id })).frame, undefined);
  const controls = await context.pages()[1].locator("input").boundingBox();
  await owner.panel({ action: "click", tabId: tabs[1].id, x: controls.x + 5, y: controls.y + 5 });
  await owner.panel({ action: "text", tabId: tabs[1].id, text: "Ввёл пользователь" });
  const agentsTools = await owner.manage(alpha, { action: "tools" });
  assert(agentsTools.tools.some(tool => tool.name === "browser_click"));
  assert(!agentsTools.tools.some(tool => tool.name === "browser_run_code_unsafe"));
  const snapshot = await call(owner, alpha, "browser_snapshot", {});
  assert.match(resultText(snapshot), /Ввёл пользователь/u);
  const reference = resultText(snapshot).match(/button "Test button" \[ref=(\w+)\]/u)?.[1];
  assert.ok(reference, resultText(snapshot));
  const clicked = await call(owner, alpha, "browser_click", { target: reference, element: "Test button" });
  assert.equal(clicked.isError, undefined, resultText(clicked));
  assert.equal(await context.pages()[1].getByRole("button").textContent(), "Agent clicked");
  const [popup] = await Promise.all([
    context.waitForEvent("page"),
    context.pages()[1].getByRole("link", { name: "Open popup" }).click(),
  ]);
  await popup.waitForURL(address + "/popup");
  const popupTab = (await owner.panel({ action: "view" })).tabs.find(tab => tab.url === address + "/popup");
  assert.equal(popupTab?.streamId, alpha.streamId);

  await call(owner, beta, "browser_tabs", { action: "list" });
  assert.match(resultText(await call(owner, beta, "browser_tabs", { action: "close", index: 1 })), /only tabs it opened/u);
  await owner.manage(alpha, { action: "disconnect" });
  assert.deepEqual((await owner.panel({ action: "view" })).tabs.map(tab => tab.id), [human]);
  // The earlier index pointed to the closed page, even after a new tab uses
  // its numeric position.
  await owner.panel({ action: "new", url: address + "/other" });
  assert.match(resultText(await call(owner, beta, "browser_tabs", { action: "select", index: 1 })), /has closed/u);
  await call(owner, beta, "browser_tabs", { action: "list" });
  await call(owner, beta, "browser_tabs", { action: "select", index: 0 });
  const rejected = await call(owner, beta, "browser_take_screenshot", { filename: "../elsewhere.png" });
  assert.equal(rejected.isError, true);
  const named = await call(owner, beta, "browser_take_screenshot", { filename: "shared.png" });
  assert.equal(named.isError, undefined, resultText(named));
  const outputs = path.join(owner.directory, "outputs");
  const directories = await readdir(outputs);
  const files = await Promise.all(directories.map(base => readdir(path.join(outputs, base))));
  assert.equal(files.flat().filter(name => name === "shared.png").length, 1);
  assert.equal((await readFile(path.join(outputs, directories[files.findIndex(names => names.includes("shared.png"))], "shared.png")))
    .subarray(0, 4).toString("hex"), "89504e47");
  assert.equal((await call(owner, beta, "browser_navigate", { url: "file:///C:/Windows/win.ini" })).isError, true);

  const closed = new Promise(resolve => context.once("close", resolve));
  await owner.stop();
  await closed;
  assert.equal(context.browser().isConnected(), false);
  assert.equal((await owner.manage(alpha, { action: "status" })).state, "idle");
  owner.resume();
  await owner.manage(alpha, { action: "connect" });
  await waitReady(owner);
  assert.equal(launches, 2);
  assert.deepEqual((await owner.panel({ action: "view" })).tabs, []);
  await call(owner, alpha, "browser_tabs", { action: "new", url: address + "/read" });
  assert.match(resultText(await call(owner, alpha, "browser_snapshot", {})), /Profile remembered/u);
});
