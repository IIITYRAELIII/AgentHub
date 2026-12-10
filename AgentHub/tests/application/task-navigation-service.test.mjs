import assert from "node:assert/strict";
import test from "node:test";

import { TaskNavigationService } from "../../src/application/task-navigation-service.mjs";

function fixture(overrides = {}) {
  const state = {
    provider: "codex",
    projectRoot: "D:/one",
    threadId: "one",
    title: "One",
    latestDiff: "old diff",
    events: [],
  };
  const selectionStore = {
    snapshot: () => ({ ...state }),
    restore: (value) => Object.assign(state, value),
    switchProject: (projectRoot) => { state.projectRoot = projectRoot; state.threadId = null; },
    switchProvider: (provider) => { state.provider = provider; state.threadId = null; },
    selectTask: (value) => {
      state.provider = value.activeProvider;
      state.projectRoot = value.activeProjectRoot;
      state.threadId = value.threadId;
      state.title = value.activeThreadTitle;
    },
    setTitle: (title) => { state.title = title; },
  };
  const value = new TaskNavigationService({
    projects: [{ name: "One", path: "D:/one" }, { name: "Two", path: "D:/two" }],
    samePath: (left, right) => left === right,
    findProject: (root) => [{ path: "D:/one" }, { path: "D:/two" }].find((item) => item.path === root),
    selectionStore,
    activeProjectRoot: () => state.projectRoot,
    activeProvider: () => state.provider,
    threadId: () => state.threadId,
    activeTaskTitle: () => state.title,
    isCodex: () => state.provider === "codex",
    rememberCodexSettings: () => state.events.push("remember"),
    captureCodexPreferences: () => ({ model: "old" }),
    restoreCodexPreferences: () => state.events.push("restore-preferences"),
    restoreCodexThreadSettings: () => state.events.push("restore-thread"),
    storedCodexThreadTitle: async () => "Stored title",
    selectedTask: () => ({ provider: state.provider, threadId: state.threadId }),
    taskRunKey: (task) => `${task.provider}:${task.threadId}`,
    storedTaskDiff: () => "new diff",
    latestDiff: () => state.latestDiff,
    setLatestDiff: (value) => { state.latestDiff = value; },
    createThread: async () => { state.threadId = "created"; },
    codexTransportRunning: () => false,
    startCodex: async () => state.events.push("start"),
    initializeCodex: async () => state.events.push("initialize"),
    attachCodexThread: async () => state.events.push("attach"),
    saveState: async () => state.events.push("save"),
    ...overrides,
  });
  return { value, state, selectionStore };
}

test("project switch restores selection and diff when task creation fails", async () => {
  const setup = fixture({ createThread: async () => { throw new Error("failed"); } });
  await assert.rejects(setup.value.switchProject(1), /failed/u);
  assert.equal(setup.state.projectRoot, "D:/one");
  assert.equal(setup.state.latestDiff, "old diff");
  assert.ok(setup.state.events.includes("save"));
});

test("provider switch starts Codex only when provider work requires it", async () => {
  const setup = fixture();
  setup.state.provider = "claude";
  await setup.value.switchProvider("codex");
  assert.deepEqual(setup.state.events.filter((value) => ["start", "initialize", "attach"].includes(value)), [
    "start",
    "initialize",
  ]);
  assert.equal(setup.state.latestDiff, "new diff");
});

test("task activation changes local selection without starting a provider", async () => {
  const setup = fixture({ saveTaskSelection: async () => setup.state.events.push("save-selection") });
  const result = await setup.value.activate({
    streamId: "stream-1",
    provider: "codex",
    projectRoot: "D:/two",
    threadId: "thread-2",
    taskTitle: "Second",
  });
  assert.deepEqual(result, { changed: true, activeTitle: "Second" });
  assert.equal(setup.state.projectRoot, "D:/two");
  assert.equal(setup.state.threadId, "thread-2");
  assert.equal(setup.state.events.includes("start"), false);
  assert.equal(setup.state.events.includes("save"), false);
  assert.equal(setup.state.events.at(-1), "save-selection");
});

