import assert from "node:assert/strict";
import { CommandTraceService } from "../../../src/application/command-trace-service.mjs";
import test from "node:test";
import { CodexUsageTracker } from "../../../src/providers/codex/codex-usage-tracker.mjs";
import { CodexEventService } from "../../../src/providers/codex/codex-event-service.mjs";
import { ContextCompactionTracker, isContextCompactionItem } from "../../../src/providers/codex/context-compaction-tracker.mjs";
import { appendRunActivity, upsertRunReasoningBlock, replaceRunActivityGroups } from "../../../src/domain/run-activity.mjs";
import {
  codexTraceEntry, parseCodexRolloutActivity, readCodexRolloutActivityOnCurrentThread,
} from "../../../src/providers/codex/codex-rollout-activity.mjs";
import { codexThreadHistory, codexTurnActivityGroups } from "../../../src/application/task-history.mjs";
import { LocalTaskSyncStore } from "../../../src/infrastructure/persistence/task-sync-store.mjs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TaskRunRegistry, markProviderTurnRequested } from "../../../src/domain/task-runs.mjs";
import {
  createCodexGeneratedImageCapture, createCodexTerminalAttachmentResolver,
} from "../../../src/providers/codex/codex-terminal-attachments.mjs";
import { createCodexAssistantAttachmentImporter } from "../../../src/providers/codex/codex-assistant-attachments.mjs";
import { CodexRunFinalizer } from "../../../src/providers/codex/codex-run-finalizer.mjs";
import { TerminalTurnCommitService } from "../../../src/application/terminal-turn-commit-service.mjs";
import { ProviderTurnTerminalStore } from "../../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { CommandTraceWorkerStore } from "../../../src/infrastructure/persistence/command-trace-worker-store.mjs";

test("native ImageGen output reaches the exact durable final without holding text on pending I/O", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-native-image-"));
  const generatedImageRoot = path.join(directory, "generated");
  await mkdir(generatedImageRoot);
  const traceFile = path.join(directory, "traces.sqlite");
  const traceStore = new CommandTraceWorkerStore({ databaseFile: traceFile });
  const commandTrace = new CommandTraceService({ store: traceStore });
  const store = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir: directory }) });
  const importer = createCodexAssistantAttachmentImporter({
    generatedImageRoot, attachmentRoot: path.join(directory, "attachments"), temporaryRoot: directory,
  });
  t.after(async () => { await traceStore.close(); await rm(directory, { recursive: true, force: true }); });
  await traceStore.initialize();

  const modes = ["ready", "pending", "partial", "mixed", "alias", "text"];
  const hasDriveLetter = process.platform === "win32" && /^[a-z]:/iu.test(generatedImageRoot);
  if (hasDriveLetter) modes.push("drive-alias");
  for (const mode of modes) {
    const run = { id: mode, provider: "codex", threadId: "thread", turnId: `turn-${mode}`, status: "running",
      clientUserMessageId: `command-${mode}`, projectRoot: directory, promptPreview: "Request",
      startedAt: new Date().toISOString(), rolloutChangeTrackingKnown: true, telegramDeliveryRequested: false };
    const pathToPng = path.join(generatedImageRoot, `${mode}.png`);
    const driveAlias = hasDriveLetter
      ? `${pathToPng[0] === pathToPng[0].toUpperCase() ? pathToPng[0].toLowerCase() : pathToPng[0].toUpperCase()}${pathToPng.slice(1)}`
      : pathToPng;
    await writeFile(pathToPng, Buffer.from("synthetic image"));
    const secondPath = path.join(generatedImageRoot, `${mode}-second.png`);
    const needsRollout = mode === "partial" || mode === "mixed";
    const legacyItem = { type: "mcpToolCall", server: "fixture", tool: "ideate", status: "completed",
      result: { content: [{ type: "text", text: `Generated images are saved as ${secondPath} by default.` }] } };
    if (needsRollout) {
      await writeFile(secondPath, Buffer.from("second ImageGen output"));
      run.rolloutPath = path.join(directory, "partial.jsonl");
      const outputItems = [driveAlias, secondPath].map((savedPath, index) => mode === "mixed" && index > 0 ? ({
        type: "response_item", payload: { type: "function_call_output",
          internal_chat_message_metadata_passthrough: { turn_id: run.turnId },
          output: [{ type: "input_text",
            text: `Generated images are saved to the generated directory as ${savedPath.replaceAll("\\", "/")} by default.` }],
        },
      }) : ({
        type: "event_msg", payload: { type: "item_completed", turn_id: run.turnId,
          item: { type: "Extension", kind: "image_gen.generation", id: `image-${index}`, status: "completed", savedPath } },
      }));
      await writeFile(run.rolloutPath, [
        { type: "session_meta", payload: { id: run.threadId } },
        { type: "event_msg", payload: { type: "task_started", turn_id: run.turnId } },
        ...outputItems,
        { type: "event_msg", payload: { type: "task_complete", turn_id: run.turnId, last_agent_message: "Final text" } },
      ].map((row) => JSON.stringify(row) + "\n").join(""));
    }
    let imported = 0;
    let probed = 0;
    let released = 0;
    const gate = Promise.withResolvers();
    const readGate = Promise.withResolvers();
    const repair = Promise.withResolvers();
    const capture = createCodexGeneratedImageCapture({
      commandTrace,
      importAttachments: async (...args) => { imported++; await gate.promise; return importer(...args); },
    });
    const resolver = createCodexTerminalAttachmentResolver({ importAttachments: importer, retryDelaysMs: [0],
      readRolloutActivity: async (...args) => { await readGate.promise; return readCodexRolloutActivityOnCurrentThread(...args); },
      readTerminalRolloutActivity: () => { throw new Error("Missing image scan must use the background reader"); },
    });
    const finalizer = new CodexRunFinalizer({
      commandTrace, turnStarts: new Map(), notifications: { get: () => null, recordCompletion: (input) => input },
      discardContextCompaction: async () => false, runTitle: () => "Images",
      currentChatId: () => null, defaultNotificationChatId: () => null,
      commitTerminal: (...args) => store.commit(...args),
      resolveTerminalAttachments: async (...args) => { probed++; return resolver(...args); },
      deliverTerminal: async () => null, markRunCompleted: async () => { run.status = "completed"; },
      completeRun: async () => { released++; },
      readGeneratedImages: capture.read,
      repairTerminalAttachments: async (...args) => {
        try { const result = await store.enrichResponseAttachments(...args); repair.resolve(result); }
        catch (error) { repair.reject(error); throw error; }
      },
    });
    const events = createService(run, { commandTrace, observeGeneratedImage: capture.observe, confirmGeneratedImages: capture.confirm,
      completeManaged: () => finalizer.finalize(run, { answer: "Final text", deliver: false }),
    });
    const item = { type: "imageGeneration", id: "image-call", status: "completed", savedPath: pathToPng };
    const items = mode === "text" ? [] : [item, { type: "agentMessage", phase: "final_answer", text: "Final text" }];
    if (mode === "alias") items.push({ ...item, id: "alias-call",
      savedPath: `${path.dirname(pathToPng)}/./${path.basename(pathToPng)}` });
    if (mode === "drive-alias") items.push({ ...item, id: "drive-alias-call", savedPath: driveAlias });
    if (mode === "mixed") items.push(legacyItem);
    if (mode !== "text") {
      for (const [threadId, turnId] of [["other-thread", run.turnId], [run.threadId, "other-turn"],
        [run.threadId, run.turnId], [run.threadId, run.turnId]]) {
        await events.handle({ method: "item/completed", params: { threadId, turnId, item } });
      }
      if (mode !== "pending") {
        gate.resolve();
        await capture.read(run, run.turnId)?.finish?.();
      }
    }
    await events.handle({ method: "turn/completed", params: { threadId: run.threadId,
      turn: { id: run.turnId, status: "completed", itemsView: mode === "partial" ? "summary" : "full", items } } });
    const first = await store.get(run);
    assert.equal(first.terminalRevision, 1);
    assert.equal(first.finalAnswer, "Final text");
    assert.equal(first.payload.completion.responseAttachments.length, mode === "pending" || mode === "text" ? 0 : 1);
    assert.equal(imported, mode === "text" ? 0 : 1);
    assert.equal(probed, needsRollout || mode === "text" ? 1 : 0);
    assert.equal(released, 1);
    gate.resolve();
    readGate.resolve();
    if (mode === "pending" || needsRollout) {
      assert.equal((await repair.promise).terminal.terminalRevision, 2);
      const reopened = await new ProviderTurnTerminalStore({ dataDir: directory }).get(run);
      assert.equal(reopened.finalAnswer, first.finalAnswer);
      assert.equal(reopened.payload.history.responseAttachments.length, needsRollout ? 2 : 1);
      assert.deepEqual(reopened.payload.history.responseAttachments, reopened.payload.completion.responseAttachments);
      if (needsRollout) assert.equal(reopened.payload.history.responseAttachments[0].id,
        first.payload.history.responseAttachments[0].id);
    }
    const spans = await traceStore.readCommandTimeline(run.clientUserMessageId);
    const source = spans.find((span) => span.stage === "codex-image-file-ready");
    if (mode === "text") assert.equal(source, undefined);
    else {
      assert.equal(source.observedAtMs, Math.trunc((await stat(pathToPng)).mtimeMs));
      assert.deepEqual(source.metadata, { provider: run.provider, threadId: run.threadId, turnId: run.turnId });
      assert.equal(spans.filter((span) => span.stage === "codex-image-import" && span.outcome === "succeeded").length, 1);
    }
  }
});

