import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import zlib from "node:zlib";
import { CommandTraceService } from "../../../src/application/command-trace-service.mjs";
import { DeferredInputController } from "../../../src/application/deferred-input-controller.mjs";
import { createDesktopMessageController } from "../../../src/interfaces/desktop/desktop-message-controller.mjs";
import { MessageReceiptRegistry } from "../../../src/infrastructure/persistence/message-receipts.mjs";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import test from "node:test";
import vm from "node:vm";
import { setTimeout as delay } from "node:timers/promises";
import { createHttpReadTiming } from "../../../src/interfaces/web/http-read-timing.mjs";
import { MiniAppServer, createJsonResponder } from "../../../src/interfaces/web/mini-app-server.mjs";
import { createLocalWebviewSession } from "../../../src/interfaces/web/local-webview-session.mjs";
import { createDesktopControlRouter } from "../../../src/interfaces/desktop/desktop-control-router.mjs";
import { DesktopTaskBoardController } from "../../../src/interfaces/desktop/desktop-task-board-controller.mjs";
import { TaskBoardService } from "../../../src/application/task-board-service.mjs";
import { TaskBoardStore } from "../../../src/infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { CommandTraceWorkerStore } from "../../../src/infrastructure/persistence/command-trace-worker-store.mjs";

test("trusted-device board move sends the compact board, keeps the exact receipt and persists phase timings", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-board-move-http-"));
  const databaseFile = path.join(directory, "board.sqlite");
  const traceFile = path.join(directory, "trace.sqlite");
  const catalog = new WorkspaceCatalogStore({ databaseFile });
  const store = new TaskBoardStore({ databaseFile });
  const traceStore = new CommandTraceWorkerStore({ databaseFile: traceFile });
  const trace = new CommandTraceService({ store: traceStore });
  await catalog.load();
  await traceStore.initialize();
  for (const id of ["left", "right"]) catalog.createWorkspace({ id, name: id });
  const description = "Private fixture description must stay on the card. ".repeat(1_000).trim();
  const add = (title, workspaceId) => store.create({
    text: `${title}\n${description}`, bucket: "workspace", workspaceId, triageStatus: "disabled",
  });
  const task = add("Moved Task", "left");
  const neighbor = add("Left neighbor", "left");
  const target = add("Right neighbor", "right");
  const events = [];
  const board = new TaskBoardService({ store, workspaceCatalog: catalog, recordEvent: event => events.push(event) });
  const controller = new DesktopTaskBoardController({ taskBoard: board, taskLauncher: {},
    snapshot: () => assert.fail("board response must not read the full app snapshot") });
  const router = createDesktopControlRouter({ mutationActions: ["board-task-move"], commandTrace: trace,
    receiptFile: path.join(directory, "receipts.sqlite"), handlers: {
      "board-task-move": (params, context) => {
        assert.equal(context.source, "trusted-device");
        return controller.move(params, context);
      },
      "board-task-read": (...args) => controller.read(...args),
    } });
  const token = "z".repeat(43);
  const server = new MiniAppServer({ host: "127.0.0.1", port: 0,
    journalDatabase: { subscribe: () => () => {} }, controlHandler: router.handleDesktopControl,
    recordCommandTrace: span => trace.recordBestEffort(span),
    deviceStore: { async resolveSession(candidate) {
      assert.equal(candidate, token);
      return { id: "fixture-owner", deviceId: "fixture-device" };
    } },
  });
  t.after(async () => {
    await server.close();
    await router.close();
    await traceStore.close();
    store.close();
    catalog.close();
    await rm(directory, { recursive: true, force: true });
  });
  const { url } = await server.start();
  const post = (action, commandId, wire, params) => fetch(new URL("api/control?controlTrace=" + wire, url), {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10",
      cookie: "agent_hub_device=" + token },
    body: JSON.stringify({ action, commandId, clientHttpRequestId: wire, params: { ...params, clientTraceId: commandId } }),
  });
  const move = (id, wire, workspaceId, beforeId) => post("board-task-move", id, wire, {
    id: task.id, workspaceId, bucket: "workspace", beforeId, responseView: "task-board",
  });
  const first = await move("reorder", "reorder-first", "left", neighbor.id);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("server-timing"), 'hub-control;desc="reorder-first"');
  const initial = await first.json();
  assert.deepEqual(initial.result.boardTasks.filter(card => card.workspaceId === "left").map(card => card.id),
    [task.id, neighbor.id]);
  assert.ok(initial.result.boardTasks.every(card => card.presentationDeferred && !Object.hasOwn(card, "description")));
  const moved = await move("transfer", "transfer-first", "right", target.id);
  assert.equal(moved.status, 200);
  const result = await moved.json();
  assert.equal(result.receiptId, "transfer");
  assert.deepEqual(result.result.boardTasks.filter(card => card.workspaceId === "right").map(card => card.id),
    [task.id, target.id]);
  // The first HTTP response was not acknowledged. A second attempt can use a
  // different wire ID but must read the same receipt and leave placement alone.
  const replay = await move("transfer", "transfer-retry", "right", target.id);
  assert.deepEqual(await replay.json(), result);
  assert.equal(events.filter(event => event.type === "task.moved").length, 2);
  const rejected = await move("rejected", "rejected-first", "missing", target.id);
  assert.equal(rejected.status, 400);
  await rejected.json();
  const detail = await post("board-task-read", "detail", "detail-first", { id: task.id });
  assert.ok((await detail.json()).result.task.description === `Moved Task\n${description}`,
    "addressed read returns the complete description");
  assert.equal(board.card(task.id).workspaceId, "right");

  await traceStore.close();
  const reopened = new CommandTraceWorkerStore({ databaseFile: traceFile });
  try {
    const spans = await reopened.readCommandTimeline("transfer");
    const done = spans.filter(span => span.outcome === "succeeded");
    for (const stage of ["desktop-mutation-queue", "task-board-move-sqlite", "task-board-move-projection",
      "desktop-receipt-return", "http-json-encode", "http-response-write", "http-control"]) {
      assert.ok(done.some(span => span.stage === stage), stage);
    }
    assert.equal(done.filter(span => span.stage === "task-board-move-sqlite").length, 1);
    assert.equal(done.find(span => span.stage === "task-board-move-sqlite").metadata.attempts, 1);
    assert.deepEqual(done.filter(span => span.stage === "http-response-write").map(span => span.metadata.wireRequestId),
      ["transfer-first", "transfer-retry"]);
    assert.ok(done.find(span => span.stage === "http-response-write").metadata.jsonBytes < description.length);
    assert.ok((await reopened.readCommandTimeline("rejected")).some(
      span => span.stage === "http-control" && span.outcome === "failed"));
    assert.doesNotMatch(JSON.stringify(spans), /Private fixture description/u);
  } finally { await reopened.close(); }
});

