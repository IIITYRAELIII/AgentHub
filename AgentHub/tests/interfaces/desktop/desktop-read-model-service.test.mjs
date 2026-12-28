import assert from "node:assert/strict";
import test from "node:test";
import { DesktopReadModelService } from "../../../src/interfaces/desktop/desktop-read-model-service.mjs";
import { taskHasUnreadAnswer } from "../../../src/infrastructure/persistence/task-read-state-store.mjs";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskReadStateStore } from "../../../src/infrastructure/persistence/task-read-state-store.mjs";
import { openRuntimeDatabase } from "../../../src/infrastructure/persistence/runtime-state-store.mjs";
import { ProviderTurnTerminalStore } from "../../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { TerminalTurnCommitService } from "../../../src/application/terminal-turn-commit-service.mjs";
import { WorkspaceCatalogStore } from "../../../src/infrastructure/persistence/workspace-catalog-store.mjs";

function serviceFixture({ allowed = false, android = false, snapshot = null, cursor = null } = {}) {
  const snapshots = [];
  const reads = [];
  const service = new DesktopReadModelService({
    resolveReadTask: ({ provider, threadId }) => snapshot?.tasks?.find((task) => (
      task.provider === provider && task.threadId === threadId
    )),
    snapshot: ({ projectTask = (task) => task, ...params }) => {
      snapshots.push(params);
      return snapshot?.tasks ? { ...snapshot, tasks: snapshot.tasks.map(projectTask) } : snapshot ?? params;
    },
    readStateStore: {
      get: () => cursor,
      markRead: (value) => { reads.push(value); return value; },
    },
    trustedDeviceUserId: (context) => context?.userId ? `user:${context.userId}` : "owner",
    hasAllowedUsers: () => allowed,
    androidEnabled: () => android,
    lastTaskMessage: () => ({
      provider: "codex",
      threadId: "thread-1",
      updatedAt: "2026-08-05T10:00:00.000Z",
      turnId: "turn-1",
      terminalRevision: 2,
    }),
    hasUnread: taskHasUnreadAnswer,
  });
  return { service, snapshots, reads };
}

test("an unread direct reply wins until its exact read, while clear-all acknowledges the observed tail", async () => {
  const task = { provider: "codex", threadId: "thread-1" };
  const { service, reads } = serviceFixture({ snapshot: { tasks: [task] } });
  const direct = { turnId: "mine", terminalRevision: 2, updatedAt: "2026-08-05T10:00:00Z" };
  service.lastTaskMessage = () => ({ ...task, turnId: "sub", terminalRevision: 1,
    updatedAt: "2026-08-05T10:01:00Z", interstreamOnly: true, lastDirectFinal: direct });
  const mixed = service.projectTask(task, "local");
  assert.equal(mixed.priorityFinal.turnId, "mine");
  assert.equal(mixed.latestFinal.turnId, "sub");
  assert.equal((await service.markTaskRead({ final: mixed.latestFinal, scope: "interstream" })).marked, false);
  assert.equal((await service.markTaskRead({ final: mixed.priorityFinal })).marked, true);
  service.readStateStore.get = () => reads.at(-1);
  const rest = service.projectTask(task, "local");
  assert.equal(rest.priorityFinal, undefined);
  assert.equal(rest.unread, true);
  assert.equal((await service.markTaskRead({ final: mixed.latestFinal, scope: "all" })).marked, true);
  assert.equal(service.projectTask(task, "local").unread, false);
});

test("Desktop read model binds snapshots to the authenticated account", async () => {
  const { service, snapshots } = serviceFixture();
  assert.deepEqual(await service.snapshot({ accountId: "forged", value: 1 }, { userId: "42" }), {
    accountId: "user:42",
    value: 1,
  });
  assert.equal(snapshots.length, 1);
  assert.equal(service.accountId(), "local");
});

test("a stored completion does not give a background DashBot an unread badge", async () => {
  const tasks = [
    { provider: "codex", threadId: "dashbot", backgroundThread: true },
    { provider: "codex", threadId: "thread-1" },
  ];
  const { service } = serviceFixture({ snapshot: { tasks } });
  const { tasks: [bot, user] } = await service.snapshot();
  assert.equal(bot.unread, false);
  assert.equal(bot.latestFinal, null);
  assert.deepEqual(bot.readyAnswers, []);
  assert.equal(user.unread, true);
  assert.equal(user.latestFinal.turnId, "turn-1");
});

