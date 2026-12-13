import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { WorkLogUsageSyncWorkerStore } from "../../src/runtime/work-log-usage-sync-worker-client.mjs";
import { JournalDatabase } from "../../src/infrastructure/persistence/journal-database.mjs";
import { WorkLogUsageRepository } from "../../src/infrastructure/persistence/work-log-usage-repository.mjs";
import { WorkLogUsageSyncStore } from "../../src/infrastructure/persistence/work-log-usage-sync-store.mjs";
import { createWorkLogUsageStore } from "../../src/application/work-log-usage-store.mjs";
import { CommandTraceService } from "../../src/application/command-trace-service.mjs";
import { buildWorkLogUsageHistory, normalizePersistedWorkLog } from "../../src/application/work-log-usage-projection.mjs";

test("worker usage history preserves accounting, filters and time buckets without materializing the runtime ledger", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-usage-history-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile, deviceId: "local-device" });
  let locked = false;
  let runtimeLedgerReads = 0;
  let resolvedWorkspaces = 0;
  let runtimeRepository;
  const spans = [];
  worker.setTraceService(new CommandTraceService({
    store: { appendBestEffort: (span) => { spans.push(span); return true; } },
    metadata: { instanceId: "instance", releaseId: "release" },
  }));
  class RuntimeJournal extends JournalDatabase {
    loadLedger() {
      runtimeLedgerReads += 1;
      throw new Error("usage read must not materialize all records in the runtime");
    }
  }
  class RuntimeRepository extends WorkLogUsageRepository {
    enqueue(operation, options) {
      return super.enqueue(async () => {
        locked = true;
        try { return await operation(); } finally { locked = false; }
      }, options);
    }
  }
  const runtimeJournal = new RuntimeJournal(databaseFile);
  const base = {
    provider: "codex", threadId: "thread", projectRoot: root,
    startedAt: "2026-09-08T07:50:00.000Z", completedAt: "2026-09-08T08:10:00.000Z",
    usage: { inputTokens: 1000, cachedInputTokens: 250, outputTokens: 500, totalTokens: 1500 },
    model: "gpt-6-astra", serviceTier: "fast", accountKey: "chatgpt:account",
  };
  const binding = { workspaceId: "workspace", streamId: "stream", workspaceName: "Workspace", streamName: "Stream" };
  const originalUsageHistory = worker.usageHistory.bind(worker);
  worker.usageHistory = (...args) => {
    assert.equal(locked, false, "worker read must start after migration fence releases the mutation lock");
    return originalUsageHistory(...args);
  };
  try {
    await journal.upsertRecords([
      { ...base, turnId: "priced", prompt: "Prompt", body: "Answer", diff: "large diff\n".repeat(100_000) },
      { ...base, turnId: "old-price", completedAt: "2026-09-07T08:10:00.000Z", model: "gpt-5.6-sol" },
      { ...base, turnId: "image", usageReported: false, estimatedCredits: 20, estimateKind: "imagegen-default" },
      { ...base, turnId: "unknown", usageReported: false, estimatedCredits: 0 },
      { ...base, turnId: "claude", provider: "claude", accountKey: "anthropic:account" },
      { ...base, turnId: "invalid", workLogId: "invalid" },
    ]);
    await worker.importSnapshot({ events: [{
      schemaVersion: 2, type: "turn", deviceId: "remote-device", runtimeHomeId: "remote-home",
      provider: "codex", threadId: "remote-thread", turnId: "remote-turn",
      startedAt: base.startedAt, completedAt: base.completedAt, usage: base.usage,
      model: base.model, usageReported: true,
    }, {
      schemaVersion: 2, type: "auth_observation", deviceId: "remote-device",
      installationInstanceId: "remote-installation", provider: "codex", runtimeHomeId: "remote-home",
      accountKey: "chatgpt:account", accountLabel: "account@example.test", accountType: "chatgpt",
      accountPlan: "pro", observedAt: "2026-09-08T07:00:00.000Z",
      evidenceSource: "account-read", authFingerprint: "fingerprint",
    }] });
    const ledger = await journal.loadLedger();
    const normalized = normalizePersistedWorkLog(ledger, { defaultProjectRoot: root });
    const facts = await worker.facts();
    const store = createWorkLogUsageStore({
      repositoryFactory: (options) => {
        runtimeRepository = new RuntimeRepository({ ...options, journalDatabase: runtimeJournal });
        return runtimeRepository;
      },
      ledgerFile: path.join(root, "retired-ledger.json"), databaseFile,
      defaultProjectRoot: root, usageSyncStore: worker,
      usageSyncDeviceId: "local-device", usageSyncDeviceLabel: "Local device",
      workspaceCatalogStore: {
        resolveThread: () => { resolvedWorkspaces += 1; return binding; },
        assignUnknownThread: () => { throw new Error("statistics must not assign already-resolved threads"); },
      },
    });
    const common = {
      now: Date.parse("2026-09-08T12:00:00Z"),
      localDeviceId: "local-device", localDeviceLabel: "Local device",
      accountActivity: [{ accountKey: "chatgpt:account", intervals: [{ from: "2026-09-08T07:00:00Z", to: "2026-09-08T12:00:00Z" }] }],
    };
    for (const options of [
      ...["6h", "24h", "7d", "all"].flatMap((range) => ["start", "middle", "end"].map((turnTimeMode) => ({ range, turnTimeMode }))),
      { provider: "claude" }, { includeClaudeUsage: false }, { accountKey: "chatgpt:account" },
      { accountActivity: [] }, { workspaceId: "workspace" }, { streamId: "absent" },
      { activeIntervals: [{ from: "2026-09-08T08:00:00Z", to: "2026-09-08T09:00:00Z" }] },
    ]) {
      const input = { ...common, ...options };
      const expected = buildWorkLogUsageHistory(normalized.ledger.turns, {
        ...input, syncedUsageEvents: facts, workspaceResolver: () => binding,
      });
      const actual = await store.usageHistory(input, "statistics-intent-001");
      assert.deepEqual(actual, expected, JSON.stringify(options));
      assert.equal(store.diagnostics().retainedRecords, 0);
    }
    assert.equal(runtimeLedgerReads, 0);
    assert.equal(resolvedWorkspaces, 4, "only the two explicitly scoped queries resolve two distinct threads");
    assert.deepEqual(await journal.loadLedger(), ledger, "read projection never changes canonical usage or diff");
    const measured = worker.diagnostics().lastUsageHistory;
    assert.ok(measured.workerThreadId > 0);
    assert.equal(measured.recordCount, 4, "bounded read excludes the previous day");
    assert.equal(measured.historyColumnRows, 4);
    assert.equal(measured.indexedHistory, 1);
    assert.equal(measured.ledgerPayloadReads, 0);
    for (const key of ["queueWaitMs", "workerRequestTransitMs", "workerReplyTransitMs", "journalOpenMs",
      "ledgerReadMs", "normalizeMs", "factsReadMs", "aggregateMs", "totalMs"]) {
      assert.ok(Number.isFinite(measured[key]) && measured[key] >= 0, key);
    }
    const historySpans = spans.filter((span) => span.metadata.action === "usage-history");
    assert.equal(historySpans.filter((span) => span.outcome === "started").length, 19);
    assert.equal(historySpans.filter((span) => span.outcome === "succeeded").length, 19);
    for (const terminal of historySpans.filter((span) => span.outcome === "succeeded")) {
      assert.ok(historySpans.some((span) => span.outcome === "started"
        && span.metadata.operationSpanId === terminal.metadata.operationSpanId));
      assert.ok(Number.isFinite(terminal.metadata.ledgerReadMs));
      assert.ok(Number.isFinite(terminal.metadata.queueWaitMs));
      assert.equal(terminal.commandId, "statistics-intent-001");
      assert.equal(terminal.metadata.releaseId, "release");
    }
    assert.equal(JSON.stringify(spans).includes("Prompt"), false);
    assert.equal(JSON.stringify(spans).includes("account@example.test"), false);

    worker.usageHistory = originalUsageHistory;
    let releaseMutation;
    let enteredMutation;
    const entered = new Promise((resolve) => { enteredMutation = resolve; });
    const held = runtimeRepository.enqueue(async () => {
      enteredMutation();
      await new Promise((resolve) => { releaseMutation = resolve; });
    }, { load: false });
    await entered;
    let deadline;
    try {
      const independent = await Promise.race([
        store.usageHistory(common),
        new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error("statistics waited behind an unrelated runtime mutation")), 5_000);
        }),
      ]);
      assert.equal(independent.totalCredits, buildWorkLogUsageHistory(normalized.ledger.turns, {
        ...common, syncedUsageEvents: facts,
      }).totalCredits);
    } finally {
      clearTimeout(deadline);
      releaseMutation();
      await held;
    }
    worker.setTraceService({ startBestEffortSpan: () => { throw new Error("trace unavailable"); } });
    await store.usageHistory(common);
    worker.setTraceService({ startBestEffortSpan: () => ({ finish: () => { throw new Error("trace unavailable"); } }) });
    await store.usageHistory(common);
  } finally {
    await worker.close();
    runtimeJournal.close();
    journal.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("bounded worker history retains cross-device dedupe, labels and recovered times", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-usage-window-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile, deviceId: "local" });
  t.after(async () => { await worker.close(); journal.close(); await rm(root, { recursive: true, force: true }); });
  const end = "2026-09-08T12:00:00.000Z";
  const old = "2026-08-08T10:00:00.000Z";
  const start = "2026-09-08T06:00:00.000Z";
  const future = "2026-09-08T13:00:00.000Z";
  const base = { provider: "codex", threadId: "thread", accountKey: "fixture-account",
    usage: { inputTokens: 2000, outputTokens: 50 }, model: "gpt-5.6-sol" };
  const recovered = { ...base, turnId: "recovered", runId: "recovered-run", startedAt: old, completedAt: future };
  await journal.upsertRecords([
    { ...base, turnId: "copied", startedAt: old, completedAt: old },
    { ...base, turnId: "bad-copy", startedAt: old, completedAt: old, workLogId: "invalid" },
    { ...base, turnId: "exact-start", startedAt: start, completedAt: end },
    { ...base, turnId: "undated", startedAt: start, completedAt: "", estimatedCredits: 23 },
    { ...recovered, durationRecovery: { version: 1, provider: base.provider, threadId: base.threadId,
      turnId: recovered.turnId, runId: recovered.runId, state: "known", originalStartedAt: old,
      originalCompletedAt: future, completedAt: future, startedAt: start, turnStartedAtMs: Date.parse(start) } },
  ]);
  const remote = { ...base, schemaVersion: 2, type: "turn", deviceId: "remote",
    accountKey: undefined, runtimeHomeId: "remote-home", startedAt: start, completedAt: end, deviceLabel: "Previous label" };
  await worker.importSnapshot({ events: [
    { ...remote, turnId: "copied" },
    { ...remote, turnId: "bad-copy" },
    { ...remote, turnId: "label-only", startedAt: future, completedAt: future,
      deviceLabel: "Preferred label", observedAt: future },
    { schemaVersion: 2, type: "auth_observation", deviceId: "remote", runtimeHomeId: "remote-home",
      installationInstanceId: "6592150d-e8de-4e88-8148-c12ebcbbf0d7", provider: "codex",
      accountKey: base.accountKey, observedAt: old },
  ] });
  const ledger = normalizePersistedWorkLog(await journal.loadLedger()).ledger;
  const events = await worker.facts();
  assert.equal(events.length, 4);
  for (const range of ["6h", "all"]) {
    for (const turnTimeMode of ["start", "middle", "end"]) {
      for (const accountKey of ["", base.accountKey]) {
        const options = { range, turnTimeMode, accountKey, localDeviceId: "local", now: Date.parse(end) };
        const expected = buildWorkLogUsageHistory(ledger.turns, { ...options, syncedUsageEvents: events });
        const actual = await worker.usageHistory(options);
        assert.deepEqual(actual, expected, JSON.stringify(options));
        assert.ok(actual.otherDeviceCredits > 0);
        // A valid local row suppresses its remote copy even outside the time
        // slice. A quarantined local row does not suppress a valid remote turn.
        assert.equal(worker.diagnostics().lastUsageHistory.factCount, 3);
      }
    }
  }
  const options = { range: "6h", localDeviceId: "local", now: Date.parse(end) };
  const first = await worker.usageHistory(options);
  assert.deepEqual(await worker.usageHistory(options), first);
  assert.equal(worker.diagnostics().lastUsageHistory.ledgerPayloadReads, 0);
  assert.equal(worker.diagnostics().lastUsageHistory.historyFactCacheHit, 1);
  // The account repair path can change source JSON without a row revision.
  const repair = new DatabaseSync(databaseFile);
  try {
    repair.exec(`BEGIN IMMEDIATE;
      UPDATE journal_records SET record_json = json_set(record_json, '$.usage.inputTokens', 4000)
        WHERE turn_id = 'exact-start';
      UPDATE journal_store_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision';
      COMMIT;`);
  } finally { repair.close(); }
  const after = await worker.usageHistory(options);
  assert.ok(after.totalCredits > first.totalCredits);
  assert.ok(worker.diagnostics().lastUsageHistory.ledgerPayloadReads > 0);
  await worker.prepareUsageHistoryColumns();
  assert.deepEqual(await worker.usageHistory(options), after);
  assert.equal(worker.diagnostics().lastUsageHistory.ledgerPayloadReads, 0);
});

