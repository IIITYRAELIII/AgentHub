import assert from "node:assert/strict";
import test from "node:test";
import { createHash, createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { MiniAppPublisher, compressedJournalChunks, signMiniAppControlRequest, signMiniAppSyncChunk } from "../../../src/interfaces/web/mini-app-publisher.mjs";
import { JournalPublicationWorker } from "../../../src/interfaces/web/journal-publication.mjs";
import { BackgroundUploadBudget } from "../../../src/interfaces/web/background-upload-budget.mjs";
import { MINI_APP_SYNC_PROTOCOL, prepareJournalUpload } from "../../../src/domain/mini-app-sync-payload.mjs";
import { JournalDatabase } from "../../../src/infrastructure/persistence/journal-database.mjs";
import { captureBackgroundUpload } from "../../../src/infrastructure/process/mini-app-sync-worker-client.mjs";
import { normalizeCommandTraceSpan } from "../../../src/domain/command-trace-span.mjs";

class MemoryStorage {
  values = new Map();
  alarmAt = null;
  failManifest = false;
  async get(key) { return Array.isArray(key)
    ? new Map(key.filter((k) => this.values.has(k)).map((k) => [k, structuredClone(this.values.get(k))]))
    : structuredClone(this.values.get(key)); }
  async put(key, value) {
    if (this.failManifest && key === "journal-projection-manifest") throw new Error("synthetic manifest failure");
    for (const [k, v] of typeof key === "object" ? Object.entries(key) : [[key, value]]) this.values.set(k, structuredClone(v));
  }
  async delete(key) { for (const k of Array.isArray(key) ? key : [key]) this.values.delete(k); }
  async list({ prefix = "", start = "", startAfter = "", end, limit = Infinity } = {}) {
    return new Map([...this.values].filter(([key]) => key.startsWith(prefix) && key >= start
      && key > startAfter && (end === undefined || key < end)).sort(([a], [b]) => a.localeCompare(b)).slice(0, limit));
  }
  async transaction(fn) { const saved = structuredClone(this.values); try { return await fn(this); } catch (error) { this.values = saved; throw error; } }
  async getAlarm() { return this.alarmAt; }
  async setAlarm(value) { this.alarmAt = value; }
  async deleteAlarm() { this.alarmAt = null; }
}

async function receiver(storage, legacyPath = null) {
  const source = (await readFile(legacyPath ?? new URL("../../../cloudflare-worker/src/worker.mjs", import.meta.url), "utf8"))
    .replace('import { DurableObject } from "cloudflare:workers";', "class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }");
  const linked = source.replace('from "../../src/application/client-performance-trace.mjs";',
    `from "${new URL("../../../src/application/client-performance-trace.mjs", import.meta.url).href}";`);
  const module = await import(`data:text/javascript;base64,${Buffer.from(linked).toString("base64")}#${Math.random()}`);
  const env = { SYNC_SECRET: "synthetic-test-only".repeat(2), TELEGRAM_BOT_TOKEN: "synthetic-Telegram-test-bot", ALLOWED_USER_IDS: "42", ASSETS: { fetch: async () => new Response(null, { status: 404 }) } };
  const store = new module.JournalStore({ storage }, env);
  env.JOURNAL = { getByName: () => store };
  return { store, fetch: (request) => module.default.fetch(request, env) };
}

function history(count = 1800) {
  const turns = Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i),
    `<article>${Array.from({ length: 40 }, (_, j) => createHash("sha256").update(`${i}-${j}`).digest("hex")).join("")}</article>`]));
  return { html: "<main>index</main>", summary: { version: 1, buckets: [] }, version: "v1", updatedAt: "2026-10-13T00:00:00Z",
    days: { "13.10.2026": "<section>day</section>" }, turns,
    turnEntries: [{ turnRef: "ref", date: "13.10.2026", dayMs: 1, workspaceId: "workspace", streamId: "stream",
      provider: "codex", threadId: "thread", completedAtMs: 1, html: "<article>shell</article>" }] };
}

