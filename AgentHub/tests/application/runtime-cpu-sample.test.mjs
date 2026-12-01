import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createCommandTraceComposition } from "../../src/composition/command-trace-composition.mjs";
import { createRuntimeCpuSample, summarizeRuntimeCpuProfile } from "../../src/application/runtime-cpu-sample.mjs";
import { createRuntimePerformanceSampler } from "../../src/application/runtime-performance-sampler.mjs";

const profile = { nodes: [
  { id: 1, children: [2], callFrame: { functionName: "(root)", url: "" } },
  { id: 2, children: [3], callFrame: { functionName: "project", url: new URL("../../src/application/runtime-cpu-sample.mjs", import.meta.url).href, lineNumber: 10 } },
  { id: 3, callFrame: { functionName: "private prompt", url: "file:///C:/private/secret.js", lineNumber: 20 } },
], samples: [2, 2, 3], timeDeltas: [10000, 10000, 10000] };

test("CPU profile retains bounded code locations and rejects external source/name content", () => {
  const result = summarizeRuntimeCpuProfile(profile);
  assert.equal(result.sampledMs, 30);
  assert.equal(result.hotspots[0].stack[0].file, "src/application/runtime-cpu-sample.mjs");
  assert.equal(result.hotspots[1].stack[0].file, "external");
  assert.equal(result.hotspots[1].stack[0].function, "(anonymous)");
  assert.doesNotMatch(JSON.stringify(result), /private|secret|file:|C:/u);
  assert.equal(result.hotspots[1].stack[1].function, "project");
  const large = summarizeRuntimeCpuProfile({ ...profile, samples: Array(50001).fill(2), timeDeltas: Array(50001).fill(10000) });
  assert.equal(large.samples, 50000);
  assert.equal(large.truncated, true);
});

function fakeSession({ fail = "", held = "" } = {}) {
  const calls = [], callbacks = [];
  return { calls, callbacks, disconnected: 0,
    connect() { calls.push("connect"); },
    disconnect() { this.disconnected += 1; },
    post(method, params, callback) {
      calls.push(method);
      if (method === held) callbacks.push(() => callback(null, {}));
      else callback(method === fail ? new Error("private failure") : null, method === "Profiler.stop" ? { profile } : {});
    },
  };
}

test("existing health sampler coalesces overlapping ticks and shutdown finishes the sample", async () => {
  const session = fakeSession(), spans = [];
  let callback, cleared = false, healthLoop = 100;
  const sample = createRuntimeCpuSample({ instanceId: "one", trace: { recordBestEffort: x => spans.push(x) },
    createSession: () => session, setTimeoutImpl: fn => ({ unref() {}, fn }), clearTimeoutImpl: () => { cleared = true; } });
  const sampler = createRuntimePerformanceSampler({ instanceId: "one", trace: { recordBestEffort() {} },
    readHealth: () => ({ diagnostics: { process: { eventLoopDelayP95Ms: healthLoop } } }), cpuSample: sample,
    setIntervalImpl: fn => { callback = fn; return { unref() {} }; }, clearIntervalImpl() {} });
  sampler.start(); callback();
  assert.deepEqual(session.calls, []);
  healthLoop = 2200; callback(); callback();
  assert.deepEqual(session.calls, ["connect", "Profiler.enable", "Profiler.setSamplingInterval", "Profiler.start"]);
  await sampler.stop();
  assert.equal(cleared, true);
  assert.equal(session.disconnected, 1);
  assert.equal(spans.filter(x => x.stage === "runtime-cpu-sample" && x.outcome === "started").length, 1);
  assert.equal(spans.find(x => x.stage === "runtime-cpu-sample" && x.outcome === "succeeded").metadata.interrupted, true);
  assert.equal(spans.filter(x => x.stage === "runtime-cpu-hotspot").length, 2);
  assert.doesNotMatch(JSON.stringify(spans), /private|secret/u);
});

test("profiler setup failure and shutdown-before-start close the session and prevent reuse after shutdown", async () => {
  for (const options of [{ fail: "Profiler.start" }, { held: "Profiler.enable" }]) {
    const session = fakeSession(options), spans = [];
    const sample = createRuntimeCpuSample({ instanceId: "failure", trace: { recordBestEffort: x => spans.push(x) }, createSession: () => session });
    const result = sample.start({ eventLoopDelayP95Ms: 3000 });
    await sample.stop();
    session.callbacks.forEach(fn => fn());
    await result;
    sample.start({ eventLoopDelayP95Ms: 4000 });
    assert.equal(session.disconnected, 1);
    assert.equal(spans.filter(x => x.stage === "runtime-cpu-sample" && x.outcome !== "started").length, 1);
  }
});

