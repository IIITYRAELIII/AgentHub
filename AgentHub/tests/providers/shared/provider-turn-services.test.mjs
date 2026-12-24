import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  CODEX_TURN_START_UNCONFIRMED,
  CodexTurnService,
  unsupportedProviderSteer,
} from "../../../src/providers/provider-turn-services.mjs";
import { ManagedRunLifecycleService } from "../../../src/application/managed-run-lifecycle-service.mjs";
import { StreamContextMaintenanceService } from "../../../src/application/stream-context-maintenance-service.mjs";
import { StreamMaintenanceRegistry } from "../../../src/application/stream-maintenance-registry.mjs";
import { TaskRunRegistry, createManagedTaskRun } from "../../../src/domain/task-runs.mjs";
import { TaskProgressController } from "../../../src/interfaces/telegram/task-progress-controller.mjs";
import { createCodexLaunchDirectoryResolver } from "../../../src/application/codex-launch-directory.mjs";
import { messageWithTaskReferences } from "../../../src/domain/task-board-task.mjs";
import { CommandTraceService } from "../../../src/application/command-trace-service.mjs";
import { CommandTraceWorkerStore } from "../../../src/infrastructure/persistence/command-trace-worker-store.mjs";
import { CodexAppServerTransport } from "../../../src/providers/codex/codex-app-server-transport.mjs";

function codexTurnService(overrides = {}) {
  const noop = async () => {};
  return new CodexTurnService({
    sendRpc: async () => ({ turn: { id: "turn-1" } }),
    sandboxMode: () => "workspace-write",
    compactionRecycle: () => null,
    resolvedSkillNames: async () => [],
    reindexRun: () => {},
    saveState: noop,
    startTyping: () => {},
    scheduleObservedRun: () => {},
    finishProgress: noop,
    completeRun: noop,
    readThread: async () => ({
      thread: {
        turns: [{ id: "turn-1", status: "inProgress", items: [{ type: "userMessage" }] }],
      },
    }),
    developerInstructions: async () => null,
    speechButtons: new Map(),
    temporaryFiles: new Map(),
    turnTokenUsage: new Map(),
    turnMaterializationTimeoutMs: 1,
    turnMaterializationPollMs: 1,
    sleep: noop,
    ...overrides,
  });
}