async function fixture(t, payload = history(), { backgroundBudget, snapshot, beforeFetch, legacyPath } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-background-sync-"));
  const secret = path.join(root, "test.secret");
  await writeFile(secret, "synthetic-test-only".repeat(2));
  const storage = new MemoryStorage();
  let remote = await receiver(storage, legacyPath);
  const requests = [];
  const trace = [];
  const charges = [];
  let failure = null;
  const make = () => new MiniAppPublisher({ backgroundSyncEnabled: true, publicUrl: "https://hub.test", syncSecretFile: secret, dataDirectory: root,
    journalDatabase: { metadata: async () => ({ version: payload.version }), payload: async () => payload, snapshot: async () => payload },
    snapshotUserIds: ["42"], controlHandler: async () => snapshot ?? ({ version: "snapshot-v1", generatedAt: "fixed", tasks: ["x".repeat(2_000_000)] }),
    backgroundBudget: backgroundBudget ?? { reserve: async (bytes) => { charges.push(bytes); return 0; } }, logger: { warn() {} }, recordCommandTrace: (span) => trace.push(span),
    fetchImpl: async (url, options) => {
      await beforeFetch?.(url, options);
      requests.push({ route: new URL(url).pathname, bytes: Buffer.byteLength(options.body ?? ""),
        chunk: options.headers?.["X-Agent-Hub-Chunk-Index"], syncId: options.headers?.["X-Agent-Hub-Sync-Id"] });
      if (failure) { const response = await failure(url, options); if (response) return response; }
      return remote.fetch(new Request(url, options));
    },
  });
  const publishers = [];
  const newPublisher = () => { const p = make(); publishers.push(p); return p; };
  t.after(async () => { for (const p of publishers) await p.close(); await rm(root, { recursive: true, force: true }); });
  return { root, storage, requests, trace, charges, publisher: newPublisher(), newPublisher,
    read: (route, payload) => remote.store.fetch(new Request(`https://journal.internal${route}`,
      payload ? { method: "POST", body: JSON.stringify(payload) } : {})),
    change: (next) => { payload = next; }, payload: () => payload,
    fail: (fn) => { failure = fn; }, restartReceiver: async () => { remote = await receiver(storage, legacyPath); } };
}

async function publishedSource(storage) {
  const manifest = await storage.get("journal-projection-manifest");
  const prefix = `journal-projection:v3:${manifest.syncId}:`;
  const parts = Array.from({ length: manifest.sourceCount }, (_, i) => storage.values.get(`${prefix}source:${i}`));
  return JSON.parse(gunzipSync(Buffer.concat(parts.map((x) => Buffer.from(x)))).toString("utf8"));
}

test("large retained history sends a small update and deletion as a version-fenced delta", async (t) => {
  const f = await fixture(t);
  const initialStart = performance.now();
  await f.publisher.sync();
  const bootstrapMs = performance.now() - initialStart;
  const initial = f.requests.filter((r) => r.route === "/api/sync/chunk").reduce((sum, r) => sum + r.bytes, 0);
  assert.ok(initial > 64 * 1024);
  const next = structuredClone(f.payload());
  next.version = "v2"; next.updatedAt = "2026-10-13T00:01:00Z";
  next.turns["12"] = "<article>corrected</article>";
  delete next.turns["14"]; delete next.days["13.10.2026"];
  next.turnEntries = []; // Tombstone and corresponding fragment changes survive.
  f.change(next);
  f.requests.length = 0;
  const deltaStart = performance.now();
  await f.publisher.sync();
  const deltaMs = performance.now() - deltaStart;
  const changed = f.requests.filter((r) => r.route === "/api/sync/chunk").reduce((sum, r) => sum + r.bytes, 0);
  const oldReceiver = await receiver(new MemoryStorage(), process.env.AGENT_HUB_TEST_LEGACY_SYNC_WORKER);
  const oldHeaders = { "Content-Type": "application/octet-stream", "X-Agent-Hub-Encoding": "gzip" };
  const publishLegacy = async (data, compressed) => {
    const { syncId, chunks } = compressed;
    for (const [index, body] of chunks.entries()) {
      const { signature, timestamp } = signMiniAppSyncChunk({ body, secret: "synthetic-test-only".repeat(2),
        syncId, index, count: chunks.length, encoding: "gzip", version: data.version, updatedAt: data.updatedAt });
      const response = await oldReceiver.fetch(new Request("https://hub.test/api/sync/chunk", { method: "POST", body,
        headers: { ...oldHeaders, "X-Agent-Hub-Timestamp": String(timestamp), "X-Agent-Hub-Signature": signature,
          "X-Agent-Hub-Sync-Id": syncId, "X-Agent-Hub-Chunk-Index": String(index), "X-Agent-Hub-Chunk-Count": String(chunks.length),
          "X-Agent-Hub-Journal-Version": data.version, "X-Agent-Hub-Journal-Updated-At": data.updatedAt } }));
      assert.equal((await response.json()).complete, index === chunks.length - 1);
    }
  };
  const oldBase = history();
  await publishLegacy(oldBase, await compressedJournalChunks(oldBase, { level: 1 }));
  const baselineUpdateStart = performance.now();
  const legacy = await compressedJournalChunks(next, { level: 1 });
  const baselinePreparationMs = performance.now() - baselineUpdateStart;
  await publishLegacy(next, legacy);
  const baselinePublicationMs = performance.now() - baselineUpdateStart;
  const baselineIndex = await oldReceiver.store.fetch(new Request("https://journal.internal/journal"));
  assert.equal((await baselineIndex.json()).version, next.version);
  const legacyBytes = legacy.chunks.reduce((sum, part) => sum + part.length, 0);
  assert.ok(changed < initial / 100, `${initial} -> ${changed}`);
  assert.deepEqual(await publishedSource(f.storage), next);
  console.log(JSON.stringify({ scenario: "large-history-small-change", bootstrapBodyBytes: initial,
    inputBytes: Buffer.byteLength(JSON.stringify(next)), beforeBodyBytes: legacyBytes, beforeRequests: legacy.chunks.length,
    afterBodyBytes: changed, afterRequests: f.requests.length, deltaChunkRequests: f.requests.filter(r => r.route === "/api/sync/chunk").length,
    totalDeltaRequestBytes: f.requests.reduce((sum, r) => sum + r.bytes, 0),
    bootstrapMs, deltaMs, baselinePreparationMs, baselinePublicationMs }));
  const index = await (await f.read("/journal")).json();
  assert.equal(index.version, "v2");
  assert.equal(index.html, next.html);
  f.requests.length = 0;
  const prepares = f.trace.filter((span) => span.stage === "journal-publication-prepare").length;
  await f.publisher.sync();
  assert.equal(f.requests.filter((r) => r.route === "/api/sync/chunk").length, 0);
  assert.equal(f.trace.filter((span) => span.stage === "journal-publication-prepare").length, prepares);
});

