import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CommandTraceService } from "../../src/application/command-trace-service.mjs";
import { AGENT_HUB_STARTUP_OPERATIONS, AgentHubStartupCoordinator } from "../../src/application/agent-hub-startup-coordinator.mjs";
import { TurnEndDeliveryService } from "../../src/application/turn-end-delivery-service.mjs";
import { createRuntimeHealth } from "../../src/application/runtime-health.mjs";
import { CommandTraceWorkerStore } from "../../src/infrastructure/persistence/command-trace-worker-store.mjs";
import { DesktopControlServer } from "../../src/infrastructure/process/desktop-control.mjs";

function coordinator(overrides = {}) {
  const calls = [];
  const health = createRuntimeHealth();
  const service = new AgentHubStartupCoordinator({
    telegramEnabled: true,
    startDesktopControl: async () => calls.push("desktop"),
    startRuntimeCommand: async () => calls.push("runtime-command"),
    startHubMcp: async () => calls.push("mcp"),
    startMiniApp: async () => ({ url: "http://localhost" }),
    sanitizeRollouts: async () => calls.push("sanitize"),
    initializeProvider: async () => calls.push("provider"),
    providerIsRunning: () => true,
    backfillProviderMetadata: async () => calls.push("backfill"),
    recoverRuns: async () => calls.push("recover"),
    retryTerminalProjections: async () => calls.push("projections"),
    retryNotifications: async () => calls.push("notifications"),
    restoreBackgroundJobs: async () => calls.push("jobs"),
    startTimers: () => calls.push("timers"),
    registerTelegramCommands: async () => calls.push("commands"),
    hasPendingRestart: () => true,
    finalizeRestart: async () => calls.push("restart"),
    markReady: async () => calls.push("ready"),
    readyMessage: () => "ready message",
    pollTelegram: async () => calls.push("poll"),
    warnUser: async (message) => calls.push(`warn:${message}`),
    log: (message) => calls.push(`log:${message}`),
    logError: (message) => calls.push(`error:${message}`),
    health,
    ...overrides,
  });
  return { service, calls, health };
}

test("runtime activation continues the early startup plan through Ready", async () => {
  const { service, health } = coordinator();
  health.begin({ operations: AGENT_HUB_STARTUP_OPERATIONS, operationId: "same-original" });
  health.startOperation("database");
  health.completeOperation("database");
  health.startOperation("infrastructure");
  const early = health.snapshot().startup;
  await service.start();
  await service.waitForBackgroundWork();
  const result = health.snapshot();
  assert.equal(result.ready, true);
  assert.equal(result.startup.startedAtMs, early.startedAtMs);
  assert.equal(result.startup.operationId, early.operationId);
  assert.deepEqual(result.startup.operations.map(operation => operation.id),
    early.operations.map(operation => operation.id));
  assert.deepEqual(result.startup.operations.find(operation => operation.id === "database"),
    early.operations.find(operation => operation.id === "database"));
  assert.equal(result.startup.operations.find(operation => operation.id === "infrastructure").state, "completed");
});

test("actual automatic initialize heals its startup failure without replaying completed ports", async () => {
  let running = false;
  const { service, health, calls } = coordinator({
    initializeProvider: async () => { throw Object.assign(new Error("Codex executable missing (ENOENT)"), { code: "ENOENT" }); },
    providerIsRunning: () => running,
  });
  await service.start();
  await service.waitForBackgroundWork();
  const before = [...calls];
  running = true; // A running process alone is deliberately insufficient.
  assert.equal(health.snapshot().ready, false);
  service.providerInitialized();
  await service.waitForBackgroundWork();
  assert.equal(health.snapshot().ready, true);
  assert.equal(health.snapshot().startup.operations.find(operation => operation.id === "provider").state, "completed");
  assert.deepEqual(calls.slice(before.length), ["timers", "projections", "notifications", "commands", "backfill"]);
  service.providerInitialized();
  await service.waitForBackgroundWork();
  assert.deepEqual(calls.slice(before.length), ["timers", "projections", "notifications", "commands", "backfill"]);
});

