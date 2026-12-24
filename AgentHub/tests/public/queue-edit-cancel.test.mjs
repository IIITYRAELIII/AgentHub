import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { launchBrowser, openFixture, snapshot, bridgeCalls, submit, applyFixtureSnapshot } from "./composer-production.fixture.mjs";
import { clientPerformanceTraceSpans } from "../../src/application/client-performance-trace.mjs";

const webAppRoot = process.env.AGENT_HUB_EDIT_TEST_WEB_APP_ROOT
  ? pathToFileURL(`${process.env.AGENT_HUB_EDIT_TEST_WEB_APP_ROOT.replace(/[\\/]+$/u, "")}/`)
  : new URL("../../assets/web-app/", import.meta.url);
const originalId = "original-edit-command";
const originalItem = "original-queue-item";
const oldReceipt = {
  provider: "codex", threadId: "thread-a", streamId: "stream-a",
  clientUserMessageId: originalId, id: originalItem,
  accepted: false, providerAccepted: false, queued: true,
  deferred: true, pending: false, clientProjectionIntent: "queue",
  displayText: "Original queued text",
};

for (const surface of ["web", "vscode"]) {
  test(`trusted queue clicks keep the same trace through ${surface} transport and readback`, { timeout: 30_000 }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const initial = snapshot();
      initial.deferredInputs = ["cancel-item", "edit-item"].map((id) => ({
        id, clientUserMessageId: `message-${id}`, provider: "codex", threadId: "thread-a",
        streamId: "stream-a", state: "queued", conflictKind: "task-running",
        clientProjectionIntent: "queue", text: id, createdAt: "2026-11-30T00:00:00.000Z",
      }));
      const events = [], http = [], httpReads = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (request.method() === "GET" && url.pathname === "/api/snapshot") {
          httpReads.push(url.searchParams.get("clientTraceId"));
        }
        if (request.method() !== "POST") return;
        if (url.pathname === "/api/command-trace/client-events") events.push(...request.postDataJSON().events);
        if (url.pathname === "/api/control" && request.postDataJSON().action === "deferred-input") {
          http.push({ wireId: request.postDataJSON().clientHttpRequestId, echo: url.searchParams.get("controlTrace") });
        }
        if (url.pathname === "/api/control" && request.postDataJSON().action === "snapshot") {
          httpReads.push(request.postDataJSON().params.clientTraceId);
        }
      });
      await page.addInitScript(() => {
        window.__queueTrustedClicks = {};
        document.addEventListener("click", (event) => {
          const action = event.target.closest("[data-action]")?.dataset.action;
          if (event.isTrusted && ["queue-remove", "queue-edit"].includes(action)) {
            window.__queueTrustedClicks[action] = window.AgentHubCommandTrace.interactionFor(event)?.commandId;
          }
        });
      });
      await openFixture(page, { fixtureSnapshot: initial, surface, webAppRoot });
      await page.evaluate(() => {
        const bridge = window.__fixtureBridge;
        const previous = bridge.postMessage.bind(bridge);
        const fixture = window.__agentHubFixture;
        bridge.postMessage = (message) => {
          if (message.action !== "deferred-input") return previous(message);
          fixture.log.push(structuredClone(message));
          localStorage.setItem("fixture:bridge-log", JSON.stringify(fixture.log));
          const { action, id, clientUserMessageId } = message.params;
          const result = action === "composer-prepare" ? {
            token: "transfer-token", binding: { provider: "codex", threadId: "thread-a", streamId: "stream-a" },
            draft: { text: "Returned draft", attachments: [] },
          } : action === "cancel" ? { accepted: true, id, clientUserMessageId, cancelled: true }
            : { accepted: true, id, committed: true };
          if (action !== "composer-prepare") {
            fixture.snapshot = {
              ...fixture.snapshot, version: action,
              deferredInputs: fixture.snapshot.deferredInputs.filter((item) => item.id !== id),
            };
          }
          window.dispatchEvent(new MessageEvent("message", {
            data: { type: "agenthub:control-result", id: message.id, ok: true, result },
          }));
        };
      });
      await page.locator("[data-action='queue-remove'][data-queue-id='cancel-item']").click();
      await page.locator("[data-action='queue-remove'][data-queue-id='cancel-item']").waitFor({ state: "detached" });
      await page.locator("[data-action='queue-edit'][data-queue-id='edit-item']").click();
      await page.locator("[data-action='queue-edit'][data-queue-id='edit-item']").waitFor({ state: "detached" });
      const clicks = await page.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const trace = window.AgentHubCommandTrace;
        for (let count = 0; count < 16 && trace.diagnostics().pending; count++) await trace.flush();
        return window.__queueTrustedClicks;
      });
      const cancelId = clicks["queue-remove"], editId = clicks["queue-edit"];
      assert.ok(cancelId && editId && cancelId !== editId);
      for (const id of [cancelId, editId]) {
        assert.ok(events.some((span) => span.commandId === id && span.stage === "ui-interaction"
          && span.metadata.trigger === "click"));
      }
      const calls = await bridgeCalls(page, "deferred-input");
      assert.deepEqual(calls.map(({ params }) => [params.action, params.id, params.clientTraceId]), [
        ["cancel", "cancel-item", cancelId],
        ["composer-prepare", "edit-item", editId],
        ["composer-commit", "edit-item", editId],
      ]);
      assert.equal(calls[0].params.clientUserMessageId, "message-cancel-item");
      assert.equal(calls[1].params.clientUserMessageId, "message-edit-item");
      assert.equal(calls[2].params.clientUserMessageId, "message-edit-item");
      for (const action of ["queue-edit-draft-paint", "queue-edit-retired-paint"]) {
        const event = events.find(span => span.commandId === editId && span.stage === "ui-render"
          && span.outcome === "succeeded" && span.metadata.action === action
          && span.metadata.targetClientUserMessageId === "message-edit-item");
        assert.ok(event, action);
        const [span] = clientPerformanceTraceSpans({ events: [event] });
        assert.equal(span.metadata.targetClientUserMessageId, "message-edit-item");
      }
      if (surface === "web") {
        assert.equal(new Set(http.map(({ wireId }) => wireId)).size, 3);
        assert.ok(http.every(({ wireId, echo }) => wireId && wireId === echo));
        assert.ok([cancelId, editId].every((id) => httpReads.includes(id)));
      } else {
        const reads = await bridgeCalls(page, "snapshot");
        assert.ok([cancelId, editId].every((id) => reads.some(({ params }) => params.clientTraceId === id)));
      }
    } finally { await browser.close(); }
  });
}

