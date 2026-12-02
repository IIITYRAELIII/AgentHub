import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TaskReadStateStore, taskHasUnreadAnswer } from "../../src/infrastructure/persistence/task-read-state-store.mjs";
import { DesktopReadModelService } from "../../src/interfaces/desktop/desktop-read-model-service.mjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("a cold Stream opens its shell while selection and history responses are held", { timeout: 30000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const released = Promise.withResolvers();
  const dispatched = Promise.withResolvers();
  const requests = new Map();
  const historyRequests = [];
  const traceEvents = [];
  try {
    page.on("request", request => {
      if (request.url().endsWith("/api/command-trace/client-events")) traceEvents.push(...request.postDataJSON().events);
    });
    const assetOverrides = process.env.AGENT_HUB_TEST_CLIENT_ASSET
      ? { "hub-client.js": await readFile(process.env.AGENT_HUB_TEST_CLIENT_ASSET, "utf8") } : {};
    const errors = await openFixture(page, { surface: "web", assetOverrides });
    await page.route(url => url.pathname === "/api/control", async route => {
      const { action, params, clientHttpRequestId } = route.request().postDataJSON();
      if (params.streamId !== "stream-b" || !["select-task", "task-history"].includes(action)) return route.fallback();
      if (action === "task-history") historyRequests.push(params);
      if (!requests.has(action)) requests.set(action, {
        traceId: params.clientTraceId, clientHttpRequestId, url: route.request().url(),
      });
      if (requests.size === 2) dispatched.resolve();
      await released.promise;
      await route.fulfill({
        headers: { "Server-Timing": `hub-${action === "select-task" ? "control" : "history"};desc="${clientHttpRequestId}"` },
        json: { ok: true, result: action === "select-task" ? { snapshotDeferred: true } : {
        provider: "codex", streamId: "stream-b", threadId: "thread-b",
        start: 0, end: 1, total: 1, nextBefore: null, version: "late-b",
        items: [{ id: "late-final-b", status: "completed", prompt: "Late B question", answer: "Late B answer" }],
      } } }).catch(() => {});
    });
    await page.locator('[data-stream-task-id="stream-b"]:visible').first().click();
    await dispatched.promise;
    const pane = page.locator("[data-chat-pane]");
    await page.waitForFunction(() => document.querySelector("[data-chat-pane]")?.dataset.streamChatTaskId === "stream-b",
      null, { timeout: 2000 });
    assert.equal(await pane.getAttribute("data-stream-chat-task-id"), "stream-b");
    assert.equal(new URL(page.url()).hash, "#/chat/stream/stream-b");
    assert.equal(await page.locator("[data-history-loader][data-loading]:visible").count(), 1);
    assert.equal(await pane.getByText("Late B answer").count(), 0);
    const selection = requests.get("select-task");
    assert.ok(selection.traceId);
    assert.equal(selection.traceId, requests.get("task-history").traceId);
    assert.ok(selection.clientHttpRequestId);
    assert.equal(new URL(selection.url).searchParams.get("controlTrace"), selection.clientHttpRequestId);
    const refreshWhileCold = async (version, completed = false) => {
      const snapshotReply = page.waitForResponse(response => new URL(response.url()).pathname === "/api/snapshot",
        { timeout: 7000 });
      await page.evaluate(({ version, completed }) => {
        const fixture = window.__agentHubFixture;
        const tasks = completed ? fixture.snapshot.tasks.map(task => task.streamId === "stream-b"
          ? { ...task, lastAnswerTurnId: "late-final-b", lastAnswerAt: "2026-11-29T20:00:00.000Z" }
          : task) : fixture.snapshot.tasks;
        fixture.snapshot = { ...fixture.snapshot, version, tasks };
        window.emit("connection:retry", {});
      }, { version, completed });
      assert.equal((await (await snapshotReply).json()).version, version);
    };
    await refreshWhileCold("snapshot-during-cold-selection");
    await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const trace = window.AgentHubCommandTrace;
      while (trace.diagnostics().pending || trace.diagnostics().flushing) {
        await trace.flush();
        if (trace.diagnostics().failedBatches) throw new Error("fixture trace reporter failed");
        if (trace.diagnostics().flushing) await new Promise(requestAnimationFrame);
      }
    });
    assert.ok(traceEvents.some(event => event.commandId === selection.traceId
      && event.metadata?.action === "stream-shell-paint" && event.outcome === "succeeded"));
    assert.equal(historyRequests.length, 1, "the unchanged snapshot must not dispatch a second cold page");
    const notificationRead = page.waitForRequest(request => {
      if (new URL(request.url()).pathname !== "/api/control") return false;
      const body = request.postDataJSON();
      return body?.action === "task-history" && body.params?.streamId === "stream-b"
        && body.params.coldHistory !== true;
    }, { timeout: 7000 });
    await refreshWhileCold("answer-completed-during-cold-selection", true);
    await notificationRead;
    const abortedHistory = page.waitForEvent("requestfailed", {
      predicate: request => request.url().includes("/api/control")
        && request.postDataJSON()?.action === "task-history"
        && request.postDataJSON()?.params.streamId === "stream-b"
        && request.postDataJSON()?.params.coldHistory === true,
      timeout: 3000,
    });
    await page.locator('[data-stream-task-id="stream-a"]:visible').first().click();
    await page.waitForFunction(() => document.querySelector("[data-chat-pane]")?.dataset.streamChatTaskId === "stream-a");
    await abortedHistory;
    released.resolve();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await pane.getAttribute("data-stream-chat-task-id"), "stream-a");
    assert.equal(await pane.getByText("Late B answer").count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    released.resolve();
    await browser.close();
  }
});

