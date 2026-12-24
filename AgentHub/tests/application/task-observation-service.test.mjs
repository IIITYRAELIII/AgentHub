import assert from "node:assert/strict";
import test from "node:test";

import { TaskObservationService } from "../../src/application/task-observation-service.mjs";
import { TerminalTurnCommitService } from "../../src/application/terminal-turn-commit-service.mjs";
import { normalizedCompletion } from "../../src/application/turn-end-notifications.mjs";
import { TaskRunRegistry } from "../../src/domain/task-runs.mjs";
import {
  createInterstreamMessage,
  interstreamAuditContentHash,
} from "../../src/domain/interstream-message.mjs";

function fixture({
  snapshot = null,
  now = 1_000_000,
  savedRecord = null,
  interstreamOriginForClientMessage = () => null,
} = {}) {
  const events = [];
  let currentRun = null;
  const providers = {
    call(provider, method, ...args) {
      events.push(["provider", provider, method]);
      if (method === "shouldObserveRun") return true;
      if (method === "readRunSnapshot") return snapshot;
      if (method === "applyObservedSnapshot" || method === "applyActiveSnapshot") return undefined;
      throw new Error(`Unexpected provider method: ${method}`);
    },
    get: () => ({ name: "Codex" }),
  };
  const taskRuns = {
    add(run) { currentRun = run; events.push(["add", run]); },
    forTask(run) { return currentRun === run ? run : null; },
    reindex(run, previous) { events.push(["reindex", run, previous]); },
  };
  const completed = [];
  const service = new TaskObservationService({
    providers,
    taskRuns,
    runCoordinator: {
      completeManaged: async (run, options) => completed.push(["managed", run, options]),
      completeObserved: async (run, options) => completed.push(["observed", run, options]),
    },
    findProject: () => ({ name: "Workspace" }),
    invalidateTaskCatalog: () => events.push(["invalidate"]),
    syncTaskRun: (run, state) => events.push(["sync", run, state]),
    modelLabel: (model) => `Model ${model}`,
    reasoningLabels: { high: "High" },
    noteRunActivity: (run, value) => events.push(["activity", run, value]),
    scheduleProgressUpdate: (run) => events.push(["progress", run]),
    setProgressStage: (run, stage) => { run.progressStage = stage; },
    markProgressHeartbeat: () => true,
    progressHeartbeatState: () => "active",
    finishProgress: async (run, stage) => events.push(["finish-progress", run, stage]),
    completeRun: async (run) => { events.push(["complete", run]); currentRun = null; },
    discardContextCompactionRun: async () => false,
    savedLastTaskMessage: () => savedRecord?.text ?? "",
    savedLastTaskMessageRecord: () => savedRecord,
    interstreamOriginForClientMessage,
    externalPollIntervalMs: 10,
    managedPollIntervalMs: 20,
    now: () => now,
    logger: {
      log: (...args) => events.push(["log", ...args]),
      error: (...args) => events.push(["error", ...args]),
    },
    setTimeoutImpl: () => ({ unref() {} }),
    clearTimeoutImpl: () => {},
  });
  return { service, events, completed, taskRuns, currentRun: () => currentRun };
}

test("TaskObservationService creates an observed run without losing streamId", async () => {
  const state = fixture();
  const run = await state.service.create({
    streamId: "stream-42",
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-1",
    taskTitle: "Task",
  }, 7, {
    model: "gpt",
    reasoningEffort: "high",
    prompt: "Prompt",
    stage: "Working",
    executionOwner: "vscode",
    activityAtMs: 123,
  }, "turn-1");

  assert.equal(run.streamId, "stream-42");
  assert.equal(run.threadId, "thread-1");
  assert.equal(run.turnId, "turn-1");
  assert.equal(run.projectName, "Workspace");
  assert.equal(run.model, "Model gpt");
  assert.equal(run.reasoning, "High");
  assert.equal(state.currentRun(), run);
  assert.equal(run.gitBaseline, null);
});

test("a pending journal lookup reuses the same turn already finishing", async () => {
  const { service } = fixture();
  const registry = new TaskRunRegistry();
  service.taskRuns = registry;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  service.captureJournalProjectRoot = () => {
    entered.resolve();
    return release.promise;
  };
  const binding = {
    streamId: "stream-journal-race", provider: "codex", threadId: "thread-journal-race",
    projectRoot: "C:/managed-worktree", taskTitle: "Task",
  };
  const attempt = service.create(binding, 7, { active: true }, "turn-journal-race");
  await entered.promise;
  const existing = { ...binding, id: "exact-running-owner", turnId: "turn-journal-race", status: "running" };
  registry.add(existing);
  existing.status = "finishing";
  release.resolve("C:/registered-project");

  assert.equal(await attempt, existing);
  assert.deepEqual(registry.values(), [existing]);
});

