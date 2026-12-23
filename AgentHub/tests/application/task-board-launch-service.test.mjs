import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { TaskBoardLaunchService } from "../../src/application/task-board-launch-service.mjs";
import { DesktopTaskService } from "../../src/interfaces/desktop/desktop-task-service.mjs";
import {
  initializeTaskGitRepository,
  unprovenProcessTaskGit,
} from "../helpers/task-git-unproven-process.mjs";

function fixture({ interruptAfterCreate = false, gitWorktree = false, started = false, activeRuns = [], deferredInputs = [] } = {}) {
  const calls = [];
  const streams = new Map();
  const threads = new Map();
  const task = {
    id: "board-1",
    taskNumber: "AH-42",
    rawText: "Проверить crash recovery",
    correctedText: "",
    bucket: "workspace",
    status: started ? "started" : "open",
    workspaceId: "workspace-1",
    streamId: started ? "stream-old" : null,
    revision: 1,
    startEffectState: started ? "completed" : null,
    startEffectOwnerId: null,
    sourceDetails: {},
  };
  const taskBoard = {
    task: () => ({ ...task, sourceDetails: { ...task.sourceDetails } }),
    reassignCard: ({ workspaceId, streamId, operationId, expectedRevision, previousAvailable, newStream }) => {
      assert.equal(task.revision, expectedRevision);
      const previousStreamId = task.streamId;
      if (newStream) workspaceCatalog.createStream({ id: streamId, workspaceId, ...newStream });
      Object.assign(task, { streamId, revision: task.revision + 1 });
      calls.push(["assign", operationId, streamId, previousStreamId]);
      return { task: { ...task }, previousStreamId, launchAllowed: previousAvailable && task.status === "started" };
    },
    prepareStart: ({ workspaceId, streamId, streamName, requestId, reassign = false }) => {
      if (task.startRequestId && task.startRequestId !== requestId && !reassign) {
        throw new Error("Task launch is already pending; retry it with the original request_id");
      }
      if (task.startRequestId === requestId) return { ...task, sourceDetails: { ...task.sourceDetails } };
      Object.assign(task, reassign ? {
        startRequestId: requestId,
        startStreamName: streamName,
        startDestinationStreamId: streamId,
        startEffectState: "prepared",
        startEffectOwnerId: null,
        revision: task.revision + 1,
      } : {
        bucket: "workspace", status: "starting", workspaceId, streamId,
        startRequestId: requestId, startStreamName: streamName, startDestinationStreamId: streamId,
        startEffectState: "prepared", startEffectOwnerId: null, revision: task.revision + 1,
      });
      calls.push(["prepare", requestId, streamId, reassign, task.streamId]);
      return { ...task, sourceDetails: { ...task.sourceDetails } };
    },
    admitPreparedStart: ({ requestId, attemptId, expectedRevision }) => {
      assert.equal(task.startRequestId, requestId);
      assert.equal(task.revision, expectedRevision);
      if (task.startEffectState !== "prepared") {
        throw new Error("Task launch effects are not available for admission");
      }
      Object.assign(task, {
        startEffectState: "admitted", startEffectOwnerId: attemptId, revision: task.revision + 1,
      });
      calls.push(["admit", requestId, attemptId]);
      return { ...task, sourceDetails: { ...task.sourceDetails } };
    },
    cancelPreparedStart: ({ requestId, reassign = false, attemptId, expectedRevision }) => {
      assert.equal(task.startEffectState, "admitted");
      assert.equal(task.startEffectOwnerId, attemptId);
      assert.equal(task.revision, expectedRevision);
      if (reassign && task.status === "started" && task.startRequestId === requestId) {
        Object.assign(task, {
          startRequestId: null, startStreamName: null, startDestinationStreamId: null,
          startEffectState: null, startEffectOwnerId: null, revision: task.revision + 1,
        });
      } else if (task.status === "starting" && task.startRequestId === requestId) {
        Object.assign(task, {
          status: "open", streamId: null, startRequestId: null, startStreamName: null,
          startDestinationStreamId: null, startEffectState: null, startEffectOwnerId: null,
          revision: task.revision + 1,
        });
      }
      calls.push(["cancel", requestId, reassign]);
      return { ...task };
    },
    markStarted: ({ workspaceId, streamId, requestId, attemptId, expectedRevision }) => {
      assert.equal(task.startRequestId, requestId);
      assert.equal(task.startEffectState, "admitted");
      assert.equal(task.startEffectOwnerId, attemptId);
      assert.equal(task.revision, expectedRevision);
      Object.assign(task, {
        status: "started", workspaceId, streamId,
        startEffectState: "completed", startEffectOwnerId: null, revision: task.revision + 1,
      });
      calls.push(["started", requestId, streamId]);
      return { ...task, sourceDetails: { ...task.sourceDetails } };
    },
  };
  if (started) streams.set("stream-old", {
    id: "stream-old", workspaceId: "workspace-1", name: "Old", threads: [{ provider: "codex", threadId: "thread-old" }],
  });
  const workspaceCatalog = {
    workspace: (id) => id === "workspace-1" ? {
      id, name: "Agent HUB", settings: { workingDirectory: "D:/workspace" },
    } : null,
    stream: (id) => streams.get(id) ?? null,
    createStream: ({ id, workspaceId, name, settings = {} }) => {
      const stream = { id, workspaceId, name, settings };
      streams.set(id, stream);
      calls.push(["create-stream", id, settings]);
      return stream;
    },
    activeThread: (streamId) => threads.get(streamId) ?? null,
    resolveThread: ({ provider, threadId }) => {
      const stream = [...streams.values()].find(candidate => candidate.threads?.some(thread =>
        thread.provider === provider && thread.threadId === threadId));
      return stream ? { streamId: stream.id } : null;
    },
  };
  let shouldInterrupt = interruptAfterCreate;
  const launch = new TaskBoardLaunchService({
    taskBoard,
    workspaceCatalog,
    taskGitWorkspaces: gitWorktree ? {
      prepare: async ({ taskId, projectRoot }) => {
        calls.push(["git-worktree", taskId, projectRoot]);
        return { projectRoot: "D:/task-worktree" };
      },
    } : null,
    dispatchCommand: async (type, payload, context, options) => {
      calls.push(["command", type, payload, options]);
      if (type === "task.select") return {};
      const target = {
        streamId: payload.streamId,
        provider: payload.provider ?? "codex",
        threadId: "thread-1",
        projectRoot: payload.workingDirectory ?? "D:/work",
      };
      threads.set(payload.streamId, target);
      if (shouldInterrupt) {
        shouldInterrupt = false;
        throw new Error("interrupted after task creation");
      }
      return { createdTask: target };
    },
    sendMessage: async (params, context) => {
      calls.push(["send", params, context]);
      return { accepted: true };
    },
    activeRuns: () => activeRuns,
    deferredInputs: () => deferredInputs,
  });
  return { launch, task, calls, streams, threads };
}

