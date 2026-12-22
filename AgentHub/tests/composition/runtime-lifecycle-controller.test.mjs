import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAgentHubBootstrapComposition } from "../../src/composition/agent-hub-bootstrap-composition.mjs";
import { createRuntimeLifecycleComposition } from "../../src/composition/runtime-lifecycle-composition.mjs";
import { RuntimeResourceRegistry } from "../../src/runtime/runtime-resource-registry.mjs";
import { RuntimeLifecycleController } from "../../src/runtime/runtime-lifecycle-controller.mjs";
import { installRotatingConsole } from "../../src/infrastructure/persistence/rotating-log.mjs";
import { createTaskOperationTimingLogRecorder } from "../../src/infrastructure/persistence/task-operation-timing-log.mjs";

test("runtime composition marks readiness before starting background timers", async () => {
  const events = [];
  const noOp = async () => {};
  const lifecycle = createRuntimeLifecycleComposition({
    telegramEnabled: true,
    beginStopping: () => true,
    stopRuntimeTimers() {},
    stopManagedRuns() {},
    stopMedia() {},
    runtimeResources: { register() {} },
    startDesktopControl: noOp,
    startRuntimeCommand: noOp,
    startHubMcp: noOp,
    startMiniApp: noOp,
    sanitizeRollouts: noOp,
    initializeProvider: noOp,
    providerIsRunning: () => false,
    backfillProviderMetadata: noOp,
    recoverRuns: noOp,
    retryTerminalProjections: noOp,
    retryNotifications: noOp,
    restoreBackgroundJobs: noOp,
    startTimers: () => events.push("timers"),
    registerTelegramCommands: noOp,
    hasPendingRestart: () => false,
    finalizeRestart: noOp,
    markReady: () => events.push("ready"),
    readyMessage: () => "ready",
    pollTelegram: () => "polling",
  });

  assert.equal(await lifecycle.startAgentHub(), "polling");
  await setImmediate();
  assert.deepEqual(events, ["ready", "timers"]);
});

test("ordinary shutdown joins buffered timing and console lines emitted by resource finalizers", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-shutdown-log-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logFile = path.join(root, "hub.log");
  const restore = installRotatingConsole({ stdoutFile: logFile, stderrFile: path.join(root, "error.log"), mirror: false });
  const record = createTaskOperationTimingLogRecorder({ logFile, maxDelayMs: 30_000 });
  const resources = new RuntimeResourceRegistry({ finalize: [{ name: "fixture", run: () => {
    record({ operationId: "shutdown-original", stage: "diagnostic", phase: "checkpoint", at: new Date().toISOString() });
    console.log("last lifecycle console line");
  } }] });
  const lifecycle = createRuntimeLifecycleComposition({
    beginStopping: () => true, stopRuntimeTimers() {}, runtimeResources: resources,
  });
  try {
    assert.equal(await lifecycle.shutdownAgentHub("test"), true);
    const lines = (await readFile(logFile, "utf8")).trim().split("\n");
    assert.match(lines[0], /Stopping on test/u);
    assert.match(lines[1], /last lifecycle console line/u);
    assert.match(lines[2], /"operationId":"shutdown-original"/u);
  } finally {
    restore();
  }
});

