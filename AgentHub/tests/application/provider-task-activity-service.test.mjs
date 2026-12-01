import assert from "node:assert/strict";
import test from "node:test";

import { ProviderTaskActivityService } from "../../src/application/provider-task-activity-service.mjs";
import { resolveCodexTaskActivity } from "../../src/providers/codex/codex-runtime-owner.mjs";

function fixture({
  rolloutPath = "C:/rollout.jsonl",
  running = true,
  claudeSnapshot = null,
  claudeRuntime = { known: false, hasLiveProcess: true },
} = {}) {
  const events = [];
  const codexTransport = { running, pid: 77 };
  const service = new ProviderTaskActivityService({
    knownCodexRolloutPath: async (threadId) => {
      events.push(["known-path", threadId]);
      return rolloutPath;
    },
    codexRunning: () => codexTransport.running,
    codexPid: () => codexTransport.pid,
    ensureCodex: async () => {
      events.push(["ensure-codex"]);
      codexTransport.running = true;
    },
    readCodexThread: async (threadId, options) => {
      events.push(["read-thread", threadId, options]);
      return { thread: { path: "C:/discovered.jsonl", status: { type: "active" } } };
    },
    capturedCodexExecutionOwner: (threadId, turnId) => ({ threadId, turnId }),
    claudeTaskSnapshots: {
      read: async (threadId) => {
        events.push(["read-claude", threadId]);
        return claudeSnapshot;
      },
    },
    claudeRuntimeState: async (snapshot, options) => {
      events.push(["claude-runtime", snapshot?.sessionId ?? null, options]);
      return claudeRuntime;
    },
    readRolloutActivity: async (path) => {
      events.push(["read-rollout", path]);
      return { turns: [{ turnId: "turn-1", active: true }] };
    },
    selectActiveTurnId: () => "turn-1",
    resolveActivity: (source, context) => ({ source, context }),
  });
  return { service, events };
}

test("a retired Hub turn waits only for a current writer, including a real external owner", async () => {
  const { service } = fixture();
  const observed = { running: true, activeTurnIds: ["retired"], lastActivityAtMs: Date.now() };
  service.readAdmissionRolloutActivity = async () => ({ activity: observed });
  service.readRolloutActivity = async () => observed;
  service.isRetiredCodexTurn = (thread, turn) => thread === "arch" && turn === "retired";
  service.capturedCodexExecutionOwner = () => null;
  service.selectActiveTurnId = a => a.activeTurnIds[0];
  let status = "notLoaded";
  service.readCodexThread = async id => ({ thread: { id, path: "C:/rollout.jsonl", status: { type: status } } });
  let writers = [];
  let probeFails = false;
  service.resolveActivity = (source, options) => resolveCodexTaskActivity(source, {
    ...options, platform: "win32", probe: async () => {
      if (probeFails) throw new Error("Windows probe unavailable");
      return { rootProcessIds: writers, processes: [] };
    },
  });
  const target = { threadId: "arch" };
  const trace = (_stage, operation) => operation();
  for (const options of [{ admissionTrace: trace }, {}]) {
    assert.equal((await service.readCodex(target, options)).state, "inactive");
    writers = [123];
    assert.equal((await service.readCodex(target, options)).state, "active");
    writers = [];
    probeFails = true;
    assert.equal((await service.readCodex(target, options)).state, "unknown");
    probeFails = false;
    status = "active";
    assert.equal((await service.readCodex(target, options)).state, "active");
    status = "idle";
  }
  // A new turn in the same file retains its ordinary activity evidence.
  observed.activeTurnIds = ["retired", "new-turn"];
  assert.equal((await service.readCodex(target, { admissionTrace: trace })).state, "active");
  observed.activeTurnIds = ["retired"];
  service.readCodexThread = async () => ({ thread: { id: "another-thread", path: "C:/other.jsonl", status: { type: "idle" } } });
  assert.equal((await service.readCodex(target, { admissionTrace: trace })).state, "unknown");
});