test("TaskObservationService applies live snapshots and keeps the earliest start", async () => {
  const state = fixture();
  const run = await state.service.create({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-1",
    taskTitle: "Task",
  }, 7, { startedAt: "2026-08-04T10:00:00.000Z" }, "turn-1");

  state.service.update(run, {
    answer: "Partial",
    reasoning: "Reasoning",
    stage: "Stage",
    startedAt: "2026-08-04T09:00:00.000Z",
    userMessages: [{ text: "Question", clientUserMessageId: "message-1" }],
    activityAtMs: 500,
  });

  assert.equal(run.responseText, "Partial");
  assert.equal(run.promptPreview, "Question");
  assert.equal(run.clientUserMessageId, "message-1");
  assert.equal(run.startedAt, "2026-08-04T09:00:00.000Z");
  assert.equal(run.progressStage, "Stage");
});

test("TaskObservationService keeps accepted authority and every unproven provider occurrence", async () => {
  const state = fixture();
  const run = await state.service.create({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-1",
    taskTitle: "Task",
  }, 7, {
    userMessages: [
      {
        role: "user",
        text: "Root",
        clientUserMessageId: "accepted-root",
        origin: { streamId: "owned-stream" },
      },
      { role: "user", text: "Steer", clientUserMessageId: "accepted-steer" },
      { role: "user", text: "Root", itemId: "external-owned" },
    ],
  }, "turn-1");

  state.service.update(run, {
    userMessages: [
      {
        role: "user",
        text: "Provider tried to replace root",
        clientUserMessageId: "accepted-root",
        itemId: "provider-root",
        origin: { streamId: "provider-stream" },
      },
      { role: "user", text: "Steer", itemId: "rollout-user:0" },
    ],
  });

  assert.deepEqual(run.userMessages.map((message) => message.clientUserMessageId).filter(Boolean), [
    "accepted-root",
    "accepted-steer",
  ]);
  assert.equal(run.userMessages.some((message) => message.itemId === "rollout-user:0"), true);
  assert.equal(run.userMessages[0].text, "Root");
  assert.deepEqual(run.userMessages[0].origin, { streamId: "owned-stream" });
  assert.equal(run.userMessages[0].itemId, "provider-root");
  assert.equal(run.userMessages.some((message) => message.itemId === "external-owned"), true);
});

test("TaskObservationService applies the shared complete-snapshot occurrence contract", async () => {
  const state = fixture();
  const run = await state.service.create({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-parity",
    taskTitle: "Task",
  }, 7, {
    userMessageSnapshotAuthority: "complete",
    userMessages: [
      { role: "user", text: "Owned", clientUserMessageId: "accepted" },
      { role: "user", text: "Old external", itemId: "collision" },
    ],
  }, "turn-parity");
  const observed = {
    userMessageSnapshotAuthority: "complete",
    userMessages: [
      { role: "user", text: "Provider payload", clientUserMessageId: "accepted" },
      { role: "user", text: "External one", itemId: "collision" },
      { role: "user", text: "External two", itemId: "collision" },
    ],
  };

  state.service.update(run, observed);
  const once = structuredClone(run.userMessages);
  state.service.update(run, observed);

  assert.deepEqual(run.userMessages, once);
  assert.deepEqual(run.userMessages.map((message) => message.text), [
    "Owned",
    "External one",
    "External two",
  ]);
});

test("TaskObservationService replays source-owned incremental occurrences exactly once", async () => {
  const state = fixture();
  const run = await state.service.create({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-occurrence",
    taskTitle: "Task",
  }, 7, {}, "turn-occurrence");
  const first = {
    role: "user",
    text: "Одинаковый текст",
    sourceOccurrenceId: `codex-rollout:${"1".repeat(64)}`,
  };
  const appended = {
    ...first,
    sourceOccurrenceId: `codex-rollout:${"2".repeat(64)}`,
  };

  for (let replay = 0; replay < 3; replay += 1) {
    state.service.update(run, {
      userMessageSnapshotAuthority: "incremental",
      userMessages: [first],
    });
  }
  assert.equal(run.userMessages.length, 1);
  state.service.update(run, {
    userMessageSnapshotAuthority: "incremental",
    userMessages: [first, appended],
  });
  state.service.update(run, {
    userMessageSnapshotAuthority: "incremental",
    userMessages: [first, appended],
  });
  assert.deepEqual(run.userMessages.map((message) => message.sourceOccurrenceId), [
    first.sourceOccurrenceId,
    appended.sourceOccurrenceId,
  ]);
});