test("Agent Hub bootstrap starts and stops every boundary without a real process", async () => {
  const events = [];
  let stopping = false;
  const noOp = async () => {};
  const bootstrap = createAgentHubBootstrapComposition({
    config: { telegramEnabled: true },
    runtimeCommandRoot: "test-runtime",
    installedRuntimeRoot: "test-runtime",
    retireLegacyUpdater: async root => events.push(["legacy-updater:retired", root]),
    handleDesktopControl: noOp,
    pruneDesktopControlReceipts: async () => events.push("desktop:receipts-pruned"),
    runtimeCommandServer: {
      start: async () => events.push("runtime-command:start"),
    },
    hubMcpServer: {
      start: async () => events.push("mcp:start"),
    },
    stopRuntimeTimers: () => events.push("timers:stop"),
    taskRuns: { values: () => [{ provider: "codex" }] },
    agentProviders: { call: (...args) => events.push(["provider:stop", ...args]) },
    mediaController: { stop: () => events.push("media:stop") },
    runtimeResources: {
      register() {},
      quiesce: async () => events.push("resources:quiesce"),
      drain: async () => events.push("resources:drain"),
      close: async () => events.push("resources:close"),
      releaseLock: async () => events.push("resources:lock"),
      finalize: async () => events.push("resources:finalize"),
    },
    miniAppLifecycle: {
      startLocal: async () => events.push("mini-app:start"),
      startTransports: async () => events.push("mini-app:transports"),
    },
    sanitizeRollouts: async () => events.push("rollouts:sanitize"),
    initializeProvider: async () => events.push("provider:start"),
    providerIsRunning: () => false,
    backfillProviderMetadata: noOp,
    recoverRuns: async () => events.push("runs:recover"),
    retryTerminalProjections: async () => events.push("projections:retry"),
    retryNotifications: async () => events.push("notifications:retry"),
    restoreBackgroundJobs: async () => events.push("jobs:restore"),
    startRuntimeTimers: () => events.push("timers:start"),
    registerTelegramCommands: async () => events.push("telegram:commands"),
    hasPendingRestart: () => false,
    finalizeRestart: noOp,
    markReady: async () => events.push("ready"),
    readyMessage: () => "test ready",
    pollTelegram: () => "polling",
    warnUser: noOp,
    beginStopping: () => {
      if (stopping) return false;
      stopping = true;
      return true;
    },
    createDesktopControlServer: () => ({
      start: async () => events.push("desktop:start"),
    }),
  });

  assert.equal(await bootstrap.startAgentHub(), "polling");
  assert.equal(await bootstrap.startAgentHub(), "polling");
  assert.equal(events.filter((item) => item === "desktop:start").length, 1);
  assert.equal(events.filter((item) => item === "desktop:receipts-pruned").length, 1);
  assert.ok(events.indexOf("desktop:receipts-pruned") < events.indexOf("mini-app:start"));
  assert.ok(events.indexOf("desktop:receipts-pruned") < events.indexOf("desktop:start"));
  assert.equal(events.filter((item) => item[0] === "legacy-updater:retired").length, 1);
  assert.deepEqual(events[0], ["legacy-updater:retired", "test-runtime"]);
  assert.equal(events.filter((item) => item === "runtime-command:start").length, 1);
  assert.equal(events.filter((item) => item === "mcp:start").length, 1);
  await setImmediate();
  assert.equal(events.filter((item) => item === "projections:retry").length, 1);
  assert.ok(events.indexOf("mini-app:start") < events.indexOf("provider:start"));
  assert.ok(events.indexOf("ready") < events.indexOf("mini-app:transports"));
  assert.ok(events.indexOf("ready") < events.indexOf("telegram:commands"));
  assert.equal(await bootstrap.shutdownAgentHub("test"), true);
  assert.equal(await bootstrap.shutdownAgentHub("test"), false);
  assert.equal(events.includes("resources:finalize"), true);
  assert.equal(events.some((item) => Array.isArray(item) && item[0] === "provider:stop"), true);
});

test("shutdown aborts an in-flight legacy updater migration and prevents later startup", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const events = [];
  const noop = async () => {};
  let stopping = false;
  let migrationSignal;
  const bootstrap = createAgentHubBootstrapComposition({
    config: { telegramEnabled: true },
    runtimeCommandRoot: "test-runtime",
    installedRuntimeRoot: "test-runtime",
    retireLegacyUpdater: async (_root, { signal } = {}) => {
      migrationSignal = signal;
      entered.resolve();
      await release.promise;
    },
    beginStopping: () => {
      if (stopping) return false;
      stopping = true;
      return true;
    },
    createDesktopControlServer: () => ({ start: () => events.push("desktop") }),
    runtimeCommandServer: { start: () => events.push("runtime-command") },
    hubMcpServer: { start: () => events.push("mcp") },
    stopRuntimeTimers: noop, taskRuns: new Map(), agentProviders: {},
    mediaController: { stop: noop },
    runtimeResources: {
      register: noop, quiesce: noop, drain: noop, close: () => events.push("close"),
      releaseLock: () => events.push("release-lock"), finalize: noop,
    },
    miniAppLifecycle: { startLocal: async () => events.push("web"), startTransports: noop },
    sanitizeRollouts: noop, initializeProvider: async () => events.push("provider"),
    providerIsRunning: () => false, prepareStartupCommandAdmission: noop, retryTerminalProjections: noop,
    retryNotifications: noop, restoreBackgroundJobs: noop, startRuntimeTimers: noop,
    registerTelegramCommands: noop, hasPendingRestart: () => false,
    markReady: () => events.push("ready"), readyMessage: () => "ready", pollTelegram: noop,
  });
  const startup = bootstrap.startAgentHub();
  await entered.promise;
  assert.equal(await bootstrap.shutdownAgentHub("SIGTERM"), true);
  release.resolve();
  await startup;
  assert.deepEqual(events, ["close", "release-lock"]);
  assert.equal(migrationSignal?.aborted, true);
});

