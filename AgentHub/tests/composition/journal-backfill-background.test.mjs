import assert from "node:assert/strict";
import test from "node:test";
import { createReadStream } from "node:fs";
import { JournalDatabase } from "../../src/infrastructure/persistence/journal-database.mjs";
import { Readable } from "node:stream";
import { mkdtemp, rm, writeFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createJournalBackfillComposition } from "../../src/composition/journal-backfill-composition.mjs";
import { WORK_LOG_ACCOUNTING_PROJECTION_VERSION } from "../../src/domain/quota-units.mjs";
import { scanCodexTurnPricingMetadata } from "../../src/providers/codex/codex-turn-usage.mjs";

test("optional pricing scan yields and can be cancelled while scanning one long rollout", async () => {
  const controller = new AbortController();
  const line = JSON.stringify({ type: "unrelated", payload: {} }) + "\n";
  let input;
  const pending = scanCodexTurnPricingMetadata("unused", ["missing-turn"], {
    signal: controller.signal,
    createReadStreamImpl: () => { input = Readable.from([line.repeat(4096)]); return input; },
  });
  const cancel = setImmediate(() => controller.abort());
  try {
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(input.destroyed, true);
  } finally { clearImmediate(cancel); }
});

test("background backfill checks shutdown cancellation before another project mutation", async () => {
  const controller = new AbortController();
  const writes = [];
  const service = createJournalBackfillComposition({
    projects: [{ path: "first" }, { path: "second" }], projectionProjectRoots: [],
    workLogUsageStore: {
      missingPricingTurns: async () => [],
      synchronizePricingMetadataAndProject: async ({ projectRoot }) => {
        writes.push(projectRoot); controller.abort();
      },
    }, logger: { error() {} },
  });
  await assert.rejects(service.backfill([], { signal: controller.signal, propagateErrors: true }), { name: "AbortError" });
  assert.deepEqual(writes, ["first"]);
});

test("failed optional backfill remains retryable and can report failure to background owner", async () => {
  let fail = true;
  let reads = 0;
  const service = createJournalBackfillComposition({
    projects: [], projectionProjectRoots: [], logger: { error() {} },
    workLogUsageStore: {
      missingPricingTurns: async () => { reads += 1; if (fail) throw new Error("busy"); return []; },
    },
  });
  await assert.rejects(service.backfill([], { propagateErrors: true }), /busy/u);
  fail = false;
  await service.backfill([], { propagateErrors: true });
  await service.backfill([], { propagateErrors: true });
  assert.equal(reads, 2);
});

test("shipped pricing reprojects already identified turns once after upgrade", async () => {
  let version = "";
  let projections = 0;
  const service = createJournalBackfillComposition({
    projects: [{ path: "project" }], projectionProjectRoots: ["project"],
    logger: { error() {} },
    workLogUsageStore: {
      missingPricingTurns: async () => [],
      synchronizePricingMetadataAndProject: async () => ({ updated: 0 }),
      pricingProjectionVersion: async () => version,
      project: async () => { projections += 1; version = WORK_LOG_ACCOUNTING_PROJECTION_VERSION; },
    },
  });
  await service.backfill([]);
  await service.backfill([]);
  assert.equal(projections, 1);
});

test("upgrading twice leaves historical image estimates untouched without opening rollouts", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "journal-image-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "journal.sqlite");
  const record = { provider: "codex", threadId: "old-thread", turnId: "old-turn", projectRoot: root,
    status: "completed", completedAt: "2026-09-10T00:00:00Z", prompt: "imagegen", body: "result",
    estimatedCredits: 90, estimateKind: "imagegen-default", imageGenerationCount: 1 };
  const db = new JournalDatabase(file);
  await db.upsertRecords([record]);
  await db.close();
  for (let attempt = 0; attempt < 2; attempt++) {
    const journal = new JournalDatabase(file);
    try {
      const service = createJournalBackfillComposition({
        projects: [{ path: root }], projectionProjectRoots: [root],
        workLogUsageStore: {
          missingPricingTurns: async () => [],
          synchronizePricingMetadataAndProject: async () => ({ updated: 0 }),
        },
      });
      await service.backfill([{ id: record.threadId, get path() { assert.fail("unexpected rollout read"); } }],
        { propagateErrors: true });
      const stored = await journal.getRecord(record);
      assert.equal(stored.estimatedCredits, 90);
      assert.equal(stored.imageGenerationCount, 1);
    } finally { await journal.close(); }
  }
});

test("early pricing metadata match closes the actual file and reports read-ahead", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pricing-close-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "pricing.jsonl");
  const record = JSON.stringify({ type: "turn_context", payload: { turn_id: "t", model: "test" } });
  await writeFile(file, record + "\n" + "{}\n".repeat(100_000));
  let input, readBytes;
  const result = await scanCodexTurnPricingMetadata(file, ["t"], {
    createReadStreamImpl: (...args) => (input = createReadStream(...args)),
    onReadBytes: count => { readBytes = count; },
  });
  assert.equal(result.get("t").model, "test");
  assert.equal(input.closed, true);
  assert.equal(input.bytesRead, readBytes);
  assert.ok(readBytes > 0 && readBytes < (await stat(file)).size);
});
