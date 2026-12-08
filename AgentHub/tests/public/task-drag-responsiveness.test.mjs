import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const movedTask = {
  id: "board-drag", taskNumber: "HUB-DRAG", title: "Move without duplicate",
  bucket: "backlog", workspaceId: null, workflowStatus: "new", status: "open",
  revision: 1, attachments: [], checklist: [],
};

async function dropTask(page, destination) {
  return page.evaluate(({ task, targetSelector }) => {
    const transfer = new DataTransfer();
    transfer.setData(window.AgentHubTaskReferences.MIME, JSON.stringify({
      kind: "task", taskId: task.id, title: task.title,
    }));
    const started = performance.now();
    document.querySelector(targetSelector).dispatchEvent(new DragEvent("drop", {
      bubbles: true, cancelable: true, dataTransfer: transfer,
    }));
    return performance.now() - started;
  }, { task: movedTask, targetSelector: destination });
}

test("Task reference appears while the target Stream history has not answered", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await openFixture(page);
    await page.evaluate(() => {
      const send = window.__agentHubVscode.postMessage;
      window.__heldNavigation = [];
      window.__agentHubVscode.postMessage = (message) => {
        if (message.action === "select-task") { window.__heldNavigation.push(message); return; }
        send(message);
      };
    });
    const duration = await dropTask(page, '[data-stream-task-id="stream-b"]');
    assert.ok(duration < 1_000, `local drop took ${duration} ms`);
    assert.equal(await page.locator("[data-attachments] .attachment-task-reference").count(), 1);
    assert.equal(await page.evaluate(() => window.__heldNavigation.length), 1);
    assert.match(await page.locator("[data-attachments]").textContent(), /Move without duplicate/u);
  } finally { await browser.close(); }
});

for (const accepted of [true, false]) {
  test(`Dashboard drop immediately shows pending and clears on ${accepted ? "confirmed move" : "rejection"}`, { timeout: 30_000 }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage();
      await page.addInitScript(() => localStorage.setItem("agent-hub.dashboard.view", "workspaces"));
      const initial = snapshot();
      initial.boardTasks = [movedTask];
      await openFixture(page, { fixtureSnapshot: initial });
      await page.evaluate(() => {
        document.documentElement.dataset.view = "dashboard";
        const columns = document.querySelector("[data-task-board-status-columns]");
        window.__boardRebuilds = 0;
        const observer = new MutationObserver(records => { window.__boardRebuilds += records.length; });
        observer.observe(columns, { childList: true });
        const send = window.__agentHubVscode.postMessage;
        window.__heldBoardMoves = [];
        window.__agentHubVscode.postMessage = (message) => {
          if (message.action === "board-task-move") { window.__heldBoardMoves.push(message); return; }
          send(message);
        };
      });
      const duration = await dropTask(page, '[data-board-destination="notes"]');
      assert.ok(duration < 1_000, `pending feedback took ${duration} ms`);
      const card = page.locator('[data-board-destination="backlog"] [data-board-task-id="board-drag"]');
      assert.equal(await card.getAttribute("aria-busy"), "true");
      assert.equal(await card.locator("[data-board-task-pending]").textContent(), "Сохраняется…");
      assert.equal(await card.getAttribute("data-board-task-movable"), null);
      await page.evaluate(() => { window.__boardRebuilds = 0; });
      await dropTask(page, '[data-board-destination="notes"]');
      assert.equal(await page.evaluate(() => window.__heldBoardMoves.length), 1);
      const next = { ...initial, version: "confirmed-move", boardTasks: [{ ...movedTask, bucket: "notes", revision: 2 }] };
      await page.evaluate(({ ok, result }) => {
        const message = window.__heldBoardMoves[0];
        if (ok) window.__agentHubFixture.snapshot = result;
        window.dispatchEvent(new MessageEvent("message", { data: {
          type: "agenthub:control-result", id: message.id, ok, result: {
            view: "task-board", boardTasks: result.boardTasks,
            workspaces: result.workspaces, boardLayout: result.boardLayout,
          },
          error: ok ? "" : "Перенос отклонён",
        } }));
      }, { ok: accepted, result: next });
      await page.waitForFunction(() => !document.querySelector('[data-board-task-id="board-drag"][aria-busy="true"]'));
      const destination = accepted ? "notes" : "backlog";
      assert.equal(await page.locator(`[data-board-destination="${destination}"] [data-board-task-id="board-drag"]`).count(), 1,
        await page.evaluate(() => JSON.stringify({
          cards: [...document.querySelectorAll('[data-board-task-id="board-drag"]')].map(card => ({
            column: card.closest("[data-board-destination]")?.dataset.boardDestination, text: card.textContent,
          })), toasts: window.__toastHistory,
        })));
      assert.equal(await page.locator('[data-board-task-id="board-drag"] [data-board-task-pending]').count(), 0);
      assert.equal(await page.evaluate(() => window.__heldBoardMoves.length), 1);
      assert.equal(await page.evaluate(() => window.__boardRebuilds), accepted ? 1 : 0,
        "clearing pending does not rebuild the board after applying the result");
    } finally { await browser.close(); }
  });
}