test("late old turn callbacks cannot capture the next input before its provider acknowledgement", async () => {
  const registry = new TaskRunRegistry();
  const old = { id: "old-run", provider: "codex", threadId: "thread-1", turnId: "old-turn", status: "running" };
  registry.add(old);
  old.status = "completed";
  registry.remove(old);
  const next = { id: "next-run", provider: "codex", threadId: "thread-1", turnId: null,
    status: "running", clientUserMessageId: "next-client" };
  registry.add(next);
  markProviderTurnRequested(next);
  let completions = 0;
  const service = createService(null, { forEvent: identity => registry.forEvent(identity),
    reindexRun: run => registry.reindex(run), completeManaged: async () => { completions++; } });
  await service.handle({ method: "turn/started", params: { threadId: "thread-1", turn: { id: "old-turn" } } });
  assert.equal(next.turnId, null);
  assert.equal(next.providerStart.state, "requesting");
  await service.handle({ method: "turn/completed", params: { threadId: "thread-1",
    turn: { id: "old-turn", status: "interrupted", items: [] } } });
  assert.equal(completions, 0);
  await service.handle({ method: "turn/started", params: { threadId: "thread-1",
    clientUserMessageId: "next-client", turn: { id: "next-turn" } } });
  assert.equal(next.turnId, "next-turn");
  assert.equal(next.providerStart.state, "accepted-awaiting-first-event");
  assert.equal(registry.forTask(next), next);
});