test("TaskObservationService replaces one source occurrence when exact identity is enriched", async () => {
  const state = fixture();
  const sourceOccurrenceId = `codex-app-server:${"a".repeat(64)}`;
  const run = await state.service.create({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-enrichment",
    taskTitle: "Task",
  }, 7, {
    userMessageSnapshotAuthority: "incremental",
    userMessages: [{ role: "user", text: "Provider projection", sourceOccurrenceId }],
  }, "turn-enrichment");

  state.service.update(run, {
    userMessageSnapshotAuthority: "incremental",
    userMessages: [{
      role: "user",
      text: "Accepted projection",
      sourceOccurrenceId,
      clientUserMessageId: "accepted-enrichment",
      origin: { streamId: "owning-stream" },
    }],
  });
  state.service.update(run, {
    userMessageSnapshotAuthority: "incremental",
    userMessages: [{ role: "user", text: "Provider projection", sourceOccurrenceId }],
  });

  assert.equal(run.userMessages.length, 1);
  assert.equal(run.userMessages[0].clientUserMessageId, "accepted-enrichment");
  assert.equal(run.userMessages[0].text, "Accepted projection");
  assert.deepEqual(run.userMessages[0].origin, { streamId: "owning-stream" });
});

test("audited rollout body keeps the admitted sender model through terminal history", async () => {
  const origin = {
    kind: "interstream", workspaceId: "workspace-1", workspaceName: "Workspace",
    streamId: "sender", streamName: "Sender", provider: "codex",
    sourceThreadId: "source-thread", requestId: "exact-input", model: "GPT-6.2-Sol",
  };
  const { model: _model, ...auditOrigin } = origin;
  const clientUserMessageId = "mcp:exact-input";
  const body = "Original body";
  const { service } = fixture({ interstreamOriginForClientMessage: () => ({
    origin: auditOrigin, toolName: "hub_stream_message_send", argumentsHash: "a".repeat(64),
    contentHash: interstreamAuditContentHash(body, { origin }),
  }) });
  const run = {
    id: "run-1", provider: "codex", threadId: "thread-1", turnId: "turn-1",
    projectRoot: "C:/workspace", clientUserMessageId, messageOrigin: origin,
    providerStart: { state: "observed", turnId: "turn-1", clientUserMessageId },
    rawPrompt: createInterstreamMessage({ ...origin, text: body }),
    userMessages: [{ role: "user", text: body, clientUserMessageId, origin }],
  };
  service.update(run, { prompt: body, clientUserMessageId, userMessages: [
    { role: "user", itemId: clientUserMessageId, text: body, clientUserMessageId, origin },
    { role: "user", text: "Independent native input" },
  ] });
  const completion = normalizedCompletion({ ...run, status: "completed", finalAnswer: "Answer" });
  const commits = new TerminalTurnCommitService({
    store: { get: async () => null, commit: async value => ({ terminal: value }) },
  });
  const { terminal: { payload } } = await commits.commit(completion, { run });
  assert.equal(payload.history.commandIdentityConflicted, undefined);
  assert.deepEqual(run.messageOrigin, origin);
  assert.equal(payload.history.clientUserMessageId, clientUserMessageId);
  assert.equal(payload.completion.clientUserMessageId, clientUserMessageId);
  assert.deepEqual(payload.history.userMessages, [
    { role: "user", itemId: clientUserMessageId, text: body, clientUserMessageId, origin },
    { role: "user", text: "Independent native input" },
  ]);
});

