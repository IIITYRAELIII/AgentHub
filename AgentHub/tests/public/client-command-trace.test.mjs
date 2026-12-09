import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import test from "node:test";
import { launchBrowser, openFixture, submit, bridgeCalls, snapshot } from "./composer-production.fixture.mjs";
import { clientPerformanceTraceSpans } from "../../src/application/client-performance-trace.mjs";
import { CommandTraceSpanStore } from "../../src/infrastructure/persistence/command-trace-span-store.mjs";

const source = await readFile(new URL("../../assets/web-app/command-trace.js", import.meta.url), "utf8");

function fixture(storage = new Map()) {
  let clock = 10;
  let wallClock = Date.now();
  let sequence = 0;
  const frames = [];
  const timers = [];
  let latestRenderTimer;
  const listeners = new Map();
  const document = { hidden: false, documentElement: { dataset: { view: "chat" } },
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener: (name, callback) => listeners.set(name, callback) };
  const window = {
    performance: { now: () => clock }, crypto: { randomUUID: () => `trace-${++sequence}` },
    document,
    setTimeout: (fn, delay) => {
      timers.push(fn);
      if (delay === 10_000) latestRenderTimer = timers.length - 1;
      return timers.length;
    },
    clearTimeout: (id) => { timers[id - 1] = null; },
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    requestAnimationFrame: (fn) => frames.push(fn), queueMicrotask, addEventListener() {},
  };
  const FixtureDate = class extends Date { static now() { return wallClock; } };
  vm.runInNewContext(source, { window, Date: FixtureDate });
  return { trace: window.AgentHubCommandTrace, storage, document, advance: (ms) => { clock += ms; }, frames, timers,
    advanceWall: (ms) => { wallClock += ms; clock += ms; }, wallNow: () => wallClock,
     runRenderTimer: () => timers[latestRenderTimer](),
     visibility: (hidden) => { document.hidden = hidden; listeners.get("visibilitychange")?.(); },
     hide: () => { document.hidden = true; listeners.get("visibilitychange")?.(); } };
}

test("render samples attribute work to their document and dispose of each interval", async () => {
  const { trace, document, timers, advanceWall, hide } = fixture();
  Object.assign(document.documentElement.dataset, {
    view: "chat", theme: "nexus", background: "nexus", backgroundMotion: "off", streamStatusEffect: "static",
  });
  document.querySelectorAll = selector => selector.startsWith("[data-chat-log]")
    ? [{ querySelectorAll: () => ["message"] }] : [];
  const spans = [];
  trace.bindDocument("tab-a", "test.asset");
  trace.bindReporter(async batch => spans.push(...clientPerformanceTraceSpans(batch)));
  trace.measure("ui-snapshot", "apply-snapshot", () => null, "snapshot-id");
  trace.measure("ui-render", "message-projection", () => null, "message-id");
  trace.record("ui-long-task", "main-thread", 80, "interaction-id");
  trace.countStreamCardRenders({ tabs: 2, activity: 3 });
  trace.countStreamCardRenders({ activity: 1 });
  advanceWall(10_000);
  timers[0]();
  await trace.flush();

  assert.ok(spans.every(span => span.metadata.documentInstanceId === "tab-a"
    && span.metadata.clientAssetRevision === "test.asset"));
  const samples = () => spans.filter(span => span.stage === "ui-render-sample");
  const [chat] = samples();
  assert.equal(chat.commandId, "tab-a");
  assert.equal(chat.monotonicDurationMs, 10_000);
  assert.equal(chat.metadata.view, "chat");
  assert.equal(chat.metadata.mountedMessageCount, 1);
  assert.equal(chat.metadata.mountedLiveMessageCount, 0);
  assert.equal(chat.metadata.mountedJournalRowCount, 0);
  assert.equal(chat.metadata.snapshotApplyCount, 1);
  assert.equal(chat.metadata.messageProjectionCount, 1);
  assert.equal(chat.metadata.streamTabRenderCount, 2);
  assert.equal(chat.metadata.activityCardRenderCount, 4);
  assert.equal(chat.metadata.backgroundMotion, "off");
  assert.equal(chat.metadata.streamStatusEffect, "static");

  advanceWall(10_000);
  timers[2]();
  await trace.flush();
  assert.equal(samples().length, 1, "an unchanged idle interval emits nothing");

  document.documentElement.dataset.view = "journal";
  document.querySelector = () => ({ querySelectorAll: () => ["heading", "turn"] });
  advanceWall(100);
  hide();
  await trace.flush();
  const journal = samples().at(-1);
  assert.equal(journal.metadata.view, "journal");
  assert.equal(journal.metadata.documentHidden, true);
  assert.equal(journal.metadata.mountedJournalRowCount, 2);
  assert.equal(journal.metadata.snapshotApplyCount, 0);
  assert.equal(journal.metadata.activityCardRenderCount, 0);
  assert.equal(timers[3], null);
});

test("a failed reporting attempt retries recent render samples in memory and expires older ones", async () => {
  const { trace, storage, timers, advanceWall } = fixture();
  let outage = true;
  const reported = [];
  trace.bindDocument("tab-a", "test.asset");
  trace.bindReporter(async batch => {
    if (outage) throw new Error("offline");
    reported.push(...batch.events);
  });
  advanceWall(10_000);
  timers[0]();
  await trace.flush();
  assert.equal(trace.diagnostics().pending, 1);
  assert.doesNotMatch(JSON.stringify([...storage.values()]), /renderer-sample/u);

  outage = false;
  await trace.flush();
  assert.equal(reported.filter(event => event.stage === "ui-render-sample").length, 1);

  outage = true;
  trace.countStreamCardRenders({ tabs: 1 });
  advanceWall(10_000);
  timers[2]();
  await trace.flush();
  assert.equal(trace.diagnostics().pending, 1);
  advanceWall(300_001);
  outage = false;
  await trace.flush();
  assert.equal(trace.diagnostics().pending, 0);
  assert.equal(reported.filter(event => event.stage === "ui-render-sample").length, 1);
});

