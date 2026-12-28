import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";

import { createTaskCatalogFinalizationComposition } from "../../src/composition/task-catalog-finalization-composition.mjs";
import { TaskCatalogService } from "../../src/application/task-catalog-service.mjs";
import { catalogEntriesWithoutLiveActivity } from "../../src/providers/codex/codex-rollout-activity.mjs";
import { mergeTaskCatalog } from "../../src/application/task-catalog-projection.mjs";
import { createTaskStateWiring } from "../../src/composition/task-state-wiring-composition.mjs";
import { CommandTraceService } from "../../src/application/command-trace-service.mjs";
import { TerminalTurnCommitService } from "../../src/application/terminal-turn-commit-service.mjs";
import { createWorkLogUsageStore } from "../../src/application/work-log-usage-store.mjs";
import { JournalDatabase } from "../../src/infrastructure/persistence/journal-database.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { WorkLogUsageRepository } from "../../src/infrastructure/persistence/work-log-usage-repository.mjs";
import { WorkLogUsageSyncWorkerStore } from "../../src/runtime/work-log-usage-sync-worker-client.mjs";
import { claimCustodyFixture } from "../fixtures/claim-custody-public-fixture.mjs";

test("live activity preserves the catalog deadline but new metadata still invalidates it", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hub-activity-"));
  const store = new LocalTaskSyncStore({ filePath: path.join(dir, "sync.json") });
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  await store.load();
  let now = Date.now();
  const run = {
    provider: "codex", threadId: "thread", turnId: "turn", status: "running",
    projectRoot: dir, taskTitle: "Activity", startedAt: new Date(now).toISOString(),
    model: "original", executionOwner: "hub",
  };
  let builds = 0;
  const published = [];
  const catalog = new TaskCatalogService({
    now: () => now, cacheMs: 30_000,
    commandTrace: new CommandTraceService({ store: { appendBestEffort: row => published.push(row.metadata) } }),
    build() { builds++; return mergeTaskCatalog([], [run]); },
  });
  const { syncTaskRun } = createTaskStateWiring({
    taskCatalogService: catalog, taskSyncStore: store, taskCatalog: catalog.entries,
    taskRuns: { forTask: () => run }, logger: { error: assert.fail },
  });
  await syncTaskRun(run);
  await catalog.refresh();
  for (let i = 1; i <= 6; i++) {
    now += 5_000;
    run.lastMeaningfulProgressAt = new Date(now).toISOString();
    await syncTaskRun(run, { activityAtMs: now - 100 });
    assert.equal(store.catalog({ nowMs: now })[0].lastActivityAtMs, now - 100);
    await catalog.refresh();
    assert.deepEqual(catalog.entries, mergeTaskCatalog([], [run]));
    assert.equal(builds, i === 6 ? 2 : 1);
  }
  run.model = "changed";
  await syncTaskRun(run);
  assert.equal(catalog.stale, true);
  await catalog.refresh();
  assert.equal(catalog.entries[0].model, run.model);
  assert.match(published[0].refreshCause, /^metadata:/u);
  assert.deepEqual(published.slice(1).map(row => row.refreshCause), ["expired", "metadata:model"]);
  assert.equal(catalog.applyRunActivity({ ...run, turnId: "another" }), false);
  const pending = catalog.refresh({ force: true });
  assert.equal(catalog.applyRunActivity(run), false);
  await pending;
  assert.equal(published.at(-1).refreshCause, "forced");
  assert.equal(published.at(-1).forced, true);
  await syncTaskRun(run, { active: false });
  assert.equal(catalog.stale, true);
  await catalog.refresh();
  assert.equal(published.at(-1).refreshCause, "finished");
});

