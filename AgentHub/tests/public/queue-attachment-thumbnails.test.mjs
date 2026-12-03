import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { clientPerformanceTraceSpans } from "../../src/application/client-performance-trace.mjs";
import { bridgeCalls, launchBrowser, openFixture, setSelectedTask, snapshot } from "./composer-production.fixture.mjs";

const originalId = "original-queued-thumbnail";
const queueId = "queued-thumbnail-item";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const attachments = [
  { id: "thumb-x", name: "private-fixture-x.png", type: "image/png" },
  { id: "thumb-y", name: "private-fixture-y.png", type: "image/png" },
  { kind: "task", taskId: "fixture-task", taskNumber: "HUB-1", title: "Keep this Task" },
];

function queuedSnapshot(version, text = "Queue with attachments") {
  const state = snapshot();
  state.version = version;
  state.deferredInputs = [{
    id: queueId, clientUserMessageId: originalId, provider: "codex",
    threadId: "thread-a", streamId: "stream-a", state: "queued",
    clientProjectionIntent: "queue", createdAt: new Date(Date.now() - 1_000).toISOString(), text, attachments,
  }];
  return state;
}

async function openQueueFixture(page, options) {
  const webAppRoot = options?.webAppRoot ?? (process.env.AGENT_HUB_QUEUE_THUMBNAIL_TEST_WEB_APP_ROOT
    ? pathToFileURL(`${process.env.AGENT_HUB_QUEUE_THUMBNAIL_TEST_WEB_APP_ROOT}/`)
    : new URL("../../assets/web-app/", import.meta.url));
  const source = await readFile(new URL("hub-client.js", webAppRoot), "utf8");
  const boundary = source.lastIndexOf("})();");
  // Supply the controlled snapshot to the real queue projection.
  const client = source.slice(0, boundary)
    + `window.applyQueueFixtureSnapshot = (value) => {
      window.__agentHubFixture.snapshot = value;
      applySnapshotContent(value);
    };\n`
    + source.slice(boundary);
  return openFixture(page, { webAppRoot, assetOverrides: { "hub-client.js": client }, ...options });
}

async function intersectAllThumbnails(page) {
  await page.addInitScript(() => {
    const NativeObserver = window.IntersectionObserver;
    window.IntersectionObserver = class extends NativeObserver {
      constructor(callback, options) {
        super(callback, options);
        this.intersect = options?.rootMargin === "160px" ? callback : null;
      }
      observe(target) {
        if (!this.intersect) return super.observe(target);
        queueMicrotask(() => this.intersect([{ target, isIntersecting: true }], this));
      }
    };
  });
}