test("a fresh overrun after cooldown opens a new sample without replaying skipped ticks", async () => {
  let now = 0;
  const sessions = [], spans = [], timers = [];
  const clock = () => 1_000_000 + now;
  const lateTick = () => ({
    intervalOverrunMs: 3000, tickMonotonicMs: now,
    windowStartedAtMs: clock() - 13_000, windowEndedAtMs: clock(),
  });
  const sample = createRuntimeCpuSample({
    instanceId: "repeat", monotonicClock: () => now, clock,
    trace: { recordBestEffort: span => spans.push(span) },
    createSession: () => { const session = fakeSession(); sessions.push(session); return session; },
    setTimeoutImpl: fn => { const timer = { unref() {}, fn }; timers.push(timer); return timer; },
    clearTimeoutImpl() {},
  });

  const first = sample.start({ eventLoopDelayP95Ms: 2500 });
  now = 13_000;
  assert.equal(sample.start(lateTick()), first);
  assert.equal(sessions.length, 1);
  now = 15_000;
  timers[0].fn();
  await first;

  now = 74_999;
  const skipped = lateTick();
  sample.start(skipped);
  now = 75_000;
  sample.start(skipped);
  sample.start({ eventLoopDelayP95Ms: 2500 });
  assert.equal(sessions.length, 1);

  const fresh = lateTick();
  const second = sample.start(fresh);
  assert.equal(sessions.length, 2);
  assert.notEqual(second, first);
  timers[0].fn();
  assert.equal(sessions[1].calls.includes("Profiler.stop"), false);
  await sample.stop();
  now += 120_000;
  sample.start(lateTick());
  assert.equal(sessions.length, 2);
  assert.deepEqual(sessions.map(session => session.disconnected), [1, 1]);

  const starts = spans.filter(span => span.stage === "runtime-cpu-sample" && span.outcome === "started");
  assert.equal(new Set(starts.map(span => span.metadata.operationSpanId)).size, 2);
  assert.equal(starts[1].metadata.windowEndedAtMs, fresh.windowEndedAtMs);
  for (const start of starts) {
    const related = spans.filter(span => span.metadata.operationSpanId === start.metadata.operationSpanId);
    assert.deepEqual(related.filter(span => span.stage === "runtime-cpu-sample").map(span => span.outcome),
      ["started", "succeeded"]);
    assert.equal(related.filter(span => span.stage === "runtime-cpu-hotspot").length, 2);
    assert.ok(related.every(span => span.commandId === "runtime:repeat"));
  }
});

test("native internal profiler runs without a network inspector endpoint and emits bounded summaries", async () => {
  const spans = [], keepAlive = setInterval(() => {}, 1000);
  const before = (await import("node:inspector")).url();
  try {
    const sample = createRuntimeCpuSample({ instanceId: "native", durationMs: 50,
      trace: { recordBestEffort: x => spans.push(x) } });
    await sample.start({ eventLoopDelayP95Ms: 2500 });
    assert.equal((await import("node:inspector")).url(), before);
    assert.equal(spans.find(x => x.stage === "runtime-cpu-sample" && x.outcome === "succeeded").metadata.targetDurationMs, 50);
    for (const span of spans) assert.ok(Buffer.byteLength(JSON.stringify(span.metadata)) < 16384);
  } finally { clearInterval(keepAlive); }
});

test("repeated CPU samples and setup failure survive the existing SQLite worker and reopen", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "cpu-trace-worker-"));
  const composition = createCommandTraceComposition({ dataDir });
  try {
    await composition.initialize();
    let now = 0, expire;
    const repeat = createRuntimeCpuSample({ instanceId: "repeat", trace: composition.service,
      monotonicClock: () => now, createSession: () => fakeSession(),
      setTimeoutImpl: fn => { expire = fn; return { unref() {} }; }, clearTimeoutImpl() {} });
    const first = repeat.start({ eventLoopDelayP95Ms: 2500 });
    now = 15_000;
    expire();
    await first;
    now = 75_000;
    repeat.start({ intervalOverrunMs: 3000, tickMonotonicMs: now,
      windowStartedAtMs: 60_000, windowEndedAtMs: 73_000 });
    await repeat.stop();

    const fail = createRuntimeCpuSample({ instanceId: "failure", trace: composition.service,
      createSession: () => fakeSession({ fail: "Profiler.start" }) });
    await fail.start({ eventLoopDelayP95Ms: 2500 });
    await composition.close();
    const db = new DatabaseSync(path.join(dataDir, "command-traces.sqlite"), { readOnly: true });
    try {
      const rows = db.prepare("SELECT command_id, stage, outcome, metadata_json FROM command_trace_spans ORDER BY sequence").all();
      const repeated = rows.filter(row => row.command_id === "runtime:repeat");
      const starts = repeated.filter(row => row.outcome === "started");
      const groups = starts.map(row => JSON.parse(row.metadata_json).operationSpanId);
      assert.equal(new Set(groups).size, 2);
      for (const group of groups) {
        const related = repeated.filter(row => JSON.parse(row.metadata_json).operationSpanId === group);
        assert.deepEqual(related.filter(row => row.stage === "runtime-cpu-sample").map(row => row.outcome),
          ["started", "succeeded"]);
        assert.equal(related.filter(row => row.stage === "runtime-cpu-hotspot").length, 2);
      }
      assert.deepEqual(rows.filter(row => row.command_id === "runtime:failure").map(row => row.outcome),
        ["started", "failed"]);
      assert.doesNotMatch(JSON.stringify(rows), /private|secret|file:\/\/\/C:/u);
    } finally { db.close(); }
  } finally { await composition.close(); await rm(dataDir, { recursive: true, force: true }); }
});

