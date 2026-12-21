import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createDesktopApplicationRouter } from "../../../src/interfaces/desktop/desktop-application-router.mjs";
import { ServerControlController } from "../../../src/interfaces/web/server-control-controller.mjs";
import { MiniAppServer } from "../../../src/interfaces/web/mini-app-server.mjs";
import { GitHubAccountService } from "../../../src/application/github-account-service.mjs";
import { GitHubAccountVault } from "../../../src/infrastructure/filesystem/github-account-vault.mjs";
import { GitHubBrowserAuthorization } from "../../../src/infrastructure/network/github-browser-authorization.mjs";
import { createRuntimeRestartComposition } from "../../../src/composition/runtime-restart-composition.mjs";

test("authenticated Hub HTTP connects/disconnects shared account without secret receipts or command dispatch", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-github-control-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const token = "github_pat_SYNTHETIC_CONTROL_VALUE_123456";
  const opened = [];
  let observed = { status: "signed-out" };
  let closes = 0;
  let browserReady = Promise.withResolvers();
  let issuedGrants = 0;
  const lateNavigation = Promise.withResolvers();
  const finishNavigation = Promise.withResolvers();
  let holdNavigation = false;
  const browser = {
    inspectGitHubSession: async () => observed,
    openGitHubSignIn: async (url, { signal } = {}) => {
      if (typeof url === "function") {
        await browserReady.promise;
        signal.throwIfAborted();
        url = await url();
      }
      opened.push(url);
      if (holdNavigation) {
        lateNavigation.resolve();
        await finishNavigation.promise;
      }
      let open = true;
      return { isOpen: () => open, close: async () => { if (open) ++closes; open = false; } };
    },
  };
  let verifier;
  let now = Date.now();
  const fetchImpl = async (url, options) => {
    if (url.endsWith("/github/start")) {
      ++issuedGrants;
      return Response.json({ state: "s".repeat(43) });
    }
    if (url.endsWith("/github/poll")) {
      verifier = JSON.parse(options.body).verifier;
      return Response.json({ status: "authorized", token, expiresAt: null });
    }
    return url.endsWith("/user") ? Response.json({ id: 111, login: "hub-account", name: "Hub Account" }) : new Response("", { status: 403 });
  };
  const vault = new GitHubAccountVault({ directory, crypt: async bytes => Buffer.from(bytes).reverse(), protect: async () => {} });
  const service = await new GitHubAccountService({ directory, vault, browser,
    fetchImpl, now: () => now, authorization: new GitHubBrowserAuthorization({ fetchImpl, now: () => now }),
  }).initialize();
  t.after(() => service.dispose());
  const controller = new ServerControlController({ config: { projectRoot: directory, components: {}, miniApp: {} },
    desktopSnapshot: async () => ({}), spawnCapture: async () => ({}), preTurnInstructions: {},
    readAutostart: async () => ({}), githubAccount: service });
  const handlers = new Proxy({ connectGitHub: params => controller.connectGitHub(params),
    pollGitHubLogin: params => controller.pollGitHubLogin(params), cancelGitHubLogin: params => controller.cancelGitHubLogin(params),
    disconnectGitHub: () => controller.disconnectGitHub(), snapshot: () => controller.snapshot(),
    githubBrowserSession: params => controller.githubBrowserSession(params) },
  { get: (target, name) => target[name] ?? (async () => ({})) });
  const dispatches = [], traces = [];
  const receiptFile = path.join(directory, "control-receipts.json");
  const router = createDesktopApplicationRouter({ handlers, receiptFile,
    commands: { dispatch: async (...args) => { dispatches.push(args); }, settingTarget: () => ({}) },
    commandTrace: { recordBestEffort: value => traces.push(value) } });
  const server = new MiniAppServer({
    port: 0,
    localAccessSecret: "l".repeat(43),
    journalDatabase: { subscribe: () => () => {} },
    deviceStore: { resolveSession: async token => {
      if (token !== "fixture-device-session") throw new Error("Unknown device session");
      return { id: "fixture-user", deviceId: "fixture-device" };
    } },
    controlHandler: router.handleDesktopControl,
  });
  const { url } = await server.start();
  t.after(() => server.close());
  const submit = async (action, params = {}, headers = {}) => fetch(new URL("api/control", url), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ action, params, commandId: "github-connect" }),
  });
  const device = { Authorization: "device fixture-device-session" };
  const forwardedDevice = { ...device, "X-Forwarded-For": "203.0.113.5", "X-Forwarded-Proto": "https" };
  assert.equal((await fetch(new URL("api/local-session", url), { method: "HEAD", headers: device })).status, 401);
  assert.equal((await submit("connect-github-account")).status, 401);
  assert.equal((await submit("connect-github-account", {}, { Authorization: "device invalid-session" })).status, 403);
  const localStart = await submit("connect-github-account", {}, device);
  assert.equal(localStart.status, 200);
  const { result: localAttempt } = await localStart.json();
  assert.equal(localAttempt.login.status, "preparing");
  assert.equal(localAttempt.login.authorizationUrl, undefined);
  assert.equal(issuedGrants, 0);
  assert.equal((await submit("cancel-github-account-login", { attemptId: localAttempt.login.attemptId }, device)).status, 200);
  browserReady.resolve();
  browserReady = Promise.withResolvers();
  const remoteStart = await submit("connect-github-account", {}, forwardedDevice);
  assert.equal(remoteStart.status, 200);
  const { result: started } = await remoteStart.json();
  assert.equal(started.login.status, "preparing");
  const pollParams = { attemptId: started.login.attemptId };
  assert.equal((await submit("poll-github-account-login", pollParams)).status, 401);
  assert.equal((await submit("cancel-github-account-login", pollParams)).status, 401);
  now += 301_000;
  assert.equal(issuedGrants, 0);
  browserReady.resolve();
  let prepared;
  for (let retry = 0; retry < 20 && !prepared?.login.authorizationUrl; retry++) {
    const reply = await submit("poll-github-account-login", pollParams, forwardedDevice);
    assert.equal(reply.status, 200);
    prepared = (await reply.json()).result;
    if (prepared.login.status === "preparing") await delay(10);
  }
  assert.equal(issuedGrants, 1);
  assert.equal(prepared.login.managed, true);
  assert.equal(prepared.login.expiresAt, now + 300_000);
  assert.equal(opened[0], prepared.login.authorizationUrl);
  assert.equal(new URL(prepared.login.authorizationUrl).pathname, "/login/oauth/authorize");
  observed = { status: "signed-in", login: "renamed-account", accountId: 111 };
  now += 5000;
  const poll = await submit("poll-github-account-login", pollParams, forwardedDevice);
  assert.equal(poll.status, 200);
  const { result: response } = await poll.json();
  assert.equal(response.githubAccount.status, "connected");
  assert.deepEqual(response.browserSession, { status: "matched", login: "renamed-account" });
  assert.equal(closes, 1);
  assert.equal((await submit("github-browser-session", { open: true })).status, 401);
  const checkSession = async open => {
    const reply = await submit("github-browser-session", { open }, forwardedDevice);
    assert.equal(reply.status, 200);
    return (await reply.json()).result.browserSession;
  };
  assert.deepEqual(await checkSession(true), { status: "matched", login: "renamed-account" });
  assert.equal(opened.length, 1, "a matching web session does not prompt again");
  const connection = (await vault.read()).id;
  observed = { status: "signed-in", login: "hub-account" };
  assert.deepEqual(await checkSession(false), { status: "unavailable" });
  observed = { status: "signed-in", login: "hub-account", accountId: 222 };
  assert.deepEqual(await checkSession(false), { status: "mismatch", login: "hub-account" });
  assert.deepEqual(await checkSession(true), { status: "mismatch", login: "hub-account", open: true });
  assert.equal(opened.at(-1), "https://github.com/");
  observed = { status: "signed-in", login: "hub-account", accountId: 111 };
  assert.deepEqual(await checkSession(false), { status: "matched", login: "hub-account" });
  observed = { status: "signed-out" };
  assert.deepEqual(await checkSession(true), { status: "signed-out", open: true });
  assert.equal(opened.at(-1), "https://github.com/login");
  assert.equal((await vault.read()).id, connection);
  assert.equal((await service.request("/user")).ok, true);
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(JSON.stringify(started).includes(verifier), false);
  assert.equal(JSON.stringify(response).includes(token), false);
  assert.equal(JSON.stringify(await controller.snapshot()).includes(token), false);
  assert.equal(JSON.stringify(traces).includes(token), false);
  assert.deepEqual(dispatches, []);
  const receipts = await readFile(receiptFile, "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; });
  assert.equal(receipts.includes(token), false);
  assert.equal(receipts.includes("github-connect"), false);
  assert.equal((await submit("disconnect-github-account")).status, 401);
  const disconnect = await submit("disconnect-github-account", {}, forwardedDevice);
  assert.equal(disconnect.status, 200);
  const { result: disconnected } = await disconnect.json();
  assert.equal(disconnected.githubAccount.status, "disconnected");
  assert.equal(closes, 3);

  holdNavigation = true;
  const late = await service.startLogin();
  assert.equal(late.login.status, "preparing");
  await lateNavigation.promise;
  now += 301_000;
  finishNavigation.resolve();
  await assert.rejects(async () => {
    for (let retry = 0; retry < 20; retry++) {
      const state = await service.pollLogin(late.login.attemptId);
      assert.equal(state.login.status, "preparing");
      await delay(10);
    }
  }, /Время входа в GitHub истекло/u);
  assert.equal(closes, 4);
});

