import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { mergeActiveTaskHistory, mergeCompletedTaskHistory } from "../../src/application/task-history.mjs";
import { TaskReadStateStore, taskHasUnreadAnswer } from "../../src/infrastructure/persistence/task-read-state-store.mjs";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { createDesktopTaskHistoryFactory } from "../../src/interfaces/desktop/desktop-task-history.mjs";
import { createDesktopSnapshotFactory } from "../../src/interfaces/desktop/desktop-snapshot.mjs";
import { DesktopReadModelService } from "../../src/interfaces/desktop/desktop-read-model-service.mjs";
import { DesktopTaskService } from "../../src/interfaces/desktop/desktop-task-service.mjs";
import { createLocalWebviewSession } from "../../src/interfaces/web/local-webview-session.mjs";
import { MiniAppServer } from "../../src/interfaces/web/mini-app-server.mjs";
import { launchBrowser } from "./composer-production.fixture.mjs";
import { openClientEventFixture } from "./client-event.fixture.mjs";

test("ordinary history reads and paints the durable Stream head during a held OpenCode catalog refresh", { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hub-history-rebind-"));
  const databaseFile = path.join(dir, "journal.sqlite");
  const workspaceCatalog = new WorkspaceCatalogStore({ databaseFile });
  const taskSync = new LocalTaskSyncStore({ databaseFile, filePath: path.join(dir, "task-sync.json") });
  const readStateStore = new TaskReadStateStore({ dataDir: dir });
  const discovery = Promise.withResolvers();
  let server;
  let browser;
  t.after(async () => {
    discovery.resolve();
    await browser?.close();
    await server?.close();
    await taskSync.close();
    await readStateStore.close();
    workspaceCatalog.close();
    await rm(dir, { recursive: true, force: true });
  });
  await workspaceCatalog.load();
  await taskSync.load();
  await readStateStore.initialize();
  const workspace = workspaceCatalog.createWorkspace({ name: "History fixture" });
  const streamId = workspaceCatalog.createStream({ workspaceId: workspace.id, name: "History Stream" }).id;
  const old = { streamId, provider: "opencode", threadId: "ses_previous", projectRoot: path.join(dir, "project") };
  const current = { ...old, threadId: "ses_current", projectRoot: path.join(dir, "task-worktree") };
  workspaceCatalog.bindThread({ ...old, source: "created" });
  const oldTurns = Array.from({ length: 4 }, (_, index) => ({
    id: `old-turn-${index}`, status: "completed", completed: true,
    startedAt: `2026-12-09T19:0${index}:00.000Z`,
    messages: [
      { role: "user", itemId: `old-user-${index}`, text: `Question ${index}` },
      { role: "agent", itemId: `old-answer-${index}`, phase: "final", text: `Answer ${index}` },
    ],
  }));
  await taskSync.recordHistory(old, oldTurns);
  const streamDetails = id => {
    const stream = workspaceCatalog.stream(id);
    return stream && stream.archivedAtMs == null
      ? { workspaceName: workspace.name, streamName: stream.name, streamOrdinal: stream.ordinal } : null;
  };
  const entries = [{ ...old, ...streamDetails(streamId), workspaceId: workspace.id, title: "Previous", threadPosition: 1 }];
  let selected = old;
  let run = null;
  let savedFinal = null;
  let hierarchyReads = 0;
  const lastTaskMessage = task => task.provider === current.provider && task.threadId === current.threadId
    ? savedFinal : null;
  let refreshCount = 0;
  let refreshReturned = false;
  const refresh = async () => {
    refreshCount += 1;
    await discovery.promise;
    refreshReturned = true;
    return entries;
  };
  const forTask = task => run && task.provider === run.provider && task.threadId === run.threadId
    && task.projectRoot === run.projectRoot && task.streamId === run.streamId ? run : null;
  const catalog = { entries: () => entries, threadsForStream: id => workspaceCatalog.threadsForStream(id),
    currentThread: id => workspaceCatalog.activeThread(id), streamDetails, refresh, stale: () => false };
  const history = createDesktopTaskHistoryFactory({
    selection: { activeProvider: () => old.provider, threadId: () => selected.threadId, chatId: () => null },
    catalog,
    historyReader: { readPage: (...args) => taskSync.readHistoryPage(...args) },
    runs: { forTask },
    historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
    responseBudget: { fit: value => value },
  });
  const snapshot = createDesktopSnapshotFactory({
    clock: { nowMs: Date.now, nowIso: () => new Date().toISOString() },
    context: { latestUsage: () => null, isCompacting: () => false, compactionFor: () => null },
    catalog, board: { workspaces: () => { hierarchyReads += 1; return workspaceCatalog.hierarchy(); } },
    revision: () => `${workspaceCatalog.snapshotRevision}:${readStateStore.revision}`,
    runs: { forTask, titleFor: () => "History Stream" },
    tasks: { entryIsSelected: (left, right) => left.threadId === right.threadId && left.provider === right.provider,
      savedLastMessage: lastTaskMessage, projectNameFor: path.basename, orderingActivityAtMs: () => 0 },
    selection: { selectedTask: () => selected, hasThread: () => true, selectedTurnTarget: () => selected,
      activeProject: () => ({ name: "Project" }) },
    settings: { current: () => ({ activeProvider: old.provider, openCodeEnabled: true, codexModels: [],
      claudeModels: [], reasoningEfforts: [], reasoningLabels: {}, collaborationModes: [], collaborationModeLabels: {},
      projects: [] }) },
    deferred: { pendingValues: () => [], queuedValues: () => [] },
    approvals: { snapshot: () => [] },
    restart: { request: () => null, blockingRuns: () => [], compactionCount: () => 0, mediaJobCount: () => 0, speechJobCount: () => 0 },
    server: { snapshot: () => ({ process: { instanceId: "fixture-process", releaseId: "fixture-release", status: "running" } }) },
  });
  const readModel = new DesktopReadModelService({
    snapshot: snapshot.desktopSnapshot, resolveReadTask: snapshot.desktopReadTask,
    readStateStore, trustedDeviceUserId: () => "local", lastTaskMessage, hasUnread: taskHasUnreadAnswer,
  });
  const desktopSnapshot = (...args) => readModel.snapshot(...args);
  const tasks = new DesktopTaskService({
    catalog: catalog.entries, refreshCatalog: refresh, taskHistory: history, snapshot: desktopSnapshot,
    threadsForStream: catalog.threadsForStream, streamDetails,
    currentThread: catalog.currentThread,
    activateBinding: async entry => { selected = entry; return { changed: true }; },
    commandTaskTarget: params => params,
    dispatchCommand: (_action, params, context) => tasks.select(params, context),
  });
  const secret = "isolated-history-rebind".repeat(4);
  server = new MiniAppServer({
    host: "127.0.0.1", port: 0, localAccessSecret: secret,
    journalDatabase: { subscribe: () => () => {} },
    controlHandler: ({ action, params, context }) => ({
      "task-history": history, snapshot: desktopSnapshot, "select-task": (params, context) => tasks.select(params, context),
      "open-task": (params, context) => tasks.openTask(params, context),
      "mark-task-read": (params, context) => readModel.markTaskRead(params, context),
    })[action](params, context),
  });
  const { url } = await server.start();
  const authorization = `webview ${createLocalWebviewSession(secret).token}`;
  const control = async (action, params) => {
    const response = await fetch(new URL("api/control", url), {
      method: "POST",
      headers: { Authorization: authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ action, params }),
      signal: AbortSignal.timeout(5_000),
    });
    return { status: response.status, body: await response.json() };
  };
  const read = params => control("task-history", params);
  const staleRef = { streamId, provider: old.provider, threadId: old.threadId, limit: 2 };
  const first = await read(staleRef);
  assert.equal(first.status, 200, JSON.stringify(first));
  assert.equal(first.body.result.threadId, old.threadId);
  assert.deepEqual(first.body.result.items.map(item => item.id), ["old-turn-2", "old-turn-3"]);
  assert.equal(refreshCount, 1);
  const initialSnapshot = await control("snapshot", {});
  assert.equal(initialSnapshot.status, 200, JSON.stringify(initialSnapshot));
  const initial = initialSnapshot.body.result;

  workspaceCatalog.bindThread({ ...current, source: "rebirth" });
  const time = "2026-12-09T19:06:00.000Z";
  run = {
    ...current, id: "run-current", turnId: "turn-current", operationKind: "user-turn", status: "running",
    projectionState: "active", startedAt: time, promptPreview: "Live question",
    responseText: "Live response", responseItemId: "live-agent", clientUserMessageId: "live-client",
    providerStart: { state: "observed", turnId: "turn-current", acceptedAt: time },
  };
  const rotated = await read(staleRef);
  t.diagnostic(JSON.stringify({ before: first.status, after: rotated.status, error: rotated.body.error,
    refreshCount, refreshReturned }));
  assert.equal(rotated.status, 200, JSON.stringify(rotated));
  const result = rotated.body.result;
  assert.equal(result.streamId, streamId);
  assert.equal(result.threadId, current.threadId);
  assert.equal(result.nextBefore, 3);
  assert.deepEqual(result.items.map(({ id, threadId, active }) => [id, threadId, active]), [
    ["old-turn-3", old.threadId, false],
    ["turn-current", current.threadId, true],
  ]);
  assert.equal(result.items[0].messages.find(item => item.role === "agent")?.text, "Answer 3");
  assert.equal(result.items[1].messages.find(item => item.role === "user")?.clientUserMessageId, "live-client");

  const older = await read({ ...staleRef, threadId: current.threadId, before: result.nextBefore });
  assert.equal(older.status, 200, JSON.stringify(older));
  assert.equal(older.body.result.nextBefore, 1);
  assert.deepEqual(older.body.result.items.map(item => item.id), ["old-turn-1", "old-turn-2"]);
  assert.equal(refreshReturned, false);

  const foreignStream = workspaceCatalog.createStream({ workspaceId: workspace.id, name: "Foreign Stream" });
  workspaceCatalog.bindThread({ ...old, threadId: "ses_foreign", streamId: foreignStream.id, source: "created" });
  for (const params of [
    { streamId: "missing-stream" },
    { threadId: "ses_unknown" },
    { threadId: "ses_foreign" },
  ]) {
    const unavailable = await read({ ...staleRef, ...params });
    assert.equal(unavailable.status, 400);
    assert.match(unavailable.body.error, /Поток не найден в локальном каталоге/u);
  }
  const latestSnapshot = await control("snapshot", { knownVersion: initial.version });
  assert.equal(latestSnapshot.status, 200, JSON.stringify(latestSnapshot));
  const latest = latestSnapshot.body.result;
  const head = latest.tasks.find(task => task.threadId === current.threadId);
  assert.equal(head?.projectRoot, current.projectRoot);
  assert.equal(head?.run?.turnId, run.turnId);
  assert.equal(head?.threadPosition, 2);
  assert.equal(latest.selected.threadId, old.threadId, "the test starts with selection on the old Thread");

  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(5_000);
  const errors = await openClientEventFixture(page, {
    surface: "web", expectedTaskId: streamId, fixtureSnapshot: initial,
    beforeNavigation: () => page.route("**/api/control", async route => {
      const { action, params } = route.request().postDataJSON();
      if (!["task-history", "select-task"].includes(action)) return route.fallback();
      const { status, body } = await control(action, params);
      return route.fulfill({ status, json: body });
    }),
  });
  await page.evaluate(snapshot => {
    window.__agentHubFixture.snapshot = snapshot;
    document.querySelector("[data-provider-connection-retry]")?.click();
  }, latest);
  await page.getByText("Answer 3", { exact: true }).first().waitFor();
  await page.getByText("Live question", { exact: true }).first().waitFor();
  await page.getByText("Live response", { exact: true }).first().waitFor();
  const live = await page.evaluate(id => window.__clientProjectionFixture.live[id], streamId);
  assert.equal(live?.threadId, current.threadId, JSON.stringify({ live, run: head.run }));
  assert.equal(live.turnId, run.turnId);
  assert.equal(live.text, "Live response");
  assert.deepEqual(await page.evaluate(() => window.__clientProjectionFixture.toasts), []);
  assert.deepEqual(errors, []);
  assert.equal(refreshReturned, false);

  const opened = await control("open-task", { streamId, limit: 2 });
  assert.equal(opened.status, 200, JSON.stringify(opened));
  assert.deepEqual(opened.body.result.history.items.map(item => item.id), ["old-turn-3", run.turnId]);
  assert.equal(selected.threadId, current.threadId);
  assert.equal(selected.projectRoot, current.projectRoot);
  assert.equal(refreshReturned, false);
  await page.close();

  assert.equal((await control("select-task", { ...staleRef, deferSnapshot: true })).status, 200);
  savedFinal = { ...current, turnId: run.turnId, terminalRevision: 2, text: "Finished response",
    updatedAt: "2026-12-09T19:07:00.000Z" };
  run = null;
  const completed = (await control("snapshot", {})).body.result;
  assert.equal(completed.selected.threadId, old.threadId);
  const ready = completed.tasks.find(task => task.threadId === current.threadId);
  assert.equal(ready.unread, true);
  const final = ready.latestFinal;
  const markRead = (stream = streamId, requested = final) =>
    control("mark-task-read", { streamId: stream, final: requested, scope: "all" });
  const cursor = () => readStateStore.get({ accountId: "local", provider: current.provider, threadId: current.threadId });
  const beforeMark = hierarchyReads;
  assert.equal((await markRead(foreignStream.id)).body.result.marked, false);
  assert.equal((await markRead(streamId, { ...final, revision: 1 })).body.result.marked, false);
  assert.equal(cursor(), null);
  const marked = await markRead();
  t.diagnostic(JSON.stringify({ markStatus: marked.status, marked: marked.body.result?.marked,
    reason: marked.body.result?.reason, selectedThread: selected.threadId, refreshReturned }));
  assert.equal(marked.status, 200, JSON.stringify(marked));
  assert.equal(marked.body.result.marked, true, JSON.stringify(marked));
  const persisted = cursor();
  assert.equal(persisted.answerTurnId, final.turnId);
  assert.equal(persisted.answerRevision, final.revision);
  const retried = (await markRead()).body.result;
  assert.equal(retried.marked, true);
  assert.equal(retried.final.turnId, final.turnId);
  assert.equal(retried.final.revision, final.revision);
  assert.deepEqual(cursor(), persisted);
  assert.equal(hierarchyReads, beforeMark, "mark-read must not load the Workspace hierarchy or a snapshot");
  assert.equal(selected.threadId, old.threadId);
  const cleared = (await control("snapshot", { knownVersion: completed.version })).body.result;
  assert.equal(cleared.tasks.find(task => task.threadId === current.threadId).unread, false);
  assert.equal(refreshReturned, false);

  const writer = new DatabaseSync(databaseFile);
  try {
    writer.prepare("UPDATE hub_threads SET detached_at_ms = ? WHERE stream_id = ?").run(Date.now(), streamId);
  } finally {
    writer.close();
  }
  const detached = await read(staleRef);
  assert.equal(detached.status, 400);
  assert.match(detached.body.error, /Поток не найден в локальном каталоге/u);
  assert.equal((await markRead()).body.result.marked, false);
});
