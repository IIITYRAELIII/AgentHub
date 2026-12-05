import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { CodexPlaywrightSessions } from "../../../src/providers/codex/codex-playwright-sessions.mjs";

const a = { provider: "codex", streamId: "stream-a", threadId: "old-thread", streamName: "A" };
const b = { provider: "codex", streamId: "stream-b", threadId: "thread-b", streamName: "B" };
const list = { name: "browser_tabs", arguments: { action: "list" } };
const ok = text => ({ content: [{ type: "text", text }] });
const fail = text => ({ ...ok(text), isError: true });

async function fixture(t, { open = ["chrome"], probe = () => ok("tabs"), action = () => ok("page") } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-playwright-"));
  const clients = [];
  const sessions = new CodexPlaywrightSessions({
    dataDir,
    listOpenChannels: () => open,
    startClient: async (args) => {
      const client = {
        args, requests: [], closed: 0,
        async listTools() {
          return { tools: [{ name: "browser_tabs" }, { name: "browser_navigate" }, { name: "browser_run_code_unsafe" }] };
        },
        async callTool(request, _schema, options) {
          this.requests.push(request);
          return this.requests.length === 1 ? probe(this, options.signal) : action(this, request, options.signal);
        },
        async close() { this.closed += 1; },
      };
      clients.push(client);
      return client;
    },
  });
  t.after(async () => {
    await sessions.stop();
    await rm(dataDir, { recursive: true });
  });
  const state = async (caller, expected) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const current = await sessions.manage(caller, { action: "status" });
      if (current.state === expected) return current;
      await setImmediate();
    }
    throw new Error("Browser did not reach " + expected);
  };
  return { sessions, clients, state };
}

test("same Stream reuses its connection across Threads, concurrent Streams own different native clients", async t => {
  const { sessions, clients, state } = await fixture(t);
  const [first, second] = await Promise.all([a, b].map(caller => sessions.manage(caller, { action: "connect" })));
  assert.equal(first.state, "connecting");
  assert.equal(second.state, "connecting");
  const [readyA, readyB] = await Promise.all([a, b].map(caller => state(caller, "ready")));
  assert.notEqual(readyA.group, readyB.group);
  assert.equal(readyA.route, "extension");
  assert.equal(readyB.route, "extension");
  assert.equal(clients.length, 2);
  assert.ok(clients.every(client => client.args.includes("--extension")));
  const rotated = { ...a, threadId: "new-thread", streamName: "Renamed A" };
  assert.equal((await sessions.manage(rotated, { action: "connect" })).group, readyA.group);
  const tools = await sessions.manage(rotated, { action: "tools" });
  assert.deepEqual(tools.tools.map(tool => tool.name), ["browser_tabs", "browser_navigate"]);
  const clientA = clients.find(client => client.args.includes("--session-name=" + readyA.group));
  const clientB = clients.find(client => client.args.includes("--session-name=" + readyB.group));
  await sessions.call(rotated, list);
  assert.equal(clientA.requests.length, 2);
  assert.equal(clientB.requests.length, 1);
  await assert.rejects(sessions.call(rotated, { name: "browser_run_code_unsafe" }), /Unsupported/);
  await assert.rejects(sessions.call({ ...a, provider: "claude" }, list), /Codex Stream/);
  await sessions.manage(rotated, { action: "disconnect" });
  assert.equal(clientA.closed, 1);
  assert.equal(clientB.closed, 0);
  assert.equal((await state(b, "ready")).group, readyB.group);
});

test("missing extension uses installed Edge in a separate isolated session", async t => {
  const { sessions, clients, state } = await fixture(t, {
    probe: client => client.args.includes("--extension")
      ? fail("Playwright Extension not found in the selected profile")
      : ok("Edge tabs"),
  });
  await sessions.manage(a, { action: "connect" });
  assert.deepEqual(await state(a, "ready"), { state: "ready", route: "separate", browser: "msedge", group: null });
  assert.equal(clients.length, 2);
  assert.equal(clients[0].closed, 1);
  assert.ok(clients[1].args.includes("--isolated"));
  assert.ok(clients[1].args.includes("--browser=msedge"));
  assert.ok(!clients[1].args.some(arg => arg.startsWith("--session-name")));
});

test("a pending consent cannot navigate or silently open a second browser", async t => {
  const { promise, resolve } = Promise.withResolvers();
  const { sessions, clients, state } = await fixture(t, { probe: () => promise });
  await sessions.manage(a, { action: "connect" });
  assert.equal((await sessions.call(a, { name: "browser_navigate", arguments: { url: "https://example.test" } })).isError, true);
  await assert.rejects(sessions.manage(a, { action: "connect", browser: "separate" }), /Disconnect/);
  resolve(fail("User denied connection"));
  assert.equal((await state(a, "failed")).route, "extension");
  assert.equal(clients.length, 1);
  assert.equal(clients[0].closed, 1);
  assert.deepEqual(clients[0].requests, [list]);
});

test("shutdown aborts pending approval and allows clean admission after restart", async t => {
  const { promise: started, resolve: markStarted } = Promise.withResolvers();
  const { sessions, clients } = await fixture(t, {
    probe: (_client, signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      markStarted();
    }),
  });
  await sessions.manage(a, { action: "connect" });
  await started;
  await sessions.stop();
  assert.equal(clients[0].closed, 1);
  await assert.rejects(sessions.manage(b, { action: "connect" }), /stopping/);
  await sessions.resume();
  assert.deepEqual(await sessions.manage(a, { action: "status" }), { state: "disconnected" });
});