test("TaskObservationService restores exact audited orphan provenance across reconnect", async () => {
  const envelopeOrigin = {
    workspaceId: "workspace-1",
    workspaceName: "Original Workspace",
    streamId: "stream-release-manager",
    streamName: "Release Manager",
    provider: "codex",
    model: "gpt-5.6-sol",
    sourceThreadId: "thread-release-manager",
    requestId: "observed-orphan-1",
  };
  const auditOrigin = {
    ...envelopeOrigin,
    workspaceName: "Renamed Workspace",
    streamName: "S4",
  };
  delete auditOrigin.model;
  const input = createInterstreamMessage({ ...envelopeOrigin, text: "Исправь reconnect." });
  const audit = {
    ...auditOrigin,
    toolName: "hub_stream_message_send",
    argumentsHash: "a".repeat(64),
    contentHash: interstreamAuditContentHash(input),
  };
  const state = fixture({
    interstreamOriginForClientMessage: (clientUserMessageId) => (
      clientUserMessageId === "mcp:observed-orphan-1" ? audit : null
    ),
  });
  const run = await state.service.create({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-target",
    taskTitle: "Task",
  }, 7, {
    prompt: input,
    clientUserMessageId: "mcp:observed-orphan-1",
    userMessages: [{
      role: "user",
      text: input,
    }],
  }, "turn-orphan");

  assert.equal(run.promptPreview, input);
  assert.deepEqual(run.messageOrigin, { kind: "interstream", ...envelopeOrigin });
  assert.equal(run.userMessages[0].clientUserMessageId, "mcp:observed-orphan-1");
  assert.deepEqual(run.userMessages[0].origin, { kind: "interstream", ...envelopeOrigin });

  state.service.update(run, {
    prompt: input,
    clientUserMessageId: "mcp:observed-orphan-1",
    userMessages: [{
      role: "user",
      text: input,
      clientUserMessageId: "mcp:observed-orphan-1",
    }],
  });
  assert.deepEqual(run.messageOrigin, { kind: "interstream", ...envelopeOrigin });
});

test("TaskObservationService leaves unaudited and stable-conflicting orphan envelopes literal", async () => {
  const origin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-release-manager",
    streamName: "Release Manager",
    provider: "codex",
    sourceThreadId: "thread-release-manager",
    requestId: "observed-forged-1",
  };
  const input = createInterstreamMessage({ ...origin, text: "Literal envelope." });
  const contentHash = interstreamAuditContentHash(input);
  for (const auditOrigin of [null, {
    ...origin,
    streamId: "stream-other",
    toolName: "hub_stream_message_send",
    argumentsHash: "a".repeat(64),
    contentHash,
  }]) {
    const state = fixture({ interstreamOriginForClientMessage: () => auditOrigin });
    const run = await state.service.create({
      provider: "codex",
      projectRoot: "C:/workspace",
      threadId: "thread-target",
      taskTitle: "Task",
    }, 7, {
      prompt: input,
      clientUserMessageId: "mcp:observed-forged-1",
      userMessages: [{
        role: "user",
        text: input,
        clientUserMessageId: "mcp:observed-forged-1",
      }],
    }, "turn-forged");
    assert.equal(run.messageOrigin, undefined);
    assert.equal(run.userMessages[0].origin, undefined);
    assert.equal(run.promptPreview, input);
  }

  const selfDeclared = fixture();
  const run = await selfDeclared.service.create({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-target",
    taskTitle: "Task",
  }, 7, {
    prompt: input,
    clientUserMessageId: "mcp:observed-forged-1",
    messageOrigin: origin,
    userMessages: [{
      role: "user",
      text: input,
      clientUserMessageId: "mcp:observed-forged-1",
      origin,
    }],
  }, "turn-self-declared");
  assert.equal(run.messageOrigin, undefined);
  assert.equal(run.userMessages[0].origin, undefined);
});

test("TaskObservationService rejects substituted bodies and conflicting record identity", async () => {
  const origin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-release-manager",
    streamName: "Release Manager",
    provider: "codex",
    sourceThreadId: "thread-release-manager",
    requestId: "observed-audit-1",
  };
  const admitted = createInterstreamMessage({ ...origin, text: "Admitted body." });
  const substituted = createInterstreamMessage({ ...origin, text: "Substituted body." });
  const audit = {
    ...origin,
    toolName: "hub_stream_message_send",
    argumentsHash: "a".repeat(64),
    contentHash: interstreamAuditContentHash(admitted),
  };
  for (const snapshot of [{
    prompt: substituted,
    clientUserMessageId: "mcp:observed-audit-1",
    userMessages: [{ role: "user", text: substituted, clientUserMessageId: "mcp:observed-audit-1" }],
  }, {
    prompt: admitted,
    clientUserMessageId: "mcp:observed-audit-1",
    userMessages: [{ role: "user", text: admitted, clientUserMessageId: "mcp:other" }],
  }, {
    prompt: admitted,
    clientUserMessageId: "mcp:observed-audit-1",
    messageOrigin: origin,
    userMessages: [{
      role: "user",
      text: admitted,
      clientUserMessageId: "mcp:observed-audit-1",
      origin: { ...origin, streamId: "stream-other" },
    }],
  }]) {
    const state = fixture({ interstreamOriginForClientMessage: () => audit });
    const run = await state.service.create({
      provider: "codex",
      projectRoot: "C:/workspace",
      threadId: "thread-target",
      taskTitle: "Task",
    }, 7, snapshot, "turn-conflict");
    assert.equal(run.messageOrigin, undefined);
    assert.equal(run.clientUserMessageId, null);
    assert.equal(run.promptPreview, snapshot.prompt);
  }
});