test("Task agreement admits analysis without preparing an implementation checkout", async () => {
  const { launch, calls, task } = fixture({ gitWorktree: true });
  const request = { id: task.id, workspaceId: "workspace-1", streamName: "Analysis",
    provider: "codex", launchRequestId: "agreement-launch" };
  task.agreement = { stage: "requirements" };
  await assert.rejects(launch.start(request), /согласуй требования/u);
  assert.deepEqual(calls, []);
  task.agreement.stage = "specification";
  await launch.start({ ...request, launchRequestId: "analysis-launch" });
  assert.equal(calls.some(([kind]) => kind === "git-worktree"), false);
  const message = calls.find(([kind]) => kind === "send")[1];
  assert.equal(message.taskReferences[0].intent, "context");
  assert.match(message.text, /hub_rule_read/u);
});

test("TaskBoardLaunchService starts a Task in its dedicated Git worktree", async () => {
  const { launch, calls } = fixture({ gitWorktree: true });
  await launch.start({
    id: "board-1",
    workspaceId: "workspace-1",
    streamName: "Git Task",
    provider: "codex",
    launchRequestId: "mcp-git-task",
  });

  assert.deepEqual(calls.find(([kind]) => kind === "git-worktree"), [
    "git-worktree", "board-1", "D:/workspace",
  ]);
  const create = calls.find(([, type]) => type === "task.create");
  assert.equal(create[2].workingDirectory, "D:/task-worktree");
  assert.equal(create[2].taskId, "board-1");
  assert.equal(create[2].taskNumber, "AH-42");
});