test("committed render samples replay with the same span identity after a lost response", async (t) => {
  const { trace, advanceWall, wallNow, runRenderTimer } = fixture();
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-sample-retry-"));
  const store = new CommandTraceSpanStore({ databaseFile: path.join(directory, "trace.sqlite"), clock: wallNow });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  let loseResponse = true;
  trace.bindDocument("tab-a", "test.asset");
  trace.bindReporter(async batch => {
    await store.appendMany(clientPerformanceTraceSpans(batch, { now: wallNow() }));
    if (loseResponse) {
      loseResponse = false;
      throw new Error("response lost after commit");
    }
  });
  trace.countStreamCardRenders({ tabs: 7 });
  advanceWall(10_000);
  runRenderTimer();
  await trace.flush();
  const first = await store.readCommandTimeline("tab-a");
  assert.equal(first.length, 1);
  assert.equal(first[0].metadata.streamTabRenderCount, 7);
  assert.equal(trace.diagnostics().pending, 1);
  await trace.flush();
  assert.deepEqual(await store.readCommandTimeline("tab-a"), first);

  trace.countStreamCardRenders({ tabs: 5 });
  advanceWall(10_000);
  runRenderTimer();
  await trace.flush();
  const timeline = await store.readCommandTimeline("tab-a");
  assert.equal(timeline.length, 2);
  assert.notEqual(timeline[0].spanId, timeline[1].spanId);
  assert.equal(timeline[1].metadata.streamTabRenderCount, 5);
});

test("resuming after a long hide or a stalled renderer cannot poison ordinary trace batches", async () => {
  const { trace, advanceWall, wallNow, visibility, runRenderTimer } = fixture();
  const spans = [];
  trace.bindDocument("tab-a", "test.asset");
  trace.bindReporter(async batch => spans.push(...clientPerformanceTraceSpans(batch, { now: wallNow() })));
  visibility(true);
  await trace.flush();
  advanceWall(86_400_001);
  trace.countStreamCardRenders({ tabs: 8 });
  visibility(false);
  trace.record("ui-render", "ordinary-after-hide", 1, "resume");
  trace.countStreamCardRenders({ tabs: 3 });
  advanceWall(10_000);
  runRenderTimer();
  await trace.flush();
  const samples = () => spans.filter(span => span.stage === "ui-render-sample");
  const resumed = samples().at(-1);
  assert.equal(resumed.monotonicDurationMs, 10_000);
  assert.equal(resumed.metadata.streamTabRenderCount, 3);
  assert.ok(spans.some(span => span.commandId === "resume"));

  trace.countStreamCardRenders({ tabs: 6 });
  advanceWall(86_400_001);
  trace.record("ui-render", "ordinary-after-stall", 2, "stalled");
  runRenderTimer();
  await trace.flush();
  assert.ok(spans.some(span => span.commandId === "stalled"));
  assert.equal(samples().at(-1), resumed);
  trace.countStreamCardRenders({ tabs: 2 });
  advanceWall(10_000);
  runRenderTimer();
  await trace.flush();
  assert.equal(samples().at(-1).metadata.streamTabRenderCount, 2);
  assert.equal(trace.diagnostics().failedBatches, 0);
});

test("the browser reports the mounted live reply once and replaces it with one terminal message", { timeout: 50_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.clock.install();
    const diagnostics = await openFixture(page, { surface: "web" });
    const samples = [];
    await page.route("**/api/command-trace/client-events", async route => {
      const body = route.request().postDataJSON();
      assert.doesNotMatch(JSON.stringify(body), /Fixture private reply/u);
      samples.push(...clientPerformanceTraceSpans(body, { now: await page.evaluate(() => Date.now()) })
        .filter(span => span.stage === "ui-render-sample").map(span => span.metadata));
      await route.fulfill({ status: 204 });
    });
    const collect = async () => {
      const before = samples.length;
      const received = page.waitForResponse(response => response.url().endsWith("/api/command-trace/client-events")
        && response.request().postDataJSON()?.events?.some(event => event.stage === "ui-render-sample"));
      await page.clock.fastForward(10_000);
      await received;
      return samples[before];
    };
    const reply = { id: "final-answer", role: "agent", provider: "codex", threadId: "thread-a",
      turnId: "fixture-turn", itemId: "final-answer", text: "Fixture private reply" };
    const liveBody = page.locator("[data-chat-live] [data-live-body]");
    await liveBody.waitFor({ state: "hidden" });
    const empty = await collect();
    assert.equal(empty.mountedMessageCount, 0);
    assert.equal(empty.mountedLiveMessageCount, 0);

    await page.evaluate(({ id: _id, ...message }) => window.AgentHub.setLive("stream-a", {
      ...message, responsePhase: "final", projectionState: "active", operationKind: "user-turn",
    }), reply);
    await liveBody.getByText(reply.text).waitFor();
    const live = await collect();
    assert.equal(live.documentInstanceId, empty.documentInstanceId);
    assert.equal(live.mountedMessageCount, 1);
    assert.equal(live.mountedLiveMessageCount, 1);

    await page.evaluate(message => {
      const final = { ...message, phase: "final", terminalRevision: 1 };
      window.__agentHubFixture.history = {
        streamId: "stream-a", threadId: message.threadId, provider: message.provider,
        start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "fixture-terminal",
        items: [{ id: message.turnId, completed: true, terminalRevision: 1, messages: [final] }],
      };
      window.AgentHub.setLive("stream-a", null);
      window.AgentHub.setMessages("stream-a", [final]);
    }, reply);
    await liveBody.waitFor({ state: "hidden" });
    await page.locator("[data-chat-log]").getByText(reply.text, { exact: true }).waitFor({ timeout: 5000 });
    const terminal = await collect();
    assert.equal(terminal.documentInstanceId, empty.documentInstanceId);
    assert.equal(terminal.mountedMessageCount, 1);
    assert.equal(terminal.mountedLiveMessageCount, 0);
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});