test("a durable unknown flag survives managed clock updates without rebuilding the catalog", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hub-durable-activity-"));
  const store = new LocalTaskSyncStore({ filePath: path.join(dir, "sync.json") });
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  await store.load();
  let now = Date.now();
  const run = {
    provider: "codex", threadId: "thread", turnId: "turn", status: "running",
    projectRoot: dir, taskTitle: "Activity", startedAt: new Date(now).toISOString(),
    executionOwner: "hub",
  };
  let builds = 0;
  let externalTitle = "First";
  const catalog = new TaskCatalogService({
    now: () => now, cacheMs: 30_000,
    readTerminalRevisions: async turns => turns.map(() => null),
    build() {
      builds++;
      const durable = catalogEntriesWithoutLiveActivity(store.catalog({ nowMs: now }));
      return mergeTaskCatalog(durable.map(entry => ({ ...entry, title: externalTitle })), [run]);
    },
  });
  const { syncTaskRun } = createTaskStateWiring({
    taskCatalogService: catalog, taskSyncStore: store, taskCatalog: catalog.entries,
    taskRuns: { forTask: () => run }, logger: { error: assert.fail },
  });
  await syncTaskRun(run);
  await catalog.refresh();
  const [initial] = catalog.entries;
  assert.equal(initial.activityUnknown, true);
  assert.equal(initial.running, true);
  externalTitle = "Renamed";
  for (let tick = 1; tick <= 6; tick++) {
    now += 5_000;
    run.lastMeaningfulProgressAt = new Date(now).toISOString();
    await syncTaskRun(run);
    await catalog.refresh();
    assert.equal(builds, tick === 6 ? 2 : 1);
    assert.deepEqual(catalog.entries[0], {
      ...initial, lastActivityAtMs: now, title: tick === 6 ? externalTitle : initial.title,
    });
  }
  assert.equal(catalog.applyRunActivity({ ...run, activityUnknown: true }), false);
  assert.equal(catalog.applyRunActivity({ ...run, observer: true }), false);
  catalog.applyCommittedTerminal({ ...run, terminalRevision: 1, status: "completed" });
  assert.equal(catalog.applyRunActivity(run), false);
  assert.equal(catalog.entries[0].running, false);
  assert.equal(catalog.entries[0].activityUnknown, false);
});

function fixture({ synchronize, recordCatalog } = {}) {
  const events = [];
  const warnings = [];
  const requests = [];
  const entry = {
    provider: "codex", threadId: "thread-exact", projectRoot: "D:/catalog-fixture",
    title: "Current provider title", running: false,
  };
  const owner = createTaskCatalogFinalizationComposition({
    projects: [{ path: entry.projectRoot }],
    titleReconcileIntervalMs: 60_000,
    projectionProjectRoots: [entry.projectRoot],
    workLogUsageStore: {
      async synchronizeTaskTitlesAndProject(request) {
        requests.push(request);
        return synchronize?.(request);
      },
    },
    taskRuns: { bindStream() {}, forTask() { return null; }, values() { return []; } },
    savedLastTaskMessageRecord: () => null,
    deferredTaskMessageAtMs: () => 0,
    selectedTask: () => ({}),
    taskSyncStore: {
      async recordCatalog(catalog) { events.push(["record", catalog]); await recordCatalog?.(catalog); },
    },
    logger: { warn(message) { warnings.push(message); } },
  });
  const entries = () => [{ ...entry }];
  let source = entries();
  let reconcile;
  const service = new TaskCatalogService({
    build: (context) => owner.finalize(structuredClone(source), context),
    onPublished: (catalog, context) => { reconcile = owner.reconcileTitles(catalog, context); },
  });
  return {
    events, warnings, requests, entries, service,
    refresh(values = entries()) { source = values; return service.refresh({ force: true }); },
    reconciled: () => reconcile,
  };
}