test("Desktop read model uses the owner account for configured remote clients", () => {
  assert.equal(serviceFixture({ allowed: true }).service.accountId(), "owner");
  assert.equal(serviceFixture({ android: true }).service.accountId(), "owner");
});

test("Desktop read model records only the exact displayed final revision", async () => {
  const { service, reads } = serviceFixture({ snapshot: { tasks: [{
    provider: "codex",
    threadId: "thread-1",
  }] } });
  assert.deepEqual(await service.markTaskRead({ final: {
    provider: "codex",
    threadId: "thread-1",
    turnId: "turn-old",
    revision: 1,
  } }), {
    marked: false,
    reason: "stale-final",
    latestFinal: {
      provider: "codex",
      threadId: "thread-1",
      turnId: "turn-1",
      revision: 2,
      completedAt: "2026-08-05T10:00:00.000Z",
    },
  });
  assert.equal(reads.length, 0);
  const result = await service.markTaskRead({ final: {
    provider: "codex",
    threadId: "thread-1",
    turnId: "turn-1",
    revision: 2,
  } });
  assert.equal(result.marked, true);
  assert.deepEqual(reads[0], {
    accountId: "local",
    provider: "codex",
    threadId: "thread-1",
    answerAt: "2026-08-05T10:00:00.000Z",
    answerTurnId: "turn-1",
    answerRevision: 2,
  });
  assert.equal(reads.length, 1);
});

test("Desktop read model keeps probes, measurements and unknown activity out of running", async () => {
  const tasks = [{
    provider: "codex",
    threadId: "thread-1",
    running: true,
    run: { turnId: "probe", operationKind: "probe" },
  }, {
    provider: "codex",
    threadId: "thread-2",
    running: true,
    run: { turnId: "measurement", observer: true },
    context: { usagePending: true },
  }, {
    provider: "codex",
    threadId: "thread-3",
    running: true,
    run: { turnId: "unknown" },
  }, {
    provider: "codex",
    threadId: "thread-4",
    running: true,
    run: { turnId: "user", clientUserMessageId: "client-1" },
  }];
  const { service } = serviceFixture({ snapshot: { tasks } });
  service.lastTaskMessage = () => null;
  const result = await service.snapshot();
  assert.deepEqual(result.tasks.map((task) => [task.running, task.activityUnknown, task.run?.operationKind]), [
    [false, false, undefined],
    [false, false, undefined],
    [false, true, undefined],
    [true, false, "user-turn"],
  ]);
});

test("Desktop read model terminal revision absorbs a late active snapshot", async () => {
  const { service } = serviceFixture({ snapshot: { tasks: [{
    provider: "codex",
    threadId: "thread-1",
    running: true,
    activityUnknown: true,
    run: { turnId: "turn-1", clientUserMessageId: "client-1", progress: "late" },
  }] } });
  const [task] = (await service.snapshot()).tasks;
  assert.equal(task.running, false);
  assert.equal(task.run, null);
  assert.equal(task.activityUnknown, false);
  assert.equal(task.latestFinal.revision, 2);
});

test("Desktop read model keeps a legacy final read after revision migration", async () => {
  const completedAt = "2026-08-24T20:37:30.206Z";
  const { service } = serviceFixture({
    snapshot: { tasks: [{ provider: "codex", threadId: "thread-1" }] },
    cursor: {
      answerAtMs: Date.parse(completedAt),
      answerTurnId: "turn-1",
      answerRevision: 0,
    },
  });
  service.lastTaskMessage = () => ({
    provider: "codex",
    threadId: "thread-1",
    updatedAt: completedAt,
    turnId: "turn-1",
  });
  const [task] = (await service.snapshot()).tasks;
  assert.equal(task.latestFinal.migrationGuard, "legacy-terminal-revision");
  assert.equal(task.unread, false);
});