test("compaction estimate paint survives the common client batch without losing neighbouring measurements", async () => {
  const { trace, frames, advance } = fixture();
  const retained = [];
  trace.bindReporter(async batch => retained.push(...clientPerformanceTraceSpans(batch)));
  trace.record("ui-render", "messages", 3, "neighbouring-render");
  trace.afterPaint("context-estimate-paint", "compaction", trace.now(), "original-compaction", {
    threadId: "exact-thread", turnId: "exact-turn", hasEstimate: true,
    text: "PRIVATE body", token: "PRIVATE secret",
  });
  advance(12); frames.shift()(); advance(4); frames.shift()();
  await trace.flush();
  assert.equal(trace.diagnostics().failedBatches, 0);
  assert.equal(trace.diagnostics().droppedCount, 0);
  assert.equal(retained.length, 3);
  assert.equal(retained[0].commandId, "neighbouring-render");
  assert.deepEqual(retained.slice(1).map(span => [span.commandId, span.stage, span.outcome]), [
    ["original-compaction", "context-estimate-paint", "started"],
    ["original-compaction", "context-estimate-paint", "succeeded"],
  ]);
  assert.equal(retained.at(-1).monotonicDurationMs, 16);
  assert.equal(retained.at(-1).metadata.threadId, "exact-thread");
  assert.equal(retained.at(-1).metadata.turnId, "exact-turn");
  assert.doesNotMatch(JSON.stringify(retained), /PRIVATE/u);
});

test("failed upload telemetry survives reporter outage and reload without retaining payloads", async () => {
  const storage = new Map();
  const first = fixture(storage);
  const uploadId = "123e4567-e89b-12d3-a456-426614174000";
  const requestId = "123e4567-e89b-12d3-a456-426614174001";
  const original = new Error("private file and credential text");
  first.trace.bindReporter(async () => { throw new Error("trace endpoint unavailable"); });
  await assert.rejects(first.trace.upload("begin", async () => { throw original; },
    { uploadId, messageRequestId: requestId }), (error) => error === original);
  await first.trace.flush();
  assert.equal(first.trace.diagnostics().retainedUpload, 2);
  assert.doesNotMatch([...storage.values()].join(""), /private file|credential text/u);
  const restored = fixture(storage);
  const batches = [];
  restored.trace.bindReporter(async (batch) => { batches.push(...batch.events); });
  await restored.trace.flush();
  assert.equal(batches.length, 2);
  assert.equal(batches[0].commandId, uploadId);
  assert.equal(batches[1].metadata.messageRequestId, requestId);
  assert.equal(batches[1].outcome, "failed");
  assert.equal(restored.trace.diagnostics().retainedUpload, 0);
  assert.deepEqual(JSON.parse(storage.get("agent-hub-upload-trace-v1")), []);
  assert.equal(clientPerformanceTraceSpans({ events: batches })[1].metadata.uploadId, uploadId);
});

test("failed dictation traces survive an outage and reload under one recording ID", async () => {
  const first = fixture();
  const id = "287a2612-3913-40e8-9d28-7ac0b2f3fdea";
  first.trace.bindReporter(async () => { throw new Error("trace endpoint unavailable"); });
  await assert.rejects(first.trace.measure("ui-control", "voice-dictation-microphone", async () => {
    throw new Error("private diagnostic detail");
  }, id), /private diagnostic detail/u);
  first.trace.record("ui-control", "voice-dictation-empty-result", 0, id, {}, Date.now(), "failed");
  await first.trace.flush();
  assert.doesNotMatch([...first.storage.values()].join(""), /private diagnostic detail/u);

  const restored = fixture(first.storage);
  const spans = [];
  restored.trace.bindReporter(async batch => spans.push(...clientPerformanceTraceSpans(batch)));
  await restored.trace.flush();
  assert.deepEqual(spans.map(({ commandId, outcome, metadata }) => [commandId, metadata.action, outcome]), [
    [id, "voice-dictation-microphone", "started"],
    [id, "voice-dictation-microphone", "failed"],
    [id, "voice-dictation-empty-result", "failed"],
  ]);
});

test("upload receipt traces retain logical and transport identities and only explicit expiry state", async () => {
  const { trace } = fixture(); const events = [];
  trace.bindReporter(async batch => events.push(...batch.events));
  for (const state of ["expired", "absent", "cancelled", "PRIVATE_ERROR"]) {
    const error = Object.assign(new Error("PRIVATE file and token"), { attachmentUploadState: state });
    await assert.rejects(async () => trace.upload("receipt", () => { throw error; },
      { uploadId: "logical-upload", uploadAttemptId: "transport-attempt", messageRequestId: "original-message" }));
  }
  await trace.flush(); const spans = clientPerformanceTraceSpans({ events });
  assert.ok(spans.every(span => span.commandId === "logical-upload" && span.metadata.uploadAttemptId === "transport-attempt"
    && span.metadata.messageRequestId === "original-message"));
  assert.deepEqual(spans.filter(span => span.outcome === "failed").map(span => span.metadata.uploadState),
    ["expired", "absent", "cancelled", undefined]);
  assert.doesNotMatch(JSON.stringify(spans), /PRIVATE/u);
});

test("failed startup health diagnostics reuse the bounded upload ring across outage and reload", async () => {
  const storage = new Map(), first = fixture(storage);
  first.trace.bindReporter(async () => { throw new Error("private reporter failure"); });
  first.trace.record("ui-control", "startup-health-read", 1700, "health-original", {
    httpRequestId: "health-original", clientAssetRevision: "startup-stale.v1", failureKind: "error",
  }, first.wallNow(), "failed");
  await first.trace.flush();
  const restored = fixture(storage), events = [];
  restored.trace.bindReporter(async batch => events.push(...batch.events));
  await restored.trace.flush();
  const spans = clientPerformanceTraceSpans({ events });
  assert.equal(spans.length, 1);
  assert.equal(spans[0].commandId, "health-original");
  assert.equal(spans[0].metadata.httpRequestId, "health-original");
  assert.equal(spans[0].outcome, "failed");
  assert.equal(spans[0].monotonicDurationMs, 1700);
  assert.equal(restored.trace.diagnostics().pending, 0);
  assert.deepEqual(JSON.parse(storage.get("agent-hub-upload-trace-v1")), []);
  assert.doesNotMatch([...storage.values()].join(""), /private/u);
});

