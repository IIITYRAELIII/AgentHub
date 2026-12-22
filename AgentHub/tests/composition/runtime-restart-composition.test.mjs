import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { RestartRequestService } from "../../src/application/restart-request-service.mjs";
import { StorageRetentionService } from "../../src/application/storage-retention-service.mjs";
import { createRuntimeRestartComposition } from "../../src/composition/runtime-restart-composition.mjs";
import { restartRequestProjection, restartUiProjection } from "../../src/domain/maintenance-operation.mjs";
import { MaintenanceOperationStore } from "../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { TaskDiffStore } from "../../src/infrastructure/persistence/task-diff-store.mjs";
import { createCommandTraceComposition } from "../../src/composition/command-trace-composition.mjs";
import { createRuntimeRestartWiring } from "../../src/composition/runtime-restart-wiring-composition.mjs";
import { CommandTraceWorkerStore } from "../../src/infrastructure/persistence/command-trace-worker-store.mjs";
import { ProviderLoginService } from "../../src/application/provider-login-service.mjs";
import { EventEmitter } from "node:events";
import { packageBindingDigest, packageDigest, packageDirectory, packageFile } from "../../src/infrastructure/filesystem/runtime-package-target.mjs";
import { appendRotatingLog } from "../../src/infrastructure/persistence/rotating-log.mjs";

test("held log append cannot delay or defer the instance release callback", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-restart-log-release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logFile = path.join(root, "agent-hub.log");
  const realAppend = fs.appendFile;
  let entered, resume;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const append = t.mock.method(fs, "appendFile", async (file, ...args) => {
    if (file === logFile) {
      entered();
      await gate;
    }
    return realAppend(file, ...args);
  });
  syncBuiltinESMExports();
  let releases = 0;
  const noop = () => {};
  const { runtimeResources } = createRuntimeRestartComposition({
    getRestartRequest: noop,
    updateOffset: noop,
    hasBlockingWork: noop,
    setWaiting: noop,
    updateRestartMessage: noop,
    saveState: noop,
    beginStopping: noop,
    stopRuntimeTimers: noop,
    instanceGuard: { release: () => { releases++; } },
  });
  const write = appendRotatingLog(logFile, "retiring Hub\n");
  try {
    await started;
    const result = await runtimeResources.releaseLock({ timeoutMs: 1_000 });
    assert.equal(result.ok, true);
    assert.equal(releases, 1);
    await assert.rejects(readFile(logFile, "utf8"), { code: "ENOENT" });
  } finally {
    resume();
    await write;
    append.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(logFile, "utf8"), "retiring Hub\n");
  assert.equal(releases, 1);
});

