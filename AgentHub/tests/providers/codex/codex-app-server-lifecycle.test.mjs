import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import { AGENT_HUB_VERSION } from "../../../src/infrastructure/filesystem/agent-hub-package.mjs";
import { CodexAppServerLifecycle } from "../../../src/providers/codex/codex-app-server-lifecycle.mjs";
import { RuntimeResourceRegistry } from "../../../src/runtime/runtime-resource-registry.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function fixture(overrides = {}) {
  const events = [];
  const lifecycle = new CodexAppServerLifecycle({
    resolveExecutable: async () => "codex",
    unavailableMcpOverrides: async () => ({ disabled: [], args: [] }),
    executableArgs: [],
    projectRoot: () => process.cwd(),
    stopProcessTree: async () => {},
    onMessage: () => {},
    rpcTimeoutMs: 1_000,
    isStopping: overrides.isStopping ?? (() => false),
    providerSelected: overrides.providerSelected ?? (() => true),
    activeRuns: overrides.activeRuns ?? (() => []),
    setStage: (...args) => events.push(["stage", ...args]),
    recoverRuns: async () => events.push(["recover"]),
    startTyping: () => events.push(["typing"]),
    attachSelectedThread: async () => events.push(["attach"]),
    onStartupSuccess: overrides.onStartupSuccess,
    onStartupFailure: overrides.onStartupFailure,
    onInitializationPending: overrides.onInitializationPending,
    onInitializationFailure: overrides.onInitializationFailure,
    scheduleRetry: (...args) => events.push(["retry", ...args]),
    logger: { log: (...args) => events.push(["log", ...args]), error: (...args) => events.push(["error", ...args]) },
  });
  const lifecycleTransport = lifecycle.transport;
  lifecycle.transport = {
    running: true,
    pid: 17,
    generation: 1,
    initialize: async (params) => {
      events.push(["initialize", params]);
      return { newlyInitialized: true };
    },
    notify: (...args) => events.push(["notify", ...args]),
    start: async () => events.push(["start"]),
    stop: async () => events.push(["stop"]),
    request: async (...args) => {
      events.push(["request", ...args]);
      return {};
    },
    readThread: (...args) => events.push(["read", ...args]),
    invalidateThreadRead: (...args) => events.push(["invalidate", ...args]),
    respond: (...args) => events.push(["respond", ...args]),
  };
  return {
    lifecycle,
    events,
    timeout: (event) => lifecycleTransport.onTimeout(event),
    exit: (event) => lifecycleTransport.onExit(event),
  };
}

function spawnableChild() {
  const child = new EventEmitter();
  child.pid = 42;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  queueMicrotask(() => child.emit("spawn"));
  return child;
}

test("automatic prepared activation fences one original RPC without restoring an old Thread", async () => {
  const { lifecycle, events } = fixture();
  const initialized = deferred();
  lifecycle.transport.initialize = async () => { await initialized.promise; return { newlyInitialized: true }; };
  lifecycle.transport.pending = new Map(); lifecycle.transport.requestQueues = { interactive: [], background: [] };
  const apply = lifecycle.applyPreparedUpdate();
  const original = { clientId: "original-command" };
  const request = lifecycle.request("turn/start", original);
  assert.equal(events.filter(([name]) => name === "request").length, 0);
  initialized.resolve();
  assert.equal(await apply, true); await request;
  assert.equal(events.filter(([name]) => name === "recover").length, 0);
  const calls = events.filter(([name]) => name === "request");
  assert.equal(calls.length, 1); assert.equal(calls[0][2], original);
  assert.deepEqual(events.filter(([name]) => ["start", "stop", "attach"].includes(name)).map(([name]) => name), ["stop", "start"]);
});

test("rolling back to the last-known-good executable is not a prepared activation", async () => {
  let attempts = 0;
  const { lifecycle } = fixture({ onStartupFailure: async () => true });
  lifecycle.transport.initialize = async () => {
    if (++attempts === 1) throw new Error("candidate unavailable");
    return { newlyInitialized: true };
  };
  assert.equal(await lifecycle.applyPreparedUpdate(), false);
  assert.equal(attempts, 2);
});