test("TaskBoardLaunchService creates the durable guard before spawn and blocks every follow-up until proof", {
  skip: process.platform !== "win32" ? "Windows taskkill contract" : false,
}, async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-launch-guard-"));
  const dataDir = path.join(root, "data");
  const repositoryRoot = path.join(root, "repository");
  const taskId = "launch-guard-task";
  let guarded;
  context.after(async () => {
    await guarded?.close();
    await rm(root, { recursive: true, force: true });
  });
  await initializeTaskGitRepository(repositoryRoot);
  guarded = await unprovenProcessTaskGit({ context, root: repositoryRoot, dataDir, taskId });
  const task = {
    id: taskId, taskNumber: "HUB-159", title: "Guarded launch", rawText: "Guarded launch",
    status: "open", workflowStatus: "new", workspaceId: "workspace-1", streamId: null, revision: 1,
  };
  const streams = new Map();
  let followUpMutations = 0;
  const taskBoard = {
    task: () => ({ ...task }),
    prepareStart: ({ streamId, requestId }) => {
      followUpMutations += 1;
      Object.assign(task, {
        status: "starting", streamId, startRequestId: requestId,
        startEffectState: "prepared", revision: task.revision + 1,
      });
      return { ...task };
    },
    admitPreparedStart: ({ attemptId, expectedRevision }) => {
      followUpMutations += 1;
      assert.equal(task.revision, expectedRevision);
      Object.assign(task, {
        startEffectState: "admitted", startEffectOwnerId: attemptId, revision: task.revision + 1,
      });
      return { ...task };
    },
    cancelPreparedStart: () => ({ ...task }),
    markStarted: ({ streamId, attemptId, expectedRevision }) => {
      followUpMutations += 1;
      assert.equal(task.startEffectOwnerId, attemptId);
      assert.equal(task.revision, expectedRevision);
      Object.assign(task, {
        status: "started", streamId, startEffectState: "completed",
        startEffectOwnerId: null, revision: task.revision + 1,
      });
      return { ...task };
    },
  };
  const workspaceCatalog = {
    workspace: () => ({
      id: "workspace-1", name: "Agent HUB", settings: { workingDirectory: repositoryRoot },
    }),
    stream: (id) => streams.get(id) ?? null,
    activeThread: () => null,
    createStream: ({ id, workspaceId, name }) => {
      followUpMutations += 1;
      const stream = { id, workspaceId, name };
      streams.set(id, stream);
      return stream;
    },
  };
  const launch = new TaskBoardLaunchService({
    taskBoard,
    workspaceCatalog,
    taskGitWorkspaces: guarded.service,
    dispatchCommand: async (_type, payload) => {
      followUpMutations += 1;
      return { createdTask: {
        streamId: payload.streamId, provider: "codex", threadId: "thread-guard", projectRoot: payload.workingDirectory,
      } };
    },
    sendMessage: async () => {
      followUpMutations += 1;
      return { accepted: true };
    },
  });
  const params = {
    id: taskId, workspaceId: "workspace-1", streamName: "Guarded",
    provider: "codex", launchRequestId: "launch-guard-request",
  };
  await assert.rejects(() => launch.start(params), /process tree stop is unproven/u);
  assert.equal(guarded.guardSeen(), true);
  await assert.rejects(() => launch.start(params), /unresolved process-tree guard requires operator proof/u);
  assert.equal(followUpMutations, 0);
  assert.equal(await guarded.waitForStaleMutation(), "stale mutation attempted");
  await guarded.proveAndRecover();
  const resumed = await launch.start(params);
  assert.equal(resumed.task.status, "started");
  assert.ok(followUpMutations > 0);
});