for (const [shape, mobile] of [["ordinary", false], ["heavy", false], ["ordinary", true]]) {
  test(`cold ${shape} ${mobile ? "mobile" : "desktop"} chat displays its full exchange and confirms read before selection reply`,
    { timeout: 30000 }, async () => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "hub-cold-selection-"));
      const readStateStore = new TaskReadStateStore({ dataDir: directory });
      const browser = await launchBrowser();
      let releaseSelection;
      let selectionTimer;
      let stage = "initialize";
      let page;
      const completedAt = "2026-11-09T10:00:00.000Z";
      const sourceSnapshot = snapshot();
      const service = new DesktopReadModelService({
        resolveReadTask: ({ provider, threadId }) => sourceSnapshot.tasks.find(task => (
          task.provider === provider && task.threadId === threadId
        )),
        readStateStore, trustedDeviceUserId: () => "local", hasUnread: taskHasUnreadAnswer,
        lastTaskMessage: task => task.threadId === "thread-b" ? {
          provider: "codex", threadId: "thread-b", turnId: "final-b", terminalRevision: 1,
          updatedAt: completedAt,
        } : null,
        snapshot: ({ projectTask = value => value } = {}) => ({ ...sourceSnapshot,
          tasks: sourceSnapshot.tasks.map(task => projectTask(task.threadId === "thread-b"
            ? { ...task, lastAnswerAt: completedAt, lastAnswerTurnId: "final-b" } : task)),
        }),
      });
      try {
        await readStateStore.initialize();
        const initial = await service.snapshot();
        page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 }
          : { width: 1440, height: 1000 } });
        const traceBatches = [];
        page.on("request", request => {
          if (request.url().endsWith("/api/command-trace/client-events")) traceBatches.push(request.postDataJSON());
        });
        page.setDefaultTimeout(5000);
        const assetOverrides = process.env.AGENT_HUB_TEST_CLIENT_ASSET
          ? { "hub-client.js": await readFile(process.env.AGENT_HUB_TEST_CLIENT_ASSET, "utf8") } : {};
        const errors = await openFixture(page, { fixtureSnapshot: initial, surface: "web", assetOverrides });
        stage = "open";
        if (mobile) {
          await page.locator('[data-mobile-dialogs-tab="chat"]').click();
          await page.locator("[data-mobile-stream-switch]").click();
        }
        const performanceSession = await page.context().newCDPSession(page);
        await performanceSession.send("Performance.enable");
        const count = shape === "heavy" ? 20 : 2;
        const history = { provider: "codex", threadId: "thread-b", streamId: "stream-b",
          start: 0, end: count, total: count, nextBefore: null, version: `cold-${shape}`,
          items: Array.from({ length: count }, (_, index) => ({
            id: index === count - 1 ? "final-b" : `old-${index}`, completed: true,
            status: "completed", terminalRevision: 1, completedAt,
            prompt: index === count - 1 ? "Latest exact user request" : `Earlier request ${index}\n${"user text ".repeat(shape === "heavy" ? 1000 : 1)}`,
            answer: index === count - 1 ? `Full final beginning\n${"complete final ".repeat(1000)}\nFull final ending`
              : `Earlier answer ${index}\n${"answer text ".repeat(shape === "heavy" ? 3000 : 1)}`,
          })),
        };
        const measurements = { shape, mobile, requests: [], selectionReleased: false, read: null };
        const selection = new Promise(resolve => { releaseSelection = resolve; });
        const reply = (route, result) => route.fulfill({ status: 200, contentType: "application/json",
          body: JSON.stringify({ ok: true, result }) });
        let historyRequests = 0;
        await page.route(url => url.pathname === "/api/control", async route => {
          const { action, params } = route.request().postDataJSON();
          if (action === "select-task" && params?.streamId === "stream-a") return reply(route, initial);
          if (params?.streamId !== "stream-b") return route.fallback();
          measurements.requests.push({ action, bytes: route.request().postDataBuffer().length,
            clientTraceId: params.clientTraceId ?? null, observedAtMs: performance.now() });
          if (action === "select-task" || action === "open-task") {
            await selection;
            measurements.selectionReleased = true;
            return reply(route, action === "open-task" ? { history, snapshot: initial }
              : params.deferSnapshot ? { selectionChanged: true, snapshotDeferred: true } : initial);
          }
          if (action === "task-history") {
            historyRequests += 1;
            // The exact local page is immediately available. Later provider
            // refresh remains held by the harness, independently of selection.
            if (historyRequests > 1) await selection;
            return reply(route, history);
          }
          if (action === "mark-task-read") {
            measurements.read = params.final;
            return reply(route, await service.markTaskRead(params));
          }
          return route.fallback();
        });
        if (mobile) assert.match(await page.locator('[data-mobile-stream-id="stream-b"]:visible').first().getAttribute("aria-label"), /Новое/u);
        else assert.equal(await page.locator('[data-stream-task-id="stream-b"][data-answer-ready]:visible').count(), 1);
        stage = "click";
        const beforeMetrics = await performanceSession.send("Performance.getMetrics");
        const beforeUsage = process.resourceUsage();
        await page.evaluate(() => {
          window.__coldLongTasks = { count: 0, totalMs: 0, maxMs: 0 };
          window.__coldLongTaskObserver = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
              const value = window.__coldLongTasks;
              value.count += 1;
              value.totalMs += entry.duration;
              value.maxMs = Math.max(value.maxMs, entry.duration);
            }
          });
          window.__coldLongTaskObserver.observe({ type: "longtask", buffered: false });
        });
        const started = performance.now();
        selectionTimer = setTimeout(releaseSelection, 3500);
        await page.locator(mobile ? '[data-mobile-stream-id="stream-b"]'
          : '[data-stream-task-id="stream-b"]:visible').first().click();
        stage = "exchange";
        const userCard = page.locator('[data-chat-pane] [data-role="user"][data-turn-id="final-b"]').first();
        await userCard.waitFor();
        assert.ok((await userCard.textContent()).includes("Latest exact user request"));
        const finalCard = page.locator('[data-chat-pane] [data-role="agent"][data-turn-id="final-b"]').first();
        await finalCard.waitFor();
        const finalText = await finalCard.textContent();
        assert.ok(finalText.includes("Full final beginning") && finalText.includes("Full final ending"));
        measurements.fullExchangeMs = performance.now() - started;
        stage = "read-clear";
        assert.equal(measurements.read, null);
        await page.locator('[data-chat-answer-list] [data-ready-turn="final-b"]').click();
        await page.waitForFunction(() => !document.querySelector('[data-stream-task-id="stream-b"]').hasAttribute("data-answer-ready"));
        measurements.clearMs = performance.now() - started;
        await page.evaluate(async () => {
          const trace = window.AgentHubCommandTrace;
          while (trace.diagnostics().pending || trace.diagnostics().flushing) {
            await trace.flush();
            if (trace.diagnostics().failedBatches) throw new Error("fixture trace reporter failed");
            if (trace.diagnostics().flushing) await new Promise(requestAnimationFrame);
          }
        });
        const selectionRequest = measurements.requests.find(value => value.action === "select-task");
        const historyRequest = measurements.requests.find(value => value.action === "task-history");
        assert.ok(selectionRequest?.clientTraceId);
        assert.equal(historyRequest.clientTraceId, selectionRequest.clientTraceId,
          "independent history and ordered selection retain one navigation trace identity");
        const joined = traceBatches.flatMap(batch => batch.events).filter(event => event.commandId === selectionRequest.clientTraceId);
        const applied = joined.find(event => event.metadata?.action === "history-page-apply" && event.outcome === "succeeded");
        assert.ok(applied, "the original navigation identity joins actual history application work");
        assert.ok(applied.monotonicDurationMs >= 0);
        const paint = joined.find(event => event.commandId === selectionRequest.clientTraceId
          && event.metadata?.action === "history-page-paint" && event.outcome === "succeeded");
        assert.ok(paint, `the exact navigation trace must join a confirmed visible page paint: ${JSON.stringify({
          commandId: selectionRequest.clientTraceId,
          paints: traceBatches.flatMap(batch => batch.events).filter(event => event.metadata?.action === "history-page-paint")
            .map(event => ({ commandId: event.commandId, outcome: event.outcome, metadata: event.metadata })),
          reporter: await page.evaluate(() => window.AgentHubCommandTrace.diagnostics()),
        })}`);
        assert.ok(paint.observedAtMs >= applied.observedAtMs);
        assert.ok(joined.some(event => event.metadata?.action === "task-history" && event.outcome === "succeeded"));
        assert.ok(joined.some(event => event.metadata?.action === "select-task" && event.outcome === "started"));
        assert.equal(joined.some(event => event.metadata?.action === "select-task" && event.outcome === "succeeded"), false);
        measurements.traceJoin = { commandId: selectionRequest.clientTraceId, paintMs: paint.monotonicDurationMs,
          applyWorkMs: applied.monotonicDurationMs,
          stages: joined.map(event => ({ stage: event.stage, action: event.metadata?.action, outcome: event.outcome,
            observedAtMs: event.observedAtMs ?? event.timing?.clientAckAtMs, startedAtMs: event.metadata?.startedAtMs,
            durationMs: event.monotonicDurationMs })),
          snapshotApplication: "Cold history is applied with skipSnapshot; the independent selection reply remains held.",
          loadedAssetMarker: paint.metadata.clientAssetRevision, paintedStream: paint.metadata.streamId,
          selectionReplyStillHeld: !measurements.selectionReleased,
          qualification: "Actual loaded fixture client/DOM; selection transport is deliberately held. Not production queue/SQLite latency." };
        measurements.historyResponseBytes = Buffer.byteLength(JSON.stringify(history));
        measurements.driverTimingQualification = "fullExchangeMs/clearMs include Playwright driver waits; traceJoin uses the executing browser clock. Spans overlap and are not additive.";
        const afterUsage = process.resourceUsage();
        const afterMetrics = await performanceSession.send("Performance.getMetrics");
        const metric = (value, name) => value.metrics.find(item => item.name === name)?.value ?? null;
        measurements.renderer = {
          taskWorkMs: 1000 * (metric(afterMetrics, "TaskDuration") - metric(beforeMetrics, "TaskDuration")),
          scriptWorkMs: 1000 * (metric(afterMetrics, "ScriptDuration") - metric(beforeMetrics, "ScriptDuration")),
          heapBeforeBytes: metric(beforeMetrics, "JSHeapUsedSize"),
          heapAfterBytes: metric(afterMetrics, "JSHeapUsedSize"),
          nodesAfter: metric(afterMetrics, "Nodes"),
          longTasks: await page.evaluate(() => window.__coldLongTasks),
        };
        measurements.testProcess = {
          cpuUserMs: (afterUsage.userCPUTime - beforeUsage.userCPUTime) / 1000,
          cpuSystemMs: (afterUsage.systemCPUTime - beforeUsage.systemCPUTime) / 1000,
          maxRSSKiB: afterUsage.maxRSS,
          fileReadOperations: afterUsage.fsRead - beforeUsage.fsRead,
          fileWriteOperations: afterUsage.fsWrite - beforeUsage.fsWrite,
          qualification: "Test Node process counters, not Hub process or wire/SQLite byte attribution",
        };
        await page.evaluate(() => window.__coldLongTaskObserver.disconnect());
        if (process.env.AGENT_HUB_UI_EVIDENCE_DIR) {
          const evidence = process.env.AGENT_HUB_UI_EVIDENCE_DIR;
          await mkdir(evidence, { recursive: true });
          const name = `${shape}-${mobile ? "mobile" : "desktop"}`;
          await page.screenshot({ path: path.join(evidence, `${name}.png`) });
          await writeFile(path.join(evidence, `${name}.json`), JSON.stringify(measurements, null, 2));
        }
        console.log(JSON.stringify(measurements));
        assert.equal(measurements.selectionReleased, false, "ready history and read ACK must not wait for the selection reply");
        assert.deepEqual(measurements.read, initial.tasks[1].latestFinal);
        assert.equal(await page.locator('[data-activity-task-id="stream-b"][data-answer-ready]').count(), 0);
        assert.equal(await page.locator('[data-role="user"]').count(), count);
        assert.equal((await service.snapshot()).tasks[1].unread, false);
        assert.deepEqual(errors, []);
        if (!mobile && shape === "ordinary") {
          // A late successful selection cannot navigate back over a newer
          // user choice, even though its history was already painted early.
          await page.locator('[data-stream-task-id="stream-a"]:visible').first().click();
          await page.waitForFunction(() => document.querySelector('[data-chat-pane]')?.dataset.streamChatTaskId === "stream-a");
          const replyReceived = page.waitForResponse(response => {
            if (new URL(response.url()).pathname !== "/api/control") return false;
            const body = response.request().postDataJSON();
            return body.action === "select-task" && body.params.streamId === "stream-b";
          });
          releaseSelection();
          await (await replyReceived).finished();
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.equal(await page.locator('[data-chat-pane]').getAttribute("data-stream-chat-task-id"), "stream-a");
        }
        releaseSelection();
        await page.waitForFunction(() => !document.querySelector('[data-provider-connection-retry]')?.disabled);
      } catch (error) {
        console.error(JSON.stringify({ shape, mobile, stage, state: page && !page.isClosed()
          ? await page.evaluate(() => ({ view: document.documentElement.dataset.view,
            pane: document.querySelector('[data-chat-pane]')?.dataset.streamChatTaskId,
            toasts: window.__toastHistory })) : null }));
        throw error;
      } finally {
        clearTimeout(selectionTimer);
        releaseSelection?.();
        await browser.close();
        readStateStore.close();
        await rm(directory, { recursive: true, force: true });
      }
    });
}