test("upload HTTP correlation and failed receipt status survive the existing bounded trace ingest", async () => {
  const { trace } = fixture(), events = [];
  trace.bindReporter(async batch => events.push(...batch.events));
  const error = Object.assign(new Error("private upstream content"), { attachmentUploadStatus: 502 });
  await assert.rejects(trace.upload("chunk", async () => { throw error; }, {
    uploadId: "logical-upload", httpRequestId: "http-request", messageRequestId: "original-message",
  }), value => value === error);
  await trace.flush();
  const spans = clientPerformanceTraceSpans({ events });
  assert.equal(spans.length, 2);
  assert.ok(spans.every(span => span.metadata.httpRequestId === "http-request"));
  assert.equal(spans[1].metadata.statusCode, 502);
  assert.equal(spans[1].outcome, "failed");
  assert.equal(JSON.stringify(spans).includes("private upstream"), false);
});

test("queued thumbnail failure and recovered paint survive a reporter outage under their original message ID", async () => {
  const storage = new Map(), first = fixture(storage);
  first.trace.bindReporter(async () => { throw new Error("reporter unavailable"); });
  const original = "queued-preview-original";
  first.trace.record("ui-control", "queue-thumbnail-headers", 9, original,
    { statusCode: 503, attachmentIndex: 1 }, first.wallNow(), "failed");
  first.trace.record("ui-render", "queue-thumbnail-paint", 525, original,
    { attachmentIndex: 1 }, first.wallNow(), "succeeded");
  await first.trace.flush();
  const restored = fixture(storage), events = [];
  restored.trace.bindReporter(async batch => events.push(...batch.events));
  await restored.trace.flush();
  const spans = clientPerformanceTraceSpans({ events });
  assert.deepEqual(spans.map(span => [span.commandId, span.outcome, span.metadata.action, span.metadata.attachmentIndex]), [
    [original, "failed", "queue-thumbnail-headers", 1],
    [original, "succeeded", "queue-thumbnail-paint", 1],
  ]);
  assert.equal(spans[0].metadata.statusCode, 503);
  assert.equal(restored.trace.diagnostics().pending, 0);
});

test("board move diagnostics survive a collector outage and reload under one command ID", async () => {
  const { trace, storage, wallNow } = fixture();
  trace.bindReporter(async () => { throw new Error("trace endpoint unavailable"); });
  const id = "board-move-original";
  trace.record("ui-interaction", "board-move-drop", 1, id);
  for (let n = 0; n < 36; n++) trace.record("ui-control", "http-board-move-headers", 2, id);
  trace.record("ui-control", "http-control-resource", 90, id,
    { trigger: "board-task-move", httpRequestId: "wire-retry", fetchCount: 1, fetchInvokedAtMs: wallNow() });
  const metadata = { trigger: "board-task-move" };
  trace.ack(id, { submittedAtMs: wallNow(), submittedMonotonicMs: 1 }, "succeeded", metadata);
  trace.record("ui-snapshot", "apply-snapshot", 2, id, metadata);
  trace.record("ui-interaction", "intent-handler", 3, id, metadata);
  trace.record("ui-render", "board-move-settled-paint", 120, id);
  trace.record("ui-render", "board-move-pending-dom", 4, "later-move");
  assert.deepEqual(JSON.parse(storage.get("agent-hub-upload-trace-v1")), []);
  await trace.flush();
  trace.record("ui-render", "board-move-settled-paint", 5, "later-move");
  const reopened = fixture(storage);
  const spans = [];
  reopened.trace.bindReporter(async batch => spans.push(...clientPerformanceTraceSpans(batch)));
  await reopened.trace.flush();
  await reopened.trace.flush();
  assert.equal(spans.filter(span => span.commandId === id && span.metadata.action === "http-board-move-headers").length, 36);
  assert.deepEqual(spans.filter(span => span.metadata.action !== "http-board-move-headers").map(
    span => [span.commandId, span.metadata.action ?? span.stage, span.monotonicDurationMs]), [
    [id, "board-move-drop", 1], [id, "http-control-resource", 90], [id, "client-ack", 9],
    [id, "apply-snapshot", 2], [id, "intent-handler", 3], [id, "board-move-settled-paint", 120],
    ["later-move", "board-move-pending-dom", 4], ["later-move", "board-move-settled-paint", 5],
  ]);
  const resource = spans.find(span => span.metadata.action === "http-control-resource");
  assert.equal(resource.metadata.httpRequestId, "wire-retry");
  assert.equal(resource.metadata.fetchCount, 1);
  assert.equal(reopened.trace.diagnostics().retainedUpload, 0);
});

test("exact final receipt and paint are replayed after a trace outage and reload", async () => {
  const first = fixture();
  first.trace.bindReporter(async () => { throw new Error("trace endpoint unavailable"); });
  const metadata = { threadId: "exact-thread", turnId: "exact-turn", requestTraceId: "snapshot-read" };
  first.trace.record("ui-control", "terminal-live-final-received", 0, "original-send", metadata);
  first.trace.afterPaint("ui-render", "terminal-live-final-paint", first.trace.now(), "original-send",
    metadata, () => ({ outcome: "succeeded", metadata: { count: 1 } }));
  first.advanceWall(12); first.frames.shift()();
  first.advanceWall(4); first.frames.shift()();
  await first.trace.flush();

  const restored = fixture(first.storage);
  const spans = [];
  restored.trace.bindReporter(async batch => spans.push(...clientPerformanceTraceSpans(batch)));
  await restored.trace.flush();
  assert.deepEqual(spans.map(span => [span.metadata.action, span.outcome]), [
    ["terminal-live-final-received", "succeeded"],
    ["terminal-live-final-paint", "started"],
    ["terminal-live-final-paint", "succeeded"],
  ]);
  assert.ok(spans.every(span => span.commandId === "original-send" && span.metadata.requestTraceId === "snapshot-read"));
  assert.equal(spans[2].monotonicDurationMs, 16);
  assert.equal(spans[2].metadata.count, 1);
  assert.equal(restored.trace.diagnostics().retainedUpload, 0);
});