test("TaskBoardLaunchService forwards the audited assignment origin to message intake", async () => {
  const { launch, calls } = fixture();
  const messageOrigin = {
    kind: "interstream",
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-release-manager",
    streamName: "Release Manager",
    provider: "codex",
    sourceThreadId: "thread-release-manager",
    requestId: "mcp-assignment-origin",
  };

  await launch.start({
    id: "board-1",
    workspaceId: "workspace-1",
    streamName: "Assigned",
    provider: "codex",
    launchRequestId: "mcp-assignment-origin",
  }, { messageOrigin });

  assert.deepEqual(calls.find(([kind]) => kind === "send")[2].messageOrigin, messageOrigin);
});

test("TaskBoardLaunchService keeps an existing Codex Thread when its configured cwd differs", async () => {
  const { launch, calls, streams, threads } = fixture({ gitWorktree: true });
  streams.set("stream-1", {
    id: "stream-1", workspaceId: "workspace-1", settings: { workingDirectory: "D:/stream" },
  });
  threads.set("stream-1", {
    streamId: "stream-1", provider: "codex", threadId: "old-thread", projectRoot: "D:/historical",
  });

  await launch.start({
    id: "board-1",
    workspaceId: "workspace-1",
    streamId: "stream-1",
    provider: "codex",
    launchRequestId: "mcp-existing-stream",
  });

  assert.deepEqual(calls.find(([kind]) => kind === "git-worktree"), [
    "git-worktree", "board-1", "D:/stream",
  ]);
  assert.equal(calls.find(([, command]) => command === "task.create"), undefined);
  assert.equal(calls.find(([, command]) => command === "task.select")[3].target.threadId, "old-thread");
  assert.equal(calls.find(([kind]) => kind === "send")[1].threadId, "old-thread");
});

test("TaskBoardLaunchService falls back from an empty Stream root to the Workspace root", async () => {
  const { launch, calls, streams } = fixture({ gitWorktree: true });
  streams.set("stream-1", {
    id: "stream-1", workspaceId: "workspace-1", settings: { workingDirectory: "" },
  });

  await launch.start({
    id: "board-1",
    workspaceId: "workspace-1",
    streamId: "stream-1",
    provider: "codex",
    launchRequestId: "mcp-workspace-fallback",
  });

  assert.deepEqual(calls.find(([kind]) => kind === "git-worktree"), [
    "git-worktree", "board-1", "D:/workspace",
  ]);
});

test("OpenCode Start replaces an obsolete binding with the configured directory and scopes the checkout", async () => {
  const { launch, calls, streams, threads } = fixture({ gitWorktree: true });
  streams.set("stream-1", { id: "stream-1", workspaceId: "workspace-1", settings: { provider: "opencode" } });
  threads.set("stream-1", {
    streamId: "stream-1", provider: "opencode", threadId: "ses_old", projectRoot: "D:/historical",
  });
  const result = await launch.start({
    id: "board-1", workspaceId: "workspace-1", streamId: "stream-1", launchRequestId: "worktree-continue",
  });
  const [, send, context] = calls.find(([kind]) => kind === "send");
  assert.equal(send.provider, "opencode");
  assert.equal(send.projectRoot, "D:/workspace");
  assert.equal(send.followUpMode, "queue");
  assert.equal(send.threadId, result.target.threadId);
  assert.notEqual(send.threadId, "ses_old");
  assert.deepEqual(context.taskBoardLaunchTarget, result.target);
  assert.deepEqual(context.openCodeTaskStart, {
    taskId: "board-1", requestId: "worktree-continue", threadId: result.target.threadId, projectRoot: "D:/task-worktree",
  });
  const [, , create] = calls.find(([, command]) => command === "task.create");
  assert.equal(create.workingDirectory, "D:/workspace");
  assert.equal(create.handoffReason, undefined);
});

