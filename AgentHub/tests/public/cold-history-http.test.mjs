import assert from "node:assert/strict";
import { randomBytes, pbkdf2 } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { chromium } from "playwright";
import { AgentHubStartupCoordinator } from "../../src/application/agent-hub-startup-coordinator.mjs";
import { createRuntimeHealth } from "../../src/application/runtime-health.mjs";
import { mergeActiveTaskHistory, mergeCompletedTaskHistory } from "../../src/application/task-history.mjs";
import { createCodexObservabilityComposition } from "../../src/composition/codex-observability-composition.mjs";
import { createTaskViewComposition } from "../../src/composition/task-view-composition.mjs";
import { fitTaskHistoryPayload } from "../../src/domain/response-budget.mjs";
import { createObservedTaskRun } from "../../src/domain/task-runs.mjs";
import { AsyncSqliteMutationQueue } from "../../src/infrastructure/persistence/async-sqlite-mutation-queue.mjs";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { TaskReadStateStore } from "../../src/infrastructure/persistence/task-read-state-store.mjs";
import { createDesktopControlRouter } from "../../src/interfaces/desktop/desktop-control-router.mjs";
import { createDesktopSnapshotFactory } from "../../src/interfaces/desktop/desktop-snapshot.mjs";
import { createDesktopHistoryProjection, createDesktopTaskHistoryFactory } from "../../src/interfaces/desktop/desktop-task-history.mjs";
import { DesktopTaskService } from "../../src/interfaces/desktop/desktop-task-service.mjs";
import { codexRolloutHistory } from "../../src/interfaces/telegram/task-view-controller.mjs";
import { MiniAppServer } from "../../src/interfaces/web/mini-app-server.mjs";
import { parseCodexRolloutActivity } from "../../src/providers/codex/codex-rollout-activity.mjs";
import { message, observer, row, start, turnId } from "../providers/codex/codex-rollout-answer.fixture.mjs";
import { launchBrowser, snapshot } from "./composer-production.fixture.mjs";

const exercisePool = promisify(pbkdf2);
const completedAt = "2026-11-22T10:00:00.000Z";

test("cold Hub quotes live commentary from its retained Codex rollout and reopens it after reload", { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-cold-quote-"));
  const codexHome = path.join(dataDir, "codex");
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  const threadId = "019f2373-d20b-7880-b672-aad3040ccc52";
  const foreignThreadId = "019f2373-d20b-7880-b672-aad3040ccc53";
  const ambiguousThreadId = "019f2373-d20b-7880-b672-aad3040ccc54";
  const binding = { provider: "codex", threadId, turnId, streamId: "stream-a", projectRoot: dataDir,
    observer: true, exactTurnObserver: true, status: "running", operationKind: "user-turn" };
  const quote = "Check the switch.";
  const commentary = `${quote}\n\nThen check the light.`;
  const groupId = "commentary:switch-check";
  const live = start() + message("switch-check", "commentary", commentary);
  const sources = path.join(codexHome, "sessions", "2026", "07", "02");
  const archived = path.join(codexHome, "archived_sessions");
  const rolloutName = id => `rollout-2026-07-02T20-30-20-${id}.jsonl`;
  const retained = (id, body) => row("session_meta", { id, timestamp: "2026-07-02T20:30:20.000Z" }) + body;
  const rollout = path.join(sources, rolloutName(threadId));
  const storePath = path.join(dataDir, "tasks.json");
  let store = new LocalTaskSyncStore({ filePath: storePath });
  let browser;
  let server;
  try {
    await mkdir(sources, { recursive: true });
    await mkdir(archived);
    await Promise.all([
      writeFile(rollout, retained(threadId, live)),
      writeFile(path.join(sources, rolloutName(foreignThreadId)), retained(threadId, live)),
      writeFile(path.join(sources, rolloutName(ambiguousThreadId)), retained(ambiguousThreadId, live)),
      writeFile(path.join(archived, rolloutName(ambiguousThreadId)), retained(ambiguousThreadId, live)),
    ]);
    await store.load();
    const state = snapshot();
    state.tasks[0].threadId = state.selected.threadId = state.workspaces[0].streams[0].threads[0].id = threadId;
    const activity = parseCodexRolloutActivity(live);
    const service = observer(async () => activity);
    const observed = await service.read(binding);
    const run = createObservedTaskRun(binding, observed);
    service.applyObserved(run, observed);
    const { desktopRunSnapshot } = createDesktopSnapshotFactory({ runs: { titleFor: () => "Check" },
      context: { latestUsage: () => null, compactionFor: () => null } });
    state.tasks[0].running = true;
    state.tasks[0].run = { ...desktopRunSnapshot(run, { operationKind: "user-turn" }), projectionState: "active" };
    const catalog = [...state.tasks, ...[foreignThreadId, ambiguousThreadId].map(id => ({
      provider: "codex", threadId: id, projectRoot: dataDir,
    }))];
    const { knownRolloutPath } = createCodexObservabilityComposition({
      config: { codexRolloutContext: { scanIntervalSeconds: 1 } },
    });
    assert.equal(await knownRolloutPath(threadId), "", "the fresh owner has no remembered path");
    const taskView = createTaskViewComposition({ findCodexRolloutPath: knownRolloutPath,
      ensureCodex: () => assert.fail("trace detail must not contact Codex") });
    const traces = [];
    const commandTrace = { recordBestEffort: event => traces.push(event) };
    const readHistory = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => "codex", threadId: () => threadId, chatId: () => 1 },
      catalog: { entries: () => catalog },
      historyReader: { read: async source => ({ history: store.history(source) }),
        refresh: (source, options) => taskView.readHistory(source, options) },
      runs: { forTask: () => null }, receipts: { forMessage: () => null, forTurn: () => null },
      historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
      responseBudget: { fit: fitTaskHistoryPayload }, commandTrace,
    });
    const router = createDesktopControlRouter({ mutationActions: [], commandTrace, handlers: {
      snapshot: () => state,
      "runtime-health": () => ({ ok: true, ready: true }),
      "select-task": () => ({ selectionChanged: false }),
      "open-task": async params => ({ history: await readHistory(params), snapshot: state }),
      "task-history": readHistory,
    } });
    const secret = "r".repeat(43);
    server = new MiniAppServer({ host: "127.0.0.1", port: 0, localAccessSecret: secret,
      health: { snapshot: () => ({ live: true, ready: true, status: "ready", capabilities: [] }) },
      journalDatabase: { subscribe: () => () => {} }, controlHandler: router.handleDesktopControl,
      recordCommandTrace: commandTrace.recordBestEffort });
    const { url } = await server.start();
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 1320, height: 900 } });
    const session = await context.request.post(url + "api/local-session", {
      headers: { Authorization: "local " + secret }, data: {},
    });
    assert.equal(session.status(), 200);
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
    await page.goto(url, { waitUntil: "load" });
    await page.locator('[data-stream-task-id="stream-a"]:visible').first().click();
    const group = page.locator(`[data-chat-live] [data-trace-group-id="${groupId}"]`);
    await group.waitFor();
    const responsePending = page.waitForResponse(response => {
      if (new URL(response.url()).pathname !== "/api/control") return false;
      const request = response.request().postDataJSON();
      return request?.action === "task-history" && request.params.tracePage?.groupId === groupId;
    });
    const accepted = await group.evaluate(async (node, text) => {
      const range = window.AgentHubMessageDisclosure.domRangeFromOffsets(node, 0, text.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      return addAnnotation(selectedQuotableSelection());
    }, quote);
    const response = await responsePending;
    const traceId = response.request().postDataJSON().params.clientTraceId;
    const stages = traces.filter(event => event.commandId === traceId && event.stage.startsWith("trace-"));
    t.diagnostic(JSON.stringify(stages.map(({ stage, outcome, metadata, monotonicDurationMs }) => ({
      stage, outcome, decision: metadata.decision, monotonicDurationMs,
    }))));
    const annotations = await page.evaluate(() => composerDraftState("stream-a").annotations);
    assert.equal(annotations.length, accepted ? 1 : 0, "an unconfirmed quote stays out of the draft");
    assert.equal(response.status(), 200, await response.text());
    assert.equal(accepted, true);
    assert.ok(stages.some(event => event.stage === "trace-source-locate" && event.outcome === "succeeded"));
    const [annotation] = annotations;
    assert.equal(annotation.quote, quote);
    assert.deepEqual([annotation.source.threadId, annotation.source.turnId, annotation.source.itemId, annotation.source.traceGroupId],
      [threadId, turnId, "switch-check", groupId]);

    for (const [id, refusal] of [[foreignThreadId, /identity unavailable/u], [ambiguousThreadId, /source unavailable/u],
      [threadId, /missing or ambiguous/u]]) {
      const tracePage = { turnId, groupId: id === threadId ? "commentary:missing" : groupId, sourceProof: "turn-range-v1" };
      await assert.rejects(readHistory({ provider: "codex", threadId: id, tracePage }), refusal);
    }

    const done = live + message("final", "final_answer", "Done.")
      + row("event_msg", { type: "task_complete", turn_id: turnId, last_agent_message: "Done." });
    await writeFile(rollout, retained(threadId, done));
    const history = codexRolloutHistory(parseCodexRolloutActivity(done));
    history[0].activityGroups = history[0].activityGroups.map(value => value.id === groupId
      ? { ...value, reasoning: quote } : value);
    await store.recordHistory(binding, [...history, { id: "followup-turn", completed: true, status: "completed",
      prompt: "Check again", messages: [{ role: "user", itemId: "followup-user", text: "Check again",
        responseAnnotations: [{ text: quote, annotation: "Recheck the source", source: annotation.source }] }] }]);
    store.close();
    store = new LocalTaskSyncStore({ filePath: storePath });
    await store.load();
    state.version = "terminal";
    state.tasks[0].running = false;
    delete state.tasks[0].run;
    for (const reload of [false, true]) {
      if (reload) await page.reload({ waitUntil: "load" });
      await page.locator(".msg-annotation-content[data-response-annotation-source]").click();
      const highlighted = page.locator("[data-citation-trace] .msg-source-citation-highlight");
      await highlighted.waitFor();
      assert.equal((await highlighted.allTextContents()).join(""), quote);
    }
  } finally {
    await browser?.close();
    await server?.close();
    store.close();
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    await rm(dataDir, { recursive: true, force: true });
  }
});