test("opening and reloading a Stream URL paints its local page before the ordered selection reply",
  { timeout: 30000 }, async () => {
    const browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const selections = [];
    const reads = [];
    const previews = [Promise.withResolvers(), Promise.withResolvers()];
    const previewReplies = [];
    const pageHistory = {
      provider: "codex", streamId: "stream-b", threadId: "thread-b",
      start: 20, end: 50, total: 50, nextBefore: 20, version: "direct-route-latest",
      items: Array.from({ length: 30 }, (_, index) => ({
        id: "route-turn-" + index, status: "completed",
        prompt: "Route question " + index, answer: "Route answer " + index,
        ...(index === 29 ? { messages: [{
          role: "user", itemId: "route-screenshot-request", text: "Route question 29",
          attachments: [{ name: "history.png", type: "image/png", thumbnailUrl: "/held-history-thumbnail.png" }],
        }] } : {}),
      })),
    };
    try {
      const errors = await openFixture(page, {
        surface: "web", initialHash: "#/chat/stream/stream-b",
        holdRecoveryAuthority: true, expectedTaskId: null,
      });
      await page.route("**/held-history-thumbnail.png", async route => {
        const reply = Promise.withResolvers();
        previews[previewReplies.length].resolve(reply);
        previewReplies.push(reply);
        await reply.promise;
        await route.fulfill({
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
        }).catch(() => {});
      });
      await page.route(url => url.pathname === "/api/control", async route => {
        const { action, params } = route.request().postDataJSON();
        if (params?.streamId !== "stream-b") return route.fallback();
        if (action === "open-task" || action === "select-task") {
          const reply = Promise.withResolvers();
          selections.push({ action, params, reply });
          await reply.promise;
          await route.fulfill({ json: { ok: true, result: action === "open-task"
            ? { history: pageHistory, snapshotDeferred: true } : { snapshotDeferred: true } } }).catch(() => {});
        } else if (action === "task-history" && params.coldHistory === true) {
          reads.push(params);
          await route.fulfill({ json: { ok: true, result: pageHistory } });
        } else if (action === "task-history") {
          await route.fulfill({ json: { ok: true, result: { ...pageHistory, notModified: true, items: [] } } });
        } else {
          await route.fallback();
        }
      });

      for (let visit = 0; visit < 2; visit += 1) {
        if (visit) await page.reload({ waitUntil: "load" });
        await page.waitForFunction(() => {
          window.__releaseComposerRecoveryAuthority?.();
          return window.AgentHub?.composerRecoveryDiagnostics()?.restored === true;
        });
        await page.waitForFunction(() => document.querySelectorAll("[data-chat-log] [data-item-id]").length === 40,
          null, { timeout: 5000 });
        const pane = page.locator("[data-chat-pane]");
        assert.equal(await pane.getAttribute("data-stream-chat-task-id"), "stream-b");
        assert.ok(await pane.getByText("Route answer 29", { exact: true }).isVisible());
        const thumbnail = pane.locator('img[alt="history.png"]');
        assert.equal(await thumbnail.getAttribute("loading"), "lazy");
        await thumbnail.scrollIntoViewIfNeeded();
        await thumbnail.waitFor({ state: "visible" });
        assert.equal(await thumbnail.evaluate(img => img.naturalWidth), 0);
        const previewResponse = page.waitForResponse(response => response.url().endsWith("/held-history-thumbnail.png"));
        const preview = await previews[visit].promise;
        preview.resolve();
        await previewResponse;
        assert.equal(selections.length, visit + 1);
        assert.equal(reads.length, visit + 1);
        assert.equal(selections[visit].action, "select-task");
        assert.equal(selections[visit].params.deferSnapshot, true);
        assert.ok(reads[visit].clientTraceId);
        assert.equal(reads[visit].clientTraceId, selections[visit].params.clientTraceId);
        const selectionResponse = page.waitForResponse(response => response.request().postDataJSON()?.action === "select-task");
        selections[visit].reply.resolve();
        await selectionResponse;
      }
      assert.deepEqual(errors, []);
    } finally {
      for (const { reply } of selections) reply.resolve();
      for (const reply of previewReplies) reply.resolve();
      await browser.close();
    }
  });