test("Dashboard move traces survive a collector outage and distinguish the session retry", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => localStorage.setItem("agent-hub.dashboard.view", "workspaces"));
    const initial = { ...snapshot(), boardTasks: [movedTask] };
    await openFixture(page, { surface: "web", fixtureSnapshot: initial });
    const attempts = [];
    await page.route(/\/api\/control(?:\?|$)/u, async route => {
      const request = route.request();
      const payload = request.postDataJSON();
      if (payload?.action !== "board-task-move") return route.fallback();
      attempts.push({ commandId: payload.commandId, traceId: payload.params.clientTraceId,
        wire: payload.clientHttpRequestId, query: new URL(request.url()).searchParams.get("controlTrace") });
      if (attempts.length === 1) return route.fulfill({ status: 401, json: { ok: false } });
      await route.fulfill({ json: { ok: true, result: { view: "task-board", workspaces: initial.workspaces,
        boardLayout: initial.boardLayout, boardTasks: [{ ...movedTask, bucket: "notes", revision: 2 }],
      } } });
    });
    const restored = [];
    await page.route("**/api/command-trace/client-events", async route => {
      restored.push(...route.request().postDataJSON().events);
      await route.fulfill({ json: { ok: true } });
    });
    await page.evaluate(async () => {
      const trace = window.AgentHubCommandTrace;
      trace.bindReporter(async () => {});
      document.querySelector('[data-view-button="dashboard"]').click();
      for (let n = 0; n < 20 && trace.diagnostics().pending; n++) await trace.flush();
      window.refreshCount = 0;
      window.AgentHubBrowserDevice = { ...window.AgentHubBrowserDevice,
        async ensureSession(force) { if (force) window.refreshCount++; } };
      trace.bindReporter(async () => { throw new Error("Fixture collector unavailable"); });
    });
    await dropTask(page, '[data-board-destination="notes"]');
    await page.locator('[data-board-destination="notes"] [data-board-task-id="board-drag"]:not([aria-busy])').waitFor();
    assert.equal(attempts.length, 2);
    assert.equal(await page.evaluate(() => window.refreshCount), 1);
    const [first, retry] = attempts;
    assert.equal(first.commandId, retry.commandId);
    assert.equal(first.traceId, retry.traceId);
    assert.notEqual(first.wire, retry.wire);
    for (const attempt of attempts) assert.equal(attempt.query, attempt.wire);

    await page.waitForFunction(({ id, firstWire }) => {
      void window.AgentHubCommandTrace.flush();
      const saved = JSON.parse(localStorage.getItem("agent-hub-upload-trace-v1") ?? "[]");
      const completed = saved.filter(event => event.commandId === id && event.outcome === "succeeded");
      return completed.some(event => event.metadata?.action === "board-move-settled-paint")
        && completed.some(event => event.metadata?.action === "http-board-move-json-parse"
          && event.metadata?.httpRequestId === firstWire);
    }, { id: first.traceId, firstWire: first.wire });
    await page.reload({ waitUntil: "load" });
    restored.push(...await page.evaluate(async () => {
      const events = [];
      const trace = window.AgentHubCommandTrace;
      trace.bindReporter(async batch => events.push(...batch.events));
      for (let n = 0; n < 20 && trace.diagnostics().pending; n++) await trace.flush();
      return events;
    }));
    const events = restored.filter(event => event.commandId === first.traceId && event.outcome === "succeeded");
    for (const action of ["board-move-drop", "client-ack", "apply-snapshot", "intent-handler",
      "board-move-pending-dom", "board-move-settled-paint"]) {
      assert.ok(events.some(event => (event.metadata?.action ?? event.stage) === action), action);
    }
    for (const [index, attempt] of attempts.entries()) {
      for (const action of ["http-board-move-headers", "http-board-move-body", "http-board-move-json-parse"]) {
        assert.ok(events.some(event => event.metadata?.action === action && event.metadata?.httpRequestId === attempt.wire
          && event.metadata?.statusCode === (index === 0 ? 401 : 200)), `${action} for attempt ${index + 1}`);
      }
    }
    assert.equal(attempts.length, 2, "reloading telemetry does not replay the move");
  } finally { await browser.close(); }
});