test("catalog persists and publishes while journal titles are held, then retries the same data after conflict", async () => {
  let rejectProjection;
  const projection = new Promise((_resolve, reject) => { rejectProjection = reject; });
  const entered = Promise.withResolvers();
  let attempts = 0;
  const state = fixture({ synchronize: () => {
    if (++attempts !== 1) return { projected: true };
    entered.resolve();
    return projection;
  } });
  const catalog = await state.refresh();
  await entered.promise;
  assert.equal(catalog[0].title, "Current provider title");
  assert.deepEqual(state.events[0][1], catalog);
  assert.equal(state.service.revision, 1);
  assert.deepEqual(state.events.map(([kind]) => kind), ["record"]);
  rejectProjection(Object.assign(new Error("stale journal revision"), { code: "JOURNAL_PROJECTION_CONFLICT" }));
  await state.reconciled();
  assert.equal(state.warnings.length, 1);

  await state.refresh();
  await state.reconciled();
  assert.equal(attempts, 2, "deferred projection must keep unchanged titles dirty");
  assert.deepEqual(state.requests[1], state.requests[0]);
  await state.refresh();
  await state.reconciled();
  assert.equal(attempts, 2, "successful projection clears the existing reconciliation marker");
  assert.equal(state.events.filter(([kind]) => kind === "record").length, 3);
});

test("a derived title write failure cannot reject a durable catalog and is retried", async () => {
  const failure = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  let attempts = 0;
  const state = fixture({ synchronize: async () => { if (++attempts === 1) throw failure; } });
  assert.equal((await state.refresh())[0].title, "Current provider title");
  await state.reconciled();
  assert.deepEqual(state.events.map(([kind]) => kind), ["record"]);
  assert.equal(state.warnings.length, 1);
  await state.refresh();
  await state.reconciled();
  assert.equal(attempts, 2);
});

test("title projection skips intermediate catalogs but repairs a rename back to the original title", async () => {
  const held = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let calls = 0;
  const state = fixture({ synchronize: async () => {
    if (++calls === 2) {
      entered.resolve();
      await held.promise;
    }
  } });
  await state.refresh();
  await state.reconciled();
  await state.refresh([{ ...state.entries()[0], title: "Temporary renamed title" }]);
  await entered.promise;
  await state.refresh([{ ...state.entries()[0], title: "Superseded queued title" }]);
  await state.refresh();
  assert.equal(state.service.entries[0].title, "Current provider title");
  assert.equal(calls, 2);
  held.resolve();
  await state.reconciled();
  assert.equal(calls, 3);
  assert.deepEqual(state.requests[2].titles, state.requests[0].titles);
});

test("catalog keeps its published revision on a failed write and publishes a later retry", async () => {
  const failure = new Error("catalog persistence failed");
  let fail = false;
  const state = fixture({ recordCatalog: () => { if (fail) throw failure; } });
  await state.refresh();
  await state.reconciled();
  fail = true;
  const renamed = [{ ...state.entries()[0], title: "Renamed" }];
  await assert.rejects(state.refresh(renamed), error => error === failure);
  assert.equal(state.service.revision, 1);
  assert.equal(state.service.entries[0].title, "Current provider title");
  assert.equal(state.requests.length, 1);
  fail = false;
  assert.equal((await state.refresh(renamed))[0].title, "Renamed");
  await state.reconciled();
  assert.equal(state.service.revision, 2);
  assert.equal(state.requests.length, 2);
});

