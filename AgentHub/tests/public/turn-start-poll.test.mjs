import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { launchBrowser, openFixture, snapshot, submit } from "./composer-production.fixture.mjs";

async function setup(page, { queued = false, start = true, holdFirst = null, failRead = 0, form = "",
  receiptBeforeRun = false, failingRead = null } = {}) {
  const idle = snapshot();
  for (const task of idle.tasks) task.lastAnswerAt = null;
  const digest = "d".repeat(64);
  const target = { provider: "codex", streamId: "stream-a", threadId: "thread-a" };
  if (form) {
    idle.pendingApprovals = [{
      ...target, key: "question:" + digest, kind: "async-user-input", state: "pending",
      itemId: "question", turnId: "previous", text: "Choose an option",
      ...(form === "dialog" ? { dialog: { title: "Test dialog" } } : {}),
      questions: [{ id: "0", header: "Test", question: "Ready?", options: [{ label: "Yes" }] }],
    }];
    if (queued) Object.assign(idle.tasks[0], { running: true, run: { id: "busy", turnId: "busy" } });
  }
  const assetOverrides = process.env.AGENT_HUB_TEST_CLIENT_ASSET
    ? { "hub-client.js": await readFile(process.env.AGENT_HUB_TEST_CLIENT_ASSET, "utf8") } : {};
  const diagnostics = await openFixture(page, { surface: "web", fixtureSnapshot: idle, assetOverrides });
  const reads = [];
  const firstRead = Promise.withResolvers();
  let commandId;
  let sends = 0;
  await page.route(url => url.pathname === "/api/control" || (form && url.pathname === "/api/snapshot"), async route => {
    if (route.request().method() === "HEAD") return route.fallback();
    const getSnapshot = route.request().method() === "GET";
    const request = getSnapshot ? { action: "snapshot", params: {} } : route.request().postDataJSON();
    if (form && request.action === "resolve-approval") {
      sends++;
      commandId = "question-answer:" + digest;
      idle.pendingApprovals = [];
      idle.version = "fixture-submitted";
      idle.deferredInputs = [{ ...target, id: "intake", clientUserMessageId: commandId,
        state: "queued", text: "Test answer", conflictKind: queued ? "thread-busy" : "" }];
      return route.fulfill({ json: { ok: true, result: {
        decision: "submitted", clientUserMessageId: commandId, replyTarget: target, answers: request.params.answers,
      } } });
    }
    if (request.action === "send-message") {
      sends += 1;
      commandId = request.params.clientUserMessageId;
      return route.fulfill({ json: { ok: true, result: {
        accepted: true, pending: true, deferred: true, queued: true,
        id: "intake", provider: "codex", threadId: "thread-a", streamId: "stream-a",
        clientUserMessageId: commandId, clientProjectionIntent: queued ? "queue" : "conversation",
        reason: queued ? "thread-busy" : "message-intake",
      } } });
    }
    if (request.action !== "snapshot" || !commandId || (!form && !request.params?.messageReceiptIds?.includes(commandId))) {
      return route.fallback();
    }
    reads.push({ at: performance.now(), traceId: request.params.clientTraceId, ids: request.params.messageReceiptIds });
    if (reads.length === failRead) {
      if (failingRead) {
        failingRead.reached.resolve();
        await failingRead.resume.promise;
      }
      return route.fulfill({ status: 503, json: { ok: false, error: "fixture transient" } });
    }
    const first = reads.length === 1;
    const awaiting = first || !start;
    const result = awaiting && !(first && receiptBeforeRun) ? idle : {
      ...idle, version: "fixture-started", deferredInputs: [],
      tasks: idle.tasks.map(task => !awaiting && task.streamId === "stream-a" ? {
        ...task, running: true, canStop: true, run: {
          id: "run", turnId: "turn", clientUserMessageId: commandId, operationKind: "user-turn",
          projectionState: "active", providerAccepted: true, startedAt: new Date().toISOString(),
        },
      } : task),
      messageReceipts: [{ accepted: true, providerAccepted: true, id: "intake",
        clientUserMessageId: commandId, provider: "codex", streamId: "stream-a", threadId: "thread-a", turnId: "turn" }],
    };
    if (first) {
      firstRead.resolve();
      await holdFirst;
    }
    await route.fulfill({ json: getSnapshot ? result : { ok: true, result } });
  });
  await page.evaluate(() => {
    window.__fixtureStartEvents = [];
    window.AgentHubCommandTrace.bindReporter(async ({ events }) => window.__fixtureStartEvents.push(...events));
  });
  return { reads, firstRead: firstRead.promise, diagnostics, command: () => commandId, sends: () => sends };
}

async function answerForm(page) {
  const card = page.locator("[data-approvals] .approval");
  await card.getByLabel("Yes").check();
  await card.locator('[data-action="approval-submit"]').click();
}

