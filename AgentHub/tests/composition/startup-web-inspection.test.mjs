import { launchTestChromium } from "../../src/infrastructure/process/test-chromium.mjs";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { chromium } from "playwright";
import { MiniAppServer } from "../../src/interfaces/web/mini-app-server.mjs";
import { SharedSqliteRecoveryCoordinator } from "../../src/infrastructure/persistence/shared-sqlite-recovery.mjs";
import { localBrowserEntryProof } from "../../src/infrastructure/network/loopback-web-access.mjs";
import { createRuntimeHealth } from "../../src/application/runtime-health.mjs";
import { createLocalWebviewSession } from "../../src/interfaces/web/local-webview-session.mjs";
import { importCompositionWithPorts } from "../helpers/composition-ports.fixture.mjs";
import * as startupTrace from "../../src/composition/command-trace-composition.mjs";

import { seedSqliteRecoveryIntent } from "../helpers/sqlite-recovery-intent.fixture.mjs";

test("actual infrastructure serves the existing web shell while its database copy is held", async (t) => {
  const oldRelease = process.env.AGENT_HUB_RELEASE_ID;
  process.env.AGENT_HUB_RELEASE_ID = "isolated-hub297-startup-web";
  t.after(() => {
    if (oldRelease === undefined) delete process.env.AGENT_HUB_RELEASE_ID;
    else process.env.AGENT_HUB_RELEASE_ID = oldRelease;
  });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hub-startup-web-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const databaseFile = path.join(root, "journal.sqlite");
  const sourceRoot = new URL("../../", import.meta.url);
  const releaseRoot = path.join(root, "releases", "fixture");
  await fs.mkdir(path.join(releaseRoot, "assets"), { recursive: true });
  await fs.cp(new URL("assets/web-app/", sourceRoot), path.join(releaseRoot, "assets", "web-app"), { recursive: true });
  await fs.copyFile(new URL("work-log.css", sourceRoot), path.join(releaseRoot, "work-log.css"));
  await fs.writeFile(path.join(root, "current.json"), JSON.stringify({ current: "fixture" }));
  const db = new DatabaseSync(databaseFile);
  db.exec("CREATE TABLE sample(id INTEGER PRIMARY KEY); INSERT INTO sample VALUES(1)");
  db.close();
  await seedSqliteRecoveryIntent(databaseFile);
  const original = await fs.readFile(databaseFile);
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const copyStarted = new Promise(resolve => { entered = resolve; });
  const sentinel = new Error("owned post-inspection boundary");
  let listener, address;
  let boundAtMs;
  let browser;
  const logs = [];
  class ObservedServer extends MiniAppServer {
    async start() {
      const result = await super.start();
      listener = this; address = result;
      boundAtMs = performance.now();
      return result;
    }
  }
  class HeldInspection extends SharedSqliteRecoveryCoordinator {
    constructor(options) {
      super({ ...options, fileSystem: { ...fs, copyFile: async (source, destination) => {
        if (source === databaseFile) { entered(); await gate; }
        return fs.copyFile(source, destination);
      } } });
    }
  }
  const { createHubInfrastructure } = await importCompositionWithPorts(
    new URL("../../src/composition/infrastructure-composition.mjs", import.meta.url), {
      "../infrastructure/persistence/rotating-log.mjs": { installRotatingConsole() {} },
      "./command-trace-composition.mjs": { ...startupTrace,
        measureStartupBeforeTrace: (stage, operation, options) => startupTrace.measureStartupBeforeTrace(
          stage, operation, { ...options, logger: { info: (_prefix, body) => logs.push(JSON.parse(body)) } }),
      },
      "../infrastructure/diagnostics/sentry-diagnostics.mjs": { sentryDiagnostics: {
        configure() {}, captureException() {},
      } },
      "../infrastructure/persistence/shared-sqlite-recovery.mjs": { SharedSqliteRecoveryCoordinator: HeldInspection },
      "../interfaces/web/mini-app-server.mjs": { MiniAppServer: ObservedServer },
      "../infrastructure/persistence/trusted-device-store.mjs": { TrustedDeviceStore: class {
        async load() { throw sentinel; }
      } },
    });
  const initializationStarted = performance.now();
  const initialization = createHubInfrastructure({
    config: { dataDir: root, projectRoot: root, diagnostics: { sentry: {} },
      components: {}, miniApp: { enabled: true, host: "127.0.0.1", port: 0,
        quickTunnel: { enabled: false } }, projects: [] },
    agentHubRoot: path.join(root, "source"), runtimeCommandRoot: root,
    journalDatabaseFile: databaseFile, instanceLockFile: path.join(root, "instance.lock"),
    localWebSecret: "s".repeat(43),
  });
  // Join any eventual failure immediately, including a causal parent negative.
  const settled = initialization.then(value => ({ value }), error => ({ error }));
  try {
    await Promise.race([copyStarted, settled.then(result => { throw result.error ?? new Error("copy never entered"); })]);
    assert.ok(address?.url, "the startup web listener must already be bound before SQLite inspection");
    const first = address.url;
    const healthStarted = performance.now();
    const health = await (await fetch(first + "health")).json();
    const healthResponseMs = performance.now() - healthStarted;
    assert.equal(health.ready, false);
    assert.equal(health.startup.operations.find(x => x.id === "database").state, "running");
    assert.equal((await fetch(first)).status, 200);
    assert.equal((await fetch(first + "app.js")).status, 200);
    assert.equal((await fetch(first + "api/snapshot")).status, 503);
    assert.equal((await fetch(first + "api/control", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: "{}" })).status, 503);
    assert.equal((await fetch(first + "events")).status, 503);
    browser = await launchTestChromium(chromium, { headless: true });
    const page = await browser.newPage();
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      return url.hostname === "127.0.0.1" && url.pathname !== "/health" ? route.continue() : route.abort();
    });
    const navigationStarted = performance.now();
    await page.goto(first, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const screen = document.querySelector(".hub-startup-screen");
      return screen && getComputedStyle(screen).display !== "none"
        && screen.textContent.includes("Подготовка данных");
    });
    const startupScreenMs = performance.now() - navigationStarted;
    const renderedStart = await page.locator('meta[name="agent-hub-startup"]').getAttribute("content");
    assert.equal(JSON.parse(decodeURIComponent(renderedStart)).startup.startedAtMs, health.startup.startedAtMs);
    assert.equal((await (await fetch(first + "health")).json()).ready, false);
    await browser.close(); browser = null;
    release();
    assert.equal((await settled).error, sentinel);
    t.diagnostic(JSON.stringify({
      operationSpanId: logs.find(x => x.stage === "sqlite-recovery").operationSpanId,
      listenerFromInitializationMs: boundAtMs - initializationStarted,
      healthResponseMs, startupScreenFromNavigationMs: startupScreenMs,
      readyWhileCopyHeld: false,
      query: logs.find(x => x.phase === "inspection-query" && x.outcome === "succeeded"),
      qualification: "isolated actual composition; copy deliberately held; not production timing",
    }));
    assert.equal(listener.address(), null, "failed startup joins its listener before releasing the instance");
    await assert.rejects(fetch(first + "health"));
    assert.deepEqual(await fs.readFile(databaseFile), original);
  } finally {
    await browser?.close();
    release();
    await settled;
    await listener?.close();
  }
});