test("a committed catalog publishes while a later history write still holds the SQLite lane", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalog-own-commit-"));
  const file = path.join(root, "store.sqlite");
  const taskSyncStore = new LocalTaskSyncStore({
    filePath: path.join(root, "tasks.json"), databaseFile: file, taskLimit: 2_000, writeHistoryInWorker: true,
  });
  const blocker = new DatabaseSync(file);
  t.after(async () => {
    blocker.close();
    await taskSyncStore.close();
    await rm(root, { recursive: true, force: true });
  });
  await taskSyncStore.load();
  const foreign = { provider: "codex", threadId: "foreign-thread", projectRoot: root, turnId: "foreign-turn" };
  const entry = { provider: "codex", threadId: "catalog-thread", title: "Catalog title", projectRoot: root };
  const entries = Array.from({ length: 543 }, (_, i) => ({ ...entry, threadId: "catalog-" + i }));
  const committed = Promise.withResolvers();
  let foreignWrite;
  const recordCatalog = taskSyncStore.recordCatalog.bind(taskSyncStore);
  taskSyncStore.recordCatalog = async (...args) => {
    const result = await recordCatalog(...args);
    blocker.exec("BEGIN IMMEDIATE");
    foreignWrite = taskSyncStore.recordHistory(foreign, [{ id: foreign.turnId, answer: "Unrelated answer", completed: true }]);
    committed.resolve();
    return result;
  };
  const spans = [];
  const commandTrace = new CommandTraceService({ store: { appendBestEffort: span => spans.push(span) } });
  const owner = createTaskCatalogFinalizationComposition({
    taskRuns: { forTask: () => null, values: () => [] },
    savedLastTaskMessageRecord: () => null, deferredTaskMessageAtMs: () => 0, selectedTask: () => ({}),
    taskSyncStore, commandTrace,
  });
  const service = new TaskCatalogService({ commandTrace, build: context => owner.finalize(entries, context) });
  const refresh = service.refresh({ force: true });
  try {
    await Promise.race([committed.promise, refresh.then(() => assert.fail("catalog was not committed"))]);
    const published = await Promise.race([refresh, delay(650, null)]);
    assert.equal(published?.length, 543);
    assert.equal(taskSyncStore.catalog().length, 543);
    assert.equal(taskSyncStore.historyTurn(foreign), null);
    assert.equal(taskSyncStore.mutationDiagnostics().queued, 1);
    const publication = spans.find(span => span.stage === "task-catalog-published");
    const commit = spans.find(span => span.commandId === publication.commandId
      && span.stage === "task-catalog-durable-save" && span.outcome === "succeeded");
    assert.ok(commit.metadata.catalogQueueWaitMs >= 0);
    assert.ok(commit.metadata.catalogExecutionMs > 0);
    assert.ok(commit.metadata.catalogContentionWaitMs >= 0);
  } finally {
    if (blocker.isTransaction) blocker.exec("ROLLBACK");
    await Promise.allSettled([refresh, foreignWrite]);
  }
  assert.equal(taskSyncStore.historyTurn(foreign)?.answer, "Unrelated answer");
});