test("expired upload traces cannot poison fresh traces after a same-page outage", async () => {
  const { trace, storage, advanceWall, wallNow } = fixture();
  const staleId = "123e4567-e89b-12d3-a456-426614174010";
  const freshId = "123e4567-e89b-12d3-a456-426614174011";
  trace.bindReporter(async () => { throw new Error("trace endpoint unavailable"); });
  await trace.upload("begin", async () => ({ status: 200 }), { uploadId: staleId });
  await trace.flush();
  assert.equal(trace.diagnostics().retainedUpload, 2);

  advanceWall(86_400_001);
  const delivered = [];
  trace.bindReporter(async ({ events }) => {
    clientPerformanceTraceSpans({ events }, { now: wallNow() });
    delivered.push(...events);
  });
  await trace.upload("status", async () => ({ status: 200 }), { uploadId: freshId });
  await trace.flush();

  assert.deepEqual(delivered.map((event) => event.commandId), [freshId, freshId]);
  assert.equal(trace.diagnostics().retainedUpload, 0);
  assert.equal(trace.diagnostics().pending, 0);
  assert.ok(trace.diagnostics().droppedCount >= 2);
  assert.deepEqual(JSON.parse(storage.get("agent-hub-upload-trace-v1")), []);
});

test("cited history measurements survive reporting outage and reload without a normal-path cache write", async () => {
  const { trace, storage, frames } = fixture();
  const metadata = { historyCitationReferenceCount: 1, requestTraceId: "exact-history-read" };
  trace.bindReporter(async () => { throw new Error("trace endpoint unavailable"); });
  trace.record("ui-control", "history-retrieved", 0, "root-command",
    { ...metadata, citationReferenceCount: 1, citationSameTurnSourceCount: 0 });
  trace.afterPaint("ui-render", "history-terminal-paint", 10, "root-command", metadata,
    () => ({ outcome: "succeeded", metadata: { citationCount: 0, citationFallbackCount: 1 } }));
  frames.shift()(); frames.shift()();
  assert.deepEqual(JSON.parse(storage.get("agent-hub-upload-trace-v1")), []);
  await trace.flush();
  const restored = fixture(storage);
  const delivered = [];
  restored.trace.bindReporter(async ({ events }) => delivered.push(...clientPerformanceTraceSpans({ events })));
  await restored.trace.flush();
  assert.deepEqual(delivered.map(span => [span.metadata.action, span.outcome]), [
    ["history-retrieved", "succeeded"],
    ["history-terminal-paint", "started"],
    ["history-terminal-paint", "succeeded"],
  ]);
  assert.ok(delivered.every(span => span.commandId === "root-command" && span.metadata.requestTraceId === "exact-history-read"));
  assert.equal(delivered[0].metadata.citationSameTurnSourceCount, 0);
  assert.equal(delivered[2].metadata.citationFallbackCount, 1);
  assert.deepEqual(JSON.parse(storage.get("agent-hub-upload-trace-v1")), []);
});

test("known citation history retains explicit clears and omissions without retaining ordinary history", async () => {
  const { trace, storage } = fixture();
  const identity = { provider: "codex", citationItemId: "exact-final", threadId: "exact-thread",
    turnId: "exact-turn", terminalRevision: 3 };
  const observe = (requestTraceId, referenceCount, scope = identity) => {
    const metadata = { ...scope, requestTraceId,
      ...(referenceCount === undefined ? {} : { historyCitationReferenceCount: referenceCount, citationReferenceCount: referenceCount }) };
    trace.record("ui-control", "history-retrieved", 0, "root-command", metadata);
    trace.record("ui-render", "history-terminal-paint", 0, "root-command", { ...metadata, citationCount: 0 });
  };
  const earlierFinal = { ...identity, citationItemId: "previous-final" };
  const delivered = [];
  trace.bindReporter(async ({ events }) => delivered.push(...clientPerformanceTraceSpans({ events })));
  observe("earlier-success", 1, earlierFinal);
  await trace.flush();
  assert.equal(delivered.length, 2);
  trace.bindReporter(async () => { throw new Error("offline"); });
  observe("same-batch-positive", 1);
  observe("explicit-clear", 0);
  observe("thin-dto", undefined);
  observe("previously-reported-clear", 0, earlierFinal);
  observe("ordinary-uncited", 0, { ...identity, citationItemId: "other-final" });
  observe("new-revision-uncited", undefined, { ...identity, terminalRevision: 4 });
  assert.deepEqual(JSON.parse(storage.get("agent-hub-upload-trace-v1")), []);
  await trace.flush();
  const restored = fixture(storage);
  const replay = [];
  restored.trace.bindReporter(async ({ events }) => replay.push(...clientPerformanceTraceSpans({ events })));
  await restored.trace.flush();
  for (const action of ["history-retrieved", "history-terminal-paint"]) {
    assert.deepEqual(replay.filter(span => span.metadata.action === action)
      .map(span => [span.metadata.requestTraceId, span.metadata.historyCitationReferenceCount]),
    [["same-batch-positive", 1], ["explicit-clear", 0], ["thin-dto", undefined], ["previously-reported-clear", 0]]);
  }
});