test("TaskObservationService completes an explicitly displayed observed run", async () => {
  const state = fixture();
  const run = await state.service.create({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-1",
    taskTitle: "Task",
  }, 7, {}, "turn-1");
  run.displayRequested = true;

  await state.service.finish(run, {
    turnId: "turn-1",
    completed: true,
    answer: "Final",
    stage: "Done",
  });

  assert.equal(state.completed.length, 1);
  assert.equal(state.completed[0][0], "observed");
  assert.equal(state.completed[0][2].answer, "Final");
  assert.equal(state.completed[0][2].deliver, true);
});

test("TaskObservationService never reuses an older turn answer for an empty maintenance turn", async () => {
  const state = fixture({
    savedRecord: {
      turnId: "previous-turn",
      text: "Релиз завершён",
      updatedAt: "2026-08-08T14:21:46.000Z",
    },
  });
  const run = await state.service.create({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-1",
    taskTitle: "Task",
  }, 7, {}, "maintenance-turn");

  await state.service.finish(run, {
    turnId: "maintenance-turn",
    completed: true,
    answer: "",
    stage: "Done",
  });

  assert.equal(state.completed[0][2].answer, "Ход завершён без текстового ответа.");
  assert.equal(state.completed[0][2].deliver, false);
});

test("TaskObservationService retains unconfirmed Codex activity without delivering a partial answer", async () => {
  const state = fixture({ now: 10 * 60_000 });
  const run = await state.service.create({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-1",
    taskTitle: "Task",
  }, 7, {}, "turn-1");

  await state.service.finishUnknown(run, { activityAtMs: 5 * 60_000, answer: "Partial" });

  assert.match(run.progressStage, /нет новых событий 5 мин/);
  assert.equal(state.completed.length, 0);
  assert.equal(state.currentRun(), run);
  assert.equal(state.events.some(([kind]) => kind === "complete" || kind === "finish-progress"), false);
});

test("current-process UNKNOWN observation preserves identity without invoking old-run recovery", async () => {
  const state = fixture({ snapshot: { turnId: "turn-original", activityUnknown: true, status: "unknown", answer: "" } });
  const run = { provider: "codex", observer: false, executionOwner: "hub", threadId: "thread-original",
    turnId: "turn-original", clientUserMessageId: "message-original" };
  state.taskRuns.add(run);
  const recovered = [];
  state.service.runCoordinator.recoverProviderRun = async (value, options) => {
    assert.deepEqual(options, { reconcileOnly: true });
    recovered.push(value);
  };
  await state.service.poll(run);
  assert.deepEqual(recovered, []);
  assert.equal(state.currentRun(), run);
  assert.equal(state.completed.length, 0);
  assert.equal(run.activityUnknown, true);
});
import { parseClaudeTranscript as reviewerClaudeTranscript } from '../../src/providers/claude/claude-session-reader.mjs';
import { createAgentProviderRegistry as reviewerProviders } from '../../src/providers/provider-adapters.mjs';
import { TaskRunRegistry as ReviewerRuns, taskRunIsActive as reviewerIsActive } from '../../src/domain/task-runs.mjs';