test("queued thumbnails recover from a 503 and show a response after 30 seconds without another read", { concurrency: true }, async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  await Promise.all([{ width: 1280, height: 900 }, { width: 390, height: 844 }].map(viewport => (
    t.test(String(viewport.width), async () => {
      const mobile = viewport.width === 390;
      const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile });
      page.setDefaultTimeout(5_000);
      try {
        await openQueueFixture(page, { directTransport: true });
        await page.evaluate(() => window.AgentHub.showSelectedTask());
        const traces = [];
        await page.route("**/api/command-trace/client-events", async (route) => {
          traces.push(...clientPerformanceTraceSpans(route.request().postDataJSON()));
          await route.fulfill({ json: {} });
        });
        const accesses = [];
        await page.route("**/api/control", async (route) => {
          const { action, params } = route.request().postDataJSON();
          if (action !== "open-attachment" || !params.preview) return route.fallback();
          accesses.push(params);
          if (params.id === "thumb-y" && accesses.filter(access => access.id === params.id).length === 1) {
            await route.fulfill({ status: 503, json: { error: "temporary fixture access failure" } });
            return;
          }
          await route.fulfill({ json: { result: { url: `/api/attachment/view?id=${params.id}` } } });
        });
        await page.evaluate(({ pngBytes }) => {
          const fetchOriginal = window.fetch.bind(window);
          window.thumbnailFixture = { requests: {}, aborts: 0 };
          window.fetch = (value, init) => {
            const url = new URL(value, location.href);
            const id = url.searchParams.get("id");
            if (url.pathname !== "/api/attachment/view" || !["thumb-x", "thumb-y"].includes(id)) {
              return fetchOriginal(value, init);
            }
            const state = window.thumbnailFixture;
            state.requests[id] = (state.requests[id] ?? 0) + 1;
            if (id === "thumb-y") return Promise.resolve(state.requests[id] === 1
              ? new Response("private body", { status: 503 })
              : new Response(Uint8Array.from(pngBytes), { headers: { "content-type": "image/png" } }));
            state.started = performance.now();
            const body = new ReadableStream({
              start(controller) {
                state.finish = () => {
                  state.releasedAfterMs = performance.now() - state.started;
                  controller.enqueue(Uint8Array.from(pngBytes));
                  controller.close();
                };
                init?.signal?.addEventListener("abort", () => {
                  state.aborts += 1;
                  controller.error(init.signal.reason);
                }, { once: true });
              },
            });
            return Promise.resolve(new Response(body, { headers: { "content-type": "image/png" } }));
          };
        }, { pngBytes: [...png] });
        await page.evaluate((value) => window.applyQueueFixtureSnapshot(value), queuedSnapshot("queued-thumb-first"));
        const card = page.locator(`.queue-item[data-queue-id="${queueId}"]:visible`);
        await card.waitFor();
        await page.waitForFunction(() => window.thumbnailFixture.requests["thumb-x"] === 1, null, { timeout: 5_000 });
        assert.ok(await card.getByText("Загрузка", { exact: true }).count());
        await page.evaluate((value) => window.applyQueueFixtureSnapshot(value),
          queuedSnapshot("queued-thumb-rerender", "Rerendered with same original"));
        await card.getByText("Rerendered with same original").waitFor();
        await card.locator('img[alt="private-fixture-y.png"]').waitFor();
        assert.deepEqual(await page.evaluate(() => window.thumbnailFixture.requests), { "thumb-x": 1, "thumb-y": 2 });
        assert.equal(await card.getByText("Keep this Task").count(), 1);
        assert.equal(await card.getByRole("button", { name: "Открыть private-fixture-y.png" }).isEnabled(), true);
        await delay(31_000);
        const late = await page.evaluate(() => {
          const state = window.thumbnailFixture;
          state.finish();
          return { waited: state.releasedAfterMs, aborts: state.aborts };
        });
        assert.ok(late.waited > 30_000);
        assert.equal(late.aborts, 0);
        await card.locator(".attachment-image img").last().waitFor();
        await page.waitForFunction((id) => [...document.querySelectorAll(`[data-queue-id="${id}"] .attachment-image img`)]
          .filter((img) => img.naturalWidth > 0).length === 2, queueId);
        assert.deepEqual(await page.evaluate(() => window.thumbnailFixture.requests), { "thumb-x": 1, "thumb-y": 2 });
        assert.equal(accesses.length, 3);
        assert.ok(accesses.every((access) => access.clientTraceId === originalId));
        assert.equal((await bridgeCalls(page, "send-message")).length, 0);
        const previewSpans = () => traces.filter(({ commandId, metadata }) => commandId === originalId
          && metadata.action?.startsWith("queue-thumbnail-"));
        for (let check = 0; check < 20; check += 1) {
          await page.evaluate(() => window.AgentHubCommandTrace.flush());
          if (previewSpans().filter(({ metadata, outcome }) => metadata.action === "queue-thumbnail-paint" && outcome === "succeeded").length === 2) break;
          await delay(100);
        }
        const preview = previewSpans();
        const body = preview.find(({ metadata }) => metadata.action === "queue-thumbnail-body" && metadata.attachmentIndex === 0);
        assert.ok(body && body.monotonicDurationMs > 30_000, JSON.stringify(preview));
        assert.match(body.metadata.operationSpanId, /^[\w-]+$/u);
        assert.ok(preview.some(({ metadata }) => metadata.action === "queue-thumbnail-observe"
          && metadata.operationSpanId === body.metadata.operationSpanId && metadata.queueAgeMs >= 1_000));
        assert.ok(preview.some(({ metadata }) => metadata.action === "queue-thumbnail-headers"
          && metadata.statusCode === 503 && metadata.attachmentIndex === 1));
        assert.ok(preview.some(({ metadata }) => metadata.action === "queue-thumbnail-access"
          && metadata.statusCode === 503 && metadata.attachmentIndex === 1));
        assert.ok(preview.some(({ metadata, outcome }) => metadata.action === "queue-thumbnail-render"
          && outcome === "succeeded"));
        assert.equal(preview.filter(({ metadata, outcome }) => metadata.action === "queue-thumbnail-paint" && outcome === "succeeded").length, 2);
        t.diagnostic(JSON.stringify({ width: viewport.width, lateBodyMs: late.waited, previewReads: [1, 2], accessRequests: accesses.length }));
        assert.doesNotMatch(JSON.stringify(preview), /private-fixture|private body|\/api\/attachment/u);
        assert.equal(traces.some(({ commandId, stage }) => commandId === originalId && stage === "client-ack"), false);
        await card.getByRole("button", { name: "Открыть private-fixture-x.png" }).click();
        await page.locator("[data-attachment-viewer]:visible").waitFor();
      } finally {
        await page.close();
      }
    })
  )));
});