test("restart composition records the original through its trace service and closes the composition worker", async t => {
  const area = await realpath(await mkdtemp(path.join(os.tmpdir(), "hub398-restart-trace-")));
  const root = path.join(area, "runtime"), scratchRoot = path.join(area, "scratch");
  await mkdir(root); await mkdir(scratchRoot);
  const databaseFile = path.join(root, "data", "traces.sqlite");
  const noop = async () => {};
  let reopened;
  let closed = false;
  const trace = createCommandTraceComposition({ databaseFile });
  try {
    await mkdir(path.join(root, "data"), { recursive: true });
    await writeFile(path.join(root, "config.json"), "{}");
    await trace.initialize();
    const operationId = "exact-package-original";
    const dataDir = path.join(root, "data");
    const oldManifest = {
      releaseId: "trace-old", version: "2.0.4", publicVersion: "2.0.4",
      versionScheme: "semver-build-v1", releaseVersion: "2.0.4+build.17", buildNumber: 17,
    };
    const nextManifest = {
      ...oldManifest, releaseId: "trace-new", version: "2.0.5", publicVersion: "2.0.5",
      releaseVersion: "2.0.5+build.18", buildNumber: 18, publicationRevision: "a".repeat(40),
    };
    const pointerRaw = JSON.stringify({ current: oldManifest.releaseId });
    const oldRaw = JSON.stringify(oldManifest);
    await mkdir(path.join(root, "releases", oldManifest.releaseId), { recursive: true });
    await writeFile(path.join(root, "current.json"), pointerRaw);
    await writeFile(path.join(root, "releases", oldManifest.releaseId, "runtime-manifest.json"), oldRaw);
    const inputs = {};
    for (const [key, contents] of Object.entries({
      archive: "fixture-archive", descriptor: "{}", installer: "fixture-installer",
      runtimeManifest: JSON.stringify(nextManifest),
    })) {
      const file = path.join(root, `package-${key}`);
      await writeFile(file, contents);
      inputs[key] = await packageFile(file);
    }
    const binding = {
      operationId, runtimeRoot: root, dataDir, scratchRoot, scratch: await packageDirectory(scratchRoot),
      roots: { runtime: await packageDirectory(root), data: await packageDirectory(dataDir) },
      old: { releaseId: oldManifest.releaseId,
        currentSha256: packageDigest(pointerRaw), manifestSha256: packageDigest(oldRaw) },
      target: { releaseId: nextManifest.releaseId, version: nextManifest.releaseVersion,
        sourceCommit: nextManifest.publicationRevision, ...inputs },
    };
    const store = new MaintenanceOperationStore({ dataDir });
    const request = store.create({ operationId, kind: "restart",
      streamId: "agent-hub-runtime", threadId: "agent-hub-runtime",
      status: "running", phase: "running",
      metadata: { packageHandoff: { schema: 1, binding, sha256: packageBindingDigest(binding) } },
    });
    let blocked = true, stoppingAttempts = 0, newAttempts = 0;
    const effects = [];
    const create = store.create.bind(store);
    t.mock.method(store, "create", (...args) => { newAttempts++; return create(...args); });
    const wiring = createRuntimeRestartWiring({
      taskRuns: { values: () => [] }, agentProviders: {},
      runCoordinator: { hasPendingAdmission: () => blocked },
      backgroundJobs: { activeSize: 0 }, streamMaintenance: { activeCount: () => 0 },
      getRestartRequest: () => request, isStopping: () => false,
      restartRequestService: { canPerform: () => true },
      runtimeRestart: {
        getRestartRequest: () => request, updateOffset: () => 0,
        isStopping: () => false, beginStopping: () => { stoppingAttempts++; return false; },
        setWaiting: async () => effects.push("waiting-state"), setStopping: () => effects.push("stopping-state"),
        updateRestartMessage: async () => effects.push("restart-message"), saveState: async () => effects.push("save-state"),
        stopRuntimeTimers: () => effects.push("stop-timers"), stopCodexAppServerTree: async () => effects.push("stop-provider"),
        maintenanceOperations: store,
        commandTrace: { ...trace, close: async () => { await trace.close(); closed = true; } },
        workLogUsageStore: { close: noop }, rateLimitHistoryStore: { close: noop },
        taskSyncStore: { close: noop }, workspaceCatalogStore: { close: noop },
        taskReadStateStore: { close: noop }, runtimeStateStore: { close: noop },
      },
    });
    assert.equal(wiring.restartBlockingWorkCount(), 1);
    blocked = false;
    assert.equal(wiring.restartBlockingWorkCount(), 0);
    await wiring.performRestart();
    assert.equal(stoppingAttempts, 1, "verified package reaches the synchronous stopping fence");
    assert.deepEqual(effects, [], "a declined fence cannot begin restart or stop the running resources");
    assert.equal(newAttempts, 0, "a declined restart cannot manufacture a replacement original");
    assert.deepEqual(store.getReadonly(operationId), request, "declined stopping fence grants no package attempt");
    assert.equal((await wiring.runtimeResources.finalize()).ok, true);
    assert.equal(closed, true);
    assert.equal(trace.store.stats().workerRunning, false);
    reopened = new CommandTraceWorkerStore({ databaseFile });
    const spans = await reopened.readCommandTimeline(request.operationId);
    assert.deepEqual(spans.filter(span => span.stage === "restart-readiness").map(span => span.outcome), ["waiting", "ready"]);
    assert.deepEqual(spans.filter(span => span.stage === "restart-package-backup-preflight").map(span => span.outcome), ["started", "succeeded"]);
    assert.ok(spans.find(span => span.stage === "restart-package-backup-preflight" && span.outcome === "succeeded").monotonicDurationMs >= 0);
  } finally {
    await trace.close(); await reopened?.close();
    await rm(area, { recursive: true, force: true });
  }
});

