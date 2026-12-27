import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { launchBrowser, openFixture, bridgeCalls, persistedRecovery, snapshot } from "./composer-production.fixture.mjs";

const draftKey = "agent-hub:composer-drafts:v1:vscode";
const steerRaceRefusal = "Сообщение уже отправляется; изменить текущий ход нельзя";
async function attach(page, size = 2 * 1024 * 1024 + 7) {
  await page.locator("[data-composer-input]").fill("Resume exact attachment");
  await page.locator("[data-file-input]").setInputFiles({ name: "archive.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(size, 7) });
  await page.waitForFunction(() => document.querySelectorAll("[data-attachments] [data-attachment-index]").length === 1);
}
async function persisted(page) { return page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "[]"), draftKey); }

async function openLiveQueueFixture(page, { steerAccepted, holdSteerSnapshot = false,
  steerError = steerRaceRefusal, steerMessage } = {}) {
  const current = snapshot();
  Object.assign(current.tasks[0], { running: true, run: {
    turnId: "running-turn", operationKind: "user-turn", projectionState: "active",
  } });
  await openFixture(page, { fixtureSnapshot: current });
  await page.evaluate(({ steerAccepted, holdSteerSnapshot, steerError, steerMessage, current }) => {
    const bridge = window.__agentHubVscode;
    const post = bridge.postMessage;
    const respond = (message, result, error) => queueMicrotask(() => window.dispatchEvent(new MessageEvent("message", {
      data: { type: "agenthub:control-result", id: message.id, ok: !error, result, error },
    })));
    let replyToSteer;
    let steerReplied = false;
    window.__queueControlCalls = [];
    window.__steerSnapshot = null;
    const pendingSnapshots = [];
    window.__releaseQueueFixtureSnapshots = () => {
      for (const message of pendingSnapshots.splice(0)) respond(message, current);
    };
    bridge.postMessage = (message) => {
      if (message.action === "send-message") {
        window.__queueControlCalls.push(message);
        return;
      }
      if (message.action === "snapshot") {
        if (steerReplied) {
          window.__steerSnapshot = message.params;
          if (!holdSteerSnapshot) respond(message, null, "Fixture snapshot read failed");
        } else {
          pendingSnapshots.push(message);
        }
        return;
      }
      if (message.action === "deferred-input") {
        window.__queueControlCalls.push(message);
        if (message.params.action === "steer") {
          replyToSteer = () => {
            steerReplied = true;
            const { clientUserMessageId, threadId } = window.__queueControlCalls[0].params;
            if (steerAccepted) {
              respond(message, { accepted: true, steered: true, turnId: "running-turn", threadId, clientUserMessageId, message: steerMessage });
            } else {
              respond(message, null, steerError);
            }
          };
        } else {
          respond(message, { accepted: true, ...(message.params.action === "pause"
            ? { message: "Сообщение в очереди приостановлено" } : {}) });
        }
        return;
      }
      post(message);
    };
    window.__replyToSteer = () => replyToSteer();
    window.__confirmQueueAdmission = () => {
      const send = window.__queueControlCalls[0];
      const { provider, threadId, streamId, clientUserMessageId } = send.params;
      const id = "exact-admitted-item";
      respond(send, { accepted: false, deferred: true, queued: true, reason: "task-running",
        provider, threadId, streamId, clientUserMessageId, id,
        queueAdmission: { id, createdAt: new Date().toISOString(), queueOrder: 17 } });
    };
  }, { steerAccepted, holdSteerSnapshot, steerError, steerMessage, current });
  await page.locator("[data-composer-input]").fill("Queue this before any refresh");
  await page.locator("[data-composer]").evaluate(form => form.requestSubmit());
  await page.waitForFunction(() => window.__queueControlCalls.length === 1);
  assert.equal(await page.locator(".queue-item [data-action='queue-pause']").count(), 0);
  await page.evaluate(() => window.__confirmQueueAdmission());
  const row = page.locator(".queue-item[data-queue-id='exact-admitted-item']");
  await row.locator("[data-action='queue-edit']").waitFor({ state: "visible", timeout: 5_000 });
  return row;
}