test("the same listener activates guarded runtime routes only at ordinary start", async (t) => {
  const health = createRuntimeHealth();
  health.begin({ operations: [{ id: "database", label: "Database" }] });
  health.startOperation("database");
  const secret = "x".repeat(43);
  let calls = 0, subscriptions = 0;
  const journal = { subscribe() { subscriptions += 1; return () => {}; } };
  const server = new MiniAppServer({ host: "127.0.0.1", port: 0, startupOnly: true,
    health, localAccessSecret: secret, telegramRuntime: false });
  t.after(() => server.close());
  const address = await server.start();
  const challenge = "a".repeat(32);
  const probe = (extra = {}) => fetch(address.url + "health", {
    method: "HEAD", headers: { "X-Agent-Hub-Entry-Challenge": challenge, ...extra },
  });
  const early = await probe();
  const instance = early.headers.get("X-Agent-Hub-Entry-Instance");
  assert.ok(instance);
  assert.equal(early.headers.get("X-Agent-Hub-Starting-Proof"), localBrowserEntryProof(secret, challenge, { startingInstance: instance }));
  assert.equal(early.headers.get("X-Agent-Hub-Entry-Proof"), null);
  assert.equal((await probe({ "X-Forwarded-For": "127.0.0.1" })).headers.get("X-Agent-Hub-Starting-Proof"), null);
  const url = address.url + "api/control";
  const headers = { "Content-Type": "application/json",
    Authorization: `webview ${createLocalWebviewSession(secret).token}` };
  const command = { action: "fixture-command", params: {}, commandId: "one-original" };
  const send = (requestHeaders = headers) =>
    fetch(url, { method: "POST", headers: requestHeaders, body: JSON.stringify(command) });
  const sessionUrl = address.url + "api/local-session";
  const session = (extra = {}) => fetch(sessionUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `local ${secret}`, ...extra },
    body: "{}",
  });
  assert.equal((await session({ "X-Agent-Hub-Starting-Instance": "previous-listener" })).status, 409);
  const startupSession = await session({ "X-Agent-Hub-Starting-Instance": instance });
  assert.equal(startupSession.status, 200);
  const [startupCookie, clearedLocal] = startupSession.headers.getSetCookie();
  assert.match(startupCookie, /^agent_hub_startup=1; .*HttpOnly/u);
  assert.match(clearedLocal, /^agent_hub_local=; Max-Age=0;/u);
  const view = { Cookie: startupCookie.split(";", 1)[0] };
  const viewCheck = await fetch(sessionUrl, { method: "HEAD", headers: view });
  assert.equal(viewCheck.status, 200);
  assert.equal(viewCheck.headers.get("X-Agent-Hub-Startup-View"), "1");
  assert.equal((await send()).status, 503);
  assert.throws(() => server.configureRuntime({ host: "0.0.0.0", port: 0, journalDatabase: journal }),
    /listener identity changed/);
  server.configureRuntime({ host: "127.0.0.1", port: 0, health, journalDatabase: journal,
    localAccessSecret: secret, telegramRuntime: false,
    controlHandler: async () => { calls += 1; return { ok: true }; } });
  assert.equal((await send()).status, 503);
  assert.equal(calls, 0);
  assert.equal(subscriptions, 0);
  assert.deepEqual(await server.start(), address);
  assert.equal(subscriptions, 1);
  assert.equal((await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(command) })).status, 401);
  assert.equal((await send()).status, 200);
  assert.equal((await send({ ...headers, ...view })).status, 503,
    "the startup window cannot use business routes even with existing ordinary proof");
  assert.equal((await fetch(address.url, { headers: view })).status, 200);
  const premature = await session({ ...view, "X-Agent-Hub-Ready-Instance": instance });
  assert.equal(premature.status, 503);
  assert.deepEqual(premature.headers.getSetCookie(), []);
  assert.equal(calls, 1);
  assert.equal((await (await fetch(address.url + "health")).json()).ready, false);
  assert.equal((await probe()).headers.get("X-Agent-Hub-Starting-Proof"), localBrowserEntryProof(secret, challenge, { startingInstance: instance }));
  health.completeOperation("database");
  health.complete();
  const ready = await probe();
  assert.equal(ready.headers.get("X-Agent-Hub-Entry-Instance"), instance);
  assert.equal(ready.headers.get("X-Agent-Hub-Entry-Proof"), localBrowserEntryProof(secret, challenge));
  assert.equal(ready.headers.get("X-Agent-Hub-Starting-Proof"), null);
  const healthWith = async (requestHeaders) =>
    (await (await fetch(address.url + "health", { headers: requestHeaders })).json()).ready;
  assert.equal(await healthWith(view), false, "the seen screen stays blocked until session promotion");
  assert.equal(await healthWith({}), true);
  assert.equal((await send({ ...headers, ...view })).status, 503);
  assert.equal((await session({ ...view, "X-Agent-Hub-Ready-Instance": "previous-listener" })).status, 409);
  const promoted = await session({ ...view, "X-Agent-Hub-Ready-Instance": instance });
  assert.equal(promoted.status, 200);
  const [localCookie, clearedStartup] = promoted.headers.getSetCookie();
  assert.match(localCookie, /^agent_hub_local=[^;]+;/u);
  assert.match(clearedStartup, /^agent_hub_startup=; Max-Age=0;/u);
  const working = { Cookie: localCookie.split(";", 1)[0] };
  assert.equal((await fetch(sessionUrl, { method: "HEAD", headers: working })).status, 204);
  assert.equal(await healthWith(working), true);
  assert.equal((await send({ "Content-Type": "application/json", ...working })).status, 200);
  assert.equal(calls, 2);
  assert.throws(() => server.configureRuntime({ journalDatabase: journal }), /already configured/);
});