test("hub410 actual restart resources join own sign-in cleanup before closing provider transport", async () => {
  let releaseCancel, cancelStarted;
  const pendingCancel = new Promise(resolve => { releaseCancel = resolve; });
  const cancelEntered = new Promise(resolve => { cancelStarted = resolve; });
  const events = [], worker = new EventEmitter(); worker.pid = 4242;
  worker.stdout = new EventEmitter(); worker.stderr = new EventEmitter(); worker.kill = () => events.push("own-login-kill");
  const providerLogin = new ProviderLoginService({
    sendRpc: async (method, params) => {
      if (method === "account/login/start") return { loginId: "synthetic-login", authUrl: "https://auth.example/test" };
      if (method === "account/login/cancel") { events.push(`cancel:${params.loginId}`); cancelStarted(); await pendingCancel; }
      return {};
    },
    resolveClaudeInvocation: () => ({ command: "unused-cli" }), spawnProcess: () => worker,
    stopProcessTree: async pid => { events.push(`stop:${pid}`); return true; },
    readClaudeLoggedIn: async () => true, claudeUrlWaitMs: 0,
    timers: { setTimeout: () => null, clearTimeout() {} }, logger: { error() {} },
  });
  const noop = async () => {}, store = { close: noop };
  const { runtimeResources } = createRuntimeRestartComposition({
    getRestartRequest: () => null, updateOffset: () => 0, hasBlockingWork: () => false,
    setWaiting: noop, updateRestartMessage: noop, saveState: noop, beginStopping: () => true, stopRuntimeTimers: () => {},
    providerLogin, stopCodexAppServerTree: async () => events.push("codex-transport-closed"),
    miniAppLifecycle: { closeSharedDashboardBot: noop, closePublisher: noop, closeDirectGateway: noop, closeQuickTunnel: noop, closePublicServer: noop, closeLocalServer: noop },
    desktopControlServer: () => store, desktopAttachments: store, runtimeCommandServer: store, hubMcpServer: store,
    workLogUsageStore: store, rateLimitHistoryStore: store, providerTurnTelemetryStore: store, fileTransferService: store,
    taskSyncStore: store, messagePins: store, workspaceCatalogStore: store, taskReadStateStore: store, commandTrace: store, runtimeStateStore: store,
  });
  try {
    await providerLogin.start("codex"); await providerLogin.start("claude");
    const closing = runtimeResources.close({ reason: "restart" });
    await cancelEntered;
    assert.equal(events.includes("codex-transport-closed"), false, "transport cannot close before its sign-in cancellation joins");
    releaseCancel(); assert.equal((await closing).ok, true);
    assert.deepEqual(providerLogin.snapshot().map(entry => entry.status), ["cancelled", "cancelled"]);
    assert.ok(events.includes("stop:4242")); assert.equal(events.includes("stop:777"), false);
    assert.ok(events.indexOf("cancel:synthetic-login") < events.indexOf("codex-transport-closed"));
    providerLogin.resume(); assert.equal((await providerLogin.start("codex")).status, "pending");
    await providerLogin.close();
    assert.equal((await runtimeResources.finalize()).ok, true);
    providerLogin.resume(); await assert.rejects(providerLogin.start("codex"), /останавливается/u);
  } finally { releaseCancel(); providerLogin.dispose(); }
});