test("Agent Hub bootstrap retries terminal projections when Telegram is disabled", async () => {
  const events = [];
  let signalStarted;
  const startupReachedTimers = new Promise((resolve) => { signalStarted = resolve; });
  const projectionStarted = Promise.withResolvers();
  const noOp = async () => {};
  const bootstrap = createAgentHubBootstrapComposition({
    config: { telegramEnabled: false },
    runtimeCommandRoot: "test-runtime",
    handleDesktopControl: noOp,
    runtimeCommandServer: { start: noOp },
    hubMcpServer: { start: noOp },
    stopRuntimeTimers() {},
    taskRuns: { values: () => [] },
    agentProviders: { call() {} },
    mediaController: { stop() {} },
    runtimeResources: {
      register() {},
      quiesce: noOp,
      drain: noOp,
      close: noOp,
      releaseLock: noOp,
      finalize: noOp,
    },
    miniAppLifecycle: { startLocal: noOp, startTransports: noOp },
    sanitizeRollouts: noOp,
    initializeProvider: noOp,
    providerIsRunning: () => false,
    backfillProviderMetadata: noOp,
    recoverRuns: noOp,
    retryTerminalProjections: async () => {
      events.push("projections:retry");
      projectionStarted.resolve();
    },
    retryNotifications: async () => events.push("notifications:retry"),
    restoreBackgroundJobs: async () => events.push("jobs:restore"),
    startRuntimeTimers: () => {
      events.push("timers:start");
      signalStarted();
    },
    registerTelegramCommands: async () => events.push("telegram:commands"),
    hasPendingRestart: () => false,
    finalizeRestart: noOp,
    markReady: async () => events.push("ready"),
    readyMessage: () => "test ready",
    pollTelegram: () => events.push("telegram:poll"),
    warnUser: noOp,
    beginStopping: () => true,
    createDesktopControlServer: () => ({ start: noOp }),
  });

  const started = bootstrap.startAgentHub();
  await Promise.race([
    startupReachedTimers,
    started.then(() => {
      throw new Error("Telegram-disabled startup unexpectedly settled");
    }),
  ]);

  assert.deepEqual(events, ["ready", "timers:start"]);
  await projectionStarted.promise;
  assert.deepEqual(events, ["ready", "timers:start", "projections:retry"]);
  assert.equal(bootstrap.startAgentHub(), started);
});

test("runtime lifecycle stops once and settles every named component", async () => {
  let stopping = false;
  const events = [];
  const controller = new RuntimeLifecycleController({
    beginStopping: () => {
      if (stopping) return false;
      stopping = true;
      events.push("begin");
      return true;
    },
    stopTimers: () => events.push("timers"),
    stopManagedRuns: () => events.push("runs"),
    stopMedia: () => events.push("media"),
    resources: {
      quiesce: async () => events.push("quiesce"),
      drain: async () => events.push("drain"),
      close: async () => events.push("close"),
      releaseLock: async () => events.push("lock"),
      finalize: async ({ beforeRelease }) => events.push(beforeRelease ? "close stores" : "finalize"),
    },
    logger: { log: (message) => events.push(message), error: () => {} },
  });

  assert.equal(await controller.shutdown("SIGTERM"), true);
  assert.equal(await controller.shutdown("SIGTERM"), false);
  assert.deepEqual(events, [
    "begin",
    "Stopping on SIGTERM...",
    "timers",
    "runs",
    "media",
    "quiesce",
    "drain",
    "close",
    "close stores",
    "lock",
    "finalize",
  ]);
});

test("runtime lifecycle delegates all phases to the shared resource registry", async () => {
  const phases = [];
  const controller = new RuntimeLifecycleController({
    beginStopping: () => true,
    stopTimers: () => {},
    resources: {
      quiesce: async (options) => phases.push(["quiesce", options.label]),
      drain: async (options) => phases.push(["drain", options.label]),
      close: async (options) => phases.push(["close", options.label]),
      releaseLock: async (options) => phases.push(["releaseLock", options.label]),
      finalize: async (options) => phases.push(["finalize", options.label]),
    },
    logger: { log() {}, error() {} },
  });
  assert.equal(await controller.shutdown("test"), true);
  assert.deepEqual(phases, [
    ["quiesce", "Shutdown quiesce failed"],
    ["drain", "Shutdown drain failed"],
    ["close", "Shutdown close failed"],
    ["finalize", "Shutdown finalize failed"],
    ["releaseLock", "Shutdown lock release failed"],
    ["finalize", "Post-release finalization failed"],
  ]);
});