test("read diagnostics keep original identity, errors, sync CPU and aborted outcome without request content", async () => {
  const response = Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: false, setHeader() {} });
  const spans = []; let now = 0, cpu = 0;
  const timing = createHttpReadTiming({ commandId: "original-1", route: "snapshot", response, record: x => spans.push(x),
    now: () => now, clock: () => 1000 + now, cpu: () => ({ user: cpu, system: 0 }), loop: () => ({ active: now, idle: 0 }) });
  const answer = timing.sync("http-json-encode", () => { now += 20; cpu += 14000; return "body"; });
  assert.equal(answer, "body");
  await assert.rejects(timing.measure("http-snapshot-read", async () => { now += 10; throw new Error("private body"); }));
  const repair = timing.sqliteMutation("history-terminal-identity-repair-sqlite");
  now += 59;
  repair({ queueWaitMs: 15, executionMs: 44, persistenceMs: 12, contentionWaitMs: 32,
    attempts: 3, outcome: "error", error: "private repair failure" });
  const workerRead = timing.worker("history-missing-turn-candidates-worker");
  now += 10;
  workerRead({ startedAtMs: 1092, finishedAtMs: 1098, outcome: "succeeded", error: "private worker data" });
  response.emit("close"); response.emit("finish");
  assert.ok(spans.every(x => x.commandId === "original-1"));
  const encode = spans.find(x => x.stage === "http-json-encode" && x.outcome === "succeeded");
  assert.equal(encode.monotonicDurationMs, 20);
  assert.equal(encode.metadata.threadCpuWindowMs, 14);
  assert.equal(encode.metadata.synchronous, true);
  const sqlite = spans.find(x => x.stage === "history-terminal-identity-repair-sqlite");
  assert.equal(sqlite.outcome, "failed");
  assert.equal(sqlite.monotonicDurationMs, 59);
  assert.equal(sqlite.metadata.startedAtMs, 1030);
  assert.equal(sqlite.observedAtMs, 1089);
  assert.deepEqual(sqlite.metadata, { route: "snapshot", operationSpanId: encode.metadata.operationSpanId,
    startedAtMs: 1030, queueWaitMs: 15, executionMs: 44, persistenceMs: 12, contentionWaitMs: 32, attempts: 3 });
  const worker = spans.find(x => x.stage === "history-missing-turn-candidates-worker");
  assert.equal(worker.outcome, "succeeded");
  assert.equal(worker.monotonicDurationMs, 9);
  assert.deepEqual(worker.metadata, { route: "snapshot", operationSpanId: encode.metadata.operationSpanId,
    startedAtMs: 1089, queueWaitMs: 3, executionMs: 6 });
  assert.equal(spans.at(-1).metadata.failureKind, "aborted");
  assert.equal(spans.filter(x => x.stage === "http-read" && x.outcome !== "started").length, 1);
  assert.doesNotMatch(JSON.stringify(spans), /private body/u);
  assert.doesNotMatch(JSON.stringify(spans), /private repair failure/u);
  assert.doesNotMatch(JSON.stringify(spans), /private worker data/u);
  assert.equal(createHttpReadTiming({ commandId: "secret invalid id", route: "snapshot" }), null);
});