async function openEditFixture(page, draft = {
  text: "Original queued text", attachments: [], taskReferences: [], annotations: [],
}) {
  const initial = snapshot([oldReceipt]);
  initial.deferredInputs = [{
    id: originalItem, clientUserMessageId: originalId,
    provider: "codex", threadId: "thread-a", streamId: "stream-a",
    state: "queued", text: oldReceipt.displayText, clientProjectionIntent: "queue",
  }];
  const source = await readFile(new URL("hub-client.js", webAppRoot), "utf8");
  const boundary = source.lastIndexOf("})();");
  // References only: retained legacy client state is seeded in the isolated
  // browser. Production code still owns every projection and DOM transition.
  const hooks = `window.__editQueue = { rememberOutgoing, deliveryPatch,
    optimisticDeferredClientUserMessageIds, deferredIds: () => deferredClientUserMessageIds,
    renderTaskQueue, renderTaskMessages, applySnapshotContent, applyMessageReceipts, updateOutgoing,
    snapshot: () => lastSnapshot, outgoingByTask, handlers: window.__editQueueHandlers };`;
  const captureHandlers = `window.__editQueueHandlers = {};
    const queueTestOn = window.AgentHub.on;
    window.AgentHub.on = (name, handler) => {
      window.__editQueueHandlers[name] = handler;
      return queueTestOn(name, handler);
    };`;
  const errors = await openFixture(page, { fixtureSnapshot: initial, webAppRoot,
    assetOverrides: { "hub-client.js": captureHandlers + source.slice(0, boundary) + hooks + source.slice(boundary) } });
  await page.evaluate(({ originalId, originalItem, draft }) => {
    const prior = window.__fixtureBridge.postMessage.bind(window.__fixtureBridge);
    const fixture = window.__agentHubFixture;
    const respond = (message, result, error = "") => window.dispatchEvent(new MessageEvent("message", {
      data: { type: "agenthub:control-result", id: message.id, ok: !error, result, error },
    }));
    window.__fixtureBridge.postMessage = (message) => {
      if (!["deferred-input", "send-message"].includes(message.action)) return prior(message);
      fixture.log.push(structuredClone(message));
      localStorage.setItem("fixture:bridge-log", JSON.stringify(fixture.log));
      const params = message.params;
      if (message.action === "deferred-input") {
        if (params.id !== originalItem) return respond(message, {}, "Saved message already processed");
        if (params.action === "composer-prepare") return respond(message, {
          token: "transfer-token", binding: { provider: "codex", threadId: "thread-a", streamId: "stream-a" },
          draft,
        });
        if (params.action === "composer-commit" || params.action === "cancel") {
          if (params.action === "cancel" && !fixture.snapshot.deferredInputs.some((item) => item.id === params.id)) {
            return respond(message, {}, "Saved message already processed");
          }
          fixture.snapshot.deferredInputs = [];
          fixture.snapshot.messageReceipts[0] = {
            ...fixture.snapshot.messageReceipts[0], cancelled: true,
          };
          fixture.snapshot.version = "canonical-old-cancelled";
          localStorage.setItem("fixture:snapshot", JSON.stringify(fixture.snapshot));
          return respond(message, params.action === "cancel"
            ? { accepted: true, id: originalItem, clientUserMessageId: originalId, cancelled: true }
            : { accepted: true, id: originalItem, clientUserMessageId: originalId, committed: true });
        }
        return respond(message, {});
      }
      const replacement = {
        provider: "codex", threadId: "thread-a", streamId: "stream-a",
        clientUserMessageId: params.clientUserMessageId,
        accepted: true, providerAccepted: true, steered: true,
        queued: false, deferred: false, pending: false,
        turnId: "replacement-turn", runId: "replacement-run",
        displayText: params.displayText,
      };
      fixture.snapshot.messageReceipts.push(replacement);
      fixture.snapshot.version = "canonical-replacement-accepted";
      localStorage.setItem("fixture:snapshot", JSON.stringify(fixture.snapshot));
      respond(message, replacement);
    };
    const local = {
      id: `local:${originalId}`, role: "user", provider: "codex", threadId: "thread-a", streamId: "stream-a",
      clientUserMessageId: originalId, text: "Original queued text", providerAccepted: false,
      projectionState: "queued", ...window.__editQueue.deliveryPatch("queued"),
    };
    window.__editQueue.rememberOutgoing("stream-a", local);
    window.__editQueue.optimisticDeferredClientUserMessageIds.add(originalId);
    window.__editQueue.renderTaskQueue("stream-a");
  }, { originalId, originalItem, draft });
  return errors;
}