function turn(id, historyBody = "", position = 0) {
  const prompt = "Request " + id;
  const answer = "Start " + id + "\n\n" + historyBody + "\n\nEnd " + id;
  return {
    id, status: "completed", completed: true, terminalRevision: 1, prompt, answer,
    startedAt: new Date(Date.parse(completedAt) + position * 1_000).toISOString(),
    completedAt: new Date(Date.parse(completedAt) + position * 1_000 + 1).toISOString(),
    messages: [
      { itemId: id + "-request", role: "user", text: prompt },
      { itemId: id + "-answer", role: "agent", text: answer, phase: "final_answer" },
    ],
  };
}

test("real HTTP cold history paints thirty turns before the background refresh",
  { timeout: 45_000 }, () => verifyColdHistory());
test("cold HTTP history includes the known final behind two newer requests in the first page",
  { timeout: 45_000 }, () => verifyColdHistory("short"));
test("cold HTTP paints the complete final when newer requests alone exceed the transport budget",
  { timeout: 45_000 }, () => verifyColdHistory("large"));
test("scrollback reaches the intervening annotated turn after a disjoint post-paint refresh",
  { timeout: 45_000 }, () => verifyColdHistory("annotated"));

test("the first history response shows committed citations before the indexed turn exists",
  { timeout: 30_000 }, () => verifyFirstCommittedCitation(false));
test("the first history response restores the missing packet for a projected citation",
  { timeout: 30_000 }, () => verifyFirstCommittedCitation(true));
test("the first history response completes an existing thin citation source",
  { timeout: 30_000 }, () => verifyFirstCommittedCitation(true, true));

test("a cold OpenCode final remains visible through the automatic history refresh before indexing",
  { timeout: 30_000 }, async () => {
    const state = snapshot();
    const task = state.tasks[1];
    const id = { provider: "opencode", threadId: task.threadId, turnId: "unindexed-final", revision: 1 };
    const answer = "OpenCode final before indexing.";
    const completed = { ...id, terminalRevision: 1, text: answer, updatedAt: completedAt,
      responseItemId: "native-final", clientUserMessageId: "original-command",
      userMessages: [{ role: "user", itemId: id.turnId, clientUserMessageId: "original-command", text: "Question" }] };
    Object.assign(task, { provider: id.provider, lastAnswerTurnId: id.turnId, lastAnswerRevision: 1,
      latestFinal: { ...id, completedAt } });
    const indexed = [turn("older-open-code-turn", "Older answer", -1)];
    const historyReader = {
      read: async () => ({ history: structuredClone(indexed) }),
      refresh: async () => ({ history: structuredClone(indexed) }),
      committedAnswer: key => key.provider === id.provider && key.threadId === id.threadId && key.turnId === id.turnId
        ? completed : null,
    };
    const readHistory = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => "codex", threadId: () => state.tasks[0].threadId, chatId: () => 1 },
      catalog: { entries: () => state.tasks },
      historyReader, runs: { forTask: () => null },
      historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
      responseBudget: { fit: fitTaskHistoryPayload },
    });
    const followup = Promise.withResolvers();
    const router = createDesktopControlRouter({ mutationActions: [], handlers: {
      snapshot: () => state,
      "runtime-health": () => ({ ok: true, ready: true }),
      "select-task": params => params.deferSnapshot ? { selectionChanged: true, snapshotDeferred: true } : state,
      "open-task": async params => ({ history: await readHistory(params), snapshot: state }),
      "task-history": async (params, context) => {
        if (params.streamId === task.streamId && params.refreshSource) await followup.promise;
        return readHistory(params, context);
      },
    } });
    const secret = "o".repeat(43);
    const server = new MiniAppServer({ host: "127.0.0.1", port: 0, localAccessSecret: secret,
      health: { snapshot: () => ({ live: true, ready: true, status: "ready", capabilities: [] }) },
      journalDatabase: { subscribe: () => () => {} }, controlHandler: router.handleDesktopControl });
    let browser;
    try {
      const { url } = await server.start();
      browser = await launchBrowser();
      const context = await browser.newContext({ viewport: { width: 1320, height: 900 } });
      const session = await context.request.post(url + "api/local-session", {
        headers: { Authorization: "local " + secret }, data: {},
      });
      assert.equal(session.status(), 200);
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
      await page.goto(url, { waitUntil: "load" });
      const automaticRead = page.waitForResponse(response => new URL(response.url()).pathname === "/api/control"
        && response.request().postDataJSON()?.action === "task-history"
        && response.request().postDataJSON().params?.streamId === task.streamId
        && response.request().postDataJSON().params?.refreshSource === true);
      void automaticRead.catch(() => {});
      await page.locator('[data-stream-task-id="stream-b"]:visible').first().click();
      const final = page.locator('[data-chat-pane] [data-role="agent"][data-turn-id="unindexed-final"] > .msg-body');
      await final.waitFor({ state: "visible" });
      assert.equal(await final.innerText(), answer);
      indexed[0] = turn("older-open-code-turn", "New optional history details", -1);
      followup.resolve();
      const second = await automaticRead;
      const { result } = await second.json();
      assert.deepEqual(result.items.map(item => item.id), [indexed[0].id, id.turnId]);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await final.innerText(), answer);
      assert.equal(await final.count(), 1);
    } finally {
      followup.resolve();
      await browser?.close();
      await server.close();
    }
  });