test("the indexed origin overrides the saved title for the same final and retains a legacy read", async () => {
  const task = { provider: "codex", threadId: "thread-1" };
  const { service } = serviceFixture({ snapshot: { tasks: [task] } });
  const saved = { ...task, turnId: "turn-1", updatedAt: "2026-08-05T10:00:00Z", text: "Old heading" };
  service.lastTaskMessage = () => saved;
  service.readStateStore.readyAnswers = () => [{ ...task, turnId: saved.turnId,
    revision: 1, completedAt: saved.updatedAt, interstreamOnly: true }];
  const before = service.projectTask(task, "owner");
  assert.equal(before.latestFinal.interstreamOnly, true);
  assert.equal(before.readyAnswers[0].title, undefined);
  service.readStateStore.get = () => ({ answerAtMs: Date.parse(saved.updatedAt),
    answerTurnId: saved.turnId, answerRevision: 0 });
  assert.deepEqual(service.projectTask(task, "owner").readyAnswers, []);
});

test("Desktop read model does not revive stale unread without a canonical final", async () => {
  const { service } = serviceFixture({
    snapshot: { tasks: [{
      provider: "codex",
      threadId: "thread-1",
      unread: true,
    }] },
  });
  service.lastTaskMessage = () => null;
  const [task] = (await service.snapshot()).tasks;
  assert.equal(task.latestFinal, null);
  assert.equal(task.unread, false);
});

test("snapshot reuses unchanged answer projections while retaining exact account and run state", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "hub-task-projection-"));
  const store = new TaskReadStateStore({ dataDir });
  t.after(async () => { await store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const terminals = new ProviderTurnTerminalStore({ dataDir });
  await store.initialize();
  const task = { provider: "codex", threadId: "thread-1" };
  const identity = { ...task, turnId: "turn-1" };
  const updatedAt = "2026-08-05T10:00:00.000Z";
  const { service } = serviceFixture({ snapshot: { tasks: [task] }, allowed: true });
  service.lastTaskMessage = () => null;
  let answerReads = 0;
  let revisionReads = 0;
  service.readStateStore = {
    get projectionRevision() { revisionReads++; return store.projectionRevision; },
    get: value => store.get(value),
    readyAnswers: (...args) => { answerReads++; return store.readyAnswers(...args); },
  };
  const current = async context => (await service.snapshot({}, context)).tasks[0];
  const initial = await current();
  assert.equal(initial.unread, false);
  assert.equal(answerReads, 1);
  task.running = true;
  task.run = { turnId: "live", operationKind: "user-turn" };
  assert.equal((await current()).running, true);
  assert.equal(answerReads, 1, "same answer revision should not repeat SQLite reads");
  assert.equal(revisionReads, 2);
  await terminals.commit({
    ...identity, finalAnswer: "First answer", lastMessage: { text: "First answer", updatedAt },
    payload: { completion: { ...identity, completedAt: updatedAt }, history: identity },
  });
  assert.equal((await current()).latestFinal.turnId, identity.turnId);
  assert.equal(answerReads, 2, "commit in a different connection must invalidate the cache");
  await store.markRead({ ...identity, accountId: "owner", answerAt: updatedAt,
    answerTurnId: identity.turnId, answerRevision: 1 });
  assert.equal((await current()).unread, false);
  const remote = await current({ userId: "separate" });
  assert.equal(remote.unread, true);
  assert.equal(remote.latestFinal.turnId, identity.turnId);
  assert.equal(answerReads, 4);
});

async function sqliteSnapshotFixture(t, { beforeProject, afterProject, beforeResolve } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "hub-ready-answer-worker-"));
  const catalogDatabaseFile = join(dataDir, "journal.sqlite");
  const catalog = new WorkspaceCatalogStore({ databaseFile: catalogDatabaseFile });
  const store = new TaskReadStateStore({ dataDir, snapshotCatalogDatabaseFile: catalogDatabaseFile });
  let external;
  t.after(async () => {
    external?.close();
    await store.close();
    catalog.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await catalog.load();
  await store.initialize();
  const terminal = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) });
  const tasks = ["a", "b"].map(threadId => ({ provider: "codex", threadId }));
  const completedAt = "2026-08-05T10:00:00.000Z";
  for (const task of tasks) {
    await terminal.commit({ ...task, turnId: "turn-" + task.threadId, completedAt,
      status: "completed", finalAnswer: "Answer " + task.threadId });
  }
  const service = new DesktopReadModelService({
    resolveReadTask: async ({ threadId }) => {
      await beforeResolve?.();
      return tasks.find(task => task.threadId === threadId);
    },
    snapshot: async ({ projectTasks, tasks, pause, pauseAfter }) => {
      if (pause) await beforeProject();
      const result = await projectTasks(tasks);
      if (pauseAfter) await afterProject();
      return result.tasks;
    },
    readStateStore: store, trustedDeviceUserId: () => "owner",
    lastTaskMessage: () => null, hasUnread: taskHasUnreadAnswer,
  });
  return { store, service, tasks, terminal, openExternal: () => (external ??= openRuntimeDatabase(dataDir)) };
}