test("stream selection applies the agent settings saved for that stream", async () => {
  const applied = [];
  const setup = fixture({ applyStreamAgentSettings: (streamId) => { applied.push(streamId); } });
  await setup.value.activate({ projectRoot: "D:/two", provider: "claude", threadId: "two", streamId: "stream-two", taskTitle: "Two" });
  assert.deepEqual(applied, ["stream-two"]);
});

test("OpenCode activation preserves both external and nested session directories", async () => {
  const setup = fixture({ findProject: () => ({ path: "D:/one" }) });
  for (const [threadId, projectRoot] of [["ses_nested", "D:/one/nested"], ["ses_external", "D:/outside/no-git"]]) {
    const binding = { provider: "opencode", streamId: "stream", threadId, projectRoot };
    assert.equal((await setup.value.activate(binding)).changed, true);
    assert.equal(setup.state.projectRoot, projectRoot);
    assert.equal(setup.state.threadId, threadId);
    assert.equal((await setup.value.activate(binding)).changed, false);
  }
  assert.equal(setup.state.events.includes("start"), false);
});

test("selection traces failed persistence and rollback without acknowledging the changed task", async () => {
  const stages = [];
  const failure = new Error("save failed");
  let attempts = 0;
  const setup = fixture({ saveState: async () => {
    if (++attempts === 1) throw failure;
  } });
  const timing = { async measure(stage, operation) {
    try {
      const result = await operation();
      stages.push([stage, "succeeded"]);
      return result;
    } catch (error) {
      stages.push([stage, "failed"]);
      throw error;
    }
  } };
  await assert.rejects(setup.value.activate({
    provider: "codex", projectRoot: "D:/two", threadId: "two", taskTitle: "Two",
  }, timing), (error) => error === failure);
  assert.equal(setup.state.threadId, "one");
  assert.equal(setup.state.latestDiff, "old diff");
  assert.deepEqual(stages, [
    ["select-state-save", "failed"],
    ["select-state-rollback-save", "succeeded"],
  ]);
});

test("a codex stream without saved settings seeds them from the resolved selection", async () => {
  const remembered = [];
  const setup = fixture({
    applyStreamAgentSettings: () => ({ model: "gpt-5.6-sol", explicit: false }),
    rememberStreamAgentSettings: (streamId) => { remembered.push(streamId); },
  });
  await setup.value.activate({ projectRoot: "D:/two", provider: "codex", threadId: "two", streamId: "stream-two", taskTitle: "Two" });
  assert.deepEqual(remembered, ["stream-two"]);
});

test("a Stream that already saved its model is not rewritten on selection", async () => {
  const remembered = [];
  const setup = fixture({
    applyStreamAgentSettings: () => ({ model: "gpt-5.6-terra", explicit: true }),
    rememberStreamAgentSettings: (streamId) => { remembered.push(streamId); },
  });
  await setup.value.activate({ projectRoot: "D:/two", provider: "codex", threadId: "two", streamId: "stream-two", taskTitle: "Two" });
  assert.deepEqual(remembered, []);
});

test("codex thread without saved settings inherits the selected Stream model", async () => {
  const calls = [];
  const setup = fixture({
    applyStreamAgentSettings: () => ({ model: "gpt-5.6-sol", explicit: true }),
    restoreCodexThreadSettings: (reference, options) => { calls.push({ reference, options }); },
  });
  await setup.value.activate({ projectRoot: "D:/two", provider: "codex", threadId: "two", streamId: "stream-two", taskTitle: "Two" });
  assert.equal(calls[0].options?.inheritCurrent, true);
});

test("a task outside any Stream keeps the provider default", async () => {
  const calls = [];
  const setup = fixture({
    applyStreamAgentSettings: () => null,
    restoreCodexThreadSettings: (reference, options) => { calls.push({ reference, options }); },
  });
  await setup.value.activate({ projectRoot: "D:/two", provider: "codex", threadId: "two", streamId: null, taskTitle: "Two" });
  assert.equal(calls[0].options?.inheritCurrent, false);
});
