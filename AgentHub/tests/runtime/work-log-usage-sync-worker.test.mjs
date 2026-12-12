import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { WorkLogUsageSyncWorkerStore } from "../../src/runtime/work-log-usage-sync-worker-client.mjs";
import { JournalDatabase } from "../../src/infrastructure/persistence/journal-database.mjs";
import { normalizeUsageTurnFact, usageFactSummary, USAGE_FACT_SCHEMA_VERSION } from "../../src/domain/usage-facts.mjs";
import { CodexUsageTracker } from "../../src/providers/codex/codex-usage-tracker.mjs";
import { WorkLogUsageRepository } from "../../src/infrastructure/persistence/work-log-usage-repository.mjs";
import { createWorkLogUsageStore } from "../../src/application/work-log-usage-store.mjs";
import { buildLazyJournalPayload } from "../../src/application/journal-projection-data.mjs";
import { COMMAND_TRACE_OUTCOMES } from "../../src/domain/command-trace-span.mjs";
import { WORK_LOG_PRICING_PROJECTION_VERSION } from "../../src/domain/token-usage.mjs";
import { WORK_LOG_ACCOUNTING_PROJECTION_VERSION } from "../../src/domain/quota-units.mjs";
import {
  incomingLedgerRecord,
  normalizePersistedWorkLog,
  projectWorkLogUsage,
  WORK_LOG_ACCOUNT_USAGE_PROJECTION_VERSION,
} from "../../src/application/work-log-usage-projection.mjs";

test("catalog title updates preserve bound SQLite identities with unpaired surrogates", async () => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agent-hub-title-identity-"));
  const databaseFile = path.join(projectRoot, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile });
  try {
    const titles = [
      { provider: "codex", threadId: "task-\ud800", taskTitle: "Codex title" },
      { provider: "claude", threadId: "task-\udc00", taskTitle: "Claude title" },
    ];
    const children = titles.map(({ provider, threadId }) => ({
      provider, threadId: "child", taskThreadId: threadId, turnId: "one", projectRoot,
      completedAt: "2026-09-08T10:00:00.000Z", body: "Answer", taskTitle: "Before",
    }));
    await journal.upsertRecords(children);
    const request = { titles, projectRoot, defaultProjectRoot: projectRoot };
    assert.equal((await worker.synchronizeTaskTitles(request)).updated, 2);
    assert.equal((await worker.synchronizeTaskTitles(request)).updated, 0);
    const saved = await Promise.all(children.map(child => journal.getRecord(child)));
    assert.deepEqual(saved.map(row => row.taskTitle), titles.map(title => title.taskTitle));
  } finally {
    await worker.close();
    journal.close();
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("GPT-6.2 pricing refreshes durable journal rows and Statistics without touching their usage", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-gpt62-pricing-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile, deviceId: "device-local" });
  const startedAt = "2026-11-23T08:00:00.000Z";
  const completedAt = "2026-11-23T08:05:00.000Z";
  const usage = { inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 100_000 };
  const record = (model, turnId) => ({
    provider: "codex", threadId: turnId, turnId, projectRoot: root,
    startedAt, completedAt, model, serviceTier: "default", status: "completed", usageReported: true, usage,
  });
  const options = { projectRoots: [root], now: Date.parse("2026-11-23T12:00:00.000Z") };
  try {
    const saved = [record("gpt-6.2-sol", "sol-old"), record("gpt-6.2-astra", "astra-old")];
    await journal.upsertRecords(saved);
    const before = await journal.loadLedger();
    await worker.projectJournal(options);
    const database = new DatabaseSync(databaseFile);
    try {
      database.prepare("UPDATE journal_store_meta SET value = ? WHERE key = 'pricing_projection_version'")
        .run("2026.10.1.2");
    } finally { database.close(); }
    const refreshed = await worker.projectJournal(options);
    assert.equal(refreshed.projected, true);
    assert.deepEqual(await journal.loadLedger(), before);
    assert.equal((await worker.projectJournal(options)).reason, "unchanged");
    assert.equal(await journal.pricingProjectionVersion(), WORK_LOG_ACCOUNTING_PROJECTION_VERSION);
    for (const [turnId, credits] of [["sol-old", 56], ["astra-old", 224]]) {
      const { turns } = await journal.turnPage({ threadId: turnId });
      assert.equal(turns.length, 1);
      assert.ok(turns[0].html.includes(`data-work-log-turn-credits="${credits}"`));
      assert.ok(turns[0].html.includes(`data-work-log-turn-quota-units="${credits * 8}"`));
      assert.match(turns[0].html, /data-work-log-turn-quota-incomplete="1"/u);
      const details = await journal.fragment("turn", turns[0].turnRef);
      assert.match(details, /data-work-log-turn-tokens>[\s\S]*Из кэша 400\s000/u);
      assert.match(details, /предварительная оценка/u);
    }
    await journal.upsertRecords([record("gpt-6.2-sol", "sol-new"), record("gpt-6.2-astra", "astra-new")]);
    await worker.projectJournal(options);
    const history = await worker.usageHistory({ now: options.now, range: "24h" });
    assert.equal(history.totalCredits, 560);
    assert.equal(history.totalQuotaUnits, 4480);
    assert.equal(history.totalApiEstimateCredits, 560);
    assert.equal(history.uncalibratedCount, 4);

    const incomplete = [
      ["total-only", "gpt-6.2-sol", { totalTokens: 1_000_000 }, "Всего 1\\s000\\s000", ["Вход", "Из кэша", "Выход"]],
      ["cached-only", "gpt-6.2-astra", { cachedInputTokens: 1_000_000 }, "Из кэша 1\\s000\\s000", ["Вход", "Выход", "Всего"]],
      ["mismatched-total", "gpt-6.2-sol", { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 0,
        totalTokens: 1_000_000 }, "Вход 100\\s000", []],
    ];
    const measuredZero = incomingLedgerRecord({
      ...record("gpt-6.2-astra", "measured-zero"), usage: { inputTokens: 0, cachedInputTokens: 0,
        outputTokens: 0, totalTokens: 0 },
    });
    const unreported = { ...record("gpt-6.2-sol", "unreported"), usage: {}, usageReported: false };
    await journal.upsertRecords([
      ...incomplete.map(([turnId, model, usage], index) => {
        const saved = { ...record(model, turnId), usage };
        return index === 0 ? incomingLedgerRecord(saved) : saved;
      }),
      measuredZero, unreported,
    ]);
    await worker.projectJournal(options);
    for (const [turnId, , , present, absent] of incomplete) {
      const { turns: [indexed] } = await journal.turnPage({ threadId: turnId });
      assert.doesNotMatch(indexed.html, /data-work-log-turn-credits="/u);
      assert.match(indexed.html, /data-work-log-turn-quota-incomplete="1"/u);
      const details = await journal.fragment("turn", indexed.turnRef);
      const shown = details.match(/<div data-work-log-turn-tokens>([^<]*<strong>[^<]+<\/strong>[^<]*)<\/div>/u)?.[1];
      assert.ok(shown);
      assert.match(shown, new RegExp(present, "u"));
      for (const label of absent) assert.equal(shown.includes(label), false);
      assert.match(details, /— QU · неполное покрытие/u);
      assert.doesNotMatch(details, /API-основа/u);
    }
    const { turns: [zero] } = await journal.turnPage({ threadId: "measured-zero" });
    assert.match(zero.html, /data-work-log-turn-credits="0"/u);
    assert.match(zero.html, /data-work-log-turn-quota-incomplete="0"/u);
    const { turns: [unknown] } = await journal.turnPage({ threadId: "unreported" });
    assert.doesNotMatch(unknown.html, /data-work-log-turn-credits="/u);
    assert.doesNotMatch(await journal.fragment("turn", unknown.turnRef), /data-work-log-turn-tokens/u);
    const corrected = await worker.usageHistory({ now: options.now, range: "24h" });
    assert.equal(corrected.totalCredits, 560);
    assert.equal(corrected.totalQuotaUnits, 4480);
    assert.equal(corrected.totalApiEstimateCredits, 560);
    assert.equal(corrected.unpricedCount, 4);
    assert.equal(corrected.uncalibratedCount, 8);

    const source = { inputTokens: 100_000, outputTokens: 10_000, totalTokens: 110_000 };
    const observedZeroCache = { ...source, cachedInputTokens: 0 };
    const factUsage = (usage, turnId) => normalizeUsageTurnFact({
      ...record("gpt-6.2-sol", turnId), usage, deviceId: "device-local",
      runtimeHomeId: "fixture-home",
    });
    const missing = factUsage(source, "fact-missing-cache");
    const zeroCache = factUsage(observedZeroCache, "fact-cache-zero");
    await worker.importSnapshot({ events: [missing, zeroCache] });
    const synced = await worker.facts();
    const fromStore = ({ eventId }) => synced.find(fact => fact.eventId === eventId);
    assert.deepEqual(fromStore(missing).usage, missing.usage);
    assert.deepEqual(fromStore(zeroCache).usage, zeroCache.usage);
    assert.deepEqual(usageFactSummary([missing]), usageFactSummary([{
      ...missing, usage: Object.fromEntries(Object.entries(missing.usage).filter(
        ([field]) => field !== "measuredTokenFields",
      )),
    }]), "the existing sync digest uses numeric facts on either server version");
    const tracker = new CodexUsageTracker();
    const live = (usage, turnId) => {
      tracker.turns.set(turnId, { reported: false });
      const next = { ...usage, inputTokens: usage.inputTokens * 2, outputTokens: usage.outputTokens * 2,
        totalTokens: usage.totalTokens * 2 };
      tracker.track({ threadId: turnId, turnId, tokenUsage: { last: usage, total: usage } },
        { model: "gpt-6.2-sol" });
      tracker.track({ threadId: turnId, turnId, tokenUsage: { last: usage, total: next } },
        { model: "gpt-6.2-sol" });
      tracker.restore(tracker.snapshot());
      return tracker.consume(turnId).usage;
    };
    const denseLegacy = { ...observedZeroCache, reasoningOutputTokens: 0 };
    await journal.upsertRecords([
      { ...record("gpt-6.2-sol", "fact-missing-cache"), usage: fromStore(missing).usage },
      { ...record("gpt-6.2-sol", "fact-cache-zero"), usage: fromStore(zeroCache).usage },
      incomingLedgerRecord({ ...record("gpt-6.2-sol", "live-missing-cache"), usage: live(source, "live-missing-cache") }),
      incomingLedgerRecord({ ...record("gpt-6.2-sol", "live-cache-zero"),
        usage: live(observedZeroCache, "live-cache-zero") }),
      { ...record("gpt-6.2-sol", "legacy-dense"), usage: denseLegacy },
    ]);
    await worker.projectJournal(options);
    for (const [turnId, cost] of [["fact-missing-cache", null], ["fact-cache-zero", 7.5],
      ["live-missing-cache", null], ["live-cache-zero", 15], ["legacy-dense", null]]) {
      const { turns: [indexed] } = await journal.turnPage({ threadId: turnId });
      const details = await journal.fragment("turn", indexed.turnRef);
      const cached = /Из кэша 0/u.test(details);
      assert.equal(cached, cost !== null, turnId);
      assert.equal(/data-work-log-turn-credits="([^"]+)"/u.exec(indexed.html)?.[1],
        cost === null ? undefined : String(cost), turnId);
    }
    const fromIngress = await worker.usageHistory({ now: options.now, range: "24h" });
    assert.equal(fromIngress.totalCredits, 582.5);
    assert.equal(fromIngress.totalQuotaUnits, 4660);
    assert.equal(fromIngress.unpricedCount, 7);
    const legacy = Object.values((await journal.loadLedger()).turns).find(entry => entry.turnId === "legacy-dense");
    assert.deepEqual(legacy.usage, denseLegacy);
  } finally {
    await worker.close();
    journal.close();
    await removeRoot(root);
  }
});