test("projected local thumbnails recover from invalid image bytes without reopening the original", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  try {
    await openQueueFixture(page, { surface: "web", localWeb: true });
    const requests = [];
    let healthy = false;
    await page.route("**/api/message-attachment/*", async (route) => {
      const url = new URL(route.request().url());
      requests.push(url.searchParams.get("preview"));
      await route.fulfill({ contentType: "image/png", body: healthy ? png : Buffer.from("not a PNG") });
    });
    const next = queuedSnapshot("direct-thumbnails");
    next.deferredInputs[0].attachments = [attachments[0], attachments[2]];
    await page.evaluate((value) => window.applyQueueFixtureSnapshot(value), next);
    const card = page.locator(`.queue-item[data-queue-id="${queueId}"]:visible`);
    await card.getByText("Превью недоступно", { exact: true }).waitFor({ timeout: 5_000 });
    assert.deepEqual(requests, ["1"]);
    healthy = true;
    const changed = queuedSnapshot("direct-thumbnails-corrected-source");
    changed.deferredInputs[0].attachments = [{
      ...attachments[0], thumbnailUrl: "/api/message-attachment/thumb-x?preview=1&source=corrected",
    }, attachments[2]];
    await page.evaluate((value) => window.applyQueueFixtureSnapshot(value), changed);
    await page.waitForFunction((id) => document.querySelector(`.queue-item[data-queue-id="${id}"] img`)?.naturalWidth > 0, queueId);
    assert.deepEqual(requests, ["1", "1"]);
    assert.equal(await card.getByText("Keep this Task").count(), 1);
  } finally {
    await page.close();
  }
});

test("a truncated response body is read again for the same connected preview", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  try {
    await openQueueFixture(page, { surface: "web", localWeb: true });
    await page.evaluate(pngBytes => {
      const fetchOriginal = window.fetch.bind(window);
      window.interruptedPreviewReads = 0;
      window.fetch = (input, init) => {
        if (new URL(input, location.href).pathname !== "/api/message-attachment/thumb-x") return fetchOriginal(input, init);
        window.interruptedPreviewReads += 1;
        const body = window.interruptedPreviewReads === 1
          ? new ReadableStream({ start(controller) { controller.error(new TypeError("fixture body interrupted")); } })
          : Uint8Array.from(pngBytes);
        return Promise.resolve(new Response(body, { headers: { "content-type": "image/png" } }));
      };
    }, [...png]);
    const next = queuedSnapshot("interrupted-thumbnail-body");
    next.deferredInputs[0].attachments = [attachments[0]];
    await page.evaluate(value => window.applyQueueFixtureSnapshot(value), next);
    await page.waitForFunction(id => document.querySelector(`.queue-item[data-queue-id="${id}"] img`)?.naturalWidth > 0, queueId);
    assert.equal(await page.evaluate(() => window.interruptedPreviewReads), 2);
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
  } finally {
    await page.close();
  }
});

