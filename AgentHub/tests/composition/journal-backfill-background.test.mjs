import assert from "node:assert/strict";
import test from "node:test";
import { createReadStream } from "node:fs";
import { JournalDatabase } from "../../src/infrastructure/persistence/journal-database.mjs";
import { Readable } from "node:stream";
import { mkdtemp, rm, writeFile, utimes, stat, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createJournalBackfillComposition } from "../../src/composition/journal-backfill-composition.mjs";
import { WORK_LOG_IMAGE_BACKFILL_VERSION } from "../../src/domain/codex-usage-estimate.mjs";
import { WORK_LOG_ACCOUNTING_PROJECTION_VERSION } from "../../src/domain/quota-units.mjs";
import { scanCodexTurnPricingMetadata, scanCodexTurnJsonlIncrementally } from "../../src/providers/codex/codex-turn-usage.mjs";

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
      missingImageGenerationEstimateTurns: async () => [],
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
      missingImageGenerationEstimateTurns: async () => [],
      synchronizeUsageEstimatesAndProject: async () => ({ updated: 0 }),
      pricingProjectionVersion: async () => version,
      project: async () => { projections += 1; version = WORK_LOG_ACCOUNTING_PROJECTION_VERSION; },
    },
  });
  await service.backfill([]);
  await service.backfill([]);
  assert.equal(projections, 1);
});

test("historical ImageGen is restored in background once across restarts", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub183-image-backfill-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const rolloutPath = path.join(directory, "rollout.jsonl");
  const threadId = "019f1ec7-8de7-7aa3-92b6-045036561c8e";
  const turnId = "019f1ec8-8de7-7aa3-92b6-045036561c8e";
  const rows = [
    { type: "session_meta", payload: { id: threadId, cwd: directory } },
    { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    { type: "event_msg", payload: { type: "item_completed", turn_id: turnId,
      item: { type: "Extension", kind: "image_gen.generation", id: "image-1", status: "completed",
        failure: null, savedPath: path.join(directory, "image.png") } } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: turnId } },
  ];
  await writeFile(rolloutPath, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  let imageVersion = "";
  let count = 0;
  const seen = [];
  const store = {
    missingPricingTurns: async () => [],
    synchronizePricingMetadataAndProject: async () => ({ updated: 0 }),
    imageBackfillVersion: async () => imageVersion,
    missingImageGenerationEstimateTurns: async ({ allUnestimated }) => {
      seen.push(allUnestimated);
      return count ? [] : [{ provider: "codex", threadId, turnId, startedAt: "2026-09-20T00:00:00Z" }];
    },
    synchronizeUsageEstimatesAndProject: async ({ items }) => {
      count = items[0]?.imageGenerationCount ?? count;
    },
    pricingProjectionVersion: async () => WORK_LOG_ACCOUNTING_PROJECTION_VERSION,
    project: async (_file, options) => { imageVersion = options.imageBackfillVersion; },
  };
  const makeService = () => createJournalBackfillComposition({
    projects: [{ path: directory }], projectionProjectRoots: [directory], workLogUsageStore: store,
    logger: { error() {}, log() {} },
  });
  await makeService().backfill([{ id: threadId, path: rolloutPath }], { propagateErrors: true });
  await makeService().backfill([{ id: threadId, path: rolloutPath }], { propagateErrors: true });
  assert.equal(count, 1);
  assert.equal(imageVersion, WORK_LOG_IMAGE_BACKFILL_VERSION);
  assert.deepEqual(seen, [true, false]);
});


test("background image usage scan yields per chunk and aborts without retrying", async () => {
  const controller = new AbortController();
  let opened = 0;
  const pending = scanCodexTurnJsonlIncrementally("unused", "turn-1", {
    signal: controller.signal, findTurnStartImpl: async () => 0,
    createReadStreamImpl: () => { opened += 1; return Readable.from(["{}\n", "{}\n"]); },
  });
  const cancel = setImmediate(() => controller.abort());
  try {
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(opened, 1);
  } finally { clearImmediate(cancel); }
});

test("incomplete image migration reuses only completed empty scans after reopening SQLite", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "image-backfill-progress-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const oldHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = dir;
  t.after(() => { if (oldHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldHome; });
  const file = path.join(dir, "first.jsonl");
  const threadId = "session-one", turnId = "turn-one";
  const event = type => ({ type: "event_msg", payload: { type, turn_id: turnId } });
  const image = event("item_completed");
  image.payload.item = { type: "Extension", kind: "image_gen.generation", id: "img",
    status: "completed", failure: null, savedPath: path.join(dir, "img.png") };
  const body = item => [event("task_started"), item, event("task_complete")].map(JSON.stringify).join("\n") + "\n";
  const empty = body(event("unused")).padEnd(4096, "\n");
  await writeFile(file, empty);
  const frozenTime = Date.now() + 60_000;
  t.mock.method(Date, "now", () => frozenTime);
  const traces = [], projected = [];
  async function restart() {
    const db = new JournalDatabase(path.join(dir, "journal.sqlite"));
    try {
      const service = createJournalBackfillComposition({
        projects: [{ path: dir }], projectionProjectRoots: [dir], logger: { warn() {}, log() {}, error() {} },
        commandTrace: { measureBestEffort: async ({ stage, metadata }, fn) => {
          const result = await fn();
          if (stage === "pricing-image-rollout-read") traces.push({ ...metadata });
          return result;
        } },
        workLogUsageStore: {
          missingPricingTurns: async () => [], synchronizePricingMetadataAndProject: async () => {},
          imageBackfillVersion: () => db.imageBackfillVersion(),
          imageBackfillEmptySources: () => db.imageBackfillEmptySources(),
          saveImageBackfillEmptySources: keys => db.saveImageBackfillEmptySources(keys),
          missingImageGenerationEstimateTurns: async () => [{ threadId, turnId }, { threadId: "missing", turnId }],
          synchronizeUsageEstimatesAndProject: async ({ items }) => projected.push(items),
          project: () => assert.fail("unavailable rollout must keep the global migration pending"),
        },
      });
      await service.backfill([{ id: threadId, path: file }], { propagateErrors: true });
      return await db.imageBackfillEmptySources();
    } finally { db.close(); }
  }
  const firstKeys = await restart();
  assert.equal(firstKeys.length, 1);
  assert.deepEqual(await restart(), firstKeys);
  assert.equal(traces[0].readBytes, Buffer.byteLength(empty));
  assert.deepEqual([traces[1].reusedEmptySource, traces[1].readBytes], [true, 0]);
  const prior = await stat(file);
  const replacement = path.join(dir, "new.jsonl");
  await writeFile(replacement, body(image).padEnd(4096, "\n"));
  await utimes(replacement, prior.atime, prior.mtime);
  await rename(replacement, file);
  assert.deepEqual(await restart(), []);
  assert.equal(traces[2].reusedEmptySource, false);
  assert.equal(projected.at(-1)[0].imageGenerationCount, 1);
  await writeFile(file, empty + '{"type":');
  assert.deepEqual(await restart(), []);
  assert.deepEqual(await restart(), []);
  assert.equal(traces.at(-1).reusedEmptySource, false);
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