test("GPT-6.3 Astra pricing version rebuilds saved turns without changing usage facts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-gpt63-pricing-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile, deviceId: "device-local" });
  const completedAt = "2026-12-11T10:05:00.000Z";
  const saved = {
    provider: "codex", threadId: "astra63-saved", turnId: "astra63-saved", projectRoot: root,
    startedAt: "2026-12-11T10:00:00.000Z", completedAt, model: "gpt-6.3-astra",
    serviceTier: "default", status: "completed", usageReported: true,
    usage: { inputTokens: 1_000_000, cachedInputTokens: 400_000,
      outputTokens: 100_000, totalTokens: 1_100_000 },
  };
  const options = { projectRoots: [root], now: Date.parse("2026-12-11T12:00:00.000Z") };
  try {
    await journal.upsertRecords([saved]);
    const factsBefore = await journal.loadLedger();
    await worker.projectJournal(options);
    const database = new DatabaseSync(databaseFile);
    try {
      database.prepare("UPDATE journal_store_meta SET value = ? WHERE key = 'pricing_projection_version'")
        .run("2026.11.17.1+qu:preliminary-2026-09-29-gpt6sol-reference-v1");
    } finally { database.close(); }

    const rebuilt = await worker.projectJournal(options);
    assert.equal(rebuilt.projected, true);
    assert.deepEqual(await journal.loadLedger(), factsBefore);
    assert.equal(await journal.pricingProjectionVersion(), WORK_LOG_ACCOUNTING_PROJECTION_VERSION);
    const { turns: [indexed] } = await journal.turnPage({ threadId: saved.threadId });
    assert.match(indexed.html, /data-work-log-turn-credits="224"/u);
    const details = await journal.fragment("turn", indexed.turnRef);
    assert.match(details, /Из кэша 400\s000/u);
    const history = await worker.usageHistory({ now: options.now, range: "24h" });
    assert.equal(history.totalCredits, 224);
    assert.equal(history.unpricedCount, 0);
    assert.equal((await worker.projectJournal(options)).reason, "unchanged");
  } finally {
    await worker.close();
    journal.close();
    await removeRoot(root);
  }
});

