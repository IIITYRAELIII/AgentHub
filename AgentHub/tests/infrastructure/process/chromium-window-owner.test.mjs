import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { localBrowserEntryProof } from "../../../src/infrastructure/network/loopback-web-access.mjs";
import { callDesktopControl } from "../../../src/infrastructure/process/desktop-control.mjs";
import { chromiumWindowClient, runChromiumWindow } from "../../../src/infrastructure/process/chromium-window-owner.mjs";
import { SingleInstanceGuard } from "../../../src/infrastructure/process/instance-lock.mjs";

class ChromiumTestSession extends EventEmitter {
  async send(method) {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
  }

  async detach() {}
}

async function verifyStartupFallback({ disableWeb }) {
  const root = await mkdtemp(path.join(tmpdir(), "hub-window-startup-probe-"));
  const guard = new SingleInstanceGuard({ dataDir: path.join(root, "data") });
  const secret = "a".repeat(43);
  const instance = "one-startup";
  const missed = Promise.withResolvers();
  const waitingForDom = Promise.withResolvers();
  const domLoaded = Promise.withResolvers();
  let probes = 0;
  let ready = false;
  const sessionScopes = [];
  const hub = createServer((request, response) => {
    const probe = ++probes;
    const challenge = request.headers["x-agent-hub-entry-challenge"];
    if (ready) return response.writeHead(200, {
      "X-Agent-Hub-Entry-Instance": instance, "X-Agent-Hub-Entry-Proof": localBrowserEntryProof(secret, challenge),
    }).end();
    if (probe > 2) {
      if (probe === 9) missed.resolve();
      return response.writeHead(200).end();
    }
    response.writeHead(200, { "X-Agent-Hub-Entry-Instance": instance,
      "X-Agent-Hub-Starting-Proof": localBrowserEntryProof(secret, challenge, { startingInstance: instance }),
    }).end();
  }).listen(0, "127.0.0.1");
  const panel = createServer((_request, response) =>
    response.writeHead(204, { "X-Agent-Hub-Panel": "1" }).end()).listen(0, "127.0.0.1");
  const page = new EventEmitter();
  const context = new EventEmitter();
  let address = "about:blank", worker;
  const navigations = [];
  Object.assign(page, {
    isClosed: () => false, url: () => address,
    async goto(url) { address = url; navigations.push(url); return { ok: () => true }; },
    async waitForLoadState(state) {
      assert.equal(state, "domcontentloaded");
      waitingForDom.resolve(true);
      await domLoaded.promise;
    },
  });
  Object.assign(context, {
    pages: () => [page], setDefaultTimeout() {}, async close() {},
    request: { async post(_url, { headers }) {
      sessionScopes.push(headers["X-Agent-Hub-Starting-Instance"] ? "starting" : "ready");
      return { ok: () => true, async dispose() {} };
    } },
  });
  try {
    await Promise.all([hub, panel].map(server => once(server, "listening")));
    await guard.acquire();
    const port = hub.address().port;
    const origin = "http://127.0.0.1:" + port;
    const panelOrigin = "http://127.0.0.1:" + panel.address().port;
    const configFile = path.join(root, "config.json");
    const writeConfig = enabled => writeFile(configFile, JSON.stringify({ miniApp: { enabled, host: "127.0.0.1", port } }));
    await writeConfig(true);
    await writeFile(path.join(root, "local-web.secret"), secret);
    const opened = Promise.withResolvers();
    worker = runChromiumWindow(root, { panelOrigin, ready: opened.resolve, launch: async () => context, async brand() {} });
    await Promise.race([opened.promise, worker]);
    address += "#/saved-route";
    const savedRoute = address;
    const client = chromiumWindowClient(root);
    const caller = { provider: "codex", workspaceId: "workspace", streamId: "stream" };
    const status = () => client.manage(caller, { action: "status" });
    if (disableWeb) {
      await writeConfig(false);
      const deadline = performance.now() + 6000;
      while (address !== panelOrigin + "/" && performance.now() < deadline) await delay(50);
      assert.deepEqual(navigations, [origin + "/", panelOrigin + "/"]);
      assert.equal((await status()).state, "idle");
      return;
    }
    await Promise.race([missed.promise, worker]);
    assert.equal((await status()).state, "idle");
    assert.deepEqual(navigations, [origin + "/"]);
    ready = true;
    assert.equal(await Promise.race([waitingForDom.promise, worker, delay(3000, false, { ref: false })]), true);
    assert.equal((await status()).state, "idle");
    assert.deepEqual(sessionScopes, ["starting"]);
    domLoaded.resolve();
    const deadline = performance.now() + 3000;
    while ((await status()).state !== "ready" && performance.now() < deadline) await delay(50);
    assert.equal((await status()).state, "ready");
    assert.deepEqual(sessionScopes, ["starting", "ready"]);
    assert.equal(address, savedRoute);
    assert.deepEqual(navigations, [origin + "/"]);
  } finally {
    domLoaded.resolve();
    page.emit("close");
    await worker?.catch(() => {});
    await guard.release();
    await Promise.all([hub, panel].map(server => new Promise(resolve => server.close(resolve))));
    await rm(root, { recursive: true, force: true });
  }
}