test("edit and accepted resend keep the cancelled original retired on cached receipt restoration", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const errors = await openEditFixture(page);
    await page.locator(`[data-queue-id='${originalItem}'] [data-action='queue-edit']`).click();
    await page.waitForFunction(() => document.querySelector("[data-composer-input]")?.value === "Original queued text");
    await page.locator("[data-composer-input]").fill("Edited replacement text");
    await submit(page, { text: "Edited replacement text" });
    await page.waitForFunction(() => window.__agentHubFixture.snapshot.messageReceipts.length === 2);
    await page.waitForFunction(() => document.querySelector("[data-composer-input]")?.value === "");
    const sends = await bridgeCalls(page, "send-message");
    assert.equal(sends.length, 1);
    assert.notEqual(sends[0].params.clientUserMessageId, originalId);
    assert.deepEqual(sends[0].params.composerTransfer, { id: originalItem, token: "transfer-token" });
    assert.equal(sends[0].params.displayText, "Edited replacement text");
    await page.evaluate((id) => {
      const h = window.__editQueue;
      // A prior client record can finish restoration after canonical receipt
      // materialization. Reconcile using the already-cached exact receipt.
      h.rememberOutgoing("stream-a", {
        id: `local:${id}`, role: "user", provider: "codex", threadId: "thread-a", streamId: "stream-a",
        clientUserMessageId: id, text: "Original queued text", projectionState: "queued",
        projectionAuthority: "canonical", itemId: "original-queue-item",
        providerAccepted: false, ...h.deliveryPatch("queued"),
      });
      h.optimisticDeferredClientUserMessageIds.add(id);
      h.deferredIds().add(id);
      h.applySnapshotContent(h.snapshot());
      h.renderTaskQueue("stream-a"); h.renderTaskMessages("stream-a");
    }, originalId);
    assert.equal(await page.locator("[data-queue-id]").count(), 0,
      "cancelled original returned as a queue card with an unusable cancel action");
    assert.equal(await page.locator("[data-chat-pane]").getByText("Edited replacement text", { exact: true }).count(), 1);
    assert.equal((await bridgeCalls(page, "send-message")).length, 1);
    assert.equal((await bridgeCalls(page, "deferred-input")).filter((entry) => entry.params.action === "cancel").length, 0);
    await page.evaluate((id) => {
      const h = window.__editQueue;
      h.updateOutgoing("stream-a", id, { providerAccepted: false, projectionState: "queued", ...h.deliveryPatch("queued") });
      h.renderTaskQueue("stream-a"); h.renderTaskMessages("stream-a");
    }, originalId);
    assert.equal(await page.locator("[data-queue-id]").count(), 0);
    await page.locator("[data-composer-input]").fill("Independent unsent draft");
    if (process.env.AGENT_HUB_QUEUE_EDIT_QA_DIR) {
      await mkdir(process.env.AGENT_HUB_QUEUE_EDIT_QA_DIR, { recursive: true });
      for (const width of [1366, 390]) {
        await page.setViewportSize({ width, height: 900 });
        if (width < 600) await page.locator("[data-mobile-button='chat']").click();
        await page.locator("[data-chat-pane]").waitFor({ state: "visible" });
        await page.screenshot({ path: path.join(process.env.AGENT_HUB_QUEUE_EDIT_QA_DIR, `edit-send-${width}.png`) });
      }
    }
    await page.reload({ waitUntil: "load" });
    await page.waitForFunction(() => window.AgentHub?.composerRecoveryDiagnostics?.().restored === true);
    assert.equal(await page.locator("[data-queue-id]").count(), 0);
    assert.equal(await page.locator("[data-composer-input]").inputValue(), "Independent unsent draft");
    assert.equal((await bridgeCalls(page, "send-message")).length, 1);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("edit retires the exact queue card on commit ACK while snapshot delivery is held", { timeout: 30_000 }, async (t) => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const errors = await openEditFixture(page, {
      text: "Original queued text",
      attachments: [{ name: "exact-fixture.txt", type: "text/plain", dataUrl: "data:text/plain;base64,ZXhhY3Q=" }],
      taskReferences: [],
      annotations: [{ quote: "First selected fragment", annotation: "First note" },
        { quote: "Second selected fragment", annotation: "Second note" }],
    });
    await page.evaluate(({ originalId, originalItem }) => {
      const bridge = window.__fixtureBridge;
      const post = bridge.postMessage.bind(bridge);
      const timing = window.__queueEditTiming = {};
      let held = null;
      window.__releaseEditSnapshot = () => post(held);
      bridge.postMessage = (message) => {
        if (message.action === "snapshot" && timing.commitAck !== undefined && !held) {
          held = message;
          timing.snapshotHeld = performance.now();
          return;
        }
        post(message);
      };
      document.addEventListener("click", (event) => {
        if (event.target.closest("[data-action='queue-edit']")) timing.click = performance.now();
      }, { capture: true });
      window.addEventListener("message", (event) => {
        if (event.data?.result?.committed === true) timing.commitAck = performance.now();
        if (held?.id === event.data?.id) timing.snapshotDelivered = performance.now();
      });
      window.__staleEditSnapshot = structuredClone(window.__agentHubFixture.snapshot);
      function observeFrame() {
        if (timing.click !== undefined) {
          if (document.querySelector("[data-composer-input]")?.value === "Original queued text") {
            timing.draft ??= performance.now();
          }
          if (!document.querySelector(`[data-queue-id='${originalItem}'], [data-queue-id='local:${originalId}']`)) {
            timing.queueGone ??= performance.now();
          }
        }
        requestAnimationFrame(observeFrame);
      }
      requestAnimationFrame(observeFrame);
    }, { originalId, originalItem });

    await page.locator(`[data-queue-id='${originalItem}'] [data-action='queue-edit']`).click();
    await page.waitForFunction(() => window.__queueEditTiming.snapshotHeld !== undefined);
    const commit = (await bridgeCalls(page, "deferred-input")).find((call) => call.params.action === "composer-commit");
    // Let Edge render frames while the server readback is still withheld.
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 750)));
    const held = await page.evaluate(() => window.__queueEditTiming);
    t.diagnostic(JSON.stringify({ clickToDraftMs: held.draft - held.click,
      clickToCommitAckMs: held.commitAck - held.click,
      clickToQueueGoneMs: held.queueGone === undefined ? null : held.queueGone - held.click,
      staleBeforeReadback: held.queueGone === undefined }));
    assert.ok(held.draft !== undefined, "the draft is already visible");
    assert.equal(held.snapshotDelivered, undefined);
    assert.equal(await page.locator("[data-attachment-index]").count(), 1);
    const annotations = await page.locator(".annotation-quote").allTextContents();
    assert.match(annotations[0], /First selected fragment/u);
    assert.match(annotations[1], /Second selected fragment/u);
    if (held.queueGone === undefined) {
      // Measure the prior behavior through its actual render before reporting RED.
      await page.evaluate(() => window.__releaseEditSnapshot());
      await page.waitForFunction(() => window.__queueEditTiming.queueGone !== undefined);
      const baseline = await page.evaluate(() => window.__queueEditTiming);
      t.diagnostic(JSON.stringify({ clickToQueueGoneMs: baseline.queueGone - baseline.click,
        commitAckToSnapshotMs: baseline.snapshotDelivered - baseline.commitAck }));
    }
    assert.ok(held.queueGone !== undefined, "the queue card survived a confirmed removal");
    assert.equal(commit.params.clientUserMessageId, originalId);

    await page.evaluate(() => {
      const hooks = window.__editQueue;
      hooks.applySnapshotContent(window.__staleEditSnapshot);
      hooks.renderTaskQueue("stream-a");
    });
    assert.equal(await page.locator("[data-queue-id]").count(), 0);
    await page.evaluate(() => window.__releaseEditSnapshot());
    await page.waitForFunction(() => window.__queueEditTiming.snapshotDelivered !== undefined);
    const after = await page.evaluate(() => window.__queueEditTiming);
    t.diagnostic(JSON.stringify({ commitAckToSnapshotMs: after.snapshotDelivered - after.commitAck }));
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    await page.reload({ waitUntil: "load" });
    await page.waitForFunction(() => window.AgentHub?.composerRecoveryDiagnostics?.().restored === true);
    assert.equal(await page.locator("[data-queue-id]").count(), 0);
    assert.equal(await page.locator("[data-composer-input]").inputValue(), "Original queued text");
    assert.deepEqual(await page.locator(".annotation-quote").allTextContents(), annotations);
    assert.equal(await page.locator("[data-attachment-index]").count(), 1);
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("ordinary cancel addresses the live queue item once and keeps an unrelated composer draft", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const errors = await openEditFixture(page);
    await page.locator("[data-composer-input]").fill("Independent unsent draft");
    await page.locator(`[data-queue-id='${originalItem}'] [data-action='queue-remove']`).click();
    await page.waitForFunction(() => window.__agentHubFixture.snapshot.messageReceipts[0].cancelled === true);
    await page.waitForFunction(() => document.querySelectorAll("[data-queue-id]").length === 0);
    const calls = (await bridgeCalls(page, "deferred-input")).filter((entry) => entry.params.action === "cancel");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].params.id, originalItem);
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    assert.equal(await page.locator("[data-composer-input]").inputValue(), "Independent unsent draft");
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("a second cancel click after the ACK and before snapshot readback sends no duplicate", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const errors = await openEditFixture(page);
    await page.evaluate(() => {
      const bridge = window.__fixtureBridge;
      const post = bridge.postMessage.bind(bridge);
      const held = [];
      bridge.postMessage = (message) => {
        if (message.action === "snapshot") held.push(message);
        else post(message);
      };
      window.__heldQueueSnapshots = held;
      window.__failQueueSnapshots = () => {
        for (const message of held.splice(0)) window.dispatchEvent(new MessageEvent("message", {
          data: { type: "agenthub:control-result", id: message.id, ok: false, error: "Queue readback interrupted" },
        }));
      };
      window.__releaseQueueSnapshots = () => {
        bridge.postMessage = post;
        for (const message of held) post(message);
      };
    });
    const button = page.locator(`[data-queue-id='${originalItem}'] [data-action='queue-remove']`);
    await button.click();
    await page.waitForFunction((id) => window.__heldQueueSnapshots.some((request) => (
      request.action === "snapshot"
    )) && window.__agentHubFixture.snapshot.messageReceipts[0].cancelled === true
      && !window.__editQueue.outgoingByTask.get("stream-a")?.has(id), originalId);
    try {
      if (await button.isVisible()) await button.click();
      await page.evaluate(() => window.__failQueueSnapshots());
      await page.waitForFunction(() => window.__toastHistory?.includes("Queue readback interrupted"));
      await button.click();
    } finally {
      await page.evaluate(() => window.__releaseQueueSnapshots());
    }
    const next = await page.evaluate(() => window.__agentHubFixture.snapshot);
    await applyFixtureSnapshot(page, next);
    await button.waitFor({ state: "detached" });
    const calls = (await bridgeCalls(page, "deferred-input")).filter((entry) => entry.params.action === "cancel");
    assert.equal(calls.length, 1, "already cancelled item was sent to the owner twice");
    assert.equal(calls[0].params.id, originalItem);
    assert.equal(calls[0].params.clientUserMessageId, originalId);
    assert.ok(calls[0].params.clientTraceId);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("a receipt-only local queue card cancels the exact item once while snapshot is delayed", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const errors = await openEditFixture(page);
    const stale = await page.evaluate(() => {
      const h = window.__editQueue;
      const bridge = window.__fixtureBridge;
      const post = bridge.postMessage.bind(bridge);
      const held = [];
      bridge.postMessage = (message) => {
        if (message.action === "snapshot") held.push(message);
        else post(message);
      };
      window.__heldReceiptOnlySnapshots = held;
      window.__releaseReceiptOnlySnapshots = () => {
        bridge.postMessage = post;
        for (const message of held) post(message);
      };
      const stale = { ...h.snapshot(), deferredInputs: [], version: "receipt-only-queue" };
      h.applySnapshotContent(stale);
      h.renderTaskQueue("stream-a");
      return stale;
    });
    const alias = `local:${originalId}`;
    const button = page.locator(`[data-queue-id='${alias}'] [data-action='queue-remove']`);
    try {
      await button.click();
      await page.waitForFunction((id) => window.__heldReceiptOnlySnapshots.length > 0
        && window.__agentHubFixture.snapshot.messageReceipts[0].cancelled === true
        && !window.__editQueue.outgoingByTask.get("stream-a")?.has(id), originalId);
      if (await button.isVisible()) await button.click();
      else await page.evaluate((id) => window.__editQueue.handlers["queue:remove"]({
        id, taskId: "stream-a",
      }), alias);
      const calls = (await bridgeCalls(page, "deferred-input")).filter((entry) => entry.params.action === "cancel");
      assert.equal(calls.length, 1, "receipt-only card sent a second cancel using its local alias");
      assert.equal(calls[0].params.id, originalItem);
      assert.equal(calls[0].params.clientUserMessageId, originalId);
      assert.ok(calls[0].params.clientTraceId);
      await button.waitFor({ state: "detached" });
      await page.evaluate((oldSnapshot) => {
        const h = window.__editQueue;
        h.applySnapshotContent(oldSnapshot);
        h.renderTaskQueue("stream-a");
      }, stale);
      assert.equal(await button.count(), 0, "stale queued receipt restored a card after exact cancel acknowledgement");
    } finally {
      await page.evaluate(() => window.__releaseReceiptOnlySnapshots());
    }
    await page.waitForFunction(() => window.__editQueue.snapshot().messageReceipts[0].cancelled === true);
    assert.equal(await button.count(), 0);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

for (const evidence of ["unknown", "foreign"]) {
  test(`${evidence} receipt cannot certify an old local card cancelled`, { timeout: 30_000 }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage();
      await openEditFixture(page);
      const current = snapshot([{ ...oldReceipt, deferred: false,
        ...(evidence === "unknown" ? { unknown: true } : { cancelled: true, streamId: "stream-b", threadId: "thread-b" }) }]);
      current.version = `canonical-negative-${evidence}`;
      current.deferredInputs = [];
      await applyFixtureSnapshot(page, current);
      await page.evaluate((id) => {
        const h = window.__editQueue;
        h.rememberOutgoing("stream-a", { id: `local:${id}`, role: "user", provider: "codex",
          threadId: "thread-a", streamId: "stream-a", clientUserMessageId: id,
          text: "Original queued text", providerAccepted: false,
          projectionAuthority: "canonical", projectionState: "queued", itemId: "original-queue-item",
          ...h.deliveryPatch("queued") });
        h.optimisticDeferredClientUserMessageIds.add(id);
        h.renderTaskQueue("stream-a");
      }, originalId);
      await page.locator("[data-composer-input]").fill("Keep this draft");
      assert.equal(await page.evaluate((id) => window.__editQueue.outgoingByTask.get("stream-a").has(id), originalId), true);
      await page.evaluate((id) => window.__editQueue.handlers["queue:remove"]({
        taskId: "stream-a", id: `local:${id}`,
      }), originalId);
      const state = await page.evaluate((id) => ({
        present: window.__editQueue.outgoingByTask.get("stream-a").has(id),
        receipts: window.__editQueue.snapshot().messageReceipts,
        calls: window.__agentHubFixture.log.filter((entry) => entry.action === "deferred-input"),
        notices: window.__toastHistory,
      }), originalId);
      assert.equal(state.present, true, JSON.stringify(state));
      assert.equal((await bridgeCalls(page, "send-message")).length, 0);
      assert.equal((await bridgeCalls(page, "deferred-input")).filter((entry) => entry.params.action === "cancel").length, 1);
      assert.equal(await page.locator("[data-composer-input]").inputValue(), "Keep this draft");
      assert.equal(await page.getByText("Сообщение уже отменено", { exact: true }).count(), 0);
    } finally { await browser.close(); }
  });
}