test("accepted remote preview access repeats only the same result read after transient failures", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const failure of ["result-503", "result-network-failure", "detached-during-result-read"]) {
    await t.test(failure, async () => {
      const page = await browser.newPage();
      page.setDefaultTimeout(6_000);
      try {
        await openQueueFixture(page, { directTransport: true, followSelection: true });
        const posts = [];
        const polls = [];
        let releaseRead;
        const heldRead = new Promise(resolve => { releaseRead = resolve; });
        let views = 0;
        await page.route("**/api/control", async route => {
          const { action, commandId, params } = route.request().postDataJSON();
          if (action !== "open-attachment" || !params.preview) return route.fallback();
          posts.push({ commandId, params });
          await route.fulfill({ status: 202, json: { ok: true, pending: true, id: commandId } });
        });
        await page.route("**/api/control/result?**", async route => {
          const id = new URL(route.request().url()).searchParams.get("id");
          polls.push(id);
          if (polls.length === 1) {
            if (failure === "detached-during-result-read") {
              await heldRead;
              return route.abort("failed");
            }
            if (failure === "result-network-failure") return route.abort("failed");
            return route.fulfill({ status: 503, json: { error: "temporarily unavailable" } });
          }
          await route.fulfill({ json: { ok: true, pending: false, id,
            result: { id: "preview-ok", expiresAt: Date.now() + 60_000 } } });
        });
        await page.route("**/api/attachment/view?id=preview-ok", route => {
          views += 1;
          return route.fulfill({ contentType: "image/png", body: png });
        });
        const queued = queuedSnapshot(failure);
        queued.deferredInputs[0].attachments = [attachments[0]];
        const pendingRead = failure === "detached-during-result-read"
          ? page.waitForRequest(request => new URL(request.url()).pathname === "/api/control/result", { timeout: 5_000 })
          : null;
        await page.evaluate(value => window.applyQueueFixtureSnapshot(value), queued);
        if (pendingRead) {
          try {
            await pendingRead;
            await setSelectedTask(page, "stream-b");
          } finally {
            releaseRead();
          }
          await delay(650);
          assert.equal(polls.length, 1);
          await setSelectedTask(page, "stream-a");
        }
        await page.waitForFunction(id => document.querySelector(`.queue-item[data-queue-id="${id}"] img`)?.naturalWidth > 0, queueId);
        assert.equal(posts.length, 1);
        assert.equal(posts[0].params.id, "thumb-x");
        assert.equal(posts[0].params.clientTraceId, originalId);
        assert.deepEqual(polls, [posts[0].commandId, posts[0].commandId]);
        assert.equal(views, 1);
      } finally {
        await page.close();
      }
    });
  }
});

test("an expired Worker preview renews once while foreign or missing originals stay unavailable", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6_000);
  try {
    await openQueueFixture(page, { directTransport: true });
    const posts = [];
    const views = [];
    await page.route("**/api/control", async route => {
      const { action, params, commandId } = route.request().postDataJSON();
      if (action !== "open-attachment" || !params.preview) return route.fallback();
      posts.push({ original: params.id, commandId, traceId: params.clientTraceId });
      const ordinal = posts.filter(post => post.original === params.id).length;
      if (params.id === "missing-original" && ordinal === 2) {
        return route.fulfill({ status: 404, json: { error: "fixture source missing" } });
      }
      const expiresAt = Date.now() + (params.id === "foreign-preview" ? 60_000 : -10);
      await route.fulfill({ json: { result: { id: `${params.id}-view-${ordinal}`, expiresAt } } });
    });
    await page.route("**/api/attachment/view?**", async route => {
      const id = new URL(route.request().url()).searchParams.get("id");
      views.push(id);
      if (id === "expired-preview-view-2") return route.fulfill({ contentType: "image/png", body: png });
      await route.fulfill({ status: 404, json: { error: "attachment view not found" } });
    });
    const queued = queuedSnapshot("worker-grant-renewal");
    queued.deferredInputs[0].attachments = ["expired-preview", "foreign-preview", "missing-original", "always-expired"]
      .map(id => ({ id, name: `${id}.png`, type: "image/png" }));
    await page.evaluate(value => window.applyQueueFixtureSnapshot(value), queued);
    const card = page.locator(`.queue-item[data-queue-id="${queueId}"]`);
    await card.locator('img[alt="expired-preview.png"]').waitFor();
    for (const name of ["foreign-preview", "missing-original", "always-expired"]) {
      await card.getByRole("button", { name: `Открыть ${name}.png` }).getByText("Превью недоступно").waitFor();
    }
    const grouped = Object.groupBy(posts, post => post.original);
    assert.deepEqual(Object.fromEntries(Object.entries(grouped).map(([id, list]) => [id, list.length])),
      { "expired-preview": 2, "foreign-preview": 1, "missing-original": 2, "always-expired": 2 });
    assert.equal(new Set(grouped["expired-preview"].map(post => post.commandId)).size, 2);
    assert.ok(posts.every(post => post.traceId === originalId));
    assert.equal(views.length, new Set(views).size);
    assert.ok(!String(views).includes("missing-original-view-2"));
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
  } finally {
    await page.close();
  }
});

