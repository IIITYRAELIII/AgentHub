import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import { launchBrowser, openFixture, submit, bridgeCalls, snapshot } from "./composer-production.fixture.mjs";
import { clientPerformanceTraceSpans } from "../../src/application/client-performance-trace.mjs";

const source = await readFile(new URL("../../assets/web-app/command-trace.js", import.meta.url), "utf8");

function fixture(storage = new Map()) {
  let clock = 10;
  let wallClock = Date.now();
  let sequence = 0;
  const frames = [];
  const timers = [];
  const listeners = new Map();
  const window = {
    performance: { now: () => clock }, crypto: { randomUUID: () => `trace-${++sequence}` },
    document: { hidden: false, documentElement: { dataset: { view: "chat" } },
      addEventListener: (name, callback) => listeners.set(name, callback) },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    requestAnimationFrame: (fn) => frames.push(fn), queueMicrotask, addEventListener() {},
  };
  const FixtureDate = class extends Date { static now() { return wallClock; } };
  vm.runInNewContext(source, { window, Date: FixtureDate });
  return { trace: window.AgentHubCommandTrace, storage, advance: (ms) => { clock += ms; }, frames, timers,
    advanceWall: (ms) => { wallClock += ms; clock += ms; }, wallNow: () => wallClock,
    hide: () => { window.document.hidden = true; listeners.get("visibilitychange")?.(); } };
}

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
    trace.afterPaint("ui-render", "history-terminal-paint", 10, "root-command", {}, null, () => {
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
    if (mode !== "current") assert.equal(converted[1].metadata.failureKind, "superseded");
    assert.equal(trace.diagnostics().paintPending, 0);
    assert.equal(JSON.stringify(converted).includes("private diagnostic error"), false);
  }
});

test("paint terminal context stays fresh on hidden, superseded and failed paths without claiming paint", async () => {
  for (const mode of ["hidden", "already-hidden", "superseded", "observer-error", "context-error", "current"]) {
    const { trace, frames, hide } = fixture();
    const events = [];
    let observations = 0;
    let unavailable = false;
    let context = { view: "chat", visibilityState: "visible", selectedTaskId: "stream-b", selectedThreadId: "thread-b",
      paneTaskId: "stream-b", snapshotVersion: "before", documentFocus: "focused" };
    trace.bindReporter(async batch => events.push(...batch.events));
    if (mode === "already-hidden") { context.visibilityState = "hidden"; hide(); }
    trace.afterPaint("ui-render", "read-marker-clear", 10, "original-read", {
      provider: "codex", threadId: "thread-b", turnId: "final-1", terminalRevision: 1,
    }, () => {
      observations += 1;
      if (mode === "observer-error") throw new Error("PRIVATE observer failure");
      return { metadata: { render: "cleared" } };
    }, () => mode !== "superseded", () => {
      if (unavailable) throw new Error("PRIVATE context failure");
      return { ...context };
    });
    if (mode !== "already-hidden") {
      context = { view: "dashboard", visibilityState: mode === "hidden" ? "hidden" : "visible", selectedTaskId: "stream-a",
        selectedThreadId: "thread-a", paneTaskId: "stream-a", snapshotVersion: "after", documentFocus: "unfocused" };
      if (mode === "hidden") hide();
      else {
        unavailable = mode === "context-error";
        frames.shift()(); frames.shift()();
      }
    }
    await trace.flush();
    const [started, terminal] = clientPerformanceTraceSpans({ events });
    assert.equal(events.length, 2);
    assert.equal(started.metadata.contextPhase, "initial");
    assert.equal(started.metadata.selectedThreadId, "thread-b");
    assert.equal(terminal.commandId, "original-read");
    assert.equal(terminal.metadata.operationSpanId, started.metadata.operationSpanId);
    assert.equal(terminal.metadata.turnId, "final-1");
    assert.equal(terminal.metadata.contextPhase, unavailable ? "unavailable" : "terminal");
    assert.equal(terminal.metadata.view, unavailable ? undefined : mode === "already-hidden" ? "chat" : "dashboard");
    assert.equal(terminal.metadata.selectedThreadId, unavailable ? undefined : mode === "already-hidden" ? "thread-b" : "thread-a");
    assert.equal(terminal.metadata.snapshotVersion, unavailable ? undefined : mode === "already-hidden" ? "before" : "after");
    if (unavailable) for (const key of Object.keys(context)) assert.equal(terminal.metadata[key], undefined);
    if (["hidden", "already-hidden"].includes(mode)) assert.equal(terminal.metadata.visibilityState, "hidden");
    if (["hidden", "already-hidden", "superseded"].includes(mode)) {
      assert.equal(terminal.outcome, "cancelled");
      assert.equal(terminal.metadata.failureKind, mode === "superseded" ? "superseded" : "hidden");
      assert.equal(terminal.metadata.render, undefined);
      assert.equal(observations, 0);
    } else if (mode === "observer-error") {
      assert.equal(terminal.outcome, "failed");
      assert.equal(terminal.metadata.failureKind, "error");
      assert.equal(terminal.metadata.render, undefined);
      assert.equal(observations, 1);
    } else {
      assert.equal(terminal.outcome, "succeeded");
      assert.equal(terminal.metadata.render, "cleared");
    }
    assert.equal(trace.diagnostics().paintPending, 0);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE/u);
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

test('reviewer unavailable initial and terminal context does not inherit implicit initial view', async () => {
  const { trace, hide } = fixture();
  const events = [];
  let observations = 0;
  trace.bindReporter(async batch => events.push(...batch.events));
  trace.afterPaint('ui-render', 'read-marker-clear', 10, 'exact-original',
    { provider: 'codex', threadId: 'thread-b', turnId: 'final-1', terminalRevision: 1 },
    () => { observations++; return { metadata: { render: 'cleared' } }; },
    null,
    () => { throw new Error('PRIVATE unavailable context'); });
  hide();
  await trace.flush();
  const [started, terminal] = clientPerformanceTraceSpans({events});
  console.log('REVIEWER_CONTEXT', JSON.stringify({events, started, terminal}));
  assert.equal(terminal.outcome, 'cancelled');
  assert.equal(terminal.metadata.failureKind, 'hidden');
  assert.equal(terminal.metadata.contextPhase, 'unavailable');
  assert.equal(terminal.commandId, 'exact-original');
  assert.equal(terminal.metadata.turnId, 'final-1');
  assert.equal(terminal.metadata.operationSpanId, started.metadata.operationSpanId);
  assert.equal(observations, 0);
  assert.equal(terminal.metadata.render, undefined);
  assert.equal(terminal.metadata.view, undefined,
    'Unavailable terminal context must not inherit the implicit view captured by begin');
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/u);
});