test("late commentary phase keeps the native item's pre-steer annotation target through SQLite", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub469-native-target-"));
  const filePath = path.join(directory, "tasks.json"); let store;
  try {
    const a = { role: "user", itemId: "user-A", clientUserMessageId: "client-A", responseAnnotations: [{ text: "same", annotation: "same" }] };
    const b = { ...a, itemId: "user-B", clientUserMessageId: "client-B" };
    const run = { id: "run", provider: "codex", threadId: "thread", turnId: "turn", status: "running", userMessages: [a] };
    const service = createService(run, { upsertReasoningBlock: upsertRunReasoningBlock });
    const send = (method, params) => service.handle({ method, params: { threadId: "thread", turnId: "turn", ...params } });
    await send("item/started", { item: { id: "answer-A", type: "agentMessage" } });
    run.userMessages.push(b);
    await send("item/completed", { item: { id: "answer-A", type: "agentMessage", phase: "commentary", text: 'A :agent-annotation{index="1"}' } });
    await send("item/completed", { item: { id: "answer-B", type: "agentMessage", phase: "commentary", text: 'B :agent-annotation{index="1"}' } });
    assert.deepEqual(run.activityGroups.map(group => group.responseAnnotationTarget.clientUserMessageId), ["client-A", "client-B"]);
    assert.equal(run.activityGroups[0].reasoning, 'A :agent-annotation{index="1"}',
      "native commentary retains the original provider source for the existing citation projection");
    const recovered = {}; replaceRunActivityGroups(recovered, run.activityGroups);
    assert.deepEqual(recovered.activityGroups, run.activityGroups);
    const task = { provider: "codex", threadId: "thread", projectRoot: directory };
    store = new LocalTaskSyncStore({ filePath }); await store.load();
    await store.recordHistory(task, [{ id: "turn", prompt: "Check", answer: "", active: true, activityGroups: run.activityGroups }]);
    store.close(); store = new LocalTaskSyncStore({ filePath }); await store.load();
    assert.deepEqual(store.history(task)[0].activityGroups.map(group => group.responseAnnotationTarget.clientUserMessageId), ["client-A", "client-B"]);
  } finally { store?.close(); await rm(directory, { recursive: true, force: true }); }
});

test("active quote native item provenance agrees across event rollout history and SQLite reopen",async()=>{
  const temp=await mkdtemp(path.join(os.tmpdir(),'quote-native-')); let store;
  try {
    const run={id:'run-1',provider:'codex',threadId:'thread-1',turnId:'turn-1',status:'running',responseText:'',responseItemId:null};
    const service=createService(run,{upsertReasoningBlock:upsertRunReasoningBlock});
    await service.handle({method:'item/reasoning/summaryTextDelta',params:{threadId:'thread-1',turnId:'turn-1',itemId:'native-reasoning',delta:'Reasoning'}});
    assert.equal(run.responseItemId,null); assert.equal(run.activityGroups[0].sourceItemId,'native-reasoning');
    const item={id:'native-commentary',type:'agentMessage',phase:'commentary',text:'Visible commentary'};
    await service.handle({method:'item/started',params:{threadId:'thread-1',turnId:'turn-1',item}});
    const group=run.activityGroups.at(-1); assert.equal(group.sourceItemId,item.id); assert.equal(group.id,'commentary:'+item.id);
    const recorded=codexTraceEntry({type:'response_item',payload:{type:'message',id:item.id,role:'assistant',phase:'commentary',content:[{type:'output_text',text:item.text}]}});
    const historical=codexTurnActivityGroups({items:[item]})[0];
    assert.deepEqual([recorded.id,recorded.sourceItemId,recorded.reasoning],[group.id,group.sourceItemId,group.reasoning]);
    assert.deepEqual([historical.id,historical.sourceItemId,historical.reasoning],[group.id,group.sourceItemId,group.reasoning]);
    const recovered={};replaceRunActivityGroups(recovered,run.activityGroups); assert.equal(recovered.activityGroups[0].sourceItemId,'native-reasoning');
    const task={provider:'codex',threadId:'thread-1',projectRoot:temp};
    const filePath=path.join(temp,'task-sync.json');store=new LocalTaskSyncStore({filePath});await store.load();
    await store.recordHistory(task,[{id:'turn-1',prompt:'User',answer:'',active:true,status:'inProgress',activityGroups:run.activityGroups}],{},Date.now());
    store.close();store=new LocalTaskSyncStore({filePath});await store.load();
    assert.equal(store.history(task)[0].activityGroups[0].sourceItemId,'native-reasoning');
    assert.equal(store.history(task)[0].activityGroups[1].sourceItemId,item.id);
    const longId='native-'+ 'x'.repeat(220);
    const longItem={...item,id:longId}; const longRun={};
    const longGroup=upsertRunReasoningBlock(longRun,{id:longId,kind:'commentary',text:item.text});
    const longRecorded=codexTraceEntry({type:'response_item',payload:{type:'message',id:longId,role:'assistant',phase:'commentary',content:[{type:'output_text',text:item.text}]}});
    assert.equal(longGroup.id,longRecorded.id);assert.equal(longGroup.id,codexTurnActivityGroups({items:[longItem]})[0].id);
    await store.recordHistory(task,[{id:'turn-long',prompt:'User',answer:'',active:true,status:'inProgress',activityGroups:[longGroup]}],{},Date.now());
    store.close();store=new LocalTaskSyncStore({filePath});await store.load();
    assert.equal(store.history(task)[0].activityGroups[0].id,longGroup.id);assert.equal(store.history(task)[0].activityGroups[0].sourceItemId,longId);
    const unbound={};upsertRunReasoningBlock(unbound,{delta:'No native ID'});
    assert.equal(unbound.activityGroups[0].sourceItemId,undefined);
    assert.equal(codexTraceEntry({type:'response_item',payload:{type:'reasoning',summary:[{type:'summary_text',text:'Unbound'}]}}).sourceItemId,undefined);
  } finally {store?.close();await rm(temp,{recursive:true,force:true});}
});

function createService(run, overrides = {}) {
  const noop = () => {};
  return new CodexEventService({
    mutateCompaction: (_threadId, operation) => operation(),
    invalidateThreadRead: noop, forEvent: () => run, reindexRun: noop,
    applyThreadSettings: noop, saveState: async () => {}, trackTokenUsage: noop,
    taskKey: () => "task", isSelectedRun: () => false, setSelectedDiff: noop,
    appendActivity: noop, noteActivity: noop, scheduleProgress: noop, appendReasoning: noop,
    upsertReasoningBlock: noop, replaceActivityGroups: noop, turnActivityGroups: () => [],
    isCompactionItem: () => false, contextUsage: () => null,
    beginCompaction: noop, getCompaction: () => null, settleCompactionTurn: noop,
    rememberRawCompactionItem: noop,
    beginCompactionCleanup: noop, setStage: noop, describeItem: () => "stage",
    itemActivity: () => null, requestApproval: async () => {}, formatCommandApproval: () => "",
    formatFileApproval: () => "", formatPermissionsApproval: () => "", requestMcpElicitation: async () => {},
    observeMcpProgress: () => {},
    observeHubMcpBridge: async () => {},
    requestUserInput: async () => {}, reduceLiveItemEvent: () => null,
    startLiveItem: () => null, completeLiveItem: () => null,
    discardContextCompaction: async () => false, consumeTracker: () => null,
    finishObserved: async () => {}, turnSnapshot: () => ({}), completeManaged: async () => {},
    turnTokenUsage: new Map(), speechButtons: new Map(), temporaryFiles: new Map(),
    taskDiffs: { remember: noop }, ...overrides,
  });
}