test("a late health interval starts one post-stall CPU sample without a p95 rise", async () => {
  const session = fakeSession(), spans = [];
  let callback, now = 0;
  const trace = { recordBestEffort: span => spans.push(span) };
  const cpuSample = createRuntimeCpuSample({ instanceId: "late", trace,
    createSession: () => session, clock: () => 1000 + now, monotonicClock: () => now,
    setTimeoutImpl: () => ({ unref() {} }), clearTimeoutImpl() {} });
  const sampler = createRuntimePerformanceSampler({ instanceId: "late", trace, cpuSample,
    readHealth: () => ({ diagnostics: { process: { eventLoopDelayP95Ms: 40, eventLoopDelayMaxMs: 30800 } } }),
    clock: () => 1000 + now, monotonicClock: () => now,
    setIntervalImpl: fn => { callback = fn; return { unref() {} }; }, clearIntervalImpl() {} });
  sampler.start();
  now = 10000;
  callback();
  assert.deepEqual(session.calls, []);
  now = 40200;
  callback();
  now = 60200;
  callback();
  await sampler.stop();
  const health = spans.filter(row => row.stage === "runtime-health")[1];
  assert.equal(health.metadata.intervalOverrunMs, 20200);
  assert.equal(health.metadata.windowStartedAtMs, 11000);
  assert.equal(health.metadata.windowEndedAtMs, 41200);
  const starts = spans.filter(row => row.stage === "runtime-cpu-sample" && row.outcome === "started");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].commandId, health.commandId);
  assert.equal(starts[0].metadata.windowEndedAtMs, 41200);
  assert.equal(starts[0].metadata.startedAtMs, 41200);
  assert.equal(starts[0].metadata.intervalOverrunMs, 20200);
  assert.equal(session.disconnected, 1);
});

test("a fresh health overrun still starts a sample after a wall clock rollback", async () => {
  let wall = 1_000_000, monotonic = 0, tick, expire;
  const traceRows = [];
  const trace = { recordBestEffort: row => traceRows.push(row) };
  const clock = () => wall;
  const monotonicClock = () => monotonic;
  const instanceId = "clock-rollback";
  const cpuSample = createRuntimeCpuSample({ trace, instanceId, clock, monotonicClock,
    createSession: () => fakeSession(),
    setTimeoutImpl: fn => { expire = fn; return { unref() {} }; }, clearTimeoutImpl() {} });
  const sampler = createRuntimePerformanceSampler({ trace, instanceId, clock, monotonicClock, cpuSample,
    readHealth: () => ({ diagnostics: { process: { eventLoopDelayP95Ms: 2500 } } }),
    setIntervalImpl: fn => { tick = fn; return { unref() {} }; }, clearIntervalImpl() {} });
  const starts = () => traceRows.filter(row => row.stage === "runtime-cpu-sample" && row.outcome === "started");
  const advance = (elapsed, wallElapsed = elapsed) => {
    monotonic += elapsed;
    wall += wallElapsed;
    tick();
  };

  sampler.start();
  advance(12_000);
  assert.equal(starts().length, 1);
  monotonic += 15_000;
  wall += 15_000;
  expire();
  advance(10_000, -120_000);
  for (let tickIndex = 0; tickIndex < 5; tickIndex += 1) advance(10_000);
  assert.equal(starts().length, 1);

  const windowStartedAtMs = wall;
  advance(12_000);
  assert.equal(starts().length, 2);
  const [first, second] = starts().map(row => row.metadata);
  assert.equal(second.intervalOverrunMs, 2000);
  assert.equal(second.windowStartedAtMs, windowStartedAtMs);
  assert.equal(second.windowEndedAtMs, wall);
  assert.ok(second.windowEndedAtMs < first.windowEndedAtMs);
  await sampler.stop();
});