test("a same-process retry sends the missing suffix without preparing the same journal again", async (t) => {
  const actualNow = Date.now;
  let now = actualNow();
  Date.now = () => now;
  t.after(() => { Date.now = actualNow; });
  const f = await fixture(t, history(120));
  let lostId;
  f.fail(async (url, options) => {
    if (!url.endsWith("/api/sync/chunk") || lostId) return null;
    lostId = options.headers["X-Agent-Hub-Sync-Id"];
    const remote = await receiver(f.storage);
    await remote.fetch(new Request(url, options));
    throw new Error("synthetic lost response");
  });
  await assert.rejects(f.publisher.sync(), /lost response/);
  const prepare = f.trace.find((span) => span.stage === "journal-publication-prepare" && span.outcome === "succeeded");
  assert.equal(prepare.metadata.syncId, lostId);
  now += 16_000;
  f.requests.length = 0;
  await f.publisher.sync();
  const parts = f.requests.filter((request) => request.route === "/api/sync/chunk");
  assert.ok(parts.length > 0);
  assert.ok(parts.every((part) => part.chunk !== "0" && part.syncId === lostId));
  assert.equal(f.trace.filter((span) => span.stage === "journal-publication-prepare" && span.outcome === "succeeded").length, 1);
  const upload = f.trace.find((span) => span.stage === "journal-publication-delivery" && span.outcome === "succeeded");
  assert.equal(upload.commandId, prepare.commandId);
  assert.equal(upload.metadata.reusePrepared, true);
  assert.deepEqual(await publishedSource(f.storage), f.payload());
});

test("minimum shared rate completes journal and competing snapshot beyond the old staging deadline", async (t) => {
  const actualNow = Date.now;
  let now = actualNow();
  Date.now = () => now;
  t.after(() => { Date.now = actualNow; });
  const budget = new BackgroundUploadBudget({ bytesPerSecond: 1024, clock: () => now,
    sleep: async (ms) => { now += ms; await new Promise((resolve) => setImmediate(resolve)); } });
  const snapshot = { version: "competing-v1", generatedAt: "fixed", tasks: Object.values(history().turns) };
  let ready;
  const bothReady = new Promise((resolve) => { ready = resolve; });
  const startedRoutes = new Set();
  const f = await fixture(t, history(), { backgroundBudget: budget, snapshot,
    beforeFetch: async (url, options) => {
      if (options.headers?.["X-Agent-Hub-Chunk-Index"] === "0") {
        startedRoutes.add(new URL(url).pathname);
        if (startedRoutes.size === 2) ready();
        await bothReady;
      }
    } });
  const start = now;
  await Promise.all([f.publisher.sync(), f.publisher.syncSnapshots()]);
  assert.ok(now - start > 30 * 60 * 1000);
  assert.deepEqual(await publishedSource(f.storage), f.payload());
  const result = await (await f.read("/snapshot/read", { userId: "42" })).json();
  assert.deepEqual(result.tasks, snapshot.tasks);
  const chunks = f.requests.filter((r) => r.route.endsWith("/chunk"));
  for (const route of ["/api/sync/chunk", "/api/snapshot/chunk"]) {
    const parts = chunks.filter((r) => r.route === route);
    assert.ok(parts.length > 30);
    assert.equal(new Set(parts.map((r) => r.chunk)).size, parts.length); // no prefix replay
    assert.equal(new Set(parts.map((r) => r.syncId)).size, 1);
    assert.ok(chunks.findIndex((r) => r.route !== route) < chunks.findLastIndex((r) => r.route === route));
  }
  assert.equal([...f.storage.values.keys()].filter((key) => key.startsWith("staging:") || key.startsWith("chunk:")).length, 0);
  console.log(JSON.stringify({ scenario: "minimum-rate-competing-flows", rate: 1024,
    bodyBytes: f.requests.reduce((sum, r) => sum + r.bytes, 0), durationMs: now - start,
    chunkRequests: chunks.length, publishedJournal: true, publishedSnapshot: true }));
});