test("exact structured retry is persisted and cleared by response or terminal, foreign turn cannot alter it", async () => {
  const run = { status: "running", turnId: "turn-network", threadId: "thread-network", providerStart: { turnId: "turn-network" } };
  let saves = 0;
  const service = createService(run, { saveState: async () => { saves++; } });
  await service.handle({ method: "error", params: { threadId: run.threadId, turnId: run.turnId, willRetry: true, error: { message: "private provider detail" } } });
  assert.equal(run.providerStart.connection.state, "retrying");
  assert.ok(run.providerStart.connection.sinceAt); assert.equal(JSON.stringify(run.providerStart).includes("private"), false);
  await service.handle({ method: "error", params: { threadId: run.threadId, turnId: "foreign", willRetry: false } });
  assert.equal(run.providerStart.connection.state, "retrying");
  await service.handle({ method: "turn/completed", params: { threadId: run.threadId, turn: { id: run.turnId, status: "failed", items: [] } } });
  assert.equal(run.providerStart.connection, null); assert.ok(saves >= 2);
});

test("terminal turn recovers its exact compaction item when the separate completion event was lost", async () => {
  const tracker = new ContextCompactionTracker();
  tracker.begin("thread-recover", { turnId: "turn-recover", itemId: "compaction-recover" });
  const service = createService(null, {
    isCompactionItem: isContextCompactionItem,
    getCompaction: (id) => tracker.get(id),
    beginCompactionCleanup: (id, details) => tracker.mutate(id, () => tracker.complete(id, details)),
    settleCompactionTurn: (id, details) => tracker.mutate(id, () => tracker.settleProviderTurn(id, details)),
  });
  try {
    await service.handle({ method: "turn/completed", params: {
      threadId: "thread-recover", turn: { id: "turn-recover", status: "completed",
        items: [{ id: "compaction-recover", type: "contextCompaction" }] },
    } });
    assert.equal(tracker.get("thread-recover").status, "completed");
    assert.equal(tracker.get("thread-recover").itemId, "compaction-recover");
    tracker.begin("thread-recover", { turnId: "new-turn", itemId: "new-item" });
    await service.handle({ method: "turn/completed", params: {
      threadId: "thread-recover", turn: { id: "turn-recover", status: "completed",
        items: [{ id: "compaction-recover", type: "contextCompaction" }] },
    } });
    assert.equal(tracker.get("thread-recover").status, "running");
    assert.equal(tracker.get("thread-recover").turnId, "new-turn");
  } finally { tracker.dispose(); }
});

test("an unregistered live turn offers its completed compaction to post-turn rotation", async () => {
  const tracker = new ContextCompactionTracker();
  const offered = [];
  tracker.begin("thread-external", { origin: "automatic", turnId: "turn-external", itemId: "compact-external" });
  const service = createService(null, {
    isCompactionItem: isContextCompactionItem,
    getCompaction: (id) => tracker.get(id),
    beginCompactionCleanup: (id, details) => tracker.mutate(id, () => tracker.complete(id, details)),
    settleCompactionTurn: (id, details) => tracker.mutate(id, () => tracker.settleProviderTurn(id, details)),
    completeUnregisteredTurn: (identity) => offered.push(identity),
  });
  try {
    const params = { threadId: "thread-external", turn: { id: "turn-external", status: "completed",
      items: [{ id: "compact-external", type: "contextCompaction" }] } };
    await service.handle({ method: "turn/completed", params });
    assert.deepEqual(offered, [{ threadId: "thread-external", turnId: "turn-external" }]);
  } finally { tracker.dispose(); }
});

test("Codex event service reduces answer deltas into the exact item", async () => {
  const run = { responseText: "", status: "running" };
  let scheduled = false;
  const service = createService(run, { scheduleProgress: () => { scheduled = true; } });
  await service.handle({
    method: "item/agentMessage/delta",
    params: { turnId: "t1", itemId: "answer-1", delta: "Ответ" },
  });
  assert.equal(run.responseText, "Ответ");
  assert.equal(run.responseItemId, "answer-1");
  assert.equal(run.responseItems[0].text, "Ответ");
  assert.equal(scheduled, true);
});

test("Codex event service forwards structured user input requests", async () => {
  const run = { status: "running" };
  const requests = [];
  const activities = [];
  const service = createService(run, {
    requestUserInput: (...args) => requests.push(args),
    appendActivity: (_run, activity) => activities.push(activity),
  });
  const params = {
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "input-1",
    questions: [{ id: "choice", question: "Как продолжить?" }],
    isBlocking: true,
  };
  await service.handle({ id: 17, method: "item/tool/requestUserInput", params });
  assert.deepEqual(requests, [[17, params, run]]);
  assert.equal(activities.at(-1).status, "waiting");
});

test("typed async questions are persisted through the input owner without claiming a blocking RPC", async () => {
  const run = { id: "run-a", streamId: "stream-a", threadId: "thread-a", turnId: "turn-a", status: "running" };
  const requests = [];
  const service = createService(run, { requestUserInput: async (...args) => { requests.push(args); } });
  const item = { id: "call-a", type: "agentMessage", phase: "final_answer", text: "",
    questions: [{ title: "Выберите", options: ["A", "B"] }] };
  await service.handle({ method: "item/completed", params: { threadId: "thread-a", turnId: "turn-a", item } });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], ["call-a", { asyncItem: item, threadId: "thread-a", turnId: "turn-a" }, run]);
  assert.equal(run.responseText ?? "", "");
});