for (const body of ["held", "oversized"]) {
  test(`Dashboard retries after 401 with the response body ${body}`, { timeout: 20_000 }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage();
      await page.addInitScript(() => localStorage.setItem("agent-hub.dashboard.view", "workspaces"));
      const initial = { ...snapshot(), boardTasks: [movedTask] };
      await openFixture(page, { surface: "web", fixtureSnapshot: initial });
      await page.evaluate(({ body, result }) => {
        const probe = window.board401 = { attempts: [], events: [], cancelled: false, refreshes: 0 };
        window.AgentHubCommandTrace.bindReporter(async ({ events }) => probe.events.push(...events));
        window.AgentHubBrowserDevice = { ...window.AgentHubBrowserDevice,
          async ensureSession(force) {
            if (force) {
              probe.refreshes++;
              probe.refreshBeforeCancellation = !probe.cancelled;
            }
          } };
        const originalFetch = window.fetch;
        window.fetch = function(input, init) {
          const command = typeof input === "string" && input.startsWith("/api/control") && init?.method === "POST"
            ? JSON.parse(init.body ?? "{}") : null;
          if (command?.action !== "board-task-move") return originalFetch.apply(this, arguments);
          probe.attempts.push({ id: command.commandId, wire: command.clientHttpRequestId, traceId: command.params.clientTraceId });
          if (probe.attempts.length > 1) return Promise.resolve(Response.json({ ok: true, result }));
          const stream = new ReadableStream({
            start(controller) { if (body === "oversized") controller.enqueue(new Uint8Array(32 * 1024)); },
            cancel() { probe.cancelled = true; },
          });
          return Promise.resolve(new Response(stream, { status: 401 }));
        };
        document.querySelector('[data-view-button="dashboard"]').click();
      }, { body, result: { view: "task-board", workspaces: initial.workspaces, boardLayout: initial.boardLayout,
        boardTasks: [{ ...movedTask, bucket: "notes", revision: 2 }],
      } });
      await dropTask(page, '[data-board-destination="notes"]');
      await page.locator('[data-board-destination="notes"] [data-board-task-id="board-drag"]:not([aria-busy])')
        .waitFor({ timeout: 5_000 });
      await page.waitForFunction(() => {
        void window.AgentHubCommandTrace.flush();
        return window.board401.cancelled && window.board401.events.some(row =>
          row.metadata?.action === "http-board-move-body" && row.outcome === "cancelled");
      });
      const probe = await page.evaluate(() => window.board401);
      assert.equal(probe.refreshes, 1);
      if (body === "held") assert.equal(probe.refreshBeforeCancellation, true);
      assert.equal(probe.attempts.length, 2);
      const [first, retry] = probe.attempts;
      assert.equal(first.id, retry.id);
      assert.notEqual(first.wire, retry.wire);
      const rejectedBody = probe.events.find(row => row.commandId === first.traceId && row.metadata?.httpRequestId === first.wire
        && row.metadata?.action === "http-board-move-body" && row.outcome === "cancelled");
      assert.equal(rejectedBody?.metadata?.decision, body === "held" ? "body-timeout" : "body-limit");
      assert.ok(!probe.events.some(row => row.metadata?.httpRequestId === first.wire
        && row.metadata?.action === "http-board-move-json-parse"));
    } finally { await browser.close(); }
  });
}