test("only new parts renew staging; the absolute deadline and idle cleanup preserve the published base", async (t) => {
  const actualNow = Date.now;
  let now = actualNow();
  Date.now = () => now;
  t.after(() => { Date.now = actualNow; });
  const f = await fixture(t, history(1));
  await f.publisher.sync();
  const published = await publishedSource(f.storage);
  const upload = await captureBackgroundUpload({ payload: history(3000), kind: "journal", baseline: null }, new AbortController().signal);
  const remote = await receiver(f.storage);
  const send = async (index) => {
    const body = Buffer.from(upload.chunks[index]);
    const { timestamp, signature } = signMiniAppSyncChunk({ ...upload, body, index,
      count: upload.chunks.length, encoding: "gzip", secret: "synthetic-test-only".repeat(2) });
    return remote.fetch(new Request("https://hub.test/api/sync/chunk", { method: "POST", body, headers: {
      "X-Agent-Hub-Timestamp": String(timestamp), "X-Agent-Hub-Signature": signature,
      "X-Agent-Hub-Sync-Id": upload.syncId, "X-Agent-Hub-Chunk-Index": String(index),
      "X-Agent-Hub-Chunk-Count": String(upload.chunks.length), "X-Agent-Hub-Encoding": "gzip",
      "X-Agent-Hub-Journal-Version": upload.version, "X-Agent-Hub-Journal-Updated-At": upload.updatedAt,
      "X-Agent-Hub-Sync-Kind": "journal" } }));
  };
  const key = `staging:${upload.syncId}`;
  assert.equal((await send(0)).status, 202);
  const original = await f.storage.get(key);
  now += 29 * 60 * 1000;
  assert.equal((await send(0)).status, 202);
  assert.equal((await f.storage.get(key)).expiresAt, original.expiresAt);
  // New progress near the original deadline retains the prefix across it.
  assert.equal((await send(1)).status, 202);
  now += 2 * 60 * 1000;
  await remote.store.alarm();
  assert.ok(await f.storage.get(`chunk:${upload.syncId}:0`));
  // Exercise the hard limit with real new-part progress every <30 minutes.
  let index = 2;
  const hardDeadline = original.createdAt + 24 * 60 * 60 * 1000;
  while (now + 27 * 60 * 1000 < hardDeadline - 60 * 1000) {
    now += 27 * 60 * 1000;
    assert.ok(index < upload.chunks.length - 1);
    assert.equal((await send(index++)).status, 202);
  }
  now = hardDeadline - 60 * 1000;
  assert.equal((await send(index)).status, 202);
  const staged = await f.storage.get(key);
  assert.equal(staged.createdAt, original.createdAt);
  assert.equal(staged.expiresAt, hardDeadline);
  now = staged.expiresAt;
  await remote.store.alarm();
  assert.equal(await f.storage.get(key), undefined);
  assert.equal([...f.storage.values.keys()].some((k) => k.startsWith(`chunk:${upload.syncId}:`)), false);
  // Recovery keeps the content identity; an idle prefix cannot be kept alive
  // by duplicate requests, even before the hard limit.
  assert.equal((await send(0)).status, 202);
  const recovered = await f.storage.get(key);
  now += 29 * 60 * 1000;
  assert.equal((await send(0)).status, 202);
  assert.equal((await f.storage.get(key)).expiresAt, recovered.expiresAt);
  now = recovered.expiresAt;
  await remote.store.alarm();
  assert.equal(await f.storage.get(key), undefined);
  assert.equal([...f.storage.values.keys()].some((k) => k.startsWith(`chunk:${upload.syncId}:`)), false);
  assert.deepEqual(await publishedSource(f.storage), published);
});

test("lost chunk response resumes persisted receiver parts after both peers restart", async (t) => {
  const f = await fixture(t);
  const original = { ...f.payload(), revision: 1 };
  f.change(original);
  let lost = false;
  // Persist part zero, then lose only its response.
  f.fail(async (url, options) => {
    if (url.endsWith("/api/sync/chunk") && !lost) {
      lost = true;
      const remote = await receiver(f.storage);
      await remote.fetch(new Request(url, options));
      throw new Error("synthetic lost response");
    }
    return null;
  });
  await assert.rejects(f.publisher.sync(), /lost response/);
  const id = f.requests.find((r) => r.route === "/api/sync/chunk").syncId;
  // Unrelated SQLite metadata writes do not create a new projection version.
  f.change({ ...original, revision: 999 });
  await f.publisher.close(); await f.restartReceiver(); f.fail(null); f.requests.length = 0;
  const resumed = f.newPublisher();
  await resumed.sync();
  const parts = f.requests.filter((r) => r.route === "/api/sync/chunk");
  assert.ok(parts.length > 0);
  assert.ok(parts.every((r) => r.syncId === id && r.chunk !== "0"));
  assert.deepEqual(await publishedSource(f.storage), original);
});

