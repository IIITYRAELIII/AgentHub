import assert from "node:assert/strict";
import { once } from "node:events";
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
  await entry.enter({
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
    reload: async () => {
      assert.equal(address, target);
      reloaded = true;
      return { ok: () => true };
    },
    url: () => address,
  }, target);
  assert.equal(reloaded, true);
  assert.equal(reads, 1);
  assert.deepEqual(methods, ["HEAD", "HEAD", "HEAD", "HEAD"]);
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