test("automatic activation refuses live work, pending RPC and stopping; lost transport alone keeps exact recovery ownership", async () => {
  const stopped = fixture({ isStopping: () => true });
  assert.equal(await stopped.lifecycle.applyPreparedUpdate(), false); assert.deepEqual(stopped.events, []);
  const run = { provider: "codex", threadId: "original-thread", turnId: "original-turn", clientId: "original-input", status: "running" };
  const { lifecycle, events } = fixture({ activeRuns: () => [run] });
  assert.equal(await lifecycle.applyPreparedUpdate(), false);
  assert.deepEqual(events, []);
  lifecycle.transport.running = false;
  lifecycle.transport.pending = new Map([["in-flight", {}]]);
  assert.equal(await lifecycle.applyPreparedUpdate(), false);
  lifecycle.transport.pending.clear();
  const before = structuredClone(run);
  assert.equal(await lifecycle.applyPreparedUpdate(), true);
  assert.equal(events.filter(([name]) => name === "recover").length, 0);
  assert.deepEqual(run, before);
  assert.equal(events.filter(([name, method]) => name === "request" && method === "turn/start").length, 0);
});

test("Codex App Server lifecycle initializes the transport and selected thread", async () => {
  const { lifecycle, events } = fixture();
  await lifecycle.initialize();
  assert.equal(lifecycle.running, true);
  assert.equal(lifecycle.pid, 17);
  assert.deepEqual(events.map(([name]) => name), ["initialize", "notify", "attach"]);
  assert.equal(events[0][1].clientInfo.version, AGENT_HUB_VERSION);
});

test("a custody bind failure after spawn closes only the newly created child before refusing startup", async () => {
  let kills = 0;
  const child = spawnableChild(); child.kill = () => { kills += 1; };
  const runtime = new CodexAppServerLifecycle({ resolveExecutable: async () => "fixture",
    unavailableMcpOverrides: async () => ({ disabled: [], args: [] }), executableArgs: [], projectRoot: () => process.cwd(),
    spawnProcess: () => child, bindSpawnedProcess: () => { throw new Error("custody disappeared"); },
    logger: { error() {} }, isStopping: () => false, rpcTimeoutMs: 1000 });
  await assert.rejects(runtime.start(), /custody disappeared/u);
  assert.equal(kills, 1); assert.equal(runtime.running, false);
});

for (const phase of ["executable verification", "last-known-good decision"]) {
  test(`restart close fences app-server launch during ${phase}`, async () => {
    const entered = deferred();
    const release = deferred();
    const waitsForVerification = phase === "executable verification";
    let stopping = false;
    let spawned = 0;
    let selections = 0;
    let failureCallbacks = 0;
    const logger = { error() {} };
    const lifecycle = new CodexAppServerLifecycle({
      async resolveExecutable() {
        selections += 1;
        if (!waitsForVerification && selections === 1) throw new Error("fixture candidate unavailable");
        return "fixture";
      },
      async verifyExecutableForLaunch(command) {
        if (waitsForVerification) {
          entered.resolve();
          await release.promise;
        }
        return command;
      },
      async onStartupFailure() {
        failureCallbacks += 1;
        if (!waitsForVerification) {
          entered.resolve();
          await release.promise;
        }
        return !waitsForVerification;
      },
      isStopping: () => stopping,
      unavailableMcpOverrides: async () => ({ disabled: [], args: [] }),
      executableArgs: [],
      projectRoot: () => process.cwd(),
      spawnProcess: () => {
        spawned += 1;
        return spawnableChild();
      },
      logger,
    });
    const start = lifecycle.start();
    const finished = start.then(() => null, error => error);
    await entered.promise;
    stopping = true;
    const resources = new RuntimeResourceRegistry({
      logger,
      phaseTimeoutMs: waitsForVerification ? 10 : 1000,
      close: [{ name: "Codex App Server", run: measure => lifecycle.stop({ measure }) }],
    });
    const close = await resources.close({ reason: "restart", measure: (_stage, action) => action() });
    release.resolve();
    assert.equal(close.ok, !waitsForVerification);
    if (waitsForVerification) assert.equal(close.failures[0].error.name, "LifecycleOperationTimeoutError");
    assert.match((await finished)?.message ?? "", /Hub is stopping/u);
    assert.equal(selections, 1);
    assert.equal(failureCallbacks, waitsForVerification ? 0 : 1);
    assert.equal(spawned, 0);
    assert.equal(lifecycle.running, false);
  });
}

test("Codex App Server lifecycle owns crash recovery", async () => {
  const { lifecycle, events } = fixture();
  await lifecycle.restartAfterCrash();
  assert.deepEqual(events.map(([name]) => name), ["start", "initialize", "notify"]);
});