test("oversized legacy snapshot is delivered in compressed bounded parts without treating auth as size", async (t) => {
  const f = await fixture(t, history(2));
  await f.publisher.syncSnapshots();
  assert.equal(f.requests.some((r) => r.route === "/api/snapshot/push"), false);
  assert.ok(f.requests.filter((r) => r.route === "/api/snapshot/chunk").every((r) => r.bytes <= 64 * 1024));
  assert.equal((await f.storage.get("client:snapshot:42")).backgroundSyncManifest, true);
  const snapshot = await (await f.read("/snapshot/read", { userId: "42" })).json();
  assert.equal(snapshot.version, "snapshot-v1");
  assert.equal(snapshot.tasks[0].length, 2_000_000);
  const before = f.requests.length;
  f.fail(async () => Response.json({ error: "invalid control signature" }, { status: 401 }));
  await assert.rejects(f.publisher.syncSnapshots(), /401/);
  await f.publisher.syncSnapshots();
  assert.equal(f.requests.length, before + 1); // all timer/change triggers share failure backoff
  assert.ok(f.trace.some((span) => span.metadata.status === 401));
  assert.deepEqual(f.charges, f.requests.map((request) => request.bytes));
  assert.equal(JSON.stringify(f.trace).includes("synthetic-test-only"), false);
  assert.equal(JSON.stringify(f.trace).includes("tasks"), false);
  for (const span of f.trace) assert.doesNotThrow(() => normalizeCommandTraceSpan(span));
});

test("legacy receiver gets compatible bounded full chunks and never replaces an accepted copy with oversized data", async (t) => {
  const legacyPath = process.env.AGENT_HUB_TEST_LEGACY_SYNC_WORKER;
  const f = await fixture(t, history(), { legacyPath });
  if (!legacyPath) f.fail(async (url) => url.endsWith("/api/sync/status") ? new Response(null, { status: 404 }) : null);
  const start = performance.now();
  assert.equal(await f.publisher.sync(), true);
  const sent = f.requests.filter(request => request.route === "/api/sync/chunk");
  assert.ok(sent.length > 1);
  assert.ok(sent.every(request => request.bytes <= 64 * 1024 && /^sync-[a-f0-9]{64}$/u.test(request.syncId)));
  const current = await f.storage.get("journal-projection-manifest");
  assert.equal((await (await f.read("/journal")).json()).version, f.payload().version);
  const large = { ...f.payload(), version: "too-large", html: "x".repeat(34 * 1024 * 1024) };
  f.change(large);
  await assert.rejects(f.publisher.sync(), error => error.code === "background_upload_too_large");
  const preparationCount = f.trace.filter(span => span.stage === "journal-publication-prepare").length;
  assert.equal(await f.publisher.sync(), false);
  assert.equal(await f.newPublisher().sync(), false);
  assert.equal(f.trace.filter(span => span.stage === "journal-publication-prepare").length, preparationCount);
  assert.equal(f.requests.filter(request => request.route === "/api/sync/chunk").length, sent.length);
  assert.deepEqual(await f.storage.get("journal-projection-manifest"), current);
  console.log(JSON.stringify({ scenario: "legacy-bootstrap-and-size-fence", initialBodyBytes: sent.reduce((sum, part) => sum + part.bytes, 0),
    chunkRequests: sent.length, rejectedInputBytes: Buffer.byteLength(JSON.stringify(large)), totalFixtureMs: performance.now() - start }));
});

test("receiver status outage does not hydrate or upload journal and is rate limited", async t => {
  const f = await fixture(t, history(2));
  f.fail(async () => new Response(null, { status: 503 }));
  await assert.rejects(f.publisher.sync(), /503/u);
  assert.equal(await f.publisher.sync(), false);
  assert.deepEqual(f.requests.map(({ route }) => route), ["/api/sync/status"]);
  assert.equal(f.trace.some(span => span.stage === "journal-publication-prepare"), false);
});

test("common background budget charges every attempt, and waiting can be aborted", async () => {
  let now = 0;
  const waits = [];
  const budget = new BackgroundUploadBudget({ bytesPerSecond: 1024, clock: () => now,
    sleep: async (ms) => { waits.push(ms); now += ms; } });
  await Promise.all([budget.reserve(1024), budget.reserve(2048), budget.reserve(1024)]);
  assert.deepEqual(waits, [1000, 2000]);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(budget.reserve(1024, controller.signal));
});

