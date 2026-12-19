import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { LocalTaskSyncStore } from "../../../src/infrastructure/persistence/task-sync-store.mjs";
import { AsyncSqliteMutationQueue } from "../../../src/infrastructure/persistence/async-sqlite-mutation-queue.mjs";

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-history-contention-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const store = new LocalTaskSyncStore({
    filePath: path.join(root, "task-sync.json"), databaseFile, writeHistoryInWorker: true, ...options,
  });
  await store.load();
  const blocker = new DatabaseSync(databaseFile);
  t.after(async () => { blocker.close(); await store.close(); await rm(root, { recursive: true, force: true }); });
  return { store, blocker, root, databaseFile };
}

const task = { provider: "codex", threadId: "original-thread", projectRoot: "D:/project", title: "Task" };

const occurrence = (letter, clientUserMessageId) => ({ role: "user", text: "identical text",
  itemId: `item-${letter}`, sourceOccurrenceId: `codex-rollout:${letter.repeat(64)}`,
  ...(clientUserMessageId ? { clientUserMessageId } : {}) });
const activeHistory = (messages, authority = "incremental") => [{ id: "active-turn", active: true,
  completed: false, status: "inProgress", prompt: "identical text", messages,
  userMessageSnapshotAuthority: authority }];

test("queued active history rebases stale provider projections on the latest durable user order", async (t) => {
  const { store, blocker } = await fixture(t);
  const first = occurrence("a");
  const owned = occurrence("b", "owned-root");
  const later = occurrence("c");
  await store.recordHistory(task, activeHistory([first, owned]));
  blocker.exec("BEGIN IMMEDIATE");
  const newer = store.recordHistory(task, activeHistory([first, owned, later]));
  const stale = store.recordHistory(task, activeHistory([
    { ...owned, sourceOccurrenceId: `codex-app-server:${"d".repeat(64)}` }, first,
  ]));
  await delay(35);
  blocker.exec("COMMIT");
  await Promise.all([newer, stale]);
  assert.deepEqual(store.history(task)[0].messages.map((message) => message.clientUserMessageId || message.sourceOccurrenceId),
    [first.sourceOccurrenceId, "owned-root", later.sourceOccurrenceId]);
  assert.equal(store.history(task)[0].messages[1].sourceOccurrenceId, owned.sourceOccurrenceId);
});

test("active history rebase honors explicit complete source authority", async (t) => {
  const { store } = await fixture(t);
  const first = occurrence("a");
  const replacement = occurrence("b");
  await store.recordHistory(task, activeHistory([first], "complete"));
  await store.recordHistory(task, activeHistory([replacement], "complete"));
  assert.deepEqual(store.history(task)[0].messages.map((message) => message.sourceOccurrenceId), [replacement.sourceOccurrenceId]);
});

test("active history never invents aliases for legacy users without an exact identity", async (t) => {
  const { store } = await fixture(t);
  const history = activeHistory([{ role: "user", itemId: "legacy", text: "legacy" }]);
  await store.recordHistory(task, history);
  await store.recordHistory(task, history);
  assert.equal(store.history(task)[0].messages.length, 1);
});

test("the history worker preserves current activity during an older terminal replay", async (t) => {
  const { store, blocker } = await fixture(t);
  const currentTask = { ...task, title: "Current title", model: "current-model" };
  const active = activeHistory([occurrence("a")]);
  const completed = {
    id: "older-turn", status: "completed", completed: true, terminalRevision: 1,
    messages: [{ role: "agent", phase: "final", itemId: "older-answer", text: "Recovered answer" }],
  };
  await store.recordHistory(currentTask, active, {
    active: true, turnId: "active-turn", executionOwner: "current-owner",
    activityAtMs: 200, stage: "Working", answer: "Live output",
  }, 200);
  const before = store.snapshot(currentTask, { nowMs: 300 });
  assert.equal(before.active, true);

  await store.recordHistory(task, [completed, ...active], { historyOnly: true }, 300);
  assert.deepEqual(store.snapshot(currentTask, { nowMs: 300 }), before);
  assert.equal(store.catalog()[0].title, currentTask.title);
  assert.equal(store.catalog()[0].model, currentTask.model);
  const recovered = store.history(task).find(turn => turn.id === completed.id);
  assert.equal(recovered.messages.find(message => message.itemId === "older-answer").text, "Recovered answer");
  assert.equal(blocker.prepare("SELECT COUNT(*) AS n FROM task_read_model_turns WHERE id = ?").get(completed.id).n, 1);
  await store.recordHistory(task, [completed, ...active], { historyOnly: true }, 400);
  assert.deepEqual(store.snapshot(currentTask, { nowMs: 400 }), before);
  assert.equal(blocker.prepare("SELECT COUNT(*) AS n FROM task_read_model_turns WHERE id = ?").get(completed.id).n, 1);
});