test("image-cache pressure preserves both admitted and uncertain preview command IDs", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const admitted of [true, false]) {
    await t.test(admitted ? "accepted result pending" : "initial POST reply lost", async () => {
      const page = await browser.newPage();
      page.setDefaultTimeout(7_000);
      let releaseFirst;
      const held = new Promise(resolve => { releaseFirst = resolve; });
      try {
        await intersectAllThumbnails(page);
        await openQueueFixture(page, { directTransport: true, followSelection: true });
        const posts = [];
        const polls = [];
        let views = 0;
        await page.route("**/api/control", async route => {
          const { action, commandId, params } = route.request().postDataJSON();
          if (action !== "open-attachment" || !params.preview) return route.fallback();
          posts.push(commandId);
          if (!admitted && posts.length === 1) {
            await held;
            return route.abort("failed");
          }
          return route.fulfill({ status: 202, json: { ok: true, pending: true, id: commandId } });
        });
        await page.route("**/api/control/result?**", async route => {
          const id = new URL(route.request().url()).searchParams.get("id");
          polls.push(id);
          if (admitted && polls.length === 1) {
            await held;
            return route.fulfill({ status: 202, json: { ok: true, pending: true, id } });
          }
          return route.fulfill({ json: { ok: true, pending: false, id, result: { id: "pressure-preview" } } });
        });
        await page.route("**/api/attachment/view?id=pressure-preview", route => {
          views += 1;
          return route.fulfill({ contentType: "image/png", body: png });
        });
        const queued = queuedSnapshot("thumbnail-access-under-pressure");
        const original = queued.deferredInputs[0];
        original.attachments = [attachments[0]];
        const pressure = Array.from({ length: 12 }, (_, index) => ({
          ...original, id: `pressure-item-${index}`, clientUserMessageId: `pressure-original-${index}`,
          attachments: Array.from({ length: 8 }, (_, attachmentIndex) => {
            const id = `pressure-${index}-${attachmentIndex}`;
            return { id, name: `${id}.png`, type: "image/png", dataUrl: `data:image/png;base64,${png.toString("base64")}` };
          }),
        }));
        const pending = page.waitForRequest(request => admitted
          ? new URL(request.url()).pathname === "/api/control/result"
          : new URL(request.url()).pathname === "/api/control" && request.postData()?.includes('"open-attachment"'));
        await page.evaluate(value => window.applyQueueFixtureSnapshot(value), queued);
        await pending;
        await page.evaluate(value => window.applyQueueFixtureSnapshot(value), {
          ...queued, version: "detach-pending-preview", deferredInputs: [],
        });
        await page.locator(`.queue-item[data-queue-id="${queueId}"]`).waitFor({ state: "detached" });
        releaseFirst();
        await delay(750);
        assert.equal(posts.length, 1);
        assert.equal(polls.length, admitted ? 1 : 0);
        await page.evaluate(value => window.applyQueueFixtureSnapshot(value), {
          ...queued, version: "populate-image-cache", deferredInputs: pressure,
        });
        await page.waitForFunction(() => [...document.querySelectorAll('.queue-item[data-queue-id^="pressure-item-"] img')]
          .filter(image => image.naturalWidth > 0).length === 96);
        await page.evaluate(value => window.applyQueueFixtureSnapshot(value), {
          ...queued, version: "restore-pending-preview", deferredInputs: [original, ...pressure],
        });
        await page.waitForFunction(id => document.querySelector(`.queue-item[data-queue-id="${id}"] img`)?.naturalWidth > 0, queueId);
        assert.equal(posts.length, admitted ? 1 : 2);
        assert.deepEqual([...new Set(posts)], [posts[0]]);
        assert.deepEqual(polls, admitted ? [posts[0], posts[0]] : [posts[0]]);
        assert.equal(views, 1);
      } finally {
        releaseFirst();
        await page.close();
      }
    });
  }
});