test("confirmed startup survives missed proofs while the system instance channel is held",
  { timeout: 15_000 }, () => verifyStartupFallback({ disableWeb: false }));

test("disabling Web dismisses startup while the system instance channel is held",
  { timeout: 15_000 }, () => verifyStartupFallback({ disableWeb: true }));

test("the window recovers MCP on the same Ready listener after one failed refresh", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-window-refresh-"));
  const secret = "a".repeat(43);
  const server = createServer((request, response) => {
    response.writeHead(200, {
      "X-Agent-Hub-Entry-Proof": localBrowserEntryProof(secret, request.headers["x-agent-hub-entry-challenge"]),
      "X-Agent-Hub-Entry-Instance": "same-instance",
    });
    response.end();
  }).listen(0, "127.0.0.1");
  const page = new EventEmitter();
  const context = new EventEmitter();
  let address = "about:blank";
  let sessionStarts = 0;
  let reloads = 0;
  Object.assign(page, {
    isClosed: () => false,
    url: () => address,
    async goto(url) { address = url; return { ok: () => true }; },
    async reload() { reloads++; return { ok: () => true }; },
  });
  Object.assign(context, {
    pages: () => [page],
    async newCDPSession() { return new ChromiumTestSession(); },
    setDefaultTimeout() {},
    async close() {},
    request: {
      async post() { sessionStarts++; return { ok: () => true, async dispose() {} }; },
      async head() { throw new Error("refresh request interrupted"); },
    },
  });
  let worker;
  try {
    await once(server, "listening");
    const port = server.address().port;
    await writeFile(path.join(root, "config.json"), JSON.stringify({ miniApp: { enabled: true, host: "127.0.0.1", port } }));
    await writeFile(path.join(root, "local-web.secret"), secret);
    const ready = Promise.withResolvers();
    worker = runChromiumWindow(root, { ready: ready.resolve, launch: async () => context, async brand() {} });
    await Promise.race([ready.promise, worker]);
    const client = chromiumWindowClient(root);
    const caller = { provider: "codex", workspaceId: "workspace", streamId: "stream" };
    const status = () => client.manage(caller, { action: "status" });
    assert.equal((await status()).state, "ready");
    address += "#/saved-route";
    const savedRoute = address;
    await assert.rejects(callDesktopControl("refresh-window", {}, { runtimeRoot: path.join(root, "chromium-window") }),
      /refresh request interrupted/u);
    const deadline = performance.now() + 3000;
    while ((await status()).state !== "ready" && performance.now() < deadline) await delay(50);
    assert.equal((await status()).state, "ready");
    const tabs = await client.call(caller, { name: "browser_tabs", arguments: { action: "list" } });
    assert.equal(tabs.content[0].text, "### Open tabs\n- 0: (current) " + savedRoute);
    assert.equal(sessionStarts, 2);
    assert.equal(reloads, 1);
  } finally {
    page.emit("close");
    await worker?.catch(() => {});
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

async function verifyAutomaticSessionRenewal({ showPanel }) {
  const root = await mkdtemp(path.join(tmpdir(), "hub-window-renewal-"));
  const secret = "a".repeat(43);
  let probes = 0;
  let sessionStarts = 0;
  const hub = createServer((request, response) => {
    const probe = ++probes;
    if (showPanel && probe >= 5 && probe <= 9) return response.writeHead(200).end();
    response.writeHead(200, {
      "X-Agent-Hub-Entry-Proof": localBrowserEntryProof(secret, request.headers["x-agent-hub-entry-challenge"]),
      "X-Agent-Hub-Entry-Instance": probe < 3 ? "original" : "replacement",
    }).end();
  }).listen(0, "127.0.0.1");
  const panel = createServer((_request, response) => response.writeHead(204, { "X-Agent-Hub-Panel": "1" }).end())
    .listen(0, "127.0.0.1");
  const context = new EventEmitter();
  const page = new EventEmitter();
  const navigations = [];
  const failures = [];
  const recovered = Promise.withResolvers();
  const rejected = Promise.withResolvers();
  let address = "about:blank";
  let worker;
  try {
    await Promise.all([hub, panel].map(server => once(server, "listening")));
    const port = hub.address().port;
    const origin = "http://127.0.0.1:" + port;
    const panelOrigin = "http://127.0.0.1:" + panel.address().port;
    const savedRoute = origin + "/#/saved-route";
    Object.assign(page, {
      isClosed: () => false,
      url: () => address,
      async goto(url) {
        const sameDocument = url === address;
        address = url;
        navigations.push({ method: "goto", url, probes });
        if (sameDocument) return null;
        if (url === savedRoute) recovered.resolve();
        return { ok: () => true };
      },
      async reload() {
        navigations.push({ method: "reload", url: address, probes });
        recovered.resolve();
        return { ok: () => true };
      },
    });
    Object.assign(context, {
      pages: () => [page],
      async newCDPSession() { return new ChromiumTestSession(); },
      setDefaultTimeout() {},
      async close() {},
      request: {
        async post() {
          const accepted = ++sessionStarts !== 2;
          return { ok: () => accepted, async dispose() {} };
        },
      },
    });
    await writeFile(path.join(root, "config.json"), JSON.stringify({ miniApp: { enabled: true, host: "127.0.0.1", port } }));
    await writeFile(path.join(root, "local-web.secret"), secret);
    const ready = Promise.withResolvers();
    worker = runChromiumWindow(root, {
      panelOrigin, ready: ready.resolve, launch: async () => context, async brand() {},
      record(phase, error) {
        failures.push({ phase, code: error.code });
        rejected.resolve();
      },
    });
    await Promise.race([ready.promise, worker]);
    address = savedRoute;
    const client = chromiumWindowClient(root);
    const caller = { provider: "codex", workspaceId: "workspace", streamId: "stream" };
    const status = () => client.manage(caller, { action: "status" });
    await Promise.race([rejected.promise, worker]);
    assert.equal(address, savedRoute);
    assert.equal((await status()).state, "idle");
    await Promise.race([recovered.promise, worker, delay(showPanel ? 9000 : 2400, undefined, { ref: false })]);
    assert.deepEqual(navigations, showPanel ? [
      { method: "goto", url: origin + "/", probes: 2 },
      { method: "goto", url: panelOrigin + "/", probes: 9 },
      { method: "goto", url: savedRoute, probes: 11 },
    ] : [
      { method: "goto", url: origin + "/", probes: 2 },
      { method: "reload", url: savedRoute, probes: 6 },
    ]);
    assert.deepEqual(failures, [{ phase: "hub-session", code: "HUB_SESSION_OPEN_REJECTED" }]);
    assert.equal((await status()).state, "ready");
    const tabs = await client.call(caller, { name: "browser_tabs", arguments: { action: "list" } });
    assert.equal(tabs.content[0].text, "### Open tabs\n- 0: (current) " + savedRoute);
  } finally {
    page.emit("close");
    await worker?.catch(() => {});
    await Promise.all([hub, panel].map(server => new Promise(resolve => server.close(resolve))));
    await rm(root, { recursive: true, force: true });
  }
}

test("a failed automatic session renewal preserves the chat through four missed probes",
  { timeout: 15_000 }, () => verifyAutomaticSessionRenewal({ showPanel: true }));

test("automatic session renewal reloads the same visible chat after a refused session",
  { timeout: 8000 }, () => verifyAutomaticSessionRenewal({ showPanel: false }));

test("a shortcut timeout overlapping the poll counts as one of five consecutive failed probes", { timeout: 20_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-window-probe-"));
  const secret = "a".repeat(43);
  const failures = new Set([3, 4, 5, 6, 8, 9, 10, 11, 12]);
  const secondMissHandled = Promise.withResolvers();
  const readyAfterMisses = Promise.withResolvers();
  let probes = 0;
  const hub = createServer(async (request, response) => {
    const probe = ++probes;
    if (probe === 3) await delay(1100);
    if (probe === 5) secondMissHandled.resolve();
    if (failures.has(probe)) return response.writeHead(200).end();
    response.writeHead(200, {
      "X-Agent-Hub-Entry-Proof": localBrowserEntryProof(secret, request.headers["x-agent-hub-entry-challenge"]),
      "X-Agent-Hub-Entry-Instance": "same-instance",
    }).end();
    if (probe === 7) readyAfterMisses.resolve();
  }).listen(0, "127.0.0.1");
  const panel = createServer((_request, response) => response.writeHead(204, { "X-Agent-Hub-Panel": "1" }).end())
    .listen(0, "127.0.0.1");
  const page = new EventEmitter();
  const context = new EventEmitter();
  const navigations = [];
  const restored = Promise.withResolvers();
  let address = "about:blank";
  let savedRoute;
  Object.assign(page, {
    isClosed: () => false,
    url: () => address,
    async goto(url) {
      address = url;
      navigations.push({ url, probes });
      if (url === savedRoute && probes >= 12) restored.resolve();
      return { ok: () => true };
    },
  });
  Object.assign(context, {
    pages: () => [page],
    setDefaultTimeout() {},
    async close() {},
    request: { async post() { return { ok: () => true, async dispose() {} }; } },
  });
  let worker;
  try {
    await Promise.all([hub, panel].map(server => server.listening ? null : once(server, "listening")));
    const port = hub.address().port;
    const origin = "http://127.0.0.1:" + port;
    const panelOrigin = "http://127.0.0.1:" + panel.address().port;
    await writeFile(path.join(root, "config.json"), JSON.stringify({ miniApp: { enabled: true, host: "127.0.0.1", port } }));
    await writeFile(path.join(root, "local-web.secret"), secret);
    const ready = Promise.withResolvers();
    worker = runChromiumWindow(root, { panelOrigin, ready: ready.resolve, launch: async () => context, async brand() {} });
    await Promise.race([ready.promise, worker]);
    savedRoute = origin + "/#/saved-route";
    address = savedRoute;
    const client = chromiumWindowClient(root);
    const caller = { provider: "codex", workspaceId: "workspace", streamId: "stream" };
    const status = () => client.manage(caller, { action: "status" });
    await delay(350);
    await assert.rejects(callDesktopControl("refresh-window", {}, { runtimeRoot: path.join(root, "chromium-window") }),
      /did not prove readiness/u);
    assert.equal((await status()).state, "idle");
    assert.equal(address, savedRoute);
    await secondMissHandled.promise;
    assert.deepEqual(navigations, [{ url: origin + "/", probes: 2 }]);
    await readyAfterMisses.promise;
    const deadline = performance.now() + 600;
    while ((await status()).state !== "ready" && performance.now() < deadline) await delay(25);
    assert.equal((await status()).state, "ready");
    assert.equal(address, savedRoute);
    await Promise.race([restored.promise, worker, delay(13_000, undefined, { ref: false })]);
    assert.deepEqual(navigations, [
      { url: origin + "/", probes: 2 },
      { url: panelOrigin + "/", probes: 12 },
      { url: savedRoute, probes: 14 },
    ]);
  } finally {
    page.emit("close");
    await worker?.catch(() => {});
    await Promise.all([hub, panel].map(server => new Promise(resolve => server.close(resolve))));
    await rm(root, { recursive: true, force: true });
  }
});