for (const form of ["question", "dialog"]) {
  test(`an idle read after a ${form} reply observes the exact start and retires its queue row`, { timeout: 15_000 }, async t => {
    const browser = await launchBrowser();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const state = await setup(page, { form });
    await answerForm(page);
    const row = page.locator('.queue-item[data-queue-id="intake"]:visible');
    await row.waitFor({ timeout: 3000 });
    assert.equal(await page.locator("[data-chat-stop]:visible").isVisible(), false);
    await page.locator("[data-chat-stop]:visible").waitFor({ timeout: 8000 });
    await row.waitFor({ state: "hidden" });
    const gap = Math.round(state.reads[1].at - state.reads[0].at);
    t.diagnostic(JSON.stringify({ afterIdleSnapshotRequestMs: gap }));
    assert.ok(gap < 1800);
    assert.ok(state.reads[1].ids.includes(state.command()));
    await page.waitForTimeout(700);
    assert.equal(state.reads.filter(read => read.ids?.includes(state.command())).length, 2);
    assert.equal(state.sends(), 1);
    assert.deepEqual(state.diagnostics, []);
  });
}

for (const queued of [true, false]) {
  test(queued ? "a busy Stream keeps its queued dialog reply" : "changing Streams stops question start observation",
    { timeout: 15_000 }, async t => {
      const browser = await launchBrowser();
      t.after(() => browser.close());
      const page = await browser.newPage();
      const state = await setup(page, { form: queued ? "dialog" : "question", queued, start: false });
      await answerForm(page);
      const row = page.locator('.queue-item[data-queue-id="intake"]:visible');
      await row.waitFor({ timeout: 3000 });
      if (!queued) {
        await page.locator('[data-stream-task-id="stream-b"]:visible').first().click();
        await page.waitForFunction(() => document.querySelector("[data-chat-pane]")?.dataset.streamChatTaskId === "stream-b");
      }
      await page.waitForTimeout(900);
      if (queued) assert.equal(await row.isVisible(), true);
      const accelerated = await page.evaluate(id => window.__fixtureStartEvents.some(event =>
        event.metadata?.action === "message-start-refresh" && event.commandId === id), state.command());
      assert.equal(accelerated, false);
      assert.equal(state.sends(), 1);
      assert.deepEqual(state.diagnostics, []);
    });
}

test("a failed answer readback keeps the real queue and returns to ordinary refresh", { timeout: 15_000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const state = await setup(page, { form: "dialog", failRead: 2 });
  await answerForm(page);
  await state.firstRead;
  await page.waitForTimeout(1400);
  assert.equal(state.reads.length, 2);
  assert.equal(await page.locator('.queue-item[data-queue-id="intake"]').isVisible(), true);
  assert.equal(await page.locator("[data-chat-stop]:visible").isVisible(), false);
  assert.equal(state.sends(), 1);
});

test("the first idle snapshot after send keeps observing the exact turn until it starts", { timeout: 25_000 }, async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const state = await setup(page);
  const stop = page.locator("[data-chat-stop]:visible");
  await submit(page, { text: "Start observation fixture" });
  await state.firstRead;
  assert.equal(await stop.isVisible(), false, "intake cannot show an active run");
  await stop.waitFor({ timeout: 8_000 });
  const gap = Math.round(state.reads[1].at - state.reads[0].at);
  const toActive = Math.round(performance.now() - state.reads[0].at);
  t.diagnostic(JSON.stringify({ afterIdleSnapshotRequestMs: gap, toActiveMs: toActive }));
  assert.ok(gap < 1_800, "the next status request must leave the idle cadence");
  assert.equal(state.sends(), 1);
  const pair = { commandId: state.command(), requestTraceId: state.reads[1].traceId };
  await page.waitForFunction(pair => window.__fixtureStartEvents.some(event => (
    event.metadata?.action === "message-start-refresh" && event.commandId === pair.commandId
    && event.metadata.requestTraceId === pair.requestTraceId
  )), pair);
  assert.deepEqual(state.diagnostics, []);
});

test("a transient gateway error preserves the same bounded start observation", { timeout: 25_000 }, async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const state = await setup(page, { failRead: 2 });
  const stop = page.locator("[data-chat-stop]:visible");
  await submit(page, { text: "Transient snapshot fixture" });
  await state.firstRead;
  assert.equal(await stop.isVisible(), false);
  await stop.waitFor({ timeout: 8_000 });
  const [first, failed, accepted] = state.reads;
  const afterFailureMs = Math.round(accepted.at - failed.at);
  t.diagnostic(JSON.stringify({ afterIdleMs: Math.round(failed.at - first.at), afterFailureMs }));
  assert.ok(afterFailureMs < 1_800);
  assert.equal(state.sends(), 1);
  const pair = { commandId: state.command(), requestTraceId: accepted.traceId };
  await page.waitForFunction(pair => window.__fixtureStartEvents.some(event => (
    event.metadata?.action === "message-start-refresh" && event.commandId === pair.commandId
    && event.metadata.requestTraceId === pair.requestTraceId
  )), pair);
  assert.deepEqual(state.diagnostics, [
    "Failed to load resource: the server responded with a status of 503 (Service Unavailable)",
  ]);
});

