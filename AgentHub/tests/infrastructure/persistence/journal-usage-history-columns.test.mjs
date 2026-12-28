import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildWorkLogUsageHistory, normalizePersistedWorkLog } from "../../../src/application/work-log-usage-projection.mjs";
import { JournalDatabase } from "../../../src/infrastructure/persistence/journal-database.mjs";
import { journalUsageHistoryQuery } from "../../../src/infrastructure/persistence/journal-usage-history-columns.mjs";
import { WorkLogUsageRepository } from "../../../src/infrastructure/persistence/work-log-usage-repository.mjs";
import { WorkLogUsageSyncWorkerStore } from "../../../src/runtime/work-log-usage-sync-worker-client.mjs";

test("an old journal resumes SQL history preparation and observes intervening saves and repairs", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-usage-columns-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const old = new DatabaseSync(databaseFile);
  const writer = new JournalDatabase(databaseFile);
  const repository = new WorkLogUsageRepository({ journalDatabase: writer, databaseFile,
    ledgerFile: path.join(root, "legacy.json"), normalizePersisted: normalizePersistedWorkLog });
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile, deviceId: "local" });
  t.after(async () => {
    await worker.close();
    writer.close();
    old.close();
    await rm(root, { recursive: true, force: true });
  });
  old.exec(`
    CREATE TABLE journal_records (
      provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      project_root TEXT NOT NULL, task_thread_id TEXT NOT NULL,
      completed_at_ms INTEGER, observed_at_ms INTEGER, changed_revision INTEGER NOT NULL DEFAULT 0,
      record_json TEXT NOT NULL, PRIMARY KEY (provider, thread_id, turn_id)
    ) WITHOUT ROWID;
    CREATE TABLE journal_store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
    INSERT INTO journal_store_meta VALUES ('ledger_version', '5'), ('revision', '2');
  `);
  const usage = { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100, totalTokens: 1100,
    reasoningOutputTokens: 0, measuredTokenFields: "inputTokens,cachedInputTokens,outputTokens,totalTokens" };
  const record = { provider: "codex", threadId: "thread", startedAt: "2026-09-08T09:00:00.001Z",
    completedAt: "2026-09-08T10:00:00Z", accountKey: "old", model: "gpt-6.2-sol", serviceTier: "fast", usage };
  const rows = [
    { ...record, turnId: "a-image", usageReported: false, estimatedUnits: 240_000, imageGenerationCount: 1,
      estimateKind: "imagegen-default", prompt: "Generate an image" },
    { ...record, turnId: "b-measured" },
    { ...record, turnId: "c-undated", completedAt: "", usageReported: false, estimatedUnits: 80_000 },
    { ...record, turnId: "d-future", completedAt: "2026-09-08T13:00:00Z" },
    { ...record, turnId: "e-delete" },
    { ...record, turnId: "f-large-counter", accountKey: "separate", model: "gpt-5.6-sol",
      usage: { inputTokens: Number.MAX_SAFE_INTEGER + 1 } },
  ];
  const insert = old.prepare(`INSERT INTO journal_records
    (provider, thread_id, turn_id, project_root, task_thread_id, completed_at_ms, record_json)
    VALUES (?, ?, ?, '', ?, ?, ?)`);
  for (const row of rows) insert.run(row.provider, row.threadId, row.turnId, row.threadId,
    row.completedAt ? Date.parse(row.completedAt) : null, JSON.stringify(row));
  const firstLife = new JournalDatabase(databaseFile);
  const firstBatch = await firstLife.migrateUsageHistoryBatch(1);
  assert.equal(firstBatch.complete, false);
  assert.equal(firstBatch.payloadReads, 1);
  firstLife.close();

  const checkpoint = () => old.prepare("SELECT complete, turn_id FROM journal_usage_history_state").get();
  assert.equal(checkpoint().turn_id, "a-image");
  // Pretend a previous binary repairs an already scanned row, ahead of restart.
  old.exec(`UPDATE journal_records SET record_json = json_set(record_json, '$.accountKey', 'new')
    WHERE turn_id = 'a-image';
    DELETE FROM journal_records WHERE turn_id = 'e-delete';`);
  const resumed = worker.prepareUsageHistoryColumns();
  const added = { ...record, turnId: "0-save", accountKey: "new" };
  // This insertion is before the persisted cursor and must be accounted even
  // when it lands while remaining rows are backfilled.
  await repository.upsertRecords([added]);
  assert.equal((await resumed).historyMigrationComplete, 1);
  assert.equal(checkpoint().complete, 1);
  assert.equal(old.prepare("SELECT count(*) AS count FROM journal_usage_history_dirty").get().count, 0);
  assert.equal(old.prepare("SELECT estimated_credits FROM journal_usage_history WHERE turn_id = 'a-image'").get()
    .estimated_credits, 30);

  async function compare() {
    const { ledger } = normalizePersistedWorkLog(await writer.loadLedger());
    for (const turnTimeMode of ["start", "middle", "end"]) {
      for (const [range, accountKey] of [["all", ""], ["7d", "new"], ["7d", "old"]]) {
        const options = { now: Date.parse("2026-09-08T12:00:00Z"), range, accountKey, turnTimeMode, provider: "codex" };
        assert.deepEqual(await worker.usageHistory(options), buildWorkLogUsageHistory(ledger.turns, options));
        const { indexedHistory, ledgerPayloadReads } = worker.diagnostics().lastUsageHistory;
        assert.equal(indexedHistory, 1);
        assert.equal(ledgerPayloadReads, 0);
      }
      for (const accountKey of ["new", ""]) {
        const { sql, args } = journalUsageHistoryQuery({
          fromMs: Date.parse(record.startedAt), toMs: Date.parse(record.completedAt), turnTimeMode,
          accountKey, provider: accountKey ? "codex" : "",
        });
        const plan = old.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail).join("\n");
        assert.match(plan, new RegExp(`SEARCH journal_usage_history.*journal_usage_history_${accountKey ? "account_" : ""}${turnTimeMode}_ms_idx`));
        assert.doesNotMatch(plan, /journal_records|record_json/);
      }
    }
  }
  await compare();

  // Ledger v9 ignores legacy units. Do not invent a replacement price
  // from the prompt or the number of images when rebuilding the projection.
  old.exec("UPDATE journal_store_meta SET value = '9' WHERE key = 'ledger_version'");
  assert.equal(checkpoint().complete, 0);
  await worker.prepareUsageHistoryColumns();
  assert.equal(old.prepare("SELECT estimated_credits FROM journal_usage_history WHERE turn_id = 'a-image'").get()
    .estimated_credits, 0);
  assert.equal(old.prepare("SELECT json_extract(record_json, '$.estimatedUnits') AS units FROM journal_records WHERE turn_id = 'a-image'").get().units, 240_000);
  await compare();
});