test("usage input metrics persist on the existing original worker span and latest health result", async () => {
  const { createCommandTraceComposition } = await import("../../src/composition/command-trace-composition.mjs");
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-usage-input-trace-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const traceFile = path.join(root, "trace.sqlite");
  const trace = createCommandTraceComposition({ databaseFile: traceFile, instanceId: "metrics-fixture",
    releaseId: "metrics-fixture", logger: { warn() {} } });
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile, deviceId: "device-local" });
  const commands = [];
  await trace.initialize();
  worker.setTraceService({ startBestEffortSpan(input) {
    commands.push(input.commandId);
    return trace.service.startBestEffortSpan(input);
  } });
  try {
  let full, empty;
  try {
    const original = { provider: "codex", threadId: "PRIVATE-THREAD", turnId: "turn", projectRoot: root,
      completedAt: "2026-11-03T09:00:00.000Z", body: "PRIVATE-BODY", prompt: "PRIVATE-PROMPT", estimatedCredits: 2 };
    const saved = await journal.upsertRecords([original]);
    full = await worker.usageSyncSnapshot();
    assert.equal(full.selectedJournalRecords, 1);
    assert.ok(full.materializedRecordJsonBytes > 0);
    assert.equal(full.journalSelectionMode, 0);
    empty = await worker.usageSyncSnapshot({ afterJournalRevision: saved.revision });
    assert.equal(empty.selectedJournalRecords, 0);
    assert.equal(empty.materializedRecordJsonBytes, 0);
    assert.equal(empty.journalSelectionMode, 1);
    assert.deepEqual(Object.fromEntries(["selectedJournalRecords", "materializedRecordJsonBytes", "journalSelectionMode"]
      .map(key => [key, worker.diagnostics().lastSnapshot[key]])), {
      selectedJournalRecords: 0, materializedRecordJsonBytes: 0, journalSelectionMode: 1 });
    assert.equal((await journal.loadLedger()).turns["codex\0PRIVATE-THREAD\0turn"].body, original.body);
  } finally {
    await worker.close(); await journal.close(); await trace.store.close();
  }
    const database = new DatabaseSync(traceFile, { readOnly: true });
    try {
      for (const [index, value] of [full, empty].entries()) {
        const rows = database.prepare("SELECT outcome,metadata_json FROM command_trace_spans WHERE command_id=? ORDER BY sequence").all(commands[index]);
        assert.deepEqual(rows.map(row => row.outcome), ["started", "succeeded"]);
        const [start, end] = rows.map(row => JSON.parse(row.metadata_json));
        assert.equal(start.operationSpanId, end.operationSpanId);
        for (const key of ["selectedJournalRecords", "materializedRecordJsonBytes", "journalSelectionMode"]) assert.equal(end[key], value[key]);
        assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|afterJournalRevision|afterObservedAt/);
      }
      assert.notEqual(commands[0], commands[1]);
    } finally { database.close(); }
  } finally { await removeRoot(root); }
});

test("usage input metric sink errors preserve worker success and original failure with unknown bytes omitted", async () => {
  const failure = { message: "original worker failure", code: "ORIGINAL_READ_FAILURE" };
  const replies = [{ events: [], durationMs: 1, selectedJournalRecords: 2, materializedRecordJsonBytes: null,
    journalSelectionMode: 2, privateCursor: "PRIVATE" }, { error: failure }];
  class ReplyWorker extends EventEmitter {
    postMessage(message) {
      const next = message.type === "close" ? {} : replies.shift();
      queueMicrotask(() => this.emit("message", { id: message.id, ...(next.error ? next : { value: next }) }));
    }
    async terminate() { this.emit("exit", 0); }
  }
  const finishes = [];
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile: "unused.sqlite", WorkerImpl: ReplyWorker });
  worker.setTraceService({ startBestEffortSpan: () => ({ finish(span) {
    finishes.push(span); throw new Error("diagnostic sink failure");
  } }) });
  try {
    const value = await worker.usageSyncSnapshot();
    assert.equal(value.materializedRecordJsonBytes, null);
    assert.equal(Object.hasOwn(finishes[0].metadata, "materializedRecordJsonBytes"), false);
    assert.equal(Object.hasOwn(worker.diagnostics().lastSnapshot, "materializedRecordJsonBytes"), false);
    assert.equal(finishes[0].metadata.selectedJournalRecords, 2);
    assert.equal(finishes[0].metadata.journalSelectionMode, 2);
    assert.doesNotMatch(JSON.stringify(finishes), /PRIVATE|privateCursor/);
    await assert.rejects(worker.usageSyncSnapshot(), error => error.code === failure.code && error.message === failure.message);
    assert.equal(finishes[1].outcome, "failed");
    assert.equal(Object.hasOwn(finishes[1].metadata, "selectedJournalRecords"), false);
    assert.equal(worker.diagnostics().lastSnapshot.selectedJournalRecords, 2, "failed request does not replace last successful result");
  } finally { await worker.close(); }
});

async function removeRoot(root) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error?.code !== "ENOTEMPTY" || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