test("Codex App Server lifecycle retries once with last-known-good after candidate startup failure", async () => {
  const failures = [];
  let initializeCount = 0;
  const { lifecycle, events } = fixture({
    onStartupFailure: async (error) => {
      failures.push(error.message);
      return true;
    },
    onStartupSuccess: async () => events.push(["startup-success"]),
  });
  lifecycle.transport.initialize = async () => {
    initializeCount += 1;
    events.push(["initialize", initializeCount]);
    if (initializeCount === 1) throw new Error("candidate protocol rejected");
    return { newlyInitialized: true };
  };

  const initialized = await lifecycle.initialize();

  assert.equal(initialized.rolledBack, true);
  assert.deepEqual(failures, ["candidate protocol rejected"]);
  assert.deepEqual(events.map(([name]) => name), [
    "initialize", "error", "stop", "start", "initialize", "notify", "attach", "startup-success",
  ]);
});

test("Codex App Server lifecycle rolls back when candidate process cannot start", async () => {
  const failures = [];
  let starts = 0;
  const { lifecycle, events } = fixture({
    onStartupFailure: async (error) => {
      failures.push(error.message);
      return true;
    },
    onStartupSuccess: async () => events.push(["startup-success"]),
  });
  lifecycle.transport.start = async () => {
    starts += 1;
    events.push(["start", starts]);
    if (starts === 1) throw new Error("candidate executable would not start");
  };

  await lifecycle.start();
  const initialized = await lifecycle.initialize();

  assert.equal(initialized.rolledBack, true);
  assert.deepEqual(failures, ["candidate executable would not start"]);
  assert.deepEqual(events.map(([name]) => name), [
    "start", "error", "stop", "start", "initialize", "notify", "attach", "startup-success",
  ]);
});

test("Codex App Server lifecycle blocks an unverified executable before spawn", async () => {
  const events = [];
  const lifecycle = new CodexAppServerLifecycle({
    resolveExecutable: async () => { events.push("resolve"); return "C:/candidate/codex.exe"; },
    unavailableMcpOverrides: async () => { events.push("mcp"); return { disabled: [], args: [] }; },
    verifyExecutableForLaunch: async () => { events.push("verify"); throw new Error("identity changed"); },
    spawnProcess: () => { events.push("spawn"); return spawnableChild(); },
    executableArgs: [],
    projectRoot: () => process.cwd(),
    stopProcessTree: async () => {},
    onMessage: () => {},
    onStartupFailure: async () => false,
    rpcTimeoutMs: 1_000,
    isStopping: () => false,
    providerSelected: () => true,
    activeRuns: () => [],
    logger: { log: () => {}, error: () => {} },
  });

  await assert.rejects(lifecycle.start(), /identity changed/u);
  assert.deepEqual(events, ["resolve", "mcp", "verify"]);
});

test("Codex App Server lifecycle spawns only verified last-known-good after launch mismatch", async () => {
  const commands = ["C:/candidate/codex.exe", "C:/lkg/codex.exe"];
  const spawned = [];
  const verified = [];
  let stopping = false;
  const lifecycle = new CodexAppServerLifecycle({
    resolveExecutable: async () => commands.shift(),
    unavailableMcpOverrides: async () => ({ disabled: [], args: [] }),
    verifyExecutableForLaunch: async (command) => {
      verified.push(command);
      if (command.includes("candidate")) throw new Error("candidate identity changed");
      return command;
    },
    spawnProcess: (command) => { spawned.push(command); return spawnableChild(); },
    executableArgs: [],
    projectRoot: () => process.cwd(),
    stopProcessTree: async () => {},
    onMessage: () => {},
    onStartupFailure: async () => true,
    rpcTimeoutMs: 1_000,
    isStopping: () => stopping,
    providerSelected: () => true,
    activeRuns: () => [],
    logger: { log: () => {}, error: () => {} },
  });

  await lifecycle.start();
  assert.deepEqual(verified, ["C:/candidate/codex.exe", "C:/lkg/codex.exe"]);
  assert.deepEqual(spawned, ["C:/lkg/codex.exe"]);
  stopping = true;
  await lifecycle.stop();
});

test("Codex App Server lifecycle bounds candidate and rollback process start failures", async () => {
  const failures = [];
  const { lifecycle } = fixture({
    onStartupFailure: async (error) => {
      failures.push(error.message);
      return failures.length === 1;
    },
  });
  lifecycle.transport.start = async () => {
    throw new Error(failures.length === 0 ? "candidate spawn failed" : "rollback spawn failed");
  };

  await assert.rejects(lifecycle.start(), (error) => {
    assert.equal(error instanceof AggregateError, true);
    assert.match(error.message, /rollback spawn failed/u);
    return true;
  });
  assert.deepEqual(failures, ["candidate spawn failed", "rollback spawn failed"]);
});