test("Codex event service settles MCP admission only on later exact-turn progress", async () => {
  const run = { id: "run-1", status: "running", threadId: "thread-1", turnId: "turn-1" };
  const requests = [];
  const progress = [];
  const service = createService(run, {
    requestMcpElicitation: (...args) => requests.push(args),
    observeMcpProgress: (event) => progress.push(event),
  });
  const params = {
    serverName: "agent_hub",
    threadId: "thread-1",
    turnId: "turn-1",
    mode: "form",
  };

  await service.handle({ id: 21, method: "mcpServer/elicitation/request", params });
  assert.deepEqual(requests, [[21, params, run]]);
  assert.deepEqual(progress, []);

  await service.handle({
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "tool-1", type: "mcpToolCall", status: "completed" },
    },
  });
  assert.deepEqual(progress, [{
    threadId: "thread-1",
    turnId: "turn-1",
    method: "item/completed",
  }]);
});

test("Codex event service hands a failed dynamic Hub call to bridge recovery", async () => {
  const run = { id: "run-1", status: "running", threadId: "thread-1", turnId: "turn-1" };
  const recovered = [];
  const service = createService(run, {
    observeHubMcpBridge: async (event) => recovered.push(event),
  });
  const item = {
    id: "call-1",
    type: "dynamicToolCall",
    tool: "exec",
    arguments: "await tools.mcp__agent_hub__hub_task_get({ task_id: 'task-1' })",
    status: "failed",
    success: false,
  };

  await service.handle({
    method: "item/completed",
    params: { threadId: "thread-1", turnId: "turn-1", item },
  });

  assert.deepEqual(recovered, [{ method: "item/completed", item, run }]);
});

test("Codex event service applies canonical completed agent messages", async () => {
  const run = { responseText: "Черновик", status: "running" };
  const service = createService(run);
  await service.handle({
    method: "item/completed",
    params: {
      turnId: "t1",
      item: { id: "answer-1", type: "agentMessage", phase: "final_answer", text: "Готово" },
    },
  });
  assert.equal(run.responseText, "Готово");
  assert.equal(run.responseItems[0].status, "completed");
});

test("Codex event service exposes commentary as a live reasoning block", async () => {
  const run = {
    provider: "codex",
    responseText: "",
    responseItems: [],
    status: "running",
    providerStart: {
      state: "accepted-awaiting-first-event",
      turnId: "t1",
      acceptedAt: "2026-08-15T00:00:00.000Z",
    },
  };
  const blocks = [];
  const service = createService(run, {
    upsertReasoningBlock: (_run, block) => blocks.push(block),
  });
  await service.handle({
    method: "item/started",
    params: { turnId: "t1", item: { id: "comment-1", type: "agentMessage", phase: "commentary" } },
  });
  assert.equal(run.providerStart.state, "observed");
  assert.equal(run.providerStart.firstEventMethod, "item/started");
  assert.equal(run.providerStart.phase, "reasoning");
  assert.equal(run.providerStart.lastEventMethod, "item/started");
  await service.handle({
    method: "item/agentMessage/delta",
    params: { turnId: "t1", itemId: "comment-1", delta: "Проверяю." },
  });
  assert.deepEqual(blocks.at(-1), { id: "comment-1", sourceItemId: "comment-1", kind: "commentary", phase: "commentary", text: "Проверяю." });
  assert.equal(run.providerStart.phase, "reasoning");
  assert.equal(Number.isFinite(run.providerStart.firstContentAtMs), true);
});

test("Codex event service completes a managed run through the coordinator", async () => {
  const run = { responseText: "", status: "running", observer: false };
  const completed = [];
  const service = createService(run, { completeManaged: async (...args) => completed.push(args) });
  await service.handle({ method: "turn/completed", params: { turn: { id: "turn-1" } } });
  assert.equal(completed.length, 1);
  assert.equal(completed[0][1].completedTurnId, "turn-1");
});

test("exact terminal trace separates the compaction queue from event work", async () => {
  const traces = [];
  const commandTrace = new CommandTraceService({
    store: { appendBestEffort: (record) => traces.push(record) > 0 },
  });
  const run = { status: "running", threadId: "thread-1", turnId: "turn-1",
    clientUserMessageId: "original-command" };
  const tracker = new ContextCompactionTracker();
  let hold;
  const barrier = new Promise((resolve) => { hold = resolve; });
  const ahead = tracker.mutate(run.threadId, () => barrier);
  let completions = 0;
  const service = createService(run, {
    commandTrace,
    settleCompactionTurn: (threadId, details, onTiming) => tracker.mutate(
      threadId, () => tracker.settleProviderTurn(threadId, details), { onTiming },
    ),
    completeManaged: () => { completions++; },
  });
  const completion = service.handle({ method: "turn/completed",
    params: { threadId: run.threadId, turn: { id: run.turnId, status: "completed", items: [] } } });
  try {
    assert.equal(completions, 0);
    assert.deepEqual(traces.map(({ stage, outcome }) => [stage, outcome]), [
      ["codex-terminal-event-received", "succeeded"],
      ["codex-terminal-compaction-settle", "started"],
    ]);
  } finally {
    hold();
    await Promise.all([ahead, completion]);
  }
  assert.equal(completions, 1);
  assert.ok(traces.every(({ commandId, metadata }) =>
    commandId === "original-command" && metadata.threadId === run.threadId && metadata.turnId === run.turnId));
  const settled = traces.find(({ stage, outcome }) =>
    stage === "codex-terminal-compaction-settle" && outcome === "succeeded");
  assert.equal(settled.queueDepth, 1);
  assert.equal(settled.sqliteBusyWaitMs, 0);
  assert.ok(settled.metadata.queueWaitMs >= 0);
  assert.ok(settled.metadata.executionMs >= 0);
});

test("Codex event service settles an interrupted compaction provider turn", async () => {
  const settled = [];
  const service = createService(null, {
    settleCompactionTurn: (...args) => settled.push(args),
  });

  await service.handle({
    method: "turn/completed",
    params: {
      threadId: "thread-1",
      turn: { id: "compaction-turn", status: "interrupted", items: [] },
    },
  });

  assert.deepEqual(settled, [["thread-1", {
    turnId: "compaction-turn",
    status: "interrupted",
  }]]);
});

