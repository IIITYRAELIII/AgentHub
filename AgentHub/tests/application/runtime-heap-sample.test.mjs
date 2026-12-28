import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { url } from "node:inspector";
import { Session } from "node:inspector/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { startHeapSample, summarizeHeapSample } from "../../src/application/runtime-heap-sample.mjs";
import { createCommandTraceComposition } from "../../src/composition/command-trace-composition.mjs";

const source = new URL("../../src/application/runtime-heap-sample.mjs", import.meta.url).href;
const node = (functionName, selfSize, children = [], url = source) =>
  ({ callFrame: { functionName, url }, selfSize, children });

test("heap sample attributes a byte once and retains only bounded Hub function names", () => {
  const profile = { head: node("SECRET", 10, [
    node("read", 30, [node("SECRET", 50, [], "node:fs"), node("write", 20)]),
    node("read", 3), node("SECRET payload", 10),
    node("SECRET", 5, [], new URL("../../src-other/x.mjs", import.meta.url).href),
  ], "file:///private/SECRET") };
  assert.deepEqual(summarizeHeapSample(profile), {
    sampledBytes: 128, unattributedBytes: 25,
    functions: [{ name: "read", bytes: 83 }, { name: "write", bytes: 20 }],
  });
  assert.equal(summarizeHeapSample({ head: node("main", 0,
    Array.from({ length: 60 }, (_, i) => node("allocate" + i, i))) }).functions.length, 20);
});

function fixture({ post, record } = {}) {
  const events = [], calls = [];
  let tick = 0, timeout, disconnected = 0;
  const sample = startHeapSample({
    trace: { recordBestEffort: record ?? (event => events.push(event)) }, instanceId: "test",
    now: () => tick,
    schedule: (callback, delay) => { timeout = { callback, delay }; return timeout; },
    cancel: () => { timeout.cancelled = true; },
    createSession: () => ({
      connect() {}, disconnect() { disconnected++; },
      async post(method) {
        calls.push(method);
        if (post) return post(method);
        return { profile: { head: node("read", 123) } };
      },
    }),
  });
  return { events, calls, sample, timeout, disconnected: () => disconnected, at: ms => { tick = ms; } };
}

test("ten minutes, bounded reads after major GC, no collection command and no late restart", async () => {
  const f = fixture();
  await setImmediate();
  const gc = { lagMs: 2, heapBytes: 456 };
  for (const ms of [100, 500, 60_100]) {
    f.at(ms);
    f.sample.afterMajorGc(gc, ms);
    await setImmediate();
  }
  assert.equal(f.timeout.delay, 600_000);
  f.at(f.timeout.delay);
  f.timeout.callback();
  f.sample.afterMajorGc(gc, 999);
  f.sample.stop();
  assert.equal(f.disconnected(), 1);
  assert.deepEqual(f.calls, ["HeapProfiler.startSampling", "HeapProfiler.getSamplingProfile", "HeapProfiler.getSamplingProfile"]);
  assert.deepEqual(f.events.map(e => e.metadata.majorCount), [undefined, 100, 60_100, undefined]);
  assert.equal(f.events[1].metadata.sampledBytes, 123);
  assert.equal(f.events[1].metadata.lagMs, 2);
  assert.equal(f.events.at(-1).metadata.elapsedMs, 600_000);
});

test("sampling failure and shutdown do not expose errors, keep timers or publish stale results", async () => {
  const f = fixture({ post() { throw new Error("SECRET"); } });
  await setImmediate();
  assert.equal(f.events.at(-1).outcome, "failed");
  assert.doesNotMatch(JSON.stringify(f.events), /SECRET/);
  assert.equal(f.timeout.cancelled, true);
  assert.equal(f.disconnected(), 1);
  const failedRead = fixture({ post(method) {
    if (method.endsWith("getSamplingProfile")) throw new Error("SECRET");
  } });
  await setImmediate();
  await failedRead.sample.afterMajorGc({}, 1);
  assert.equal(failedRead.events.at(-1).outcome, "failed");
  assert.doesNotMatch(JSON.stringify(failedRead.events), /SECRET/);
  assert.equal(failedRead.disconnected(), 1);
  const pending = Promise.withResolvers();
  const g = fixture({ post: method => method.endsWith("getSamplingProfile") ? pending.promise : {} });
  await setImmediate();
  g.sample.afterMajorGc({}, 1);
  g.sample.stop();
  pending.resolve({ profile: { head: node("read", 1) } });
  await setImmediate();
  assert.equal(g.events.length, 2);
  assert.equal(g.events.at(-1).outcome, "unknown");
  const h = fixture({ record() { throw new Error("dropped"); } });
  await setImmediate();
  h.sample.stop();
  assert.equal(h.disconnected(), 1);
});

test("only the next dev launch samples locally and persists its lifecycle in the existing trace", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-heap-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const request = path.join(dataDir, "dev-heap-sample.once");
  const repository = path.join(dataDir, "repo");
  await writeFile(request, repository);
  const before = url();
  const commit = "a".repeat(40);
  const dev = "local-branch-" + commit + "-9c24f45a7ea9e466";
  const directory = path.join(dataDir, "local-window");
  await mkdir(directory);
  for (const [instanceId, releaseId, ref, repo = repository] of [
    ["release", "release-1", "refs/heads/dev"],
    ["missing", dev], ["malformed", dev],
    ["other-repo", dev, "refs/heads/dev", path.join(dataDir, "other")],
    ["upper", dev, "refs/heads/Dev"],
    ["other-launch", dev, "refs/heads/dev"],
    ["first", dev, "refs/heads/dev"], ["second", dev, "refs/heads/dev"],
  ]) {
    const localStartOperationId = randomUUID();
    const file = path.join(directory, localStartOperationId + ".json");
    if (instanceId === "malformed") await writeFile(file, "{");
    if (ref) {
      const action = "launch-branch-after-turns";
      const key = createHash("sha256").update(JSON.stringify([action, { repository: repo, ref, commit }])).digest("hex");
      await writeFile(file, JSON.stringify({
        id: instanceId === "other-launch" ? randomUUID() : localStartOperationId,
        action, key, release: releaseId, commit,
      }));
    }
    const trace = createCommandTraceComposition({
      dataDir, instanceId, releaseId, localStartOperationId, readHealth: () => ({}),
    });
    try {
      await trace.initialize();
      assert.equal(existsSync(request), !["first", "second"].includes(instanceId), instanceId);
      assert.equal(url(), before);
    } finally { await trace.close(); }
  }
  const db = new DatabaseSync(path.join(dataDir, "command-traces.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT command_id, outcome FROM command_trace_spans WHERE stage='runtime-heap-sample' ORDER BY sequence").all();
    assert.deepEqual(rows.filter(r => r.outcome === "started").map(r => r.command_id), ["runtime:first"]);
    assert.equal(rows.at(-1).outcome, "unknown");
    assert.ok(rows.every(r => r.command_id === "runtime:first"));
  } finally { db.close(); }
  const session = new Session();
  session.connect();
  try { await assert.rejects(session.post("HeapProfiler.getSamplingProfile"), /not started/); }
  finally { session.disconnect(); }
});