test("actual HTTP snapshot/health/static boundaries share the requested trace ID without changing payloads", async () => {
  const spans = [], contexts = [], secret = "test".repeat(11);
  const server = new MiniAppServer({ host: "127.0.0.1", port: 0, localAccessSecret: secret,
    journalDatabase: { subscribe: () => () => {} }, recordCommandTrace: span => spans.push(span),
    controlHandler: async ({ context }) => { contexts.push(context); return { version: "same", tasks: [] }; } });
  try {
    const address = await server.start();
    const headers = { Authorization: `webview ${createLocalWebviewSession(secret).token}` };
    const response = await fetch(`${address.url}api/snapshot?clientTraceId=snapshot-original&clientHttpRequestId=wire-snapshot`, { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { version: "same", tasks: [] });
    assert.equal(response.headers.get("x-agent-hub-trace-id"), "snapshot-original");
    assert.equal(response.headers.get("server-timing"), 'hub-snapshot;desc="wire-snapshot"');
    assert.equal(contexts[0].commandId, "snapshot-original");
    for (const [uri, id] of [["health", "health-original"], ["messages/read-marker.js", "asset-original"]]) {
      const result = await fetch(`${address.url}${uri}?clientTraceId=${id}`);
      assert.equal(result.status, 200);
      await result.arrayBuffer();
      assert.equal(result.headers.get("x-agent-hub-trace-id"), id);
    }
    for (const id of ["snapshot-original", "health-original", "asset-original"]) {
      assert.ok(spans.some(x => x.commandId === id && x.stage === "http-read" && x.outcome === "succeeded"));
    }
    assert.ok(spans.some(x => x.stage === "http-json-encode" && x.metadata.synchronous));
    assert.ok(spans.some(x => x.stage === "http-asset-read" && !x.metadata.synchronous));
    const before = spans.length;
    await (await fetch(`${address.url}health`)).json();
    assert.equal(spans.length, before);
  } finally { await server.close(); }
});

test("authenticated control names body, snapshot build and actual HTTP delivery by the original ID", async () => {
  const secret = "fixture".repeat(9);
  const spans = [];
  const record = span => spans.push(span);
  const snapshot = { version: "fixture", snapshotTiming: {
    totalMs: 21, taskProjectionMs: 13.5, telemetryMs: 3, revisionAfterMs: Infinity,
    selectedProjection: null, privateData: "fixture-hidden",
  } };
  const router = createDesktopControlRouter({
    handlers: {
      snapshot: async () => snapshot,
      "runtime-health": async () => { throw Object.assign(new Error("private diagnostic"), { statusCode: 409 }); },
      "open-task": async (_params, context) => context.historyTiming.measure("open-task-selection", () => ({ selected: true })),
      "open-turn": async (_params, context) => context.historyTiming.measure("open-turn-selection", () => ({ selected: true })),
      "send-message": async () => ({ accepted: true }),
    },
    commandTrace: { recordBestEffort: record }, mutationActions: ["send-message"],
  });
  const server = new MiniAppServer({
    port: 0, localAccessSecret: secret, journalDatabase: { subscribe: () => () => {} },
    recordCommandTrace: record, controlHandler: router.handleDesktopControl,
  });
  try {
    const address = await server.start();
    for (const [action, traceId, status] of [
      ["snapshot", "fixture-snapshot", 200],
      ["open-turn", "fixture-turn", 200],
      ["open-task", "fixture-task", 200],
      ["runtime-health", "fixture-health", 409],
      ["send-message", "fixture-send", 200],
    ]) {
      const body = JSON.stringify({
        commandId: traceId, action, params: { clientTraceId: traceId, text: "private body" },
        ...(action === "runtime-health" ? { clientHttpRequestId: "invalid wire token" } : {}),
      });
      const response = await fetch(address.url + "api/control", {
        method: "POST", headers: { "Content-Type": "application/json",
          Authorization: `webview ${createLocalWebviewSession(secret).token}` }, body,
      });
      assert.equal(response.status, status);
      assert.equal(response.headers.get("x-agent-hub-trace-id"), traceId);
      assert.equal(response.headers.get("server-timing"), `hub-control;desc="${traceId}"`);
      const payload = await response.json();
      if (status === 200) assert.equal(payload.receiptId, traceId);
      const rows = spans.filter(row => row.commandId === traceId);
      const end = rows.find(row => row.stage === "http-control" && row.outcome !== "started");
      assert.equal(end.metadata.requestBytes, Buffer.byteLength(body, "utf8"));
      assert.equal(end.metadata.statusCode, status);
      for (const key of ["routeDispatchMs", "authorizationMs", "bodyReadMs", "bodyParseMs"]) {
        assert.ok(Number.isFinite(end.metadata[key]) && end.metadata[key] >= 0, key);
      }
      assert.ok(rows.some(row => row.stage === "http-response-write" && row.outcome === end.outcome));
    }
    assert.ok(spans.some(row => row.commandId === "fixture-turn" && row.stage === "open-turn-selection" && row.outcome === "succeeded"));
    const build = spans.find(row => row.stage === "snapshot-build");
    assert.equal(build.commandId, "fixture-snapshot");
    assert.equal(build.monotonicDurationMs, 21);
    assert.equal(build.metadata.taskProjectionMs, 13.5);
    assert.equal(Object.hasOwn(build.metadata, "revisionAfterMs"), false);
    assert.doesNotMatch(JSON.stringify(spans), /private body|private diagnostic|fixture-hidden/u);
  } finally { await server.close(); }
});

test("GET and POST snapshots both retain time in trusted-device authorization", async () => {
  const spans = [];
  const authorizations = new Map();
  const answer = { version: "trusted-fixture", tasks: [] };
  const server = new MiniAppServer({
    port: 0, journalDatabase: { subscribe: () => () => {} },
    recordCommandTrace: span => spans.push(span),
    deviceStore: { async resolveSession(token) {
      const started = performance.now();
      await delay(90);
      authorizations.set(token, performance.now() - started);
      return { id: "fixture-account", deviceId: "fixture-device" };
    } },
    controlHandler: async ({ action, context }) => {
      assert.equal(action, "snapshot");
      assert.equal(context.source, "trusted-device");
      assert.ok(authorizations.has(context.commandId));
      return answer;
    },
  });
  try {
    const { url } = await server.start();
    for (const method of ["GET", "POST"]) {
      const id = "trusted-snapshot-" + method.toLowerCase();
      const post = method === "POST";
      const resource = post ? "api/control" : `api/snapshot?clientTraceId=${id}&clientHttpRequestId=wire-get`;
      const response = await fetch(url + resource, {
        method, headers: { Authorization: "device " + id, "Content-Type": "application/json" },
        ...(post ? { body: JSON.stringify({ action: "snapshot", params: { clientTraceId: id }, commandId: id }) } : {}),
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-agent-hub-trace-id"), id);
      assert.equal(response.headers.get("server-timing"), post ? `hub-control;desc="${id}"` : 'hub-snapshot;desc="wire-get"');
      const payload = await response.json();
      assert.deepEqual(post ? payload.result : payload, answer);
      const stage = post ? "http-control" : "http-read";
      const [start, finish] = spans.filter(row => row.commandId === id && row.stage === stage);
      assert.equal(finish.outcome, "succeeded");
      assert.equal(start.observedAtMs, finish.metadata.startedAtMs);
      assert.ok(finish.metadata.authorizationMs >= authorizations.get(id) - 2);
      assert.ok(Number.isFinite(finish.metadata.routeDispatchMs) && finish.metadata.routeDispatchMs >= 0);
      assert.ok(finish.monotonicDurationMs >= finish.metadata.authorizationMs);
      assert.equal(spans.filter(row => row.commandId === id && row.stage === "http-response-write"
        && row.outcome === "succeeded").length, 1);
    }
  } finally { await server.close(); }
});

test("a response closed before authenticated timing attaches records one abort", () => {
  const rows = [];
  const response = Object.assign(new EventEmitter(), { destroyed: true, statusCode: 200, writableFinished: false,
    setHeader() { assert.fail("closed responses must not get another header"); },
  });
  const timing = createHttpReadTiming({ commandId: "late-abort", route: "snapshot", response, record: row => rows.push(row) });
  timing.responseBody({ responseBytes: 8 });
  response.emit("finish");
  assert.deepEqual(rows.map(row => [row.stage, row.outcome]), [["http-read", "started"], ["http-read", "failed"]]);
  assert.equal(rows[1].metadata.failureKind, "aborted");
  assert.equal(rows[1].metadata.observedAfterClose, true);
});

test("compression timing preserves async fallback and exactly one terminal record", () => {
  const spans = [];
  const response = Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: false,
    headers: {}, setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return this.headers[k]; },
    writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers); },
    end(body) { this.body = body; this.writableFinished = true; this.emit("finish"); }, destroy() {} });
  const timing = createHttpReadTiming({ commandId: "gzip-1", route: "snapshot", response, record: x => spans.push(x) });
  let callback;
  const json = createJsonResponder({ compress: (_body, _options, done) => { callback = done; } });
  json(response, 200, { text: "large".repeat(10000) }, "GET", { acceptEncoding: "gzip", timing });
  assert.equal(response.body, undefined);
  callback(new Error("private compressor error")); callback(null, Buffer.from("duplicate"));
  assert.equal(JSON.parse(response.body.toString()).text.length, 50000);
  assert.equal(response.headers["Content-Encoding"], undefined);
  assert.equal(spans.filter(x => x.stage === "http-json-compress" && x.outcome === "failed").length, 1);
  assert.doesNotMatch(JSON.stringify(spans), /private compressor error/u);
});