test("history, snapshots and catalog wait for SQLite without blocking timers or losing write order", async (t) => {
  const { store, blocker } = await fixture(t);
  blocker.exec("BEGIN IMMEDIATE");
  const catalog = store.recordCatalog([task], 100);
  const snapshot = store.recordSnapshot(task, { active: true, turnId: "original-turn", activityAtMs: 200 });
  const history = store.recordHistory(task, [{ id: "original-turn", prompt: "Question", answer: "Answer", completed: true }], { active: false }, 300);
  let saved = false;
  const save = store.save().then(() => { saved = true; });
  await delay(35);
  assert.equal(saved, false);
  assert.equal(store.catalog().length, 0);
  assert.ok(store.mutationDiagnostics().queued >= 3);
  blocker.exec("COMMIT");
  await Promise.all([catalog, snapshot, history, save]);
  assert.equal(store.history(task)[0].id, "original-turn");
  assert.equal(store.snapshot(task).active, false);
  assert.equal(blocker.prepare("SELECT COUNT(*) n FROM task_read_model_turns").get().n, 1);
  const metrics = store.mutationDiagnostics();
  assert.ok(metrics.retries > 0);
  assert.ok(metrics.maxQueueWaitMs > 0);
  assert.equal(metrics.queued, 0);
  assert.equal(metrics.oldestAgeMs, 0);
});

test("history contention exhaustion leaves projection unchanged and a later exact retry succeeds", async (t) => {
  const { store, blocker } = await fixture(t, { mutationTimeoutMs: 25 });
  blocker.exec("BEGIN IMMEDIATE");
  const turns = [{ id: "original-turn", prompt: "Question", answer: "Answer", completed: true }];
  await assert.rejects(store.recordHistory(task, turns), /database is locked/);
  assert.equal(store.history(task).length, 0);
  blocker.exec("COMMIT");
  await store.recordHistory(task, turns);
  await store.recordHistory(task, turns);
  assert.equal(store.history(task).length, 1);
});

test("unchanged catalog polling preserves the snapshot cache revision", async (t) => {
  const { store } = await fixture(t);
  await store.recordCatalog([task], 100);
  const revision = store.revision;
  await store.recordCatalog([task], 200);
  assert.equal(store.revision, revision);
  await store.recordHistory(task, [{ id: "turn", prompt: "Question", answer: "Answer", completed: true }]);
  assert.ok(store.revision > revision);
});

test("mutation queues expose waiting time separately and unrelated stores do not share a lane", async () => {
  const queue = new AsyncSqliteMutationQueue();
  const other = new AsyncSqliteMutationQueue();
  let release;
  const held = queue.run(() => new Promise((resolve) => { release = resolve; }));
  const order = [];
  const later = queue.run(() => { order.push("later"); });
  await delay(15);
  assert.equal(queue.diagnostics().queued, 2);
  assert.ok(queue.diagnostics().oldestAgeMs > 0);
  await other.run(() => order.push("other"));
  assert.deepEqual(order, ["other"]);
  release();
  await Promise.all([held, later]);
  assert.deepEqual(order, ["other", "later"]);
  assert.ok(queue.diagnostics().lastQueueWaitMs >= 10);
  assert.equal(queue.diagnostics().completed, 2);
});