test("a change from another connection refreshes only the affected compact threads", async t => {
  const { store, service, tasks, openExternal } = await sqliteSnapshotFixture(t);
  const external = openExternal();
  const list = [...tasks, ...Array.from({ length: 545 }, (_, i) => ({ provider: "codex", threadId: "extra" + i }))];
  const snapshot = () => service.snapshot({ tasks: list, snapshotProtocol: 4, readyAnswerSummary: true });
  const read = t.mock.method(store, "tryCompactRead", store.tryCompactRead.bind(store));
  const initial = await snapshot();
  assert.equal(read.mock.callCount(), 35);
  const update = external.prepare("UPDATE ready_answer_title SET prefix=? WHERE provider='codex' AND thread_id=?");
  for (const [index, title] of [[0, "One"], [0, "Two"], [1, "Other"]]) {
    read.mock.resetCalls();
    update.run(title, tasks[index].threadId);
    assert.equal((await snapshot())[index].latestFinal.title, title);
    assert.equal(read.mock.callCount(), 1);
  }
  assert.equal((await snapshot())[0].latestFinal.title, "Two");
  assert.equal(read.mock.callCount(), 1);
  assert.notEqual(initial[0].latestFinal.title, "Two");

  // A reader opening an older schema must keep the original global fallback.
  external.exec("DROP TRIGGER hub_ready_thread_ready_answer_title_update");
  read.mock.resetCalls();
  update.run("Earlier writer", "a");
  assert.equal((await snapshot())[0].latestFinal.title, "Earlier writer");
  assert.equal(read.mock.callCount(), 35);
});

test("compact snapshot answers survive unrelated writes and follow committed answer and cursor changes", async t => {
  const { store, service, terminal, tasks: [task], openExternal } = await sqliteSnapshotFixture(t);
  const external = openExternal();
  const snapshot = async () => (await service.snapshot({ tasks: [task], snapshotProtocol: 4, readyAnswerSummary: true }))[0];
  const compact = t.mock.method(store, "tryCompactRead", store.tryCompactRead.bind(store));
  const initial = await snapshot();
  assert.equal(initial.unread, true);
  assert.equal(compact.mock.callCount(), 1);
  external.exec("CREATE TABLE unrelated_activity (counter INTEGER); INSERT INTO unrelated_activity VALUES (1)");
  assert.deepEqual((await snapshot()).readyAnswerQueue, initial.readyAnswerQueue);
  assert.equal(compact.mock.callCount(), 1, "an unrelated write must keep cached compact answers");

  const completedAt = "2026-08-05T10:01:00.000Z";
  const result = await terminal.commit({ ...task, turnId: "new-turn", completedAt, status: "completed", finalAnswer: "New answer" });
  assert.equal((await snapshot()).latestFinal.turnId, "new-turn");
  external.prepare("UPDATE ready_answer_title SET prefix = ? WHERE provider = ? AND thread_id = ? AND turn_id = ?")
    .run("Corrected index title", task.provider, task.threadId, "new-turn");
  assert.equal((await snapshot()).latestFinal.title, "Corrected index title");
  external.prepare(`INSERT INTO task_read_state
    (account_id,provider,thread_id,answer_at_ms,answer_turn_id,answer_revision,read_at_ms,updated_at)
    VALUES ('local',?,?,?,?,?,?,?)`).run(task.provider, task.threadId, Date.parse(completedAt),
    "new-turn", result.terminal.terminalRevision, Date.parse(completedAt), completedAt);
  assert.equal((await snapshot()).unread, false, "an external cursor commit must invalidate the cache");

  // A previous writer can update the canonical terminal before its ready index.
  external.prepare(`UPDATE provider_turn_terminals SET terminal_revision=terminal_revision+1, last_message_json=?
    WHERE provider=? AND thread_id=? AND turn_id=?`).run(JSON.stringify({
    text: "Legacy correction", updatedAt: completedAt,
  }), task.provider, task.threadId, "new-turn");
  const corrected = await snapshot();
  assert.equal(corrected.latestFinal.revision, result.terminal.terminalRevision + 1);
  assert.equal(corrected.latestFinal.title, "Legacy correction");
  assert.equal(corrected.unread, true);
});