test("old-run recovery is absent even when its former port throws", async () => {
  let recoveries = 0;
  const { service, health } = coordinator({
    recoverRuns: async () => { recoveries++; throw new Error("old recovery must never run"); },
  });
  await service.start();
  await service.waitForBackgroundWork();
  assert.equal(recoveries, 0);
  assert.equal(health.snapshot().ready, true);
  assert.equal(health.snapshot().startup.operations.some(row => row.id === "runs"), false);
});

test("failed provider retries once without repeating completed startup work", async () => {
  let available = false;
  let starts = 0;
  let finish;
  const { service, calls, health } = coordinator({
    initializeProvider: async () => {
      starts += 1;
      if (starts === 1) throw new Error("signature check timed out");
      await new Promise((resolve) => { finish = resolve; });
      available = true;
    },
    providerIsRunning: () => available,
  });
  await service.start();
  await service.waitForBackgroundWork();
  const before = [...calls];
  const startedAtMs = health.snapshot().startup.startedAtMs;
  service.requestRetry({ startedAtMs });
  service.requestRetry({ startedAtMs });
  assert.equal(starts, 2);
  assert.equal(health.snapshot().ready, false);
  finish();
  await service.waitForRetry();
  await service.waitForBackgroundWork();
  assert.equal(health.snapshot().ready, true);
  assert.equal(health.snapshot().startup.startedAtMs, startedAtMs);
  assert.deepEqual(calls.slice(before.length), ["timers", "backfill", "projections", "notifications", "commands"]);
  assert.equal(health.snapshot().startup.operations.find((entry) => entry.id === "provider").state, "completed");
  service.requestRetry({ startedAtMs });
  await service.waitForRetry();
  assert.equal(starts, 2);
  assert.throws(() => service.requestRetry({ startedAtMs: startedAtMs - 1 }), /Процесс Хаба уже сменился/u);
});

test("retry preserves a repeated provider failure and does not run its dependencies", async () => {
  const { service, calls, health } = coordinator({
    initializeProvider: async () => { throw new Error("still unavailable"); },
    providerIsRunning: () => false,
  });
  await service.start();
  service.requestRetry({ startedAtMs: health.snapshot().startup.startedAtMs });
  await service.waitForRetry();
  assert.equal(health.snapshot().ready, false);
  assert.equal(calls.includes("backfill"), false);
  assert.equal(health.snapshot().startup.operations.find((entry) => entry.id === "provider").error, "still unavailable");
});

test("recovery rejects requests before the initial startup settles", () => {
  const { service } = coordinator();
  assert.throws(() => service.requestRetry({ startedAtMs: 1 }), /Процесс Хаба уже сменился/u);
});

test("startup preserves control, recovery and readiness order", async () => {
  const { service, calls, health } = coordinator();
  await service.start();
  await service.waitForBackgroundWork();
  assert.deepEqual(calls, [
    "log:Mini App ready at http://localhost",
    "desktop",
    "runtime-command",
    "mcp",
    "sanitize",
    "provider",
    "jobs",
    "restart",
    "ready",
    "timers",
    "log:ready message",
    "poll",
    "projections",
    "notifications",
    "commands",
    "backfill",
  ]);
  assert.deepEqual(
    health.snapshot().startup.operations.map(({ id, state }) => ({ id, state })),
    [
      { id: "release", state: "completed" },
      { id: "configuration", state: "completed" },
      { id: "web", state: "completed" },
      { id: "desktop-control", state: "completed" },
      { id: "runtime-command", state: "completed" },
      { id: "hub-mcp", state: "completed" },
      { id: "history", state: "completed" },
      { id: "provider", state: "completed" },
      { id: "provider-metadata", state: "completed" },
      { id: "notifications", state: "completed" },
      { id: "terminal-projections", state: "completed" },
      { id: "telegram-delivery", state: "completed" },
      { id: "background-jobs", state: "completed" },
      { id: "timers", state: "completed" },
      { id: "telegram", state: "completed" },
      { id: "restart", state: "completed" },
      { id: "readiness", state: "completed" },
      { id: "recovery", state: "skipped" },
    ],
  );
});