test("full journal projection stays in worker and preserves canonical fragments, bindings and sync facts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-journal-worker-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile, deviceId: "device-local" });
  try {
    await journal.upsertRecords([{
      provider: "codex", threadId: "thread-local", taskThreadId: "thread-local", turnId: "turn-local",
      projectRoot: root, startedAt: "2026-09-08T09:59:00.000Z", completedAt: "2026-09-08T10:00:00.000Z",
      usageReported: true, usage: { inputTokens: 1000, outputTokens: 100 }, model: "gpt-6-astra",
      body: "Large retained answer. ".repeat(100_000), prompt: "Local prompt", status: "completed",
    }, {
      provider: "claude", threadId: "thread-claude", turnId: "turn-claude", projectRoot: root,
      completedAt: "2026-09-08T10:01:00.000Z", body: "Claude answer", estimatedCredits: 2,
    }]);
    const rateLimits = '<div data-work-log-rate-limits>Retained rate limits</div>';
    await journal.replaceIndexProjection(rateLimits);
    await worker.importSnapshot({ events: [{
      deviceId: "device-remote", provider: "codex", threadId: "thread-remote", turnId: "turn-remote",
      completedAt: "2026-09-08T08:00:00.000Z", estimatedCredits: 2,
    }] });
    const binding = {
      workspaceId: "workspace-local", workspaceName: "Local workspace", workspaceKind: "user",
      streamId: "stream-local", streamName: "Local stream", streamOrdinal: 1,
    };
    const references = [];
    const options = {
      projectRoots: [root], defaultProjectRoot: root, includeClaudeUsage: false,
      localDeviceId: "device-local", localDeviceLabel: "Local device", now: Date.parse("2026-09-08T12:00:00Z"),
    };
    const ledger = await journal.loadLedger();
    const expected = buildLazyJournalPayload(projectWorkLogUsage(
      `# Глобальный журнал работ\n${rateLimits}\n`,
      normalizePersistedWorkLog(ledger, { defaultProjectRoot: root }).ledger.turns,
      {
        ...options, syncedUsageEvents: await worker.facts(), accountCatalog: await journal.accountCatalog(),
        workspaceResolver: () => binding,
      },
    ));
    const result = await worker.projectJournal(options, { workspaceResolver: (reference) => {
      references.push(reference);
      return binding;
    } });
    assert.equal(result.projected, true);
    assert.ok(result.workerThreadId > 0);
    assert.equal(result.recordCount, 2);
    assert.equal(result.eventCount, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024);
    assert.equal(Object.hasOwn(result, "html"), false);
    assert.equal(references.length, 2);
    assert.ok(references.every((reference) => !Object.hasOwn(reference, "body")));
    const actual = await journal.snapshot();
    assert.equal(actual.html, expected.html);
    assert.deepEqual(actual.days, expected.days);
    assert.deepEqual(actual.turns, expected.turns);
    assert.deepEqual(await journal.loadLedger(), ledger);
    assert.equal(await journal.accountUsageProjectionVersion(), WORK_LOG_ACCOUNT_USAGE_PROJECTION_VERSION);
    assert.equal(await journal.pricingProjectionVersion(), WORK_LOG_ACCOUNTING_PROJECTION_VERSION);
    const unchanged = await worker.projectJournal(options, { workspaceResolver: () => binding });
    assert.equal(unchanged.projected, false);
    assert.equal(unchanged.reason, "unchanged");
    assert.equal(unchanged.revision, result.revision);
    // A QU-only release changes the combined marker while the pricing marker
    // and all source facts remain identical. It must not take the unchanged path.
    const database = new DatabaseSync(databaseFile);
    try {
      database.prepare("UPDATE journal_store_meta SET value = ? WHERE key = 'pricing_projection_version'")
        .run(WORK_LOG_PRICING_PROJECTION_VERSION);
    } finally { database.close(); }
    assert.equal(await journal.pricingProjectionVersion(), WORK_LOG_PRICING_PROJECTION_VERSION);
    const recalibrated = await worker.projectJournal(options, { workspaceResolver: () => binding });
    assert.equal(recalibrated.projected, true);
    assert.equal(await journal.pricingProjectionVersion(), WORK_LOG_ACCOUNTING_PROJECTION_VERSION);
    assert.equal((await worker.projectJournal(options, { workspaceResolver: () => binding })).reason, "unchanged");
  } finally {
    await worker.close();
    journal.close();
    await removeRoot(root);
  }
});

for (const scenario of [
  {
    method: "synchronizePricingMetadataAndProject",
    input: (record) => ({ items: [{ ...record, model: "gpt-6-astra", serviceTier: "priority" }] }),
    verify: (record) => {
      assert.equal(record.model, "gpt-6-astra");
      assert.equal(record.serviceTier, "fast");
      assert.equal(record.pricingMetadataResolved, true);
    },
    expected: { updated: 1, projected: true },
  },
  {
    method: "synchronizeUsageEstimatesAndProject",
    input: (record) => ({ items: [{
      ...record, estimatedCredits: 20, estimateKind: "imagegen-default", imageGenerationCount: 2,
    }] }),
    verify: (record) => {
      assert.equal(record.estimatedCredits, 20);
      assert.equal(record.estimateKind, "imagegen-default");
      assert.equal(record.imageGenerationCount, 2);
    },
    expected: { updated: 1, projected: true },
  },
  {
    method: "recordAutomaticBatchAndProject",
    input: (record) => ({ records: [{ ...record, body: "Corrected batch answer" }] }),
    verify: (record) => assert.equal(record.body, "Corrected batch answer"),
    expected: { recorded: 0, updated: 1, projected: true },
  },
]) {
  test(`${scenario.method} saves under lock then projects in worker and propagates projection failure`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-maintenance-projection-"));
    const databaseFile = path.join(root, "journal.sqlite");
    const journal = new JournalDatabase(databaseFile);
    const worker = new WorkLogUsageSyncWorkerStore({ databaseFile });
    let locked = false;
    let saves = 0;
    let projections = 0;
    let failProjection = false;
    class GuardedRepository extends WorkLogUsageRepository {
      enqueue(operation, options) {
        return super.enqueue(async () => {
          locked = true;
          try { return await operation(); } finally { locked = false; }
        }, options);
      }
      save(options) {
        assert.equal(locked, true);
        saves += 1;
        return super.save(options);
      }
      async applyExternalMutation(operation) {
        assert.equal(locked, true);
        const result = await super.applyExternalMutation(operation);
        if (result.updated || result.upserted) saves += 1;
        return result;
      }
      replaceProjection() { throw new Error("Main projection must not run"); }
    }
    const store = createWorkLogUsageStore({
      ledgerFile: path.join(root, "retired.json"), databaseFile, defaultProjectRoot: root,
      repositoryFactory: (options) => new GuardedRepository(options), usageSyncStore: worker,
    });
    const record = {
      provider: "codex", threadId: "task", turnId: "turn", projectRoot: root,
      completedAt: "2026-09-08T10:00:00.000Z", body: "Original answer",
      usage: { inputTokens: 15 }, usageReported: true,
    };
    const project = worker.projectJournal.bind(worker);
    worker.projectJournal = async (payload, options) => {
      assert.equal(locked, false);
      assert.ok(saves > 0);
      assert.deepEqual(payload.projectRoots, [root]);
      scenario.verify(await journal.getRecord(record));
      projections += 1;
      if (failProjection) throw new Error("Worker projection failed");
      return project(payload, options);
    };
    try {
      await journal.upsertRecords([record]);
      const input = { ...scenario.input(record), projectionProjectRoots: [root] };
      assert.deepEqual(await store[scenario.method](input), scenario.expected);
      assert.equal(projections, 1);
      const savesAfterSuccess = saves;
      const unchanged = await store[scenario.method](input);
      assert.equal(unchanged.projected, false);
      assert.equal(unchanged.reason, "unchanged");
      assert.equal(saves, savesAfterSuccess);
      assert.equal(projections, 1);
      await journal.upsertRecords([record]);
      failProjection = true;
      await assert.rejects(store[scenario.method](input), /Worker projection failed/u);
      scenario.verify(await journal.getRecord(record));
      assert.equal(projections, 2);
      assert.equal(locked, false);
      failProjection = false;
      await store.project(null);
      assert.equal(projections, 3);
    } finally {
      await store.close();
      journal.close();
      await removeRoot(root);
    }
  });
}