test("runtime lifecycle retains the instance lock when close fails", async () => {
  const phases = [];
  const controller = new RuntimeLifecycleController({
    beginStopping: () => true,
    stopTimers() {},
    resources: {
      quiesce: async () => ({ ok: true }),
      drain: async () => ({ ok: true }),
      close: async () => ({ ok: false }),
      releaseLock: async () => phases.push("release"),
      finalize: async () => phases.push("finalize"),
    },
    logger: { log() {}, error: (message) => phases.push(message) },
  });

  assert.equal(await controller.shutdown("test"), true);
  assert.deepEqual(phases, ["Shutdown stopped after close failure; the instance lock remains held."]);
});

test("runtime lifecycle does not drain or release after quiesce fails", async () => {
  const phases = [];
  const controller = new RuntimeLifecycleController({
    beginStopping: () => true,
    stopTimers() {},
    resources: {
      quiesce: async () => ({ ok: false }),
      drain: async () => phases.push("drain"),
      close: async () => phases.push("close"),
      releaseLock: async () => phases.push("release"),
      finalize: async () => phases.push("finalize"),
    },
    logger: { log() {}, error: (message) => phases.push(message) },
  });

  assert.equal(await controller.shutdown("test"), true);
  assert.deepEqual(phases, ["Shutdown stopped after quiesce failure; the instance lock remains held."]);
});

test("shutdown joins concurrent requests and retries a settled drain failure under the same stopping fence", async () => {
  const events = [];
  const entered = Promise.withResolvers();
  const rejectFirstDrain = Promise.withResolvers();
  const logger = { log() {}, error() {} };
  let stopping = false;
  const resources = new RuntimeResourceRegistry({
    logger,
    quiesce: [{ name: "poll", run: () => events.push("quiesce") }],
    drain: [{ name: "state writes", run: (_measure, { retry } = {}) => {
      events.push(retry ? "retry drain" : "drain");
      if (!retry) {
        entered.resolve();
        return rejectFirstDrain.promise;
      }
    } }],
    close: [{ name: "listener", run: () => events.push("close") }],
    finalize: [{ name: "store", run: () => events.push("finalize") }],
    releaseLock: [{ name: "lock", run: () => events.push("release") }],
  });
  const controller = new RuntimeLifecycleController({
    resources, logger,
    beginStopping: () => {
      if (stopping) return false;
      stopping = true;
      events.push("fence");
      return true;
    },
    stopTimers: () => events.push("timers"),
    onFailure: (phase, detail) => events.push([phase, detail.resource, detail.retryable]),
  });
  const first = controller.shutdown("SIGTERM");
  assert.equal(stopping, true);
  await entered.promise;
  const concurrent = controller.shutdown("SIGINT");
  rejectFirstDrain.reject(new Error("state write failed"));
  assert.deepEqual(await Promise.all([first, concurrent]), [true, true]);
  assert.deepEqual(events, ["fence", "timers", "quiesce", "drain", ["drain", "state writes", true]]);

  assert.equal(await controller.shutdown("SIGTERM"), true);
  assert.deepEqual(events.slice(5), ["retry drain", "close", "finalize", "release"]);
  assert.equal(await controller.shutdown("SIGTERM"), false);
});

test("a timed-out drain still owns unfinished work and cannot be replayed by another stop", async () => {
  const pending = Promise.withResolvers();
  const logger = { log() {}, error() {} };
  let attempts = 0, releases = 0, stopping = false;
  const resources = new RuntimeResourceRegistry({
    logger,
    drain: [{ name: "writer", timeoutMs: 10, run: () => { attempts++; return pending.promise; } }],
    releaseLock: [{ name: "lock", run: () => { releases++; } }],
  });
  const controller = new RuntimeLifecycleController({
    resources, logger, stopTimers() {},
    beginStopping: () => { if (stopping) return false; stopping = true; return true; },
  });
  try {
    assert.equal(await controller.shutdown("SIGTERM"), true);
    assert.equal(await controller.shutdown("SIGTERM"), false);
    assert.equal(attempts, 1);
    assert.equal(releases, 0);
  } finally {
    pending.resolve();
  }
});