test("Codex event service binds a promptless provider turn before its compaction item starts", async () => {
  const started = [];
  const service = createService(null, {
    getCompaction: () => ({
      id: "compaction-1",
      origin: "automatic",
      status: "running",
      turnId: null,
      beforePercent: 86,
    }),
    beginCompaction: (...args) => started.push(args),
  });

  await service.handle({
    method: "turn/started",
    params: {
      threadId: "thread-1",
      startedAtMs: 123,
      turn: { id: "compaction-turn", status: "inProgress", items: [] },
    },
  });

  assert.deepEqual(started, [["thread-1", {
    origin: "automatic",
    turnId: "compaction-turn",
    startedAt: 123,
    beforePercent: 86,
  }]]);
});


test("Codex event service completes a real user turn equal to probe text", async () => {
  const run = { responseText: "", status: "running", observer: false };
  const completed = [];
  const service = createService(run, {
    completeManaged: async (...args) => completed.push(args),
  });
  await service.handle({
    method: "turn/completed",
    params: {
      threadId: "thread-1",
      turn: {
        id: "user-turn",
        status: "completed",
        items: [{
          type: "userMessage",
          content: [{ type: "text", text: "Ответь строго: AGENT_HUB_CONTEXT_PROBE_OK_V1" }],
        }, {
          type: "agentMessage",
          text: "AGENT_HUB_CONTEXT_PROBE_OK_V1",
        }],
      },
    },
  });

  assert.equal(completed.length, 1);
  assert.equal(completed[0][1].completedTurnId, "user-turn");
});

test("Codex event service preserves the raw compaction item for rotation", async () => {
  const captured = [];
  const service = createService(null, {
    rememberRawCompactionItem: (...args) => captured.push(args),
  });
  const item = { type: "compaction", encrypted_content: "opaque" };
  await service.handle({
    method: "rawResponseItem/completed",
    params: { threadId: "thread-1", turnId: "turn-1", item },
  });
  assert.deepEqual(captured, [["thread-1", { turnId: "turn-1", item }]]);
});

test("Codex event service captures context usage when compaction starts", async () => {
  const captured = [];
  const service = createService(null, {
    isCompactionItem: (item) => item?.type === "contextCompaction",
    contextUsage: () => ({ usedTokens: 800, modelContextWindow: 1_000 }),
    beginCompaction: (...args) => captured.push(args),
  });
  await service.handle({
    method: "item/started",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "compact-1", type: "contextCompaction" },
    },
  });
  assert.equal(captured[0][1].beforePercent, 80);
});

test("Codex event service does not treat compaction-only usage as prompt context", async () => {
  const captured = [];
  const service = createService(null, {
    getCompaction: () => ({ turnId: "compact-1", status: "completed" }),
    trackTokenUsage: (...args) => captured.push(args),
  });
  const params = {
    threadId: "thread-1",
    turnId: "compact-1",
    tokenUsage: {
      modelContextWindow: 258_400,
      last: {
        totalTokens: 158_033,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
      },
    },
  };

  await service.handle({ method: "thread/tokenUsage/updated", params });

  assert.deepEqual(captured, [[params, { provisionalContext: true }]]);
});

test("Codex event service accepts the first real post-compaction context measurement", async () => {
  const captured = [];
  const service = createService(null, {
    getCompaction: () => ({ turnId: "compact-1", status: "completed" }),
    trackTokenUsage: (...args) => captured.push(args),
  });
  const params = {
    threadId: "thread-1",
    turnId: "turn-2",
    tokenUsage: {
      modelContextWindow: 258_400,
      last: { totalTokens: 81_978, inputTokens: 81_000, outputTokens: 978 },
    },
  };

  await service.handle({ method: "thread/tokenUsage/updated", params });

  assert.deepEqual(captured, [[params, { provisionalContext: false }]]);
});

test("terminal event recovers a question without completing it as an answer", async () => {
  const captured = [];
  const run = { status: "running", responseText: "", streamId: "stream-1" };
  const service = createService(run, { requestUserInput: async (...args) => captured.push(args) });
  const item = { id: "question-item", type: "agentMessage", phase: "final_answer",
    text: "Choose", questions: [{ title: "Which route?", options: ["A", "B"] }] };
  await service.handle({ method: "turn/completed", params: {
    threadId: "thread-1", turn: { id: "turn-1", status: "completed", items: [item] },
  } });
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0], [item.id, { asyncItem: item, threadId: "thread-1", turnId: "turn-1" }, run]);
  assert.equal(run.responseText, "");
});

