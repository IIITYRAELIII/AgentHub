import test from "node:test";
import assert from "node:assert/strict";
import { clientPerformanceTraceSpans } from "../../src/application/client-performance-trace.mjs";
import { createRuntimePerformanceSampler } from "../../src/application/runtime-performance-sampler.mjs";

test("client trace keeps bounded timings and discards content and arbitrary metadata", () => {
  const event = { commandId: "ui-1", stage: "ui-render", outcome: "succeeded", observedAtMs: 1000,
    monotonicDurationMs: 72, metadata: { action: "messages", surface: "web", count: 10,
      text: "private message", url: "https://secret", error: "secret", view: "invalid space" } };
  const [span] = clientPerformanceTraceSpans({ events: [event] }, { now: 1010 });
  assert.equal(span.monotonicDurationMs, 72);
  assert.deepEqual(span.metadata, { action: "messages", surface: "web", count: 10 });
  for (const changes of [{ stage: "terminal-commit" }, { commandId: "bad id" },
    { observedAtMs: 99999999 }, { monotonicDurationMs: -1 }]) {
    assert.throws(() => clientPerformanceTraceSpans({ events: [{ ...event, ...changes }] }, { now: 1010 }));
  }
  assert.throws(() => clientPerformanceTraceSpans({ events: Array(33).fill(event) }));
});

test("terminal history diagnostics retain only bounded exact identity, never content", () => {
  const event = { commandId: "original-client-id", stage: "ui-render", outcome: "succeeded",
    observedAtMs: 1000, monotonicDurationMs: 12, metadata: { action: "history-terminal-paint",
      streamId: "stream-a", provider: "codex", threadId: "thread-new", turnId: "turn-1",
      terminalRevision: 1, text: "private", url: "https://private", error: "secret" } };
  assert.deepEqual(clientPerformanceTraceSpans({ events: [event] }, { now: 1000 })[0].metadata,
    { action: "history-terminal-paint", streamId: "stream-a", provider: "codex",
      threadId: "thread-new", turnId: "turn-1", terminalRevision: 1 });
  event.metadata = { threadId: "x".repeat(201), streamId: "secret path/", turnId: "private text",
    provider: "unknown", terminalRevision: Infinity };
  assert.deepEqual(clientPerformanceTraceSpans({ events: [event] }, { now: 1000 })[0].metadata, {});
});

test("client ACK shares existing monotonic measurement conversion", () => {
  const [span] = clientPerformanceTraceSpans({ events: [{ commandId: "ack-1", stage: "client-ack",
    outcome: "succeeded", surface: "vscode-webview", timing: { submittedAtMs: 1000,
      submittedMonotonicMs: 20, clientAckAtMs: 1300, clientAckMonotonicMs: 320 } }] }, { now: 1301 });
  assert.equal(span.stage, "client-ack"); assert.equal(span.monotonicDurationMs, 300);
});

test("read diagnostics retain bounded document-selection facts without accepting content or authority", () => {
  const metadata = { action: "read-marker-view", documentId: "read-document", documentInstanceId: "client-document",
    selectedTaskId: "stream-b", selectedProvider: "codex", selectedThreadId: "thread-b", paneTaskId: "stream-b",
    snapshotVersion: "snapshot-1", visibilityState: "visible", documentFocus: "unfocused" };
  const event = { commandId: "read-1", stage: "ui-render", outcome: "succeeded",
    observedAtMs: 1000, monotonicDurationMs: 12, metadata: {
      ...metadata, text: "private", selectedTitle: "private", href: "https://private", cursorAuthority: true,
    } };
  assert.deepEqual(clientPerformanceTraceSpans({ events: [event] }, { now: 1000 })[0].metadata, metadata);
  event.metadata = { action: "read-marker-view", selectedTaskId: "private path/", selectedThreadId: "x".repeat(201),
    selectedProvider: "foreign", paneTaskId: "private text", visibilityState: "invented", documentFocus: "true" };
  assert.deepEqual(clientPerformanceTraceSpans({ events: [event] }, { now: 1000 })[0].metadata,
    { action: "read-marker-view" });
  event.metadata = { action: "messages", selectedTaskId: "stream-b", selectedProvider: "codex",
    selectedThreadId: "thread-b", paneTaskId: "stream-b", visibilityState: "visible", documentFocus: "focused" };
  assert.deepEqual(clientPerformanceTraceSpans({ events: [event] }, { now: 1000 })[0].metadata, { action: "messages" });
});

test("client pairing and cancellation accept only bounded diagnostic identity, time and failure class", () => {
  const event = { commandId: "command-1", stage: "ui-control", outcome: "cancelled",
    observedAtMs: 2000, monotonicDurationMs: 1000, metadata: {
      operationSpanId: "operation-1", startedAtMs: 1000, failureKind: "aborted", statusCode: 503,
    } };
  assert.deepEqual(clientPerformanceTraceSpans({ events: [event] }, { now: 2000 })[0].metadata, event.metadata);
  event.metadata = { operationSpanId: "private invalid identity", startedAtMs: 2001,
    failureKind: "private failure", statusCode: 999, body: "private" };
  assert.deepEqual(clientPerformanceTraceSpans({ events: [event] }, { now: 2000 })[0].metadata, {});
  event.observedAtMs = 62_000;
  event.metadata = { startedAtMs: 61_000 };
  assert.equal(clientPerformanceTraceSpans({ events: [event] }, { now: 2000 })[0].metadata.startedAtMs, 61_000);
  event.observedAtMs = 62_001;
  assert.throws(() => clientPerformanceTraceSpans({ events: [event] }, { now: 2000 }), /timing/u);
});

test("runtime sampler reuses bounded numeric health counters and stops its timer", () => {
  const events = []; let callback; let cleared = false;
  const sampler = createRuntimePerformanceSampler({ instanceId: "instance-1",
    trace: { recordBestEffort: (span) => events.push(span), backpressureStats: () => ({ droppedSpans: 3 }) },
    readHealth: () => ({ diagnostics: { process: { rssBytes: 99, eventLoopDelayMaxMs: 80 },
      store: { pending: 2, error: "private", path: "secret" } } }),
    setIntervalImpl: (fn) => { callback = fn; return { unref() {} }; }, clearIntervalImpl: () => { cleared = true; } });
  sampler.start(); callback(); sampler.stop();
  assert.equal(cleared, true); assert.equal(events.length, 1);
  assert.equal(events[0].metadata.metrics["trace.droppedSpans"], 3);
  assert.equal(events[0].metadata.metrics["store.error"], undefined);
  assert.equal(events[0].metadata.metrics["process.eventLoopDelayMaxMs"], 80);
});