test("default Codex RPC latency reports count delayed replies once and keep dispatch in the timeline", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-codex-rpc-percentiles-"));
  const store = new CommandTraceWorkerStore({ databaseFile: path.join(directory, "trace.sqlite") });
  const trace = new CommandTraceService({ store });
  const child = Object.assign(new EventEmitter(), {
    pid: 123, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
  });
  const requests = createInterface({ input: child.stdin });
  const transport = new CodexAppServerTransport({
    createInterfaceImpl: createInterface,
    spawnProcess: async () => child,
  });
  t.after(async () => {
    requests.close();
    await transport.stop();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await store.initialize();
  await transport.start();
  const service = codexTurnService({ sendRpc: transport.request.bind(transport), commandTrace: trace });
  const nextRequest = requests[Symbol.asyncIterator]();
  const stages = ["codex-rpc-transport", "provider-rpc"];
  const holdMs = 60;
  for (const index of [1, 2, 3]) {
    const commandId = `command-${index}`;
    const run = createManagedTaskRun({
      provider: "codex", threadId: `thread-${index}`, clientUserMessageId: commandId, projectRoot: directory,
      modelId: "gpt-5.6-codex", collaborationMode: "default", reasoningId: "high",
    });
    const launch = service.launch(run, "Synthetic input");
    const { value } = await nextRequest.next();
    const request = JSON.parse(value);
    await delay(holdMs);
    child.stdout.write(JSON.stringify({ id: request.id, result: { turn: { id: "turn-1" } } }) + "\n");
    await launch;
    assert.equal(run.turnId, "turn-1");
    const timeline = await trace.readCommandTimeline(commandId);
    for (const stage of stages) {
      assert.deepEqual(timeline.filter(row => row.stage === stage).map(row => row.outcome), ["started", "succeeded"]);
    }
  }
  for (const stage of stages) {
    const [summary] = await trace.readStagePercentiles({ stage });
    const [completed] = await trace.readStagePercentiles({ stage, outcome: "succeeded" });
    assert.equal(summary.sampleCount, 3);
    assert.ok(summary.minMs >= holdMs - 10);
    assert.deepEqual(summary, completed);
    const [started] = await trace.readStagePercentiles({ stage, outcome: "started" });
    assert.equal(started.sampleCount, 3);
  }
});

for (const mode of ["workspace-write", "danger-full-access"]) test(`Codex preserves ${mode} with a separate Task checkout on start and resume`, async () => {
  const cwd = "D:/configured";
  const taskEditDirectory = "D:/task-checkout";
  const projectRoot = "D:/existing-root";
  const calls = [];
  const traces = [];
  const service = codexTurnService({
    sandboxMode: () => mode,
    resolveLaunchDirectory: async () => ({ cwd, taskEditDirectory }),
    commandTrace: { recordBestEffort: trace => traces.push(trace) },
    sendRpc: async (method, params, options) => {
      calls.push({ method, params });
      options.observeTiming({
        method, requestId: calls.length, generation: 1, durationMs: 1,
        disposition: calls.length === 1 ? "rejected" : "succeeded",
      });
      if (calls.length === 1) throw new Error("thread not found: retained-codex");
      if (method === "thread/resume") {
        assert.equal(run.providerStart.connection?.state, "resuming");
        return { thread: { id: params.threadId } };
      }
      assert.equal(run.providerStart.connection, null);
      return { turn: { id: "turn-1" } };
    },
  });
  const run = createManagedTaskRun({ provider: "codex", threadId: "retained-codex", clientUserMessageId: "original-command",
    projectRoot, modelId: "gpt-5.6-codex", collaborationMode: "default", reasoningId: "high" });
  await service.launch(run, "Edit the Task");
  assert.deepEqual(calls.map(({ method, params }) => [method, params.threadId, params.cwd]), [
    ["turn/start", "retained-codex", cwd],
    ["thread/resume", "retained-codex", cwd],
    ["turn/start", "retained-codex", cwd],
  ]);
  const policy = mode === "workspace-write"
    ? { type: "workspaceWrite", networkAccess: false, writableRoots: [projectRoot, cwd, taskEditDirectory] }
    : { type: "dangerFullAccess" };
  assert.deepEqual(calls[0].params.sandboxPolicy, policy);
  assert.deepEqual(calls[2].params.sandboxPolicy, policy);
  assert.equal(calls[1].params.sandbox, mode);
  assert.equal(calls[0].params.clientUserMessageId, "original-command");
  assert.equal(calls[2].params.clientUserMessageId, "original-command");
  assert.ok(calls[0].params.additionalContext["agent-hub"].value.includes(taskEditDirectory));
  assert.equal(run.projectRoot, projectRoot);
  assert.deepEqual(traces.filter(trace => trace.stage === "codex-rpc-transport")
    .map(trace => [trace.commandId, trace.metadata.method, trace.outcome]), [
    ["original-command", "turn/start", "failed"],
    ["original-command", "thread/resume", "succeeded"],
    ["original-command", "turn/start", "succeeded"],
  ]);
});

test("Codex can answer an independent request while the Task checkout is missing", async () => {
  const cwd = "D:/configured";
  let start;
  const service = codexTurnService({
    resolveLaunchDirectory: async () => ({ cwd, workspaceWriteRoot: cwd, taskEditDirectoryUnavailable: true }),
    sendRpc: async (method, params) => {
      assert.equal(method, "turn/start");
      start = params;
      return { turn: { id: "turn-1" } };
    },
  });
  const run = createManagedTaskRun({ provider: "codex", threadId: "retained-codex",
    projectRoot: "D:/missing-checkout", modelId: "gpt-5.6-codex", collaborationMode: "default", reasoningId: "high" });
  await service.launch(run, "Explain the result");
  assert.equal(start.cwd, cwd);
  assert.deepEqual(start.sandboxPolicy.writableRoots, [cwd]);
  assert.match(start.additionalContext["agent-hub"].value, /Defer its file edits and Git operations/u);
});

test("Codex defers unprepared Task edits only when the Workspace requires the release workflow", async () => {
  const projectRoot = process.cwd();
  const task = { id: "task-1", workspaceId: "workspace-1", streamId: "stream-1", status: "started" };
  const edit = "Edit project files";
  const startTask = messageWithTaskReferences(edit, [{ taskId: task.id, intent: "start" }]);
  const binding = { provider: "codex", threadId: "codex-thread", streamId: task.streamId, projectRoot };

  for (const enabled of [false, true]) {
    let start;
    let claim;
    const resolveLaunchDirectory = createCodexLaunchDirectoryResolver({
      workspaceCatalog: {
        thread: () => binding,
        stream: () => ({ id: task.streamId, workspaceId: task.workspaceId }),
        workspace: () => ({ id: task.workspaceId, settings: { releaseWorkflowEnabled: enabled } }),
      },
      taskBoard: {
        task: id => id === task.id ? task : null,
        latestTaskClaimForThread: () => claim,
      },
      taskGitWorkspaces: { worktreeTaskScope: () => null },
    });
    const service = codexTurnService({
      resolveLaunchDirectory,
      developerInstructions: async () => "Keep the normal project access rules.",
      sendRpc: async (method, params) => {
        assert.equal(method, "turn/start");
        start = params;
        return { turn: { id: "turn-1" } };
      },
    });

    for (const rawPrompt of [edit, startTask]) {
      claim = rawPrompt === edit ? task : null;
      const run = createManagedTaskRun({ ...binding, rawPrompt, modelId: "gpt-5.6-codex",
        collaborationMode: "default", reasoningId: "high" });
      await service.launch(run, rawPrompt);
      assert.equal(start.threadId, binding.threadId);
      assert.deepEqual(start.sandboxPolicy.writableRoots, [projectRoot]);
      const context = start.additionalContext["agent-hub"].value;
      assert.match(context, /Keep the normal project access rules/u);
      assert.equal(context.includes("Defer its file edits and Git operations"), enabled, rawPrompt);
    }
  }
});

test("active-writer launch refusals release real progress/admission without starting context maintenance", async () => {
  const noop = async () => {};
  const registry = new StreamMaintenanceRegistry();
  const taskRuns = new TaskRunRegistry();
  let compactions = 0;
  const maintenance = new StreamContextMaintenanceService({
    registry, provider: {
      start: async () => { compactions += 1; throw new Error("already has an active writer"); },
      rotate: noop, rotateCompacted: noop, waitForTurnIdle: async () => true,
      compactions: { get: () => null, isRunning: () => false },
    },
    latestContextUsage: () => ({ usedTokens: 95, modelContextWindow: 100 }),
    autoCompactEnabled: () => true, autoCompactThreshold: () => 75,
    deferredInputs: { values: () => [] }, logger: { error: noop },
  });
  const lifecycle = new ManagedRunLifecycleService({
    taskRuns, currentTarget: noop, findProject: noop, codexSettings: noop,
    currentPreferences: noop, normalizeCodexModel: noop, modelLabel: noop,
    persistTaskDiff: noop, syncRun: noop, invalidateCatalog: noop, saveState: noop,
    scheduleProgressStart: noop, clearSelectedDiff: noop, clearApprovals: noop,
    pauseObservation: noop, pauseClaude: noop, stopTyping: noop,
    prepareAdmission: noop, revokeAdmission: noop,
    beforeCompletion: run => maintenance.reserveAfterTurn(run),
    completionAborted: run => maintenance.cancelAfterTurn(run),
    afterCompletion: run => maintenance.maintainAfterTurn(run),
  });
  const progress = new TaskProgressController({});
  const input = "Preserved synthetic input";
  const attempts = [];
  const launch = codexTurnService({
    sendRpc: async (method, params) => {
      attempts.push({ method, params });
      throw Object.assign(new Error("thread thread-old already has an active writer"), { code: -32600 });
    },
    finishProgress: (run, stage) => progress.finish(run, stage),
    completeRun: run => lifecycle.complete(run),
  });
  for (let index = 0; index < 3; index += 1) {
    const run = createManagedTaskRun({ provider: "codex", streamId: "same-stream", threadId: "thread-old",
      projectRoot: "D:/Work", clientUserMessageId: "same-original-input", collaborationMode: "default",
      modelId: "gpt-5.6-codex", reasoningId: "high" });
    taskRuns.add(run);
    await assert.rejects(launch.launch(run, input), /already has an active writer/u);
    assert.equal(run.turnId, null);
    assert.equal(taskRuns.size, 0);
    assert.equal(registry.activeCount(), 0);
  }
  assert.equal(compactions, 0);
  assert.equal(attempts.length, 3);
  assert.ok(attempts.every(({ method, params }) => method === "turn/start"
    && params.threadId === "thread-old" && params.clientUserMessageId === "same-original-input"
    && params.input.some(item => item.type === "text" && item.text === input)));
});

test("pending naming failure is a pre-provider rejection, preserving the exact run and message", async () => {
  const failure = new Error("native name unconfirmed");
  failure.code = "HUB_THREAD_NAMING_PENDING";
  let effects = 0;
  let completed = 0;
  const service = codexTurnService({
    ensureThreadNamed: async (reference) => {
      assert.deepEqual(reference, { provider: "codex", threadId: "exact-thread" }); throw failure;
    },
    sendRpc: async () => { effects += 1; },
    completeRun: async () => { completed += 1; },
  });
  const run = { threadId: "exact-thread", clientUserMessageId: "original-message", collaborationMode: "default" };
  await assert.rejects(service.launch(run, '{"kind":"interstream"}'), (error) => error === failure);
  assert.equal(effects, 0);
  assert.equal(completed, 1);
  assert.equal(run.threadId, "exact-thread");
  assert.equal(run.clientUserMessageId, "original-message");
  assert.equal(run.turnId, undefined);
});

test("Codex turn service steers one exact active turn", async () => {
  const calls = [];
  const service = codexTurnService({
    sendRpc: async (method, params) => {
      calls.push({ method, params });
      if (method === "thread/read") return { thread: { turns: [{ id: "turn-1", status: "inProgress" }] } };
      return { turnId: params.expectedTurnId };
    },
  });
  assert.deepEqual(await service.steer({ run: {}, target: { threadId: "thread-1" }, input: "More" }), { turnId: "turn-1" });
  assert.equal(calls.at(-1).method, "turn/steer");
  assert.throws(() => unsupportedProviderSteer(), { code: "ERR_PROVIDER_STEER_UNSUPPORTED", deliveryOutcome: "rejected" });
});

test("Codex turn service refreshes a rejected registered turn before steering", async () => {
  const run = { turnId: "turn-old", clientUserMessageId: "message-root" };
  const reindexed = [];
  const steerRequests = [];
  let saves = 0;
  const service = codexTurnService({
    readThread: async () => ({
      thread: { turns: [{ id: "turn-current", status: "inProgress" }] },
    }),
    sendRpc: async (method, params) => {
      assert.equal(method, "turn/steer");
      steerRequests.push(params.expectedTurnId);
      if (params.expectedTurnId === "turn-old") {
        throw new Error("expected active turn id 'turn-old' but found 'turn-current'");
      }
      return { turnId: params.expectedTurnId };
    },
    reindexRun: (value, previous) => reindexed.push({ value, previous }),
    saveState: async () => { saves += 1; },
  });

  const result = await service.steer({
    run,
    target: { threadId: "thread-1" },
    input: "Use the current turn",
    clientUserMessageId: "message-current",
  });

  assert.deepEqual(result, { turnId: "turn-current" });
  assert.deepEqual(steerRequests, ["turn-old", "turn-current"]);
  assert.equal(run.turnId, "turn-current");
  assert.deepEqual(reindexed, [{ value: run, previous: { turnId: "turn-old" } }]);
  assert.equal(saves, 1);
});

test("Codex turn service steers a registered managed turn despite a stale Thread projection", async () => {
  const calls = [];
  const service = codexTurnService({
    readThread: async () => {
      calls.push("thread/read");
      return { thread: { turns: [{ id: "turn-managed", status: "completed" }] } };
    },
    sendRpc: async (method, params) => {
      calls.push(method);
      assert.equal(params.expectedTurnId, "turn-managed");
      return { turnId: params.expectedTurnId };
    },
  });

  const result = await service.steer({
    run: {
      turnId: "turn-managed",
      status: "running",
      clientUserMessageId: "message-root",
    },
    target: { threadId: "thread-1" },
    input: "Добавить в текущий ход",
    clientUserMessageId: "message-managed",
  });

  assert.deepEqual(result, { turnId: "turn-managed" });
  assert.deepEqual(calls, ["turn/steer"]);
});



test("Codex turn service steers a live user turn containing marker-shaped text", async () => {
  let steerCalls = 0;
  const service = codexTurnService({
    readThread: async () => ({
      thread: {
        turns: [{
          id: "probe-turn",
          status: "inProgress",
          items: [{
            type: "userMessage",
            content: [{
              type: "input_text",
              text: "Ответь строго: AGENT_HUB_CONTEXT_PROBE_OK_V1",
            }],
          }],
        }],
      },
    }),
    sendRpc: async () => {
      steerCalls += 1;
      return { turnId: "probe-turn" };
    },
  });

  const result = await service.steer({
      run: { turnId: "probe-turn" },
      target: { threadId: "thread-1" },
      input: "Обычное пользовательское сообщение",
      clientUserMessageId: "message-user",
    });
  assert.deepEqual(result, { turnId: "probe-turn" });
  assert.equal(steerCalls, 1);
});

test("Codex turn service steers the registered user turn while another turn is active", async () => {
  const steerRequests = [];
  const service = codexTurnService({
    readThread: async () => ({
      thread: {
        turns: [{
          id: "user-turn",
          status: "inProgress",
          items: [{ type: "userMessage" }],
        }, {
          id: "probe-turn",
          status: "inProgress",
          items: [{ type: "userMessage" }],
        }],
      },
    }),
    sendRpc: async (method, params) => {
      assert.equal(method, "turn/steer");
      steerRequests.push(params);
      return { turnId: params.expectedTurnId };
    },
  });

  const result = await service.steer({
    run: { turnId: "user-turn" },
    target: { threadId: "thread-1" },
    input: "Добавить в текущий ход",
    clientUserMessageId: "message-user",
  });

  assert.deepEqual(result, { turnId: "user-turn" });
  assert.equal(steerRequests.length, 1);
  assert.equal(steerRequests[0].expectedTurnId, "user-turn");
});

test("Codex turn service prefers the registered run while another user turn is transitioning", async () => {
  const steerRequests = [];
  const service = codexTurnService({
    readThread: async () => ({
      thread: {
        turns: [{
          id: "registered-turn",
          status: "inProgress",
          items: [{ type: "userMessage" }],
        }, {
          id: "transitioning-turn",
          status: "inProgress",
          items: [{ type: "userMessage" }],
        }],
      },
    }),
    sendRpc: async (method, params) => {
      assert.equal(method, "turn/steer");
      steerRequests.push(params);
      return { turnId: params.expectedTurnId };
    },
  });

  const result = await service.steer({
    run: { turnId: "registered-turn" },
    target: { threadId: "thread-1" },
    input: "Добавить в зарегистрированный ход",
    clientUserMessageId: "message-registered",
  });

  assert.deepEqual(result, { turnId: "registered-turn" });
  assert.equal(steerRequests.length, 1);
  assert.equal(steerRequests[0].expectedTurnId, "registered-turn");
});

test("Codex turn service keeps ambiguous unregistered user turns in the queue", async () => {
  let steerCalls = 0;
  const service = codexTurnService({
    readThread: async () => ({
      thread: {
        turns: [
          { id: "user-turn-1", status: "inProgress" },
          { id: "user-turn-2", status: "inProgress" },
        ],
      },
    }),
    sendRpc: async () => {
      steerCalls += 1;
      return {};
    },
  });

  await assert.rejects(
    service.steer({
      run: {},
      target: { threadId: "thread-1" },
      input: "Не выбирать случайный ход",
      clientUserMessageId: "message-ambiguous",
    }),
    /выполняется несколько ходов/u,
  );
  assert.equal(steerCalls, 0);
});

test("Codex turn service retries one active-turn transition with the same message identity", async () => {
  const activeTurns = ["turn-first", "turn-second"];
  const steerRequests = [];
  let reads = 0;
  const service = codexTurnService({
    readThread: async () => ({
      thread: {
        turns: [{ id: activeTurns[Math.min(reads++, activeTurns.length - 1)], status: "inProgress" }],
      },
    }),
    sendRpc: async (method, params) => {
      assert.equal(method, "turn/steer");
      steerRequests.push(params);
      if (steerRequests.length === 1) {
        throw new Error("expected active turn id 'turn-first' but found 'turn-second'");
      }
      return { turnId: params.expectedTurnId };
    },
  });

  const result = await service.steer({
    run: {},
    target: { threadId: "thread-1" },
    input: "Do not duplicate me",
    clientUserMessageId: "message-stable",
  });

  assert.deepEqual(result, { turnId: "turn-second" });
  assert.deepEqual(steerRequests.map(({ expectedTurnId }) => expectedTurnId), [
    "turn-first",
    "turn-second",
  ]);
  assert.deepEqual(steerRequests.map(({ clientUserMessageId }) => clientUserMessageId), [
    "message-stable",
    "message-stable",
  ]);
});

test("Codex turn service refuses an unloaded old turn without resuming or repeating steer", async () => {
  const calls = [];
  let steerAttempts = 0;
  const service = codexTurnService({
    sendRpc: async (method, params) => {
      calls.push({ method, params });
      if (method === "turn/steer" && ++steerAttempts === 1) {
        throw new Error("thread not found: thread-1");
      }
      return method === "turn/steer" ? { turnId: params.expectedTurnId } : { thread: { id: params.threadId } };
    },
  });

  await assert.rejects(service.steer({
    run: { turnId: "turn-1" },
    target: { threadId: "thread-1" },
    input: [{ type: "text", text: "Retry without duplication" }],
    clientUserMessageId: "message-1",
  }), /thread not found: thread-1/);

  assert.deepEqual(calls.map((call) => call.method), ["turn/steer"]);
  assert.deepEqual(calls[0].params, {
    threadId: "thread-1",
    expectedTurnId: "turn-1",
    input: [{ type: "text", text: "Retry without duplication" }],
    clientUserMessageId: "message-1",
  });
});

test("Codex turn service persists the exact receipt before background materialization", async () => {
  const scheduled = [];
  const turnTokenUsage = new Map();
  const service = codexTurnService({
    scheduleObservedRun: (run) => scheduled.push(run.turnId),
    turnTokenUsage,
    developerInstructions: async () => "<workspace_instructions>Work carefully</workspace_instructions>",
    resolvedSkillNames: async () => ["openai-docs"],
  });
  const run = {
    threadId: "thread-1",
    projectRoot: "D:\\Work",
    modelId: "gpt-5.6-codex",
    reasoningId: "medium",
    collaborationMode: "default",
  };

  await service.launch(run, [
    { type: "text", text: "Queued user message" },
    { type: "localImage", path: "screen.png" },
    { type: "localFile", path: "notes.txt" },
  ]);

  assert.equal(run.turnId, "turn-1");
  assert.equal(run.providerStart.state, "accepted-awaiting-first-event");
  assert.deepEqual(scheduled, ["turn-1"]);
  assert.deepEqual(
    turnTokenUsage.get("turn-1").contextBreakdown.categories.map((entry) => [entry.id, entry.count]),
    [["workspace", 0], ["messages", 1], ["images", 1], ["files", 1], ["skills", 1]],
  );
});

test("Codex turn service transfers the selected Astra model to App Server", async () => {
  const calls = [];
  const service = codexTurnService({
    sendRpc: async (method, params) => {
      calls.push({ method, params });
      return { turn: { id: "turn-astra" } };
    },
  });
  const run = {
    threadId: "thread-astra",
    projectRoot: "D:\\Work",
    modelId: "gpt-6-astra",
    reasoningId: "high",
    collaborationMode: "default",
  };

  await service.launch(run, "Use Astra");

  const request = calls.find(({ method }) => method === "turn/start");
  assert.equal(request.params.model, "gpt-6-astra");
  assert.equal(request.params.collaborationMode.settings.model, "gpt-6-astra");
});

test("Codex turn service does not wait for Thread projection before returning the accepted run", async () => {
  let finishRead;
  const readPending = new Promise((resolve) => { finishRead = resolve; });
  const scheduled = [];
  const service = codexTurnService({
    readThread: () => readPending,
    scheduleObservedRun: (run) => scheduled.push(run.turnId),
  });
  const run = {
    threadId: "thread-1",
    projectRoot: "D:\\Work",
    modelId: "gpt-5.6-codex",
    reasoningId: "medium",
    collaborationMode: "default",
  };

  await service.launch(run, "Start immediately");

  assert.equal(run.providerStart.state, "accepted-awaiting-first-event");
  assert.deepEqual(scheduled, ["turn-1"]);
  finishRead({
    thread: { turns: [{ id: "turn-1", items: [{ type: "userMessage" }] }] },
  });
});

test("a provider event observed before the RPC response never regresses to awaiting", async () => {
  const run = {
    threadId: "thread-1",
    projectRoot: "D:\\Work",
    modelId: "gpt-5.6-codex",
    reasoningId: "medium",
    collaborationMode: "default",
  };
  const service = codexTurnService({
    sendRpc: async () => {
      run.turnId = "turn-1";
      run.providerStart = {
        ...run.providerStart,
        state: "observed",
        turnId: "turn-1",
        acceptedAt: "2026-08-15T00:00:00.000Z",
        firstEventAt: "2026-08-15T00:00:01.000Z",
        firstEventMethod: "item/started",
      };
      return { turn: { id: "turn-1" } };
    },
  });

  await service.launch(run, "Already producing events");

  assert.equal(run.providerStart.state, "observed");
  assert.equal(run.providerStart.firstEventMethod, "item/started");
});

test("an exact provider event prevents retry when the RPC response is lost", async () => {
  const completed = [];
  const scheduled = [];
  const run = {
    id: "run-1",
    threadId: "thread-1",
    projectRoot: "D:\\Work",
    modelId: "gpt-5.6-codex",
    reasoningId: "medium",
    collaborationMode: "default",
    status: "running",
    displayRequested: true,
  };
  const service = codexTurnService({
    sendRpc: async () => {
      run.turnId = "turn-1";
      run.providerStart = {
        state: "observed",
        turnId: "turn-1",
        acceptedAt: "2026-08-15T00:00:00.000Z",
        firstEventAt: "2026-08-15T00:00:01.000Z",
        firstEventMethod: "item/started",
      };
      throw Object.assign(new Error("response channel closed after turn/started"), {
        code: "ECONNRESET",
        deliveryOutcome: "unknown",
        uncertain: true,
      });
    },
    completeRun: async (value) => completed.push(value.id),
    scheduleObservedRun: (value) => scheduled.push(value.turnId),
  });

  await service.launch(run, "Already accepted");

  assert.deepEqual(completed, []);
  assert.deepEqual(scheduled, ["turn-1"]);
  assert.equal(run.status, "running");
});

test("an ambiguous turn start adopts only the exact client message receipt", async () => {
  const completed = [];
  const scheduled = [];
  const run = {
    id: "run-1",
    threadId: "thread-1",
    clientUserMessageId: "message-1",
    projectRoot: "D:\\Work",
    modelId: "gpt-5.6-codex",
    reasoningId: "medium",
    collaborationMode: "default",
    status: "running",
  };
  const service = codexTurnService({
    sendRpc: async () => {
      throw Object.assign(new Error("response channel closed"), {
        deliveryOutcome: "unknown",
        uncertain: true,
      });
    },
    readThread: async () => ({
      thread: {
        turns: [
          { id: "old-turn", items: [{ type: "userMessage", clientId: "old-message" }] },
          { id: "turn-1", items: [{ type: "userMessage", clientId: "message-1" }] },
        ],
      },
    }),
    completeRun: async (value) => completed.push(value.id),
    scheduleObservedRun: (value) => scheduled.push(value.turnId),
  });

  await service.launch(run, "Ambiguous but accepted");

  assert.equal(run.turnId, "turn-1");
  assert.equal(run.providerStart.state, "accepted-awaiting-first-event");
  assert.deepEqual(completed, []);
  assert.deepEqual(scheduled, ["turn-1"]);
});

test("Codex turn service finds a persisted turn only by the exact client message id", async () => {
  const service = codexTurnService({
    readThread: async () => ({
      thread: {
        turns: [
          { id: "turn-same-text", items: [{ type: "userMessage", clientId: "other-message" }] },
          { id: "turn-exact", items: [{ type: "userMessage", clientId: "message-exact" }] },
        ],
      },
    }),
  });

  assert.deepEqual(
    await service.findByClientMessage({ threadId: "thread-1" }, "message-exact"),
    { id: "turn-exact", items: [{ type: "userMessage", clientId: "message-exact" }] },
  );
  assert.equal(
    await service.findByClientMessage({ threadId: "thread-1" }, "missing-message"),
    null,
  );
});

test("an unconfirmed turn start is never retried automatically", async () => {
  const completed = [];
  const run = {
    id: "run-1",
    threadId: "thread-1",
    clientUserMessageId: "message-1",
    projectRoot: "D:\\Work",
    modelId: "gpt-5.6-codex",
    reasoningId: "medium",
    collaborationMode: "default",
    status: "running",
  };
  const service = codexTurnService({
    sendRpc: async () => {
      throw Object.assign(new Error("response channel closed"), {
        deliveryOutcome: "unknown",
        uncertain: true,
      });
    },
    readThread: async () => ({
      thread: { turns: [{ id: "old-turn", items: [{ type: "userMessage", clientId: "old-message" }] }] },
    }),
    completeRun: async (value) => completed.push(value.id),
  });

  await assert.rejects(
    service.launch(run, "Do not duplicate"),
    (error) => error.code === CODEX_TURN_START_UNCONFIRMED,
  );
  assert.deepEqual(completed, ["run-1"]);
  assert.equal(run.providerStart.state, "unconfirmed");
});

test("a terminal provider event cannot be resurrected by a late RPC response", async () => {
  const reindexed = [];
  const scheduled = [];
  const run = {
    id: "run-1",
    threadId: "thread-1",
    clientUserMessageId: "message-1",
    projectRoot: "D:\\Work",
    modelId: "gpt-5.6-codex",
    reasoningId: "medium",
    collaborationMode: "default",
    status: "running",
  };
  const service = codexTurnService({
    sendRpc: async () => {
      run.status = "completed";
      run.admissionReleased = true;
      return { turn: { id: "turn-1" } };
    },
    reindexRun: (value) => reindexed.push(value.id),
    scheduleObservedRun: (value) => scheduled.push(value.turnId),
  });

  await service.launch(run, "Already completed");

  assert.deepEqual(reindexed, []);
  assert.deepEqual(scheduled, []);
  assert.equal(run.turnId, undefined);
});

test("Codex turn service updates application instructions without changing user input or mode", async () => {
  const starts = [];
  const resolved = [];
  let instructions = "Workspace rules";
  const service = codexTurnService({
    developerInstructions: async (target) => (resolved.push(target), instructions),
    sendRpc: async (method, params) => {
      if (method === "turn/start") starts.push(params);
      return { turn: { id: `turn-${starts.length}` } };
    },
    readThread: async () => ({
      thread: {
        turns: [{ id: `turn-${starts.length}`, status: "inProgress", items: [{ type: "userMessage" }] }],
      },
    }),
  });
  const run = {
    threadId: "thread-1",
    streamId: "stream-1",
    projectRoot: "D:\\Work",
    modelId: "gpt-5.6-codex",
    reasoningId: "medium",
    collaborationMode: "default",
  };

  await service.launch(run, "First");
  instructions = "Updated rules";
  await service.launch(run, "Second");

  assert.deepEqual(starts.map((call) => (
    call.additionalContext["agent-hub"].value.split("\n\n").slice(1).join("\n\n")
  )), ["Workspace rules", "Updated rules"]);
  assert.deepEqual(starts.map((call) => call.additionalContext["agent-hub"].kind), ["application", "application"]);
  assert.deepEqual(starts.map((call) => call.collaborationMode.settings.developer_instructions), [null, null]);
  assert.deepEqual(starts.map((call) => call.input), [
    [{ type: "text", text: "First" }], [{ type: "text", text: "Second" }],
  ]);
  assert.deepEqual(resolved, [
    { provider: "codex", threadId: "thread-1", streamId: "stream-1" },
    { provider: "codex", threadId: "thread-1", streamId: "stream-1" },
  ]);
});

test("Codex turn service never rejects or repeats an acknowledged turn with a delayed Thread projection", async () => {
  const completed = [];
  const scheduled = [];
  const service = codexTurnService({
    readThread: async () => ({
      thread: {
        turns: [
          { id: "turn-1", status: "inProgress", items: [] },
          { id: "probe-turn", status: "inProgress", items: [{ type: "userMessage" }] },
        ],
      },
    }),
    completeRun: async (run) => completed.push(run.id),
    scheduleObservedRun: (run) => scheduled.push(run.turnId),
  });
  const run = {
    id: "run-1",
    threadId: "thread-1",
    projectRoot: "D:\\Work",
    modelId: "gpt-5.6-codex",
    reasoningId: "medium",
    collaborationMode: "default",
  };

  await service.launch(run, "Message that must remain queued");

  assert.equal(run.turnId, "turn-1");
  assert.equal(run.providerStart.state, "accepted-awaiting-first-event");
  assert.deepEqual(scheduled, ["turn-1"]);
  assert.deepEqual(completed, []);
});

test("a new input authentication rejection is explicit failed completion, never a resume fence", async () => {
  const events = [];
  const service = codexTurnService({
    sendRpc: async (method) => { events.push(method); throw new Error("401 Unauthorized"); },
    finishProgress: async (_run, stage) => events.push(stage),
    completeRun: async run => events.push(["complete", run.providerTerminalStatus]),
  });
  await assert.rejects(service.launch({ id: "new-auth-run", threadId: "saved-thread",
    projectRoot: "D:/fixture", modelId: "gpt-5.6-codex", collaborationMode: "default",
    reasoningId: "medium", clientUserMessageId: "new-auth-input" }, "new input"), /401 Unauthorized/);
  assert.deepEqual(events, ["turn/start", "Ошибка запуска: 401 Unauthorized", ["complete", "failed"]]);
});