test("an exact queue admission enables its controls before the next snapshot", { timeout: 20_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const row = await openLiveQueueFixture(page);
      await page.evaluate(() => window.AgentHubInterfaceLanguage.accept({ value: "en", language: "en", revision: 1 }));
    await row.locator("[data-action='queue-pause']").click();
    await page.waitForFunction(() => window.__queueControlCalls.length === 2);
      const notice = await page.waitForFunction(() => window.__toastHistory.find(message =>
        message === "Queued message paused" || message === "Сообщение в очереди приостановлено"));
      assert.equal(await notice.jsonValue(), "Queued message paused");
    assert.deepEqual(await page.evaluate(() => {
      const { id, action } = window.__queueControlCalls[1].params;
      return { id, action };
    }), { id: "exact-admitted-item", action: "pause" });
  } finally {
    await browser.close();
  }
});

for (const { steerAccepted, locale, steerMessage, expected } of [
  { steerAccepted: true, locale: "ru", expected: "Сообщение добавлено в текущий ход" },
  { steerAccepted: true, locale: "en", expected: "Message added to the current turn" },
  { steerAccepted: true, locale: "en", steerMessage: "", expected: "Message added to the current turn" },
  { steerAccepted: true, locale: "en", steerMessage: "Сообщение добавлено в текущий ход.",
    expected: "Message added to the current turn." },
  { steerAccepted: false, locale: "ru", expected: steerRaceRefusal },
]) {
  test(`exact queue admission is ${steerAccepted ? "retired after steer ACK" : "queued after steer refusal"} while snapshot is held (${locale}${steerMessage === "" ? ", empty caption" : steerMessage ? ", server caption" : ""})`, { timeout: 20_000 }, async () => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage();
      const row = await openLiveQueueFixture(page, { steerAccepted, holdSteerSnapshot: true, steerMessage });
      if (locale !== "ru") await page.evaluate(value => window.AgentHubInterfaceLanguage.accept({ value, language: value, revision: 1 }), locale);
      await row.locator("[data-action='queue-steer']").click();
      await page.waitForFunction(() => window.__queueControlCalls.length === 2);
      assert.equal(await page.locator(".queue-item").count(), 0);
      await page.evaluate(() => window.__replyToSteer());
      await page.waitForFunction(expected => window.__toastHistory.some(message => message.includes(expected)),
        expected, { timeout: 2_500 });
      assert.equal(await page.locator(".queue-item").count(), steerAccepted ? 0 : 1);
      if (!steerAccepted) assert.equal(await row.locator("[data-action='queue-steer']").isEnabled(), true);
      assert.equal(await page.evaluate(() => window.__queueControlCalls.length), 2);
      await page.evaluate(() => window.__releaseQueueFixtureSnapshots());
      await page.waitForFunction(() => window.__steerSnapshot !== null);
      const pair = await page.evaluate(() => ({
        steer: window.__queueControlCalls[1].params.clientTraceId,
        snapshot: window.__steerSnapshot.clientTraceId,
      }));
      assert.ok(pair.steer);
      assert.equal(pair.snapshot, pair.steer);
    } finally {
      await browser.close();
    }
  });
}

test("an ambiguous steer failure keeps the queue action fenced until readback", { timeout: 20_000 }, async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const row = await openLiveQueueFixture(page, {
    holdSteerSnapshot: true, steerError: "Fixture runtime save failed after steer",
  });
  await row.locator("[data-action='queue-steer']").click();
  await page.waitForFunction(() => window.__queueControlCalls.length === 2);
  await page.evaluate(() => window.__replyToSteer());
  await page.waitForFunction(() => window.__steerSnapshot !== null);
  const params = await page.evaluate(() => window.__steerSnapshot);
  assert.equal(params.compactSnapshot, true);
  assert.equal(params.snapshotProtocol, 4);
  assert.equal(params.knownVersion, "");
  const originalId = await page.evaluate(() => window.__queueControlCalls[0].params.clientUserMessageId);
  assert.ok(params.messageReceiptIds.includes(originalId));
  await assert.rejects(() => row.locator("[data-action='queue-steer']").waitFor({ timeout: 1_000 }),
    { name: "TimeoutError" });
  assert.equal(await page.evaluate(() => window.__queueControlCalls.length), 2);
});