test("cancel on an already retired local card reconciles the canonical cancellation without cancelling again", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const errors = await openEditFixture(page);
    await page.locator(`[data-queue-id='${originalItem}'] [data-action='queue-edit']`).click();
    await page.waitForFunction(() => document.querySelector("[data-composer-input]")?.value === "Original queued text");
    await submit(page, { text: "Edited replacement text" });
    await page.waitForFunction(() => window.__agentHubFixture.snapshot.messageReceipts.length === 2);
    await page.waitForFunction(() => document.querySelector("[data-composer-input]")?.value === "");
    await page.evaluate((id) => {
      const h = window.__editQueue;
      h.rememberOutgoing("stream-a", {
        id: `local:${id}`, role: "user", provider: "codex", threadId: "thread-a", streamId: "stream-a",
        clientUserMessageId: id, text: "Original queued text", projectionState: "queued",
        projectionAuthority: "canonical", itemId: "original-queue-item",
        providerAccepted: false, ...h.deliveryPatch("queued"),
      });
      h.optimisticDeferredClientUserMessageIds.add(id);
      h.renderTaskQueue("stream-a");
    }, originalId);
    const cancellationsBefore = (await bridgeCalls(page, "deferred-input"))
      .filter((entry) => entry.params.action === "cancel").length;
    const button = page.locator(`[data-queue-id='local:${originalId}'] [data-action='queue-remove']`);
    if (await button.count()) await button.click();
    else await page.evaluate((id) => window.__editQueue.handlers["queue:remove"]({
      taskId: "stream-a", id: `local:${id}`,
    }), originalId);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator("[data-queue-id]").count(), 0,
      "cancel action left the canonically cancelled card visible");
    assert.equal((await bridgeCalls(page, "deferred-input"))
      .filter((entry) => entry.params.action === "cancel").length, cancellationsBefore,
      "a terminal cancellation was sent again using a local display alias");
    assert.equal((await bridgeCalls(page, "send-message")).length, 1);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("cancellation traces describe first observation and real removals, including after a report failure", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const errors = await openEditFixture(page);
    const result = await page.evaluate(async () => {
      const fixture = window.__editQueue;
      const trace = window.AgentHubCommandTrace;
      const initial = fixture.snapshot();
      const original = { ...initial.messageReceipts[0], cancelled: true, commandState: "cancelled" };
      const other = { ...original, provider: "codex", threadId: "thread-b", streamId: "stream-b",
        clientUserMessageId: "cancel-in-another-thread" };
      const apply = (...messageReceipts) => fixture.applyMessageReceipts({ ...initial, messageReceipts });
      const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const flush = async () => {
        for (let i = 0; i < 16 && trace.diagnostics().pending; i += 1) await trace.flush();
      };
      const delivered = [];
      let rejectBatch = false;
      trace.bindReporter(async ({ events }) => {
        const cancellation = events.filter(event => event.metadata?.action?.startsWith("canonical-cancellation-"));
        if (rejectBatch && cancellation.length) throw Error("isolated diagnostic transport failure");
        delivered.push(...cancellation.map(event => [event.commandId, event.metadata.action, event.metadata.streamId]));
      });
      const failedBefore = trace.diagnostics().failedBatches;
      rejectBatch = true;
      apply(original);
      await paint();
      await flush();
      rejectBatch = false;
      apply({ ...original });
      apply({ ...original });
      await paint();
      await flush();
      const repeatsAfterFailure = delivered.splice(0);

      fixture.rememberOutgoing(original.streamId, {
        id: "local:" + original.clientUserMessageId, provider: original.provider,
        threadId: original.threadId, streamId: original.streamId, clientUserMessageId: original.clientUserMessageId,
        role: "user", text: "Late optimistic card",
      });
      const restored = fixture.outgoingByTask.get(original.streamId)?.has(original.clientUserMessageId);
      apply(original, other);
      apply(original, { ...other });
      await paint();
      await flush();
      const afterRemoval = delivered.splice(0);
      const removed = !fixture.outgoingByTask.get(original.streamId)?.has(original.clientUserMessageId);

      apply(other);
      apply(original, other);
      await paint();
      await flush();
      return { failures: trace.diagnostics().failedBatches - failedBefore, repeatsAfterFailure,
        restored, removed, afterRemoval, returnedToWindow: delivered, original: original.clientUserMessageId };
    });
    const applied = "canonical-cancellation-applied";
    const painted = "canonical-cancellation-painted";
    assert.equal(result.failures, 1);
    assert.deepEqual(result.repeatsAfterFailure, []);
    assert.equal(result.restored, true);
    assert.equal(result.removed, true);
    assert.deepEqual(result.afterRemoval, [
      [result.original, applied, "stream-a"], ["cancel-in-another-thread", applied, "stream-b"],
      [result.original, painted, "stream-a"], ["cancel-in-another-thread", painted, "stream-b"],
    ]);
    assert.deepEqual(result.returnedToWindow, [[result.original, applied, "stream-a"], [result.original, painted, "stream-a"]]);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