for (const prioritySource of ["initial snapshot", "selection response", "deferred snapshot"])
  test(`a cold Stream paints its page and opens a missing priority answer from the ${prioritySource}`,
  { timeout: 15000 }, async () => {
    const browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const releaseSelection = Promise.withResolvers();
    const releaseAddressed = Promise.withResolvers();
    const initial = snapshot();
    const task = initial.tasks.find(task => task.streamId === "stream-b");
    const priority = { provider: task.provider, threadId: task.threadId, turnId: "priority-turn",
      revision: 1, completedAt: "2026-11-09T10:00:00Z" };
    Object.assign(task, { unread: true, priorityFinal: priority, latestFinal: priority });
    const selected = structuredClone(initial);
    selected.version = "selected-priority-stream";
    for (const entry of selected.tasks) entry.selected = entry.streamId === task.streamId;
    if (prioritySource !== "initial snapshot") {
      Object.assign(task, { unread: false, priorityFinal: null, latestFinal: null });
    }
    const history = {
      provider: task.provider, streamId: task.streamId, threadId: task.threadId,
      start: 0, end: 1, total: 1, version: "before-priority",
      items: [{ id: "previous-turn", status: "completed", completedAt: "2026-11-09T09:00:00Z",
        answer: "First page answer" }],
    };
    const focusedTurn = { provider: priority.provider, taskThreadId: priority.threadId, turnThreadId: priority.threadId,
      turnId: priority.turnId, terminalRevision: priority.revision, completedAt: priority.completedAt,
      status: "completed", answer: "Exact priority answer" };
    const addressedHistory = { ...history, end: 2, total: 2, version: "exact-priority",
      items: [...history.items, { id: priority.turnId, status: focusedTurn.status, answer: focusedTurn.answer,
        completedAt: priority.completedAt, terminalRevision: priority.revision }] };
    const reads = [];
    let coldTraceId;
    try {
      const errors = await openFixture(page, {
        surface: "web", initialHash: "#/chat/stream/stream-b", expectedTaskId: null,
        holdRecoveryAuthority: true, fixtureSnapshot: initial,
      });
      await page.route(url => url.pathname === "/api/control", async route => {
        const { action, params } = route.request().postDataJSON();
        if (params?.streamId !== task.streamId) return route.fallback();
        const reply = result => route.fulfill({ json: { ok: true, result } });
        if (action === "select-task") {
          await releaseSelection.promise;
          if (prioritySource === "deferred snapshot") {
            await page.evaluate(value => { window.__agentHubFixture.snapshot = value; }, selected);
            return reply({ snapshotDeferred: true });
          }
          return reply(selected);
        }
        if (action === "task-history") {
          if (params.coldHistory) coldTraceId = params.clientTraceId;
          return reply(history);
        }
        if (action === "open-turn") {
          await releaseAddressed.promise;
          return reply({ snapshot: selected, history: addressedHistory, focusedTurn });
        }
        if (action === "mark-task-read") {
          reads.push(params.final);
          return reply({ marked: true, final: priority, cursor: {
            answerTurnId: priority.turnId, answerRevision: priority.revision,
            answerAtMs: Date.parse(priority.completedAt),
          } });
        }
        return route.fallback();
      });
      await page.waitForFunction(() => {
        window.__releaseComposerRecoveryAuthority?.();
        return window.AgentHub?.composerRecoveryDiagnostics()?.restored === true;
      });
      const log = page.locator("[data-chat-log]");
      await log.getByText("First page answer", { exact: true }).waitFor({ state: "visible", timeout: 5000 });
      const exact = log.getByText("Exact priority answer", { exact: true });
      assert.equal(await exact.count(), 0);
      assert.deepEqual(reads, []);
      const request = page.waitForRequest(req => req.method() === "POST"
        && req.postDataJSON()?.action === "open-turn", { timeout: 4500 });
      releaseSelection.resolve();
      const { params } = (await request).postDataJSON();
      assert.equal(params.provider, priority.provider);
      assert.equal(params.streamId, task.streamId);
      assert.equal(params.taskThreadId, priority.threadId);
      assert.equal(params.turnThreadId, priority.threadId);
      assert.equal(params.turnId, priority.turnId);
      assert.equal(params.answerRevision, priority.revision);
      assert.ok(coldTraceId);
      assert.equal(params.clientTraceId, coldTraceId);
      assert.deepEqual(reads, []);
      const ack = page.waitForResponse(response => response.request().method() === "POST"
        && response.request().postDataJSON()?.action === "mark-task-read", { timeout: 5000 });
      releaseAddressed.resolve();
      await exact.waitFor({ state: "visible", timeout: 5000 });
      await ack;
      assert.deepEqual(reads.map(({ turnId, revision }) => [turnId, revision]), [[priority.turnId, priority.revision]]);
      assert.deepEqual(errors, []);
    } finally {
      releaseSelection.resolve();
      releaseAddressed.resolve();
      await browser.close();
    }
  });

test("a short live projection cannot shrink the first history window", { timeout: 15000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    const errors = await openFixture(page, { surface: "web" });
    const counts = await page.evaluate(() => {
      const messages = Array.from({ length: 48 }, (_, index) => ({
        id: "history-" + index, itemId: "history-" + index, role: "agent", text: "History answer " + index,
      }));
      const log = document.querySelector("[data-chat-log]");
      const count = () => log.querySelectorAll("[data-item-id]").length;
      window.AgentHub.setMessages("stream-a", []);
      window.AgentHub.setMessagesPreservingScroll("stream-a", messages.slice(6, 11));
      const first = count();
      window.AgentHub.setMessagesPreservingScroll("stream-a", messages.slice(3, 11));
      const extended = count();
      window.AgentHub.setMessagesPreservingScroll("stream-a", messages);
      return { first, extended, latest: count(), newest: Array.from(log.querySelectorAll("[data-item-id]")).at(-1)?.dataset.itemId };
    });
    assert.deepEqual(counts, { first: 5, extended: 8, latest: 40, newest: "history-47" });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
