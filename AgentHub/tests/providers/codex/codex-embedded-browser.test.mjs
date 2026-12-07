import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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

test("a popup registered after its opener closed is released without touching another Stream", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-late-browser-popup-"));
  const context = new EventEmitter();
  const livePages = new Set();
  const publishPage = (opener = null) => {
    const page = new EventEmitter();
    let address = "about:blank";
    Object.assign(page, {
      opener: async () => opener?.isClosed() ? null : opener,
      isClosed: () => !livePages.has(page),
      url: () => address,
      goto: async url => { address = url; },
      close: async () => { if (livePages.delete(page)) page.emit("close"); },
    });
    livePages.add(page);
    context.emit("page", page);
    return page;
  };
  Object.assign(context, {
    pages: () => [...livePages],
    newPage: async () => {
      const page = publishPage();
      // Playwright publishes the page before resolving newPage().
      await delay(5);
      return page;
    },
    setDefaultTimeout() {},
    close: async () => {
      await Promise.all(context.pages().map(page => page.close()));
      context.emit("close");
    },
  });
  const owner = new CodexEmbeddedBrowser({ dataDir, launch: async () => context, idleGraceMs: 250 });
  t.after(async () => {
    await owner.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  await owner.manage(alpha, { action: "connect" });
  await waitReady(owner);
  const started = await Promise.all([
    call(owner, alpha, "browser_tabs", { action: "new", url: "http://127.0.0.1/first" }),
    call(owner, beta, "browser_tabs", { action: "new", url: "http://127.0.0.1/second" }),
  ]);
  assert(started.every(result => result.isError === undefined));
  const parent = context.pages().find(page => page.url().endsWith("/first"));
  const preserved = context.pages().find(page => page.url().endsWith("/second"));
  assert(parent && preserved);
  await owner.manage(alpha, { action: "disconnect" });
  assert(parent.isClosed());
  const orphan = publishPage(parent);
  await orphan.goto("http://127.0.0.1/late");
  await delay(0);
  assert(orphan.isClosed(), "the late popup has no verifiable opener");
  assert(!preserved.isClosed(), "an owned tab in another Stream stays open");
  const listed = await call(owner, beta, "browser_tabs", { action: "list" });
  assert.match(resultText(listed), /0: \(current\) http:\/\/127\.0\.0\.1\/second/u);
  assert.doesNotMatch(resultText(listed), /\/late/u);

  const retired = once(context, "close", { signal: AbortSignal.timeout(2000) });
  await owner.manage(beta, { action: "disconnect" });
  await retired;
  assert.equal((await owner.manage(beta, { action: "status" })).state, "idle");
});

test("the agent browser protects other Streams, retires empty Chromium and retains the profile", {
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
  const owner = new CodexEmbeddedBrowser({ dataDir, idleGraceMs: 1200, launch: async (directory, signal) => {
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
  assert.equal((await owner.manage(alpha, { action: "status" })).state, "idle");
  assert.equal((await owner.manage(alpha, { action: "tools" })).state, "idle");
  assert.equal((await call(owner, alpha, "browser_snapshot", {})).isError, true);
  assert.equal(launches, 0);
  const [one, two] = await Promise.all([
    owner.manage(alpha, { action: "connect" }), owner.manage(beta, { action: "connect" }),
  ]);
  assert.equal(one.state, "starting");
  assert.equal(two.state, "starting");
  await waitReady(owner);
  assert.equal(launches, 1);

  const firstBrowser = context.browser();
  assert.equal((await call(owner, alpha, "browser_tabs", { action: "new", url: address + "/remember" })).isError, undefined);
  assert.equal((await call(owner, beta, "browser_tabs", { action: "new", url: address + "/work" })).isError, undefined);
  const tools = await owner.manage(alpha, { action: "tools" });
  assert(tools.tools.some(tool => tool.name === "browser_click"));
  assert(!tools.tools.some(tool => tool.name === "browser_run_code_unsafe"));
  const snapshot = await call(owner, alpha, "browser_snapshot", {});
  const reference = resultText(snapshot).match(/button "Test button" \[ref=(\w+)\]/u)?.[1];
  assert.ok(reference, resultText(snapshot));
  assert.equal((await call(owner, alpha, "browser_click", { target: reference })).isError, undefined);
  assert.equal(await context.pages()[0].getByRole("button").textContent(), "Agent clicked");

  const [popup] = await Promise.all([
    context.waitForEvent("page"),
    call(owner, alpha, "browser_click", { target: 'a[target="_blank"]' }),
  ]);
  await popup.waitForURL(address + "/popup");
  const tabs = await call(owner, beta, "browser_tabs", { action: "list" });
  assert.match(resultText(tabs), /0: .+\/remember[\s\S]*1: \(current\) .+\/work[\s\S]*2: .+\/popup/u);
  for (const index of [0, 2]) {
    const denied = await call(owner, beta, "browser_tabs", { action: "close", index });
    assert.equal(denied.isError, true);
    assert.match(resultText(denied), /only tabs it opened/u);
  }
  await owner.manage(alpha, { action: "disconnect" });
  assert.deepEqual(context.pages().map(page => page.url()), [address + "/work"]);
  assert.match(resultText(await call(owner, beta, "browser_tabs", { action: "select", index: 0 })), /has closed/u);

  assert.equal((await call(owner, beta, "browser_take_screenshot", { filename: "../elsewhere.png" })).isError, true);
  const named = await call(owner, beta, "browser_take_screenshot", { filename: "shared.png" });
  assert.equal(named.isError, undefined, resultText(named));
  const output = path.join(owner.directory, "outputs", createHash("sha256").update(beta.streamId).digest("hex"));
  assert.equal((await readFile(path.join(output, "shared.png"))).subarray(0, 4).toString("hex"), "89504e47");
  assert.equal((await call(owner, beta, "browser_navigate", { url: "file:///C:/Windows/win.ini" })).isError, true);

  const retired = new Promise(resolve => firstBrowser.once("disconnected", resolve));
  const closed = await call(owner, beta, "browser_tabs", { action: "close" });
  assert.match(resultText(closed), /No open tabs/u);
  await retired;
  assert.equal(firstBrowser.isConnected(), false);
  assert.equal((await owner.manage(beta, { action: "status" })).state, "idle");

  await owner.manage(alpha, { action: "connect" });
  await waitReady(owner);
  assert.equal(launches, 2);
  assert.match(resultText(await call(owner, alpha, "browser_tabs", { action: "list" })), /No open tabs/u);
  await call(owner, alpha, "browser_tabs", { action: "new", url: address + "/read" });
  assert.match(resultText(await call(owner, alpha, "browser_snapshot", {})), /Profile remembered/u);
  const secondBrowser = context.browser();
  await owner.stop();
  assert.equal(secondBrowser.isConnected(), false);
  assert.equal((await owner.manage(alpha, { action: "status" })).state, "idle");
});