test("the WebView reads preview access once and does not render a late preview into another stream", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5_000);
  try {
    await openQueueFixture(page, { followSelection: true });
    await page.evaluate((dataUrl) => {
      const original = window.__fixtureBridge.postMessage.bind(window.__fixtureBridge);
      const fixture = window.__agentHubFixture;
      fixture.previewAccess = [];
      window.__fixtureBridge.postMessage = (message) => {
        if (!["resolve-attachment", "open-attachment"].includes(message.action)) return original(message);
        fixture.previewAccess.push(message);
        const reply = () => window.dispatchEvent(new MessageEvent("message", { data: {
          type: "agenthub:control-result", id: message.id, ok: true, result: { url: dataUrl },
        } }));
        if (message.params.id === "thumb-x") fixture.releasePreview = reply;
        else reply();
      };
    }, `data:image/png;base64,${png.toString("base64")}`);
    const next = queuedSnapshot("switch-with-thumbnails");
    next.deferredInputs[0].attachments = [attachments[0]];
    next.deferredInputs.push({
      ...next.deferredInputs[0], id: "second-queued-item", clientUserMessageId: "second-original",
      threadId: "thread-b", streamId: "stream-b", attachments: [attachments[1]],
    });
    await page.evaluate((value) => window.applyQueueFixtureSnapshot(value), next);
    await page.waitForFunction(() => typeof window.__agentHubFixture.releasePreview === "function");
    await setSelectedTask(page, "stream-b");
    const second = page.locator('.queue-item[data-queue-id="second-queued-item"]');
    await second.locator("img").waitFor();
    await page.evaluate(() => window.__agentHubFixture.releasePreview());
    assert.equal(await page.locator(`.queue-item[data-queue-id="${queueId}"]:visible`).count(), 0);
    assert.equal(await second.locator("img").getAttribute("alt"), attachments[1].name);
    await setSelectedTask(page, "stream-a");
    await page.locator(`.queue-item[data-queue-id="${queueId}"] img`).waitFor();
    const access = await page.evaluate(() => window.__agentHubFixture.previewAccess);
    assert.deepEqual(access.map(({ action, params }) => [action, params.id, params.clientTraceId]), [
      ["resolve-attachment", "thumb-x", originalId], ["resolve-attachment", "thumb-y", "second-original"],
    ]);
  } finally {
    await page.close();
  }
});