test("task title synchronization selects and writes in the worker without loading the main ledger", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-title-worker-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile, deviceId: "device-local" });
  let locked = false;
  let projections = 0;
  class PointRepository extends WorkLogUsageRepository {
    get ledger() { throw new Error("Main ledger must remain unloaded"); }
    save() { throw new Error("Main ledger must not be saved"); }
    enqueue(operation, options) {
      assert.equal(options.load, false);
      return super.enqueue(async () => {
        locked = true;
        try { return await operation(); } finally { locked = false; }
      }, options);
    }
  }
  const synchronize = worker.synchronizeTaskTitles.bind(worker);
  worker.synchronizeTaskTitles = async (payload, options) => {
    assert.equal(locked, false);
    const result = await synchronize(payload, options);
    assert.ok(result.workerThreadId > 0);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024);
    return result;
  };
  const project = worker.projectJournal.bind(worker);
  worker.projectJournal = (...args) => {
    assert.equal(locked, false);
    projections += 1;
    return project(...args);
  };
  const store = createWorkLogUsageStore({
    ledgerFile: path.join(root, "retired.json"), databaseFile, defaultProjectRoot: root,
    repositoryFactory: (options) => new PointRepository(options), usageSyncStore: worker,
    workspaceCatalogStore: {
      resolveThread: () => ({ workspaceId: "workspace-title", streamId: "stream-title" }),
      assignUnknownThread: () => null,
    },
  });
  try {
    const base = {
      provider: "codex", taskThreadId: "task-root", threadId: "task-root", turnId: "turn-root",
      projectRoot: root, taskTitle: "Old title", body: "Retained answer. ".repeat(100_000),
      completedAt: "2026-09-08T10:00:00.000Z", usage: { inputTokens: 31 }, usageReported: true,
    };
    await journal.upsertRecords([
      base,
      { ...base, threadId: "child", turnId: "child-turn", body: "Child answer" },
      { ...base, threadId: "other-project", projectRoot: path.join(root, "other"), body: "Other root" },
      { ...base, provider: "claude", body: "Other provider" },
      { ...base, taskThreadId: "another-task", threadId: "another-task", body: "Other task" },
      { ...base, turnId: "invalid", workLogId: "invalid-uuid", body: "Excluded legacy record" },
    ]);
    const before = await journal.loadLedger();
    const request = { titles: [{ provider: " CODEX ", threadId: "task-root", taskTitle: " New   title " }] };
    const changed = await store.synchronizeTaskTitlesAndProject(request);
    assert.deepEqual(changed, { updated: 2, projected: true });
    assert.equal(projections, 1);
    assert.equal(store.diagnostics().retainedRecords, 0);
    const after = await journal.loadLedger();
    for (const [key, record] of Object.entries(before.turns)) {
      const selected = record.provider === "codex" && record.projectRoot === root
        && record.taskThreadId === "task-root" && record.turnId !== "invalid";
      assert.deepEqual(after.turns[key], selected ? { ...record, taskTitle: "New title" } : record);
    }
    const snapshot = await journal.snapshot();
    assert.match(JSON.stringify(snapshot), /workspace-title/u);
    const revision = await journal.currentRevision();
    assert.deepEqual(await store.synchronizeTaskTitlesAndProject(request), {
      updated: 0, projected: false, reason: "unchanged",
    });
    assert.equal(projections, 1);
    assert.equal(await journal.currentRevision(), revision);
    const projectedSource = await journal.projectionSource();
    assert.equal(projectedSource.revision, revision - 1);
    assert.deepEqual(projectedSource.projectRoots, [root]);
    assert.equal(projectedSource.incrementalVersion, 1);
    assert.ok(projectedSource.bindings.some(([key, value]) => key === "codex\0task-root"
      && value.streamId === "stream-title"));
    assert.deepEqual(await store.synchronizeTaskTitlesAndProject({ titles: [] }), {
      updated: 0, projected: false, reason: "unchanged",
    });
    assert.equal(projections, 1);
  } finally {
    await store.close();
    journal.close();
    await removeRoot(root);
  }
});

test("identical task title retry after projection failure survives worker replacement", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-title-retry-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  let worker;
  let store;
  const open = () => {
    worker = new WorkLogUsageSyncWorkerStore({ databaseFile });
    store = createWorkLogUsageStore({
      ledgerFile: path.join(root, "retired.json"), databaseFile, defaultProjectRoot: root,
      repositoryFactory: (options) => new WorkLogUsageRepository(options), usageSyncStore: worker,
    });
  };
  try {
    await journal.upsertRecords([{
      provider: "codex", threadId: "task", turnId: "turn", projectRoot: root,
      completedAt: "2026-09-08T10:00:00.000Z", body: "Answer", taskTitle: "Old title",
    }]);
    open();
    assert.deepEqual(await store.synchronizeTaskTitlesAndProject({ titles: [] }), {
      updated: 0, projected: false, reason: "unchanged",
    });
    assert.equal(await journal.projectionSource(), null);
    await store.project(null);
    const snapshot = await journal.snapshot();
    await journal.replaceProjection(snapshot, { version: snapshot.version });
    assert.equal(await journal.projectionSource(), null);
    await store.synchronizeTaskTitlesAndProject({
      titles: [{ provider: "codex", threadId: "task", taskTitle: "Old title" }],
    });
    assert.ok((await journal.projectionSource()).revision > 0);
    worker.projectJournal = async () => { throw new Error("Projection unavailable"); };
    const request = { titles: [{ provider: "codex", threadId: "task", taskTitle: "Correct title" }] };
    await assert.rejects(store.synchronizeTaskTitlesAndProject(request), /Projection unavailable/u);
    assert.equal((await journal.getRecord({ provider: "codex", threadId: "task", turnId: "turn" })).taskTitle,
      "Correct title");
    const recordRevision = new DatabaseSync(databaseFile, { readOnly: true });
    const readRevision = () => recordRevision.prepare("SELECT changed_revision FROM journal_records").get().changed_revision;
    const changedRevision = readRevision();
    try {
      await store.close();
      open();
      await worker.projectJournal({ projectRoots: [path.join(root, "unrelated")] });
      assert.deepEqual(await store.synchronizeTaskTitlesAndProject(request), { updated: 0, projected: true });
      assert.equal(readRevision(), changedRevision);
      assert.match(JSON.stringify(await journal.snapshot()), /Correct title/u);
      assert.deepEqual(await store.synchronizeTaskTitlesAndProject(request), {
        updated: 0, projected: false, reason: "unchanged",
      });
    } finally {
      recordRevision.close();
    }
  } finally {
    await store?.close();
    journal.close();
    await removeRoot(root);
  }
});

test("queued title mutation leaves an earlier projection callback free to record an exact turn", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-title-queue-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile });
  let releaseCallback;
  let callbackEntered;
  const entered = new Promise((resolve) => { callbackEntered = resolve; });
  const released = new Promise((resolve) => { releaseCallback = resolve; });
  const store = createWorkLogUsageStore({
    ledgerFile: path.join(root, "retired.json"), databaseFile, defaultProjectRoot: root,
    repositoryFactory: (options) => new WorkLogUsageRepository(options), usageSyncStore: worker,
  });
  try {
    const record = {
      provider: "codex", threadId: "task", turnId: "turn", projectRoot: root,
      completedAt: "2026-09-08T10:00:00.000Z", body: "Answer", taskTitle: "Old title",
    };
    await journal.upsertRecords([record]);
    const earlierProjection = worker.projectJournal({ projectRoots: [root] }, {
      workspaceResolver: async () => {
        callbackEntered();
        await released;
        await store.recordAutomaticAndProject({
          ...record, turnId: "concurrent", text: "Concurrent answer", deferProjection: true, resolveAccount: false,
        });
        return null;
      },
    });
    await entered;
    const titleUpdate = store.synchronizeTaskTitlesAndProject({
      titles: [{ provider: "codex", threadId: "task", taskTitle: "Correct title" }],
    });
    releaseCallback();
    assert.equal((await earlierProjection).conflict, true);
    assert.deepEqual(await titleUpdate, { updated: 2, projected: true });
    assert.equal(store.diagnostics().retainedRecords, 0);
  } finally {
    releaseCallback();
    await store.close();
    journal.close();
    await removeRoot(root);
  }
});