async function verifyFirstCommittedCitation(projectedFinal, thinSource = false) {
  return verifyCommittedCitationInHttp({ projectedFinal, thinSource });
}

async function verifyCommittedCitationInHttp({ projectedFinal = false, thinSource = false, bodyOnly = null }) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-committed-citations-"));
  const state = snapshot();
  const task = state.tasks[1];
  const identity = { provider: task.provider, threadId: task.threadId, turnId: "committed-citation" };
  const clientUserMessageId = "committed-source";
  const label = "Цитата 1";
  const cited = bodyOnly !== "uncited";
  const text = cited ? `Result ${label}${bodyOnly ? `\n\nPlain label: ${label}` : ""}` : "Ordinary uncited result";
  const reference = { index: 1, position: { start: 7, end: 7 + label.length },
    target: { explicitBatch: true, batchScoped: true, clientUserMessageId } };
  const user = { role: "user", itemId: "source-item", clientUserMessageId, text: "Question" };
  const annotations = [{ text: "Exact source", annotation: "Comment" }];
  const itemId = projectedFinal ? "native-final" : "committed-citation:agent:final";
  const previousHistory = bodyOnly ? [{
    id: identity.turnId, status: "completed", completed: true, terminalRevision: 1,
    messages: [{ ...user, responseAnnotations: annotations },
      { role: "agent", itemId, phase: "final", text }],
  }] : projectedFinal ? [{
    id: identity.turnId, active: true, terminalRevision: 1,
    messages: [...(thinSource ? [user] : []),
      { role: "agent", itemId, phase: "final", text, responseAnnotationReferences: [reference] }],
  }] : [];
  const terminalStore = new ProviderTurnTerminalStore({ dataDir });
  const reader = new TaskReadStateStore({ dataDir });
  const secret = "h".repeat(43);
  let browser;
  let server;
  let releaseFollowup;
  const followup = new Promise(resolve => { releaseFollowup = resolve; });
  const background = Promise.withResolvers();
  const backgroundStarted = Promise.withResolvers();
  const exact = Promise.withResolvers();
  const exactStarted = Promise.withResolvers();
  const health = bodyOnly?.startsWith("legacy") ? createRuntimeHealth() : null;
  const ordinary = { provider: "codex", threadId: state.tasks[0].threadId, turnId: "ordinary-indexed",
    terminalRevision: 1, text: "Ordinary answer while legacy citation is held", updatedAt: completedAt };
  const ordinaryHistory = [{ id: ordinary.turnId, status: "completed", completed: true, terminalRevision: 1,
    messages: [{ role: "user", itemId: "ordinary-source", text: "Unrelated question" },
      { role: "agent", itemId: `${ordinary.turnId}:agent:final`, phase: "final", text: ordinary.text }] }];
  let exactReads = 0;
  let readCommittedCitation;
  const syncCitationReads = [];
  let startup;
  let reads = 0;
  const committedReads = [];
  let firstHistory;
  try {
    await reader.initialize();
    await terminalStore.commit({ ...identity, status: "completed", finalAnswer: text,
      lastMessage: { text, updatedAt: completedAt },
      payload: {
        completion: { finalAnswer: text, completedAt, responseAnnotationReferences: projectedFinal || !cited ? [] : [reference] },
        history: { responseText: text, responseItemId: itemId, clientUserMessageId,
          userMessages: [thinSource ? { ...user, responseAnnotations: annotations } : user] },
      } });
    if (health) {
      await terminalStore.commit({ ...ordinary, status: "completed", finalAnswer: ordinary.text,
        lastMessage: { text: ordinary.text, updatedAt: completedAt },
        payload: { completion: { finalAnswer: ordinary.text, completedAt, responseAnnotationReferences: [] } } });
      const legacy = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
      try {
        legacy.prepare(`DELETE FROM ready_answer_citation
          WHERE provider=? AND thread_id=? AND turn_id=?`).run(identity.provider, identity.threadId, identity.turnId);
      } finally { legacy.close(); }
      assert.equal(reader.citationPresence({ ...identity, revision: 1 }), null);
      const [{ TerminalTurnCommitService }, { TurnEndDeliveryService }, { TurnEndNotificationRegistry },
        { createDesktopHistoryProjection }] = await Promise.all([
        import("../../src/application/terminal-turn-commit-service.mjs"),
        import("../../src/application/turn-end-delivery-service.mjs"),
        import("../../src/application/turn-end-notifications.mjs"),
        import("../../src/interfaces/desktop/desktop-task-history.mjs"),
      ]);
      const delivery = new TurnEndDeliveryService({ notifications: new TurnEndNotificationRegistry(),
        terminalCommits: new TerminalTurnCommitService({ store: terminalStore }) });
      const readStateStore = {
        citationPresence: key => reader.citationPresence(key),
        committedAnswer(key) {
          syncCitationReads.push(key);
          return reader.committedAnswer(key);
        },
      };
      ({ readCommittedCitation } = createDesktopHistoryProjection({ readStateStore, turnEndDelivery: {
        async recoverLegacyCitation(key) {
          exactReads += 1;
          assert.deepEqual(key, { ...identity, revision: 1 });
          exactStarted.resolve();
          await exact.promise;
          return delivery.recoverLegacyCitation(key);
        },
      } }));
    }
    let row = { ...identity, text, updatedAt: completedAt, terminalRevision: 1 };
    const readHistory = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => "codex", threadId: () => state.tasks[0].threadId, chatId: () => 1 },
      catalog: { entries: () => state.tasks },
      latestMessage: binding => binding.threadId === identity.threadId ? row : health ? ordinary : null,
      historyReader: {
        read: async binding => ({ history: binding.threadId === identity.threadId
          ? structuredClone(previousHistory) : health ? structuredClone(ordinaryHistory) : [turn("startup")] }),
        readCommittedCitation,
        supersededAnswer: key => reader.supersedes(key),
        committedAnswer: (key) => {
          const record = reader.committedAnswer(key);
          committedReads.push({ key, matched: Boolean(record) });
          return record;
        },
      },
      receipts: {
        forMessage: ({ provider, threadId, clientUserMessageId: id }) => (
          !thinSource && provider === identity.provider && threadId === identity.threadId && id === clientUserMessageId
            ? { clientUserMessageId, result: { responseAnnotations: annotations } }
            : null
        ),
      },
      runs: { forTask: () => null },
      historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
      responseBudget: { fit: fitTaskHistoryPayload },
    });
    const router = createDesktopControlRouter({ mutationActions: [], handlers: {
      snapshot: () => state,
      "runtime-health": () => ({ ok: true, ready: true }),
      "select-task": params => params.deferSnapshot ? { selectionChanged: true, snapshotDeferred: true } : state,
      "open-task": async params => ({ history: await readHistory(params), snapshot: state }),
      "task-history": async (params, context) => {
        if (params.streamId !== task.streamId) return readHistory(params, context);
        const first = ++reads === 1;
        if (!first) await followup;
        const result = await readHistory(params, context);
        if (first) firstHistory = result;
        return result;
      },
    } });
    server = new MiniAppServer({ host: "127.0.0.1", port: 0, localAccessSecret: secret,
      health: health ?? { snapshot: () => ({ live: true, ready: true, status: "ready", capabilities: [] }) },
      journalDatabase: { subscribe: () => () => {} }, controlHandler: router.handleDesktopControl });
    const { url } = await server.start();
    if (health) {
      const noOp = async () => {};
      startup = new AgentHubStartupCoordinator({
        health, telegramEnabled: false, startMiniApp: async () => ({ url }),
        startDesktopControl: noOp, startRuntimeCommand: noOp, startHubMcp: noOp, sanitizeRollouts: noOp,
        initializeProvider: noOp, providerIsRunning: () => true, backfillProviderMetadata: noOp,
        markReady: noOp, hasPendingRestart: () => false,
        startTimers: noOp, readyMessage: () => "", waitForever: noOp, log: () => {},
        retryTerminalProjections: async ({ signal }) => {
          backgroundStarted.resolve();
          await background.promise;
          await terminalStore.backfillReadyAnswerTitles({ signal });
        },
      });
      await startup.start();
      await backgroundStarted.promise;
      assert.equal(health.snapshot().ready, true);
    }
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 1320, height: 900 } });
    const session = await context.request.post(url + "api/local-session", {
      headers: { Authorization: "local " + secret }, data: {},
    });
    assert.equal(session.status(), 200);
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
    await page.goto(url, { waitUntil: "load" });
    await page.evaluate(expectedText => {
      window.firstCitedFrame = new Promise(resolve => {
        const read = () => {
          const body = document.querySelector('[data-chat-pane] [data-role="agent"][data-turn-id="committed-citation"] > .msg-body');
          if (!body?.getClientRects().length || !body.textContent.includes(expectedText)) return requestAnimationFrame(read);
          resolve({ cards: body.querySelectorAll("button[data-response-citation-target]").length,
            plain: body.textContent.includes("Plain label: Цитата 1") });
        };
        requestAnimationFrame(read);
      });
    }, cited ? "Result" : text);
    await page.locator('[data-stream-task-id="stream-b"]:visible').first().click();
    const final = page.locator('[data-chat-pane] [data-role="agent"][data-turn-id="committed-citation"]').first();
    if (health) {
      await exactStarted.promise;
      assert.equal(await final.count(), 0, "the exact legacy answer cannot paint a plain label while its citation is loading");
      assert.equal(health.snapshot().ready, true);
      const another = await browser.newContext();
      const login = await another.request.post(url + "api/local-session", {
        headers: { Authorization: "local " + secret }, data: {},
      });
      assert.equal(login.status(), 200);
      const ordinaryPage = await another.newPage();
      await ordinaryPage.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
      await ordinaryPage.goto(url, { waitUntil: "load" });
      const ordinaryFinal = ordinaryPage.locator('[data-chat-pane] [data-role="agent"][data-turn-id="ordinary-indexed"]');
      await ordinaryFinal.getByText(ordinary.text, { exact: true }).waitFor({ timeout: 5_000 });
      assert.equal(await ordinaryFinal.locator("button[data-response-citation-target]").count(), 0);
      await another.close();
      assert.equal(exactReads, 1);
      if (bodyOnly === "legacy-index-race") {
        // Let the real background indexer win after the request observed
        // unknown, but before the exact worker finally reads the terminal.
        await terminalStore.backfillReadyAnswerTitles();
        assert.equal(reader.citationPresence({ ...identity, revision: 1 }), true);
      }
      if (bodyOnly === "legacy-revision-race") {
        const revisedText = `${text}\n\nReplacement revision`;
        const replacement = await terminalStore.commit({
          ...identity, status: "completed", finalAnswer: revisedText,
          lastMessage: { text: revisedText, updatedAt: completedAt },
          payload: { completion: { finalAnswer: revisedText, completedAt, responseAnnotationReferences: [reference] },
            history: { responseText: revisedText, responseItemId: itemId, clientUserMessageId, userMessages: [user] } },
        });
        assert.equal(replacement.terminal.terminalRevision, 2);
        assert.equal(reader.citationPresence({ ...identity, revision: 1 }), undefined);
        row = { ...row, text: revisedText, terminalRevision: 2 };
        previousHistory[0].terminalRevision = 2;
        previousHistory[0].messages.at(-1).text = revisedText;
      }
      exact.resolve();
    }
    await final.waitFor();
    assert.deepEqual(await page.evaluate(() => window.firstCitedFrame), { cards: Number(cited), plain: cited && Boolean(bodyOnly) });
    const [item] = firstHistory.items;
    const displayed = item.messages.find(message => message.role === "agent");
    assert.equal(displayed.itemId, itemId);
    assert.equal(item.terminalRevision, row.terminalRevision);
    assert.equal(displayed.text, row.text);
    assert.deepEqual(displayed.responseAnnotationReferences, cited ? [reference] : undefined);
    const users = item.messages.filter(message => message.role === "user");
    assert.equal(users.length, 1);
    assert.deepEqual(users[0].responseAnnotations, annotations);
    const button = final.locator("button[data-response-citation-target]");
    assert.equal(await button.count(), Number(cited));
    if (cited) {
      assert.equal(await button.getAttribute("data-response-citation-target"), "client\u001f" + clientUserMessageId);
      await button.click();
      await page.locator(".msg-annotation-content.is-citation-target").waitFor({ timeout: 4000 });
    }
    if (health) {
      assert.deepEqual(committedReads, []);
      if (bodyOnly === "legacy-revision-race") {
        assert.deepEqual(syncCitationReads.map(({ revision }) => revision), [2]);
        assert.match(await final.textContent(), /Replacement revision/u);
      } else assert.deepEqual(syncCitationReads, []);
      releaseFollowup();
      await page.reload();
      await button.click();
      await page.locator(".msg-annotation-content.is-citation-target").waitFor();
      assert.equal(exactReads, 1);
    } else assert.deepEqual(committedReads, [{
      key: { ...identity, ...(bodyOnly ? { revision: 1, citedOnly: true } : {}) },
      matched: cited,
    }]);
  } finally {
    releaseFollowup();
    exact.resolve();
    background.resolve();
    await startup?.waitForBackgroundWork();
    await browser?.close();
    await server?.close();
    await reader.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

test("a completed body-only history projection shows its committed citation in the first chat frame",
  { timeout: 30_000 }, () => verifyCommittedCitationInHttp({ bodyOnly: "cited" }));
test("a retained body-only projection shows citations right after Ready while background recovery is held",
  { timeout: 30_000 }, () => verifyCommittedCitationInHttp({ bodyOnly: "legacy" }));
test("a legacy body-only citation keeps its worker result when backfill indexes it first",
  { timeout: 30_000 }, () => verifyCommittedCitationInHttp({ bodyOnly: "legacy-index-race" }));
test("a legacy body-only citation retries history when its terminal revision changes during the read",
  { timeout: 30_000 }, () => verifyCommittedCitationInHttp({ bodyOnly: "legacy-revision-race" }));
test("an ordinary body-only projection skips the full committed answer payload",
  { timeout: 30_000 }, () => verifyCommittedCitationInHttp({ bodyOnly: "uncited" }));

test("exact quote HTTP timings survive a full browser resource buffer and join the Hub receipt", { timeout: 30_000 }, async () => {
  const state = snapshot();
  const traces = [];
  const secret = "q".repeat(43);
  const router = createDesktopControlRouter({
    mutationActions: [],
    handlers: {
      snapshot: () => state,
      "runtime-health": () => ({ ok: true, ready: true }),
      "open-task": () => ({ snapshot: state }),
      "task-history": ({ provider, threadId, tracePage }) => {
        if (!tracePage?.groupId) return { provider, threadId, items: [] };
        if (tracePage.groupId.endsWith(":missing")) throw new Error("missing fixture trace group");
        return { provider, threadId, tracePage: { turnId: tracePage.turnId,
          groups: [{ id: tracePage.groupId, reasoning: "Exact source ".repeat(400) }] } };
      },
    },
    commandTrace: { recordBestEffort: item => traces.push(item) },
  });
  const server = new MiniAppServer({ host: "127.0.0.1", port: 0, localAccessSecret: secret,
    journalDatabase: { subscribe: () => () => {} }, controlHandler: router.handleDesktopControl,
    recordCommandTrace: item => traces.push(item) });
  let browser;
  try {
    const { url } = await server.start();
    browser = await launchBrowser();
    const context = await browser.newContext();
    const session = await context.request.post(url + "api/local-session", {
      headers: { Authorization: "local " + secret }, data: {},
    });
    assert.equal(session.status(), 200);
    const page = await context.newPage();
    const reporting = [];
    let rejectedQuoteTrace = false;
    page.on("response", response => {
      if (new URL(response.url()).pathname === "/api/command-trace/client-events") {
        reporting.push(response.status());
      }
    });
    await page.route("**/api/command-trace/client-events", async route => {
      const events = route.request().postDataJSON()?.events ?? [];
      if (!rejectedQuoteTrace && events.some(event => event.metadata?.trigger === "exact-quote")) {
        rejectedQuoteTrace = true;
        await route.fulfill({ status: 503, body: "fixture trace interruption" });
      } else await route.continue();
    });
    await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
    await page.goto(url, { waitUntil: "load" });
    await page.locator('[data-stream-task-id="stream-a"]:visible').first().waitFor();
    const response = page.waitForResponse(value => new URL(value.url()).pathname === "/api/control"
      && value.request().postDataJSON()?.params?.clientTraceId === "quote-http-success");
    const results = await page.evaluate(async () => {
      performance.clearResourceTimings();
      performance.setResourceTimingBufferSize(0);
      const identity = { provider: "codex", threadId: "thread-a", streamId: "stream-a" };
      const read = (groupId, id) => requestTracePage(identity, { turnId: "exact-turn", groupId }, id);
      const [found, missing] = await Promise.allSettled([
        read("reasoning:found", "quote-http-success"), read("reasoning:missing", "quote-http-failure"),
      ]);
      return { found: found.value?.groups[0].id, missing: missing.status,
        buffered: performance.getEntriesByType("resource").length };
    });
    assert.deepEqual(results, { found: "reasoning:found", missing: "rejected", buffered: 0 });
    assert.equal((await (await response).allHeaders())["content-encoding"], undefined);
    await page.evaluate(async () => {
      const trace = window.AgentHubCommandTrace;
      for (let attempt = 0; attempt < 12; attempt += 1) {
        if (!trace.diagnostics().pending && !trace.diagnostics().flushing) break;
        await trace.flush();
        if (trace.diagnostics().flushing) await new Promise(requestAnimationFrame);
      }
    });
    assert.equal(rejectedQuoteTrace, true);
    for (const [id, status] of [["quote-http-success", 200], ["quote-http-failure", 400]]) {
      const browserSpans = traces.filter(span => span.commandId === id && span.metadata.action === "http-history-resource");
      const [browserSpan] = browserSpans;
      const serverSpan = traces.find(span => span.commandId === id && span.stage === "http-read" && span.outcome !== "started");
      assert.ok(browserSpan && serverSpan, JSON.stringify(traces.filter(span => span.commandId === id)
        .map(({ stage, outcome, metadata }) => [stage, outcome, metadata?.action]))
        + JSON.stringify({ reporting, diagnostics: await page.evaluate(() => window.AgentHubCommandTrace.diagnostics()) }));
      assert.equal(browserSpan.metadata.statusCode, status);
      assert.equal(browserSpans.length, 1);
      assert.equal(browserSpan.outcome, status === 200 ? "succeeded" : "failed");
      assert.equal(browserSpan.metadata.httpRequestId, serverSpan.metadata.wireRequestId);
      assert.equal(browserSpan.metadata.fetchCount, 1);
      assert.ok(Number.isSafeInteger(browserSpan.metadata.fetchInvokedAtMs));
      assert.ok(Number.isSafeInteger(browserSpan.metadata.browserRequestStartedAtMs));
      assert.ok(browserSpan.metadata.browserBeforeRequestMs >= 0);
      for (const key of ["routeDispatchMs", "authorizationMs", "bodyReadMs", "bodyParseMs"]) {
        assert.ok(serverSpan.metadata[key] >= 0, key);
      }
    }
  } finally {
    await browser?.close();
    await server.close();
  }
});

async function verifyColdHistory(newerRequests = "none") {
  const latestOutsideTail = newerRequests !== "none";
  const oversizedRequests = newerRequests === "large" || newerRequests === "annotated";
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-cold-http-history-"));
  const store = new LocalTaskSyncStore({ filePath: path.join(root, "history.json"), historyLimit: 50 });
  const state = snapshot();
  const newest = turn("latest-b", randomBytes(18_000).toString("base64"), 1000);
  Object.assign(state.tasks[1], {
    projectRoot: root, lastAnswerTurnId: newest.id, lastAnswerAt: newest.completedAt,
    latestFinal: { provider: "codex", threadId: "thread-b", turnId: newest.id, revision: 1 },
  });
  const [taskA, taskB] = state.tasks.map(task => ({ ...task, projectRoot: root }));
  const retainedThreads = Array.from({ length: 24 }, (_, index) => ({ ...taskB, threadId: "archive-" + index }));
  const studies = [];
  const traces = [];
  const refreshedThreads = [];
  const jobs = [];
  let browser;
  let server;
  let releaseFollowup;
  const followup = new Promise(resolve => { releaseFollowup = resolve; });
  let finishRefresh;
  const refreshed = new Promise(resolve => { finishRefresh = resolve; });
  let releaseSelect;
  const select = new Promise(resolve => { releaseSelect = resolve; });
  let widerFinished = false;
  try {
    await store.load();
    for (const [i, thread] of retainedThreads.entries()) {
      await store.recordHistory(thread, Array.from({ length: 50 },
        (_, index) => turn("archive-" + i + "-" + index, "", index)), {});
    }
    await store.recordHistory(taskA, [turn("retained-a")], {});
    const old = Array.from({ length: 19 }, (_, index) => turn("old-b-" + index,
      randomBytes(latestOutsideTail && index < 18 ? 25_000 : 4_000).toString("base64"), 900 + index));
    const userOnly = [1001, 1002].map(position => {
      const value = turn("user-only-" + position, "", position);
      if (!oversizedRequests) return { ...value, answer: "", messages: value.messages.slice(0, 1) };
      if (newerRequests === "annotated") {
        const middle = position === 1001;
        const messages = [{ ...value.messages[0], responseAnnotations: [
          { text: "X".repeat(middle ? 460_000 : 510_000), annotation: "kept quote" },
        ] }];
        if (!middle) messages.push(...Array.from({ length: 25 }, (_, i) => ({
          role: "user", itemId: value.id + "-extra-" + i, text: i + " " + "Y".repeat(11_990),
        })));
        return { ...value, answer: "", messages };
      }
      const messages = Array.from({ length: 55 }, (_, index) => ({
        itemId: value.id + "-request-" + index, role: "user",
        text: `${position}-${index} ` + "X".repeat(11_990),
      }));
      return { ...value, prompt: messages[0].text, answer: "", messages };
    });
    await store.recordHistory(taskB, [...old, newest, ...(latestOutsideTail ? userOnly : [])], {});
    const readHistory = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => "codex", threadId: () => "thread-a", chatId: () => 1 },
      catalog: { entries: () => [taskA, taskB],
        threadsForStream: id => id === "stream-b" ? [...retainedThreads, taskB] : [taskA] },
      historyReader: {
        readPage: (refs, options) => store.readHistoryPage(refs, options),
        read: task => ({ history: store.history(task) }),
        refresh: async task => { refreshedThreads.push(task.threadId); return {}; },
      },
      runs: { forTask: () => null },
      historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
      responseBudget: { fit: fitTaskHistoryPayload },
    });
    const router = createDesktopControlRouter({
      mutationActions: [],
      handlers: {
        snapshot: () => state,
        "runtime-health": () => ({ ok: true, ready: true }),
        "open-task": async (params, context) => ({ history: await readHistory(params, context), snapshot: state }),
        "select-task": async params => {
          if (params.streamId === taskB.streamId && params.deferSnapshot) await select;
          return params.deferSnapshot ? { selectionChanged: true, snapshotDeferred: true } : state;
        },
        "task-history": async (params, context) => {
          if (params.streamId !== taskB.streamId) return readHistory(params, context);
          const study = { id: params.clientTraceId, limit: params.limit, cold: params.coldHistory === true,
            startedAt: performance.now() };
          studies.push(study);
          const beforePaint = studies.length === 1;
          if (!beforePaint) await followup;
          const result = await readHistory(params, context);
          if (studies.length === 1 && process.env.AGENT_HUB_TEST_HISTORY_POOL_LOAD === "1") {
            jobs.push(exercisePool("synthetic", "background", 4_000_000, 32, "sha256"));
          }
          Object.assign(study, { storageAndProjectionMs: performance.now() - study.startedAt,
            jsonBytes: Buffer.byteLength(JSON.stringify(result)), start: result.start, end: result.end,
            total: result.total, notModified: result.notModified === true });
          if (!beforePaint) {
            widerFinished = true;
            if (params.refreshSource) finishRefresh();
          }
          return result;
        },
      },
      commandTrace: { recordBestEffort: item => traces.push(item) },
    });
    const secret = "h".repeat(43);
    server = new MiniAppServer({ host: "127.0.0.1", port: 0, localAccessSecret: secret,
      journalDatabase: { subscribe: () => () => {} }, controlHandler: router.handleDesktopControl,
      recordCommandTrace: item => traces.push(item) });
    const { url } = await server.start();
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const session = await context.request.post(url + "api/local-session", {
      headers: { Authorization: "local " + secret }, data: {},
    });
    assert.equal(session.status(), 200);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
    await page.goto(url, { waitUntil: "load" });
    const tab = id => page.locator('[data-stream-task-id="' + id + '"]:visible').first();
    await tab(taskB.streamId).waitFor();
    assert.equal(await page.title(), "Agent Hub");
    const request = page.waitForResponse(response => {
      if (!new URL(response.url()).pathname.endsWith("/api/control")) return false;
      const body = response.request().postDataJSON();
      return body?.action === "task-history" && body.params?.streamId === taskB.streamId;
    });
    const start = performance.now();
    await tab(taskB.streamId).click();
    const response = await request;
    const final = page.locator('[data-chat-pane] [data-role="agent"][data-turn-id="latest-b"]').first();
    await final.waitFor();
    const displayed = await final.textContent();
    assert.ok(displayed.includes("Start latest-b") && displayed.includes(newest.answer.split("\n\n")[1])
      && displayed.includes("End latest-b"));
    const lastUser = page.locator('[data-chat-pane] [data-role="user"][data-turn-id="latest-b"]').first();
    assert.match(await lastUser.textContent(), /Request latest-b/u);
    const firstPaint = performance.now() - start;
    if (oversizedRequests) {
      const reply = await response.json();
      assert.equal(reply.ok, true, reply.error);
      assert.deepEqual(reply.result.items.map(item => item.id), [newest.id]);
      assert.ok(studies[0].jsonBytes <= 850_000);
      assert.ok(reply.result.transportTruncated);
      assert.equal(reply.result.nextBefore, reply.result.total - 3);
      assert.equal(reply.result.end, reply.result.start + 1);
      assert.equal(reply.result.items[0].answer, newest.answer);
    }
    await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const trace = window.AgentHubCommandTrace;
      for (let attempt = 0; attempt < 12; attempt += 1) {
        if (!trace.diagnostics().pending && !trace.diagnostics().flushing) break;
        await trace.flush();
        if (trace.diagnostics().flushing) await new Promise(requestAnimationFrame);
      }
    });
    const paintTrace = traces.find(span => span.commandId === studies[0].id
      && span.metadata?.action === "history-page-paint" && span.outcome === "succeeded");
    assert.ok(paintTrace, "navigation trace must witness the visible canonical page: "
      + JSON.stringify(traces.filter(span => span.metadata?.action === "history-page-paint")
        .map(span => [span.commandId, span.outcome, span.metadata?.render, span.metadata?.trigger])));
    assert.equal(widerFinished, false);
    assert.equal(refreshedThreads.includes(taskB.threadId), false,
      "cold history must not start provider refresh ahead of the first paint");
    const responseTiming = response.request().timing();
    const phaseTrace = traces.filter(span => span.commandId === studies[0].id)
      .map(({ stage, outcome, observedAtMs, monotonicDurationMs, metadata }) =>
        ({ stage, outcome, observedAtMs, monotonicDurationMs, route: metadata?.route,
          action: metadata?.action, responseBytes: metadata?.responseBytes, jsonBytes: metadata?.jsonBytes,
          compression: metadata?.compression, threadCpuWindowMs: metadata?.threadCpuWindowMs,
          loopActiveWindowMs: metadata?.loopActiveWindowMs, browserBeforeRequestMs: metadata?.browserBeforeRequestMs,
          browserRequestToHeadersMs: metadata?.browserRequestToHeadersMs,
          browserBodyTransferMs: metadata?.browserBodyTransferMs, encodedBodyBytes: metadata?.encodedBodyBytes }));
    const sqlSelection = phaseTrace.filter(span => span.outcome === "succeeded"
      && ["history-indexed-range", "history-indexed-chronology"].includes(span.stage));
    assert.ok(sqlSelection.length > 0, "the cold page used the order index");
    for (const stage of ["history-thread-totals", "history-hydrate-rows", "history-merge-visible-turns"]) {
      assert.ok(phaseTrace.some(span => span.stage === stage && span.outcome === "succeeded"
        && span.monotonicDurationMs >= 0), stage);
    }
    assert.equal((await response.json()).result.recoveryDeferred, true);
    assert.ok(!phaseTrace.some(span => span.stage === "history-terminal-identity-repair-sqlite"),
      "the first paint must not depend on the mutation queue");
    const parsedResponse = phaseTrace.find(span => span.action === "http-history-json-parse" && span.outcome === "succeeded");
    const resource = phaseTrace.find(span => span.action === "http-history-resource");
    assert.ok(parsedResponse);
    assert.equal(resource.encodedBodyBytes, Number((await response.allHeaders())["content-length"]));
    console.log("cold-history-measurements", JSON.stringify({
      first: studies[0], firstPaint, browserTiming: responseTiming,
      url, contentEncoding: (await response.allHeaders())["content-encoding"] ?? "identity",
      tracedPaintMs: paintTrace.monotonicDurationMs, stages: phaseTrace,
    }));
    if (!latestOutsideTail && process.env.AGENT_HUB_TEST_HISTORY_SCREENSHOT) {
      await page.screenshot({ path: process.env.AGENT_HUB_TEST_HISTORY_SCREENSHOT });
    }
    await tab(taskA.streamId).click();
    const firstA = page.locator('[data-chat-pane] [data-role="agent"][data-turn-id="retained-a"]').first();
    await firstA.waitFor();
    const repeat = performance.now();
    await tab(taskB.streamId).click();
    await final.waitFor();
    const retainedPaint = performance.now() - repeat;
    releaseSelect();
    releaseFollowup();
    if (oversizedRequests) {
      await page.locator('[data-chat-pane] [data-role="user"][data-turn-id="user-only-1002"]').first().waitFor();
    } else {
      await page.locator('[data-chat-pane] [data-role="agent"][data-turn-id="old-b-14"]').first().waitFor({ state: "attached" });
      assert.match(await final.textContent(), /End latest-b/u);
    }
    assert.deepEqual(errors, []);
    await refreshed;
    if (newerRequests === "annotated") {
      const latest = studies.find(study => study.start === studies[0].end + 1 && study.end === study.total);
      assert.ok(latest, "the refresh leaves exactly one intervening turn");
      const olderRequest = page.waitForResponse(response => {
        if (!new URL(response.url()).pathname.endsWith("/api/control")) return false;
        const body = response.request().postDataJSON();
        return body?.action === "task-history" && body.params?.before != null;
      });
      await page.locator("[data-history-load]").click();
      const loaded = await olderRequest;
      assert.equal(loaded.request().postDataJSON().params.before, latest.start);
      const reply = await loaded.json();
      assert.equal(reply.ok, true, reply.error);
      const previous = reply.result;
      const middle = previous.items.find(item => item.id === "user-only-1001");
      assert.equal(middle.messages.length, 1);
      assert.equal(middle.messages[0].responseAnnotations[0].text.length, 460_000);
      await page.locator('[data-chat-pane] [data-role="user"][data-turn-id="user-only-1001"]').first().waitFor();
    }
    if (oversizedRequests) {
      const older = await readHistory({ ...taskB, before: studies[0].start, limit: 30 });
      assert.equal(older.items.at(-1).id, old.at(-1).id);
    }
    assert.ok(refreshedThreads.includes(taskB.threadId));
    console.log("retained-history-measurements", JSON.stringify({ retainedPaint, requests: studies }));
    assert.equal(studies[0].limit, 30);
    assert.equal((await response.allHeaders())["content-encoding"], undefined);
    const visibleTurns = studies[0].total - studies[0].start;
    if (latestOutsideTail) assert.ok(visibleTurns >= 3 && visibleTurns < 30, "heavy page fits the transport budget");
    else assert.equal(visibleTurns, 30);
    assert.equal(studies.filter(study => study.cold && study.id === studies[0].id).length, 1);
    const sameNavigationSettled = studies.some(study => !study.cold && study.id === studies[0].id);
    assert.ok(sameNavigationSettled, "post-paint recovery keeps the opening trace ID");
  } finally {
    releaseFollowup();
    releaseSelect();
    await Promise.allSettled(jobs);
    await browser?.close();
    await server?.close();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
}