test("cache eviction keeps every visible preview and releases its URL when the card unmounts", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const count = 97;
  try {
    // Make every thumbnail observer intersect regardless of viewport size.
    // All requests, queue nodes and rendering remain owned by the real client.
    await intersectAllThumbnails(page);
    await openQueueFixture(page, { surface: "web", localWeb: true });
    await page.evaluate((pngBytes) => {
      const fetchOriginal = window.fetch.bind(window);
      const create = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      const decode = Image.prototype.decode;
      const state = window.previewEvictionFixture = { urls: [], revoked: [], held: [] };
      window.fetch = (input, init) => new URL(input, location.href).pathname.startsWith("/api/message-attachment/eviction-")
        ? Promise.resolve(new Response(Uint8Array.from(pngBytes), { headers: { "content-type": "image/png" } }))
        : fetchOriginal(input, init);
      URL.createObjectURL = (value) => {
        const url = create(value);
        state.urls.push(url);
        return url;
      };
      URL.revokeObjectURL = (url) => {
        if (state.urls.includes(url)) state.revoked.push(url);
        revoke(url);
      };
      Image.prototype.decode = function () {
        return state.urls.includes(this.src)
          ? new Promise((resolve) => state.held.push(resolve))
          : decode.call(this);
      };
    }, [...png]);
    const next = queuedSnapshot("eviction-envelope");
    const template = next.deferredInputs[0];
    next.deferredInputs = Array.from({ length: Math.ceil(count / 8) }, (_, item) => ({
      ...template, id: `eviction-item-${item}`, clientUserMessageId: `eviction-original-${item}`,
      attachments: Array.from({ length: Math.min(8, count - item * 8) }, (_, index) => {
        const id = `eviction-${item * 8 + index}`;
        return { id, name: `${id}.png`, type: "image/png" };
      }),
    }));
    await page.evaluate((value) => window.applyQueueFixtureSnapshot(value), next);
    await page.waitForFunction((total) => window.previewEvictionFixture.held.length === total, count, { timeout: 7_000 });
    await page.evaluate(() => window.previewEvictionFixture.held.forEach((release) => release()));
    await page.waitForFunction((total) => (
      [...document.querySelectorAll(".queue-item .attachment-image img")]
        .filter((image) => image.naturalWidth > 0).length === total
    ), count, { timeout: 5_000 });
    assert.equal(await page.locator(".queue-item .attachment-loading").count(), 0);
    assert.deepEqual(await page.evaluate(() => window.previewEvictionFixture.revoked), []);
    await page.evaluate((value) => window.applyQueueFixtureSnapshot(value),
      { ...next, version: "eviction-unmounted", deferredInputs: [] });
    await page.waitForFunction(() => window.previewEvictionFixture.revoked.length === 1);
    assert.equal(await page.locator(".queue-item .attachment-image img").count(), 0);
  } finally {
    await page.close();
  }
});

test("changing the source for a queued attachment cancels the old preview without replacing the new image", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  try {
    await openQueueFixture(page, { surface: "web", localWeb: true });
    await page.evaluate((pngBytes) => {
      const fetchOriginal = window.fetch.bind(window);
      const fixture = window.sourceChangeFixture = { requested: [], aborted: 0 };
      window.fetch = (input, init) => {
        const url = new URL(input, location.href);
        if (url.pathname !== "/api/message-attachment/source-change") return fetchOriginal(input, init);
        const source = url.searchParams.get("source");
        fixture.requested.push(source);
        const response = () => new Response(Uint8Array.from(pngBytes), { headers: { "content-type": "image/png" } });
        if (source === "second") return Promise.resolve(response());
        init.signal.addEventListener("abort", () => { fixture.aborted += 1; }, { once: true });
        return new Promise((resolve) => { fixture.release = () => resolve(response()); });
      };
    }, [...png]);
    for (const source of ["first", "second"]) {
      const value = queuedSnapshot(`source-change-${source}`);
      value.deferredInputs[0].attachments = [{
        id: "source-change", name: `${source}.png`, type: "image/png",
        thumbnailUrl: `/api/message-attachment/source-change?preview=1&source=${source}`,
      }];
      await page.evaluate((snapshot) => window.applyQueueFixtureSnapshot(snapshot), value);
      await page.waitForFunction((key) => window.sourceChangeFixture.requested.includes(key), source);
    }
    const image = page.locator(`.queue-item[data-queue-id="${queueId}"] img`);
    await image.waitFor();
    assert.equal(await image.getAttribute("alt"), "second.png");
    assert.equal(await page.evaluate(() => window.sourceChangeFixture.aborted), 1);
    await image.evaluate((node) => {
      window.sourceChangeFixture.current = node;
      window.sourceChangeFixture.release();
    });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await image.evaluate((node) => node === window.sourceChangeFixture.current), true);
  } finally {
    await page.close();
  }
});