test("identical compact snapshot reads share work, preserve caller state and recover after failure", async t => {
  const { store, service, tasks: [task] } = await sqliteSnapshotFixture(t);
  const tasks = [task, ...Array.from({ length: 32 }, (_, i) => ({ provider: "codex", threadId: "extra-" + i }))];
  const select = (items, userId) => service.snapshot({ tasks: items, snapshotProtocol: 4, readyAnswerSummary: true }, { userId });
  service.trustedDeviceUserId = context => context.userId;
  const complete = store.tryCompactRead.bind(store);
  let fail = true;
  const compact = t.mock.method(store, "tryCompactRead", read => {
    if (fail) throw new Error("test compact read failure");
    return complete(read);
  });
  const errors = await Promise.allSettled([select(tasks, "local"), select(tasks, "local")]);
  assert.ok(errors.every(result => result.status === "rejected" && /test compact read failure/u.test(result.reason.message)));
  assert.equal(compact.mock.callCount(), 1);
  fail = false;
  const running = [...tasks];
  running[0] = { ...task, running: true, run: { turnId: "in-progress", operationKind: "user-turn" } };
  const [idle, live] = await Promise.all([select(tasks, "local"), select(running, "local")]);
  assert.equal(compact.mock.callCount(), 4, "three SQLite batches for the two callers together");
  assert.equal(idle[0].running, false);
  assert.equal(live[0].running, true);
  assert.deepEqual(idle[0].readyAnswerQueue, live[0].readyAnswerQueue);
  await store.markRead({ ...task, accountId: "local", answerTurnId: "turn-" + task.threadId,
    answerRevision: 1, answerAt: "2026-08-05T10:00:00.000Z" });
  const [read, unread] = await Promise.all([select(tasks, "local"), select(tasks, "remote")]);
  assert.equal(compact.mock.callCount(), 8, "one changed local batch and three uncached remote batches");
  assert.equal(read[0].unread, false);
  assert.equal(unread[0].unread, true);

  const firstBatch = Promise.withResolvers();
  compact.mock.mockImplementationOnce(read => {
    firstBatch.resolve();
    return complete(read);
  });
  const old = [select(tasks, "new-account"), select(tasks, "new-account")];
  const rejected = Promise.allSettled(old);
  await firstBatch.promise;
  await store.close();
  assert.ok((await rejected).every(result => result.status === "rejected" && /reader is closed/u.test(result.reason.message)));
  await store.initialize();
  assert.equal((await select(tasks, "local"))[0].unread, false);
});

test("a compact snapshot discards partial results when its answer inputs change mid-read", async t => {
  const { store, service, tasks, openExternal } = await sqliteSnapshotFixture(t);
  const external = openExternal();
  const [a, b] = tasks;
  const inputs = [a, ...Array.from({ length: 15 }, (_, i) => ({ provider: "codex", threadId: "middle-" + i })), b];
  const oldTime = "2026-08-05T10:00:00.000Z";
  const compact = store.tryCompactRead.bind(store);
  t.mock.method(store, "tryCompactRead", read => {
    const result = compact(read);
    external.exec("BEGIN");
    for (const task of tasks) {
      external.prepare("INSERT INTO task_read_state VALUES ('local',?,?,?,?,1,?,?)").run(
        task.provider, task.threadId, Date.parse(oldTime), "turn-" + task.threadId, Date.parse(oldTime), oldTime);
    }
    external.exec("COMMIT");
    return result;
  }, { times: 1 });
  const projected = await service.snapshot({ tasks: inputs, snapshotProtocol: 4, readyAnswerSummary: true });
  assert.equal(projected[0].unread, false);
  assert.equal(projected.at(-1).unread, false);
});

