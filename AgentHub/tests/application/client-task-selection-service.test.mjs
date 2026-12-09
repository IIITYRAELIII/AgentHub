import assert from "node:assert/strict";
import test from "node:test";

import { ClientTaskSelectionService } from "../../src/application/client-task-selection-service.mjs";
import { createTaskSelectionProjectResolver } from "../../src/domain/task-project-root.mjs";
import { HubSessionState } from "../../src/runtime/hub-session-state.mjs";

function fixture({ resolveProjectRoot } = {}) {
  const sessionState = new HubSessionState();
  sessionState.setChatId(42);
  let fallback = {
    streamId: "desktop-stream",
    provider: "codex",
    projectRoot: "D:/Work",
    threadId: "desktop-thread",
  };
  let saves = 0;
  const catalog = [{
    streamId: "telegram-stream",
    provider: "codex",
    projectRoot: "D:/Work",
    sessionCwd: "D:/Work/Utilities",
    threadId: "telegram-thread",
    title: "DevOps",
    model: "gpt-5.6-sol",
    reasoning: "high",
  }];
  const service = new ClientTaskSelectionService({
    sessionState,
    fallbackSelection: () => fallback,
    fallbackTitle: () => "Desktop task",
    findProject: (root) => root === "D:/Work" ? { path: root } : null,
    resolveProjectRoot,
    catalogEntries: () => catalog,
    catalogEntryIsSelected: (entry, task) => (
      entry.provider === task.provider && entry.threadId === task.threadId
    ),
    preferences: {
      current: () => ({ model: "fallback", reasoningEffort: "medium", collaborationMode: "work" }),
    },
    samePath: (left, right) => left.toLowerCase() === right.toLowerCase(),
    save: async () => { saves += 1; },
  });
  return { service, catalog, sessionState, saves: () => saves, setFallback: (value) => { fallback = value; } };
}

test("Telegram selects the owned Codex Thread and keeps its working directory", async () => {
  const binding = { streamId: "managed-stream", provider: "codex", threadId: "managed-thread",
    projectRoot: "D:/hub/data/task-worktrees/task-a/777777777777",
    sessionCwd: "D:/hub/data/task-worktrees/task-a/777777777777/nested",
  };
  const resolveProjectRoot = createTaskSelectionProjectResolver({
    findProject: directory => directory === "D:/Repo/Work" ? { path: directory } : null,
    findThread: () => binding,
    findTask: () => ({ streamId: binding.streamId, taskNumber: "HUB-42" }),
    samePath: (left, right) => left === right,
    taskGitWorkspaces: {
      worktreeTaskScope: () => ({ taskId: "task-a" }),
      managedSourceWorkingDirectory: async () => "D:/Repo/Work",
    },
  });
  const { service, catalog, saves } = fixture({ resolveProjectRoot });
  catalog.push(binding);
  assert.equal((await service.select(binding)).changed, true);
  assert.equal(service.turnTarget().streamId, binding.streamId);
  assert.equal(service.turnTarget().threadId, binding.threadId);
  assert.equal(service.turnTarget().projectRoot, binding.projectRoot);
  assert.equal(service.turnTarget().sessionCwd, binding.sessionCwd);
  await assert.rejects(service.select({ ...binding, streamId: "foreign-stream" }), /больше не разрешён/u);
  assert.equal(saves(), 1);
});

test("Telegram can reselect the bound OpenCode session outside registered projects", async () => {
  const { service, catalog } = fixture();
  const binding = {
    provider: "opencode", streamId: "opencode-stream", threadId: "ses_fixture",
    projectRoot: "D:/External/No Git", sessionCwd: "D:/External/No Git",
    model: "openai/gpt-6.2-sol",
  };
  catalog.push(binding);
  assert.equal((await service.select(binding)).changed, true);
  assert.equal((await service.select(binding)).changed, false);
  assert.equal(service.turnTarget().sessionCwd, binding.sessionCwd);
  assert.equal(service.turnTarget().projectRoot, binding.projectRoot);
  assert.equal(service.turnTarget().threadId, binding.threadId);
  await assert.rejects(service.select({ ...binding, provider: "codex" }), /больше не разрешён/u);
});

test("Telegram selection remains stable when the shared fallback selection changes", async () => {
  const f = fixture();
  await f.service.select({
    streamId: "telegram-stream",
    provider: "codex",
    projectRoot: "D:/Work",
    threadId: "telegram-thread",
    taskTitle: "DevOps",
  }, { clientId: "telegram:42" });

  f.setFallback({
    streamId: "other-stream",
    provider: "codex",
    projectRoot: "D:/Work",
    threadId: "other-desktop-thread",
  });

  assert.equal(f.service.selectedTask(42).threadId, "telegram-thread");
  assert.equal(f.service.title(42), "DevOps");
  assert.deepEqual(f.service.turnTarget(42), {
    streamId: "telegram-stream",
    provider: "codex",
    projectRoot: "D:/Work",
    sessionCwd: "D:/Work/Utilities",
    threadId: "telegram-thread",
    taskTitle: "DevOps",
    chatId: 42,
    modelId: "gpt-5.6-sol",
    reasoningId: "high",
    collaborationMode: "work",
  });
  assert.equal(f.saves(), 1);
});

test("Telegram selection is isolated by chat and keeps its startup fallback", async () => {
  const f = fixture();
  assert.equal(f.service.selectedTask(99).threadId, "desktop-thread");
  f.setFallback({
    streamId: "other-stream",
    provider: "codex",
    projectRoot: "D:/Work",
    threadId: "other-desktop-thread",
  });
  assert.equal(f.service.selectedTask(99).threadId, "desktop-thread");
  await f.service.select({
    provider: "codex",
    projectRoot: "D:/Work",
    threadId: "telegram-thread",
  }, { clientId: "telegram:42" });
  assert.equal(f.service.selectedTask(42).threadId, "telegram-thread");
  assert.equal(f.service.selectedTask(42).streamId, "telegram-stream");
  assert.equal(f.service.title(42), "DevOps");
  assert.equal(f.service.selectedTask(99).threadId, "desktop-thread");
  assert.equal(await f.service.clear({ clientId: "telegram:42" }), true);
  assert.equal(f.service.selectedTask(42).threadId, "desktop-thread");
});

test("Telegram turn target falls back to the current task when explicit selection is stale", async () => {
  const f = fixture();
  await f.service.select({
    streamId: "telegram-stream",
    provider: "codex",
    projectRoot: "D:/Work",
    threadId: "telegram-thread",
    taskTitle: "DevOps",
  }, { clientId: "telegram:42" });
  f.setFallback({
    streamId: "current-stream",
    provider: "codex",
    projectRoot: "D:/Work",
    threadId: "current-thread",
  });

  assert.equal(f.service.turnTarget(42).threadId, "telegram-thread");

  f.sessionState.setClientTaskSelection("telegram:42", {
    streamId: "missing-stream",
    provider: "codex",
    projectRoot: "D:/Work",
    threadId: "missing-thread",
    taskTitle: "Missing",
  });

  assert.deepEqual(f.service.turnTarget(42), {
    streamId: "current-stream",
    provider: "codex",
    projectRoot: "D:/Work",
    sessionCwd: null,
    threadId: "current-thread",
    taskTitle: "Desktop task",
    chatId: 42,
    modelId: "fallback",
    reasoningId: "medium",
    collaborationMode: "work",
  });
});