test("journal worker projects canonical valid records while preserving excluded legacy rows byte-for-byte", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-journal-worker-invalid-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile });
  let reader;
  try {
    const common = {
      provider: "codex", projectRoot: root, completedAt: "2026-09-08T10:00:00.000Z",
      usageReported: true, usage: { inputTokens: 1000 }, model: "gpt-6-astra",
    };
    await journal.upsertRecords([
      { ...common, threadId: "valid-thread", turnId: "valid-turn", body: "Valid retained answer" },
      { ...common, threadId: "invalid-thread", turnId: "invalid-turn", workLogId: "legacy-invalid-id", body: "Excluded private answer" },
      {
        ...common, threadId: "01900000-0002-7000-8000-000000000001",
        turnId: "01900000-0001-7000-8000-000000000002", aggregateOnly: true, body: "Inherited private answer",
      },
    ]);
    await journal.replaceIndexProjection("Original index");
    reader = new DatabaseSync(databaseFile, { readOnly: true });
    const rows = () => reader.prepare(
      "SELECT record_json, changed_revision FROM journal_records ORDER BY provider, thread_id, turn_id",
    ).all();
    const before = rows();
    const normalized = normalizePersistedWorkLog(await journal.loadLedger(), { defaultProjectRoot: root });
    assert.equal(normalized.invalidRecords.length, 2);
    const options = { projectRoots: [root], defaultProjectRoot: root, now: Date.parse("2026-09-08T12:00:00Z") };
    const canary = await worker.projectJournal({ ...options, expectedRevision: -1 });
    assert.equal(canary.conflict, true);
    assert.equal(canary.renderSkipped, true);
    assert.equal(canary.factsSourceRead, false);
    assert.equal(canary.invalidRecordCount, undefined, "a refused stale snapshot is not a completed normalization audit");
    assert.equal((await journal.payload()).html, "Original index");
    const result = await worker.projectJournal(options);
    assert.equal(result.projected, true);
    assert.equal(result.recordCount, 1);
    assert.equal(result.invalidRecordCount, 2);
    assert.deepEqual(result.invalidRecordReasonCounts, { "inherited-parent-turn": 1, "invalid-work-log-id": 1 });
    assert.doesNotMatch(JSON.stringify(result), /private answer|legacy-invalid-id|invalid-thread/u);
    const expected = buildLazyJournalPayload(projectWorkLogUsage("# Глобальный журнал работ\n", normalized.ledger.turns, {
      accountCatalog: await journal.accountCatalog(), now: options.now,
    }));
    const actual = await journal.snapshot();
    assert.equal(actual.html, expected.html);
    assert.deepEqual(actual.days, expected.days);
    assert.deepEqual(actual.turns, expected.turns);
    assert.deepEqual(rows(), before);
  } finally {
    await worker.close();
    reader?.close();
    journal.close();
    await removeRoot(root);
  }
});

test("live point write releases repository lock before worker projection and stale projection cannot overwrite", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-journal-worker-race-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile, deviceId: "device-local" });
  let store;
  let concurrentWrite = null;
  const record = (turnId) => ({
    provider: "codex", threadId: "thread-local", turnId, projectRoot: root,
    startedAt: "2026-09-08T09:59:00.000Z", completedAt: "2026-09-08T10:00:00.000Z",
    usageReported: true, usage: { inputTokens: 1000 }, model: "gpt-6-astra", body: turnId,
    resolveAccount: false,
  });
  store = createWorkLogUsageStore({
    ledgerFile: path.join(root, "retired.json"), databaseFile, defaultProjectRoot: root,
    repositoryFactory: (options) => new WorkLogUsageRepository(options), usageSyncStore: worker,
    workspaceCatalogStore: {
      resolveThread: () => {
        concurrentWrite ??= store.recordAutomaticAndProject({ ...record("concurrent"), deferProjection: true })
          .then(() => journal.replaceIndexProjection("Concurrent index"));
        return null;
      },
      assignUnknownThread: () => null,
    },
  });
  try {
    await journal.replaceIndexProjection("Original index");
    const first = await store.recordAutomaticAndProject({ ...record("initial"), deferProjection: true });
    assert.equal(first.recorded, true);
    const projected = await worker.projectJournal({ projectRoots: [root] }, {
      workspaceResolver: async (reference) => {
        store.setUsageSyncDeviceLabel("Local device");
        concurrentWrite = store.recordAutomaticAndProject({ ...record("concurrent"), deferProjection: true })
          .then(() => journal.replaceIndexProjection("Concurrent index"));
        await concurrentWrite;
        return { workspaceId: "workspace-local", streamId: reference.threadId };
      },
    });
    assert.equal(projected.projected, false);
    assert.equal(projected.projectionDeferred, true);
    assert.equal(projected.reason, "stale-journal-revision");
    assert.equal((await journal.payload()).html, "Concurrent index");
    const recovered = await store.project(null, { projectRoot: root });
    assert.equal(recovered.projected, true);
    assert.equal(recovered.recordCount, 2);
    assert.equal(store.diagnostics().retainedRecords, 0);
    const live = await store.recordAutomaticAndProject(record("live"));
    assert.equal(live.projected, true);
    assert.ok(live.workerThreadId > 0);
    assert.equal(live.recordCount, 3);
    assert.equal(store.diagnostics().retainedRecords, 0);
  } finally {
    await concurrentWrite;
    await store.close();
    journal.close();
    await removeRoot(root);
  }
});

test("journal projection retries conflicts twice then rejects without holding the recording lock", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-journal-worker-conflict-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile });
  const journal = new JournalDatabase(databaseFile);
  let attempts = 0;
  let conflict = true;
  let store;
  const record = {
    provider: "codex", threadId: "thread-local", turnId: "turn-local", projectRoot: root,
    completedAt: "2026-09-08T10:00:00.000Z", body: "Durable answer", resolveAccount: false,
  };
  store = createWorkLogUsageStore({
    ledgerFile: path.join(root, "retired.json"), databaseFile, defaultProjectRoot: root,
    repositoryFactory: (options) => new WorkLogUsageRepository(options), usageSyncStore: worker,
    workspaceCatalogStore: {
      resolveThread: async () => {
        attempts += 1;
        if (conflict) {
          await store.recordAutomaticAndProject({ ...record, title: `revision-${attempts}`, deferProjection: true });
          await journal.replaceIndexProjection(`Concurrent revision ${attempts}`);
        }
        return { workspaceId: "workspace-local", streamId: "stream-local" };
      },
      assignUnknownThread: () => null,
    },
  });
  try {
    await store.recordAutomaticAndProject({ ...record, deferProjection: true });
    await assert.rejects(store.project(null), { code: "JOURNAL_PROJECTION_CONFLICT" });
    assert.equal(attempts, 2);
    assert.equal((await journal.payload()).html, "Concurrent revision 2");
    assert.equal(store.diagnostics().retainedRecords, 0);
    conflict = false;
    const recovered = await store.project(null);
    assert.equal(recovered.projected, true);
    assert.equal(attempts, 3);
    await assert.rejects(worker.projectJournal({}, {
      workspaceResolver: () => { throw new Error("binding lookup failed"); },
    }), /binding lookup failed/u);
    assert.equal((await store.project(null)).reason, "unchanged");
  } finally {
    await store.close();
    journal.close();
    await removeRoot(root);
  }
});