test("interstream bulk read preserves a concurrent failure, while clear-all may acknowledge it", async t => {
  const { store, service, terminal, tasks: [task] } = await sqliteSnapshotFixture(t);
  const [initial] = await service.snapshot({ tasks: [task] });
  assert.equal((await service.markTaskRead({ final: initial.latestFinal, scope: "queue" })).marked, true);
  const messageOrigin = requestId => ({ workspaceId: "w", workspaceName: "W", streamId: "s", streamName: "S", requestId });
  await terminal.commit({ ...task, turnId: "interstream-answer", completedAt: "2026-08-05T10:02:00Z",
    status: "completed", finalAnswer: "Answer", messageOrigin: messageOrigin("answer"), clientUserMessageId: "mcp:answer" });
  const [before] = await service.snapshot({ tasks: [task] });
  assert.equal(before.latestFinal.interstreamOnly, true);
  const markRead = store.markRead.bind(store);
  const lateFailure = t.mock.method(store, "markRead", async (value, options) => {
    await terminal.commit({ ...task, turnId: "late-failure", completedAt: "2026-08-05T10:01:00Z",
      status: "failed", finalAnswer: "Failed", messageOrigin: messageOrigin("failure"), clientUserMessageId: "mcp:failure" });
    return markRead(value, options);
  });
  const requested = { final: before.latestFinal, scope: "interstream" };
  assert.equal((await service.markTaskRead(requested)).marked, false);
  assert.equal(lateFailure.mock.callCount(), 1);
  assert.equal(store.get({ ...task, accountId: "local" }).answerTurnId, initial.latestFinal.turnId);
  lateFailure.mock.restore();

  assert.deepEqual(await service.markTaskRead(requested), { marked: false, reason: "unread-failure" });
  const [after] = await service.snapshot({ tasks: [task] });
  const failure = after.readyAnswers.find(answer => answer.status === "failed");
  assert.equal(failure.turnId, "late-failure");
  assert.equal((await service.markTaskRead({ ...requested, scope: "all" })).marked, true);
  const [cleared] = await service.snapshot({ tasks: [task] });
  assert.deepEqual(cleared.readyAnswers, []);
});

test("compact snapshot reads the exact committed answer without opening the snapshot worker", async t => {
  const { store, service, terminal, tasks: [task] } = await sqliteSnapshotFixture(t);
  await store.markRead({ ...task, accountId: "owner", answerTurnId: "turn-a", answerRevision: 1,
    answerAt: "2026-08-05T10:05:00.000Z" });
  const completed = await terminal.commit({ ...task, turnId: "turn-a", completedAt: "2026-08-05T10:00:00.000Z",
    status: "failed", terminalFailureCode: "cyber_policy", finalAnswer: "Exact revision" });
  assert.equal((await terminal.acknowledge(await terminal.claim(completed.outbox))).state, "delivered");
  const worker = store.snapshotAnswerReader;
  const read = worker.read.bind(worker);
  const calls = t.mock.method(worker, "read", read);
  const params = { snapshotProtocol: 4, readyAnswerSummary: true, tasks: [task] };
  const [compact] = await service.snapshot(params, { userId: "owner" });
  assert.equal(calls.mock.callCount(), 0);
  assert.equal(compact.readyAnswers, undefined);
  assert.equal(compact.readyAnswerQueue.count, 1);
  assert.equal(compact.readyAnswerQueue.first.revision, 2);
  assert.equal(compact.readyAnswerQueue.failed.terminalFailureCode, "cyber_policy");
  const page = await service.readyAnswersPage(task, { userId: "owner" });
  assert.deepEqual(page, { answers: [compact.readyAnswerQueue.first], next: null });
  const [legacy] = await service.snapshot({ tasks: [task] }, { userId: "owner" });
  assert.deepEqual(legacy.readyAnswers, page.answers);
  assert.equal(await service.markTaskRead({ final: page.answers[0], scope: "queue" }, { userId: "owner" })
    .then(result => result.marked), true);
  const [after] = await service.snapshot(params, { userId: "owner" });
  assert.equal(after.readyAnswerQueue.count, 0);
  assert.equal(after.latestFinal.revision, 2);
  assert.notEqual(after.readyAnswerQueue.version, compact.readyAnswerQueue.version);
});