test("startup isolates recoverable failures without starting Ready work prematurely", async () => {
  const captured = [];
  const { service, calls, health } = coordinator({
    captureException: (error, context) => captured.push([error.message, context.action]),
    startMiniApp: async () => { throw new Error("mini"); },
    initializeProvider: async () => { throw new Error("provider"); },
    providerIsRunning: () => false,
    restoreBackgroundJobs: async () => { throw new Error("jobs"); },
    registerTelegramCommands: async () => { throw new Error("commands"); },
  });
  await service.start();
  assert.ok(calls.includes("ready"));
  assert.ok(calls.includes("poll"));
  assert.equal(calls.includes("log:ready message"), false);
  assert.match(calls.find((value) => value.startsWith("log:Agent Hub started unready")), /provider/u);
  await service.waitForBackgroundWork();
  const { startup, ...healthSnapshot } = health.snapshot();
  assert.deepEqual(healthSnapshot, {
    live: true,
    ready: false,
    degraded: true,
    status: "unready",
    capabilities: [
      { name: "mini_app", critical: false, state: "failed", error: "mini" },
      { name: "provider", critical: true, state: "failed", error: "provider" },
      { name: "telegram", critical: false, state: "failed", error: "jobs" },
    ],
  });
  assert.deepEqual(
    startup.operations.filter(({ state }) => state === "failed").map(({ id }) => id),
    ["web", "provider", "background-jobs"],
  );
  assert.ok(calls.some((value) => value.includes("медиа-задачи: jobs")));
  assert.deepEqual(captured, [
    ["mini", "web"],
    ["provider", "provider"],
    ["jobs", "background-jobs"],
  ]);
});

test("startup never marks a replacement ready before restart state is finalized", async () => {
  const captured = [];
  const { service, calls } = coordinator({
    finalizeRestart: async () => { throw new Error("restart state"); },
    captureException: (error, context) => captured.push([error.message, context.action]),
  });
  await assert.rejects(service.start(), /restart state/u);
  assert.equal(calls.includes("ready"), false);
  assert.equal(calls.includes("timers"), false);
  assert.equal(calls.includes("poll"), false);
  assert.deepEqual(captured, [["restart state", "restart"]]);
});

test("startup remains ready but degraded when an optional capability fails", async () => {
  const { service, calls, health } = coordinator({
    startMiniApp: async () => { throw new Error("mini"); },
  });
  await service.start();
  assert.equal(calls.includes("log:ready message"), false);
  assert.match(calls.find((value) => value.startsWith("log:Agent Hub started degraded")), /mini_app/u);
  const { startup, ...healthSnapshot } = health.snapshot();
  assert.deepEqual(healthSnapshot, {
    live: true,
    ready: true,
    degraded: true,
    status: "degraded",
    capabilities: [
      { name: "mini_app", critical: false, state: "failed", error: "mini" },
      { name: "provider", critical: true, state: "ready" },
      { name: "telegram", critical: false, state: "ready" },
    ],
  });
  assert.equal(startup.operations.find(({ id }) => id === "web").state, "failed");
});

test("core-only startup restores runs but skips Telegram-only work", async () => {
  const { service, calls, health } = coordinator({
    telegramEnabled: false,
    hasPendingRestart: () => false,
    waitForever: async () => calls.push("wait"),
  });
  await service.start();
  assert.equal(calls.includes("recover"), false);
  await service.waitForBackgroundWork();
  assert.equal(calls.includes("projections"), true);
  assert.equal(calls.includes("notifications"), false);
  assert.equal(calls.includes("commands"), false);
  assert.equal(calls.includes("poll"), false);
  assert.ok(calls.includes("wait"));
  assert.deepEqual(
    health.snapshot().startup.operations
      .filter(({ state }) => state === "skipped")
      .map(({ id }) => id),
    ["telegram-delivery", "background-jobs", "telegram", "restart", "recovery"],
  );
});

