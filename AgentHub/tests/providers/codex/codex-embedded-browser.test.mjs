import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { CodexEmbeddedBrowser } from "../../../src/providers/codex/codex-embedded-browser.mjs";
import { launchEmbeddedChromium } from "../../../src/infrastructure/process/embedded-chromium.mjs";
import { chromiumAppSession } from "../../../src/infrastructure/process/open-chromium-app.mjs";
import { openChromiumPanel } from "../../../src/infrastructure/process/open-chromium-panel.mjs";
import { LOCAL_SESSION_COOKIE, localBrowserEntryProof } from "../../../src/infrastructure/network/loopback-web-access.mjs";

import { createBrowserMcpLocalEntry } from "../../../src/infrastructure/process/browser-mcp-local-entry.mjs";
import { MiniAppServer } from "../../../src/interfaces/web/mini-app-server.mjs";
import { snapshot } from "../../public/composer-production.fixture.mjs";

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

test("two managed Streams operate on the same user-opened app page without owning its lifetime", {
  skip: !useBrowser || (process.platform === "win32" && !process.env.AGENT_HUB_LAUNCHER),
}, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-chromium-app-"));
  let secret = "a".repeat(43);
  let sessions = 0;
  const server = createServer((request, response) => {
    const authenticated = request.headers.cookie?.includes(`qaSession=${secret[0]}`);
    if (request.url === "/health") {
      return response.writeHead(200, {
        "X-Agent-Hub-Entry-Proof": localBrowserEntryProof(secret, request.headers["x-agent-hub-entry-challenge"]),
      }).end();
    }
    if (request.url === "/api/local-session") {
      if (request.method === "HEAD") return response.writeHead(authenticated ? 204 : 401).end();
      if (request.headers.authorization !== `local ${secret}`) return response.writeHead(403).end();
      sessions += 1;
      return response.writeHead(200, { "Set-Cookie": `qaSession=${secret[0]}; HttpOnly; Path=/` }).end();
    }
    response.writeHead(200, { "Content-Type": "text/html" }).end(authenticated
      ? '<button onclick="this.textContent=\'Changed by the first Stream\'">Change</button>' : "<p>Pairing required</p>");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const external = createServer((_request, response) => response.end("External page")).listen(0, "127.0.0.1");
  await once(external, "listening");
  let page;
  const app = new CodexEmbeddedBrowser({
    dataDir, idleGraceMs: 20,
    launch: (directory, signal, options) => launchEmbeddedChromium(directory, signal, useBrowser, options),
    app: chromiumAppSession({ host: "127.0.0.1", port, readSecret: async () => secret, brand: async context => {
      [page] = context.pages();
    } }),
  });
  t.after(async () => {
    await app.stop();
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => external.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  const openCode = { ...beta, provider: "opencode" };
  assert.equal((await app.manage(openCode, { action: "connect" })).state, "idle");
  assert.equal((await app.openApp()).state, "ready");
  await page.goto(`http://127.0.0.1:${port}/dashboard`);
  const snapshot = resultText(await call(app, alpha, "browser_snapshot"));
  const ref = /button "Change" \[ref=([^\]]+)\]/u.exec(snapshot)?.[1];
  assert.ok(ref, snapshot);
  const clicked = await call(app, alpha, "browser_click", { target: ref, element: "Change" });
  assert.ok(!clicked.isError, resultText(clicked));
  assert.match(resultText(await call(app, openCode, "browser_snapshot")), /Changed by the first Stream/u);
  assert.equal((await app.manage(alpha, { action: "disconnect" })).state, "ready");
  assert.equal((await call(app, openCode, "browser_tabs", { action: "close", index: 0 })).isError, true);
  await delay(80);
  assert.equal((await app.manage(openCode, { action: "status" })).state, "ready");
  assert.equal((await app.openApp()).state, "ready");
  assert.equal(sessions, 1, "a valid session preserves the user's page without logging in again");
  assert.equal(await page.getByRole("button").textContent(), "Changed by the first Stream");
  secret = "b".repeat(43);
  await page.reload();
  assert.equal(await page.getByText("Pairing required").count(), 1);
  const reopened = await Promise.all([app.openApp(), app.openApp()]);
  assert.ok(reopened.every(result => result.state === "ready"));
  assert.equal(sessions, 2, "concurrent shortcut launches restore one invalid session");
  assert.equal(new URL(page.url()).pathname, "/dashboard");
  assert.equal(await page.getByRole("button").textContent(), "Change");
  const foreign = `http://127.0.0.1:${external.address().port}/outside`;
  const navigated = await call(app, openCode, "browser_navigate", { url: foreign });
  assert.ok(!navigated.isError, resultText(navigated));
  assert.equal(page.url(), foreign);
  assert.equal((await app.openApp()).state, "ready");
  assert.equal(page.url(), `http://127.0.0.1:${port}/`);
  assert.equal(sessions, 2, "returning to the local Hub does not replace the still-valid session");
  await page.close();
  assert.equal((await app.manage(openCode, { action: "status" })).state, "idle");
});

test("the independent management panel opens in Chromium app mode without a Ready Hub", {
  skip: !useBrowser || (process.platform === "win32" && !process.env.AGENT_HUB_LAUNCHER),
}, async t => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "hub-chromium-panel-"));
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    response.setHeader("Content-Type", "text/html");
    response.end("<title>Agent Hub Panel</title><h1>Local management panel</h1>");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(runtimeRoot, { recursive: true, force: true });
  });
  let branded = false;
  let page;
  let opened = false;
  await openChromiumPanel(runtimeRoot, {
    origin: `http://127.0.0.1:${server.address().port}`,
    launch: (directory, signal, _browserDirectory, options) => {
      assert.equal(options.app, true);
      assert.equal(options.mode, "headed");
      return launchEmbeddedChromium(directory, signal, useBrowser, options);
    },
    async brand(context, { panel }) {
      assert.equal(panel, true);
      [page] = context.pages();
      assert.equal(await page.title(), "Agent Hub Panel");
      assert.equal(await page.getByRole("heading").textContent(), "Local management panel");
      branded = true;
    },
    onReady() {
      assert.ok(branded, "window readiness follows the loaded and branded panel");
      opened = true;
      void page.close();
    },
  });
  assert.ok(opened);
  assert.ok(requests.includes("/"));
  assert.ok(!requests.includes("/api/local-session"));
});