test("a lost final delta ACK adopts the durable pending identity after restart without full recovery upload", async (t) => {
  const f = await fixture(t, history(10));
  await f.publisher.sync();
  const next = { ...f.payload(), version: "v2", turns: { ...f.payload().turns, "1": "corrected" } };
  f.change(next);
  let lost = false;
  f.fail(async (url, options) => {
    if (url.endsWith("/api/sync/chunk") && !lost) {
      lost = true;
      const remote = await receiver(f.storage);
      await remote.fetch(new Request(url, options));
      throw new Error("lost final ACK");
    }
    return null;
  });
  await assert.rejects(f.publisher.sync(), /lost final ACK/);
  await f.publisher.close(); f.fail(null); await f.restartReceiver(); f.requests.length = 0;
  await f.newPublisher().sync();
  assert.equal(f.requests.filter((r) => r.route.endsWith("/chunk")).length, 0);
  assert.deepEqual(await publishedSource(f.storage), next);
});

test("manifest failure retains the previous publication and retries only its final staged chunk", async (t) => {
  const f = await fixture(t, history(10));
  await f.publisher.sync();
  const before = await publishedSource(f.storage);
  f.change({ ...before, version: "v2", html: "<main>new</main>" });
  f.storage.failManifest = true;
  await assert.rejects(f.publisher.sync(), /manifest failure/);
  assert.deepEqual(await publishedSource(f.storage), before);
  await f.publisher.close(); f.storage.failManifest = false; f.requests.length = 0;
  await f.newPublisher().sync();
  assert.equal(f.requests.filter((r) => r.route.endsWith("/chunk")).length, 1);
  assert.deepEqual(await publishedSource(f.storage), f.payload());
});

test("receiver data loss repairs unchanged local journal through one bounded bootstrap", async (t) => {
  const f = await fixture(t, history(10));
  await f.publisher.sync();
  f.storage.values.clear(); await f.restartReceiver(); f.requests.length = 0;
  await f.publisher.sync();
  assert.ok(f.requests.some((r) => r.route.endsWith("/chunk")));
  assert.deepEqual(await publishedSource(f.storage), f.payload());
});

test("background SQLite capture reads a coherent initialized projection without changing it", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-sync-sqlite-"));
  const file = path.join(root, "journal.sqlite");
  const database = new JournalDatabase(file);
  const worker = new JournalPublicationWorker(file);
  t.after(async () => { await worker.close(); database.close(); await rm(root, { recursive: true, force: true }); });
  await database.replaceProjection({ html: "<main>SQLite</main>", days: {}, turns: {}, summary: { version: 1, buckets: [] } }, { version: "sqlite-v1" });
  const before = await database.snapshot();
  const controller = new AbortController();
  const upload = await worker.prepare({ background: { baseline: null }, signal: controller.signal });
  assert.deepEqual(JSON.parse(gunzipSync(Buffer.concat(upload.chunks.map((part) => Buffer.from(part)))).toString("utf8")), before);
  assert.deepEqual(await database.snapshot(), before);
});

test("a background byte wait cannot hold an interactive service request", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-sync-priority-"));
  const secret = path.join(root, "test.secret"); await writeFile(secret, "synthetic-test-only".repeat(2));
  let waiting;
  const started = new Promise((resolve) => { waiting = resolve; });
  let foreground = 0;
  const publisher = new MiniAppPublisher({ backgroundSyncEnabled: true, publicUrl: "https://hub.test", syncSecretFile: secret, dataDirectory: root,
    journalDatabase: { snapshot: async () => history(1) }, logger: { warn() {} },
    backgroundBudget: { reserve: async (_, signal) => new Promise((resolve, reject) => {
      waiting(); signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }) }, fetchImpl: async () => { foreground++; return Response.json({ ok: true }); },
  });
  t.after(async () => { await publisher.close(); await rm(root, { recursive: true, force: true }); });
  const background = publisher.sync().catch(() => {}); await started;
  assert.deepEqual(await publisher.createDevicePairing("42"), { ok: true });
  assert.equal(foreground, 1);
  await publisher.close(); await background;
});

