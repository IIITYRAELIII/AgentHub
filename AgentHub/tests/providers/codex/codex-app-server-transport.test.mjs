import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";

import { CodexAppServerTransport } from "../../../src/providers/codex/codex-app-server-transport.mjs";

function fakeChild({ pid = 321 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  return child;
}

async function startedTransport(overrides = {}) {
  const child = overrides.child ?? fakeChild();
  const messages = [];
  const exits = [];
  const transport = new CodexAppServerTransport({
    createInterfaceImpl: createInterface,
    spawnProcess: async (args) => {
      assert.deepEqual(args, ["app-server", "--stdio"]);
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
    stopProcessTree: async () => true,
    onMessage: (message) => messages.push(message),
    onExit: (event) => exits.push(event),
    onStderr: () => {},
    ...overrides,
  });
  await transport.start();
  return { child, exits, messages, transport };
}

function nextWrittenJson(stream) {
  return new Promise((resolve) => {
    stream.once("data", (chunk) => resolve(JSON.parse(String(chunk).trim())));
  });
}

test("CodexAppServerTransport routes RPC responses and notifications", async () => {
  const { child, messages, transport } = await startedTransport();
  const written = nextWrittenJson(child.stdin);
  const response = transport.request("thread/list", { limit: 1 });
  const request = await written;
  assert.equal(request.method, "thread/list");
  assert.deepEqual(request.params, { limit: 1 });

  child.stdout.write(`${JSON.stringify({ id: request.id, result: { data: [1] } })}\n`);
  assert.deepEqual(await response, { data: [1] });

  child.stdout.write(`${JSON.stringify({ method: "turn/started", params: { turnId: "t1" } })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(messages, [{ method: "turn/started", params: { turnId: "t1" } }]);
});

test("a lost resume reply retains the same trace, App Server generation and native RPC identity", async t => {
  const { child, transport } = await startedTransport({ threadResumeTimeoutMs: 30 });
  t.after(() => transport.stop());
  const initializeWire = nextWrittenJson(child.stdin);
  const initialized = transport.initialize();
  child.stdout.write(JSON.stringify({
    id: (await initializeWire).id, result: { userAgent: "agent_hub/0.179.0 (Windows)" },
  }) + "\n");
  await initialized;

  const timing = [];
  const resumeWire = nextWrittenJson(child.stdin);
  const pending = assert.rejects(transport.request("thread/resume", { threadId: "original" },
    { traceTurn: true, observeTiming: row => timing.push(row) }), { deliveryOutcome: "unknown" });
  const resume = await resumeWire;
  await pending;
  assert.match(resume.trace.traceparent, /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/u);
  assert.deepEqual(timing.map(row => [row.method, row.requestId, row.generation, row.disposition, row.reason]), [
    ["thread/resume", resume.id, transport.generation, "started", "dispatch"],
    ["thread/resume", resume.id, transport.generation, "unknown", "timeout"],
  ]);
  assert.equal(timing[1].traceId, timing[0].traceId);
  assert.equal(timing[1].providerVersion, "0.179.0");
  assert.ok(timing[1].durationMs >= timing[1].queueMs);
});

test("Codex App Server timings split queue, stdin and stdout on the observed request", async t => {
  const { child, transport } = await startedTransport({ createInterfaceImpl: undefined, maxCriticalRequests: 1 });
  t.after(() => transport.stop());
  const observations = [];
  const options = { observeTiming: observation => observations.push(observation) };
  const holdWire = nextWrittenJson(child.stdin);
  const hold = transport.request("turn/start", { threadId: "hold" }, options);
  const held = await holdWire;

  const serializationGate = new Int32Array(new SharedArrayBuffer(4));
  let serializationStartedAt;
  const turn = transport.request("turn/start", { input: {
    toJSON() {
      serializationStartedAt = performance.now();
      Atomics.wait(serializationGate, 0, 0, 120);
      return [{ type: "text", text: "private prompt" }];
    },
  } }, options);
  const turnWire = nextWrittenJson(child.stdin);
  const reply = (id, result) => child.stdout.write(`${JSON.stringify({ id, result })}\n`);
  assert.equal(transport.requestQueues.critical.length, 1);
  assert.equal(serializationStartedAt, undefined);
  const beforeFirstStdout = performance.now();
  reply(held.id, {});
  await hold;
  const request = await turnWire;
  assert.equal(transport.activeRequests.critical, 1);
  await new Promise(resolve => setImmediate(resolve));
  reply(request.id, { turn: { id: "current" } });
  assert.equal((await turn).turn.id, "current");
  assert.equal(transport.activeRequests.critical, 0);
  assert.equal(observations.length, 2);
  const [first, sample] = observations;
  assert.equal(first.requestId, held.id);
  t.diagnostic(JSON.stringify({
    firstStdoutHandlingMs: first.stdoutHandlingMs,
    secondPrepareWriteMs: sample.prepareWriteMs,
    secondQueueMs: sample.queueMs,
  }));
  assert.ok(beforeFirstStdout + first.stdoutHandlingMs <= serializationStartedAt,
    `First stdout handling (${first.stdoutHandlingMs} ms) overlaps the second request serialization`);
  assert.ok(sample.prepareWriteMs >= 100);
  assert.equal(sample.requestId, request.id);
  assert.equal(sample.generation, transport.generation);
  assert.equal(sample.method, "turn/start");
  assert.equal(sample.disposition, "succeeded");
  assert.ok(sample.queueMs > 0);
  for (const field of ["prepareWriteMs", "stdinWriteMs", "writeToStdoutMs", "stdoutHandlingMs", "parseMs", "deliveryMs"]) {
    assert.ok(Number.isFinite(sample[field]) && sample[field] >= 0, field);
  }
  for (const timing of observations) {
    assert.ok(Math.abs(timing.durationMs - timing.queueMs - timing.prepareWriteMs
      - timing.writeToStdoutMs - timing.stdoutHandlingMs) < 0.001);
  }
  assert.equal(JSON.stringify(sample).includes("private prompt"), false);
});

test("Codex turn attempts retain distinct wire trace IDs even when the process exits", async (t) => {
  const { transport, child } = await startedTransport();
  t.after(() => transport.stop());
  const observations = [];
  const options = { traceTurn: true, observeTiming: timing => observations.push(timing) };
  const firstWire = nextWrittenJson(child.stdin);
  const first = transport.request("turn/start", { threadId: "alpha", input: "synthetic secret" }, options);
  const alpha = await firstWire;
  const secondWire = nextWrittenJson(child.stdin);
  const second = transport.request("turn/steer", { threadId: "beta", expectedTurnId: "old-beta" }, options);
  const lost = assert.rejects(second, { deliveryOutcome: "unknown" });
  const beta = await secondWire;
  child.stdout.write(JSON.stringify({ id: alpha.id, result: { turn: { id: "exact-alpha", text: "another secret" } } }) + "\n");
  await first;
  child.emit("exit", 1, null);
  await lost;
  for (const request of [alpha, beta]) {
    assert.match(request.trace?.traceparent ?? "", /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/u);
  }
  assert.notEqual(alpha.trace.traceparent, beta.trace.traceparent);
  for (const [request, expectedTurnId, turnId, disposition] of [
    [alpha, null, "exact-alpha", "succeeded"], [beta, "old-beta", null, "unknown"],
  ]) {
    const attempts = observations.filter(row => row.requestId === request.id);
    assert.deepEqual(attempts.map(row => row.disposition), ["started", disposition]);
    assert.equal(attempts[1].traceId, request.trace.traceparent.split("-")[1]);
    assert.equal(attempts[0].traceId, attempts[1].traceId);
    assert.equal(attempts[1].expectedTurnId, expectedTurnId);
    assert.equal(attempts[1].turnId, turnId);
    assert.equal(attempts[1].appServerPid, child.pid);
    assert.equal(attempts[1].nativeSend, null);
  }
  assert.doesNotMatch(JSON.stringify(observations), /secret/u);
});

test("CodexAppServerTransport confirms an elicitation response was flushed", async () => {
  const { child, transport } = await startedTransport();
  const written = nextWrittenJson(child.stdin);
  const flushed = transport.respond(41, { action: "accept" });
  assert.deepEqual(await written, { id: 41, result: { action: "accept" } });
  await flushed;
});

test("CodexAppServerTransport rejects an elicitation response bound to an old generation", async () => {
  const firstChild = fakeChild({ pid: 321 });
  const replacementChild = fakeChild({ pid: 654 });
  const children = [firstChild, replacementChild];
  const replacementWrites = [];
  replacementChild.stdin.on("data", (chunk) => replacementWrites.push(String(chunk)));
  const transport = new CodexAppServerTransport({
    spawnProcess: async () => children.shift(),
    createInterfaceImpl: createInterface,
    onStderr: () => {},
  });
  await transport.start();
  const firstGeneration = transport.generation;
  firstChild.emit("exit", 1, null);
  await new Promise((resolve) => setImmediate(resolve));
  await transport.start();

  await assert.rejects(
    transport.respond(41, { action: "accept" }, { expectedGeneration: firstGeneration }),
    (error) => {
      assert.equal(error.code, "CODEX_APP_SERVER_GENERATION_CHANGED");
      assert.equal(error.deliveryOutcome, "not-sent");
      return true;
    },
  );
  assert.equal(transport.generation, firstGeneration + 1);
  assert.deepEqual(replacementWrites, []);
});

test("CodexAppServerTransport coalesces live answer deltas before dispatch", async () => {
  const { child, messages } = await startedTransport();
  const lines = Array.from({ length: 600 }, (_, index) => JSON.stringify({
    method: "item/agentMessage/delta",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "answer-1",
      delta: `${String(index + 1).padStart(4, "0")}\n`,
    },
  }));

  child.stdout.write(`${lines.join("\n")}\n`);
  assert.equal(messages.length, 0);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(messages.length, 1);
  assert.equal(messages[0].params.delta.split("\n").filter(Boolean).length, 600);
  assert.ok(messages[0].params.delta.startsWith("0001\n"));
  assert.ok(messages[0].params.delta.endsWith("0600\n"));
});

test("CodexAppServerTransport initializes each live process once", async () => {
  const { child, transport } = await startedTransport();
  const written = nextWrittenJson(child.stdin);
  const first = transport.initialize({ clientInfo: { name: "hub" } });
  const concurrent = transport.initialize({ clientInfo: { name: "hub" } });
  const request = await written;
  assert.equal(request.method, "initialize");
  assert.deepEqual(request.params, { clientInfo: { name: "hub" } });

  child.stdout.write(`${JSON.stringify({ id: request.id, result: { userAgent: "test" } })}\n`);
  assert.deepEqual(await first, {
    result: { userAgent: "test" },
    newlyInitialized: true,
  });
  assert.deepEqual(await concurrent, {
    result: { userAgent: "test" },
    newlyInitialized: false,
  });
  assert.deepEqual(await transport.initialize({ clientInfo: { name: "hub" } }), {
    result: { userAgent: "test" },
    newlyInitialized: false,
  });
});

test("CodexAppServerTransport allows initialization after a replacement process starts", async () => {
  const firstChild = fakeChild({ pid: 321 });
  const replacementChild = fakeChild({ pid: 654 });
  const children = [firstChild, replacementChild];
  const transport = new CodexAppServerTransport({
    createInterfaceImpl: createInterface,
    spawnProcess: async () => children.shift(),
    onStderr: () => {},
  });
  await transport.start();
  let written = nextWrittenJson(firstChild.stdin);
  const first = transport.initialize();
  let request = await written;
  firstChild.stdout.write(`${JSON.stringify({ id: request.id, result: { process: 1 } })}\n`);
  assert.equal((await first).newlyInitialized, true);

  firstChild.emit("exit", 1, null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transport.running, false);

  await transport.start();
  written = nextWrittenJson(replacementChild.stdin);
  const replacement = transport.initialize();
  request = await written;
  replacementChild.stdout.write(`${JSON.stringify({ id: request.id, result: { process: 2 } })}\n`);
  assert.deepEqual(await replacement, {
    result: { process: 2 },
    newlyInitialized: true,
  });
});

test("CodexAppServerTransport preserves structured RPC errors", async () => {
  const { child, transport } = await startedTransport();
  const written = nextWrittenJson(child.stdin);
  const response = transport.request("turn/steer", {});
  const request = await written;
  child.stdout.write(`${JSON.stringify({
    id: request.id,
    error: {
      code: -32602,
      message: "active turn not steerable",
      data: { kind: "activeTurnNotSteerable" },
    },
  })}\n`);
  await assert.rejects(response, (error) => {
    assert.equal(error.code, -32602);
    assert.deepEqual(error.data, { kind: "activeTurnNotSteerable" });
    assert.equal(error.rpcError.message, "active turn not steerable");
    return true;
  });
});

test("CodexAppServerTransport times out requests and rejects them on exit", async () => {
  const timeouts = [];
  const { child, exits, transport } = await startedTransport({
    rpcTimeoutMs: 10,
    onTimeout: (event) => timeouts.push(event),
  });
  await assert.rejects(transport.request("slow"), (error) => {
    assert.match(error.message, /timed out after 10 ms/u);
    assert.equal(error.deliveryOutcome, "unknown");
    assert.equal(error.uncertain, true);
    return true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].method, "slow");
  assert.equal(timeouts[0].timeoutMs, 10);
  assert.equal(timeouts[0].generation, transport.generation);

  const pending = transport.request("pending", {}, { timeoutMs: 5_000 });
  child.emit("exit", 7, null);
  await assert.rejects(pending, (error) => {
    assert.match(error.message, /stopped \(code=7, signal=null\)/u);
    assert.equal(error.deliveryOutcome, "unknown");
    assert.equal(error.uncertain, true);
    return true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transport.running, false);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].code, 7);
});

test("CodexAppServerTransport deduplicates only in-flight thread reads", async () => {
  const { child, transport } = await startedTransport({ threadReadCacheMs: 10_000 });
  const firstWrite = nextWrittenJson(child.stdin);
  const first = transport.readThread("thread-1", { includeTurns: false });
  const duplicate = transport.readThread("thread-1", { includeTurns: false });
  const request = await firstWrite;
  child.stdout.write(`${JSON.stringify({ id: request.id, result: { thread: { id: "thread-1" } } })}\n`);
  assert.deepEqual(await first, { thread: { id: "thread-1" } });
  assert.deepEqual(await duplicate, { thread: { id: "thread-1" } });

  const secondWrite = nextWrittenJson(child.stdin);
  const refreshed = transport.readThread("thread-1", { includeTurns: false });
  const secondRequest = await secondWrite;
  assert.notEqual(secondRequest.id, request.id);
  child.stdout.write(`${JSON.stringify({ id: secondRequest.id, result: { thread: { id: "thread-1", fresh: true } } })}\n`);
  assert.equal((await refreshed).thread.fresh, true);
  assert.equal(transport.diagnostics().inFlightThreadReads, 0);
  assert.equal("retainedThreadReadValues" in transport.diagnostics(), false);
});

test("CodexAppServerTransport builds bounded full history from cursor pages", async () => {
  const { child, transport } = await startedTransport({ threadReadCacheMs: 10_000 });
  const metadataWrite = nextWrittenJson(child.stdin);
  const metadata = transport.readThread("thread-1", { includeTurns: false });
  const metadataRequest = await metadataWrite;
  assert.equal(metadataRequest.params.includeTurns, false);
  child.stdout.write(`${JSON.stringify({ id: metadataRequest.id, result: { thread: { id: "thread-1" } } })}\n`);
  await metadata;

  const fullWrite = nextWrittenJson(child.stdin);
  const full = transport.readThread("thread-1", { turnLimit: 2, turnPageSize: 1 });
  const fullRequest = await fullWrite;
  assert.deepEqual(fullRequest.params, { threadId: "thread-1", includeTurns: false });
  let turnsWrite = nextWrittenJson(child.stdin);
  child.stdout.write(`${JSON.stringify({ id: fullRequest.id, result: { thread: { id: "thread-1" } } })}\n`);
  let turnsRequest = await turnsWrite;
  assert.equal(turnsRequest.method, "thread/turns/list");
  assert.equal(turnsRequest.params.itemsView, "full");
  child.stdout.write(`${JSON.stringify({
    id: turnsRequest.id,
    result: { data: [{ id: "turn-2" }], nextCursor: "older", backwardsCursor: "newer" },
  })}\n`);
  turnsWrite = nextWrittenJson(child.stdin);
  turnsRequest = await turnsWrite;
  assert.equal(turnsRequest.params.cursor, "older");
  child.stdout.write(`${JSON.stringify({
    id: turnsRequest.id,
    result: { data: [{ id: "turn-1" }], nextCursor: null, backwardsCursor: "turn-2" },
  })}\n`);
  assert.deepEqual((await full).thread.turns.map((turn) => turn.id), ["turn-1", "turn-2"]);
});

test("CodexAppServerTransport dispatches critical RPC before queued background work", async () => {
  const { child, transport } = await startedTransport({
    maxConcurrentRequests: 1,
    maxBackgroundRequests: 1,
  });
  let written = nextWrittenJson(child.stdin);
  const first = transport.request("thread/list", { limit: 1 });
  const firstRequest = await written;
  const second = transport.request("thread/read", { threadId: "thread-1", includeTurns: false });
  written = nextWrittenJson(child.stdin);
  const critical = transport.request("turn/interrupt", { threadId: "thread-1", turnId: "turn-1" });
  const criticalRequest = await written;
  assert.equal(criticalRequest.method, "turn/interrupt");
  child.stdout.write(`${JSON.stringify({ id: criticalRequest.id, result: {} })}\n`);
  written = nextWrittenJson(child.stdin);
  child.stdout.write(`${JSON.stringify({ id: firstRequest.id, result: {} })}\n`);
  const secondRequest = await written;
  assert.equal(secondRequest.method, "thread/read");
  child.stdout.write(`${JSON.stringify({ id: secondRequest.id, result: {} })}\n`);
  await Promise.all([first, second, critical]);
});

test("CodexAppServerTransport includes queue wait in the RPC timeout", async () => {
  const timeouts = [];
  const observations = [];
  const { child, transport } = await startedTransport({
    maxConcurrentRequests: 1,
    maxBackgroundRequests: 1,
    onTimeout: (event) => timeouts.push(event),
  });
  const first = transport.request("thread/list", { limit: 1 }, { timeoutMs: 5_000 });
  await assert.rejects(
    transport.request("thread/read", { threadId: "thread-1" }, {
      timeoutMs: 10, observeTiming: timing => observations.push(timing),
    }),
    (error) => {
      assert.match(error.message, /timed out after 10 ms/u);
      assert.equal(error.deliveryOutcome, "not-sent");
      assert.equal(error.uncertain, false);
      return true;
    },
  );
  assert.equal(timeouts.at(-1)?.method, "thread/read");
  assert.equal(observations.length, 1);
  const [sample] = observations;
  assert.equal(sample.reason, "timeout");
  assert.equal(sample.disposition, "not-sent");
  assert.equal(sample.queueMs, sample.durationMs);
  assert.equal(sample.writeToStdoutMs, null);
  child.emit("exit", 1, null);
  await assert.rejects(first, /stopped/u);
});

test("CodexAppServerTransport keeps one critical slot free from thread resume", async () => {
  const { child, transport } = await startedTransport({
    maxCriticalRequests: 2,
    maxThreadResumeRequests: 1,
  });
  let written = nextWrittenJson(child.stdin);
  const firstResume = transport.request("thread/resume", { threadId: "thread-1" });
  const firstRequest = await written;
  assert.equal(firstRequest.method, "thread/resume");

  const secondResume = transport.request("thread/resume", { threadId: "thread-2" });
  written = nextWrittenJson(child.stdin);
  const start = transport.request("turn/start", { threadId: "thread-3" });
  const startRequest = await written;
  assert.equal(startRequest.method, "turn/start");
  child.stdout.write(`${JSON.stringify({ id: startRequest.id, result: {} })}\n`);
  await start;

  written = nextWrittenJson(child.stdin);
  child.stdout.write(`${JSON.stringify({ id: firstRequest.id, result: {} })}\n`);
  const secondRequest = await written;
  assert.equal(secondRequest.method, "thread/resume");
  child.stdout.write(`${JSON.stringify({ id: secondRequest.id, result: {} })}\n`);
  await Promise.all([firstResume, secondResume]);
});

test("CodexAppServerTransport bounds thread resume independently", async () => {
  const timeouts = [];
  const { transport } = await startedTransport({
    rpcTimeoutMs: 5_000,
    threadResumeTimeoutMs: 10,
    onTimeout: (event) => timeouts.push(event),
  });
  await assert.rejects(
    transport.request("thread/resume", { threadId: "occupied" }),
    /thread\/resume timed out after 10 ms/u,
  );
  assert.equal(timeouts.at(-1)?.method, "thread/resume");
});

test("CodexAppServerTransport applies a thread snapshot before buffered live events", async () => {
  const applied = [];
  const { child, transport } = await startedTransport({
    onMessage: (message) => applied.push(`event:${message.params.delta}`),
  });
  const written = nextWrittenJson(child.stdin);
  const hydrated = transport.readThread("thread-1", {
    fresh: true,
    includeTurns: false,
    applySnapshot: async () => applied.push("snapshot"),
  });
  const request = await written;
  child.stdout.write(`${JSON.stringify({
    method: "item/agentMessage/delta",
    params: { threadId: "thread-1", turnId: "turn-1", itemId: "answer-1", delta: "Гото" },
  })}\n`);
  child.stdout.write(`${JSON.stringify({
    method: "item/agentMessage/delta",
    params: { threadId: "thread-1", turnId: "turn-1", itemId: "answer-1", delta: "во" },
  })}\n`);
  child.stdout.write(`${JSON.stringify({ id: request.id, result: { thread: { id: "thread-1" } } })}\n`);
  await hydrated;
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(applied, ["snapshot", "event:Готово"]);
});

test("CodexAppServerTransport drops hydrated deltas superseded by item completion", async () => {
  const messages = [];
  const { child, transport } = await startedTransport({ onMessage: (message) => messages.push(message) });
  const written = nextWrittenJson(child.stdin);
  const hydrated = transport.readThread("thread-1", {
    fresh: true,
    includeTurns: false,
    applySnapshot: async () => {},
  });
  const request = await written;
  child.stdout.write(`${JSON.stringify({
    method: "item/agentMessage/delta",
    params: { threadId: "thread-1", turnId: "turn-1", itemId: "answer-1", delta: "Готово" },
  })}\n`);
  child.stdout.write(`${JSON.stringify({
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "answer-1", type: "agentMessage", text: "Готово" },
    },
  })}\n`);
  child.stdout.write(`${JSON.stringify({ id: request.id, result: { thread: { id: "thread-1" } } })}\n`);
  await hydrated;
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(messages.map((message) => message.method), ["item/completed"]);
});

test("CodexAppServerTransport owns notifications, responses and process-tree stop", async () => {
  const stopped = [];
  const { child, transport } = await startedTransport({
    stopProcessTree: async (pid) => {
      stopped.push(pid);
      return true;
    },
  });
  const notificationWrite = nextWrittenJson(child.stdin);
  transport.notify("initialized", { ready: true });
  assert.deepEqual(await notificationWrite, { method: "initialized", params: { ready: true } });

  const responseWrite = nextWrittenJson(child.stdin);
  transport.respond(91, { answer: true });
  assert.deepEqual(await responseWrite, { id: 91, result: { answer: true } });

  await transport.stop();
  assert.deepEqual(stopped, [321]);
  assert.equal(transport.running, false);
  assert.equal(transport.diagnostics().hubOwnedProcessTrees, undefined);
});

test("restart joins the exact exited child and still-open inherited stdio", async () => {
  const child = fakeChild();
  let processTreeCalls = 0;
  const transport = new CodexAppServerTransport({
    spawnProcess: () => child,
    stopProcessTree: async () => { processTreeCalls += 1; },
    onStderr: () => {},
  });
  await transport.start();
  child.emit("exit", 0, null);

  const stdioStarted = Promise.withResolvers();
  let settled = false;
  const stop = transport.stop({
    measure: async (stage, action) => {
      if (stage === "codex-stdio-close") stdioStarted.resolve();
      return action();
    },
  }).then(() => { settled = true; });
  await stdioStarted.promise;
  assert.equal(settled, false);
  assert.equal(processTreeCalls, 0);
  assert.equal(child.killed, false);
  child.emit("close", 0, null);
  await stop;
  assert.equal(transport.running, false);
});

test("CodexAppServerTransport reports startup failures without becoming active", async () => {
  const transport = new CodexAppServerTransport({
    spawnProcess: async () => { throw new Error("spawn blocked"); },
  });
  await assert.rejects(transport.start(), /failed to start: spawn blocked/);
  assert.equal(transport.running, false);
});

test("CodexAppServerTransport coalesces concurrent starts", async () => {
  const child = fakeChild();
  let spawns = 0;
  const transport = new CodexAppServerTransport({
    spawnProcess: async () => {
      spawns += 1;
      await new Promise((resolve) => setImmediate(resolve));
      return child;
    },
  });
  const [first, second] = await Promise.all([transport.start(), transport.start()]);
  assert.equal(first, child);
  assert.equal(second, child);
  assert.equal(spawns, 1);
});


for (const mode of ["natural EOF", "concurrent Stop/start"]) {
  test(`Codex transport retires the old generation before replacement on ${mode}`, { timeout: 10_000 }, async (t) => {
    const first = fakeChild({ pid: 111 });
    const replacement = fakeChild({ pid: 222 });
    const children = [first, replacement];
    const timeline = [];
    const writes = [];
    const exitReported = Promise.withResolvers();
    const releaseProcessStop = Promise.withResolvers();
    const originalExitCode = 7;
    const finalFrame = { method: "fixture/final", params: { id: "old-final" } };
    const transport = new CodexAppServerTransport({
      spawnProcess: () => {
        const child = children.shift();
        timeline.push(["spawn", child.pid]);
        child.stdin.on("data", (chunk) => writes.push([child.pid, JSON.parse(chunk).method]));
        return child;
      },
      stopProcessTree: async (pid) => {
        if (pid === first.pid) await releaseProcessStop.promise;
        return true;
      },
      onMessage: (message) => timeline.push(["frame", transport.generation, message]),
      onExit: ({ code, signal }) => {
        timeline.push(["exit", transport.generation, transport.pid, code, signal]);
        exitReported.resolve();
      },
      maxConcurrentRequests: 1,
      rpcTimeoutMs: 5_000,
      onStderr: () => {},
    });
    t.after(async () => {
      releaseProcessStop.resolve();
      await transport.stop();
    });

    await transport.start();
    const sent = assert.rejects(transport.request("turn/start"), { deliveryOutcome: "unknown", uncertain: true });
    const queued = assert.rejects(transport.request("fixture/unwritten", {}, { priority: "background" }), {
      deliveryOutcome: "not-sent", uncertain: false,
    });
    assert.deepEqual(writes, [[first.pid, "turn/start"]]);

    let stopped;
    if (mode === "natural EOF") {
      first.stdout.end(JSON.stringify(finalFrame));
      first.emit("exit", originalExitCode, null);
      first.emit("close", originalExitCode, null);
    } else {
      stopped = transport.stop();
    }
    const concurrent = transport.start();
    releaseProcessStop.resolve();
    await Promise.all([sent, queued]);
    const later = transport.start();
    const [restarted, coalesced] = await Promise.all([concurrent, later, exitReported.promise, stopped]);

    assert.deepEqual(timeline, mode === "natural EOF" ? [
      ["spawn", first.pid],
      ["frame", 1, finalFrame],
      ["exit", 1, null, originalExitCode, null],
      ["spawn", replacement.pid],
    ] : [
      ["spawn", first.pid],
      ["exit", 1, null, null, "owner-stop"],
      ["spawn", replacement.pid],
    ]);
    assert.equal(restarted, replacement);
    assert.equal(coalesced, replacement);
    assert.equal(transport.generation, 2);
    assert.deepEqual(writes, [[first.pid, "turn/start"]]);
  });
}


function diagnosticWire(child, value) {
  const line = JSON.stringify(value);
  child.stdout.write(`${line}\n`);
  return Buffer.byteLength(line, "utf8");
}

test("Codex memory diagnostics count exact UTF-8 wire bytes without retaining payload or method text", async (t) => {
  const invalid = [];
  const { child, transport } = await startedTransport({ onInvalidMessage: (error) => invalid.push(error) });
  t.after(() => transport.stop());
  const written = nextWrittenJson(child.stdin);
  const response = transport.request("private/path?token=SECRET", { token: "SECRET" });
  const request = await written;
  const result = { text: "Полный ответ 😀 SECRET", values: [1, 2] };
  const bytes = diagnosticWire(child, { id: request.id, result });
  assert.deepEqual(await response, result);
  const orphanBytes = diagnosticWire(child, { id: "private-secret-id", result: { text: "SECRET" } });
  child.stdout.write("invalid-json\n");
  const diagnostics = transport.diagnostics().memory;
  assert.equal(diagnostics.wireBytes, bytes + orphanBytes + Buffer.byteLength("invalid-json"));
  assert.equal(diagnostics.invalidWireBytes, Buffer.byteLength("invalid-json"));
  assert.equal(diagnostics.wireMessages, 3);
  assert.equal(invalid.length, 1);
  assert.equal(diagnostics.rpc.other.wireBytes, bytes);
  assert.deepEqual(diagnostics.rpc.other.last, {
    requestId: request.id, generation: 1, observedGeneration: 1, wireBytes: bytes, disposition: "succeeded",
  });
  assert.equal(diagnostics.unclassifiedResponses, 1);
  assert.equal(diagnostics.rpc.unknown.last.requestId, null);
  assert.equal(diagnostics.rpc.unknown.last.generation, null);
  assert.equal(JSON.stringify(diagnostics).includes("SECRET"), false);
  assert.equal(JSON.stringify(diagnostics).includes("private"), false);
  diagnostics.rpc.other.responses = 999;
  assert.equal(transport.diagnostics().memory.rpc.other.responses, 1);
});

test("Codex memory diagnostics measure active full-read page volume and release it after failure", async (t) => {
  const { child, transport } = await startedTransport();
  t.after(() => transport.stop());
  let written = nextWrittenJson(child.stdin);
  const full = transport.readThread("private-thread", { turnLimit: 3, turnPageSize: 1 });
  const metadata = await written;
  written = nextWrittenJson(child.stdin);
  diagnosticWire(child, { id: metadata.id, result: { thread: { id: "private-thread" } } });
  const first = await written;
  written = nextWrittenJson(child.stdin);
  const firstBytes = diagnosticWire(child, { id: first.id, result: {
    data: [{ id: "new", items: [{ text: "Whole 😀 answer" }] }], nextCursor: "private-cursor",
  } });
  const second = await written;
  let memory = transport.diagnostics().memory;
  assert.equal(memory.fullRead.active, 1);
  assert.equal(memory.fullRead.currentPageWireBytes, firstBytes);
  assert.equal(memory.fullRead.peakPageWireBytes, firstBytes);
  written = nextWrittenJson(child.stdin);
  const secondBytes = diagnosticWire(child, { id: second.id, result: {
    data: [{ id: "middle" }], nextCursor: "private-older",
  } });
  const third = await written;
  const rejected = assert.rejects(full, (error) => error.code === -42 && error.deliveryOutcome === "rejected");
  diagnosticWire(child, { id: third.id, error: { code: -42, message: "original failure" } });
  await rejected;
  memory = transport.diagnostics().memory;
  assert.equal(memory.fullRead.active, 0);
  assert.equal(memory.fullRead.currentPageWireBytes, 0);
  assert.equal(memory.fullRead.peakPageWireBytes, firstBytes + secondBytes);
  assert.equal(memory.fullRead.unknownPages, 0);
  assert.deepEqual(memory.fullRead.last, {
    generation: 1, firstRequestId: first.id, lastRequestId: second.id, lastRequestGeneration: 1,
    pageWireBytes: firstBytes + secondBytes, pages: 2, unknownPages: 0, outcome: "failed",
  });
  assert.equal(memory.rpc["thread/turns/list"].last.requestId, third.id);
  assert.equal(memory.rpc["thread/turns/list"].last.disposition, "rejected");
  assert.equal(JSON.stringify(memory).includes("private"), false);
});

test("Codex memory diagnostics preserve full pages and hydration replay while measuring suppression", async (t) => {
  let releaseSnapshot;
  const snapshotWait = new Promise((resolve) => { releaseSnapshot = resolve; });
  let snapshotEntered;
  const entered = new Promise((resolve) => { snapshotEntered = resolve; });
  const delivered = [];
  const { child, transport } = await startedTransport({ onMessage: (value) => delivered.push(value) });
  t.after(() => transport.stop());
  let written = nextWrittenJson(child.stdin);
  let completeSnapshot;
  const hydrated = transport.readThread("private-thread", {
    turnLimit: 1,
    applySnapshot: async (value) => { completeSnapshot = value; snapshotEntered(); await snapshotWait; },
  });
  const metadata = await written;
  const delta = (text) => ({ method: "item/agentMessage/delta", params: {
    threadId: "private-thread", turnId: "turn", itemId: "answer", delta: text,
  } });
  const firstBytes = diagnosticWire(child, delta("Гото"));
  written = nextWrittenJson(child.stdin);
  diagnosticWire(child, { id: metadata.id, result: { thread: { id: "private-thread" } } });
  const pageRequest = await written;
  const page = { data: [{ id: "turn", items: [{ text: "Whole answer 😀" }] }], nextCursor: null };
  const pageBytes = diagnosticWire(child, { id: pageRequest.id, result: page });
  await entered;
  const secondBytes = diagnosticWire(child, delta("во"));
  const during = transport.diagnostics().memory;
  assert.equal(during.hydration.currentMessages, 2);
  assert.equal(during.hydration.currentWireBytes, firstBytes + secondBytes);
  assert.equal(during.fullRead.currentPageWireBytes, 0);
  assert.equal(during.fullRead.last.pageWireBytes, pageBytes);
  assert.equal(during.fullRead.last.outcome, "succeeded");
  assert.deepEqual(completeSnapshot.thread.turns, page.data);
  releaseSnapshot();
  assert.equal(await hydrated, completeSnapshot);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].params.delta, "Готово");
  const after = transport.diagnostics().memory.hydration;
  assert.equal(after.currentWireBytes, 0);
  assert.equal(after.currentMessages, 0);
  assert.equal(after.peakWireBytes, firstBytes + secondBytes);
  assert.equal(after.peakMessages, 2);
  assert.equal(after.receivedMessages, 2);
  assert.equal(after.replayedMessages, 1);
  assert.equal(after.coalescedMessages, 1);
});

test("Codex memory diagnostics bound timeout attribution and leave evicted replies unknown", async (t) => {
  const { child, transport } = await startedTransport({ maxConcurrentRequests: 70, rpcTimeoutMs: 10 });
  t.after(() => transport.stop());
  const requests = [];
  child.stdin.on("data", (chunk) => requests.push(JSON.parse(String(chunk))));
  const replies = await Promise.allSettled(Array.from({ length: 65 }, () => transport.request("private-method")));
  assert.equal(requests.length, 65);
  assert.ok(replies.every((reply) => reply.status === "rejected" && reply.reason.deliveryOutcome === "unknown"));
  const firstBytes = diagnosticWire(child, { id: requests[0].id, result: { private: "SECRET" } });
  const lastBytes = diagnosticWire(child, { id: requests.at(-1).id, result: { private: "SECRET" } });
  const memory = transport.diagnostics().memory;
  assert.equal(memory.timeoutIdentityEvictions, 1);
  assert.equal(memory.lateResponses, 1);
  assert.equal(memory.unclassifiedResponses, 1);
  assert.equal(memory.ignoredResponses, 2);
  assert.equal(memory.rpc.other.timeouts, 65);
  assert.equal(memory.rpc.other.wireBytes, lastBytes);
  assert.equal(memory.rpc.unknown.wireBytes, firstBytes);
  assert.equal(memory.rpc.other.last.requestId, requests.at(-1).id);
  assert.equal(memory.rpc.other.last.disposition, "late");
  assert.equal(JSON.stringify(memory).includes("SECRET"), false);
  assert.ok(Buffer.byteLength(JSON.stringify(memory)) < 4096);
});

test("Codex memory diagnostics retain generation and drain hydration on exit without settling UNKNOWN", async (t) => {
  const children = [fakeChild({ pid: 111 }), fakeChild({ pid: 222 })];
  const { child, transport } = await startedTransport({
    child: children[0], spawnProcess: async () => children.shift(),
  });
  t.after(() => transport.stop());
  const written = nextWrittenJson(child.stdin);
  const hydration = transport.readThread("private-thread", { includeTurns: false, applySnapshot: async () => {} });
  const request = await written;
  const bytes = diagnosticWire(child, { method: "item/agentMessage/delta", params: {
    threadId: "private-thread", turnId: "turn", itemId: "answer", delta: "kept",
  } });
  const rejected = assert.rejects(hydration, (error) => error.deliveryOutcome === "unknown");
  child.emit("exit", 1, null);
  await rejected;
  assert.equal(transport.diagnostics().memory.hydration.currentWireBytes, 0);
  assert.equal(transport.diagnostics().memory.hydration.peakWireBytes, bytes);
  await transport.start();
  assert.equal(transport.diagnostics().generation, 2);
  const replacement = children.length ? children[0] : transport.child;
  diagnosticWire(replacement, { id: request.id, result: { thread: {} } });
  assert.equal(transport.diagnostics().memory.rpc.unknown.last.generation, null);
  assert.equal(transport.diagnostics().memory.rpc.unknown.last.observedGeneration, 2);
  assert.equal(transport.diagnostics().memory.lateResponses, 0);
  assert.equal(transport.diagnostics().memory.unclassifiedResponses, 1);
});


test("Codex memory diagnostics separate concurrent page occupancy and queued timeout identities", async (t) => {
  const { child, transport } = await startedTransport({ maxConcurrentRequests: 2, maxBackgroundRequests: 2 });
  t.after(() => transport.stop());
  let written = nextWrittenJson(child.stdin);
  const left = transport.readRecentThreadTurns("left-private", { limit: 2, pageSize: 1 });
  const leftFirst = await written;
  written = nextWrittenJson(child.stdin);
  const right = transport.readRecentThreadTurns("right-private", { limit: 2, pageSize: 1 });
  const rightFirst = await written;
  written = nextWrittenJson(child.stdin);
  const leftBytes = diagnosticWire(child, { id: leftFirst.id, result: { data: [{ id: "L1" }], nextCursor: "L" } });
  const leftSecond = await written;
  written = nextWrittenJson(child.stdin);
  const rightBytes = diagnosticWire(child, { id: rightFirst.id, result: { data: [{ id: "R1" }], nextCursor: "R" } });
  const rightSecond = await written;
  assert.equal(transport.diagnostics().memory.fullRead.currentPageWireBytes, leftBytes + rightBytes);
  const queued = assert.rejects(transport.request("thread/read", {}, { timeoutMs: 10 }),
    (error) => error.deliveryOutcome === "not-sent");
  await queued;
  const lastTimeout = transport.diagnostics().memory.rpc["thread/read"].lastTimeout;
  assert.equal(lastTimeout.dispatched, false);
  assert.equal(lastTimeout.generation, 1);
  assert.equal(transport.diagnostics().memory.rpc["thread/read"].queuedTimeouts, 1);
  const leftRejected = assert.rejects(left, (error) => error.message === "same error" && error.deliveryOutcome === "rejected");
  diagnosticWire(child, { id: leftSecond.id, error: { message: "same error" } });
  await leftRejected;
  assert.equal(transport.diagnostics().memory.fullRead.currentPageWireBytes, rightBytes);
  const rightLastBytes = diagnosticWire(child, { id: rightSecond.id, result: { data: [{ id: "R0" }], nextCursor: null } });
  assert.deepEqual((await right).turns.map((turn) => turn.id), ["R0", "R1"]);
  const memory = transport.diagnostics().memory;
  assert.equal(memory.fullRead.currentPageWireBytes, 0);
  assert.equal(memory.fullRead.peakPageWireBytes, Math.max(leftBytes + rightBytes, rightBytes + rightLastBytes));
  assert.equal(memory.fullRead.active, 0);
  assert.equal(memory.fullRead.completed, 1);
  assert.equal(memory.fullRead.failed, 1);
  assert.equal(memory.fullRead.currentUnknownPages, 0);
  assert.equal(memory.rpc["thread/read"].timeouts, 0);
});

test("queued Thread release is skipped when work starts before dispatch", async () => {
  const { child, transport } = await startedTransport({ maxBackgroundRequests: 1 });
  const reply = (request, result) => child.stdout.write(JSON.stringify({ id: request.id, result }) + "\n");
  const readWire = nextWrittenJson(child.stdin);
  const read = transport.request("thread/list");
  const readRequest = await readWire;
  let idle = true;
  const release = transport.request("thread/unsubscribe", { threadId: "a" }, { canUnsubscribe: () => idle });
  idle = false;
  reply(readRequest, { data: [] });
  assert.deepEqual(await read, { data: [] });
  assert.deepEqual(await release, { status: "skipped" });

  const turnWire = nextWrittenJson(child.stdin);
  const turn = transport.request("turn/start", { threadId: "a", input: [] });
  const request = await turnWire;
  assert.equal(request.method, "turn/start");
  reply(request, { turn: { id: "a2" } });
  assert.equal((await turn).turn.id, "a2");
});

test("in-flight Thread release orders same-Thread rejoin without delaying another Thread", async () => {
  const { child, transport } = await startedTransport();
  const observations = [];
  const requests = [];
  child.stdin.on("data", (chunk) => requests.push(JSON.parse(String(chunk))));
  const reply = (request, result) => child.stdout.write(JSON.stringify({ id: request.id, result }) + "\n");
  const release = transport.request("thread/unsubscribe", { threadId: "a" });
  const resumedWire = nextWrittenJson(child.stdin);
  const same = transport.request("turn/start", { threadId: "a", clientUserMessageId: "original-id" },
    { observeTiming: timing => observations.push(timing) });
  const other = transport.request("turn/start", { threadId: "b" });
  assert.deepEqual(requests.map(({ method, params }) => [method, params.threadId]),
    [["thread/unsubscribe", "a"], ["turn/start", "b"]]);
  assert.equal((await resumedWire).params.threadId, "b");
  reply(requests[1], { turn: { id: "b1" } });
  assert.equal((await other).turn.id, "b1");

  const rejoinWire = nextWrittenJson(child.stdin);
  reply(requests[0], { status: "unsubscribed" });
  assert.deepEqual(await release, { status: "unsubscribed" });
  const rejoin = await rejoinWire;
  assert.equal(rejoin.method, "thread/resume");
  assert.deepEqual(rejoin.params, { threadId: "a", excludeTurns: true });
  assert.equal(requests.length, 3);

  const sameWire = nextWrittenJson(child.stdin);
  reply(rejoin, { thread: { id: "a" } });
  const turn = await sameWire;
  assert.equal(turn.method, "turn/start");
  assert.deepEqual(turn.params, { threadId: "a", clientUserMessageId: "original-id" });
  reply(turn, { turn: { id: "a2" } });
  assert.equal((await same).turn.id, "a2");
  assert.deepEqual(observations.map(({ method, requestId, disposition }) => [method, requestId, disposition]),
    [["thread/resume", rejoin.id, "succeeded"], ["turn/start", turn.id, "succeeded"]]);
});

test("Thread rejoin failure does not send the pending turn and a later attempt can rejoin", async () => {
  const { child, transport } = await startedTransport();
  const requests = [];
  child.stdin.on("data", (chunk) => requests.push(JSON.parse(String(chunk))));
  const send = (payload) => child.stdout.write(JSON.stringify(payload) + "\n");
  const release = transport.request("thread/unsubscribe", { threadId: "a" });
  send({ id: requests[0].id, result: { status: "unsubscribed" } });
  await release;

  const badResumeWire = nextWrittenJson(child.stdin);
  const failed = transport.request("turn/start", { threadId: "a" });
  const badResume = await badResumeWire;
  assert.equal(badResume.method, "thread/resume");
  send({ id: badResume.id, error: { code: -32600, message: "resume unavailable" } });
  await assert.rejects(failed, (error) => error.deliveryOutcome === "not-sent" && !error.uncertain);
  assert.equal(requests.some(({ method }) => method === "turn/start"), false);

  const explicitWire = nextWrittenJson(child.stdin);
  const explicit = transport.request("thread/resume", { threadId: "a", excludeTurns: true, sandbox: "workspace-write" });
  const explicitResume = await explicitWire;
  assert.equal(explicitResume.method, "thread/resume");
  assert.equal(explicitResume.params.sandbox, "workspace-write");
  send({ id: explicitResume.id, result: { thread: { id: "a" } } });
  assert.deepEqual(await explicit, { thread: { id: "a" } });
});