async function browserFixture(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-browser-ownership-"));
  const context = new EventEmitter();
  const livePages = new Set();
  const openPlans = [];
  function publishPage({ opener = null, closeGate, published, openerGate } = {}) {
    const page = new EventEmitter();
    let address = "about:blank";
    Object.assign(page, {
      opener: async () => {
        await openerGate;
        return opener?.isClosed() ? null : opener;
      },
      isClosed: () => !livePages.has(page),
      url: () => address,
      goto: async url => { address = url; },
      close: async () => {
        page.emit("close-requested");
        await closeGate;
        page.finishClose();
      },
      finishClose: () => { if (livePages.delete(page)) page.emit("close"); },
    });
    livePages.add(page);
    context.emit("page", page);
    published?.resolve(page);
    return page;
  }
  Object.assign(context, {
    pages: () => [...livePages],
    newPage: async () => {
      const plan = openPlans.shift();
      const page = publishPage(plan);
      await plan?.returnGate;
      return page;
    },
    setDefaultTimeout() {},
    close: async () => {
      for (const page of context.pages()) page.finishClose();
      context.emit("close");
    },
  });
  const owner = new CodexEmbeddedBrowser({ dataDir, launch: async () => context, idleGraceMs: 250 });
  t.after(async () => {
    await owner.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  await owner.manage(alpha, { action: "connect" });
  await new Promise(setImmediate);
  await waitReady(owner);
  return { owner, context, openPlans, publishPage };
}

async function finishesWithGateHeld(pending) {
  const timeout = Symbol("pending");
  const controller = new AbortController();
  const result = await Promise.race([
    pending,
    delay(1000, timeout, { signal: controller.signal }),
  ]).finally(() => controller.abort());
  assert.notEqual(result, timeout, "operation waited for work outside its Stream");
  return result;
}

test("a popup registered after its opener closed is released without touching another Stream", async t => {
  const { owner, context, publishPage } = await browserFixture(t);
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
  const orphan = publishPage({ opener: parent });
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

test("close of an assigned tab completes while another Stream's newPage is pending", async t => {
  const { owner, openPlans } = await browserFixture(t);
  const ownPublished = Promise.withResolvers();
  const ownOpener = Promise.withResolvers();
  const ownReturned = Promise.withResolvers();
  const foreignPublished = Promise.withResolvers();
  const foreignReturned = Promise.withResolvers();
  openPlans.push(
    { published: ownPublished, openerGate: ownOpener.promise, returnGate: ownReturned.promise },
    { published: foreignPublished, returnGate: foreignReturned.promise },
  );
  const first = call(owner, alpha, "browser_tabs", { action: "new" });
  const own = await ownPublished.promise;
  const second = call(owner, beta, "browser_tabs", { action: "new" });
  const foreign = await foreignPublished.promise;
  try {
    ownOpener.resolve();
    await delay(0);
    ownReturned.resolve();
    assert.equal((await first).isError, undefined);
    const closed = await finishesWithGateHeld(call(owner, alpha, "browser_tabs", { action: "close" }));
    assert.equal(closed.isError, undefined);
    assert(own.isClosed());
    assert(!foreign.isClosed());
  } finally {
    ownOpener.resolve();
    ownReturned.resolve();
    foreignReturned.resolve();
    await Promise.all([first, second]);
  }
  const listed = await call(owner, alpha, "browser_tabs", { action: "list" });
  assert.match(resultText(listed), /0: about:blank/u);
  assert.match(resultText(await call(owner, alpha, "browser_tabs", { action: "close", index: 0 })), /only tabs it opened/u);
});

test("disconnect and idle retirement proceed with an orphan page close still pending", async t => {
  const { owner, context, publishPage } = await browserFixture(t);
  await call(owner, alpha, "browser_tabs", { action: "new" });
  const parent = context.pages()[0];
  await call(owner, beta, "browser_tabs", { action: "new" });
  const working = context.pages()[1];
  await owner.manage(alpha, { action: "disconnect" });
  const heldClose = Promise.withResolvers();
  const orphan = publishPage({ opener: parent, closeGate: heldClose.promise });
  try {
    await once(orphan, "close-requested", { signal: AbortSignal.timeout(1000) });
    assert(!working.isClosed());
    assert(!orphan.isClosed());
    const retired = once(context, "close", { signal: AbortSignal.timeout(2000) });
    const [disconnected] = await finishesWithGateHeld(Promise.all([
      owner.manage(beta, { action: "disconnect" }),
      retired,
    ]));
    assert(disconnected.disconnected);
    assert(working.isClosed());
    assert(orphan.isClosed());
    assert.equal((await owner.manage(beta, { action: "status" })).state, "idle");
  } finally {
    heldClose.resolve();
  }
});

test("joining the ready mode renews time for a first tab", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { owner } = await browserFixture(t);

  t.mock.timers.tick(240);
  assert.equal((await owner.manage(beta, { action: "connect" })).state, "ready");
  t.mock.timers.tick(20);
  await new Promise(setImmediate);
  const first = await call(owner, beta, "browser_tabs", { action: "new" });
  assert.equal(first.isError, undefined, resultText(first));
  assert.match(resultText(first), /\(current\) about:blank/u);
});

test("GitHub sign-in cancellation during Chromium startup never requests authorization", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-chromium-github-cancel-"));
  const starting = Promise.withResolvers();
  const user = new AbortController();
  let issued = false;
  const owner = new CodexEmbeddedBrowser({
    dataDir,
    async launch(_directory, signal) {
      starting.resolve();
      await delay(5000, undefined, { signal });
      assert.fail("Chromium startup was not cancelled");
    },
  });
  t.after(async () => {
    await owner.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  const signIn = owner.openGitHubSignIn(() => {
    issued = true;
    return "https://github.com/login/oauth/authorize";
  }, { signal: user.signal });
  await starting.promise;
  user.abort();
  await assert.rejects(signIn);
  assert.equal(issued, false);
  assert.equal((await owner.manage(alpha, { action: "status" })).state, "idle");
});

test("GitHub sign-in is private and its website session persists for two Stream connections", {
  skip: !useBrowser, timeout: 35_000,
}, async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-chromium-github-"));
  let context;
  let revoked = false;
  let identifiable = true;
  const launches = [];
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html");
    const login = !revoked && /\bfixture-session=([a-z-]+)\b/u.exec(request.headers.cookie ?? "")?.[1];
    if (request.url === "/settings/profile" && !login) {
      response.writeHead(302, { Location: "https://github.com/login" }).end();
    } else if (request.url === "/session") {
      response.setHeader("Set-Cookie", "fixture-session=owner; Path=/; HttpOnly; Max-Age=3600");
      response.end("<h1>Signed in</h1>");
    } else if (request.url === "/start") {
      response.end('<a href="/session">Sign in</a><a href="/confirm" target="_blank">Confirm</a>');
    } else if (request.url === "/settings/profile") {
      const actor = identifiable ? '<meta content="111" name="octolytics-actor-id">' : "";
      response.end(`<!doctype html><head><meta name="user-login" content="${login}">${actor}</head><h1>Signed in as ${login}</h1>`);
    } else response.end("<h1>Fixture</h1>");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const owner = new CodexEmbeddedBrowser({
    dataDir, idleGraceMs: 100,
    async launch(directory, signal, options) {
      launches.push(options.mode);
      // Real Chromium and cookies, with both logical modes hidden in the test.
      context = await launchEmbeddedChromium(directory, signal, useBrowser, { ...options, mode: "headless" });
      await context.route("https://github.com/login", route => route.fulfill({
        status: 302, headers: { location: origin + "/start" },
      }));
      const request = context.request;
      const get = request.get.bind(request);
      request.get = (url, opts) => {
        assert.equal(url, "https://github.com/settings/profile");
        return get(origin + "/settings/profile", opts);
      };
      return context;
    },
  });
  t.after(async () => {
    await owner.stop();
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  assert.deepEqual(await owner.inspectGitHubSession(), { status: "signed-out" });
  const prompt = await owner.openGitHubSignIn("https://github.com/login");
  const humanPage = context.pages()[0];
  const popup = await Promise.all([
    humanPage.waitForEvent("popup"), humanPage.getByRole("link", { name: "Confirm" }).click(),
  ]).then(([page]) => page);
  assert.equal(resultText(await call(owner, alpha, "browser_tabs", { action: "list" })), "No open tabs.");
  assert.equal((await call(owner, alpha, "browser_tabs", { action: "select", index: 0 })).isError, true);
  const workingTab = await call(owner, alpha, "browser_tabs", { action: "new", url: origin });
  assert.equal(workingTab.isError, undefined, resultText(workingTab));
  assert.equal((await owner.manage(beta, { action: "connect", mode: "headless" })).busy, true);
  await owner.manage(alpha, { action: "disconnect" });
  assert.equal(prompt.isOpen(), true);
  await humanPage.getByRole("link", { name: "Sign in" }).click();
  await humanPage.getByRole("heading", { name: "Signed in", exact: true }).waitFor();
  const retired = once(context, "close", { signal: AbortSignal.timeout(8000) });
  await prompt.close();
  assert.equal(popup.isClosed(), true);
  await retired;

  for (const stream of [alpha, beta]) {
    await owner.manage(stream, { action: "connect", mode: "headless" });
    await waitReady(owner);
    assert.deepEqual(await owner.inspectGitHubSession(), { status: "signed-in", login: "owner", accountId: 111 });
    const page = await call(owner, stream, "browser_navigate", { url: origin + "/settings/profile" });
    assert.equal(page.isError, undefined, resultText(page));
    assert.match(resultText(await call(owner, stream, "browser_snapshot", {})), /Signed in as owner/u);
    const closed = once(context, "close", { signal: AbortSignal.timeout(8000) });
    await owner.manage(stream, { action: "disconnect" });
    await closed;
  }
  identifiable = false;
  assert.deepEqual(await owner.inspectGitHubSession(), { status: "unavailable" });
  revoked = true;
  assert.deepEqual(await owner.inspectGitHubSession(), { status: "signed-out" });
  assert.deepEqual(launches, ["headless", "headed", "headless", "headless", "headless"]);
});

test("switches the shared profile only after its current working tabs close", {
  skip: useBrowser ? false : "set AGENT_HUB_TEST_CHROMIUM_CACHE to an isolated cache with the pinned Chromium",
  timeout: 65_000,
}, async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-browser-mode-"));
  const retained = [];
  const owner = new CodexEmbeddedBrowser({ dataDir, launch: async (directory, signal, { mode }) => {
    // The test changes the requested Hub mode against real Chromium. Use an
    // invisible test child for both launches; the installed Windows case tests
    // desktop availability separately.
    const context = await launchEmbeddedChromium(directory, signal, useBrowser);
    retained.push({ mode, context, browser: context.browser() });
    return context;
  } });
  t.after(async () => {
    await owner.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  await owner.manage(alpha, { action: "connect" });
  await waitReady(owner);
  assert.equal((await owner.manage(beta, { action: "connect" })).mode, "headless");
  assert.equal((await call(owner, beta, "browser_tabs", { action: "new" })).isError, undefined);
  const busy = await owner.manage(alpha, { action: "connect", mode: "headed" });
  assert.equal(busy.busy, true);
  assert.equal(busy.mode, "headless");
  assert.equal(busy.requestedMode, "headed");
  assert.equal(retained.length, 1);
  assert.equal(retained[0].context.pages().length, 1);

  await owner.manage(beta, { action: "disconnect" });
  const changing = await owner.manage(alpha, { action: "connect", mode: "headed" });
  assert.equal(changing.state, "starting");
  assert.equal(changing.mode, "headed");
  assert.equal((await owner.manage(beta, { action: "connect", mode: "headless" })).busy, true);
  await waitReady(owner);
  assert.equal(retained[0].browser.isConnected(), false);
  assert.equal((await owner.manage(beta, { action: "connect" })).mode, "headed");
  const firstTab = await call(owner, alpha, "browser_tabs", { action: "list" });
  assert.match(resultText(firstTab), /\(current\) about:blank/u);
  await retained[1].context.close();

  const restarted = await owner.manage(alpha, { action: "connect", mode: "headless" });
  assert.equal(restarted.state, "starting");
  await waitReady(owner);
  assert.equal(retained[1].browser.isConnected(), false);
  assert.equal((await owner.manage(beta, { action: "status" })).mode, "headless");
  assert.deepEqual(retained.map(child => child.mode), ["headless", "headed", "headless"]);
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
for (const mode of ["headless", "headed"]) {
  test(`Browser MCP enters its local Hub without pairing in ${mode} mode`, {
    skip: !useBrowser || (mode === "headed" && process.platform === "win32" && !process.env.AGENT_HUB_LAUNCHER),
    timeout: 45_000,
  }, async t => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-browser-local-entry-"));
    const secretFile = path.join(dataDir, "local-web.secret");
    let secret = "v".repeat(43);
    await writeFile(secretFile, secret);
    const fixture = snapshot();
    let snapshots = 0;
    let ready = true;
    const hub = new MiniAppServer({
      port: 0, host: "127.0.0.1", telegramRuntime: false,
      localAccessSecret: secret, localAccessSecretFile: secretFile,
      health: { snapshot: () => ({ live: true, ready, status: ready ? "ready" : "starting", capabilities: [] }) },
      journalDatabase: { subscribe: () => () => {} },
      controlHandler: async ({ action, params }) => {
        if (action === "snapshot") snapshots++;
        if (action === "runtime-health") return { live: true, ready: true, status: "ready" };
        if (action === "open-task") return { snapshot: fixture,
          history: { ...params, version: "empty", start: 0, end: 0, total: 0, items: [] } };
        return fixture;
      },
    });
    let neighbourGotAuthority = false;
    const neighbour = createServer((request, response) => {
      neighbourGotAuthority ||= Boolean(request.headers.authorization ||
        request.headers.cookie?.includes(LOCAL_SESSION_COOKIE + "="));
      response.end("Neighbouring service");
    }).listen(0, "127.0.0.1");
    const listening = once(neighbour, "listening");
    let context;
    let owner;
    t.after(async () => {
      await owner?.stop();
      neighbour.closeAllConnections();
      await new Promise(resolve => neighbour.close(resolve));
      await hub.close();
      await rm(dataDir, { recursive: true, force: true });
    });
    const { url, port } = await hub.start();
    await listening;
    const external = `http://127.0.0.1:${neighbour.address().port}/`;
    const entry = createBrowserMcpLocalEntry(chromiumAppSession({
      host: "127.0.0.1", port, readSecret: () => readFile(secretFile, "utf8"),
    }));
    owner = new CodexEmbeddedBrowser({
      dataDir, localEntry: entry,
      launch: async (directory, signal, options) => {
        context = await launchEmbeddedChromium(directory, signal, useBrowser, options);
        return context;
      },
    });
    await owner.manage(alpha, { action: "connect", mode });
    await waitReady(owner);

    const unmanaged = await context.browser().newContext();
    try {
      const plain = await unmanaged.newPage();
      await plain.goto(url);
      await plain.locator('html[data-browser-auth="required"]').waitFor({ timeout: 5000 });
    } finally { await unmanaged.close(); }
    assert.equal(snapshots, 0);

    const chatUrl = url + "#/chat/stream/stream-a";
    const newTab = await call(owner, alpha, "browser_tabs", { action: "new", url: chatUrl });
    assert.ok(!newTab.isError, resultText(newTab));
    const page = context.pages().find(candidate => candidate.url().startsWith(url));
    assert.ok(page);
    const agentHubChat = async () => {
      await page.locator('[data-stream-task-id="stream-a"]:visible').first().waitFor({ timeout: 5000 });
      await page.locator("[data-chat-pane]:visible").waitFor({ timeout: 5000 });
    };
    await agentHubChat();
    assert.ok(snapshots > 0);
    assert.equal((await context.cookies(url)).some(cookie => cookie.name === LOCAL_SESSION_COOKIE), false);

    const outside = await call(owner, alpha, "browser_navigate", { url: external });
    assert.ok(!outside.isError, resultText(outside));
    assert.equal(page.url(), external);
    assert.equal(neighbourGotAuthority, false);

    ready = false;
    const refused = await call(owner, alpha, "browser_navigate", { url: chatUrl });
    assert.equal(refused.isError, true);
    assert.equal(page.url(), external);
    ready = true;
    secret = "w".repeat(43);
    await writeFile(secretFile, secret);
    const returned = await call(owner, alpha, "browser_navigate", { url: chatUrl });
    assert.ok(!returned.isError, resultText(returned));
    await agentHubChat();
    assert.equal(new URL(page.url()).origin, new URL(url).origin);
    assert.equal((await context.cookies(url)).some(cookie => cookie.name === LOCAL_SESSION_COOKIE), false);
  });
}

test("Browser MCP preserves the old route and retries a refused local document", {
  skip: !useBrowser, timeout: 30_000,
}, async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-browser-local-retry-"));
  const sessionCookie = LOCAL_SESSION_COOKIE + "=fixture";
  let documentRequests = 0;
  let unavailable = false;
  const server = createServer((request, response) => {
    if (request.url !== "/") {
      response.writeHead(404).end();
      return;
    }
    documentRequests++;
    const localSession = request.headers.cookie === sessionCookie;
    response.writeHead(unavailable ? 503 : 200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(localSession ? "<h1>Hub chat</h1>" : '<h1>Trust this browser</h1><input aria-label="Draft">');
  }).listen(0, "127.0.0.1");
  let owner;
  t.after(async () => {
    await owner?.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  let context;
  owner = new CodexEmbeddedBrowser({
    dataDir, localEntry: createBrowserMcpLocalEntry({ origin, agentSession: async () => sessionCookie }),
    launch: async (directory, signal, options) => {
      context = await launchEmbeddedChromium(directory, signal, useBrowser, options);
      return context;
    },
  });
  await owner.manage(alpha, { action: "connect", mode: "headless" });
  await waitReady(owner);
  const tab = await call(owner, alpha, "browser_tabs", { action: "new" });
  assert.ok(!tab.isError, resultText(tab));
  const [page] = context.pages();
  const oldUrl = origin + "/#/old";
  const chatUrl = origin + "/#/chat/stream/stream-a";
  await page.goto(oldUrl);
  const heading = page.getByRole("heading");
  assert.equal(await heading.textContent(), "Trust this browser");
  await page.getByRole("textbox", { name: "Draft" }).fill("Existing draft");

  unavailable = true;
  const refused = await call(owner, alpha, "browser_navigate", { url: chatUrl });
  assert.equal(refused.isError, true);
  assert.equal(page.url(), oldUrl);
  assert.equal(await heading.textContent(), "Trust this browser");
  assert.equal(await page.getByRole("textbox", { name: "Draft" }).inputValue(), "Existing draft");

  const beforeRetry = documentRequests;
  unavailable = false;
  const retried = await call(owner, alpha, "browser_navigate", { url: chatUrl });
  assert.ok(!retried.isError, resultText(retried));
  assert.ok(documentRequests > beforeRetry);
  assert.equal(page.url(), chatUrl);
  assert.equal(await heading.textContent(), "Hub chat");
});