test("ordinary shutdown retains the lock if final writer closure fails", async () => {
  let releases = 0;
  const logger = { log() {}, error() {} };
  const resources = new RuntimeResourceRegistry({
    logger,
    finalize: [{ name: "writer", run: () => { throw new Error("close failed"); } }],
    releaseLock: [{ name: "lock", run: () => { releases++; } }],
  });
  const controller = new RuntimeLifecycleController({
    resources, logger, beginStopping: () => true, stopTimers() {},
  });
  assert.equal(await controller.shutdown("SIGTERM"), true);
  assert.equal(releases, 0);
});

test("ordinary shutdown releases after closing writers and while diagnostics are still pending", { timeout: 5_000 }, async () => {
  const writerEntered = Promise.withResolvers(), writer = Promise.withResolvers();
  const diagnosticEntered = Promise.withResolvers(), diagnostic = Promise.withResolvers();
  const events = [];
  const logger = { log() {}, error() {} };
  const resources = new RuntimeResourceRegistry({
    logger,
    finalize: [
      { name: "logs", afterInstanceRelease: true, run: async () => { diagnosticEntered.resolve(); await diagnostic.promise; } },
      { name: "writer", run: async () => {
        writerEntered.resolve();
        await writer.promise;
        events.push("closed");
      } },
    ],
    releaseLock: [{ name: "lock", run: () => events.push("released") }],
  });
  const controller = new RuntimeLifecycleController({
    resources, logger, beginStopping: () => true, stopTimers() {},
  });
  const stopped = controller.shutdown("SIGTERM");
  await writerEntered.promise;
  try {
    assert.deepEqual(events, []);
    writer.resolve();
    await diagnosticEntered.promise;
    assert.deepEqual(events, ["closed", "released"]);
  } finally {
    writer.resolve();
    diagnostic.resolve();
    await stopped;
  }
});

test("runtime lifecycle reports an unexpected phase exception before rethrowing", async () => {
  const failure = new TypeError("registry contract failed");
  const captured = [];
  const controller = new RuntimeLifecycleController({
    beginStopping: () => true,
    stopTimers() {},
    resources: {
      quiesce: async () => { throw failure; },
    },
    captureException: (error, context) => captured.push({ error, context }),
    logger: { log() {}, error() {} },
  });
  await assert.rejects(() => controller.shutdown("test"), (error) => error === failure);
  assert.deepEqual(captured, [{
    error: failure,
    context: {
      surface: "server",
      kind: "runtime-lifecycle",
      component: "shutdown-controller",
      action: "quiesce",
    },
  }]);
});


test("shutdown aborts optional metadata and drains its current operation before closing stores", async () => {
  let entered;
  let aborted;
  let release;
  let closed = false;
  const atMetadata = new Promise((resolve) => { entered = resolve; });
  const atAbort = new Promise((resolve) => { aborted = resolve; });
  const noOp = async () => {};
  const resources = new RuntimeResourceRegistry({ close: [{ name: "stores", run: () => { closed = true; } }] });
  const lifecycle = createRuntimeLifecycleComposition({
    telegramEnabled: true, beginStopping: () => true,
    stopRuntimeTimers() {}, stopManagedRuns() {}, stopMedia() {}, runtimeResources: resources,
    startDesktopControl: noOp, startRuntimeCommand: noOp, startHubMcp: noOp,
    startMiniApp: noOp, sanitizeRollouts: noOp, initializeProvider: noOp,
    providerIsRunning: () => true,
    backfillProviderMetadata: ({ signal }) => {
      signal.addEventListener("abort", () => aborted(), { once: true });
      entered();
      return new Promise((resolve) => { release = resolve; });
    },
    recoverRuns: noOp, retryTerminalProjections: noOp, retryNotifications: noOp,
    restoreBackgroundJobs: noOp,
    startTimers() {}, registerTelegramCommands: noOp, hasPendingRestart: () => false,
    finalizeRestart: noOp, markReady: noOp, readyMessage: () => "ready", pollTelegram: () => "polling",
  });
  await lifecycle.startAgentHub();
  await atMetadata;
  const stopped = lifecycle.shutdownAgentHub("test");
  await atAbort;
  assert.equal(closed, false);
  release();
  assert.equal(await stopped, true);
  assert.equal(closed, true);
});