test("Worker-only snapshot is live on demand with journal sync off", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "worker-live-snapshot-"));
  const secret = path.join(root, "secret");
  const storage = new MemoryStorage();
  const remote = await receiver(storage);
  await writeFile(secret, "synthetic-test-only".repeat(2));
  let version = "live-v1";
  let captures = 0;
  let selections = 0;
  let journalReads = 0;
  const held = Promise.withResolvers();
  const resumed = Promise.withResolvers();
  let firstChunk = true;
  const routes = [], contexts = [], spans = [];
  const publisher = new MiniAppPublisher({
    dataDirectory: root, publicUrl: "https://hub.test", syncSecretFile: secret,
    backgroundSyncEnabled: false, snapshotUserIds: ["42"],
    controlBatchSize: 1,
    recordCommandTrace: span => spans.push(span),
    journalDatabase: { metadata: () => { journalReads++; }, subscribe: () => () => {} },
    controlHandler: async ({ action, params, context }) => {
      contexts.push(context);
      if (action === "select-task") {
        version = ++selections === 1 ? "live-v2" : "live-v4";
        return { changed: true };
      }
      assert.equal(action, "snapshot");
      captures++;
      if (params.knownVersion === version) return { version, notModified: true };
      return { version, tasks: version === "live-v3" ? Array.from({ length: 20_500 }, (_, index) =>
        createHash("sha256").update(String(index)).digest("hex")) : [{ id: version }] };
    },
    fetchImpl: (url, options) => {
      routes.push(new URL(url).pathname);
      return remote.fetch(new Request(url, options));
    },
    webSocketFactory: () => { throw new Error("test socket unavailable"); },
    backgroundBudget: { reserve: async (bytes) => {
      if (bytes >= 4096 && firstChunk) {
        firstChunk = false;
        held.resolve(bytes);
        await resumed.promise;
      }
      return 0;
    } },
    logger: { warn() {} },
  });
  t.after(async () => { resumed.resolve(); await publisher.close(); await rm(root, { force: true, recursive: true }); });
  const authData = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: '{"id":42}' });
  const key = createHmac("sha256", "WebAppData").update("synthetic-Telegram-test-bot").digest();
  const check = [...authData.entries()].sort(([a],[b]) => a.localeCompare(b))
    .map(([name,value]) => `${name}=${value}`).join("\n");
  authData.set("hash", createHmac("sha256", key).update(check).digest("hex"));
  const authorization = `tma ${authData}`;
  const snapshot = (query = "", options = {}) => remote.fetch(new Request(`https://hub.test/api/snapshot${query}`,
    { headers: { authorization }, ...options }));
  async function completeRequest(request) {
    let response;
    const pending = request.then(value => { response = value; });
    const deadline = performance.now() + 5000;
    while (!response && performance.now() < deadline) {
      const completedPoll = await Promise.race([
        publisher.pollControl().then(() => true),
        delay(500, false, { ref: false }),
      ]);
      if (!completedPoll) await Promise.race([pending, delay(10)]);
      else if (!response) await delay(10);
    }
    assert.ok(response, "the admitted request settled while the control lane was available");
    return response;
  }
  async function completeSnapshot(read) {
    const result = await completeRequest(read);
    assert.equal(result.status, 200, await result.clone().text());
    return result.json();
  }

  await publisher.start();
  await publisher.pollControl();
  assert.equal(captures, 0);
  assert.equal((await snapshot("", { method: "HEAD" })).status, 200);
  assert.equal((await snapshot("", { headers: {} })).status, 401);
  assert.equal(captures, 0);
  const first = await completeSnapshot(snapshot());
  assert.equal(first.version, "live-v1");
  const select = (id) => remote.fetch(new Request("https://hub.test/api/control", {
    method: "POST", headers: { authorization }, body: JSON.stringify({ id, action: "select-task", params: { streamId: "fixture-stream" } }),
  }));
  assert.equal((await select("b9ac717d-cde7-4780-8052-64ce00ab7841")).status, 202);
  await publisher.pollControl();
  const updated = await completeSnapshot(snapshot("?knownVersion=live-v1"));
  assert.equal(updated.version, "live-v2");
  assert.deepEqual(await completeSnapshot(snapshot("?knownVersion=live-v2")), { version: "live-v2", notModified: true });
  assert.equal(journalReads, 0);
  assert.equal(await publisher.syncSnapshots(), false);
  assert.ok(!routes.some(route => route.startsWith("/api/sync/") || route.startsWith("/api/snapshot/")));
  assert.ok(contexts.every(context => context.userId === "42" && context.source === "telegram-mini-app"));

  version = "live-v3";
  const pendingLarge = snapshot("?knownVersion=live-v2");
  await delay(15);
  const startedPoll = publisher.pollControl();
  const heldBytes = await Promise.race([held.promise, delay(5000, 0, { ref: false })]);
  assert.equal(heldBytes, 65_536);
  const snapshotCommandId = contexts.at(-1).commandId;
  const id = "72bfdd12-f21e-4e8d-a851-69433eedeb32";
  assert.equal((await select(id)).status, 202);
  const getResult = remote.fetch(new Request(`https://hub.test/api/control/result?id=${id}&waitMs=5000`,
    { headers: { authorization } }));
  const result = await completeRequest(getResult);
  assert.deepEqual(await result.json(), { ok: true, pending: false, id, result: { changed: true } });
  assert.equal(selections, 2, "the newer action completes while the snapshot is still held");
  assert.equal((await select(id)).status, 200);
  assert.equal(selections, 2, "replaying the newer action does not execute it again");
  const overflow = await completeRequest(snapshot("?knownVersion=distinct-older-view"));
  assert.equal(overflow.status, 503, "an additional read cannot exceed the occupied delivery slot");
  assert.equal(captures, 4);
  resumed.resolve();
  await startedPoll;
  const large = await completeSnapshot(pendingLarge);
  assert.equal(large.version, "live-v3");
  assert.equal(large.tasks.length, 20_500);
  assert.equal(large.tasks[0], createHash("sha256").update("0").digest("hex"));
  const snapshotTransfers = spans.filter(span => span.metadata.route === "/api/snapshot/chunk");
  assert.ok(snapshotTransfers.length > 1);
  assert.ok(snapshotTransfers.every(span => span.commandId === snapshotCommandId));
  assert.equal((await completeSnapshot(snapshot("?knownVersion=live-v3"))).version, "live-v4");
  assert.equal(journalReads, 0);

  await publisher.close();
  const pathname = "/api/control/pull";
  const body = JSON.stringify({ limit: 1, transport: "agent-hub-control-wake-v1" });
  const { signature, timestamp } = signMiniAppControlRequest({ body, pathname, secret: "synthetic-test-only".repeat(2) });
  const olderPull = await remote.fetch(new Request(`https://hub.test${pathname}`, {
    method: "POST", body, headers: { "X-Agent-Hub-Timestamp": String(timestamp), "X-Agent-Hub-Signature": signature },
  }));
  assert.equal(olderPull.status, 200);
  assert.equal((await (await snapshot()).json()).version, "live-v3");
  console.log(JSON.stringify({ scenario: "worker-only-live-read", cold: first.version, afterAction: updated.version,
    large: large.version, heldBytes, selections, backgroundJournalReads: journalReads, liveCaptures: captures }));
});