test("worker journal initialization retries contention with a bounded deadline and can recover", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-journal-worker-busy-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  let blocker;
  let worker;
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 20);
  try {
    await journal.replaceIndexProjection("Preserved index");
    blocker = new DatabaseSync(databaseFile);
    blocker.exec("BEGIN IMMEDIATE");
    worker = new WorkLogUsageSyncWorkerStore({ databaseFile });
    const started = performance.now();
    await assert.rejects(worker.projectJournal({ expectedRevision: -1 }), /database is locked|SQLITE_BUSY/iu);
    assert.ok(performance.now() - started >= 2_000);
    assert.ok(ticks > 1);
    blocker.exec("ROLLBACK");
    const result = await worker.projectJournal({ expectedRevision: -1 });
    assert.equal(result.conflict, true);
    assert.equal(result.projected, false);
    assert.equal((await journal.payload()).html, "Preserved index");
  } finally {
    clearInterval(timer);
    blocker?.close();
    await worker?.close();
    journal.close();
    await removeRoot(root);
  }
});

test("journal worker traces refused projections without changing results or exposing content", async (t) => {
  for (const scenario of [
    { conflict: true, projectionDeferred: true, projected: false, outcome: "failed" },
    { projectionDeferred: true, projected: false, outcome: "failed" },
    { conflict: false, projectionDeferred: false, projected: true, outcome: "succeeded" },
    { projected: false, reason: "unchanged", outcome: "succeeded" },
  ]) {
    await t.test(JSON.stringify(scenario), async () => {
      const { outcome, ...result } = scenario;
      const value = {
        ...result, expectedRevision: 41, revision: 42, durationMs: 12,
        html: "Private journal content", reasonDetail: "Private conflict detail",
        recordCount: NaN, renderMs: -1,
      };
      class ReplyWorker extends EventEmitter {
        postMessage(message) {
          queueMicrotask(() => this.emit("message", {
            id: message.id, value: message.type === "close" ? {} : value,
          }));
        }
        async terminate() {}
      }
      const spans = [];
      const worker = new WorkLogUsageSyncWorkerStore({ databaseFile: "unused.sqlite", WorkerImpl: ReplyWorker });
      worker.setTraceService({
        startBestEffortSpan: () => ({ finish: (span) => spans.push(span) }),
      });
      try {
        assert.deepEqual(await worker.projectJournal(), value);
        assert.equal(spans.length, 1);
        assert.equal(spans[0].outcome, outcome);
        assert.ok(Object.values(COMMAND_TRACE_OUTCOMES).includes(spans[0].outcome));
        assert.deepEqual(spans[0].metadata, {
          durationMs: 12, expectedRevision: 41, revision: 42,
          ...Object.fromEntries(["conflict", "projectionDeferred"]
            .filter((key) => typeof result[key] === "boolean")
            .map((key) => [key, result[key]])),
        });
      } finally {
        await worker.close();
      }
    });
  }
});

test("journal worker zero exit without a result rejects pending and future projections", async () => {
  class ExitingWorker extends EventEmitter {
    constructor() {
      super();
      queueMicrotask(() => this.emit("exit", 0));
    }
    postMessage() {}
  }
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile: "unused.sqlite", WorkerImpl: ExitingWorker });
  await assert.rejects(worker.projectJournal(), /exited with code 0/u);
  await assert.rejects(worker.projectJournal(), /unavailable/u);
});

test("usage sync account projection executes in a worker thread", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-usage-worker-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  await journal.upsertRecords([{
    provider: "codex",
    threadId: "thread-local",
    taskThreadId: "thread-local",
    turnId: "turn-local",
    projectRoot: root,
    startedAt: "2026-08-20T09:59:00.000Z",
    completedAt: "2026-08-20T10:00:00.000Z",
    observedAt: "2026-08-20T10:01:00.000Z",
    accountKey: "chatgpt:owner",
    accountAttribution: "exact",
    usageReported: true,
    usage: { inputTokens: 100 },
    body: "x".repeat(2 * 1024 * 1024),
  }]);
  journal.close();
  const store = new WorkLogUsageSyncWorkerStore({
    databaseFile,
    deviceId: "device-local",
    defaultRuntimeHomeIds: { codex: "1".repeat(64) },
  });
  try {
    await store.importSnapshot({
      events: [{
        deviceId: "device-remote",
        provider: "codex",
        threadId: "thread-legacy",
        turnId: "turn-legacy",
        completedAt: "2026-08-20T08:00:00.000Z",
        accountKey: "chatgpt:untrusted",
        accountLabel: "untrusted@example.com",
        accountAttribution: "inferred",
        estimatedCredits: 1,
      }, {
        deviceId: "device-remote",
        provider: "codex",
        threadId: "thread-remote",
        turnId: "turn-remote",
        completedAt: "2026-08-20T09:00:00.000Z",
        accountKey: "chatgpt:owner",
        estimatedCredits: 2,
      }],
    });
    const result = await store.projectAccountUsage({
      html: "# Глобальный журнал работ\n",
      projectRoots: [root],
      accountCatalog: [{ key: "chatgpt:owner", label: "owner@example.com" }],
      localDeviceId: "device-local",
      now: Date.parse("2026-08-20T12:00:00.000Z"),
    });
    assert.equal(result.projected, true);
    assert.ok(result.workerThreadId > 0);
    assert.match(result.html, /data-work-log-account-panel/u);
    assert.match(result.html, /data-account-key="chatgpt:owner"/u);
    assert.match(result.html, /data-account-key="__unknown_account__"/u);
    assert.match(result.html, /data-account-turns="1"/u);
    assert.match(result.html, /data-account-sync-turns="2"/u);
    assert.equal(result.eventCount, 2);
    const forced = await store.projectAccountUsage({
      html: result.html,
      projectRoots: [root],
      accountCatalog: [{ key: "chatgpt:owner", label: "owner@example.com" }],
      localDeviceId: "device-local",
      now: Date.parse("2026-08-20T12:00:00.000Z"),
      force: true,
    });
    assert.equal(forced.projected, true);
    assert.ok(["forced", "updated"].includes(forced.reason));
    assert.ok(forced.html);
    const snapshot = await store.usageSyncSnapshot({
      deviceLabel: "local",
      afterObservedAt: "2026-08-20T10:00:30.000Z",
    });
    assert.equal(snapshot.events.length, 1);
    assert.equal(snapshot.events[0].completedAt, "2026-08-20T10:00:00.000Z");
    assert.ok(snapshot.workerThreadId > 0);
    assert.equal(store.diagnostics().pendingRequests, 0);
  } finally {
    await store.close();
    await removeRoot(root);
  }
});