test("Codex event service contains background state persistence failures", async () => {
  const errors = [];
  const service = createService({ status: "running" }, {
    saveState: async () => { throw new Error("state unavailable"); },
    logError: (...args) => errors.push(args),
  });

  await service.handle({
    method: "thread/status/changed",
    params: { threadId: "thread-1", status: { activeFlags: [] } },
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(errors, [["Cannot persist Codex event state:", "state unavailable"]]);
});


test("native post-compaction token event records the preliminary estimate once", async (t) => {
  let now = Date.parse("2026-09-17T10:00:00.000Z");
  const compactions = new ContextCompactionTracker({ clock: () => now });
  t.after(() => compactions.dispose());
  const usage = new CodexUsageTracker({
    now: () => new Date(now),
    onContext: (context) => compactions.observeContext(context),
  });
  const service = createService(null, {
    isCompactionItem: isContextCompactionItem,
    contextUsage: (threadId) => usage.latestExactContext(threadId),
    getCompaction: (threadId) => compactions.get(threadId),
    beginCompaction: (...args) => compactions.begin(...args),
    beginCompactionCleanup: (threadId, details) => {
      compactions.beginCleanup(threadId, details);
      compactions.complete(threadId, details);
    },
    trackTokenUsage: (...args) => usage.track(...args),
  });
  const identity = { threadId: "thread-estimate", turnId: "turn-compact" };
  const item = { type: "contextCompaction", id: "compact-item" };
  await service.handle({ method: "item/started", params: { ...identity, item } });
  now += 100;
  await service.handle({ method: "item/completed", params: { ...identity, item, completedAtMs: now } });
  const operationId = compactions.get(identity.threadId).id;
  now += 100;
  await service.handle({ method: "thread/tokenUsage/updated", params: {
    ...identity,
    tokenUsage: {
      modelContextWindow: 1000,
      last: { totalTokens: 180, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
    },
  } });
  assert.equal(usage.latestContext(identity.threadId).provisional, true);
  assert.equal(compactions.get(identity.threadId).id, operationId);
  assert.equal(compactions.get(identity.threadId).afterPercent, 18);
  assert.equal(compactions.get(identity.threadId).measurementKind, "estimated");
  now += 100;
  await service.handle({ method: "thread/tokenUsage/updated", params: {
    ...identity,
    tokenUsage: { modelContextWindow: 1000, last: { totalTokens: 470, inputTokens: 450, outputTokens: 20 } },
  } });
  assert.equal(usage.latestExactContext(identity.threadId).usedTokens, 470);
  assert.equal(compactions.get(identity.threadId).afterPercent, 18);
  assert.equal(compactions.get(identity.threadId).measurementKind, "estimated");
});
test("native zero estimate is valid but absent usage is unknown", async (t) => {
  const compactions = new ContextCompactionTracker();
  t.after(() => compactions.dispose());
  const identity = { threadId: "zero-thread", turnId: "zero-turn" };
  compactions.begin(identity.threadId, { turnId: identity.turnId });
  compactions.complete(identity.threadId, { turnId: identity.turnId });
  const usage = new CodexUsageTracker({ onContext: (context) => compactions.observeContext(context) });
  const service = createService(null, {
    getCompaction: (threadId) => compactions.get(threadId),
    trackTokenUsage: (...args) => usage.track(...args),
  });
  for (const totalTokens of [undefined, null, NaN, Infinity, -1]) {
    await service.handle({ method: "thread/tokenUsage/updated", params: {
      ...identity, tokenUsage: { modelContextWindow: 1000, last: { totalTokens } },
    } });
    assert.equal(compactions.get(identity.threadId).afterPercent, undefined);
    assert.equal(usage.latestContext(identity.threadId), null);
  }
  await service.handle({ method: "thread/tokenUsage/updated", params: {
    ...identity, tokenUsage: { modelContextWindow: 1000,
      last: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0 } },
  } });
  assert.equal(compactions.get(identity.threadId).afterPercent, 0);
  assert.equal(compactions.get(identity.threadId).measurementKind, "estimated");
});
test("concurrent compaction notifications retain the estimate through the owning mutation queue", async (t) => {
  const compactions = new ContextCompactionTracker();
  t.after(() => compactions.dispose());
  const usage = new CodexUsageTracker({ onContext: (context) => compactions.observeContext(context) });
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const identity = { threadId: "concurrent-thread", turnId: "concurrent-turn" };
  const pending = compactions.mutate(identity.threadId, () => blocked);
  const service = createService(null, {
    isCompactionItem: isContextCompactionItem,
    getCompaction: (threadId) => compactions.get(threadId),
    contextUsage: (threadId) => usage.latestExactContext(threadId),
    mutateCompaction: (threadId, operation) => compactions.mutate(threadId, operation),
    beginCompaction: (threadId, details) => compactions.mutate(threadId, () => compactions.begin(threadId, details)),
    beginCompactionCleanup: (threadId, details) => compactions.mutate(threadId, () => {
      compactions.beginCleanup(threadId, details);
      compactions.complete(threadId, details);
    }),
    trackTokenUsage: (...args) => usage.track(...args),
  });
  const item = { type: "contextCompaction", id: "concurrent-compaction" };
  const arrivals = [
    service.handle({ method: "item/started", params: { ...identity, item } }),
    service.handle({ method: "item/completed", params: { ...identity, item } }),
    service.handle({ method: "thread/tokenUsage/updated", params: {
      ...identity, tokenUsage: { modelContextWindow: 1000,
        last: { totalTokens: 300, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0 } },
    } }),
    service.handle({ method: "thread/tokenUsage/updated", params: {
      ...identity, tokenUsage: { modelContextWindow: 1000, last: { totalTokens: 600, inputTokens: 600 } },
    } }),
  ];
  assert.equal(compactions.get(identity.threadId), null);
  release();
  await Promise.all([pending, ...arrivals]);
  assert.equal(compactions.get(identity.threadId).status, "completed");
  assert.equal(compactions.get(identity.threadId).measurementKind, "estimated");
  assert.equal(compactions.get(identity.threadId).afterPercent, 30);
  assert.equal(usage.latestExactContext(identity.threadId).usedTokens, 600);
});

test("App Server partial items retain their identities and finish only on the turn event", async () => {
  const run = { provider: "codex", threadId: "thread-partial", turnId: "turn-partial", status: "running" };
  const terminals = [];
  const service = createService(run, {
    upsertReasoningBlock: upsertRunReasoningBlock,
    replaceActivityGroups: replaceRunActivityGroups,
    turnActivityGroups: codexTurnActivityGroups,
    appendActivity: appendRunActivity,
    itemActivity: (item, done) => item.type === "commandExecution" ? {
      id: item.id, type: "command", status: done ? "completed" : "running",
    } : null,
    completeManaged: (owner) => { terminals.push(structuredClone(owner)); },
  });
  const emit = (method, params) => service.handle({ method, params: {
    threadId: run.threadId, turnId: run.turnId, ...params,
  } });
  const commentary = { id: "comment", type: "agentMessage", phase: "commentary", text: "Shared" };
  const first = { id: "part-a", type: "agentMessage", phase: "partial_answer" };
  const second = { id: "part-b", type: "agentMessage", phase: "partial_answer", text: "Shared" };
  const command = { id: "tool", type: "commandExecution", command: "git status", status: "completed" };
  await emit("item/completed", { item: commentary });
  await emit("item/started", { item: first });
  await emit("item/agentMessage/delta", { itemId: first.id, delta: "Shared" });
  await emit("item/completed", { item: { ...first, text: "Shared" } });
  await emit("item/started", { item: command });
  await emit("item/completed", { item: command });
  await emit("item/completed", { item: second });
  assert.equal(run.status, "running");
  assert.equal(run.responseText, "");
  assert.equal(run.responseItemId, null);
  assert.equal(terminals.length, 0);
  assert.deepEqual(run.activityGroups.map(group => [group.phase, group.sourceItemId, group.reasoning]), [
    ["commentary", "comment", "Shared"],
    ["partial_answer", "part-a", "Shared"],
    ["partial_answer", "part-b", "Shared"],
  ]);
  assert.equal(run.activityGroups[1].activities[0].id, "tool");

  const laterTool = { ...command, id: "later-tool" };
  await emit("item/completed", { item: { ...first, text: "Shared" } });
  await emit("item/completed", { item: laterTool });
  assert.equal(run.activityGroups[2].activities[0].id, laterTool.id);

  await emit("turn/completed", { turn: { id: run.turnId, status: "interrupted", items: [commentary, second] } });
  assert.equal(terminals.length, 1);
  assert.deepEqual(terminals[0].activityGroups.map(group => group.sourceItemId), ["comment", "part-a", "part-b"]);
  assert.equal(terminals[0].responseText, "");
});

test("omitted partial retains the native tool boundary and later tools in live and persisted history", async () => {
  const binding = { provider: "codex", threadId: "thread-thin", streamId: "stream-thin" };
  const turn = { id: "turn-thin", status: "interrupted" };
  const user = { id: "prompt", type: "userMessage", content: [{ type: "text", text: "Show progress." }] };
  const commentary = { id: "comment", type: "agentMessage", phase: "commentary", text: "Checking." };
  const partial = { id: "partial", type: "agentMessage", phase: "partial_answer", text: "Initial result." };
  const first = { id: "tool-a", type: "commandExecution", command: "first", status: "completed" };
  const second = { id: "tool-b", type: "commandExecution", command: "second", status: "completed" };
  const later = { id: "tool-d", type: "commandExecution", command: "later", status: "completed" };
  const newerSecond = { ...second, command: "updated second", status: "failed" };
  const nextCommentary = { ...commentary, id: "next-comment", text: "Next stage." };
  const nextActivity = { ...later, id: "tool-next", command: "next stage" };
  const full = { ...turn, items: [user, commentary, first, partial, second, nextActivity] };
  const firstThin = { ...turn, items: [user, commentary, first, second, nextActivity] };
  const thin = { ...turn, items: [user, commentary, first, newerSecond, later, nextCommentary, nextActivity] };
  const allGroups = codexTurnActivityGroups(full);
  const run = { ...binding, turnId: turn.id, activityGroups: structuredClone(allGroups) };
  const identities = groups => groups.map(group => [group.sourceItemId, group.activities.map(activity => activity.id)]);
  const expected = [
    ["comment", ["item:tool-a"]],
    ["partial", ["item:tool-b", "item:tool-d"]],
    ["next-comment", ["item:tool-next"]],
  ];
  const thinGroups = codexTurnActivityGroups(thin);
  const newTool = thinGroups[0].activities[1];
  assert.deepEqual(identities(replaceRunActivityGroups(run, codexTurnActivityGroups(firstThin))), identities(allGroups));
  const merged = replaceRunActivityGroups(run, thinGroups);
  assert.deepEqual(identities(merged), expected);
  assert.equal(merged[1].activities[0].status, newTool.status);
  assert.equal(merged[1].activities[0].detail, newTool.detail);
  assert.deepEqual(identities(thinGroups), [
    ["comment", ["item:tool-a", "item:tool-b", "item:tool-d"]],
    ["next-comment", ["item:tool-next"]],
  ]);

  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-thin-codex-"));
  const filePath = path.join(directory, "tasks.json");
  const task = { ...binding, projectRoot: directory };
  let store = new LocalTaskSyncStore({ filePath });
  try {
    await store.load();
    await store.recordHistory(task, codexThreadHistory([full]));
    await store.recordHistory(task, codexThreadHistory([firstThin]));
    await store.recordHistory(task, codexThreadHistory([thin]));
    store.close();
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    const persisted = store.history(task)[0].activityGroups;
    assert.deepEqual(identities(persisted), expected);
    assert.equal(persisted[1].activities[0].status, newTool.status);
    assert.equal(persisted[1].activities[0].detail, newTool.detail);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("first late native partial remains visible without displacing the explicit final", async () => {
  const run = { provider: "codex", threadId: "thread-late", turnId: "turn-late", status: "running" };
  const service = createService(run, { upsertReasoningBlock: upsertRunReasoningBlock });
  const final = { id: "final", type: "agentMessage", phase: "final_answer", text: "Final answer." };
  const partial = { id: "later-partial", type: "agentMessage", phase: "partial_answer", text: "Earlier result." };
  const nativeComplete = item => service.handle({ method: "item/completed", params: {
    threadId: run.threadId, turnId: run.turnId, item,
  } });
  await nativeComplete(final);
  await nativeComplete(partial);
  assert.equal(run.status, "running");
  assert.equal(run.responseText, final.text);
  assert.equal(run.responseItemId, final.id);
  assert.deepEqual(run.activityGroups.map(group => [group.sourceItemId, group.phase, group.reasoning]), [
    [partial.id, partial.phase, partial.text],
  ]);

  const row = (type, payload) => JSON.stringify({ type, payload });
  const rawItem = item => row("response_item", {
    type: "message", role: "assistant", id: item.id, phase: item.phase,
    internal_chat_message_metadata_passthrough: { turn_id: run.turnId },
    content: [{ type: "output_text", text: item.text }],
  });
  const activity = parseCodexRolloutActivity([
    row("event_msg", { type: "task_started", turn_id: run.turnId }),
    rawItem(final), rawItem(partial),
  ].join("\n"));
  assert.equal(activity.latestAgentMessages[run.turnId].id, final.id);
  assert.equal(activity.activityGroups[run.turnId][0].sourceItemId, partial.id);
});