test("small cold history can write while the gzip worker is occupied", () => {
  const pending = [];
  const json = createJsonResponder({ compress: (body, _options, done) => pending.push({ body, done }) });
  const target = () => ({
    headers: {},
    getHeader(key) { return this.headers[key]; },
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    end(body) { this.body = body; this.writableEnded = true; },
    destroy() {},
  });
  const body = { text: "x".repeat(32 * 1_024) };
  const background = target();
  const cold = target();
  const acceptsGzip = { acceptEncoding: "gzip" };
  json(background, 200, body, "POST", acceptsGzip);
  json(cold, 200, body, "POST", { ...acceptsGzip, coldHistory: true });
  assert.deepEqual(JSON.parse(cold.body), body);
  assert.equal(cold.headers["Content-Encoding"], undefined);
  assert.equal(background.body, undefined);
  assert.equal(pending.length, 1);
  const gzipOnly = { coldHistory: true, acceptEncoding: "gzip, identity;q=0" };
  const short = { text: "short answer" };
  const shortHeld = target();
  json(shortHeld, 200, short, "POST", gzipOnly);
  assert.equal(shortHeld.body, undefined);
  assert.equal(pending.length, 2);
  const overCapacity = target();
  json(overCapacity, 200, short, "POST", gzipOnly);
  assert.equal(overCapacity.statusCode, 503);
  assert.equal(overCapacity.body.length, 0);
  assert.equal(pending.length, 2);
  pending.pop().done(new Error("controlled required gzip failure"));
  assert.equal(shortHeld.statusCode, 503);
  assert.equal(shortHeld.body.length, 0);
  pending.shift().done(new Error("controlled compression failure"));

  const needsGzip = target();
  json(needsGzip, 200, body, "POST", { coldHistory: true, acceptEncoding: "gzip, identity;q=0" });
  assert.equal(needsGzip.body, undefined);
  assert.equal(pending.length, 1);
  pending.shift().done(null, Buffer.from("gzip fixture"));
  assert.equal(needsGzip.headers["Content-Encoding"], "gzip");

  const large = target();
  json(large, 200, { text: "x".repeat(160 * 1_024) }, "POST", { ...acceptsGzip, coldHistory: true });
  assert.equal(large.body, undefined);
  assert.equal(pending.length, 1);
  pending.shift().done(null, Buffer.from("gzip fixture"));
  assert.equal(large.headers["Content-Encoding"], "gzip");
});