test("both projection startup entry points wait for SQLite acknowledgement and actual Ready", async () => {
  const entered = Promise.withResolvers();
  const acknowledge = Promise.withResolvers();
  const observations = [];
  const { service, health, calls } = coordinator({
    sqliteRecovery: { degraded: true, recoveryId: "held", message: "restored journal" },
    acknowledgeSqliteRecovery: () => {
      entered.resolve();
      return acknowledge.promise;
    },
    startTimers: () => observations.push(["timers", health.snapshot().ready]),
    retryTerminalProjections: async () => observations.push(["projections", health.snapshot().ready]),
  });
  const started = service.start();
  try {
    await entered.promise;
    await setImmediate();
    assert.equal(health.snapshot().ready, false);
    assert.ok(calls.includes("ready"));
    assert.deepEqual(observations, []);
  } finally {
    acknowledge.resolve();
    await started;
    await service.waitForBackgroundWork();
  }
  assert.deepEqual(observations, [["timers", true], ["projections", true]]);
});

test("replacement startup exposes sqlite recovery as degraded until acknowledgement", async () => {
  const { service, calls, health } = coordinator({
    sqliteRecovery: {
      degraded: true,
      recoveryId: "recovery-1",
      message: "journal.sqlite was replaced",
    },
    acknowledgeSqliteRecovery: async () => calls.push("sqlite-ack"),
  });
  await service.start();
  assert.ok(calls.indexOf("ready") < calls.indexOf("sqlite-ack"));
  assert.deepEqual(health.snapshot().capabilities[0], {
    name: "sqlite_recovery",
    critical: false,
    state: "degraded",
    error: "journal.sqlite was replaced",
  });
  assert.equal(health.snapshot().status, "degraded");
  assert.equal(health.snapshot().startup.operations.find(({ id }) => id === "recovery").state, "completed");
});

test("runtime health exposes bounded process diagnostics from registered owners", () => {
  const health = createRuntimeHealth();
  health.setDiagnosticSource("journal", () => ({ retainedRecords: 0 }));
  const snapshot = health.snapshot();
  assert.equal(snapshot.diagnostics.journal.retainedRecords, 0);
  assert.ok(snapshot.diagnostics.process.rssBytes > 0);
  assert.ok(snapshot.diagnostics.process.heapUsedBytes > 0);
  assert.ok(snapshot.diagnostics.process.eventLoopDelayP95Ms >= 0);
});


test("optional metadata can remain pending without holding readiness or duplicating work", async () => {
  let resolveMetadata;
  let calls = 0;
  let signal;
  const { service, health } = coordinator({
    backfillProviderMetadata: (options) => {
      calls += 1;
      signal = options.signal;
      return new Promise((resolve) => { resolveMetadata = resolve; });
    },
  });
  await service.start();
  assert.equal(health.snapshot().ready, true);
  const metadata = health.snapshot().startup.operations.find((entry) => entry.id === "provider-metadata");
  assert.equal(metadata.state, "running");
  assert.equal(metadata.background, true);
  service.requestRetry({ startedAtMs: health.snapshot().startup.startedAtMs });
  await service.waitForRetry();
  await setImmediate();
  assert.equal(calls, 1);
  service.stopBackgroundWork();
  assert.equal(signal.aborted, true);
  resolveMetadata();
  await service.waitForBackgroundWork();
  assert.equal(health.snapshot().ready, true);
});

test("shutdown joins an admitted title retry and timer resume finishes the remaining titles", async () => {
  const timers = new Set();
  const release = Promise.withResolvers();
  let retrySignal;
  let attempts = 0;
  let writes = 0;
  const delivery = new TurnEndDeliveryService({
    setTimer: callback => { timers.add(callback); return callback; },
    clearTimer: callback => timers.delete(callback),
    logger: { error() {} },
    terminalCommits: {
      recoverProjecting: async () => {},
      pendingProjections: async () => [],
      backfillReadyAnswerTitles: async ({ signal }) => {
        if (++attempts === 1) throw new Error("database is busy");
        retrySignal = signal;
        await release.promise;
        signal?.throwIfAborted();
        writes++;
      },
    },
  });
  const { service } = coordinator({
    startTimers: () => delivery.startProjectionRecovery(),
    retryTerminalProjections: options => delivery.retryPendingProjections({ ...options, recoverProjecting: true }),
  });
  await service.start();
  await service.waitForBackgroundWork();
  assert.equal(attempts, 1);
  const [retry] = timers;
  timers.delete(retry);
  retry();
  await setImmediate();
  assert.equal(attempts, 2);
  delivery.stopProjectionRecovery();
  service.stopBackgroundWork();
  let joined = false;
  const drained = service.waitForBackgroundWork().then(() => { joined = true; });
  try {
    await setImmediate();
    assert.equal(retrySignal?.aborted, true);
    assert.equal(joined, false);
  } finally {
    release.resolve();
    await drained;
  }
  assert.equal(writes, 0);
  assert.equal(timers.size, 0);

  const stoppedSignal = retrySignal;
  delivery.startProjectionRecovery();
  const [resume] = timers;
  timers.delete(resume);
  resume();
  await setImmediate();
  assert.equal(attempts, 3);
  assert.equal(writes, 1);
  assert.equal(stoppedSignal.aborted, true);
  assert.equal(retrySignal.aborted, false);
  service.stopBackgroundWork();
  delivery.stopProjectionRecovery();
  await service.waitForBackgroundWork();
  assert.equal(retrySignal.aborted, true);
});