function reviewerRealProviderRegistry() {
  const codex = {};
  for (const name of ['listAllCodexThreads','buildCodexTaskCatalogEntries','createCodexTask',
    'launchCodexTurn','steerCodexTurn','findCodexTurnByClientMessage','cancelCodexProviderRun',
    'readCodexTaskActivity','readCodexTaskSnapshot','completeObservedCodexRun','completeManagedCodexRun',
    'recoverCodexRun','readCodexRecoverySnapshot','prepareCodexRecovery',
    'applyCodexObservedSnapshot','applyCodexActiveSnapshot']) codex[name] = () => {};
  const claude = {};
  for (const name of ['listClaudeSessionSnapshots','buildClaudeTaskCatalogEntries','createClaudeTask',
    'launchClaudeTurn','steerClaudeTurn','cancelClaudeProviderRun','readClaudeTaskActivity',
    'completeObservedClaudeRun','completeManagedClaudeRun','recoverClaudeRun','readClaudeTaskSnapshot']) claude[name] = () => {};
  // The production factory installs the real Claude no-op snapshot adapters.
  return reviewerProviders({ codex, claude, taskRunIsActive: reviewerIsActive });
}

for (const phase of ['create', 'update', 'active']) {
  test(`reviewer Claude observed ${phase} retains parsed assistant annotation references`, async () => {
    const raw = ':agent-annotation{index="1"} Answer :codex-annotation{index="1"} continued';
    const transcript = [
      { type: 'user', uuid: 'user-original', message: { role: 'user', content: 'User literal :agent-annotation{index="2"}' } },
      { type: 'assistant', uuid: 'assistant-original', message: { role: 'assistant', content: [{ type: 'text', text: raw }] } },
    ].map(JSON.stringify).join('\n');
    const snapshot = reviewerClaudeTranscript(transcript);
    assert.deepEqual(snapshot.responseAnnotationReferences, [{ index: 1, position: { start: 0, end: 8 } }]);
    assert.match(snapshot.answer, /Цитата 1/u);
    const state = fixture();
    state.service.providers = reviewerRealProviderRegistry();
    state.service.taskRuns = new ReviewerRuns();
    const run = await state.service.create({ provider: 'claude', streamId: 'stream-original',
      projectRoot: 'D:/controlled', threadId: 'thread-original', taskTitle: 'Literal title' }, 7,
      phase === 'create' ? snapshot : { answer: 'Previous plain answer' }, 'turn-original');
    if (phase === 'update') state.service.update(run, snapshot);
    if (phase === 'active') { run.observer = false; await state.service.applyActive(run, snapshot); }
    assert.equal(run.responseText, snapshot.answer);
    assert.deepEqual(run.responseAnnotationReferences, [{ index: 1, position: { start: 0, end: 8 } }],
      'The observed consumer must retain the mapping after the reader has already removed raw markers');
  });
}

for (const phase of ['update','active']) {
  test(`generic observed ${phase} replaces empty and changed-turn reference mappings without changing identity`,async()=>{
    const state=fixture();state.service.providers=reviewerRealProviderRegistry();state.service.taskRuns=new ReviewerRuns();
    const run=await state.service.create({provider:'claude',streamId:'stream-original',projectRoot:'D:/controlled',threadId:'thread-original'},7,
      {answer:'Цитата 1\nFirst',responseAnnotationReferences:[{index:1},{index:1},{index:21},{index:0}]},'turn-original');
    assert.deepEqual(run.responseAnnotationReferences,[{index:1}]);
    const identity={id:run.id,turnId:run.turnId,threadId:run.threadId,streamId:run.streamId};
    if(phase==='active')run.observer=false;
    const apply=async(snapshot)=>phase==='update'?state.service.update(run,snapshot):state.service.applyActive(run,snapshot);
    await apply({stage:'Metadata only'});assert.deepEqual(run.responseAnnotationReferences,[{index:1}]);
    await apply({answer:'Цитата 2\nSecond',responseAnnotationReferences:[{index:2},{index:2},{index:99}]});
    assert.deepEqual(run.responseAnnotationReferences,[{index:2}]);
    await apply({answer:'',responseAnnotationReferences:[{index:2}]});assert.deepEqual(run.responseAnnotationReferences,[]);
    await apply({answer:'Plain answer'});assert.deepEqual(run.responseAnnotationReferences,[]);
    await apply({answer:'Цитата 3\nThird',responseAnnotationReferences:[{index:3}]});
    assert.deepEqual(run.responseAnnotationReferences,[{index:3}]);
    await apply({turnId:'foreign-turn',answer:'Foreign answer',responseAnnotationReferences:[{index:4}]});
    assert.deepEqual(run.responseAnnotationReferences,[]);
    assert.deepEqual({id:run.id,turnId:run.turnId,threadId:run.threadId,streamId:run.streamId},identity);
    assert.equal(state.service.taskRuns.forTask(run),run);
  });
}