test("after-paint observer cancels an obsolete display and read metadata remains content-free", async () => {
  const { trace, frames } = fixture();
  const events = [];
  trace.bindReporter(async (batch) => events.push(...batch.events));
  trace.afterPaint("ui-render", "read-marker-clear", 10, "original-read", {
    provider: "codex", threadId: "thread", turnId: "turn", terminalRevision: 2,
    streamId: "stream", documentId: "document", codeMarker: "hub291.read-marker.1",
    text: "PRIVATE", url: "PRIVATE", token: "PRIVATE",
  }, () => ({ outcome: "cancelled", metadata: { render: "superseded", tabReady: true, cardReady: true } }));
  frames.shift()(); frames.shift()();
  await trace.flush();
  const spans = clientPerformanceTraceSpans({ events });
  assert.equal(spans.at(-1).outcome, "cancelled");
  assert.equal(spans.at(-1).metadata.render, "superseded");
  assert.equal(spans.at(-1).metadata.threadId, "thread");
  assert.equal(spans.at(-1).metadata.terminalRevision, 2);
  assert.equal(spans.at(-1).metadata.codeMarker, "hub291.read-marker.1");
  assert.doesNotMatch(JSON.stringify(spans), /PRIVATE/u);
});

test("paint ownership guard preserves the existing observer protocol and error outcome", async () => {
  for (const mode of ["current", "superseded", "observer-error"]) {
    const { trace, frames } = fixture();
    const events = [];
    let observations = 0;
    trace.bindReporter(async (batch) => events.push(...batch.events));
    trace.afterPaint("ui-render", "read-marker-clear", 10, "original-read", {}, () => {
      observations += 1;
      if (mode === "observer-error") throw new Error("PRIVATE");
      return { outcome: "cancelled", metadata: { render: "pending", cardReady: true } };
    }, () => mode !== "superseded");
    frames.shift()(); frames.shift()();
    await trace.flush();
    const spans = clientPerformanceTraceSpans({ events });
    assert.equal(spans.at(-1).outcome, mode === "observer-error" ? "failed" : "cancelled");
    assert.equal(observations, mode === "superseded" ? 0 : 1);
    if (mode === "current") {
      assert.equal(spans.at(-1).metadata.render, "pending");
      assert.equal(spans.at(-1).metadata.cardReady, true);
    }
    if (mode === "observer-error") assert.equal(spans.at(-1).metadata.failureKind, "error");
    assert.doesNotMatch(JSON.stringify(spans), /PRIVATE/u);
  }
});

test("client trace batches are bounded and do not hold the measured result behind a stalled reporter", async () => {
  const { trace, advance } = fixture();
  let release;
  const batches = [];
  trace.bindReporter((batch) => {
    batches.push(batch);
    return new Promise((resolve) => { release = resolve; });
  });
  const result = trace.measure("ui-control", "snapshot", () => { advance(37); return 42; }, "command-1");
  assert.equal(result, 42);
  const flushing = trace.flush();
  for (let i = 0; i < 400; i += 1) trace.record("ui-render", "messages", i);
  assert.equal(trace.diagnostics().pending, 256);
  assert.equal(trace.diagnostics().droppedCount, 144);
  await trace.flush();
  assert.equal(batches.length, 1);
  assert.equal(batches[0].events.find((event) => event.outcome === "succeeded").monotonicDurationMs, 37);
  release();
  await flushing;
  trace.bindReporter(async (batch) => { batches.push(batch); });
  await trace.flush();
  assert.equal(batches[1].events.length, 32);
});

test("one client trace owner retains command identity, ACK timings and errors without serializing results", async () => {
  const { trace, advance } = fixture();
  const batches = [];
  trace.bindReporter(async (batch) => { batches.push(batch); });
  const secretResult = { snapshot: {}, history: { text: "private-history" }, text: "private-user-text", token: "secret" };
  const result = await trace.measure("ui-control", "send-message", async () => {
    advance(51);
    return trace.associate(secretResult, "original-command");
  }, "original-command");
  assert.equal(result, secretResult);
  assert.equal(trace.objectId(result.snapshot), "original-command");
  assert.equal(trace.objectId(result.history), "original-command");
  const failure = new Error("private-error-content");
  await assert.rejects(trace.measure("ui-control", "snapshot", async () => { throw failure; }), (error) => error === failure);
  trace.ack("original-command", { submittedAtMs: Date.now(), submittedMonotonicMs: 10 }, "succeeded");
  await trace.flush();
  const events = batches.flatMap((batch) => batch.events);
  const terminalEvents = events.filter((event) => event.outcome !== "started");
  assert.equal(terminalEvents[0].monotonicDurationMs, 51);
  assert.equal(terminalEvents[1].outcome, "failed");
  assert.equal(terminalEvents[2].commandId, "original-command");
  assert.equal(terminalEvents[2].stage, "client-ack");
  assert.equal(terminalEvents[2].timing.clientAckMonotonicMs, 61);
  assert.doesNotMatch(JSON.stringify(events), /private|secret/u);
});

test("document and selected-run observations retain only bounded content-free fields", () => {
  const now = Date.now();
  const [span] = clientPerformanceTraceSpans({ events: [{
    stage: "ui-snapshot", outcome: "succeeded", commandId: "client-current",
    observedAtMs: now, monotonicDurationMs: 0,
    metadata: {
      action: "selected-gate", decision: "applied", documentInstanceId: "document-1",
      clientAssetRevision: "hub283.client.1", serverReleaseId: "release-1",
      snapshotVersion: "snapshot-1", beforeRun: "active", afterRun: "missing",
      beforeProviderStart: "present", afterProviderStart: "missing", providerLink: "unknown",
      text: "Private message", invalidIdentifier: "Private id", url: "https://private.example",
    },
  }] }, { now });
  assert.equal(span.metadata.documentInstanceId, "document-1");
  assert.equal(span.metadata.clientAssetRevision, "hub283.client.1");
  assert.equal(span.metadata.beforeRun, "active");
  assert.equal(span.metadata.afterRun, "missing");
  assert.equal(span.metadata.afterProviderStart, "missing");
  assert.doesNotMatch(JSON.stringify(span), /Private|private\.example/u);
});