test("recovery after quiesce rearms a consumed title retry before the journal drain finishes", async () => {
  const signals = [];
  const timers = new Set();
  const journal = Promise.withResolvers();
  const firstTitle = Promise.withResolvers();
  const fire = () => {
    assert.equal(timers.size, 1);
    const [callback] = timers;
    timers.delete(callback);
    callback();
  };
  const delivery = new TurnEndDeliveryService({
    setTimer: callback => { timers.add(callback); return callback; },
    clearTimer: callback => timers.delete(callback),
    terminalCommits: {
      recoverProjecting: async () => {},
      pendingProjections: () => journal.promise,
      backfillReadyAnswerTitles: async ({ signal }) => {
        signals.push(signal);
        if (signals.length === 1) {
          firstTitle.resolve();
          throw new Error("database is busy");
        }
      },
    },
  });
  const { service } = coordinator({
    startTimers: () => delivery.startProjectionRecovery(),
    retryTerminalProjections: options => delivery.retryPendingProjections({ ...options, recoverProjecting: true }),
  });
  await service.start();
  try {
    await firstTitle.promise;
    await setImmediate();
    service.stopBackgroundWork();
    fire();
    await setImmediate();
    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, true);
    assert.equal(timers.size, 0);
    service.resumeTitleRecovery();
    service.resumeTitleRecovery();
    fire();
    await setImmediate();
    assert.equal(signals.length, 2);
    assert.equal(signals[1].aborted, false);
  } finally {
    delivery.stopProjectionRecovery();
    service.stopBackgroundWork();
    journal.resolve([]);
    await service.waitForBackgroundWork();
  }
  assert.equal(signals[1].aborted, true);
  assert.equal(timers.size, 0);
});

test("optional metadata failure and retry never reset readiness", async () => {
  let fail = true;
  let release;
  const { service, health } = coordinator({
    backfillProviderMetadata: async () => {
      if (fail) throw new Error("metadata unavailable");
      await new Promise((resolve) => { release = resolve; });
    },
  });
  await service.start();
  await service.waitForBackgroundWork();
  assert.equal(health.snapshot().ready, true);
  assert.equal(health.snapshot().startup.operations.find((entry) => entry.id === "provider-metadata").state, "failed");
  fail = false;
  service.requestRetry({ startedAtMs: health.snapshot().startup.startedAtMs });
  await service.waitForRetry();
  assert.equal(health.snapshot().ready, true);
  await setImmediate();
  release();
  await service.waitForBackgroundWork();
  assert.equal(health.snapshot().startup.operations.find((entry) => entry.id === "provider-metadata").state, "completed");
});


