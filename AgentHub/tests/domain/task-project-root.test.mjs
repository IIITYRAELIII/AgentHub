import assert from "node:assert/strict";
import test from "node:test";
import { taskRepositoryKey } from "../../src/domain/task-git-reference.mjs";

import {
  configuredProjectForTaskWorkingDirectory,
  createTaskSelectionProjectResolver,
  taskProjectRoot,
} from "../../src/domain/task-project-root.mjs";

test("Task project root is owned by Stream settings with Workspace fallback", () => {
  const workspace = { settings: { workingDirectory: "D:/workspace" } };
  assert.equal(taskProjectRoot({
    workspace,
    stream: { settings: { workingDirectory: "D:/stream" } },
  }), "D:/stream");
  assert.equal(taskProjectRoot({
    workspace,
    stream: { settings: { workingDirectory: "" } },
  }), "D:/workspace");
});

test("managed Codex selection checks the exact Thread and Task ownership across Git verification", async () => {
  const projectRoot = "D:/hub/data/task-worktrees/task-a/73167b52c1a8/nested";
  const binding = { provider: "codex", threadId: "thread-a", streamId: "stream-a", projectRoot };
  let thread = { ...binding, detachedAtMs: null };
  let task = { streamId: binding.streamId, taskNumber: "AH-42" };
  let releaseGit;
  const gitResult = new Promise((resolve) => { releaseGit = resolve; });
  const sourceDirectory = "D:/checkout/project/nested";
  let verify = async () => sourceDirectory;
  const resolve = createTaskSelectionProjectResolver({
    findProject: (directory) => directory === sourceDirectory ? { path: "D:/checkout/project" } : null,
    findThread: (identity) => identity.threadId === binding.threadId ? thread : null,
    findTask: (id) => id === "task-a" ? task : null,
    samePath: (left, right) => left === right,
    taskGitWorkspaces: {
      worktreeTaskScope: () => ({ taskId: "task-a" }),
      managedSourceWorkingDirectory: async (directory, owner) => {
        assert.equal(directory, projectRoot);
        assert.deepEqual(owner, { taskId: "task-a", taskNumber: "AH-42" });
        return verify();
      },
    },
  });
  assert.equal(await resolve(binding), projectRoot);
  assert.equal(await resolve({ ...binding, streamId: "foreign-stream" }), null);
  assert.equal(await resolve({ ...binding, projectRoot: `${projectRoot}/unbound` }), null);
  task = { ...task, streamId: "other-stream" };
  assert.equal(await resolve(binding), null);
  task = { ...task, startDestinationStreamId: binding.streamId };
  verify = async () => "D:/unregistered";
  assert.equal(await resolve(binding), null);

  verify = () => gitResult;
  const selecting = resolve(binding);
  thread = { ...thread, projectRoot: "D:/hub/data/replaced" };
  releaseGit(sourceDirectory);
  assert.equal(await selecting, null);
});

test("an already retired checkout opens only under the repository retained on its closed Task", async () => {
  const projectRoot = "D:/checkout/project";
  const repositoryKey = taskRepositoryKey(projectRoot);
  const checkout = `D:/hub/data/task-worktrees/task-a/${repositoryKey}`;
  let absent = true;
  const binding = { projectRoot: checkout, provider: "codex", threadId: "thread-a", streamId: "stream-a" };
  const task = { streamId: binding.streamId, status: "done", completedAt: new Date(5000).toISOString(),
    gitReferences: [{ projectRoot }] };
  const resolve = createTaskSelectionProjectResolver({
    findProject: () => null,
    findThread: () => ({ ...binding, linkedAtMs: 4000 }),
    findTask: () => task,
    closedWorktreeEvidence: () => null,
    samePath: (left, right) => left === right,
    taskGitWorkspaces: {
      worktreeTaskScope: () => ({ taskId: "task-a", repositoryKey, checkout }),
      taskWorktreeIsAbsent: async () => absent,
      managedSourceWorkingDirectory: async () => null,
    },
  });
  assert.equal(await resolve(binding), checkout);
  absent = false;
  assert.equal(await resolve(binding), null);
  absent = true;
  task.gitReferences = [{ projectRoot: "D:/different/repository" }];
  assert.equal(await resolve(binding), null);
});

test("a verified managed Task worktree resolves through its configured repository", async () => {
  const configured = { path: "D:/repo" };
  const calls = [];
  const project = await configuredProjectForTaskWorkingDirectory({
    workingDirectory: "C:/AgentHub/task-worktrees/task/repo",
    taskId: "task-a",
    taskNumber: "AH-42",
    findProject: (value) => value === configured.path ? configured : null,
    taskGitWorkspaces: {
      managedRepositoryRoot: async (value, identity) => {
        calls.push([value, identity]);
        return configured.path;
      },
    },
  });

  assert.equal(project, configured);
  assert.deepEqual(calls, [[
    "C:/AgentHub/task-worktrees/task/repo",
    { taskId: "task-a", taskNumber: "AH-42" },
  ]]);
});