test("ready answer pages preserve a chronological cursor across dense current entries", async t => {
  const { store, service, terminal, tasks: [task] } = await sqliteSnapshotFixture(t);
  for (const [index, turnId] of Array.from({ length: 37 }, (_, i) => [i, `queued-${i}`])) {
    const done = await terminal.commit({ ...task, turnId, status: "completed", finalAnswer: turnId,
      completedAt: new Date(Date.parse("2026-08-05T10:01:00Z") + index * 1000).toISOString() });
    await terminal.acknowledge(await terminal.claim(done.outbox));
  }
  const [summary] = await service.snapshot({ snapshotProtocol: 4, readyAnswerSummary: true, tasks: [task] });
  const [legacy] = await service.snapshot({ tasks: [task] });
  assert.equal(summary.readyAnswers, undefined);
  assert.equal(summary.readyAnswerQueue.count, 38);
  assert.deepEqual(summary.readyAnswerQueue.tail, legacy.readyAnswers.at(-1));
  const first = await service.readyAnswersPage(task);
  assert.equal(first.answers.length, 32);
  assert.deepEqual(first.next, first.answers.at(-1));
  const second = await service.readyAnswersPage({ ...task, after: first.next });
  assert.deepEqual([...first.answers, ...second.answers], legacy.readyAnswers);
  assert.equal(second.next, null);
  assert.deepEqual(await service.readyAnswersPage({ ...task, after: { ...first.next, revision: first.next.revision + 1 } }),
    { answers: [], next: null, reset: true });
  const since = Date.parse(second.answers[0].completedAt);
  assert.deepEqual((await service.readyAnswersPage({ ...task, since })).answers, second.answers);
  const final = first.answers[1];
  const reader = store.addressedAnswerReader;
  const calls = t.mock.method(reader, "read", reader.read.bind(reader));
  const params = { final, scope: "queue" };
  const marked = await service.markTaskRead(params);
  assert.equal(marked.marked, true);
  assert.deepEqual(marked.final, final);
  assert.equal(marked.cursor.answerTurnId, final.turnId);
  const retry = await service.markTaskRead(params);
  assert.equal(retry.marked, true);
  assert.deepEqual(retry.cursor, marked.cursor);
  assert.equal(calls.mock.callCount(), 0, "an older queued answer and its retry need only their exact index entry");
  assert.equal((await service.markTaskRead({ ...params, final: { ...final, revision: 2 } })).reason, "stale-final");
  assert.deepEqual(store.get({ ...task, accountId: "local" }), marked.cursor);
});

test("ready summary and pages keep exact answers tied with a legacy cursor", async t => {
  const { store, service, terminal, tasks: [task] } = await sqliteSnapshotFixture(t);
  const completedAt = "2026-08-05T10:01:00.000Z";
  for (const [turnId, failed] of [["a-new", true], ["z-old", false]]) {
    const result = await terminal.commit({ ...task, turnId, completedAt, finalAnswer: turnId,
      status: failed ? "failed" : "completed", ...(failed ? { terminalFailureCode: "cyber_policy" } : {}) });
    await terminal.acknowledge(await terminal.claim(result.outbox));
  }
  // The actual cursor dates from before the exact terminal revision was stored.
  await store.markRead({ ...task, accountId: "local", answerTurnId: "z-old", answerRevision: 0, answerAt: completedAt });
  const [legacy] = await service.snapshot({ tasks: [task] });
  assert.deepEqual(legacy.readyAnswers.map(answer => answer.turnId), ["a-new", "z-old"]);
  const [summary] = await service.snapshot({ snapshotProtocol: 4, readyAnswerSummary: true, tasks: [task] });
  assert.equal(summary.readyAnswerQueue.count, 2);
  assert.equal(summary.readyAnswerQueue.first.turnId, "a-new");
  assert.equal(summary.readyAnswerQueue.failed.terminalFailureCode, "cyber_policy");
  assert.deepEqual((await service.readyAnswersPage(task)).answers, legacy.readyAnswers);
  const reader = store.addressedAnswerReader;
  const calls = t.mock.method(reader, "read", reader.read.bind(reader));
  assert.equal((await service.markTaskRead({ final: legacy.readyAnswers[0], scope: "queue" })).marked, true);
  assert.equal((await service.markTaskRead({ final: legacy.readyAnswers[1], scope: "all" })).marked, true);
  assert.equal(calls.mock.callCount(), 0);
});