async function sendBoundJournalPart(remote, upload, index) {
  const { syncId, chunks, version, updatedAt, baseSyncId } = upload;
  const body = chunks[index], count = chunks.length, kind = "journal", encoding = "gzip";
  const { signature, timestamp } = signMiniAppSyncChunk({
    body, secret: "synthetic-test-only".repeat(2), syncId, index, count, encoding, kind, version, updatedAt, baseSyncId,
  });
  const response = await remote.fetch(new Request("https://hub.test/api/sync/chunk", {
    method: "POST", body, headers: {
      "X-Agent-Hub-Timestamp": String(timestamp), "X-Agent-Hub-Signature": signature,
      "X-Agent-Hub-Sync-Id": syncId, "X-Agent-Hub-Chunk-Index": String(index), "X-Agent-Hub-Chunk-Count": String(count),
      "X-Agent-Hub-Encoding": encoding, "X-Agent-Hub-Journal-Version": version, "X-Agent-Hub-Journal-Updated-At": updatedAt,
      "X-Agent-Hub-Sync-Kind": kind, ...(baseSyncId !== undefined ? { "X-Agent-Hub-Sync-Base": baseSyncId } : {}),
    },
  }));
  return { status: response.status, ...(await response.json()) };
}

test("a delayed full transfer is bound before its first part and cannot replace a newer manifest", async () => {
  const storage = new MemoryStorage();
  const remote = await receiver(storage);
  const prepare = (payload, base) => prepareJournalUpload(payload, null, null, null, false, base);
  const old = { ...history(120), version: "delayed-v1" };
  const newer = { ...history(121), version: "published-v2" };
  const delayed = await prepare(old, "");
  const fresh = await prepare(newer, "");
  assert.ok(delayed.chunks.length > 1);
  for (let index = 0; index < delayed.chunks.length - 1; index++) {
    assert.equal((await sendBoundJournalPart(remote, delayed, index)).status, 202);
  }
  for (let index = 0; index < fresh.chunks.length; index++) {
    assert.equal((await sendBoundJournalPart(remote, fresh, index)).status, index + 1 === fresh.chunks.length ? 200 : 202);
  }
  const late = await sendBoundJournalPart(remote, delayed, delayed.chunks.length - 1);
  assert.deepEqual(late, { status: 409, error: "background base conflict" });
  const notYetStaged = await prepare({ ...old, version: "not-yet-staged" }, "");
  assert.equal((await sendBoundJournalPart(remote, notYetStaged, 0)).status, 409);
  const repeat = await sendBoundJournalPart(remote, fresh, fresh.chunks.length - 1);
  assert.deepEqual(repeat, { status: 200, ok: true, complete: true, syncId: fresh.syncId, version: newer.version });
  assert.deepEqual(await publishedSource(storage), newer);
  assert.notEqual((await prepare(old, fresh.syncId)).syncId, delayed.syncId);
  console.log(JSON.stringify({ scenario: "late-full-conflict", late: late.status, replay: repeat.status, published: newer.version }));
});