test("a queued thumbnail paints while another source generation is held", async (t) => {
  const baselineRoot = process.env.AGENT_HUB_QUEUE_THUMBNAIL_TEST_BASELINE_APP_ROOT;
  const { AttachmentThumbnailService } = await import(baselineRoot
    ? pathToFileURL(path.join(baselineRoot, "src/infrastructure/media/attachment-thumbnail-service.mjs"))
    : "../../src/infrastructure/media/attachment-thumbnail-service.mjs");
  const browser = await launchBrowser();
  const root = await mkdtemp(path.join(os.tmpdir(), "hub547-first-preview-"));
  const page = await browser.newPage();
  let finishOld;
  const held = new Promise(resolve => { finishOld = resolve; });
  let oldStarted;
  const oldReady = new Promise(resolve => { oldStarted = resolve; });
  let oldRead;
  let released = false;
  let generatedBeforeRelease;
  let requests = 0;
  let releaseTimer;
  let targetRead;
  const service = new AttachmentThumbnailService({
    attachmentRoot: root,
    generateThumbnail: async ({ source, target }) => {
      if (path.basename(source) === "held-first.png") {
        oldStarted();
        await held;
      } else {
        generatedBeforeRelease = !released;
      }
      await writeFile(target, png);
    },
  });
  try {
    await openQueueFixture(page, {
      surface: "web", localWeb: true,
      ...(baselineRoot ? { webAppRoot: pathToFileURL(path.join(baselineRoot, "assets/web-app") + "/") } : {}),
    });
    await page.evaluate(() => window.AgentHub.showSelectedTask());
    await Promise.all(["held-first.png", "queued-image.png"].map(name => writeFile(path.join(root, name), png)));
    await page.route(url => url.pathname === "/api/message-attachment/queued-image.png"
      && url.searchParams.get("preview") === "1", route => {
      requests += 1;
      releaseTimer = setTimeout(() => { released = true; finishOld(); }, 1_000);
      targetRead = service.create(path.join(root, "queued-image.png")).then(result => (
        route.fulfill({ contentType: "image/png", path: result.file })
      ));
      return targetRead;
    });
    oldRead = service.create(path.join(root, "held-first.png"));
    await oldReady;
    const next = queuedSnapshot("first-thumbnail-latency");
    next.deferredInputs[0].attachments = [{ id: "queued-image.png", name: "queued-image.png", type: "image/png" }];
    await page.evaluate(({ value, id }) => {
      const card = () => document.querySelector(`.queue-item[data-queue-id="${id}"]`);
      const hasVisibleImage = () => {
        const image = card()?.querySelector("img");
        return image?.naturalWidth > 0 && image.getBoundingClientRect().width > 0;
      };
      const sample = () => {
        if (!hasVisibleImage()) { requestAnimationFrame(sample); return; }
        requestAnimationFrame(() => {
          if (hasVisibleImage()) window.firstQueuedImageMs = performance.now() - window.queuedCardAt;
          else sample();
        });
      };
      const observer = new MutationObserver(() => {
        if (!card()) return;
        window.queuedCardAt ??= performance.now();
        observer.disconnect();
        requestAnimationFrame(sample);
      });
      observer.observe(document.querySelector("[data-queue]"), { childList: true, subtree: true });
      window.applyQueueFixtureSnapshot(value);
    }, { value: next, id: queueId });
    try {
      await page.waitForFunction(() => Number.isFinite(window.firstQueuedImageMs), null, { timeout: 8_000 });
    } catch (error) {
      const card = await page.locator(`.queue-item[data-queue-id="${queueId}"]`).evaluateAll(cards => cards.map(node => ({
        visible: node.getBoundingClientRect().height > 0,
        image: node.querySelector("img")?.naturalWidth,
        observed: Number.isFinite(window.queuedCardAt),
      })));
      t.diagnostic(JSON.stringify({ requests, released, generatedBeforeRelease, card }));
      throw error;
    }
    const cardToImageMs = await page.evaluate(() => window.firstQueuedImageMs);
    assert.equal(requests, 1);
    t.diagnostic(JSON.stringify({ variant: baselineRoot ? "published-2.1.24" : "candidate", cardToImageMs, generatedBeforeRelease, requests }));
    if (!baselineRoot) assert.equal(generatedBeforeRelease, true);
  } finally {
    clearTimeout(releaseTimer);
    finishOld();
    await Promise.allSettled([oldRead, targetRead]);
    await page.close();
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
