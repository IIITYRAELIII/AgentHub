import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CommandTraceService } from "../../src/application/command-trace-service.mjs";
import { CommandTraceWorkerStore } from "../../src/infrastructure/persistence/command-trace-worker-store.mjs";
import { JournalDatabase } from "../../src/infrastructure/persistence/journal-database.mjs";
import { MiniAppPublisher } from "../../src/interfaces/web/mini-app-publisher.mjs";
import { captureClientRuntimeOptions, importCompositionWithPorts } from "../helpers/composition-ports.fixture.mjs";

// Execute the unchanged composition root to its client-runtime handoff. Only
// direct startup/business ports are inert; no source parsing or Hub startup.
async function runtimeRecorder(trace) {
  trace.measureBestEffort ??= (_input, operation) => operation();
  const reached = new Error("client runtime captured");
  const options = await captureClientRuntimeOptions({ infrastructure: { commandTraceService: trace } });
  assert.equal(options.infrastructure.commandTraceService, trace, "root must forward the existing sink to client runtime");
  let recorder;
  const { createClientRuntimeComposition } = await importCompositionWithPorts(
    new URL("../../src/composition/client-runtime-composition.mjs", import.meta.url), {
      "./client-interface-composition.mjs": { createClientInterfaceComposition: value => {
        recorder = value.recordCommandTrace; throw reached;
      } },
    });
  await assert.rejects(createClientRuntimeComposition(options), error => error === reached);
  assert.equal(typeof recorder, "function");
  return recorder;
}

test("actual root routes journal preparation originals through the existing trace worker and SQLite reader", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "journal-trace-"));
  const databaseFile = path.join(root, "journal.sqlite"), traceFile = path.join(root, "trace.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const traceStore = new CommandTraceWorkerStore({ databaseFile: traceFile });
  const trace = new CommandTraceService({ store: traceStore, metadata: { instanceId: "fixture-instance", releaseId: "fixture-release" } });
  let publisher;
  t.after(async () => { await publisher?.close(); await journal.close(); await traceStore.close(); await rm(root, { recursive: true, force: true }); });
  await traceStore.initialize();
  const recorder = await runtimeRecorder(trace);
  await journal.replaceProjection({ html: "index", days: { day: "private journal body" }, turns: { exact: "final answer" } });
  const expected = await journal.snapshot(), uploads = [], emitted = [];
  const secret = path.join(root, "secret"); await writeFile(secret, "synthetic-test-secret".repeat(4));
  const originals = new Set();
  const journalStages = (span) => span.stage.startsWith("journal-publication-");
  publisher = new MiniAppPublisher({ backgroundSyncEnabled: true, journalDatabase: journal, journalDatabaseFile: databaseFile,
    dataDirectory: root, publicUrl: "https://fixture.invalid", syncSecretFile: secret,
    recordCommandTrace: span => { if (journalStages(span)) { emitted.push(span); originals.add(span.commandId); } return recorder(span); },
    fetchImpl: async (url, request) => { if (url.endsWith("/api/sync/status")) return new Response(null, { status: 404 }); uploads.push(Buffer.from(request.body)); return Response.json({ ok: true, complete: true }); },
  });
  assert.equal(await publisher.sync(), true);
  assert.equal(originals.size, 1);
  const [original] = originals;
  assert.match(original, /^journal-publication:[a-f0-9]{64}$/u);
  const allRows = await trace.readCommandTimeline(original);
  const transfers = allRows.filter(row => row.stage === "background-upload");
  assert.deepEqual(transfers.map(row => row.outcome), ["started", "failed", "started", "succeeded"]);
  assert.ok(transfers.every(row => row.metadata.bodyBytes > 0));
  const rows = allRows.filter(journalStages);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map(row => [row.stage, row.outcome]), [
    ["journal-publication-prepare", "started"], ["journal-publication-prepare", "succeeded"],
    ["journal-publication-delivery", "started"], ["journal-publication-delivery", "succeeded"],
  ]);
  assert.equal(rows[0].metadata.operationSpanId, rows[1].metadata.operationSpanId);
  assert.ok(rows.every(row => row.metadata.instanceId === "fixture-instance" && row.metadata.releaseId === "fixture-release"));
  const end = rows[1].metadata;
  assert.equal(end.encodedInputBytes, Buffer.byteLength(JSON.stringify(expected), "utf8"));
  assert.equal(end.encodingBufferCount, 1);
  assert.equal(end.maxEncodingBufferBytes, end.encodedInputBytes);
  assert.equal(end.compressedBytes, uploads.reduce((total, chunk) => total + chunk.length, 0));
  assert.ok(rows.every(row => row.metadata.publicationAttemptId === end.publicationAttemptId));
  assert.equal(rows[3].metadata.chunksAcknowledged, uploads.length);
  assert.equal(rows[3].metadata.httpStatus, 200);
  const diagnostic = JSON.stringify(rows);
  for (const privateValue of ["private journal body", "final answer", "synthetic-test-secret", "fixture.invalid", root]) assert.equal(diagnostic.includes(privateValue), false);
  assert.equal(await publisher.sync(), true);
  assert.equal(emitted.length, 4, "unchanged publication does not invent another preparation");
  await traceStore.close();
  const reopened = new CommandTraceWorkerStore({ databaseFile: traceFile });
  try { assert.deepEqual(await reopened.readCommandTimeline(original), allRows); }
  finally { await reopened.close(); }
});