test("usage sync revision cursor retains same-ms and late journal changes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-usage-cursor-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const observedAt = "2026-08-20T10:01:00.000Z";
  const record = (turnId, overrides = {}) => ({
    provider: "codex",
    threadId: `thread-${turnId}`,
    taskThreadId: `thread-${turnId}`,
    turnId,
    projectRoot: root,
    startedAt: "2026-08-20T09:59:00.000Z",
    completedAt: "2026-08-20T10:00:00.000Z",
    observedAt,
    accountKey: "chatgpt:owner",
    accountAttribution: "exact",
    usageReported: true,
    usage: { inputTokens: 10 },
    ...overrides,
  });
  const journal = new JournalDatabase(databaseFile);
  const initial = await journal.upsertRecords([record("a"), record("b")]);
  journal.close();
  const store = new WorkLogUsageSyncWorkerStore({
    databaseFile,
    deviceId: "device-local",
    defaultRuntimeHomeIds: { codex: "1".repeat(64) },
  });
  try {
    const first = await store.usageSyncSnapshot({ afterJournalRevision: 0 });
    assert.equal(first.journalRevision, initial.revision);
    assert.equal(first.events.length, 2);

    const updatedJournal = new JournalDatabase(databaseFile);
    const updated = await updatedJournal.upsertRecords([
      record("a", { usage: { inputTokens: 99 } }),
      record("late", {
        completedAt: "2026-08-20T09:00:00.000Z",
        observedAt: "2026-08-20T09:01:00.000Z",
      }),
    ]);
    updatedJournal.close();

    const delta = await store.usageSyncSnapshot({ afterJournalRevision: initial.revision });
    assert.equal(delta.journalRevision, updated.revision);
    assert.equal(delta.events.length, 2);
    assert.deepEqual(delta.events.map((event) => event.usage.inputTokens).sort((a, b) => a - b), [10, 99]);
    assert.equal((await store.usageSyncSnapshot({
      afterJournalRevision: updated.revision,
    })).events.length, 0);
  } finally {
    await store.close();
    await removeRoot(root);
  }
});

test("usage sync worker keeps turns without startedAt as accountless legacy events", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-usage-missing-start-"));
  const sourceDatabaseFile = path.join(root, "source.sqlite");
  const targetDatabaseFile = path.join(root, "target.sqlite");
  const journal = new JournalDatabase(sourceDatabaseFile);
  await journal.upsertRecords([{
    provider: "codex",
    threadId: "thread-missing-start",
    taskThreadId: "thread-missing-start",
    turnId: "turn-missing-start",
    projectRoot: root,
    completedAt: "2026-08-20T10:00:00.000Z",
    observedAt: "2026-08-20T10:01:00.000Z",
    accountKey: "chatgpt:owner",
    accountAttribution: "exact",
    estimatedCredits: 4,
    usage: { inputTokens: 10 },
  }]);
  journal.close();
  const source = new WorkLogUsageSyncWorkerStore({
    databaseFile: sourceDatabaseFile,
    deviceId: "device-local",
    defaultRuntimeHomeIds: { codex: "1".repeat(64) },
  });
  const target = new WorkLogUsageSyncWorkerStore({
    databaseFile: targetDatabaseFile,
    deviceId: "device-target",
  });
  try {
    const snapshot = await source.usageSyncSnapshot({ deviceLabel: "local" });
    assert.equal(snapshot.events.length, 1);
    assert.equal(snapshot.events[0].schemaVersion, 1);
    assert.equal(snapshot.events[0].startedAt, "");
    assert.equal(snapshot.events[0].runtimeHomeId, "");
    assert.ok(!Object.hasOwn(snapshot.events[0], "accountKey"));

    const imported = await target.importSnapshot(snapshot);
    assert.equal(imported.added, 1);
    const [event] = await target.events();
    assert.equal(event.schemaVersion, 1);
    assert.equal(event.estimatedCredits, 4);
    assert.ok(!Object.hasOwn(event, "accountKey"));
  } finally {
    await source.close();
    await target.close();
    await removeRoot(root);
  }
});

test("cursor usage snapshot keeps auth and limit facts without re-exporting stored sync events", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-usage-cursor-facts-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const initial = await journal.upsertRecords([{
    provider: "codex", threadId: "thread-local", taskThreadId: "thread-local", turnId: "turn-local",
    projectRoot: root, startedAt: "2026-08-20T09:59:00.000Z", completedAt: "2026-08-20T10:00:00.000Z",
    observedAt: "2026-08-20T10:01:00.000Z", accountKey: "chatgpt:owner", accountAttribution: "exact",
    usageReported: true, usage: { inputTokens: 10 },
  }]);
  journal.close();
  const store = new WorkLogUsageSyncWorkerStore({
    databaseFile, deviceId: "device-local", defaultRuntimeHomeIds: { codex: "1".repeat(64) },
  });
  try {
    await store.importSnapshot({ events: [{
      deviceId: "device-remote", provider: "codex", threadId: "thread-remote", turnId: "turn-remote",
      completedAt: "2026-08-20T09:00:00.000Z", estimatedCredits: 2,
    }, {
      schemaVersion: USAGE_FACT_SCHEMA_VERSION,
      type: "auth_observation", deviceId: "device-remote", provider: "codex", runtimeHomeId: "2".repeat(64),
      accountKey: "chatgpt:owner", observedAt: "2026-08-20T09:30:00.000Z",
      installationInstanceId: "0b7f3a52-3c1e-4c55-9a8e-5d2f1a7c9e10",
    }, {
      schemaVersion: USAGE_FACT_SCHEMA_VERSION,
      type: "limit_observation", deviceId: "device-remote", provider: "codex", accountKey: "chatgpt:owner",
      limitId: "codex", window: "primary", observedAt: "2026-08-20T09:30:00.000Z", usedPercent: 40,
    }] });
    const turns = (snapshot) => snapshot.events.filter((event) => event.type === "turn").map((event) => event.deviceId).sort();
    const observations = (snapshot) => snapshot.events.filter((event) => event.observationId).map((event) => event.type).sort();

    const full = await store.usageSyncSnapshot();
    assert.deepEqual(turns(full), ["device-local", "device-remote"]);
    assert.deepEqual(observations(full), ["auth_observation", "limit_observation"]);

    const cursor = await store.usageSyncSnapshot({ afterJournalRevision: initial.revision });
    assert.equal(cursor.journalRevision, initial.revision);
    assert.deepEqual(turns(cursor), []);
    assert.deepEqual(observations(cursor), ["auth_observation", "limit_observation"]);
  } finally {
    await store.close();
    await removeRoot(root);
  }
});
