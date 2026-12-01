import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";

import { CodexAppServerTransport } from "../../../src/providers/codex/codex-app-server-transport.mjs";

function fixture(script, handlers = {}) {
  const transport = new CodexAppServerTransport({
    spawnProcess: () => spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }),
    onStderr: () => {},
    rpcTimeoutMs: 5_000,
    ...handlers,
  });
  return transport;
}

test("worker delivers split UTF-8, CRLF and an unterminated final RPC in order before process close", async (t) => {
  const delivered = [];
  const exited = Promise.withResolvers();
  const transport = fixture(`
    process.stdin.once("data", (request) => {
      const { id } = JSON.parse(request);
      const one = Buffer.from('{"method":"first","params":{"text":"🙂"}}\\r');
      const startOfEmoji = one.indexOf(Buffer.from("🙂"));
      process.stdout.write(one.subarray(0, startOfEmoji + 1));
      setImmediate(() => {
        process.stdout.write(one.subarray(startOfEmoji + 1));
        process.stdout.write('\\nnull\\n{"method":"second"}\\n');
        process.stdout.write(JSON.stringify({ id, result: { ok: true } }), () => process.exit(7));
      });
    });
  `, {
    onMessage: (message) => delivered.push(message),
    onExit: (event) => exited.resolve(event),
    onInvalidMessage: (error) => assert.equal(error.message, "Invalid Codex JSON line"),
  });
  t.after(() => transport.stop());
  await transport.start();
  assert.deepEqual(await transport.request("fixture/ordered"), { ok: true });
  assert.equal((await exited.promise).code, 7);
  assert.deepEqual(delivered, [{ method: "first", params: { text: "🙂" } }, { method: "second" }]);
  const { memory } = transport.diagnostics();
  assert.equal(memory.wireMessages, 4);
  assert.equal(memory.invalidWireBytes, 4);
  assert.ok(memory.rpc.other.last.parseMs >= 0);
  assert.ok(memory.rpc.other.last.deliveryMs >= 0);
});

test("worker preserves legacy full responses only for callers that request full history", async (t) => {
  const seen = Promise.withResolvers();
  const transport = fixture(`
    import { createInterface } from "node:readline";
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, params } = JSON.parse(line);
      process.stdout.write(JSON.stringify({ id, result: {
        thread: { id: params.threadId, turns: [{ id: "original", items: [{ text: "x".repeat(2 ** 21) }] }] },
      } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "fixture/after", params: { id, exclude: params.excludeTurns } }) + "\\n");
    });
  `, { onMessage: (message) => { if (message.params.exclude) seen.resolve(message); } });
  t.after(() => transport.stop());
  const child = await transport.start();
  const close = once(child, "close");
  const full = await transport.request("thread/resume", { threadId: "original-thread" });
  const compact = await transport.request("thread/resume", { threadId: "original-thread", excludeTurns: true });
  assert.equal(full.thread.turns[0].items[0].text.length, 2 ** 21);
  assert.deepEqual(compact.thread, { id: "original-thread", turns: [] });
  const { last } = transport.diagnostics().memory.rpc["thread/resume"];
  assert.ok(last.wireBytes > 2 ** 21);
  assert.ok(last.pendingChunkBytesPeak >= 1 && last.pendingChunkBytesPeak < 2 ** 21);
  assert.equal(last.requestId, (await seen.promise).params.id);
  await transport.stop();
  await close;
});

test("Stop discards a partially framed response and keeps the next process generation distinct", async (t) => {
  const holding = Promise.withResolvers();
  const transport = fixture(`
    import { createInterface } from "node:readline";
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "thread/resume") {
        process.stdout.write('{"id":' + id + ',"result":{"text":"' + "x".repeat(2 ** 22));
        process.stderr.write("partial-flushed\\n");
      } else process.stdout.write(JSON.stringify({ id, result: { id } }) + "\\n");
    });
  `, { onStderr: (text) => { if (text === "partial-flushed") holding.resolve(); } });
  t.after(() => transport.stop());
  const child = await transport.start();
  const closed = once(child, "close");
  const firstGeneration = transport.generation;
  const pending = assert.rejects(transport.request("thread/resume", { excludeTurns: true }), {
    deliveryOutcome: "unknown", uncertain: true,
  });
  await holding.promise;
  const stopped = transport.stop();
  await assert.rejects(transport.request("turn/start"), { deliveryOutcome: "not-sent", uncertain: false });
  await Promise.all([closed, pending, stopped]);
  assert.equal(transport.diagnostics().memory.wireMessages, 0);
  const replacement = await transport.start();
  const replacementClosed = once(replacement, "close");
  assert.equal(transport.generation, firstGeneration + 1);
  assert.deepEqual(await transport.request("fixture/ping"), { id: 2 });
  await transport.stop();
  await replacementClosed;
});

test("worker preserves unknown outcome and exact identity when a timed-out response arrives later", async (t) => {
  const transport = fixture(`
    import { createInterface } from "node:readline";
    let held;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "thread/resume") { held = id; return; }
      process.stdout.write(JSON.stringify({ id: held, result: { thread: { id: "original", turns: [] } } }) + "\\n");
      process.stdout.write(JSON.stringify({ id, result: { id } }) + "\\n");
    });
  `);
  t.after(() => transport.stop());
  const child = await transport.start();
  const closed = once(child, "close");
  await assert.rejects(
    transport.request("thread/resume", { excludeTurns: true }, { timeoutMs: 50 }),
    { deliveryOutcome: "unknown", uncertain: true },
  );
  assert.deepEqual(await transport.request("fixture/release"), { id: 2 });
  const stats = transport.diagnostics().memory.rpc["thread/resume"];
  assert.equal(stats.last.disposition, "late");
  assert.equal(stats.last.requestId, 1);
  assert.equal(stats.last.generation, transport.generation);
  assert.equal(stats.last.responseMs, null);
  assert.equal(stats.lateResponses, 1);
  await transport.stop();
  await closed;
});