test("upload hides header actions only while active and keeps the separate queue", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(6000);
  const firstChunk = Promise.withResolvers();
  let heldFirstChunk = false;
  try {
    const current = snapshot();
    current.deferredInputs = [{
      id: "other-queue-item", provider: "codex", threadId: "thread-a", streamId: "stream-a",
      clientUserMessageId: "other-queue-client", state: "queued", text: "Separate queued message",
    }];
    const diagnostics = await openFixture(page, { fixtureSnapshot: current, chunkedUpload: true });
    await page.route("**/api/attachment-upload?*", async (route) => {
      if (route.request().method() === "PUT" && !heldFirstChunk) {
        heldFirstChunk = true;
        await firstChunk.promise;
      }
      await route.fallback();
    });
    await page.evaluate(() => {
      localStorage.setItem("fixture:send-mode", "accept");
      localStorage.setItem("fixture:upload-mode", "fail-once");
    });
    const messageText = "Check image upload controls";
    await page.locator("[data-composer-input]").fill(messageText);
    await page.locator("[data-file-input]").setInputFiles({
      name: "image.png",
      mimeType: "image/png",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/XuoAAAAASUVORK5CYII=", "base64"),
    });
    await page.waitForFunction(() => document.querySelectorAll("[data-attachments] [data-attachment-index]").length === 1);
    const chunkStarted = page.waitForRequest((request) => request.method() === "PUT"
      && new URL(request.url()).pathname === "/api/attachment-upload");
    await page.locator("[data-composer]").evaluate((form) => form.requestSubmit());
    await chunkStarted;

    const message = page.locator("article.msg", { hasText: messageText });
    const delivery = message.locator(".msg-delivery");
    const headerActions = message.locator("[data-message-upload-actions]");
    const queueCancel = page.locator(".queue-item[data-queue-id='other-queue-item'] [data-action='queue-remove']");
    await delivery.filter({ hasText: "Загрузка image.png" }).waitFor({ state: "visible" });
    await message.locator(".attachment-image").waitFor({ state: "visible" });
    await queueCancel.waitFor({ state: "visible" });
    assert.match(await page.title(), /Agent Hub/iu);
    assert.equal(new URL(page.url()).hostname, "agent-hub.test");
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    if (process.env.AGENT_HUB_UPLOAD_QA_DIR) {
      await page.screenshot({ path: path.join(process.env.AGENT_HUB_UPLOAD_QA_DIR, "header-uploading.png") });
    }
    assert.equal(await headerActions.count(), 0, "active upload has no header controls");

    firstChunk.resolve();
    await delivery.filter({ hasText: "Загрузка приостановлена" }).waitFor({ state: "visible" });
    await headerActions.locator("[data-upload-cancel]").waitFor({ state: "visible" });
    await message.locator(".attachment-image").waitFor({ state: "visible" });
    await queueCancel.waitFor({ state: "visible" });
    if (process.env.AGENT_HUB_UPLOAD_QA_DIR) {
      await page.screenshot({ path: path.join(process.env.AGENT_HUB_UPLOAD_QA_DIR, "header-paused.png") });
    }
    await headerActions.locator("[data-upload-resume]").click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("fixture:bridge-log") ?? "[]")
      .some((entry) => entry.action === "send-message"));
    await headerActions.waitFor({ state: "detached" });
    await queueCancel.waitFor({ state: "visible" });
    const sends = await bridgeCalls(page, "send-message");
    assert.equal(sends.length, 1);
    assert.match(sends[0].params.attachments[0], /-image\.png$/u);
    assert.deepEqual(diagnostics.filter((message) => !message.includes("503")), []);
  } finally {
    firstChunk.resolve();
    await browser.close();
  }
});