test("a direct turn link paints before an unrelated busy history writer", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-addressed-turn-"));
  const store = new LocalTaskSyncStore({ filePath: path.join(root, "history.json") });
  const state = snapshot();
  const [selected, target] = state.tasks.map(task => ({ ...task, projectRoot: root }));
  const addressed = turn("addressed-ready", "Exact retained answer.", 1);
  const latest = turn("unrelated-legacy", "Unrelated answer.", 2);
  const route = ["#/chat", target.provider, target.threadId, "turn", target.threadId, addressed.id].join("/");
  const linkSource = turn("source", "[Open the retained turn](" + route + ")");
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const traces = [];
  let writer, browser, server, releaseTimer;
  let releasedAt;
  const unblock = () => {
    releasedAt ??= Date.now();
    release.resolve();
  };
  try {
    await store.load();
    await store.recordHistory(selected, [linkSource]);
    await store.recordHistory(target, [addressed, latest]);
    const projection = createDesktopHistoryProjection({ taskSyncStore: store });
    const readHistory = createDesktopTaskHistoryFactory({
      selection: { activeProvider: () => selected.provider, threadId: () => selected.threadId, chatId: () => 1 },
      catalog: { entries: () => [selected, target] },
      historyReader: {
        readPage: projection.readHistoryPage,
        readTurn: projection.readExactHistoryTurn,
        read: binding => ({ history: store.history(binding) }),
      },
      runs: { forTask: () => null },
      historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
      responseBudget: { fit: fitTaskHistoryPayload },
    });
    const service = new DesktopTaskService({
      catalog: () => [selected, target],
      refreshCatalog: async () => [selected, target],
      currentThread: streamId => [selected, target].find(task => task.streamId === streamId),
      taskHistory: readHistory,
      readTurn: async () => null,
      dispatchCommand: async () => ({ snapshotDeferred: true }),
      commandTaskTarget: value => value,
      samePath: (left, right) => left === right,
    });
    const router = createDesktopControlRouter({
      mutationActions: [],
      handlers: {
        snapshot: () => state,
        "runtime-health": () => ({ ok: true, ready: true }),
        "task-history": readHistory,
        "open-task": async (params, context) => ({ history: await readHistory(params, context), snapshot: state }),
        "open-turn": (params, context) => {
          releaseTimer ??= setTimeout(unblock, 3_000);
          return service.openTurn(params, context);
        },
      },
    });
    const secret = "h".repeat(43);
    server = new MiniAppServer({ host: "127.0.0.1", port: 0, localAccessSecret: secret,
      journalDatabase: { subscribe: () => () => {} }, controlHandler: router.handleDesktopControl,
      recordCommandTrace: span => traces.push(span) });
    const { url } = await server.start();
    const executablePath = process.env.AGENT_HUB_TEST_CHROMIUM_EXECUTABLE;
    browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: "chromium" }), headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    assert.equal((await context.request.post(url + "api/local-session", {
      headers: { Authorization: "local " + secret }, data: {},
    })).status(), 200);
    const page = await context.newPage();
    await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
    await page.goto(url, { waitUntil: "load" });
    const link = page.getByRole("link", { name: "Open the retained turn" });
    await link.waitFor({ timeout: 6_000 });
    assert.equal(await link.getAttribute("href"), route);
    assert.notEqual(await link.getAttribute("data-agent-hub-turn-link"), null);

    const enqueue = AsyncSqliteMutationQueue.prototype.run;
    t.mock.method(AsyncSqliteMutationQueue.prototype, "run", function (operation, options) {
      if (!options?.requestId?.startsWith("task-sync:history:")) return enqueue.call(this, operation, options);
      return enqueue.call(this, async () => {
        entered.resolve();
        await release.promise;
        return operation();
      }, options);
    });
    writer = store.recordHistory({ ...target, streamId: "writer", threadId: "writer" }, [turn("background")]);
    await entered.promise;

    const [response] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === "/api/control"
        && response.request().method() === "POST"
        && response.request().postDataJSON()?.action === "open-turn", { timeout: 9_000 }),
      link.evaluate(node => { location.hash = node.hash; }),
    ]);
    const { clientTraceId } = response.request().postDataJSON().params;
    const payload = await response.json();
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.result.history.focusedItem.id, addressed.id);
    await page.locator('[data-chat-pane] [data-role="agent"][data-turn-id="addressed-ready"]').first()
      .waitFor({ timeout: 6_000 });
    const paint = () => traces.find(span => span.commandId === clientTraceId
      && span.metadata?.action === "addressed-turn-paint" && span.outcome === "succeeded");
    for (let attempt = 0; attempt < 20 && !paint(); attempt++) {
      await page.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await window.AgentHubCommandTrace.flush();
      });
    }
    const painted = paint();
    assert.ok(painted, "navigation must confirm paint with the exact message in the viewport");
    const phases = traces.filter(span => span.commandId === clientTraceId && span.outcome === "succeeded");
    const elapsed = (stage, action) => phases.find(span => span.stage === stage
      && (!action || span.metadata?.action === action))?.monotonicDurationMs;
    const resource = phases.find(span => span.metadata?.action === "http-control-resource"
      && span.metadata.trigger === "open-turn");
    const repair = phases.find(span => span.stage === "history-terminal-identity-repair-sqlite")?.metadata;
    const responseWrite = phases.find(span => span.stage === "http-response-write" && span.metadata?.action === "open-turn");
    t.diagnostic(JSON.stringify({
      clientTraceId, holdMs: 3000, paintMs: painted.monotonicDurationMs,
      bindingMs: elapsed("open-turn-binding"), journalMs: elapsed("open-turn-journal"),
      queueMs: repair?.queueWaitMs, workMs: repair?.executionMs,
      serverMs: elapsed("http-control", "open-turn"), writeMs: responseWrite?.monotonicDurationMs,
      responseToPaintMs: painted.observedAtMs - responseWrite?.observedAtMs,
      headersMs: resource?.metadata.browserRequestToHeadersMs, bodyMs: resource?.metadata.browserBodyTransferMs,
      parseMs: elapsed("ui-control", "http-control-json-parse"), ackMs: elapsed("client-ack"),
    }));
    assert.ok(releasedAt === undefined || painted.observedAtMs < releasedAt,
      "the focused turn must paint while the unrelated writer is held");
    assert.equal(payload.result.history.recoveryDeferred, true);
    assert.equal(painted.metadata.turnId, addressed.id);
    assert.equal(painted.metadata.threadId, target.threadId);
    assert.ok(elapsed("ui-control", "http-control-json-parse") >= 0);
    assert.equal(resource?.metadata.fetchCount, 1);
    assert.ok(resource.metadata.browserRequestToHeadersMs >= 0);
    assert.ok(resource.metadata.browserBodyTransferMs >= 0);
  } finally {
    clearTimeout(releaseTimer);
    unblock();
    await writer;
    await browser?.close();
    await server?.close();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