test("Desktop Control boot traces file, ACL, pipe and publish phases under the same startup ID", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-desktop-startup-trace-"));
  const databaseFile = path.join(root, "traces.sqlite");
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const failing of [false, true]) {
    await t.test(failing ? "publication failure is retained" : "fresh startup reaches Ready", async () => {
      const startupTraceId = failing ? "desktop-failed" : "desktop-success";
      const startupId = `startup:${startupTraceId}`;
      let aclCalls = 0;
      const error = new Error("fixture-private-acl-message");
      const control = new DesktopControlServer({
        runtimeRoot: path.join(root, startupTraceId),
        handler: async () => ({}),
        protectSecret: async () => {
          if (++aclCalls === 2 && failing) throw error;
        },
      });
      const store = new CommandTraceWorkerStore({ databaseFile });
      try {
        await store.initialize();
        const { service, health } = coordinator({
          commandTrace: new CommandTraceService({ store }), startupTraceId,
          startDesktopControl: measurePhase => control.start(measurePhase),
        });
        if (failing) {
          await assert.rejects(service.start(), cause => cause === error);
        } else {
          await service.start();
          await service.waitForBackgroundWork();
        }
        assert.equal(health.snapshot().ready, !failing);
      } finally {
        await control.close();
        await store.close();
      }

      const reader = new CommandTraceWorkerStore({ databaseFile });
      let rows;
      try {
        await reader.initialize();
        rows = await reader.readCommandTimeline(startupId);
      } finally {
        await reader.close();
      }
      const desktop = rows.filter(row => row.stage.startsWith("startup-desktop-control"));
      assert.ok(desktop.every(row => row.commandId === startupId && row.metadata.startupTraceId === startupTraceId));
      assert.doesNotMatch(JSON.stringify(desktop), /fixture-private-acl-message|hub-desktop-startup-trace/u);
      const phases = desktop.filter(row => row.outcome !== "started").map(row =>
        [row.stage.replace("startup-desktop-control", "").replace(/^-/, ""), row.outcome]);
      const prefix = ["secret-read", "secret-write", "secret-acl", "secret-readback", "pipe-listen",
        "endpoint-directory", "endpoint-write"].map(name => [name, "succeeded"]);
      assert.deepEqual(phases, [...prefix, ["endpoint-temp-acl", failing ? "failed" : "succeeded"],
        ...(failing ? [["endpoint-cleanup", "succeeded"], ["pipe-close-after-failure", "succeeded"]]
          : [["endpoint-rename", "succeeded"], ["endpoint-acl", "succeeded"], ["endpoint-cleanup", "succeeded"]]),
        ["", failing ? "failed" : "succeeded"]]);
      const starts = desktop.filter(row => row.outcome === "started");
      assert.equal(starts.length, phases.length);
      for (const row of desktop.filter(row => row.outcome !== "started")) {
        assert.ok(Number.isFinite(row.monotonicDurationMs));
        assert.ok(starts.some(start => start.stage === row.stage
          && start.metadata.operationSpanId === row.metadata.operationSpanId));
      }
    });
  }
});

test("Ready and existing startup trace do not depend on a never-resolving old-run recovery port", async () => {
  const records = [];
  let recoveries = 0;
  const { service, health } = coordinator({
    recoverRuns: () => { recoveries++; return new Promise(() => {}); },
    commandTrace: new CommandTraceService({ store: {
      appendBestEffort: span => { records.push(span); return true; },
    }, metadata: { instanceId: "runtime-1" } }), startupTraceId: "startup-1",
  });
  await service.start();
  await service.waitForBackgroundWork();
  assert.equal(recoveries, 0);
  assert.equal(health.snapshot().ready, true);
  assert.equal(records.some(record => record.stage === "startup-runs"), false);
  assert.ok(records.some(record => record.stage === "startup-readiness" && record.outcome === "succeeded"));
});

test("failed retry retains both selection attempts on the original provider startup trace", async () => {
  const records = [];
  const health = createRuntimeHealth();
  const { service } = coordinator({
    health,
    initializeProvider: async () => {
      const startedAtMs = Date.now();
      health.setDiagnosticSource("codexExecutableUpdate", () => ({
        startupSelection: {
          startedAtMs, durationMs: 11, outcome: "failed", phases: { inspectionCustodyMs: 9 },
          previousAttempt: { startedAtMs, durationMs: 25, outcome: "failed", phases: { canaryMs: 23 } },
        },
      }));
      throw new Error("fixture provider failed");
    },
    providerIsRunning: () => false,
    commandTrace: new CommandTraceService({ store: {
      appendBestEffort: span => { records.push(span); return true; },
    } }), startupTraceId: "startup-selection-1",
  });
  await service.start();
  const failure = records.find(row => row.stage === "startup-provider" && row.outcome === "failed");
  assert.equal(failure.commandId, "startup:startup-selection-1");
  assert.equal(failure.metadata.codexSelection.outcome, "failed");
  assert.deepEqual(failure.metadata.codexSelection.phases, { inspectionCustodyMs: 9 });
  assert.equal(failure.metadata.codexSelection.previousAttempt.outcome, "failed");
  assert.deepEqual(failure.metadata.codexSelection.previousAttempt.phases, { canaryMs: 23 });
});