test("negative writer probe rechecks the same retired rollout before opening admission", async () => {
  for (const [current, expected] of [
    [{ running: true, activeTurnIds: ["new-turn"] }, "active"],
    [{ sourceUnavailable: true }, "unknown"],
    [{ sourceKind: "compressed" }, "unknown"],
    [{ running: false }, "inactive"],
  ]) {
    const { service } = fixture();
    const retired = { running: true, activeTurnIds: ["old"] };
    const deadlines = [];
    let snapshot = retired;
    service.isRetiredCodexTurn = (_thread, turn) => turn === "old";
    service.readCodexThread = async id => ({ thread: { id, path: "C:/rollout.jsonl", status: { type: "idle" } } });
    service.readAdmissionRolloutActivity = async (path, thread, deadline) => {
      assert.equal(path, "C:/rollout.jsonl");
      assert.equal(thread, "arch");
      deadlines.push(deadline);
      return { activity: snapshot };
    };
    service.resolveActivity = async () => {
      snapshot = current;
      return { state: "inactive", executionOwner: null };
    };
    const result = await service.readCodex({ threadId: "arch" }, { admissionTrace: (_stage, operation) => operation() });
    assert.equal(result.state, expected);
    assert.equal(deadlines.length, 2);
    assert.equal(deadlines[0], deadlines[1]);
  }
});

test("ProviderTaskActivityService reads a known Codex rollout without starting another server", async () => {
  const state = fixture();
  const result = await state.service.readCodex({ threadId: "thread-1" });

  assert.deepEqual(state.events, [
    ["known-path", "thread-1"],
    ["read-rollout", "C:/rollout.jsonl"],
  ]);
  assert.equal(result.context.turnId, "turn-1");
  assert.equal(result.context.agentHubPid, 77);
  assert.deepEqual(result.context.capturedOwner, { threadId: "thread-1", turnId: "turn-1" });
});

test("ProviderTaskActivityService starts Codex only when discovery requires App Server", async () => {
  const state = fixture({ rolloutPath: "", running: false });
  const result = await state.service.readCodex({ threadId: "thread-2" });

  assert.deepEqual(state.events.slice(0, 3), [
    ["known-path", "thread-2"],
    ["ensure-codex"],
    ["read-thread", "thread-2", { fresh: true, includeTurns: false }],
  ]);
  assert.equal(result.source.threadStatus.type, "active");
  assert.equal(result.context.rolloutPath, "C:/discovered.jsonl");
});

test("fresh Codex recovery reads current provider status even with a known rollout", async () => {
  const state = fixture();
  const result = await state.service.readCodex({ threadId: "original" }, { forceFresh: true });
  assert.deepEqual(state.events, [
    ["known-path", "original"],
    ["read-thread", "original", { fresh: true, includeTurns: false }],
    ["read-rollout", "C:/discovered.jsonl"],
  ]);
  assert.equal(result.source.threadStatus.type, "active");
  assert.equal(result.context.forceFresh, true);
});

test("ProviderTaskActivityService resolves stale Claude transcript activity from external process evidence", async () => {
  const stale = { sessionId: "claude-stale", activityUnknown: true, active: false };
  const absent = fixture({
    claudeSnapshot: stale,
    claudeRuntime: {
      known: true,
      complete: true,
      hasLiveProcess: false,
      generation: 3,
      scannedAt: "2026-09-05T08:00:00.000Z",
      requestedAfterMs: 0,
    },
  });
  assert.deepEqual(await absent.service.readClaude({ threadId: "claude-stale" }), {
    state: "inactive",
    executionOwner: "external",
    processEvidence: {
      complete: true,
      generation: 3,
      scannedAt: "2026-09-05T08:00:00.000Z",
      requestedAfterMs: 0,
    },
  });

  const live = fixture({
    claudeSnapshot: stale,
    claudeRuntime: { known: true, hasLiveProcess: true },
  });
  assert.equal((await live.service.readClaude({ threadId: "claude-stale" })).state, "active");

  const unknown = fixture({ claudeSnapshot: stale });
  assert.deepEqual(await unknown.service.readClaude({ threadId: "claude-1" }), {
    state: "unknown",
    executionOwner: "external",
    processEvidence: {
      complete: false,
      generation: null,
      scannedAt: null,
      requestedAfterMs: 0,
    },
  });

  const inactive = fixture({ claudeSnapshot: null });
  assert.equal((await inactive.service.readClaude({ threadId: "claude-2" })).state, "inactive");
  assert.equal(inactive.events.some(([event]) => event === "claude-runtime"), false);
});