test("the existing restart drain persists the latest remembered diff before replacement", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(),"hub315-drain-"));
  const filePath = path.join(root,"diffs.json");
  const noop = async()=>{};
  const taskDiffs = new TaskDiffStore({filePath});
  try {
    await taskDiffs.set("one","old");
    taskDiffs.remember("one","last");
    taskDiffs.remember("two","independent");
    const {runtimeResources} = createRuntimeRestartComposition({
      taskDiffs,journalStartupReady:Promise.resolve(),
      stopCodexAppServerTree:noop,
      getRestartRequest:()=>null,updateOffset:()=>0,hasBlockingWork:()=>false,
      setWaiting:noop,updateRestartMessage:noop,saveState:noop,
      beginStopping:()=>true,stopRuntimeTimers:noop,
      runtimeStateCoordinator:{flush:noop},
      telegramDeliveryService:{waitForBindingWrites:noop},
      mediaController:{waitForWrites:noop}, taskSyncStore:{save:noop},
      deliveryOutbox:{waitForIdle:noop}, backgroundJobStore:{waitForWrites:noop},
      failedUpdateStore:{waitForWrites:noop},
    });
    await runtimeResources.drain();
    const reopened = new TaskDiffStore({filePath}); await reopened.load();
    assert.equal(reopened.get("one"),"last");
    assert.equal(reopened.get("two"),"independent");
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("deferred restart recovery settles durable cutover before readiness and permits a new request", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-restart-recovery-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const store = new MaintenanceOperationStore({ dataDir: directory });
  const target = { streamId: "stream-exact", threadId: "thread-exact" };
  const operation = store.create({
    kind: "restart", ...target, status: "running", phase: "cutover",
  });
  let request = restartRequestProjection(operation);
  const getRequest = () => request;
  const setRequest = (value) => { request = value; };
  const noop = async () => {};
  const events = [];
  const recoverySave = Promise.withResolvers();
  const recoverySaved = Promise.withResolvers();
  let next;
  const service = new RestartRequestService({
    operationStore: store,
    currentTarget: () => target,
    getRequest, setRequest,
    blockingWorkCount: () => 0,
    currentChatId: () => null,
    updateOffset: () => 0,
    processingUpdateId: () => null,
    saveState: async () => {
      if (request === null && store.get(operation.operationId).status === "failed") {
        recoverySave.resolve();
        await recoverySaved.promise;
      }
    },
    announceDesktop: noop,
    sendTelegram: noop,
    performRestart: noop,
    scheduleRestart: () => {},
  });
  const { runtimeRestart } = createRuntimeRestartComposition({
    getRestartRequest: getRequest,
    setRestartRequest: setRequest,
    failRestartOperation: (error, evidence, id) => service.fail(id, error, evidence),
    saveState: noop,
    updateOffset: () => 0,
    hasBlockingWork: () => false,
    setWaiting: (value) => service.setWaiting(value),
    isStopping: () => false,
    setStopping: () => {},
    beginStopping: () => true,
    stopRuntimeTimers: () => {},
    stopCodexAppServerTree: noop,
    runtimeCommandServer: { start: noop },
    hubMcpServer: { start: noop },
    desktopControlServer: () => ({ start: noop }),
    miniAppLifecycle: { start: noop },
    instanceGuard: {
      acquire: async () => events.push("lock"),
      markReady: async () => {
        assert.equal(store.get(operation.operationId).status, "failed");
        assert.equal(request.operationId, next.operationId);
        events.push("ready");
      },
    },
    isCodex: () => true,
    startCodexAppServer: async () => events.push("provider-start"),
    initializeCodex: async options => {
      assert.deepEqual(options, { attachSelectedThread: false });
      events.push("provider-initialize");
    },
    taskRuns: { values: () => [] },
    runRecovery: { recoverAll: noop },
    updateRestartMessage: async () => {
      assert.equal(request.operationId, operation.operationId);
      events.push("message");
    },
    startRuntimeTimers: () => {
      assert.equal(events.at(-1), "ready");
      events.push("timers");
    },
  });

  // Deferred cutover bypasses RestartRequestService.#perform; recovery must own settlement.
  const recovery = runtimeRestart.recoverPrevious(new Error("replacement did not acquire lock"), { lockReleased: true });
  try {
    await recoverySave.promise;
    next = await service.fromDesktop();
    assert.equal(next.accepted, true);
  } finally {
    recoverySaved.resolve();
    await recovery;
  }

  const reopenedStore = new MaintenanceOperationStore({ dataDir: directory });
  const recovered = reopenedStore.get(operation.operationId);
  assert.equal(recovered.status, "failed");
  assert.equal(recovered.outcome, "failed");
  assert.equal(recovered.metadata.error, "replacement did not acquire lock");
  assert.deepEqual(recovered.blockers, []);
  assert.equal(restartUiProjection(recovered).pending, false);
  assert.equal(reopenedStore.activeFor({ kind: "restart", ...target }).operationId, next.operationId);
  assert.deepEqual(events, ["lock", "provider-start", "provider-initialize", "message", "ready", "timers"]);
  assert.notEqual(next.operationId, operation.operationId);
  assert.equal(reopenedStore.get(operation.operationId).revision, recovered.revision);
});