test("stalled client operations report started before completion and retain exact paired identity", async () => {
  const { trace, advance } = fixture();
  const events = [];
  trace.bindReporter(async (batch) => events.push(...batch.events));
  let release;
  const pending = trace.measure("ui-control", "snapshot", () => new Promise((resolve) => { release = resolve; }), "command-stalled");
  await trace.flush();
  assert.equal(events.length, 1);
  assert.equal(events[0].outcome, "started");
  assert.equal(trace.currentId(), "");
  advance(700);
  release({ secret: "private response" });
  assert.equal((await pending).secret, "private response");
  await trace.flush();
  assert.equal(events[1].monotonicDurationMs, 700);
  assert.equal(events[1].outcome, "succeeded");
  assert.equal(events[0].metadata.operationSpanId, events[1].metadata.operationSpanId);
  const converted = clientPerformanceTraceSpans({ events });
  assert.equal(converted[0].metadata.operationSpanId, converted[1].metadata.operationSpanId);
  assert.doesNotMatch(JSON.stringify(converted), /private response/u);
});

test("HTTP outcomes and cancellation describe observation without changing response or rejection", async () => {
  const { trace } = fixture();
  const events = [];
  trace.bindReporter(async (batch) => events.push(...batch.events));
  for (const status of [200, 304, 404, 503]) {
    const response = { status, body: "private response" };
    assert.equal(await trace.http("http-journal", async () => response, `http-${status}`), response);
  }
  const abort = Object.assign(new Error("private abort message"), { name: "AbortError" });
  await assert.rejects(trace.http("http-attachment", async () => { throw abort; }), (error) => error === abort);
  const timeout = Object.assign(new Error("private timeout"), { name: "TimeoutError" });
  assert.throws(() => trace.measure("ui-control", "snapshot", () => { throw timeout; }), (error) => error === timeout);
  await trace.flush();
  const terminal = events.filter((event) => event.outcome !== "started");
  assert.deepEqual(terminal.map((event) => event.outcome), ["succeeded", "succeeded", "failed", "failed", "cancelled", "failed"]);
  assert.deepEqual(terminal.slice(0, 4).map((event) => event.metadata.statusCode), [200, 304, 404, 503]);
  assert.equal(terminal[4].metadata.failureKind, "aborted");
  assert.equal(terminal[5].metadata.failureKind, "timeout");
  assert.equal(clientPerformanceTraceSpans({ events }).length, events.length);
  assert.doesNotMatch(JSON.stringify(events), /private/u);
});

test("a hidden surface cancels pending paint measurements and late frames cannot claim visibility", async () => {
  const { trace, frames, hide, advance } = fixture();
  const events = [];
  trace.bindReporter(async (batch) => events.push(...batch.events));
  trace.afterPaint("ui-render", "messages", 10, "paint-1");
  assert.equal(trace.diagnostics().paintPending, 1);
  advance(19);
  hide();
  for (const frame of frames) frame();
  await trace.flush();
  assert.equal(trace.diagnostics().paintPending, 0);
  assert.equal(events.length, 2);
  assert.equal(events[1].outcome, "cancelled");
  assert.equal(events[1].metadata.failureKind, "hidden");
  assert.equal(events[1].monotonicDurationMs, 19);
  assert.equal(events[0].metadata.operationSpanId, events[1].metadata.operationSpanId);
});

test("paint completion rechecks its owner and a throwing diagnostic guard fails closed", async () => {
  for (const mode of ["current", "superseded", "throws"]) {
    const { trace, frames } = fixture();
    const events = [];
    trace.bindReporter(async (batch) => events.push(...batch.events));
    let current = true;
    trace.afterPaint("ui-render", "history-terminal-paint", 10, "root-command",
      { historyCitationReferenceCount: 0 },
      () => ({ outcome: "succeeded", metadata: { textRendered: true, citationCount: 0 } }), () => {
      if (mode === "throws") throw new Error("private diagnostic error");
      return current;
    });
    frames.shift()();
    current = mode === "current";
    frames.shift()();
    await trace.flush();
    const converted = clientPerformanceTraceSpans({ events });
    assert.deepEqual(converted.map((event) => event.outcome), ["started", mode === "current" ? "succeeded" : "cancelled"]);
    assert.equal(converted[0].metadata.operationSpanId, converted[1].metadata.operationSpanId);
    assert.equal(converted[1].commandId, "root-command");
    if (mode === "current") {
      assert.equal(converted[1].metadata.historyCitationReferenceCount, 0);
      assert.equal(converted[1].metadata.citationCount, 0);
    } else assert.equal(converted[1].metadata.failureKind, "superseded");
    assert.equal(trace.diagnostics().paintPending, 0);
    assert.equal(JSON.stringify(converted).includes("private diagnostic error"), false);
  }
});

test("completed shipped keepalive reports release capacity for later diagnostic batches", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  try {
    const diagnostics = await openFixture(page);
    const received = [];
    await page.route("**/api/command-trace/client-events", async (route) => {
      received.push(...clientPerformanceTraceSpans(route.request().postDataJSON()));
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });
    await page.waitForFunction(() => {
      const trace = window.AgentHubCommandTrace;
      const state = trace.diagnostics();
      if (state.pending && !state.flushing) void trace.flush();
      return !state.pending && !state.flushing;
    });
    const result = await page.evaluate(async () => {
      const trace = window.AgentHubCommandTrace;
      const before = trace.diagnostics();
      for (let batch = 0; batch < 12; batch += 1) {
        for (let index = 0; index < 32; index += 1) {
          trace.record("ui-render", "keepalive-capacity", 0, "capacity-command", {
            streamId: "s".repeat(190), threadId: "t".repeat(190), turnId: "u".repeat(190),
          });
        }
        await trace.flush();
      }
      return { before, after: trace.diagnostics() };
    });
    assert.equal(result.after.failedBatches, result.before.failedBatches);
    assert.equal(result.after.droppedCount, result.before.droppedCount);
    assert.equal(received.filter((event) => event.metadata.action === "keepalive-capacity").length, 384);
    assert.deepEqual(diagnostics, []);
  } finally { await page.close(); await browser.close(); }
});