test("ordinary start activates guarded routes after an early occupied-port refusal", async (t) => {
  const blocker = createServer();
  blocker.listen(0, "127.0.0.1");
  await once(blocker, "listening");
  const port = blocker.address().port;
  const health = createRuntimeHealth();
  health.begin({ operations: [{ id: "database", label: "Database" }] });
  health.startOperation("database");
  const secret = "r".repeat(43);
  let calls = 0, subscriptions = 0, unsubscribes = 0;
  const server = new MiniAppServer({ host: "127.0.0.1", port, startupOnly: true,
    health, localAccessSecret: secret, telegramRuntime: false });
  t.after(async () => {
    await server.close();
    if (blocker.listening) await new Promise((resolve, reject) =>
      blocker.close(error => error ? reject(error) : resolve()));
  });
  await assert.rejects(server.start(), error => error.code === "EADDRINUSE");
  assert.equal(server.address(), null);
  assert.equal(subscriptions, 0);
  await new Promise((resolve, reject) => blocker.close(error => error ? reject(error) : resolve()));
  server.configureRuntime({ host: "127.0.0.1", port, health,
    journalDatabase: { subscribe() { subscriptions += 1; return () => { unsubscribes += 1; }; } },
    localAccessSecret: secret, telegramRuntime: false,
    controlHandler: async () => { calls += 1; return { ok: true }; } });
  health.completeOperation("database");
  health.complete();
  const address = await server.start();
  assert.equal(address.port, port);
  assert.equal(subscriptions, 1);
  assert.equal((await (await fetch(address.url + "health")).json()).ready, true);
  const headers = { "Content-Type": "application/json",
    Authorization: `webview ${createLocalWebviewSession(secret).token}` };
  const body = JSON.stringify({ action: "fixture-command", params: {}, commandId: "occupied-port-original" });
  const response = await fetch(address.url + "api/control", { method: "POST", headers, body });
  await response.json();
  assert.equal(response.status, 200,
    "ordinary successful start must activate configured guarded routes after early bind failure");
  assert.equal(calls, 1);
  assert.equal((await fetch(address.url + "api/control", { method: "POST",
    headers: { "Content-Type": "application/json" }, body })).status, 401);
  assert.deepEqual(await server.start(), address);
  assert.equal(subscriptions, 1, "repeat start must not add another runtime subscription");
  await server.close();
  assert.equal(unsubscribes, 1);
  assert.equal(server.address(), null);
});