test("history holds a coherent WAL snapshot and a slow read permits saving a turn fact", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-usage-snapshot-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const facts = new WorkLogUsageSyncStore({ databaseFile });
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile, deviceId: "local" });
  const release = Promise.withResolvers();
  t.after(async () => {
    release.resolve(); await worker.close(); await facts.close(); journal.close();
    await rm(root, { recursive: true, force: true });
  });
  const record = { provider: "codex", threadId: "thread", turnId: "initial",
    startedAt: "2026-09-08T10:00:00.000Z", completedAt: "2026-09-08T10:10:00.000Z",
    usage: { inputTokens: 100 }, model: "gpt-5.6-sol" };
  await journal.upsertRecords([record]);
  await facts.prepareHistoryRead();
  const writer = new DatabaseSync(databaseFile);
  try {
    const snapshot = await journal.loadUsageHistory({ fromMs: 0, toMs: null, columns: { toMs: null },
      measurements: {}, readFacts(database, indexed) {
      assert.equal(indexed, true);
      const result = facts.readHistoryFacts(database, "local", indexed);
      writer.exec("DELETE FROM journal_records");
      return result;
    } });
    assert.equal(Object.keys(snapshot.turns).length, 1, "the ledger shares the snapshot opened by the facts reader");
    assert.equal(Object.keys((await journal.loadLedger()).turns).length, 0);
  } finally { writer.close(); }
  await journal.upsertRecords([record]);

  const entered = Promise.withResolvers();
  const spans = [];
  worker.setTraceService({ startBestEffortSpan({ commandId, metadata }) {
    return { finish(result) { spans.push({ commandId, ...metadata, ...result.metadata }); } };
  } });
  const options = { range: "all", workspaceId: "workspace", localDeviceId: "local", now: Date.parse(record.completedAt) };
  const read = worker.usageHistory(options, { traceCommandId: "test-chart", workspaceResolver: async () => {
    entered.resolve();
    await release.promise;
    return { workspaceId: "workspace", streamId: "stream" };
  } });
  await entered.promise;
  let deadline;
  try {
    const later = { ...record, turnId: "saved-during-history", usage: { inputTokens: 200 } };
    const save = await Promise.race([
      journal.upsertRecords([later]).then(() => worker.ensureTurnFact({
        ...later, schemaVersion: 2, type: "turn", deviceId: "local", runtimeHomeId: "home",
      }, { traceCommandId: "test-save" })),
      new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("history blocked saving the fact")), 3000); }),
    ]);
    assert.equal(save.added, 1);
  } finally {
    clearTimeout(deadline);
    release.resolve();
    await read;
  }
  const historySpan = spans.find(span => span.commandId === "test-chart" && span.action === "usage-history");
  const saveSpan = spans.find(span => span.commandId === "test-save");
  assert.notEqual(historySpan.workerThreadId, saveSpan.workerThreadId);
  assert.ok(Number.isFinite(saveSpan.workerRequestTransitMs));
  const updated = await worker.usageHistory(options, { workspaceResolver: () => ({ workspaceId: "workspace", streamId: "stream" }) });
  assert.ok(updated.totalCredits > (await read).totalCredits);
});