test("shipped UI measures navigation, message ACK, rendering and long main-thread work through one batch endpoint", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const batches = [];
    const legacyAcks = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/command-trace/client-events")) batches.push(request.postDataJSON());
      if (request.url().endsWith("/api/command-trace/client-ack")) legacyAcks.push(request);
    });
    const diagnostics = await openFixture(page);
    assert.equal(page.url(), "http://agent-hub.test/");
    assert.match(await page.title(), /Agent Hub/u);
    await page.locator("[data-view-button='dashboard']").click();
    await page.waitForFunction(() => document.documentElement.dataset.view === "dashboard");
    await page.locator("[data-view-button='chat']").click();
    await page.waitForFunction(() => document.documentElement.dataset.view === "chat");
    await page.evaluate(() => { window.__agentHubFixture.mode = "accept"; });
    await submit(page, { text: "PRIVATE-TRACE-CONTENT-MUST-NOT-LEAK" });
    await page.waitForFunction(() => window.__agentHubFixture.log.some((entry) => entry.action === "send-message"));
    await page.evaluate(() => new Promise((resolve) => {
      const observer = new PerformanceObserver(() => { observer.disconnect(); resolve(); });
      observer.observe({ type: "longtask" });
      setTimeout(() => { const end = performance.now() + 90; while (performance.now() < end) {} }, 0);
    }));
    await page.waitForFunction(() => {
      const state = window.AgentHubCommandTrace.diagnostics();
      return state.pending === 0 && !state.flushing && state.reportedCount > 0;
    });
    const events = batches.flatMap((batch) => batch.events);
    const send = (await bridgeCalls(page, "send-message"))[0];
    const commandId = send.params.clientUserMessageId;
    assert.equal(send.params.clientTraceId, commandId);
    assert.ok(events.some((event) => event.stage === "ui-navigation"));
    assert.ok(events.some((event) => event.stage === "ui-snapshot"));
    assert.ok(events.some((event) => event.stage === "ui-render" && event.metadata.action === "messages"));
    assert.ok(events.some((event) => event.stage === "ui-control" && event.commandId === commandId));
    assert.equal(events.filter((event) => event.stage === "client-ack" && event.commandId === commandId).length, 1);
    assert.ok(events.some((event) => event.stage === "ui-render" && event.metadata.action === "message-ack-projection" && event.commandId === commandId));
    assert.ok(events.some((event) => event.stage === "ui-long-task" && event.monotonicDurationMs >= 50));
    assert.equal(legacyAcks.length, 0);
    assert.ok(batches.every((batch) => batch.events.length <= 32));
    assert.equal(batches.flatMap((batch) => clientPerformanceTraceSpans(batch)).length, events.length);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE-TRACE-CONTENT|fixture-upload|Thread A/u);
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});

test("shipped queue cancellation and rejected message keep end-to-end handler evidence without payloads", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const batches = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/command-trace/client-events")) batches.push(request.postDataJSON());
    });
    const queued = snapshot();
    queued.deferredInputs = [{ id: "private-queue-id", provider: "codex", threadId: "thread-a",
      streamId: "stream-a", clientUserMessageId: "private-message-id", state: "queued",
      conflictKind: "task-running", clientProjectionIntent: "queue", text: "PRIVATE-QUEUED-TEXT",
      createdAt: "2026-09-10T00:00:00.000Z" }];
    const diagnostics = await openFixture(page, { fixtureSnapshot: queued });
    await page.evaluate(() => {
      const postMessage = window.__agentHubVscode.postMessage;
      window.__agentHubVscode.postMessage = (message) => {
        if (message.action === "deferred-input" && message.params.action === "cancel") {
          window.__agentHubFixture.snapshot.deferredInputs = [];
          window.__agentHubFixture.snapshot.version = "fixture-cancelled";
        }
        postMessage(message);
      };
    });
    await page.locator("[data-action='queue-remove']").click();
    await page.waitForFunction(() => !document.querySelector(".queue-item"));
    const cancel = (await bridgeCalls(page, "deferred-input"))[0];
    assert.equal(cancel.params.action, "cancel");
    const cancelTraceId = cancel.params.clientTraceId;
    await page.evaluate(() => { window.__agentHubFixture.mode = "hold-reject"; });
    await submit(page, { text: "PRIVATE-REJECTED-MESSAGE" });
    await page.waitForFunction(() => window.__agentHubFixture.heldSend);
    const send = (await bridgeCalls(page, "send-message"))[0];
    const messageId = send.params.clientUserMessageId;
    const drain = () => page.evaluate(async () => {
      for (let count = 0; count < 16 && window.AgentHubCommandTrace.diagnostics().pending; count += 1) {
        await window.AgentHubCommandTrace.flush();
      }
    });
    await drain();
    let events = batches.flatMap((batch) => batch.events);
    assert.ok(events.some((event) => event.commandId === messageId
      && event.stage === "ui-control" && event.outcome === "started"));
    assert.equal(events.some((event) => event.commandId === messageId
      && event.stage === "ui-control" && event.outcome !== "started"), false);
    await page.evaluate(() => window.__rejectHeldSend());
    await page.waitForFunction(() => !window.__agentHubFixture.heldSend
      && document.querySelector("[data-composer-input]")?.value === "PRIVATE-REJECTED-MESSAGE");
    await drain();
    events = batches.flatMap((batch) => batch.events);
    const handler = events.filter((event) => event.commandId === cancelTraceId
      && event.metadata?.action === "intent-handler");
    assert.deepEqual(handler.map((event) => event.outcome), ["started", "succeeded"]);
    assert.equal(handler[0].metadata.operationSpanId, handler[1].metadata.operationSpanId);
    assert.equal(events.filter((event) => event.commandId === messageId
      && event.stage === "client-ack" && event.outcome === "failed").length, 1);
    assert.ok(events.some((event) => event.commandId === messageId
      && event.stage === "ui-control" && event.outcome === "failed"));
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE-|private-queue-id|private-message-id/u);
    assert.deepEqual(diagnostics, []);
    if (process.env.AGENT_HUB_TRACE_QA_SCREENSHOT) await page.screenshot({
      path: process.env.AGENT_HUB_TRACE_QA_SCREENSHOT, fullPage: true,
    });
  } finally { await browser.close(); }
});