for (const preparing of [true, false]) {
  test(`ordinary upload stays in the queue while the prior turn is ${preparing ? "preparing" : "active"}`,
    { timeout: 25_000 }, async t => {
      const browser = await launchBrowser();
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(6000);
      const current = snapshot();
      const turnId = preparing ? null : "prior-turn";
      Object.assign(current.tasks[0], { running: true, run: {
        id: "prior-run", turnId, clientUserMessageId: "prior-input",
        operationKind: "user-turn", projectionState: "active",
        providerStart: { state: preparing ? "requesting" : "accepted-awaiting-first-event",
          turnId, clientUserMessageId: "prior-input" },
      } });
      await openFixture(page, { fixtureSnapshot: current, chunkedUpload: true });
      const firstPart = Promise.withResolvers();
      const releaseFirstPart = Promise.withResolvers();
      let held = false;
      await page.route("**/api/attachment-upload?*", async route => {
        if (route.request().method() === "PUT" && !held) {
          held = true;
          firstPart.resolve();
          await releaseFirstPart.promise;
        }
        await route.fallback();
      });
      try {
        await page.evaluate(() => localStorage.setItem("fixture:upload-mode", "fail-once"));
        const text = "Keep this upload in the queue";
        await attach(page, 4096);
        await page.locator("[data-composer-input]").fill(text);
        const uploadId = (await persisted(page))[0].attachments[0].uploadId;
        await page.locator("[data-composer]").evaluate(form => form.requestSubmit());
        await firstPart.promise;
        const row = page.locator("[data-queue] .queue-item", { hasText: text });
        const conversation = page.locator("article.msg", { hasText: text });
        await row.locator("[data-upload-cancel]").waitFor({ state: "visible" });
        assert.equal(await conversation.count(), 0);
        const preparationId = (await row.getAttribute("data-queue-id")).slice("local:".length);
        assert.equal((await bridgeCalls(page, "send-message")).length, 0);

        releaseFirstPart.resolve();
        const resume = row.locator("[data-upload-resume]");
        await resume.waitFor({ state: "visible" });
        assert.equal(await conversation.count(), 0);
        await resume.click();
        await page.waitForFunction(() => JSON.parse(localStorage.getItem("fixture:bridge-log") ?? "[]")
          .some(entry => entry.action === "send-message"));
        const sends = await bridgeCalls(page, "send-message");
        assert.equal(sends.length, 1);
        assert.equal(sends[0].params.clientProjectionIntent, "queue");
        assert.equal(sends[0].params.followUpMode, "queue");
        assert.equal(sends[0].params.clientUserMessageId, preparationId);
        assert.equal(await conversation.count(), 0);
        const uploads = await page.evaluate(() => JSON.parse(localStorage.getItem("fixture:upload-log") ?? "[]"));
        assert.ok(uploads.some(entry => entry.method === "GET" && entry.id === uploadId));
        assert.ok(uploads.every(entry => !entry.id || entry.id === uploadId));
      } finally {
        releaseFirstPart.resolve();
      }
    });
}

test("production Blob draft reload resumes explicit upload and retains the exact rejected message identity", { timeout: 25_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(6000);
  try {
    const diagnostics = await openFixture(page, { chunkedUpload: true });
    await attach(page, 21 * 1024 * 1024 + 7);
    const before = (await persisted(page))[0];
    assert.ok(before.attachments[0].blobId);
    assert.equal(before.attachments[0].dataUrl, undefined);
    assert.ok(JSON.stringify(before).length < 6000);
    await page.reload({ waitUntil: "load" });
    await page.waitForFunction(() => document.querySelectorAll("[data-attachments] [data-attachment-index]").length === 1);
    assert.equal((await persisted(page))[0].attachments[0].blobId, before.attachments[0].blobId);
    await page.evaluate(() => localStorage.setItem("fixture:upload-mode", "fail-once"));
    await page.locator("[data-composer]").evaluate((form) => form.requestSubmit());
    await page.locator("[data-upload-resume]").waitFor({ state: "visible" });
    assert.match(await page.title(), /Agent Hub/iu);
    assert.equal(new URL(page.url()).hostname, "agent-hub.test");
    if (process.env.AGENT_HUB_UPLOAD_QA_DIR) await page.screenshot({ path: path.join(process.env.AGENT_HUB_UPLOAD_QA_DIR, "agent-hub-upload-desktop.png") });
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    await page.locator("[data-upload-resume]").click();
    await page.waitForFunction(() => document.querySelector("[data-composer-input]")?.value === "Resume exact attachment");
    const first = (await bridgeCalls(page, "send-message"))[0];
    const restored = (await persisted(page))[0];
    assert.equal(restored.recoveryRequestId, first.params.clientUserMessageId);
    assert.equal(restored.attachments[0].uploadId, before.attachments[0].uploadId);
    await page.evaluate(() => localStorage.setItem("fixture:send-mode", "accept"));
    await page.locator("[data-composer]").evaluate((form) => form.requestSubmit());
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("fixture:bridge-log") ?? "[]").filter((entry) => entry.action === "send-message").length === 2);
    const sends = await bridgeCalls(page, "send-message");
    assert.equal(sends[1].params.clientUserMessageId, first.params.clientUserMessageId);
    assert.equal(sends[1].params.attachments[0], first.params.attachments[0]);
    const uploads = await page.evaluate(() => JSON.parse(localStorage.getItem("fixture:upload-log") ?? "[]"));
    assert.equal(uploads.filter((entry) => entry.method === "PUT").length, 22);
    assert.ok(uploads.filter((entry) => entry.method === "PUT").every((entry) => entry.size <= 1024 * 1024));
    assert.deepEqual(diagnostics.filter((message) => !message.includes("503")), []);
  } finally { await browser.close(); }
});