test("actual runtime resource phases fence and join account writes, recover admission, then dispose", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-github-drain-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const vault = new GitHubAccountVault({ directory, crypt: async bytes => Buffer.from(bytes).reverse(), protect: async () => {} });
  const service = await new GitHubAccountService({ directory, vault, fetchImpl: async url => {
    if (url.endsWith("/user")) { await held; return Response.json({ id: 34, login: "drain-account" }); }
    return new Response("", { status: 403 });
  } }).initialize();
  const noop = async () => {}, store = { close: noop };
  const { runtimeResources } = createRuntimeRestartComposition({ githubAccount: service,
    getRestartRequest: () => null, updateOffset: () => 0, hasBlockingWork: () => false,
    setWaiting: noop, updateRestartMessage: noop, saveState: noop, beginStopping: () => true, stopRuntimeTimers() {},
    runtimeStateCoordinator: { flush: noop }, telegramDeliveryService: { waitForBindingWrites: noop },
    mediaController: { waitForWrites: noop }, taskSyncStore: { save: noop, close: noop },
    deliveryOutbox: { waitForIdle: noop }, backgroundJobStore: { waitForWrites: noop }, failedUpdateStore: { waitForWrites: noop },
    workLogUsageStore: store, rateLimitHistoryStore: store, workspaceCatalogStore: store,
    taskReadStateStore: store, runtimeStateStore: store });
  const pending = service.connect("github_pat_SYNTHETIC_DRAIN_VALUE_12345");
  assert.equal((await runtimeResources.quiesce()).ok, true);
  await assert.rejects(service.disconnect(), /остановки/u);
  let joined = false;
  const drain = runtimeResources.drain().then(value => { joined = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(joined, false);
  release();
  await pending;
  assert.equal((await drain).ok, true);
  assert.equal((await runtimeResources.recover()).ok, true);
  await service.disconnect();
  assert.equal((await runtimeResources.finalize()).ok, true);
  service.resume();
  await assert.rejects(service.connect("github_pat_SYNTHETIC_DRAIN_VALUE_12345"), /остановки/u);
});