test("an explicitly waiting queue receipt leaves the idle cadence alone", { timeout: 15_000 }, async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const state = await setup(page, { queued: true, start: false });
  await submit(page, { text: "Waiting queue fixture" });
  await state.firstRead;
  // The next ordinary five-second poll may still reconcile the queued command.
  await new Promise(resolve => setTimeout(resolve, 1_250));
  assert.equal(state.reads.length, 1);
  assert.equal(await page.locator("[data-chat-stop]:visible").isVisible(), false);
  assert.equal(state.sends(), 1);
  assert.deepEqual(state.diagnostics, []);
});

test("the fast observation expires without marking an unresolved command active", { timeout: 15_000 }, async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const state = await setup(page, { start: false });
  await submit(page, { text: "Still waiting fixture" });
  await state.firstRead;
  await new Promise(resolve => setTimeout(resolve, 3_000));
  const readCount = state.reads.length;
  assert.ok(readCount > 1 && readCount <= 8);
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.equal(state.reads.length, readCount, "unresolved intake must return to the ordinary interval");
  assert.equal(await page.locator("[data-chat-stop]:visible").isVisible(), false);
  assert.equal(state.sends(), 1);
  assert.deepEqual(state.diagnostics, []);
});

test("switching Streams during the idle read keeps the previous command off fast polling", { timeout: 15_000 }, async (t) => {
  const browser = await launchBrowser();
  const releaseRead = Promise.withResolvers();
  t.after(() => {
    releaseRead.resolve();
    return browser.close();
  });
  const page = await browser.newPage();
  const state = await setup(page, { start: false, holdFirst: releaseRead.promise });
  await submit(page, { text: "Previous Stream fixture" });
  await state.firstRead;
  await page.locator('[data-stream-task-id="stream-b"]:visible').first().click();
  await page.waitForFunction(() => document.querySelector("[data-chat-pane]")?.dataset.streamChatTaskId === "stream-b");
  releaseRead.resolve();
  // Selection may itself request a snapshot. The old command must not request accelerated reads.
  await new Promise(resolve => setTimeout(resolve, 1_250));
  const trace = await page.evaluate(id => window.__fixtureStartEvents.filter(event =>
    event.metadata?.action === "message-start-refresh" && event.commandId === id), state.command());
  assert.deepEqual(trace, []);
  assert.equal(await page.locator("[data-chat-stop]:visible").isVisible(), false);
  assert.equal(state.sends(), 1);
  assert.deepEqual(state.diagnostics, []);
});

test("accepted receipt ahead of the task must not leave the visible run on the idle cadence", { timeout: 15_000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const state = await setup(page, { form: "dialog", receiptBeforeRun: true });
  await answerForm(page);
  await state.firstRead;
  const stop = page.locator("[data-chat-stop]:visible");
  assert.equal(await stop.isVisible(), false);
  await stop.waitFor({ timeout: 8000 });
  const gap = Math.round(state.reads[1].at - state.reads[0].at);
  t.diagnostic(JSON.stringify({ acceptedReceiptBeforeRunningTask: true, gap, reads: state.reads.map(read => read.ids ?? []) }));
  assert.ok(gap < 1800, `confirmed receipt left the idle poll interval: ${gap} ms`);
  assert.ok(state.reads[1].ids.includes(state.command()));
  assert.equal(state.sends(), 1);
});

test("a coalesced refresh after a gateway failure does not restart polling the form", { timeout: 15_000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const failingRead = { reached: Promise.withResolvers(), resume: Promise.withResolvers() };
  const state = await setup(page, { form: "dialog", start: false, failRead: 2, failingRead });
  await answerForm(page);
  await failingRead.reached.promise;
  await page.evaluate(() => document.querySelector("[data-provider-connection-retry]").click());
  failingRead.resume.resolve();
  await page.waitForTimeout(1000);
  const receipts = state.reads.map(read => read.ids ?? []);
  t.diagnostic(JSON.stringify({ receipts }));
  assert.equal(receipts.length, 3);
  assert.deepEqual(receipts[2], []);
  assert.equal(await page.locator('.queue-item[data-queue-id="intake"]').isVisible(), true);
  assert.equal(state.sends(), 1);
});