test("browser resumes an unreceived begin under one upload and message identity with visible stage evidence", { timeout: 25_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(6000);
  const batches = [];
  const firstTraceFailure = Promise.withResolvers();
  let failedTrace = false;
  try {
    await openFixture(page, { chunkedUpload: true });
    await page.route("**/api/command-trace/client-events", async (route) => {
      const events = route.request().postDataJSON().events;
      if (!failedTrace && events.some((event) => event.stage === "attachment-upload")) {
        failedTrace = true;
        await route.abort("failed");
        firstTraceFailure.resolve();
        return;
      }
      batches.push(...events);
      await route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
    });
    await attach(page, 3);
    const original = (await persisted(page))[0].attachments[0].uploadId;
    await page.evaluate(() => localStorage.setItem("fixture:upload-mode", "drop-begin-once"));
    await page.locator("[data-composer]").evaluate((form) => form.requestSubmit());
    await page.locator("[data-upload-resume]").waitFor({ state: "visible" });
    await firstTraceFailure.promise;
    const retainedUpload = (id) => JSON.parse(localStorage.getItem("agent-hub-upload-trace-v1") ?? "[]")
      .some((event) => event.stage === "attachment-upload" && event.metadata?.uploadId === id);
    assert.ok(await page.evaluate(retainedUpload, original),
      "failed telemetry remains in bounded browser storage");
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    await page.locator("[data-upload-resume]").click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("fixture:bridge-log") ?? "[]")
      .some((entry) => entry.action === "send-message"));
    const sends = await bridgeCalls(page, "send-message");
    assert.equal(sends.length, 1);
    const uploads = await page.evaluate(() => JSON.parse(localStorage.getItem("fixture:upload-log") ?? "[]"));
    assert.equal(uploads.filter((entry) => entry.method === "POST" && !entry.id).length, 1);
    assert.ok(uploads.every((entry) => !entry.id || entry.id === original));
    await page.waitForFunction(id => !JSON.parse(localStorage.getItem("agent-hub-upload-trace-v1") ?? "[]")
      .some((event) => event.stage === "attachment-upload" && event.metadata?.uploadId === id), original);
    const spans = batches.filter((event) => event.stage === "attachment-upload");
    assert.ok(spans.some((event) => event.metadata.action === "pause-wait"));
    assert.ok(spans.some((event) => event.metadata.action === "begin-recovery"));
    assert.ok(spans.every((event) => event.metadata.uploadId === original));
    assert.ok(spans.some((event) => event.metadata.messageRequestId === sends[0].params.clientUserMessageId));
    assert.ok(spans.some((event) => event.metadata.serverOwnerMs === 4.5));
  } finally { await browser.close(); }
});

test("browser reload retains the first begin deadline before a manual same-ID retry", { timeout: 25_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  try {
    await openFixture(page, { chunkedUpload: true });
    await attach(page, 3);
    const original = (await persisted(page))[0].attachments[0].uploadId;
    await page.evaluate(() => localStorage.setItem("fixture:upload-mode", "drop-begin-once"));
    await page.locator("[data-composer]").evaluate((form) => form.requestSubmit());
    await page.locator("[data-upload-resume]").waitFor({ state: "visible" });
    const attemptedAtMs = await page.evaluate(async (id) => new Promise((resolve, reject) => {
      const open = indexedDB.open("agent-hub-composer-files-v1", 1);
      open.onsuccess = () => {
        const read = open.result.transaction("files", "readonly").objectStore("files").get(id);
        read.onsuccess = () => resolve(read.result?.uploadAttemptedAt);
        read.onerror = () => reject(read.error);
      };
      open.onerror = () => reject(open.error);
    }), original);
    assert.ok(Number.isSafeInteger(attemptedAtMs));
    await page.locator("[data-upload-cancel]").click();
    await page.waitForFunction(() => document.querySelector("[data-composer-input]")?.value === "Resume exact attachment");
    await page.reload({ waitUntil: "load" });
    await page.waitForFunction(() => document.querySelectorAll("[data-attachments] [data-attachment-index]").length === 1);
    assert.equal((await persisted(page))[0].attachments[0].uploadId, original);
    await page.locator("[data-composer]").evaluate((form) => form.requestSubmit());
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("fixture:bridge-log") ?? "[]")
      .some((entry) => entry.action === "send-message"));
    const uploads = await page.evaluate(() => JSON.parse(localStorage.getItem("fixture:upload-log") ?? "[]"));
    assert.equal(uploads.filter((entry) => entry.method === "POST" && !entry.id).length, 1);
    assert.equal(uploads.find((entry) => entry.method === "POST" && !entry.id).value.attemptedAtMs, attemptedAtMs);
    assert.ok(uploads.every((entry) => !entry.id || entry.id === original));
  } finally { await browser.close(); }
});