test("a failed listener drain joins its sibling and cannot release the instance owner", async () => {
  const databaseFailure = Object.assign(new Error("inspection unavailable"), { code: "EIO" });
  const closeFailure = new Error("listener drain unknown");
  let released = false;
  const closed = [];
  const { createHubInfrastructure } = await importCompositionWithPorts(
    new URL("../../src/composition/infrastructure-composition.mjs", import.meta.url), {
      "node:fs/promises": { access: async () => {}, mkdir: async () => {}, readFile: fs.readFile },
      "../infrastructure/persistence/rotating-log.mjs": { installRotatingConsole() {} },
      "../infrastructure/diagnostics/sentry-diagnostics.mjs": { sentryDiagnostics: {
        configure() {}, captureException() {},
      } },
      "./command-trace-composition.mjs": { ...startupTrace,
        measureStartupBeforeTrace: (stage, operation, options) => startupTrace.measureStartupBeforeTrace(
          stage, operation, { ...options, logger: { info() {} } }),
      },
      "../infrastructure/process/instance-lock.mjs": { SingleInstanceGuard: class {
        instanceToken = "fixture";
        async acquire() {}
        async release() { released = true; }
      } },
      "../infrastructure/persistence/shared-sqlite-recovery.mjs": { SharedSqliteRecoveryCoordinator: class {
        async prepare() { throw databaseFailure; }
      } },
      "../interfaces/web/mini-app-server.mjs": { MiniAppServer: class {
        constructor(options) { this.public = options.requireTelegramAuth === true; }
        async start() {}
        async close() { closed.push(this.public); if (!this.public) throw closeFailure; }
      } },
    });
  await assert.rejects(createHubInfrastructure({
    config: { dataDir: "owned-fixture", projectRoot: "owned-fixture", diagnostics: { sentry: {} },
      components: {}, miniApp: { enabled: true, host: "127.0.0.1", port: 0,
        quickTunnel: { enabled: true, publicPort: 0 } }, projects: [] },
    agentHubRoot: "owned-fixture", runtimeCommandRoot: "owned-fixture",
    journalDatabaseFile: "owned-fixture/journal.sqlite", instanceLockFile: "owned-fixture/instance.lock",
  }), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, databaseFailure);
    assert.deepEqual(error.errors, [databaseFailure, closeFailure]);
    return true;
  });
  assert.deepEqual(closed.sort(), [false, true]);
  assert.equal(released, false);
});