test("OpenCode Start reuses the configured Thread and issues a separate checkout", async () => {
  const { launch, calls, streams, threads } = fixture({ gitWorktree: true });
  const streamId = "stream-1";
  streams.set(streamId, { id: streamId, workspaceId: "workspace-1", settings: {
    provider: "opencode", workingDirectory: "D:/stream",
  } });
  const target = { streamId, provider: "opencode", threadId: "ses_configured", projectRoot: "D:/stream" };
  threads.set(streamId, target);
  const started = await launch.start({ id: "board-1", workspaceId: "workspace-1", streamId, launchRequestId: "start" });
  assert.deepEqual(started.target, target);
  assert.deepEqual(calls.find(([kind]) => kind === "git-worktree"), ["git-worktree", "board-1", "D:/stream"]);
  assert.equal(calls.find(([, command]) => command === "task.create"), undefined);
  const [, , context] = calls.find(([kind]) => kind === "send");
  assert.equal(context.openCodeTaskStart.threadId, target.threadId);
  assert.equal(context.openCodeTaskStart.projectRoot, "D:/task-worktree");
});

test("OpenCode reassignment waits for the former executor and launches once in the configured Thread", async () => {
  const activeRuns = [{ streamId: "stream-old" }];
  const { launch, task, calls, streams, threads } = fixture({ gitWorktree: true, started: true, activeRuns });
  streams.set("stream-new", { id: "stream-new", workspaceId: "workspace-1", settings: { provider: "opencode" } });
  threads.set("stream-new", { streamId: "stream-new", provider: "opencode", threadId: "ses_old", projectRoot: "D:/outside" });
  const request = { id: task.id, workspaceId: "workspace-1", streamId: "stream-new" };
  const assigned = await launch.start({ ...request, reassign: true, message: "Recorded handoff text", launchRequestId: "assign" });
  assert.equal(assigned.assignment.messageStatus, "requires-worktree-start");
  assert.equal(calls.some(([kind]) => kind === "send"), false);
  Object.assign(task, { assignedStartPending: true, startHandoffStreamId: "stream-old" });
  await assert.rejects(launch.start({ ...request, launchRequestId: "too-early" }), /Прежний Stream/u);
  activeRuns.length = 0;
  const started = await launch.start({ ...request, launchRequestId: "continue", message: "Recorded handoff text" });
  assert.equal(started.target.provider, "opencode");
  assert.equal(started.target.projectRoot, "D:/workspace");
  assert.deepEqual(calls.filter(([kind]) => kind === "send").map(([, send]) => send.text), ["Recorded handoff text"]);
});

for (const change of ["stable", "thread", "directory"]) {
  test(`OpenCode assignment context uses the exact Thread without granting the Task checkout: ${change}`, async () => {
    const { launch, task, calls, streams, threads } = fixture({ gitWorktree: true, started: true });
    const streamId = "stream-new";
    streams.set(streamId, { id: streamId, workspaceId: "workspace-1", settings: { provider: "opencode" } });
    const target = { streamId, provider: "opencode", threadId: "ses_verified", projectRoot: "D:/workspace" };
    threads.set(streamId, target);
    const currentThread = () => threads.get(streamId);
    const desktop = new DesktopTaskService({
      catalog: () => [currentThread()],
      currentThread,
      threadsForStream: () => [currentThread()],
      streamDetails: () => ({ workspaceName: "Agent HUB", streamName: "Destination" }),
      samePath: (left, right) => left === right,
      chatId: () => null,
    });
    const deliveries = [];
    launch.sendMessage = async (params, context) => {
      if (params.taskReferences[0].intent === "context") {
        assert.equal(context.openCodeTaskStart, null);
        if (change === "thread") threads.set(streamId, { ...target, threadId: "ses_other_task" });
        if (change === "directory") threads.set(streamId, { ...target, projectRoot: "D:/other-directory" });
      }
      const route = await desktop.resolveTarget(params, context);
      deliveries.push({ ...route, followUpMode: params.followUpMode, references: params.taskReferences });
      return { accepted: true, threadId: route.threadId };
    };

    const result = await launch.start({ id: task.id, streamId, reassign: true, allowAutomaticLaunch: false,
      launchRequestId: "assign-context", message: "Handoff context" });

    assert.equal(result.task.streamId, streamId);
    assert.equal(result.assignment.launchStatus, "separate-start");
    assert.deepEqual(calls.map(([kind]) => kind), ["assign"]);
    if (change === "stable") {
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0].threadId, target.threadId);
      assert.equal(deliveries[0].projectRoot, target.projectRoot);
      assert.equal(deliveries[0].followUpMode, "queue");
      assert.deepEqual(deliveries[0].references, [{ taskId: task.id, intent: "context" }]);
    } else {
      assert.deepEqual(deliveries, []);
      assert.equal(result.delivery, null);
      assert.equal(result.assignment.messageStatus, "target-changed");
      Object.assign(task, { assignedStartPending: true, startHandoffStreamId: "stream-old" });
      const continued = await launch.start({ id: task.id, streamId,
        launchRequestId: "continue-after-change", message: "Handoff context" });
      assert.equal(continued.target.projectRoot, target.projectRoot);
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0].threadId, continued.target.threadId);
      assert.deepEqual(deliveries[0].references, [{ taskId: task.id, intent: "start" }]);
    }
  });
}

