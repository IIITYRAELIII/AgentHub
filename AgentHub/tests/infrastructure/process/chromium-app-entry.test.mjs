import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { localBrowserEntryProof } from "../../../src/infrastructure/network/loopback-web-access.mjs";
import { chromiumAppSession } from "../../../src/infrastructure/process/open-chromium-app.mjs";

test("the Chromium entry identifies Ready listener changes and uses one secret for proof and login", async t => {
  const secret = "a".repeat(43);
  const displaced = "b".repeat(43);
  let ready = false;
  let instance = "first";
  const methods = [];
  const server = createServer((request, response) => {
    methods.push(request.method);
    const proof = ready && localBrowserEntryProof(secret, request.headers["x-agent-hub-entry-challenge"]);
    response.writeHead(200, proof
      ? { "X-Agent-Hub-Entry-Proof": proof, "X-Agent-Hub-Entry-Instance": instance } : {});
    response.end();
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  let reads = 0;
  let rotateDuringLogin = false;
  const entry = chromiumAppSession({
    host: "127.0.0.1", port: server.address().port,
    readSecret: () => (reads++ && rotateDuringLogin ? displaced : secret),
  });

  assert.equal(await entry.readyInstance(), null);
  ready = true;
  assert.equal(await entry.readyInstance(), "first");
  instance = "replacement";
  assert.equal(await entry.readyInstance(), "replacement");

  reads = 0;
  rotateDuringLogin = true;
  const target = entry.origin + "/#/chat/fake";
  let address = entry.origin + "/#/chat/previous";
  let reloaded = false;
  const session = new EventEmitter();
  Object.assign(session, {
    async send(method) {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
    },
    async detach() {},
  });
  await entry.enter({
    async newCDPSession() { return session; },
    request: { post: async (_url, { headers }) => {
      assert.equal(headers.Authorization, "local " + secret);
      return { ok: () => true, dispose: async () => {} };
    } },
  }, {
    goto: async url => {
      assert.equal(url, target);
      address = url;
      return null;
    },
    reload: async ({ waitUntil }) => {
      assert.equal(address, target);
      assert.equal(waitUntil, "domcontentloaded");
      reloaded = true;
      return { ok: () => true };
    },
    url: () => address,
  }, target);
  assert.equal(reloaded, true);
  assert.equal(reads, 1);
  assert.deepEqual(methods, ["HEAD", "HEAD", "HEAD", "HEAD"]);
});

test("a failed document navigation aborts before replacing the current chat", async t => {
  const secret = "a".repeat(43);
  const server = createServer((request, response) => {
    const proof = localBrowserEntryProof(secret, request.headers["x-agent-hub-entry-challenge"]);
    response.writeHead(200, {
      "X-Agent-Hub-Entry-Proof": proof,
      "X-Agent-Hub-Entry-Instance": "instance",
    }).end();
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const entry = chromiumAppSession({ host: "127.0.0.1", port: server.address().port, readSecret: () => secret });
  const url = entry.origin + "/#/chat/fake";
  const session = new EventEmitter();
  const aborted = [];
  const continued = [];
  const requested = [];
  const rejected = Promise.withResolvers();
  let detached = false;
  Object.assign(session, {
    async send(method, params) {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Fetch.failRequest") {
        aborted.push(params);
        rejected.resolve();
      }
      if (method === "Fetch.continueRequest") continued.push(params.requestId);
    },
    async detach() { detached = true; },
  });
  const request = { method: "GET", url: entry.origin + "/" };
  const page = {
    url: () => url,
    async reload() {
      session.emit("Fetch.requestPaused", {
        frameId: "iframe", requestId: "iframe-request", request,
      });
      session.emit("Fetch.requestPaused", {
        frameId: "main", requestId: "main-request", request,
      });
      await rejected.promise;
      throw new Error("net::ERR_ABORTED");
    },
  };
  await assert.rejects(entry.enter({
    async newCDPSession(target) { assert.equal(target, page); return session; },
    request: {
      async post() { return { ok: () => true, async dispose() {} }; },
      async get(url, options) {
        requested.push({ url, redirects: options.maxRedirects });
        return { status: () => 503, ok: () => false, headers: () => ({}), async dispose() {} };
      },
    },
  }, page, url), { code: "HUB_PAGE_NOT_LOADED" });
  assert.deepEqual(requested, [{ url: entry.origin + "/", redirects: 0 }]);
  assert.deepEqual(aborted, [{ requestId: "main-request", errorReason: "Aborted" }]);
  assert.deepEqual(continued, ["iframe-request"]);
  assert.equal(detached, true);
});

test("startup proof cannot authorize readiness or a different listener generation", async t => {
  const secret = "s".repeat(43);
  let instance = "first-startup";
  let signedInstance = instance;
  let ready = false;
  const server = createServer((request, response) => {
    const challenge = request.headers["x-agent-hub-entry-challenge"];
    response.writeHead(200, {
      ...(ready
        ? { "X-Agent-Hub-Entry-Proof": localBrowserEntryProof(secret, challenge) }
        : { "X-Agent-Hub-Starting-Proof": localBrowserEntryProof(secret, challenge, { startingInstance: signedInstance }) }),
      "X-Agent-Hub-Entry-Instance": instance,
    }).end();
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const entry = chromiumAppSession({ host: "127.0.0.1", port: server.address().port, readSecret: () => secret });
  assert.deepEqual(await entry.observeInstance(), { state: "starting", instance });
  assert.equal(await entry.readyInstance(), null);
  const old = instance;
  instance = "new-startup";
  assert.equal(await entry.observeInstance(), null);
  signedInstance = instance;
  const sessionScopes = [];
  let protectedNavigations = 0;
  const context = {
    async newCDPSession() {
      protectedNavigations++;
      const session = new EventEmitter();
      session.send = async method => method === "Page.getFrameTree" ? { frameTree: { frame: { id: "main" } } } : undefined;
      session.detach = async () => {};
      return session;
    },
    request: { async post(_url, { headers }) {
      sessionScopes.push(headers["X-Agent-Hub-Starting-Instance"] ? "starting" : "ready");
      return { ok: () => true, dispose: async () => {} };
    } },
  };
  let address = "about:blank";
  const page = {
    url: () => address,
    async goto(url, { waitUntil }) {
      address = url;
      assert.equal(waitUntil, ready ? "domcontentloaded" : "commit");
      return { ok: () => true };
    },
  };
  await assert.rejects(entry.enter(context, page, null, undefined, { startingInstance: old }),
    { code: "HUB_ENTRY_START_UNPROVEN" });
  await assert.rejects(entry.enter(context, page), { code: "HUB_ENTRY_READY_UNPROVEN" });
  assert.deepEqual(sessionScopes, []);
  await entry.enter(context, page, null, undefined, { startingInstance: instance });
  assert.deepEqual(sessionScopes, ["starting"]);
  const startup = await entry.observeInstance();
  assert.deepEqual(startup, { state: "starting", instance });
  // The same generation becomes Ready before the signed login probe. Its
  // working document must still be guarded even when replacing the panel.
  address = "http://127.0.0.1:1/";
  ready = true;
  await entry.enter(context, page, null, undefined, { startingInstance: startup.instance });
  assert.deepEqual(sessionScopes, ["starting", "ready"]);
  assert.equal(protectedNavigations, 1);
  assert.equal(address, entry.origin + "/");
});

test("readiness uses the startup identity of an older installed listener", async t => {
  const secret = "a".repeat(43);
  const methods = [];
  const server = createServer((request, response) => {
    methods.push(request.method);
    const proof = localBrowserEntryProof(secret, request.headers["x-agent-hub-entry-challenge"]);
    response.writeHead(200, { "X-Agent-Hub-Entry-Proof": proof });
    response.end(JSON.stringify({ startup: { startedAtMs: 42 } }));
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const entry = chromiumAppSession({ host: "127.0.0.1", port: server.address().port, readSecret: () => secret });
  assert.equal(await entry.readyInstance(), "42");
  assert.deepEqual(methods, ["HEAD", "GET"]);
});