test("production cancel stops preparation and restores original durable Blob draft without message admission", { timeout: 25_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(6000);
  try {
    await openFixture(page, { chunkedUpload: true });
    await page.evaluate(() => window.AgentHub.showSelectedTask());
    await attach(page);
    const original = (await persisted(page))[0].attachments[0];
    await page.evaluate(() => localStorage.setItem("fixture:upload-mode", "fail-once"));
    await page.locator("[data-composer]").evaluate((form) => form.requestSubmit());
    await page.locator("[data-upload-resume]").waitFor({ state: "visible" });
    if (process.env.AGENT_HUB_UPLOAD_QA_DIR) await page.screenshot({ path: path.join(process.env.AGENT_HUB_UPLOAD_QA_DIR, "agent-hub-upload-mobile.png") });
    await page.locator("[data-upload-cancel]").click();
    await page.waitForFunction(() => document.querySelector("[data-composer-input]")?.value === "Resume exact attachment");
    const draft = (await persisted(page))[0];
    assert.ok(draft.recoveryRequestId);
    assert.equal(draft.attachments[0].uploadId, original.uploadId);
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    assert.equal(await page.locator("[data-upload-cancel]").count(), 0);
  } finally { await browser.close(); }
});

test("production unavailable Blob storage keeps memory draft and refuses a false durable recovery", { timeout: 25_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  try {
    await page.addInitScript(() => {
      const original = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (name, ...args) {
        if (name === "agent-hub-composer-files-v1") throw new DOMException("quota", "QuotaExceededError");
        return original.call(this, name, ...args);
      };
    });
    await openFixture(page, { chunkedUpload: true });
    await attach(page, 7);
    assert.equal(await page.evaluate(() => window.AgentHub.prepareForRuntimeReload()), false);
    assert.equal((await persisted(page))[0].attachments.length, 0);
    await page.locator("[data-composer]").evaluate((form) => form.requestSubmit());
    await page.waitForFunction(() => document.querySelector("[data-composer-input]")?.value === "Resume exact attachment");
    assert.equal((await persisted(page))[0].recoveryRequestId, undefined);
    assert.equal(await page.locator("[data-attachment-index]").count(), 1);
    assert.equal(await page.evaluate(() => window.AgentHub.prepareForRuntimeReload()), false);
  } finally { await browser.close(); }
});

test("production legacy upload completion after cancel cannot admit a message", { timeout: 25_000 }, async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  try {
    const current = snapshot();
    current.tasks[0].running = true;
    await openFixture(page, { fixtureSnapshot: current, persistedDrafts: [persistedRecovery({
      requestId: "legacy-original-id", text: "Legacy cancellation",
      attachments: [{ name: "legacy.png", type: "image/png", size: 3, dataUrl: "data:image/png;base64,AQID" }],
    })] });
    await page.evaluate(() => localStorage.setItem("fixture:upload-mode", "hold"));
    await page.locator("[data-composer-input]").press("Meta+Enter");
    await page.waitForFunction(() => Boolean(window.__agentHubFixture.heldUpload));
    await page.locator("[data-queue] [data-upload-cancel]").click();
    await page.evaluate(() => window.__releaseHeldUpload());
    await page.waitForFunction(() => document.querySelector("[data-composer-input]")?.value === "Legacy cancellation");
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    assert.equal((await persisted(page))[0].recoveryRequestId, "legacy-original-id");
  } finally { await browser.close(); }
});