test("Codex App Server lifecycle reports aggregate failure when candidate and rollback both fail", async () => {
  const failures = [];
  const { lifecycle } = fixture({
    onStartupFailure: async (error) => {
      failures.push(error.message);
      return failures.length === 1;
    },
  });
  lifecycle.transport.initialize = async () => {
    throw new Error(failures.length === 0 ? "candidate failed" : "rollback failed");
  };

  await assert.rejects(lifecycle.initialize(), (error) => {
    assert.equal(error instanceof AggregateError, true);
    assert.match(error.message, /rollback failed/u);
    return true;
  });
  assert.deepEqual(failures, ["candidate failed", "rollback failed"]);
});

test("Codex App Server lifecycle keeps a healthy server after one background read timeout", async () => {
  const { events, timeout } = fixture();
  await timeout({ method: "thread/read", timeoutMs: 1_000, generation: 1 });

  assert.deepEqual(events.map(([name]) => name), ["error", "request", "log"]);
  assert.deepEqual(events[1], ["request", "thread/list", { limit: 1 }, {
    timeoutMs: 1_000,
    priority: "interactive",
  }]);
  assert.equal(events.some(([name]) => name === "stop"), false);
});

test("Codex App Server lifecycle ignores unrelated timeouts while its health check is pending", async () => {
  const { lifecycle, events, timeout } = fixture();
  const healthCheck = deferred();
  lifecycle.transport.request = (...args) => {
    events.push(["request", ...args]);
    return healthCheck.promise;
  };

  const checking = timeout({ id: 41, method: "thread/read", timeoutMs: 1_000, generation: 1 });
  await timeout({ id: 42, method: "thread/turns/list", timeoutMs: 1_000, generation: 1 });

  assert.equal(events.some(([name]) => name === "stop"), false);
  healthCheck.resolve({});
  await checking;

  assert.deepEqual(events.map(([name]) => name), ["error", "request", "log"]);
});

test("Codex App Server lifecycle restarts only after its follow-up health check times out", async () => {
  const { lifecycle, events, timeout } = fixture();
  lifecycle.transport.request = async (...args) => {
    events.push(["request", ...args]);
    await timeout({ id: 52, method: "thread/list", timeoutMs: 1_000, generation: 1 });
    throw new Error("health check timed out");
  };

  await timeout({ id: 51, method: "thread/turns/list", timeoutMs: 1_000, generation: 1 });

  assert.deepEqual(events.map(([name]) => name), [
    "error", "request", "error", "stop", "start", "initialize", "notify",
  ]);
});

test("Codex health recycling restores an unselected backend exactly once", async () => {
  const { lifecycle, events, timeout, exit } = fixture({ providerSelected: () => false });
  lifecycle.transport.request = async () => { throw new Error("health check timed out"); };
  lifecycle.transport.stop = async () => {
    events.push(["stop"]);
    await exit({ detail: "stopped by Hub owner" });
  };
  await timeout({ method: "thread/turns/list", timeoutMs: 1_000, generation: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.filter(([name]) => name === "start").length, 1);
  assert.equal(events.filter(([name]) => name === "initialize").length, 1);
  assert.equal(events.some(([name]) => name === "attach"), false);
  assert.equal(events.filter(([name]) => name === "recover").length, 0);
});

test("Codex health recovery retries a failed restart even when another provider is selected", async () => {
  const { lifecycle, events, timeout } = fixture({ providerSelected: () => false });
  lifecycle.transport.request = async () => { throw new Error("health check timed out"); };
  lifecycle.transport.start = async () => { throw new Error("temporary spawn failure"); };
  await timeout({ method: "thread/read", timeoutMs: 1_000, generation: 1 });
  const retry = events.find(([name]) => name === "retry");
  assert.ok(retry);
  lifecycle.transport.start = async () => events.push(["start"]);
  await retry[1]();
  assert.equal(events.filter(([name]) => name === "recover").length, 0);
});

test("Codex health recycling does not interrupt a managed turn", async () => {
  const { events, timeout } = fixture({
    activeRuns: () => [{ provider: "codex", observer: false, status: "running" }],
  });
  await timeout({ method: "thread/read", timeoutMs: 1_000, generation: 1 });
  assert.deepEqual(events, []);
});

test("Codex App Server lifecycle ignores a timeout before the request reaches transport", async () => {
  const { events, timeout } = fixture();
  await timeout({
    method: "thread/list",
    timeoutMs: 1_000,
    generation: 1,
    error: { deliveryOutcome: "not-sent" },
  });

  assert.deepEqual(events, []);
});

test("Codex App Server lifecycle still restarts after a transport crash", async () => {
  const { events, exit } = fixture();
  await exit({ detail: "code=1" });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(events.map(([name]) => name), [
    "error", "start", "initialize", "notify",
  ]);
});