test("catalog, managed Claim and durable terminal finish while a three-project title worker is held", {
  timeout: 60_000,
}, async (t) => {
  const f = await claimCustodyFixture(t, { unassigned: true, databaseName: "journal.sqlite" });
  const databaseFile = path.join(f.root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const firstBatchCommitted = Promise.withResolvers();
  const firstBatchGate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const releaseFirstBatch = () => {
    Atomics.store(firstBatchGate, 0, 1);
    Atomics.notify(firstBatchGate, 0);
  };
  const retryReadEntered = Promise.withResolvers();
  const retryReadGate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const releaseRetryRead = () => {
    Atomics.store(retryReadGate, 0, 1);
    Atomics.notify(retryReadGate, 0);
  };
  const instrumentedWorker = new URL("data:text/javascript," + encodeURIComponent(`
    import { parentPort, workerData } from "node:worker_threads";
    const { JournalDatabase } = await import(workerData.journalUrl);
    const upsert = JournalDatabase.prototype.upsertRecords;
    const read = JournalDatabase.prototype.taskTitleMetadata;
    let holdRetry = false;
    let heldFirstBatch = false;
    JournalDatabase.prototype.upsertRecords = async function (...args) {
      try {
        const result = await upsert.apply(this, args);
        if (!heldFirstBatch) {
          heldFirstBatch = true;
          parentPort.postMessage({ type: "test-first-title-batch", upserted: result.upserted });
          await Atomics.waitAsync(workerData.firstBatchGate, 0, 0).value;
        }
        return result;
      } catch (error) {
        if (error.code === "JOURNAL_REVISION_CONFLICT") holdRetry = true;
        throw error;
      }
    };
    JournalDatabase.prototype.taskTitleMetadata = async function (title) {
      if (holdRetry) {
        holdRetry = false;
        parentPort.postMessage({ type: "test-held-retry-read" });
        await Atomics.waitAsync(workerData.retryReadGate, 0, 0).value;
      }
      return read.call(this, title);
    };
    await import(workerData.workerUrl);
  `));
  class ObservedWorker extends Worker {
    constructor(workerUrl, { workerData }) {
      super(instrumentedWorker, {
        workerData: {
          ...workerData, workerUrl: workerUrl.href, firstBatchGate, retryReadGate,
          journalUrl: new URL("../../src/infrastructure/persistence/journal-database.mjs", import.meta.url).href,
        },
      });
      this.on("message", (message) => {
        if (message.type === "test-first-title-batch") firstBatchCommitted.resolve(message.upserted);
        if (message.type === "test-held-retry-read") retryReadEntered.resolve(true);
      });
    }
  }
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile, WorkerImpl: ObservedWorker });
  const taskSyncStore = new LocalTaskSyncStore({
    filePath: path.join(f.root, "tasks.json"), databaseFile, taskLimit: 5_000,
  });
  const dataDir = path.join(f.root, "data");
  const terminalStore = new ProviderTurnTerminalStore({ dataDir });
  const terminals = new TerminalTurnCommitService({ store: terminalStore });
  const workLogUsageStore = createWorkLogUsageStore({
    databaseFile, ledgerFile: path.join(f.root, "work-log.json"),
    defaultProjectRoot: f.root, usageSyncStore: worker,
    repositoryFactory: (options) => new WorkLogUsageRepository(options),
  });
  const spans = [];
  const commandTrace = new CommandTraceService({ store: { appendBestEffort: (span) => spans.push(span) } });
  worker.setTraceService(commandTrace);
  const projects = Array.from({ length: 3 }, (_, i) => ({ path: path.join(f.root, `project-${i}`) }));
  const entries = projects.flatMap(({ path: projectRoot }, project) => (
    Array.from({ length: 1_000 }, (_, i) => ({
      provider: "codex", projectRoot, projectName: `Project ${project}`, threadId: `thread-${project}-${i}`,
      title: `Title ${i}`,
    }))
  ));
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const results = [];
  let first = true;
  const synchronize = worker.synchronizeTaskTitles.bind(worker);
  worker.synchronizeTaskTitles = async (payload, options) => {
    const held = first;
    first = false;
    const result = await synchronize(payload, held ? {
      ...options,
      mutationLock: (mutate) => options.mutationLock(async () => {
        entered.resolve();
        await gate.promise;
        return mutate();
      }),
    } : options);
    results.push(result);
    return result;
  };
  const turn = (entry, taskTitle = entry.title) => ({
    ...entry, taskTitle, turnId: "turn", completedAt: "2026-11-25T19:00:00.000Z", body: "Synthetic answer",
  });
  const original = turn(entries[0], "Title before rename");
  const renameHistory = [original, ...Array.from({ length: 17 }, (_, i) => ({
    ...original, turnId: "historical-" + i,
  }))];
  const owner = createTaskCatalogFinalizationComposition({
    projects, titleReconcileIntervalMs: 0, projectionProjectRoots: projects.map(({ path }) => path),
    workLogUsageStore, taskRuns: { forTask: () => null, values: () => [] },
    savedLastTaskMessageRecord: () => null, deferredTaskMessageAtMs: () => 0, selectedTask: () => ({}),
    taskSyncStore, commandTrace,
  });
  let reconciliation;
  const catalog = new TaskCatalogService({
    commandTrace, build: (context) => owner.finalize(structuredClone(entries), context),
    onPublished: (published, context) => { reconciliation = owner.reconcileTitles(published, context); },
  });
  try {
    for (const project of projects) await mkdir(project.path);
    await journal.upsertRecords([...renameHistory, turn(entries[1_000]), turn(entries[2_000])]);
    await taskSyncStore.load();
    const newTask = await f.tasks.create({ text: "Independent claim", bucket: "workspace", workspaceId: f.prior.workspaceId });
    const start = performance.now();
    const [firstConsumer, secondConsumer] = await Promise.all([
      catalog.refresh({ force: true }), catalog.refresh({ force: true }),
    ]);
    const catalogMs = performance.now() - start;
    await entered.promise;
    assert.equal(firstConsumer, secondConsumer);
    assert.equal(catalog.revision, 1);
    assert.equal(firstConsumer.length, 3_000);
    assert.equal(taskSyncStore.catalog().find(({ threadId }) => threadId === original.threadId).title, entries[0].title);
    assert.equal((await journal.getRecord(original)).taskTitle, original.taskTitle);

    const claimStarted = performance.now();
    const claim = await f.hub.call("hub_task_claim", {
      context_token: f.successorToken, request_id: "catalog-held-original-claim",
      dependency_mode: "skip", task_id: newTask.id,
    });
    const claimMs = performance.now() - claimStarted;
    assert.ok(claim.gitWorkspace?.projectRoot);
    assert.equal(f.catalog.mcpOperation("catalog-held-original-claim").status, "succeeded");
    const terminalStarted = performance.now();
    const terminal = { provider: "codex", threadId: "unrelated", turnId: "terminal-turn", finalAnswer: "Done",
      completedAt: original.completedAt };
    await terminals.commit(terminal);
    const terminalMs = performance.now() - terminalStarted;
    assert.equal((await terminalStore.get(terminal)).terminalRevision, 1);
    assert.equal(results.length, 0, "all three foreground effects must finish before releasing the worker");
    t.diagnostic(JSON.stringify({ projects: projects.length, entries: entries.length, catalogMs, claimMs, terminalMs }));

    // The first batch commits under the grant. An independent SQLite writer
    // advances the revision before the second batch attempts its CAS.
    gate.resolve();
    assert.equal(await Promise.race([firstBatchCommitted.promise, delay(5_000, null, { ref: false })]), 16);
    const latest = await journal.getRecord(original);
    await journal.upsertRecords([{ ...latest, body: "Independently updated answer" }]);
    releaseFirstBatch();
    assert.equal(await Promise.race([retryReadEntered.promise, delay(5_000, false, { ref: false })]), true);
    const lookup = await Promise.race([
      workLogUsageStore.getTurn(original),
      delay(5_000, null, { ref: false }),
    ]);
    assert.equal(lookup?.body, "Independently updated answer", "the real journal queue remains available during the rescan");
    releaseRetryRead();
    await reconciliation;
    const renamed = await journal.getRecord(original);
    assert.equal(renamed.taskTitle, entries[0].title);
    assert.equal(renamed.body, "Independently updated answer");
    assert.equal(results[0].sqlCommitted, 1);
    assert.equal(results[0].updated, renameHistory.length, "count committed rows from both attempts");
    for (const record of renameHistory) assert.equal((await journal.getRecord(record)).taskTitle, entries[0].title);
    assert.equal(results.length, 3);

    const published = spans.find(({ stage }) => stage === "task-catalog-published");
    const evidence = spans.filter(({ commandId }) => commandId === published.commandId);
    for (const stage of ["task-catalog-durable-save", "task-catalog-title-queue", "task-catalog-title-project",
      "usage-worker-request"]) {
      assert.ok(evidence.some((span) => span.stage === stage && span.outcome === "succeeded"), stage);
    }
    const mutationEvidence = evidence.find(({ metadata }) => metadata.sqlRolledBack === 1);
    assert.equal(mutationEvidence?.outcome, "failed");
    assert.equal(mutationEvidence.metadata.sqlCommitted, 1);
    assert.equal(mutationEvidence.metadata.updated, 16);
    assert.ok(mutationEvidence.metadata.mutationOwnerWaitMs >= 0);
    assert.equal(JSON.stringify(evidence).includes(original.body), false);

    // A new turn for an unchanged catalog title still repairs via the revision
    // window, without the previous 1,000 historical point queries.
    const late = { ...turn(entries[0], original.taskTitle), turnId: "late-turn" };
    await journal.upsertRecords([late]);
    await catalog.refresh({ force: true });
    await reconciliation;
    assert.equal((await journal.getRecord(late)).taskTitle, entries[0].title);
    assert.equal(results[3].titleMetadataPointReads, 0);
    assert.equal(results[3].titleMetadataDeltaReads, 1);
    assert.equal(results[3].updated, 1);
  } finally {
    gate.resolve();
    releaseFirstBatch();
    releaseRetryRead();
    await reconciliation;
    await workLogUsageStore.close();
    await taskSyncStore.close();
    journal.close();
  }
});