async function holdStorageCompletion(page, allWrites = false) {
  await page.evaluate((allWrites) => {
    const original = IDBDatabase.prototype.transaction;
    window.__attemptArchiveScans = 0;
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = original.apply(this, args);
      if (this.name !== "agent-hub-composer-files-v1" || args[1] !== "readwrite") return tx;
      let callback;
      let archive = false;
      Object.defineProperty(tx, "oncomplete", {
        configurable: true, get: () => callback, set: value => { callback = value; },
      });
      tx.addEventListener("complete", event => {
        if (!allWrites && !archive) callback?.call(tx, event);
      });
      const objectStore = tx.objectStore.bind(tx);
      tx.objectStore = (...names) => {
        const store = objectStore(...names);
        const cursor = store.openCursor.bind(store);
        store.openCursor = (...options) => {
          archive = true; window.__attemptArchiveScans += 1;
          return cursor(...options);
        };
        return store;
      };
      return tx;
    };
  }, allWrites);
}

test("production attempt metadata avoids a stalled archive while three original PNGs reach message admission", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15000);
  try {
    const issues = await openFixture(page, { chunkedUpload: true });
    await page.locator("[data-composer-input]").fill("Three own fixture screenshots");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=", "base64");
    await page.locator("[data-file-input]").setInputFiles([1, 2, 3].map(n => ({
      name: `own-${n}.png`, mimeType: "image/png", buffer: png,
    })));
    await page.waitForFunction(() => document.querySelectorAll("[data-attachments] [data-attachment-index]").length === 3);
    const originals = (await persisted(page))[0].attachments.map(file => file.uploadId);
    await holdStorageCompletion(page);
    await page.evaluate(() => localStorage.setItem("fixture:send-mode", "accept"));
    await page.locator("[data-composer]").evaluate(form => form.requestSubmit());
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("fixture:bridge-log") ?? "[]")
      .some(entry => entry.action === "send-message") || document.querySelector("[data-upload-resume]"));
    const sends = await bridgeCalls(page, "send-message");
    assert.equal(sends.length, 1, "unrelated archive traversal cannot prevent these prepared files from sending");
    assert.equal(await page.evaluate(() => window.__attemptArchiveScans), 0);
    const uploads = await page.evaluate(() => JSON.parse(localStorage.getItem("fixture:upload-log") ?? "[]"));
    assert.deepEqual(uploads.filter(entry => entry.method === "POST" && !entry.id).map(entry => entry.value.uploadId), originals);
    assert.equal(sends[0].params.attachments.length, 3);
    assert.deepEqual(issues, []);
    if (process.env.AGENT_HUB_UPLOAD_QA_DIR) await page.screenshot({ path: path.join(process.env.AGENT_HUB_UPLOAD_QA_DIR, "attempt-three-png-after.png") });
  } finally { await browser.close(); }
});

test("production paused storage timeout retains its file and never labels it a Hub disconnection", async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(15000);
  try {
    await openFixture(page, { chunkedUpload: true });
    await page.evaluate(() => window.AgentHub.showSelectedTask());
    await attach(page, 4096);
    const original = (await persisted(page))[0].attachments[0];
    await holdStorageCompletion(page, true);
    await page.locator("[data-composer]").evaluate(form => form.requestSubmit());
    await page.locator("[data-upload-resume]").waitFor({ state: "visible" });
    const paused = await page.getByText(/Загрузка приостановлена:/u).innerText();
    assert.match(paused, /локальное хранилище/u);
    assert.doesNotMatch(paused, /Нет связи с Agent Hub/u);
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    const retained = await page.evaluate(manifest => {
      const record = AgentHubComposerFiles.resolve(manifest);
      return { uploadId: record?.uploadId, size: record?.blob.size,
        pendingId: record?.pendingUploadAttempt?.uploadAttemptId, durable: record?.durable };
    }, original);
    assert.equal(retained.uploadId, original.uploadId);
    assert.equal(retained.pendingId, original.uploadId);
    assert.equal(retained.size, 4096);
    assert.equal(retained.durable, false, "an unconfirmed write cannot promise reload recovery");
    const uploads = await page.evaluate(() => JSON.parse(localStorage.getItem("fixture:upload-log") ?? "[]"));
    assert.equal(uploads.filter(entry => entry.method === "POST" && !entry.id).length, 0);
    if (process.env.AGENT_HUB_UPLOAD_QA_DIR) await page.screenshot({ path: path.join(process.env.AGENT_HUB_UPLOAD_QA_DIR, "attempt-storage-error-after.png") });
  } finally { await browser.close(); }
});