test("waiting background history progresses with interactive writes still pending", async (t) => {
  const { store, blocker } = await fixture(t);
  const order = [];
  const history = [{ id: "terminal", completed: true, status: "completed", answer: "Retained final" }];
  const submit = (label, thread, historyPriority) => store.recordHistory(thread, history, null, 300, {
    historyPriority, onTiming: timing => order.push([label, timing.overtook, timing.timesOvertaken]),
  });
  blocker.exec("BEGIN IMMEDIATE");
  const executing = submit("executing", task, "background");
  // Admission of the next writes happens after the first has taken the lane.
  await new Promise(resolve => setImmediate(resolve));
  const waiting = submit("waiting", { ...task, threadId: "unrelated" }, "background");
  const chat = { ...task, threadId: "open-chat" };
  const foreground = Array.from({ length: 8 }, (_, i) => submit(i, chat, "interactive"));
  const extra = foreground[0].then(() => submit("arrived later", chat, "interactive"));
  const fence = store.save();
  blocker.exec("ROLLBACK");
  await Promise.all([executing, waiting, ...foreground, extra, fence]);
  assert.deepEqual(order, [
    ["executing", 0, 0], [0, 1, 0], [1, 1, 0], ["waiting", 0, 2],
    ...Array.from({ length: 6 }, (_, i) => [i + 2, 0, 0]), ["arrived later", 0, 0],
  ]);
  assert.equal(store.history({ ...task, threadId: "unrelated" })[0].answer, "Retained final");
  assert.equal(store.mutationDiagnostics().queued, 0);
});

for (const dependency of ["physical Thread", "catalog", "pruning"]) {
  test(`interactive history preserves admission order across ${dependency}`, async (t) => {
    const { store, blocker } = await fixture(t, dependency === "pruning" ? { taskLimit: 1 } : {});
    await store.recordCatalog([task], 100);
    const order = [];
    const chat = { ...task, streamId: "stream-a" };
    const background = { ...task, streamId: "stream-b",
      ...(dependency === "physical Thread" ? {} : { threadId: "other" }) };
    const history = [{ id: "final", completed: true, status: "completed", answer: "Retained final" }];
    const write = (reference, nowMs, historyPriority) => store.recordHistory(reference, history, null, nowMs, {
      historyPriority, onTiming: () => order.push(historyPriority),
    });
    blocker.exec("BEGIN IMMEDIATE");
    const held = store.recordCatalog([]);
    const earlier = write(background, 200, "background");
    const catalog = dependency === "catalog" ? store.recordCatalog([task]).then(() => order.push("catalog")) : null;
    const interactive = write(chat, 300, "interactive");
    blocker.exec("ROLLBACK");
    await Promise.all([held, earlier, catalog, interactive]);
    assert.deepEqual(order, ["background", ...(catalog ? ["catalog"] : []), "interactive"]);
    assert.equal(store.history(chat)[0].answer, "Retained final");
    assert.equal(blocker.prepare("PRAGMA quick_check").get().quick_check, "ok");
  });
}

test("queued history captures its original content before later live updates", async (t) => {
  const { store, blocker } = await fixture(t);
  const history = [{ id: "original-turn", prompt: "Original", answer: "First", completed: true }];
  blocker.exec("BEGIN IMMEDIATE");
  const pending = store.recordHistory(task, history);
  history[0].answer = "Changed while waiting";
  history.push({ id: "later-turn", prompt: "Later", answer: "Later", completed: true });
  await delay(20);
  blocker.exec("COMMIT");
  await pending;
  assert.equal(store.history(task).length, 1);
  assert.equal(store.history(task)[0].answer, "First");
});