test("journal trace sink loss and preparation failure preserve owning outcomes without extra publication", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "journal-trace-failure-"));
  const journal = new JournalDatabase(path.join(root, "journal.sqlite"));
  const secret = path.join(root, "secret"); await writeFile(secret, "synthetic-test-secret".repeat(4));
  const publishers = [];
  t.after(async () => { for (const publisher of publishers) await publisher.close(); await journal.close(); await rm(root, { recursive: true, force: true }); });
  await journal.replaceProjection({ html: "unchanged", days: {}, turns: {} });
  for (const sink of [() => { throw new Error("synthetic sink failure"); }, () => Promise.reject(new Error("synthetic async sink failure")), () => false]) {
    let uploads = 0;
    const recorder = await runtimeRecorder({ recordBestEffort: sink });
    const publisher = new MiniAppPublisher({ backgroundSyncEnabled: true, journalDatabase: journal, journalDatabaseFile: journal.file ?? path.join(root, "journal.sqlite"),
      dataDirectory: root, publicUrl: `https://fixture-${publishers.length}.invalid`, syncSecretFile: secret, recordCommandTrace: recorder,
      fetchImpl: async (url) => { if (url.endsWith("/api/sync/status")) return new Response(null, { status: 404 }); uploads += 1; return Response.json({ ok: true, complete: true }); } });
    publishers.push(publisher); assert.equal(await publisher.sync(), true); assert.equal(uploads, 1);
    await publisher.close();
  }
  const rows = [], original = await runtimeRecorder({ recordBestEffort: span => { if (span.stage.startsWith("journal-publication-")) rows.push(span); return true; } });
  const publisher = new MiniAppPublisher({ backgroundSyncEnabled: true, journalDatabase: journal, journalDatabaseFile: path.join(root, "missing.sqlite"),
    dataDirectory: root, publicUrl: "https://missing.invalid", syncSecretFile: secret, recordCommandTrace: original,
    fetchImpl: async (url) => url.endsWith("/api/sync/status") ? new Response(null, { status: 404 }) : assert.fail("a failed preparation cannot upload") });
  publishers.push(publisher);
  await assert.rejects(publisher.sync(), /preparation failed/u);
  assert.deepEqual(rows.map(row => row.outcome), ["started", "failed", "queued"]);
  assert.equal(rows[0].commandId, rows[1].commandId);
  assert.equal(rows[0].metadata.operationSpanId, rows[1].metadata.operationSpanId);
  assert.equal(Object.hasOwn(rows[1].metadata, "encodedInputBytes"), false, "unknown failed-input volume is omitted");
  assert.equal(rows[2].metadata.retryScheduled, true);
});

test("journal publication traces a delivery refusal and the next ACK under the same original", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "journal-trace-delivery-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const secret = path.join(root, "secret");
  await writeFile(secret, "synthetic-test-secret".repeat(4));
  const rows = [];
  let requests = 0;
  const publisher = new MiniAppPublisher({ backgroundSyncEnabled: true, journalDatabase: journal, journalDatabaseFile: databaseFile,
    dataDirectory: root, publicUrl: "https://fixture.invalid", syncSecretFile: secret,
    retrySeconds: 0,
    recordCommandTrace: span => { if (span.stage.startsWith("journal-publication-")) rows.push(span); },
    fetchImpl: async (url) => {
      if (url.endsWith("/api/sync/status")) return new Response(null, { status: 404 });
      const first = ++requests === 1;
      return Response.json({ ok: !first, complete: !first }, { status: first ? 503 : 200 });
    },
  });
  t.after(async () => { await publisher.close(); await journal.close(); await rm(root, { recursive: true, force: true }); });
  await journal.replaceProjection({ html: "private fixture journal", days: {}, turns: {} });
  await assert.rejects(publisher.sync(), /HTTP 503/u);
  assert.equal(await publisher.sync(), true);
  const records = rows.filter(row => row.stage !== "journal-publication-prepare" && row.outcome !== "started");
  assert.deepEqual(records.map(row => [
    row.stage, row.outcome, row.metadata.httpStatus, row.metadata.chunksAcknowledged,
  ]), [
    ["journal-publication-delivery", "failed", 503, 0],
    ["journal-publication-retry", "queued", undefined, undefined],
    ["journal-publication-delivery", "succeeded", 200, 1],
  ]);
  assert.equal(records[0].metadata.publicationAttemptId, records[1].metadata.publicationAttemptId);
  assert.notEqual(records[0].metadata.publicationAttemptId, records[2].metadata.publicationAttemptId);
  assert.equal(new Set(rows.map(row => row.commandId)).size, 1);
  assert.doesNotMatch(JSON.stringify(rows), /private fixture journal|fixture.invalid|synthetic-test-secret/u);
});