test("authenticated short cold history honors required gzip and refuses unacceptable encodings", async () => {
  const secret = "cold-history".repeat(5);
  const result = { items: [{ id: "short-turn", answer: "short final".repeat(170) }], nextBefore: null };
  const server = new MiniAppServer({ host: "127.0.0.1", port: 0, localAccessSecret: secret,
    journalDatabase: { subscribe: () => () => {} }, controlHandler: async () => result });
  try {
    const address = await server.start();
    const request = acceptEncoding => fetch(address.url + "api/control", {
      method: "POST",
      headers: { Authorization: `webview ${createLocalWebviewSession(secret).token}`,
        "Content-Type": "application/json", "Accept-Encoding": acceptEncoding },
      body: JSON.stringify({ action: "task-history", params: { limit: 2, coldHistory: true } }),
    });
    for (const [encoding, expected] of [["gzip, identity;q=0", "gzip"], ["gzip", null]]) {
      const response = await request(encoding);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-encoding"), expected);
      assert.match(response.headers.get("vary"), /(^|,\s*)Accept-Encoding(,|$)/i);
      assert.deepEqual((await response.json()).result, result);
    }
    const refused = await request("gzip;q=0, identity;q=0");
    assert.equal(refused.status, 406);
    assert.equal(await refused.text(), "");
  } finally { await server.close(); }
});

test("recent history can finish before a delayed gzip callback without freeing its worker slot early", async () => {
  const pending = [];
  const json = createJsonResponder({
    compress: (_body, _options, done) => pending.push(done), maxConcurrentCompressions: 1,
  });
  const target = () => {
    let resolve;
    const finished = new Promise(done => { resolve = done; });
    return {
      finished, writes: 0,
      getHeader() {},
      writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
      end(body) { this.writes += 1; this.writableEnded = true; resolve(body); },
      destroy() { assert.fail("unexpected socket failure"); },
    };
  };
  const page = { text: "latest visible page".repeat(95_000) };
  const recent = target();
  json(recent, 200, page, "POST", { interactive: true, acceptEncoding: "gzip" });
  assert.equal(recent.writes, 0);
  assert.equal(pending.length, 1);
  const [body] = await Promise.all([recent.finished, delay(300)]);
  assert.deepEqual(JSON.parse(body), page);
  assert.equal(recent.headers["Content-Encoding"], undefined);
  assert.equal(recent.headers.Vary, "Accept-Encoding");

  const required = target();
  const gzipOnly = { interactive: true, acceptEncoding: "gzip, identity;q=0" };
  json(required, 200, page, "POST", gzipOnly);
  assert.equal(required.statusCode, 503);
  assert.equal((await required.finished).length, 0);
  assert.equal(pending.length, 1);
  pending.shift()(null, Buffer.from("late gzip"));
  assert.equal(recent.writes, 1);

  const compressed = target();
  json(compressed, 200, page, "POST", gzipOnly);
  assert.equal(pending.length, 1);
  pending.shift()(null, Buffer.from("gzip"));
  assert.equal((await compressed.finished).toString(), "gzip");
  assert.equal(compressed.headers["Content-Encoding"], "gzip");
});