test("an addressed read waiting for its task cannot write a cursor after the reader reopens", async t => {
  const resolved = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { store, service, tasks: [task] } = await sqliteSnapshotFixture(t, { beforeResolve: async () => {
    resolved.resolve();
    await release.promise;
  } });
  const final = { ...task, turnId: "turn-" + task.threadId, revision: 1 };
  const old = service.markTaskRead({ final });
  const rejected = assert.rejects(old, /Ready answer reader is closed/u);
  await resolved.promise;
  try {
    await store.close();
    await store.initialize();
  } finally { release.resolve(); }
  await rejected;
  const identity = { accountId: "local", ...task };
  assert.equal(store.get(identity), null);
  const fresh = await service.markTaskRead({ final });
  assert.equal(fresh.marked, true);
  assert.equal(store.get(identity).answerRevision, 1);
});

test("a partially cached snapshot stays coherent across writes before the worker read", async t => {
  const { store, service, tasks } = await sqliteSnapshotFixture(t);
  const [a, b] = tasks;
  assert.equal((await service.snapshot({ tasks: [a] }))[0].unread, true);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const reader = store.snapshotAnswerReader;
  const read = reader.read.bind(reader);
  const batches = [];
  t.mock.method(reader, "read", async options => {
    batches.push(options.sources.map(source => source.threadId));
    if (batches.length === 1) {
      entered.resolve();
      await release.promise;
    }
    return read(options);
  });
  const pending = service.snapshot({ tasks: [a, b] });
  try {
    await entered.promise;
    for (const task of tasks) {
      assert.ok(await store.markRead({ ...task, accountId: "local", answerAt: "2026-08-05T10:00:00.000Z",
        answerTurnId: "turn-" + task.threadId, answerRevision: 1 }));
    }
  } finally { release.resolve(); }
  const snapshot = await pending;
  assert.deepEqual(snapshot.map(task => [task.threadId, task.unread]), [["a", false], ["b", false]]);
  assert.deepEqual(batches, [["b"], ["a", "b"]]);
});

test("closing the snapshot reader retires an in-flight batch and refuses late snapshot work", async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { store, service, tasks } = await sqliteSnapshotFixture(t, { beforeProject: () => {
    entered.resolve();
    return release.promise;
  } });
  const reader = store.snapshotAnswerReader;
  const input = {
    key: "snapshot-before-close", accountId: "local",
    sources: tasks.map(task => ({ ...task, savedFinal: null, directFinal: null })),
  };
  const late = service.snapshot({ tasks, pause: true });
  const lateRejected = assert.rejects(late, /Ready answer reader is closed/u);
  try {
    await entered.promise;
    const pending = reader.read(input);
    const retired = assert.rejects(pending, /Ready answer reader (?:is closed|exited before replying)/u);
    await store.close();
    await retired;
  } finally { release.resolve(); }
  await lateRejected;
  await assert.rejects(reader.read(input), /Ready answer reader is closed/u);
});

for (const state of ["closing", "reopened", "after projection"]) {
  test(`a fully cached snapshot rejects its old reader (${state})`, async t => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const hold = () => {
      entered.resolve();
      return release.promise;
    };
    const { store, service, tasks } = await sqliteSnapshotFixture(t, { beforeProject: hold, afterProject: hold });
    assert.deepEqual((await service.snapshot({ tasks })).map(task => task.unread), [true, true]);
    const oldTask = { ...tasks[0], running: true, run: { turnId: "old-live-turn", operationKind: "user-turn" } };
    const late = service.snapshot({ tasks: [oldTask, tasks[1]],
      pause: state !== "after projection", pauseAfter: state === "after projection" });
    const refused = assert.rejects(late, /Ready answer reader is closed/u);
    let closing;
    try {
      await entered.promise;
      closing = store.close();
      if (state !== "closing") await closing;
      if (state === "reopened") {
        await store.initialize();
        const fresh = await service.snapshot({ tasks });
        assert.deepEqual(fresh.map(task => [task.latestFinal.turnId, task.running]), [["turn-a", false], ["turn-b", false]]);
      }
    } finally { release.resolve(); }
    await refused;
    await closing;
  });
}