test("TaskBoardLaunchService does not blindly replay an attempt after provider effects were admitted", async () => {
  const { launch, task, calls, streams } = fixture({ interruptAfterCreate: true });
  const params = {
    id: "board-1",
    workspaceId: "workspace-1",
    streamName: "Recovery",
    provider: "codex",
    launchRequestId: "mcp-start-1",
    clientUserMessageId: "mcp:mcp-start-1",
    followUpMode: "queue",
  };

  await assert.rejects(() => launch.start(params), /interrupted after task creation/u);
  assert.equal(task.status, "starting");
  assert.equal(streams.size, 1);
  assert.equal(calls.filter(([kind]) => kind === "command").length, 1);

  await assert.rejects(
    () => launch.start(params),
    /effects are not available for admission/u,
  );
  assert.equal(task.status, "starting");
  assert.equal(streams.size, 1);
  assert.equal(calls.filter(([kind]) => kind === "create-stream").length, 1);
  assert.equal(calls.filter(([, type]) => type === "task.create").length, 1);
  assert.equal(calls.filter(([kind]) => kind === "send").length, 0);
});

test("TaskBoardLaunchService compensates a failed planned Stream before any Task is created", async () => {
  const { task, calls } = fixture();
  const broken = new TaskBoardLaunchService({
    taskBoard: {
      task: () => task,
      prepareStart: ({ workspaceId, streamId, streamName, requestId }) => {
        Object.assign(task, {
          status: "starting", workspaceId, streamId, startStreamName: streamName,
          startRequestId: requestId, startEffectState: "prepared",
          revision: Number(task.revision ?? 0) + 1,
        });
        return { ...task };
      },
      admitPreparedStart: ({ attemptId, expectedRevision }) => {
        assert.equal(task.revision, expectedRevision);
        Object.assign(task, {
          startEffectState: "admitted", startEffectOwnerId: attemptId, revision: task.revision + 1,
        });
        return { ...task };
      },
      cancelPreparedStart: ({ attemptId, expectedRevision }) => {
        assert.equal(task.startEffectOwnerId, attemptId);
        assert.equal(task.revision, expectedRevision);
        Object.assign(task, {
          status: "open", streamId: null, startStreamName: null, startRequestId: null,
          startEffectState: null, startEffectOwnerId: null, revision: task.revision + 1,
        });
        return { ...task };
      },
      markStarted: () => { throw new Error("must not mark a failed launch as started"); },
    },
    workspaceCatalog: {
      workspace: (id) => id === "workspace-1" ? { id, name: "Agent HUB" } : null,
      stream: () => null,
      activeThread: () => null,
      createStream: () => { throw new Error("cannot persist planned Stream"); },
    },
    dispatchCommand: async () => { throw new Error("must not create a Task without a Stream"); },
    sendMessage: async () => { throw new Error("must not send without a Task"); },
  });

  await assert.rejects(() => broken.start({
    id: "board-1",
    workspaceId: "workspace-1",
    streamName: "Recovery",
    launchRequestId: "mcp-start-2",
  }), /cannot persist planned Stream/u);
  assert.equal(task.status, "open");
  assert.equal(task.streamId, null);
  assert.equal(calls.filter(([kind]) => kind === "command").length, 0);
});