test("loopback chat reads avoid gzip while forwarded, archive and legacy reads can use it", async () => {
  const secret = "recent-history".repeat(5);
  const result = { items: [{ id: "recent-turn", answer: "complete answer".repeat(110_000) }] };
  const server = new MiniAppServer({ host: "127.0.0.1", port: 0, localAccessSecret: secret,
    journalDatabase: { subscribe: () => () => {} },
    deviceStore: { resolveSession: async () => ({ id: "fixture-account", deviceId: "fixture-browser" }) },
    controlHandler: async () => result });
  try {
    const address = await server.start();
    for (const [action, params, expected, forwarded, encoding = "gzip"] of [
      ["task-history", { refreshSource: true }, null],
      ["task-history", { refreshSource: true }, "gzip", true],
      ["task-history", { before: 30 }, "gzip"],
      ["task-history", { tracePage: { turnId: "recent-turn" } }, "gzip"],
      ["task-history", { tracePage: { turnId: "recent-turn", groupId: "reasoning:exact" } }, null],
      ["task-history", { tracePage: { turnId: "recent-turn", groupId: "reasoning:exact" } }, "gzip", true],
      ["task-history", { tracePage: { turnId: "recent-turn", groupId: "reasoning:exact" } }, "gzip", false, "gzip, identity;q=0"],
      ["open-task", {}, null],
      ["open-turn", {}, null],
      ["open-turn", {}, "gzip", true],
      ["open-turn", {}, "gzip", false, "gzip, identity;q=0"],
      ["board-task-read", { id: "fixture-task" }, null],
      ["board-task-read", { id: "fixture-task" }, "gzip", true],
      ["board-task-read", { id: "fixture-task" }, "gzip", false, "gzip, identity;q=0"],
      ["board-task-read", { id: "fixture-task", operationRequestId: "op" }, "gzip"],
      ["board-task-read", { id: "fixture-task", archivePreviewPage: { offset: 0 } }, "gzip"],
      ["runtime-health", {}, null],
      ["runtime-health", {}, "gzip", true],
      ["runtime-health", {}, "gzip", false, "gzip, identity;q=0"],
      ["snapshot", { compactSnapshot: true }, null],
      ["snapshot", {}, "gzip"],
    ]) {
      const response = await fetch(address.url + "api/control", {
        method: "POST",
        headers: { Authorization: forwarded ? "device forwarded-fixture"
          : `webview ${createLocalWebviewSession(secret).token}`,
          "Content-Type": "application/json", "Accept-Encoding": encoding,
          ...(forwarded ? { "X-Forwarded-For": "192.0.2.1" } : {}) },
        body: JSON.stringify({ action, params }),
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-encoding"), expected);
      assert.deepEqual((await response.json()).result, result);
    }
    for (const [query, encoding, expected] of [
      ["?compactSnapshot=1&snapshotProtocol=4", "gzip", null],
      ["?compactSnapshot=1&snapshotProtocol=4", "gzip, identity;q=0", "gzip"],
      ["", "gzip", "gzip"],
    ]) {
      const response = await fetch(address.url + "api/snapshot" + query, {
        headers: { Authorization: `webview ${createLocalWebviewSession(secret).token}`,
          "Accept-Encoding": encoding },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-encoding"), expected);
      assert.deepEqual(await response.json(), result);
    }
  } finally { await server.close(); }
});

test("forwarded interactive reads use fast gzip with fallback while an exact quote waits", async (t) => {
  let compression = Promise.withResolvers();
  const nativeGzip = zlib.gzip;
  let releaseCompression;
  zlib.gzip = (body, options, done) => {
    releaseCompression = () => {
      releaseCompression = null;
      done(null, zlib.gzipSync(body, options));
    };
    compression.resolve(options);
  };
  syncBuiltinESMExports();
  let HeldGzipMiniAppServer;
  try {
    ({ MiniAppServer: HeldGzipMiniAppServer } = await import("../../../src/interfaces/web/mini-app-server.mjs?held-gzip"));
  } finally {
    zlib.gzip = nativeGzip;
    syncBuiltinESMExports();
  }
  const result = { tracePage: { turnId: "exact-turn", groups: [
    { id: "reasoning:exact", reasoning: "Exact reasoning ".repeat(4000) },
  ] } };
  const server = new HeldGzipMiniAppServer({ host: "127.0.0.1", port: 0,
    journalDatabase: { subscribe: () => () => {} },
    deviceStore: { resolveSession: async () => ({ id: "fixture-account", deviceId: "fixture-browser" }) },
    controlHandler: async () => result });
  try {
    const { url } = await server.start();
    const forward = (action, params) => fetch(url + "api/control", {
      method: "POST",
      headers: { Authorization: "device forwarded-fixture", "X-Forwarded-For": "192.0.2.1",
        "Content-Type": "application/json", "Accept-Encoding": "gzip" },
      body: JSON.stringify({ action, params }),
    });
    let receivedHeaders = false;
    const response = forward("task-history", { tracePage: { turnId: "exact-turn", groupId: "reasoning:exact" } })
      .then(reply => { receivedHeaders = true; return reply; });
    const exactOptions = await Promise.race([compression.promise,
      response.then(() => assert.fail("forwarded request skipped gzip"))]);
    assert.equal(exactOptions, undefined);
    await delay(350);
    assert.equal(receivedHeaders, false, "forwarded request fell back to identity while gzip was pending");
    releaseCompression();
    const reply = await response;
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get("content-encoding"), "gzip");
    assert.deepEqual((await reply.json()).result, result);

    const legacyStarted = performance.now();
    compression = Promise.withResolvers();
    let legacyHeaders = false;
    const legacySnapshot = forward("snapshot", {}).then(response => {
      legacyHeaders = true;
      return response;
    });
    assert.equal(await compression.promise, undefined);
    await delay(800);
    assert.equal(legacyHeaders, false);
    releaseCompression();
    const legacyReply = await legacySnapshot;
    assert.equal(legacyReply.headers.get("content-encoding"), "gzip");
    assert.deepEqual((await legacyReply.json()).result, result);
    t.diagnostic(`Legacy snapshot waited ${Math.round(performance.now() - legacyStarted)} ms for gzip`);

    for (const [action, params] of [["open-turn", { turnId: "exact-turn" }],
      ["runtime-health", {}], ["board-task-read", { id: "fixture-task" }],
      ["snapshot", { compactSnapshot: true, snapshotProtocol: 4 }]]) {
      compression = Promise.withResolvers();
      const started = performance.now();
      const open = forward(action, params);
      assert.equal((await compression.promise)?.level, zlib.constants.Z_BEST_SPEED);
      const deadline = new AbortController();
      try {
        const opened = await Promise.race([open, delay(1500, null, { signal: deadline.signal })
          .then(() => assert.fail(action + " waited for the held gzip callback"))]);
        assert.equal(opened.status, 200);
        assert.equal(opened.headers.get("content-encoding"), null);
        assert.deepEqual((await opened.json()).result, result);
        if (action === "board-task-read" || action === "snapshot") {
          t.diagnostic(`${action} bytes received after ${Math.round(performance.now() - started)} ms while gzip was still outstanding`);
        }
      } finally {
        deadline.abort();
        releaseCompression?.();
      }
    }
  } finally {
    releaseCompression?.();
    await server.close();
  }
});

test("send timeline joins queue wake, controller return, and the durable HTTP receipt for the original", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-http-send-timing-"));
  const secret = "send-timing".repeat(5);
  const spans = [];
  const trace = new CommandTraceService({ store: { appendBestEffort: row => spans.push(row) } });
  const original = "original-sent-message";
  const queued = { id: "queue-item", clientUserMessageId: original, clientSource: "local-vscode-webview" };
  let tick, elapsed = 0, effects = 0;
  const deferred = new DeferredInputController({
    queuedInputs: new Map(), pendingInputs: new Map(), commandTrace: trace,
    now: () => 1000 + elapsed, monotonicNow: () => elapsed,
    setTimeoutImpl: callback => { tick = callback; return 1; },
  });
  const message = createDesktopMessageController({
    resolveTarget: async () => ({ provider: "codex", threadId: "fixture-thread", streamId: "fixture-stream" }),
    attachmentPaths: async () => [], receipts: new MessageReceiptRegistry(), durableIntake: true,
    commandTrace: trace, persistReceipts: async () => assert.fail("the addressed durable path owns persistence"),
    runCoordinator: {
      submitClientInput() { assert.fail("legacy route"); }, steer() { assert.fail("steer"); },
      async acceptClientInput({ clientUserMessageId }) {
        assert.equal(clientUserMessageId, original);
        effects++;
        deferred.schedule(queued, 500);
        return { accepted: true, queued: true };
      },
    },
  });
  const router = createDesktopControlRouter({
    handlers: { "send-message": message.sendMessage }, commandTrace: trace, mutationActions: ["send-message"],
    receiptFile: path.join(directory, "receipts.json"),
  });
  const server = new MiniAppServer({ port: 0, localAccessSecret: secret,
    journalDatabase: { subscribe: () => () => {} }, recordCommandTrace: row => trace.recordBestEffort(row),
    controlHandler: router.handleDesktopControl });
  try {
    const { url } = await server.start();
    async function send(wireId) {
      const response = await fetch(url + "api/control", { method: "POST",
        headers: { Authorization: 'webview ' + createLocalWebviewSession(secret).token, "Content-Type": "application/json" },
        body: JSON.stringify({ commandId: wireId, action: "send-message",
          params: { clientUserMessageId: original, text: "fixture-private-body" } }),
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-agent-hub-trace-id"), original);
      assert.equal(response.headers.get("server-timing"), 'hub-control;desc="' + wireId + '"');
      return (await response.json()).result;
    }
    const first = await send("wire-first");
    elapsed = 825;
    await tick();
    assert.deepEqual(await send("wire-first"), first);
    const newWire = await send("wire-second");
    for (const field of ["clientUserMessageId", "threadId", "streamId", "provider", "accepted", "queued", "pending"]) {
      assert.equal(newWire[field], first[field]);
    }
    assert.equal(effects, 1);
    const rows = spans.filter(row => row.commandId === original);
    const expected = [
      ["deferred-wake", "queued"], ["message-submit-return", "succeeded"], ["message-receipt-projection", "succeeded"],
      ["desktop-receipt-return", "succeeded"], ["http-response-write", "succeeded"], ["deferred-wake", "started"],
    ];
    let previous = -1;
    for (const [stage, outcome] of expected) {
      const index = rows.findIndex(row => row.stage === stage && row.outcome === outcome);
      assert.ok(index > previous, stage + " " + outcome);
      previous = index;
      if (stage !== "deferred-wake") assert.equal(rows[index].metadata.wireRequestId, "wire-first");
    }
    assert.equal(rows.find(row => row.stage === "message-submit-return").metadata.durableIntake, true);
    assert.equal(rows.find(row => row.stage === "deferred-wake" && row.outcome === "queued").metadata.dueAtMs, 1500);
    assert.equal(rows.find(row => row.stage === "deferred-wake" && row.outcome === "started").metadata.timerLagMs, 325);
    assert.equal(rows.filter(row => row.stage === "message-submit-return" && row.outcome === "succeeded").length, 1);
    assert.ok(rows.some(row => row.stage === "http-response-write" && row.outcome === "succeeded"
      && row.metadata.wireRequestId === "wire-second"));
    assert.doesNotMatch(JSON.stringify(spans), /fixture-private-body/u);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("automatic browser retry after gateway 504 keeps one receipt but separates origin attempts", { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-http-wire-retry-"));
  const secret = "gateway-retry".repeat(4);
  const original = "original-browser-message";
  const firstEntered = Promise.withResolvers(), release = Promise.withResolvers();
  const rows = [], requests = [], acknowledgements = [], echoes = [];
  let effects = 0, firstOrigin;
  const trace = new CommandTraceService({ store: { appendBestEffort: row => rows.push(row) } });
  const router = createDesktopControlRouter({ mutationActions: ["send-message"],
    receiptFile: path.join(directory, "receipts.json"), commandTrace: trace,
    handlers: { async "send-message"(params) {
      assert.equal(params.clientUserMessageId, original);
      effects++;
      firstEntered.resolve();
      await release.promise;
      return { accepted: true, clientUserMessageId: original };
    } },
  });
  const server = new MiniAppServer({ port: 0, localAccessSecret: secret,
    journalDatabase: { subscribe: () => () => {} }, controlHandler: router.handleDesktopControl,
    recordCommandTrace(row) {
      trace.recordBestEffort(row);
      if (row.stage === "http-control" && row.outcome === "started"
        && rows.filter(entry => entry.stage === "http-control" && entry.outcome === "started").length === 2) release.resolve();
    },
  });
  function section(source, start, end) {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from);
    return source.slice(from, to);
  }
  try {
    const { url } = await server.start();
    const client = await readFile(new URL("../../../assets/web-app/hub-client.js", import.meta.url), "utf8");
    const lifecycle = await readFile(new URL("../../../assets/web-app/messages/lifecycle.js", import.meta.url), "utf8");
    const handlers = [
      section(lifecycle, "const commandCapacityCode =", ";") + ";",
      section(lifecycle, "function markConnectionFailure(", "\nasync function settleOptionalRead("),
      section(lifecycle, "function markCommandRejected(", "\n}") + "\n}",
      section(client, "function recordHttpResource(", "\nfunction clientTraceSurface("),
      "httpControl",
    ];
    const httpControl = vm.runInNewContext(handlers.join("\n"), {
      crypto, localSessionReady: Promise.resolve(), performance, URL, location: new URL(url),
      LONG_CONTROL_ACTIONS: new Set(), LONG_CONTROL_TIMEOUT_MS: 1000, DEFAULT_CONTROL_TIMEOUT_MS: 1000,
      HTTP_CONTROL_RETRY_DELAYS_MS: [0], window: { setTimeout, location: { origin: new URL(url).origin } },
      authorizationHeaders: () => ({ Authorization: "webview " + createLocalWebviewSession(secret).token }),
      commandTrace: { measure: (_stage, _phase, operation) => operation() },
      acknowledgeLocalControl: async id => { acknowledgements.push(id); }, console,
      async hubFetchWithin(target, options) {
        requests.push(JSON.parse(options.body));
        const response = fetch(new URL(target, url), options).then(reply => {
          echoes.push(reply.headers.get("server-timing"));
          return reply;
        });
        if (requests.length !== 1) return response;
        firstOrigin = response.then(reply => reply.json());
        void firstOrigin.catch(() => {});
        await firstEntered.promise;
        return new Response("{}", { status: 504 });
      },
    });
    const result = await httpControl("send-message", { clientTraceId: original, clientUserMessageId: original, text: "fixture message" });
    const first = await firstOrigin;
    assert.equal(effects, 1);
    assert.equal(result.clientUserMessageId, original);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].commandId, requests[1].commandId);
    assert.equal(first.receiptId, requests[0].commandId);
    assert.deepEqual(acknowledgements, [first.receiptId]);
    const attempts = requests.map(request => request.clientHttpRequestId);
    assert.equal(new Set(attempts).size, 2);
    assert.ok(attempts.every(attempt => typeof attempt === "string" && attempt !== first.receiptId));
    assert.deepEqual(echoes.sort(), attempts.map(id => 'hub-control;desc="' + id + '"').sort());
    for (const stage of ["desktop-receipt-return", "http-response-write"]) {
      const finishes = rows.filter(row => row.commandId === original && row.stage === stage && row.outcome === "succeeded");
      assert.deepEqual(finishes.map(row => row.metadata.wireRequestId).sort(), [...attempts].sort());
    }
  } finally {
    release.resolve();
    await firstOrigin?.catch(() => {});
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