test("Dashboard status drop keeps the current lane visibly pending until confirmed", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const initial = snapshot();
    initial.boardTasks = [{ ...movedTask, bucket: "notes" }];
    await openFixture(page, { fixtureSnapshot: initial });
    await page.evaluate(() => {
      document.documentElement.dataset.view = "dashboard";
      const send = window.__agentHubVscode.postMessage;
      window.__heldStatuses = [];
      window.__agentHubVscode.postMessage = (message) => {
        if (message.action === "board-task-status") { window.__heldStatuses.push(message); return; }
        send(message);
      };
    });
    const selector = '[data-board-destination="status:lane:notes:testing"]';
    await dropTask(page, selector);
    const previous = page.locator('[data-board-destination="status:lane:notes:new"] [data-board-task-id="board-drag"]');
    assert.equal(await previous.getAttribute("aria-busy"), "true");
    await dropTask(page, selector);
    assert.equal(await page.evaluate(() => window.__heldStatuses.length), 1);
    await page.evaluate((initialSnapshot) => {
      const next = { ...initialSnapshot, version: "status-confirmed",
        boardTasks: initialSnapshot.boardTasks.map(task => ({ ...task, workflowStatus: "testing", revision: 2 })) };
      window.__agentHubFixture.snapshot = next;
      window.dispatchEvent(new MessageEvent("message", { data: {
        type: "agenthub:control-result", id: window.__heldStatuses[0].id, ok: true,
        result: { view: "task-board", boardTasks: next.boardTasks,
          workspaces: next.workspaces, boardLayout: next.boardLayout },
      } }));
    }, initial);
    await page.waitForFunction(() => !document.querySelector('[data-board-task-id="board-drag"][aria-busy="true"]'));
    assert.equal(await page.locator(`${selector} [data-board-task-id="board-drag"]`).count(), 1);
    assert.equal(await page.locator('[data-board-task-id="board-drag"] [data-board-task-pending]').count(), 0);
  } finally { await browser.close(); }
});