test("ProviderTaskActivityService force-fresh checks exact Claude identity despite cached transcript state", async () => {
  const state = fixture({
    claudeSnapshot: null,
    claudeRuntime: {
      known: false,
      complete: false,
      hasLiveProcess: true,
      generation: 9,
      scannedAt: "2026-09-05T08:00:01.000Z",
    },
  });
  const result = await state.service.readClaude({ threadId: "new-session" }, {
    forceFresh: true,
    notBeforeMs: 1_000,
  });
  assert.equal(result.state, "unknown");
  assert.deepEqual(state.events.at(-1), [
    "claude-runtime",
    "new-session",
    { forceFresh: true, notBeforeMs: 1_000 },
  ]);
});

test("deferred activity uses the admission reader and keeps unavailable evidence unknown", async () => {
  const { service, events } = fixture();
  service.readAdmissionRolloutActivity = async (path) => {
    events.push(["admission-read", path]);
    return { activity: { running: false }, timing: { queueWaitMs: 2, readMs: 3 } };
  };
  const stages = [];
  const admissionTrace = async (stage, run, describe) => {
    const result = await run();
    stages.push([stage, describe?.(result)]);
    return result;
  };
  assert.equal((await service.readCodex({ threadId: "original" }, { admissionTrace })).source.activity.running, false);
  assert.deepEqual(events, [["known-path", "original"], ["admission-read", "C:/rollout.jsonl"]]);
  assert.deepEqual(stages.map(([stage]) => stage),
    ["deferred-rollout-path", "deferred-rollout-read", "deferred-runtime-owner"]);
  assert.equal(stages[1][1].queueWaitMs, 2);

  service.readAdmissionRolloutActivity = async () => ({ activity: { sourceUnavailable: true } });
  assert.equal((await service.readCodex({ threadId: "original" }, { admissionTrace })).state, "active");

  service.knownCodexRolloutPath = () => null;
  service.readCodexThread = async (threadId, options) => {
    assert.equal(threadId, "original");
    assert.deepEqual(options, { fresh: true, includeTurns: false, priority: "interactive" });
    return { thread: { status: { type: "notLoaded" } } };
  };
  assert.equal((await service.readCodex({ threadId: "original" }, { admissionTrace })).state, "unknown");
});

test("deferred activity refuses a delayed read without consulting the idle resolver", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { service } = fixture();
  let started;
  let completeRead;
  const entered = new Promise((resolve) => { started = resolve; });
  service.readAdmissionRolloutActivity = () => new Promise((resolve) => {
    completeRead = resolve;
    started();
  });
  service.resolveActivity = () => assert.fail("a late read cannot certify idle");
  const read = service.readCodex({ threadId: "original" }, { admissionTrace: (_stage, operation) => operation() });
  await entered;
  const refusal = assert.rejects(read, { code: "ERR_DEFERRED_ACTIVITY_TIMEOUT" });
  context.mock.timers.tick(5_001);
  await refusal;
  completeRead({ activity: { running: false } });
});