test("history worker acknowledges one committed history and search view across the mutation queue", async (t) => {
  const { store, blocker } = await fixture(t, { canonicalizeProjectRoot: root => root.replace("D:/project", "D:/canonical") });
  await store.recordCatalog([task], 100);
  const { projectRoot: _originalRoot, ...retainedTask } = task;
  const history = [{ id: "original-turn", prompt: "fixture query", answer: "durable reply", completed: true }];
  const revision = store.revision;
  const timings = [];
  blocker.exec("BEGIN IMMEDIATE");
  let acknowledged = false;
  const write = store.recordHistory({ ...retainedTask, processLocalHandle() {} }, history, null, 300, {
    onTiming: (timing) => timings.push(timing),
  }).then(() => { acknowledged = true; });
  const searchStatus = store.markMessageSearchThread(task, { nowMs: 400 });
  const catalog = store.recordCatalog([{ ...task, title: "Later title" }], 500);
  await delay(35);
  const references = [task];
  assert.equal(acknowledged, false);
  assert.equal(store.revision, revision);
  assert.equal(store.historyPage(references).total, 0);
  assert.equal(store.searchMessages({ references, query: "fixture" }).total, 0);
  assert.equal(store.messageSearchStatus(references).completedThreads, 0);
  blocker.exec("COMMIT");
  await Promise.all([write, searchStatus, catalog, store.save()]);
  assert.ok(store.revision > revision);
  assert.equal(store.catalog()[0].projectRoot, "D:/canonical");
  assert.equal(store.catalog()[0].title, "Later title");
  assert.equal(store.historyTurn({ ...task, turnId: "original-turn" }).answer, "durable reply");
  assert.equal(store.searchMessages({ references, query: "fixture" }).total, 1);
  assert.equal(store.messageSearchStatus(references).completedThreads, 1);
  assert.ok(timings[0].committedAt > 0);
  assert.ok(timings[0].workerRoundTripMs >= timings[0].workerExecutionMs);
});

test("reopening after interruption on either side of the history commit safely replays the original", {
  timeout: 15_000,
}, async (t) => {
  for (const committed of [false, true]) {
    const { store, root, databaseFile, blocker } = await fixture(t);
    await store.close();
    const projected = [{ id: "original-turn", prompt: "original question", answer: "durable answer", completed: true }];
    const script = path.join(root, "interrupt-history.mjs");
    const moduleUrl = new URL("../../../src/infrastructure/persistence/task-sync-store.mjs", import.meta.url);
    await writeFile(script, `
      import { LocalTaskSyncStore } from ${JSON.stringify(moduleUrl.href)};
      const store = new LocalTaskSyncStore({
        filePath: ${JSON.stringify(path.join(root, "task-sync.json"))},
        databaseFile: ${JSON.stringify(databaseFile)}, writeHistoryInWorker: true,
      });
      await store.load();
      process.once("message", async () => {
        void store.recordHistory(${JSON.stringify(task)}, ${JSON.stringify(projected)});
        await new Promise(resolve => setImmediate(resolve));
        process.send("posted");
        // The worker can commit while the caller cannot observe the reply.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      });
      process.send("ready");
    `, "utf8");
    const child = fork(script, [], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
    const exited = once(child, "exit");
    let locked = false;
    try {
      assert.equal((await once(child, "message"))[0], "ready");
      if (!committed) {
        blocker.exec("BEGIN IMMEDIATE");
        locked = true;
      }
      const posted = once(child, "message");
      child.send("write");
      assert.equal((await posted)[0], "posted");
      const read = blocker.prepare("SELECT COUNT(*) AS count FROM task_read_model_turns WHERE id = ?");
      if (committed) {
        const deadline = performance.now() + 5_000;
        while (read.get("original-turn").count === 0 && performance.now() < deadline) await delay(10);
      }
      assert.equal(read.get("original-turn").count, Number(committed));
    } finally {
      child.kill("SIGKILL");
      await exited;
      if (locked) blocker.exec("ROLLBACK");
    }

    const reopened = new LocalTaskSyncStore({
      filePath: path.join(root, "task-sync.json"), databaseFile, writeHistoryInWorker: true,
    });
    try {
      await reopened.load();
      await reopened.recordHistory(task, projected);
      await reopened.recordHistory(task, projected);
      assert.equal(reopened.historyPage([task]).total, 1);
      assert.equal(reopened.history(task)[0].answer, "durable answer");
      assert.equal(reopened.searchMessages({ references: [task], query: "durable" }).total, 1);
    } finally {
      await reopened.close();
    }
  }
});