for (const view of ["chat", "dashboard"]) {
  test("Task insertion follows one visible boundary in " + view, { timeout: 30_000 }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1200 } });
      page.setDefaultTimeout(4_000);
      await page.addInitScript(() => localStorage.setItem("agent-hub.dashboard.view", "workspaces"));
      const initial = snapshot();
      initial.boardTasks = ["one", "two", "three"].map((id) => ({
        ...movedTask, id, title: "Task " + id, bucket: "workspace", workspaceId: "workspace-1",
      }));
      await openFixture(page, { fixtureSnapshot: initial });
      await page.evaluate((targetView) => {
        document.querySelector('[data-view-button="' + targetView + '"]').click();
        window.__taskMarkerMoves = [];
        const send = window.__agentHubVscode.postMessage;
        window.__agentHubVscode.postMessage = (message) => {
          if (message.action === "board-task-move") window.__taskMarkerMoves.push(message);
          else send(message);
        };
      }, view);
      if (view === "chat") await page.locator("[data-stream-task-toggle]").click();
      const list = page.locator(view === "chat" ? "[data-workspace-task-list]"
        : 'section[data-board-destination="workspace:workspace-1"] .task-board-column-list');
      const source = list.locator('[data-board-task-id="three"]');
      const first = await list.locator('[data-board-task-id="one"]').boundingBox();
      const second = await list.locator('[data-board-task-id="two"]').boundingBox();
      const start = await source.boundingBox();
      assert.ok(first && second && start);
      const center = (first.y + first.height + second.y) / 2;
      const marker = list.locator(".task-drop-indicator");
      const startDrag = async (card = start) => {
        await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2);
        await page.mouse.down();
        await page.mouse.move(card.x + card.width / 2 + 20, card.y + card.height / 2, { steps: 4 });
      };
      await startDrag();
      await page.mouse.move(first.x + first.width / 2, first.y + 4, { steps: 8 });
      await page.mouse.move(first.x + first.width / 2 + 1, first.y + 4);
      await marker.waitFor();
      const listBounds = await list.boundingBox();
      const top = await marker.boundingBox();
      assert.ok(top.y < listBounds.y, "the first marker extends above its scroll area");
      assert.ok(Math.abs(top.y + top.height / 2 - first.y) < 0.6);
      assert.equal(await marker.evaluate((node) => node.matches(":popover-open")), true);
      for (const y of [first.y + first.height - 4, center, second.y + 4]) {
        await page.mouse.move(second.x + second.width / 2, y, { steps: 3 });
        await page.mouse.move(second.x + second.width / 2 + 1, y);
        await marker.waitFor();
        const rect = await marker.boundingBox();
        assert.ok(Math.abs(rect.y + rect.height / 2 - center) < 0.6, "marker stays on the shared boundary");
        assert.equal(await marker.count(), 1);
        assert.equal(await marker.evaluate((node) => getComputedStyle(node).pointerEvents), "none");
      }
      const contour = await marker.evaluate((node) => {
        const frame = node.parentElement.getBoundingClientRect();
        const stroke = node.getBoundingClientRect();
        return {
          left: frame.left - stroke.left,
          right: stroke.right - frame.right,
          frameRadius: Number.parseFloat(getComputedStyle(node.parentElement).borderTopLeftRadius),
          strokeRadius: Number.parseFloat(getComputedStyle(node, "::after").borderTopLeftRadius),
        };
      });
      const space = Math.max(2.5, (second.y - first.y - first.height) / 2 + 1);
      assert.ok(Math.abs(contour.left - space) < 0.02);
      assert.ok(Math.abs(contour.right - space) < 0.02);
      assert.ok(Math.abs(contour.strokeRadius - (contour.frameRadius ? contour.frameRadius + space : 0)) < 0.02);
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await marker.waitFor({ state: "detached" });
      assert.equal(await page.evaluate(() => window.__taskMarkerMoves.length), 0);

      await startDrag(first);
      const tailY = start.y + start.height - 4;
      await page.mouse.move(start.x + start.width / 2, tailY, { steps: 8 });
      await page.mouse.move(start.x + start.width / 2 + 1, tailY);
      await marker.waitFor();
      const tail = await marker.boundingBox();
      assert.ok(Math.abs(tail.y + tail.height / 2 - (start.y + start.height)) < 0.6);
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await marker.waitFor({ state: "detached" });

      await startDrag();
      await page.mouse.move(second.x + second.width / 2, center, { steps: 8 });
      await page.mouse.move(second.x + second.width / 2 + 1, center);
      await marker.waitFor();
      await page.mouse.up();
      await marker.waitFor({ state: "detached" });
      const moves = await page.evaluate(() => window.__taskMarkerMoves.map(({ params }) => params));
      assert.equal(moves.length, 1);
      assert.equal(moves[0].id, "three");
      assert.equal(moves[0].beforeId, "two");
    } finally { await browser.close(); }
  });
}