test("compressed Codex admission requires fresh provider and native writer evidence", async () => {
  const { service, events } = fixture();
  const path = "C:/rollout.jsonl";
  const archived = { sourceKind: "compressed", sourceGeneration: "one", rolloutPath: path, archivePath: path + ".zst" };
  const admissionTrace = (_stage, operation) => operation();
  let provider = "notLoaded", holding = null, reads = 0, finalActivity = archived, appearsWithOwner = false;
  service.readCodexThread = async (id, options) => {
    events.push(["fresh", id, options.priority]);
    return { thread: { id, path, status: { type: provider } } };
  };
  service.readAdmissionRolloutActivity = async (sourcePath, threadId) => {
    assert.equal(sourcePath, path);
    assert.equal(threadId, "fixture");
    return { activity: ++reads === 2 ? finalActivity : archived };
  };
  service.resolveActivity = async ({ activity, threadStatus }, options) => {
    assert.equal(threadStatus.type, "notLoaded");
    if (!options.forceFresh) return { state: activity.running ? "active" : "inactive" };
    return { state: options.rolloutPath === holding || (appearsWithOwner && reads === 2 && options.rolloutPath === path)
      ? "active" : "inactive", executionOwner: "external" };
  };
  const read = async () => { reads = 0; return service.readCodex({ threadId: "fixture" }, { admissionTrace }); };
  assert.equal((await read()).state, "inactive");
  holding = archived.archivePath;
  assert.equal((await read()).state, "active");
  holding = path;
  assert.equal((await read()).state, "active");
  holding = null;
  finalActivity = { ...archived, sourceGeneration: "changed" };
  assert.equal((await read()).state, "unknown");
  finalActivity = { sourceKind: "plain", running: true };
  assert.equal((await read()).state, "active");
  finalActivity = { sourceKind: "plain", running: false };
  appearsWithOwner = true;
  assert.equal((await read()).state, "active");
  provider = "active";
  assert.equal((await read()).state, "active");
  provider = "unknown";
  assert.equal((await read()).state, "unknown");
  assert.ok(events.some((event) => event.join(":") === "fresh:fixture:interactive"));
});

test("a confirmed missing or invalid rollout returns an exact pause reason", async () => {
  const { service } = fixture({ rolloutPath: "" });
  service.readCodexThread = async (id) => ({ thread: { id, path: "C:/rollout.jsonl", status: { type: "notLoaded" } } });
  service.resolveActivity = () => assert.fail("unavailable source cannot infer idle");
  for (const [sourceIssue, waitReason] of [["missing", "codex-rollout-missing"],
    ["invalid", "codex-rollout-corrupt"], ["thread-mismatch", "codex-rollout-mismatch"], ["changed", undefined]]) {
    service.readAdmissionRolloutActivity = async () => ({ activity: { sourceUnavailable: true, sourceIssue } });
    const result = await service.readCodex({ threadId: "fixture" }, { admissionTrace: (_stage, operation) => operation() });
    assert.equal(result.state, "unknown");
    assert.equal(result.waitReason, waitReason);
  }
});


test("admission reads back an exact corrupt archive when thread/read cannot return a path", async () => {
  const { service } = fixture({ rolloutPath: "" });
  service.readAdmissionRolloutActivity = () => assert.fail("Codex did not return a path");
  const expected = "fixture-exact";
  const admissionTrace = (_stage, operation) => operation();
  const failure = (thread) => Object.assign(new Error(
    "failed to read thread: failed to read session metadata rollout-" + thread + ".jsonl: Unknown frame descriptor",
  ), { code: -32603 });
  service.readCodexThread = async () => { throw failure(expected); };
  assert.equal((await service.readCodex({ threadId: expected }, { admissionTrace })).waitReason, "codex-rollout-corrupt");
  service.readCodexThread = async () => { throw failure("other-thread"); };
  await assert.rejects(service.readCodex({ threadId: expected }, { admissionTrace }), { code: -32603 });
});


test("initial discovery of a materialized Codex path checks the new native owner", async () => {
  const archivePath = "C:/rollout.jsonl.zst", plainPath = "C:/rollout.jsonl";
  const { service } = fixture({ rolloutPath: archivePath });
  service.readCodexThread = async (id) => ({ thread: { id, path: plainPath, status: { type: "notLoaded" } } });
  const reads = [];
  service.readAdmissionRolloutActivity = async (path) => {
    reads.push(path);
    return { activity: path === archivePath
      ? { sourceKind: "compressed", sourceGeneration: "one", archivePath, rolloutPath: plainPath }
      : { sourceKind: "plain", rolloutPath: plainPath, running: false } };
  };
  const read = () => service.readCodex({ threadId: "fixture" }, { admissionTrace: (_stage, operation) => operation() });
  for (const state of ["active", "unknown"]) {
    service.resolveActivity = (_source, options) => {
      assert.equal(options.forceFresh, true);
      assert.equal(options.rolloutPath, plainPath);
      return { state, executionOwner: "external" };
    };
    assert.equal((await read()).state, state);
  }
  assert.deepEqual(reads, [archivePath, plainPath, archivePath, plainPath]);
});