test("Ready waits for admission and stays ready during blocked accounting and retry", async () => {
  const accounting = Promise.withResolvers();
  let failed = true;
  let telegram = 0;
  const { service, calls, health } = coordinator({
    prepareStartupCommandAdmission: async () => calls.push("admission"),
    retryTerminalProjections: async () => {
      assert.equal(health.snapshot().ready, true);
      await accounting.promise;
      if (failed) throw new Error("journal busy");
    },
    retryNotifications: async () => { telegram++; },
  });
  await service.start();
  assert.ok(calls.indexOf("admission") < calls.indexOf("ready"));
  assert.equal(health.snapshot().ready, true);
  accounting.resolve();
  await service.waitForBackgroundWork();
  const operation = () => health.snapshot().startup.operations.find(({ id }) => id === "terminal-projections");
  assert.equal(operation().state, "failed");
  failed = false;
  service.requestRetry({ startedAtMs: health.snapshot().startup.startedAtMs });
  await service.waitForRetry();
  assert.equal(operation().state, "completed");
  assert.equal(telegram, 1);
});

test("failed command admission prevents Ready and background delivery", async () => {
  const { service, health, calls } = coordinator({
    prepareStartupCommandAdmission: async () => { throw new Error("unresolved command"); },
  });
  await assert.rejects(service.start(), /unresolved command/);
  assert.equal(health.snapshot().ready, false);
  assert.equal(calls.includes("ready"), false);
  assert.equal(calls.includes("notifications"), false);
});

test("transient Telegram registration retries after Ready and honors retry_after", async () => {
  const attempts = [];
  const { service, health } = coordinator({
    async registerTelegramCommands({ signal }) {
      signal.throwIfAborted();
      assert.equal(health.snapshot().ready, true);
      attempts.push(performance.now());
      if (attempts.length === 1) throw Object.assign(new Error("rate limited"), {
        retryable: true, retryAfterMs: 650,
      });
    },
  });
  await service.start();
  assert.equal(health.snapshot().ready, true);
  assert.deepEqual(attempts, []);
  await service.waitForBackgroundWork();
  assert.equal(attempts.length, 2);
  assert.ok(attempts[1] - attempts[0] >= 620);
  assert.equal(health.snapshot().startup.operations.find(({ id }) => id === "telegram").state, "completed");
});

test("permanent Telegram registration denial keeps Hub ready and does not retry", async () => {
  let attempts = 0;
  const { service, health } = coordinator({
    async registerTelegramCommands() {
      attempts++;
      throw new Error("invalid Telegram credentials");
    },
  });
  await service.start();
  await service.waitForBackgroundWork();
  assert.equal(attempts, 1);
  assert.equal(health.snapshot().ready, true);
  const operation = health.snapshot().startup.operations.find(({ id }) => id === "telegram");
  assert.equal(operation.state, "failed");
  assert.equal(operation.background, true);
});

test("shutdown cancels Telegram registration retry without sending again", async () => {
  const started = Promise.withResolvers();
  let attempts = 0;
  const { service, health } = coordinator({
    async registerTelegramCommands() {
      attempts++;
      started.resolve();
      throw Object.assign(new Error("network unavailable"), { retryable: true, retryAfterMs: 60_000 });
    },
  });
  await service.start();
  await started.promise;
  service.stopBackgroundWork();
  await service.waitForBackgroundWork();
  assert.equal(attempts, 1);
  assert.equal(health.snapshot().startup.operations.find(({ id }) => id === "telegram").state, "skipped");
});