for (const destination of ["board", "stream", "composer", "dashboard-composer"]) {
  test(`Native Task drag to ${destination} stays responsive with a populated board`, { timeout: 35_000 }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      await page.addInitScript(() => localStorage.setItem("agent-hub.dashboard.view", "workspaces"));
      const initial = snapshot();
      initial.boardTasks = Array.from({ length: 300 }, (_, index) => ({
        ...movedTask, id: `native-${index}`, taskNumber: `HUB-${index}`,
        title: "Task with a long title for native dragging ".repeat(5) + index,
        bucket: index % 2 ? "workspace" : "backlog",
        workspaceId: index % 2 ? "workspace-1" : null,
      }));
      await openFixture(page, { fixtureSnapshot: initial });
      await page.evaluate((target) => {
        document.documentElement.dataset.view = target.startsWith("board") || target.startsWith("dashboard") ? "dashboard" : "chat";
        window.__nativeEvents = [];
        window.__dragTrace = [];
        window.__heldNativeMoves = [];
        window.__heldNativeNavigation = [];
        window.__nativeSends = [];
        window.AgentHubCommandTrace.bindReporter(async ({ events }) => window.__dragTrace.push(...events));
        for (const type of ["dragstart", "drop"]) document.addEventListener(type, () => window.__nativeEvents.push(type), true);
        const send = window.__agentHubVscode.postMessage;
        window.__agentHubVscode.postMessage = (message) => {
          if (message.action === "board-task-move") { window.__heldNativeMoves.push(message); return; }
          if (message.action === "select-task") { window.__heldNativeNavigation.push(message); return; }
          if (message.action === "send-message") window.__nativeSends.push(message);
          send(message);
        };
      }, destination);
      const sourceSelector = destination === "board" || destination === "dashboard-composer"
        ? 'section[data-board-destination="backlog"] [data-board-task-id="native-0"]'
        : '[data-workspace-task-list] [data-board-task-id="native-1"]';
      const destinationSelector = destination === "board" ? 'section[data-board-destination="notes"]'
        : destination === "stream" ? '.stream-tab[data-stream-task-id="stream-b"]' : '[data-composer-input]';
      const source = await page.locator(sourceSelector).boundingBox();
      let target = await page.locator(destinationSelector).boundingBox();
      assert.ok(source && (target || destination === "dashboard-composer"), "native source must be visible");
      await page.locator(sourceSelector).evaluate((card) => {
        window.__nativeSource = card;
        card.addEventListener("dragend", () => window.__nativeSourceEnded = true);
      });
      const started = Date.now();
      await page.mouse.move(source.x + 40, source.y + 35);
      await page.mouse.down();
      await page.mouse.move(source.x + 65, source.y + 40, { steps: 5 });
      assert.equal(await page.evaluate(() => window.__nativeEvents.includes("dragstart")), true);
      if (destination === "board") {
        // A background update removes the original source node during a real
        // browser gesture. Its dragend still has to clear the transfer fallback.
        await page.evaluate((value) => {
          value.boardTasks[0].title = "Updated while native drag is active";
          window.AgentHubTaskBoard.setSnapshot(value);
        }, { tasks: initial.boardTasks, boardTasks: initial.boardTasks,
          workspaces: initial.workspaces, boardLayout: initial.boardLayout });
        assert.equal(await page.evaluate(() => window.__nativeSource.isConnected), false);
      }
      if (destination === "dashboard-composer") {
        // Exercise a Dashboard-origin native transfer across a production view
        // switch. The switch is explicit fixture input, not simulated hover UX.
        await page.locator('[data-view-button="chat"]').evaluate(button => button.click());
        target = await page.locator(destinationSelector).boundingBox();
        assert.ok(target, "composer must be visible after switching views");
      }
      await page.mouse.move(target.x + 40, target.y + Math.min(target.height / 2, 80), { steps: 20 });
      await page.mouse.up();
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 2_000, `native drag including repaint took ${elapsed} ms`);
      const result = await page.evaluate(async () => {
        for (let count = 0; count < 20 && window.AgentHubCommandTrace.diagnostics().pending; count += 1) {
          await window.AgentHubCommandTrace.flush();
        }
        return {
          events: window.__nativeEvents, ended: window.__nativeSourceEnded,
          active: window.AgentHubTaskReferences.fromTransfer(new DataTransfer()),
          traces: window.__dragTrace.filter(event => event.metadata?.action === "task-drag-start"),
          dropTraces: window.__dragTrace.filter(event => event.stage === "ui-interaction" && event.metadata?.action === "task-drop"),
          sends: window.__nativeSends.length,
          moves: window.__heldNativeMoves.length, navigation: window.__heldNativeNavigation.length,
          references: document.querySelectorAll('[data-attachments] .attachment-task-reference').length,
        };
      });
      assert.equal(result.events.filter(event => event === "dragstart").length, 1);
      assert.equal(result.events.filter(event => event === "drop").length, 1);
      assert.equal(result.ended, true);
      assert.equal(result.active, null);
      assert.deepEqual(result.traces.map(event => event.outcome), ["started", "succeeded"]);
      assert.ok(result.traces[1].monotonicDurationMs < 1_000);
      assert.equal(result.moves, destination === "board" ? 1 : 0);
      assert.equal(result.references, destination === "board" ? 0 : 1);
      assert.equal(result.navigation, destination === "stream" ? 1 : 0);
      assert.equal(result.sends, 0);
      assert.deepEqual(result.dropTraces.map(event => event.outcome), destination === "board" ? [] : ["started", "succeeded"]);
    } finally { await browser.close(); }
  });
}