test("TaskBoardLaunchService commits reassignment before a safe existing launch", async () => {
  const { launch, task, calls, streams } = fixture({ started: true });
  streams.set("stream-new", { id: "stream-new", workspaceId: "workspace-1", name: "New" });

  const result = await launch.start({
    id: "board-1",
    workspaceId: "workspace-1",
    streamId: "stream-new",
    reassign: true,
    message: "Пришли результат в Release Manager.",
    launchRequestId: "reassign-1",
  });

  assert.deepEqual(calls[0], [
    "assign", "reassign-1", "stream-new", "stream-old",
  ]);
  assert.equal(calls.find(([kind]) => kind === "send")[1].text, "Пришли результат в Release Manager.");
  assert.equal(task.streamId, "stream-new");
  assert.equal(result.task.streamId, "stream-new");
});

test("TaskBoardLaunchService transfers the card without a launch while the old executor is busy", async () => {
  for (const busy of [
    { activeRuns: [{ streamId: "stream-old" }] },
    { deferredInputs: [{ provider: "codex", threadId: "thread-old" }] },
  ]) {
    const { launch, calls, streams } = fixture({ started: true, ...busy });
    streams.set("stream-new", { id: "stream-new", workspaceId: "workspace-1", name: "New" });
    const result = await launch.start({
      id: "board-1", workspaceId: "workspace-1", streamId: "stream-new", reassign: true,
      launchRequestId: "reassign-busy",
    });
    assert.equal(result.task.streamId, "stream-new");
    assert.equal(result.assignment.launchStatus, "separate-start");
    assert.deepEqual(calls.map(([kind]) => kind), ["assign"]);
  }
});

test("Explicit reassignment text for a busy old Thread uses a context reference without selecting or launching", async () => {
  const { launch, calls, streams, threads } = fixture({ started: true, activeRuns: [{ provider: "codex", threadId: "thread-old" }] });
  streams.set("stream-new", { id: "stream-new", workspaceId: "workspace-1", name: "New" });
  threads.set("stream-new", { streamId: "stream-new", provider: "codex", threadId: "thread-new" });
  const result = await launch.start({
    id: "board-1", workspaceId: "workspace-1", streamId: "stream-new", reassign: true,
    launchRequestId: "busy-notify", message: "Please wait until handoff.",
  });
  assert.deepEqual(calls.map(([kind]) => kind), ["assign", "send"]);
  assert.equal(calls[1][1].text, "Please wait until handoff.");
  assert.deepEqual(calls[1][1].taskReferences, [{ taskId: "board-1", intent: "context" }]);
  assert.equal(result.assignment.launchStatus, "separate-start");
});

test("TaskBoardLaunchService applies only explicit settings to a new Stream", async () => {
  const { launch, calls } = fixture();
  await launch.start({
    id: "board-1",
    workspaceId: "workspace-1",
    streamName: "S2",
    provider: "codex",
    settings: { provider: "codex", model: "gpt-5.6", reasoning: "high" },
    launchRequestId: "new-stream-settings",
  });

  assert.deepEqual(calls.find(([kind]) => kind === "create-stream")[2], {
    provider: "codex", model: "gpt-5.6", reasoning: "high",
  });
});

test("TaskBoardLaunchService creates a distinct target for new-Stream reassignment", async () => {
  const { launch, task, calls } = fixture({ started: true });
  await launch.start({
    id: "board-1",
    workspaceId: "workspace-1",
    streamName: "S2",
    provider: "codex",
    reassign: true,
    launchRequestId: "reassign-new-stream",
  });

  const createdStreamId = calls.find(([kind]) => kind === "create-stream")[1];
  assert.notEqual(createdStreamId, "stream-old");
  assert.equal(task.streamId, createdStreamId);
});