test("a Desktop restart admitted during the previous refusal gets its own cutover", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-restart-settlement-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new MaintenanceOperationStore({ dataDir: directory });
  const target = { streamId: "stream", threadId: "thread" };
  const original = store.create({ kind: "restart", ...target,
    metadata: { notifyTelegram: true, chatId: 1, messageId: 11 } });
  let request = restartRequestProjection(original);
  let stopping = false;
  let wiring;
  const getRequest = () => request;
  const setRequest = value => { request = value; };
  const isStopping = () => stopping;
  const retained = Promise.withResolvers();
  const listEntered = Promise.withResolvers();
  const saveEntered = Promise.withResolvers();
  const saveReleased = Promise.withResolvers();
  const saveState = async () => {
    if (request === null && store.get(original.operationId).status === "failed") {
      saveEntered.resolve();
      await saveReleased.promise;
    }
  };
  const retention = new StorageRetentionService({
    store, isStopping,
    readContext: () => ({ ready: true, releaseId: "release" }),
    withLease: fn => fn({ assertOwned() {} }),
    owners: [{
      id: "fixture-owner",
      async list() {
        listEntered.resolve();
        await retained.promise;
        return { items: [], done: true };
      },
      preview: () => assert.fail("list returned no items"),
      prune: () => assert.fail("list returned no items"),
      reconcile: () => assert.fail("list returned no items"),
    }],
  });
  const scheduled = [];
  const notifications = [];
  const began = [];
  const noop = async () => {};
  const service = new RestartRequestService({
    operationStore: store, currentTarget: () => target, getRequest, setRequest, isStopping, saveState,
    currentChatId: () => 1, blockingWorkCount: () => 0, updateOffset: () => 0,
    announceDesktop: noop, scheduleRestart: callback => scheduled.push(callback),
    performRestart: (...args) => wiring.performRestart(...args),
  });
  wiring = createRuntimeRestartWiring({
    taskRuns: { values: () => [] }, runCoordinator: { hasPendingAdmission: () => false },
    agentProviders: {}, backgroundJobs: { activeSize: 0 }, streamMaintenance: { activeCount: () => 0 },
    getRestartRequest: getRequest, isStopping, restartRequestService: service,
    runtimeRestart: {
      getRestartRequest: getRequest, setRestartRequest: setRequest, isStopping, storageRetention: retention,
      failRestartOperation: (error, evidence, operationId) => service.fail(operationId, error, evidence),
      setStopping: value => { stopping = value; },
      beginStopping: () => { began.push(request.operationId); stopping = true; return true; },
      updateOffset: () => 0, setWaiting: value => service.setWaiting(value), saveState,
      stopRuntimeTimers: () => retention.stop(), mediaController: { stop() {} },
      telegram: async (_method, data) => { notifications.push(data); },
      updateRestartMessage: (...args) => wiring.updateRestartMessage(...args),
    },
  });
  const controller = wiring.runtimeRestart;
  const ok = async () => ({ ok: true });
  controller.resources = { quiesce: ok, drain: ok, close: ok, releaseLock: ok, recover: ok, finalize: ok };
  controller.launchReplacement = async () => ({ lock: { pid: 42 }, attempt: 1 });
  controller.finishSuccessfulReplacement = noop;
  controller.logger = { log() {}, error() {} };
  const flight = retention.runOnce();
  let first;
  let second;
  try {
    await listEntered.promise;
    first = service.performScheduled(original.operationId);
    await saveEntered.promise;
    assert.equal(request, null);
    const next = await service.fromDesktop();
    assert.equal(next.accepted, true);
    assert.equal(scheduled.length, 1);
    assert.equal(request.operationId, next.operationId);
    assert.equal(store.getReadonly(next.operationId).status, "requested");
    second = service.performScheduled(next.operationId);
    await Promise.resolve();
    assert.deepEqual(began, []);
    retained.resolve();
    await flight;
    saveReleased.resolve();
    assert.equal((await first).status, "aborted");
    assert.equal(request?.operationId, next.operationId);
    assert.equal((await second).status, "replaced");
    assert.deepEqual(began, [next.operationId]);
    assert.equal(store.getReadonly(original.operationId).status, "failed");
    assert.equal(store.getReadonly(next.operationId).phase, "cutover");
    assert.deepEqual(notifications.map(data => data.message_id), [11]);
  } finally {
    retained.resolve();
    saveReleased.resolve();
    await Promise.allSettled([flight, first, second]);
  }
});