async function nextFrames(page, count = 6) {
  await page.evaluate((frames) => new Promise(resolve => {
    const step = () => --frames <= 0 ? resolve() : requestAnimationFrame(step);
    requestAnimationFrame(step);
  }), count);
}

test("Hidden Dashboard does not expand cached chat history or admit a queued older-page callback", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await openFixture(page);
    const before = await page.evaluate(() => {
      const send = window.__agentHubVscode.postMessage;
      window.__olderRequests = [];
      window.__agentHubVscode.postMessage = message => {
        if (["open-task", "task-history"].includes(message.action)) { window.__olderRequests.push(message); return; }
        send(message);
      };
      const messages = Array.from({ length: 5149 }, (_, index) => ({
        id: `hidden-${index}`, role: index % 2 ? "agent" : "user",
        text: `Message ${index}. Verification and constraints. `.repeat(30),
      }));
      // Queue an underfill frame while visible, then hide before it can run.
      window.AgentHub.setMessages("stream-a", messages);
      document.querySelector('[data-view-button="dashboard"]').click();
      return document.querySelector('[data-chat-log]').children.length;
    });
    assert.equal(before, 40);
    await nextFrames(page);
    assert.equal(await page.locator('[data-chat-log] > *').count(), 40);
    await page.evaluate(() => {
      const scroll = document.querySelector('[data-chat-scroll]');
      scroll.dispatchEvent(new Event("scroll"));
      window.dispatchEvent(new Event("resize"));
    });
    await nextFrames(page);
    assert.equal(await page.locator('[data-chat-log] > *').count(), 40);
    assert.equal(await page.evaluate(() => window.__olderRequests.length), 0);
    await page.locator('[data-view-button="chat"]').click();
    await nextFrames(page);
    assert.equal(await page.locator('[data-chat-log] > *').count(), 40);
    // Explicit older-history requests still expand the retained conversation.
    await page.locator('[data-history-load]').evaluate(button => button.click());
    await page.waitForFunction(() => document.querySelector('[data-chat-log]').children.length === 80);
  } finally { await browser.close(); }
});

for (const hiddenSurface of ["dashboard", "browser-tab"]) {
test(`Returning from ${hiddenSurface} to a visible short chat resumes automatic viewport filling`, { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await openFixture(page);
    await page.addStyleTag({ content: '[data-chat-log] { gap: 0 !important; } [data-chat-log] > * { height: 2px !important; min-height: 0 !important; max-height: 2px !important; margin: 0 !important; padding: 0 !important; overflow: hidden !important; }' });
    await page.evaluate((surface) => {
      if (surface === "dashboard") document.querySelector('[data-view-button="dashboard"]').click();
      else {
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      }
      window.AgentHub.setMessages("stream-a", Array.from({ length: 100 }, (_, index) => ({
        id: `short-${index}`, role: "agent", text: "Short",
      })));
    }, hiddenSurface);
    await nextFrames(page);
    assert.equal(await page.locator('[data-chat-log] > *').count(), 40);
    if (hiddenSurface === "dashboard") await page.locator('[data-view-button="chat"]').click();
    else await page.evaluate(() => {
      delete document.hidden;
      delete document.visibilityState;
      window.dispatchEvent(new Event("visibilitychange"));
    });
    await nextFrames(page);
    const filled = await page.evaluate(() => ({
      count: document.querySelector('[data-chat-log]').children.length,
      height: document.querySelector('[data-chat-scroll]').clientHeight,
      scrollHeight: document.querySelector('[data-chat-scroll]').scrollHeight,
    }));
    assert.equal(filled.count, 100, JSON.stringify(filled));
  } finally { await browser.close(); }
});

}
