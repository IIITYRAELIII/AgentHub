import assert from "node:assert/strict";
import { CommandTraceService } from "../../../src/application/command-trace-service.mjs";
import { providerConnectionView } from "../../../src/domain/provider-turn-connection.mjs";
import test from "node:test";
import { CodexUsageTracker } from "../../../src/providers/codex/codex-usage-tracker.mjs";
import { CodexEventService } from "../../../src/providers/codex/codex-event-service.mjs";
import { ContextCompactionTracker, isContextCompactionItem } from "../../../src/providers/codex/context-compaction-tracker.mjs";
import { appendRunActivity, codexItemActivity, upsertRunReasoningBlock, replaceRunActivityGroups } from "../../../src/domain/run-activity.mjs";
import { responseAnnotationTargetAtIndex } from "../../../src/domain/codex-response-annotation.mjs";
import {
  codexTraceEntry, parseCodexRolloutActivity, readCodexRolloutActivityOnCurrentThread,
} from "../../../src/providers/codex/codex-rollout-activity.mjs";
import { codexThreadHistory, codexTurnActivityGroups } from "../../../src/application/task-history.mjs";
import { LocalTaskSyncStore } from "../../../src/infrastructure/persistence/task-sync-store.mjs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  TaskRunRegistry, markProviderTurnAccepted, markProviderTurnRequested, providerTurnTelemetrySnapshot,
} from "../../../src/domain/task-runs.mjs";
import { EventEmitter, once } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { CodexAppServerTransport } from "../../../src/providers/codex/codex-app-server-transport.mjs";
import { observer, row } from "./codex-rollout-answer.fixture.mjs";
import {
  createCodexGeneratedImageCapture, createCodexTerminalAttachmentResolver,
} from "../../../src/providers/codex/codex-terminal-attachments.mjs";
import { createCodexAssistantAttachmentImporter } from "../../../src/providers/codex/codex-assistant-attachments.mjs";
import { CodexRunFinalizer } from "../../../src/providers/codex/codex-run-finalizer.mjs";
import { TerminalTurnCommitService } from "../../../src/application/terminal-turn-commit-service.mjs";
import { ProviderTurnTerminalStore } from "../../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { CommandTraceWorkerStore } from "../../../src/infrastructure/persistence/command-trace-worker-store.mjs";
import { ManagedRunHistoryService } from "../../../src/application/managed-run-history-service.mjs";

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

test("standalone browser completion remains visible as live and recorded Codex commentary", async () => {
  const marker = '::browser-complete{title="Checked browser access"}';
  const fenced = "\x60\x60\x60text\n" + marker + "\n\x60\x60\x60";
  const inline = "\x60" + marker + "\x60";
  const quotedTitle = '::browser-complete{title="Checked \\"Browser\\" access"}';
  const items = [
    { type: "agentMessage", id: "ordinary", phase: "commentary", text: "Checking browser access." },
    { type: "agentMessage", id: "control", phase: "commentary", text: marker },
    { type: "agentMessage", id: "control-escaped", phase: "commentary", text: quotedTitle },
    { type: "agentMessage", id: "fenced", phase: "commentary", text: fenced },
    { type: "agentMessage", id: "inline", phase: "commentary", text: inline },
    { type: "agentMessage", id: "indented", phase: "commentary", text: "    " + marker },
    { type: "agentMessage", id: "prose", phase: "commentary", text: marker + "\n\nOrdinary text." },
    { type: "agentMessage", id: "partial", phase: "partial_answer", text: "Partial answer." },
    { type: "agentMessage", id: "final", phase: "final_answer", text: "Final answer." },
  ];
  const [ordinary, control, , , , , prose] = items;
  const run = { id: "run", provider: "codex", threadId: "thread", turnId: "turn", status: "running" };
  const service = createService(run, { upsertReasoningBlock: upsertRunReasoningBlock });
  const send = (method, params) => service.handle({ method, params: { threadId: "thread", turnId: "turn", ...params } });
  await send("item/completed", { item: ordinary });
  await send("item/started", { item: { type: control.type, id: control.id, phase: control.phase } });
  let streamed = "";
  for (const delta of [":", ":browser-", 'complete{title="Checked ', 'browser access"}']) {
    streamed += delta;
    await send("item/agentMessage/delta", { itemId: control.id, delta });
    assert.equal(run.responseItemId, control.id);
    assert.equal(run.responseText, streamed);
  }
  await send("item/completed", { item: control });
  assert.equal(run.activityGroups.find(group => group.sourceItemId === control.id).reasoning, marker);
  for (const item of items.slice(2)) await send("item/completed", { item });
  assert.equal(run.responseItemId, "final");
  assert.equal(run.responseText, "Final answer.");
  const expectedGroups = ["ordinary", "control", "control-escaped", "fenced", "inline", "indented", "prose", "partial"];
  assert.deepEqual(run.activityGroups.map(group => group.sourceItemId),
    expectedGroups);
  assert.equal(run.activityGroups.find(group => group.sourceItemId === "prose").reasoning, prose.text);

  const turn = { id: "turn", status: "completed", items: [
    { type: "userMessage", id: "user", content: [{ type: "text", text: "Check browser access." }] },
    ...items,
  ] };
  const groups = codexTurnActivityGroups(turn);
  assert.deepEqual(groups.map(group => group.sourceItemId), expectedGroups);
  assert.equal(groups.find(group => group.sourceItemId === control.id).reasoning, marker);
  const [history] = codexThreadHistory([turn]);
  assert.equal(history.messages.find(message => message.itemId === control.id).text, marker);
  assert.equal(history.answer, "Final answer.");
  const recordFor = item => ({ type: "response_item", payload: { type: "message", role: "assistant",
    phase: item.phase, id: item.id, content: [{ type: "output_text", text: item.text }] } });
  const rollout = recordFor(control);
  const before = JSON.stringify(rollout);
  assert.equal(codexTraceEntry(rollout).reasoning, marker);
  assert.equal(JSON.stringify(rollout), before);
  assert.deepEqual(items.map(item => codexTraceEntry(recordFor(item))?.sourceItemId).filter(Boolean), expectedGroups);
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
    assert.equal(responseAnnotationTargetAtIndex(run.activityGroups[0].responseAnnotationTarget, 1).clientUserMessageId, "client-A");
    assert.equal(responseAnnotationTargetAtIndex(run.activityGroups[1].responseAnnotationTarget, 1).unresolved, true);
    assert.equal(run.activityGroups[0].reasoning, 'A :agent-annotation{index="1"}',
      "native commentary retains the original provider source for the existing citation projection");
    const recovered = {}; replaceRunActivityGroups(recovered, run.activityGroups);
    assert.deepEqual(recovered.activityGroups, run.activityGroups);
    const task = { provider: "codex", threadId: "thread", projectRoot: directory };
    store = new LocalTaskSyncStore({ filePath }); await store.load();
    await store.recordHistory(task, [{ id: "turn", prompt: "Check", answer: "", active: true, activityGroups: run.activityGroups }]);
    store.close(); store = new LocalTaskSyncStore({ filePath }); await store.load();
    const [reopenedA, reopenedB] = store.history(task)[0].activityGroups;
    assert.equal(responseAnnotationTargetAtIndex(reopenedA.responseAnnotationTarget, 1).clientUserMessageId, "client-A");
    assert.equal(responseAnnotationTargetAtIndex(reopenedB.responseAnnotationTarget, 1).unresolved, true);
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

for (const classes of [[false, false], [true, true], [true, false, false, true, true],
  [false, true, true, false, false], [true, false, true, false, true, false]]) {
  test(`one drain preserves same-item replay/live segments ${classes.map((value) => value ? "replay" : "live").join("->")}`, { timeout: 5_000 }, async () => {
    const run = { id: "mixed-run", provider: "codex", threadId: "thread-1", turnId: "turn-1", status: "running" };
    markProviderTurnAccepted(run, { turnId: run.turnId });
    const service = createService(run);
    const seen = [];
    const errors = [];
    const child = Object.assign(new EventEmitter(), { pid: 123,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const transport = new CodexAppServerTransport({ spawnProcess: async () => child,
      createInterfaceImpl: createInterface,
      stopProcessTree: async () => true, onStderr: () => {}, onMessageError: (error) => errors.push(error),
      onMessage: async (message) => {
        const handling = service.handle(message);
        seen.push({ replay: message.params.agentHubHydrationReplay === true, delta: message.params.delta,
          firstContent: run.providerStart.firstContentAtMs ?? null });
        await handling;
      },
    });
    const expected = [];
    let firstLiveAt;
    try {
      await transport.start();
      for (const [index, replay] of classes.entries()) {
        const delta = `part-${index};`;
        const previous = expected.at(-1);
        if (previous?.replay === replay) previous.delta += delta;
        else expected.push({ replay, delta });
        const message = { method: "item/agentMessage/delta", params: {
          threadId: run.threadId, turnId: run.turnId, itemId: "same-answer", delta,
        } };
        if (replay) {
          const written = new Promise((resolve) => child.stdin.once("data", (chunk) => resolve(JSON.parse(String(chunk).trim()))));
          const reading = transport.readThread(run.threadId, { fresh: true, includeTurns: false, applySnapshot: async () => {} });
          const rpc = await written;
          child.stdout.write(`${JSON.stringify(message)}\n${JSON.stringify({ id: rpc.id, result: { thread: { id: run.threadId } } })}\n`);
          await reading;
        } else {
          firstLiveAt ??= Date.now();
          child.stdout.write(`${JSON.stringify(message)}\n`);
        }
      }
      assert.equal(seen.length, 0, "actual hydration flushes and fresh deltas are queued before the same scheduled drain");
      await new Promise(setImmediate);
      assert.deepEqual(errors, []);
      assert.deepEqual(seen.map(({ replay, delta }) => ({ replay, delta })), expected,
        "coalescing preserves every provenance transition and its order instead of relabelling mixed text");
      assert.equal(run.responseText, classes.map((_value, index) => `part-${index};`).join(""));
      if (firstLiveAt === undefined) assert.equal(run.providerStart.firstContentAtMs ?? null, null);
      else assert.ok(run.providerStart.firstContentAtMs >= firstLiveAt);
      if (classes[0]) assert.equal(seen[0].firstContent, null, "the initial replay segment cannot invent a fresh receipt");
    } finally { child.emit("exit", 0, null); }
  });
}

for (const method of ["item/completed", "turn/completed"]) {
  for (const hydration of [false, true]) {
    test(`${hydration ? "hydrated" : "ordinary"} ${method} preserves completion without fabricating replay receipt`, { timeout: 5_000 }, async () => {
      const run = { id: "completion-run", provider: "codex", threadId: "thread-1", turnId: "turn-1", status: "running" };
      markProviderTurnAccepted(run, { turnId: run.turnId });
      let completed = 0;
      const service = createService(run, {
        forEvent: ({ threadId, turnId }) => threadId === run.threadId && turnId === run.turnId ? run : null,
        completeManaged: async () => { completed += 1; },
      });
      const child = Object.assign(new EventEmitter(), { pid: 123,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      let delivered;
      let deliveryError;
      const delivery = new Promise((resolve, reject) => { delivered = resolve; deliveryError = reject; });
      let replay;
      const transport = new CodexAppServerTransport({ spawnProcess: async () => child,
        stopProcessTree: async () => true, onStderr: () => {}, onMessageError: deliveryError,
        onMessage: async (message) => {
          try { replay = message.params.agentHubHydrationReplay; await service.handle(message); delivered(); }
          catch (error) { deliveryError(error); }
        },
      });
      const item = { id: "answer", type: "agentMessage", phase: "final_answer", text: "Synthetic completed answer" };
      const message = { method, params: { threadId: run.threadId,
        ...(method === "turn/completed" ? { turn: { id: run.turnId, status: "completed", items: [item] } }
          : { turnId: run.turnId, item }),
      } };
      let reading;
      try {
        await transport.start();
        const before = Date.now();
        if (hydration) {
          const request = new Promise((resolve) => child.stdin.once("data", (chunk) => resolve(JSON.parse(String(chunk).trim()))));
          reading = transport.readThread(run.threadId, { fresh: true, includeTurns: false, applySnapshot: async () => {} });
          const rpc = await request;
          child.stdout.write(`${JSON.stringify(message)}\n${JSON.stringify({ id: rpc.id, result: { thread: { id: run.threadId, turns: [] } } })}\n`);
          await reading;
        } else child.stdout.write(`${JSON.stringify(message)}\n`);
        await delivery;
        assert.equal(replay === true, hydration, "actual hydration provenance survives the ordinary notification drain");
        if (hydration) {
          assert.equal(run.providerStart.firstContentAtMs ?? null, null);
          assert.equal(run.providerStart.firstVisibleAtMs ?? null, null);
          assert.equal(run.providerStart.firstEventAt ?? null, null);
        } else {
          assert.ok(run.providerStart.firstContentAtMs >= before);
          assert.ok(run.providerStart.firstVisibleAtMs >= before);
          assert.ok(Date.parse(run.providerStart.firstEventAt) >= before);
        }
        assert.equal(run.responseText, item.text, "replay classification does not discard completed content");
        assert.equal(completed, method === "turn/completed" ? 1 : 0, "terminal lifecycle still reaches its existing owner");
      } finally {
        child.emit("exit", 0, null);
        await Promise.allSettled([reading]);
      }
    });
  }
}

for (const method of ["item/started", "item/completed", "turn/completed"]) {
  test(`delayed provider timestamp on ${method} cannot backdate the Hub first-event trace`, async () => {
    const run = { id: "receive-run", provider: "codex", threadId: "thread-1", turnId: "turn-1", status: "running",
      clientUserMessageId: "original-command", streamId: "stream-1" };
    markProviderTurnAccepted(run, { turnId: run.turnId });
    const service = createService(run);
    const before = Date.now();
    const providerTime = before - 60_000;
    const item = { id: "answer", type: "agentMessage", phase: "final_answer", text: "Synthetic answer" };
    await service.handle({ method, params: { threadId: run.threadId,
      ...(method === "turn/completed" ? { turn: { id: run.turnId, status: "completed", items: [item] } }
        : { turnId: run.turnId, item }),
      ...(method === "item/started" ? { startedAtMs: providerTime } : { completedAtMs: providerTime }),
    } });
    const receivedBy = Date.now();
    const spans = [];
    const history = [];
    const owner = new ManagedRunHistoryService({
      taskSyncStore: { history: () => history, recordHistory: async () => {}, save: async () => {} },
      mergeActiveHistory: (target, input) => target.push({ id: input.turnId, messages: [] }),
      hubExecutionOwner: "hub", nowIso: () => new Date().toISOString(), nowMs: Date.now,
      commandTrace: { recordBestEffort: (span) => spans.push(span) },
    });
    const result = await owner.persist(run, { active: false, status: "completed", terminalRevision: 1 });
    assert.equal(result.failed, undefined);
    const first = spans.find((span) => span.stage === "first-event");
    assert.equal(first.commandId, run.clientUserMessageId);
    assert.deepEqual(first.metadata, { provider: "codex", threadId: run.threadId, turnId: run.turnId,
      runId: run.id, streamId: run.streamId, boundary: "hub-received" });
    assert.ok(first.observedAtMs >= before && first.observedAtMs <= receivedBy,
      "Hub receipt is measured at handler entry, not supplied provider time or later history persistence");
    if (method === "turn/completed") assert.equal(run.providerStart.completedAtMs, providerTime,
      "the existing provider lifecycle clock is not replaced by the receipt clock");
  });
}

test("ordinary coalesced transport deltas reach real content telemetry instead of being classified as hydration replay", { timeout: 5_000 }, async () => {
  const run = { id: "coalesced-run", provider: "codex", threadId: "thread-1", turnId: "turn-1", status: "running" };
  markProviderTurnAccepted(run, { turnId: run.turnId });
  const service = createService(run);
  const child = Object.assign(new EventEmitter(), { pid: 123,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  let delivered;
  let deliveryError;
  const delivery = new Promise((resolve, reject) => { delivered = resolve; deliveryError = reject; });
  const transport = new CodexAppServerTransport({ spawnProcess: async () => child,
    stopProcessTree: async () => true, onStderr: () => {},
    onMessage: async (message) => { try { await service.handle(message); delivered(); } catch (error) { deliveryError(error); } },
  });
  try {
    await transport.start();
    const before = Date.now();
    child.stdout.write(["First", " second"].map((delta) => JSON.stringify({ method: "item/agentMessage/delta",
      params: { threadId: run.threadId, turnId: run.turnId, itemId: "answer-1", delta },
    })).join("\n") + "\n");
    await delivery;
    assert.equal(run.responseText, "First second");
    assert.ok(run.providerStart.firstContentAtMs >= before);
    assert.ok(run.providerStart.firstVisibleAtMs >= before);
  } finally { child.emit("exit", 0, null); }
});

test("completed-only provider text records Hub receipt without inventing client paint", async () => {
  const run = { id: "run-1", provider: "codex", threadId: "thread-1", turnId: "turn-1", status: "running" };
  markProviderTurnAccepted(run, { turnId: run.turnId, acceptedAt: Date.now() - 255_000 });
  let saved = 0;
  const service = createService(run, { saveState: async () => { saved += 1; } });
  const before = Date.now();
  await service.handle({ method: "item/completed", params: { threadId: run.threadId, turnId: run.turnId,
    completedAtMs: before - 60_000,
    item: { id: "commentary", type: "agentMessage", phase: "commentary", text: "Synthetic commentary" } } });
  const first = run.providerStart.firstContentAtMs;
  assert.ok(first >= before && first <= Date.now(), "record local receipt, not provider-supplied completion time");
  assert.equal(run.providerStart.firstVisibleAtMs, undefined, "commentary receipt is not answer receipt or browser paint");
  await service.handle({ method: "item/completed", params: { threadId: run.threadId, turnId: run.turnId,
    item: { id: "answer", type: "agentMessage", phase: "final_answer", text: "Synthetic final" } } });
  assert.equal(run.providerStart.firstContentAtMs, first);
  assert.ok(run.providerStart.firstVisibleAtMs >= first);
  assert.ok(saved > 0, "first-content evidence survives normal runtime state persistence");
  const telemetry = providerTurnTelemetrySnapshot(run);
  assert.equal(telemetry.runId, run.id);
  assert.equal(telemetry.turnId, run.turnId);
  assert.equal(Object.hasOwn(telemetry, "clientPaintAtMs"), false);
  const preserved = structuredClone(run.providerStart);
  for (const params of [
    { turnId: "foreign", item: { id: "foreign", type: "agentMessage", text: "Foreign text" } },
    { turnId: run.turnId, agentHubHydrationReplay: true, item: { id: "replay", type: "agentMessage", text: "Replay text" } },
  ]) {
    await service.handle({ method: "item/completed", params });
  }
  assert.equal(run.providerStart.firstContentAtMs, preserved.firstContentAtMs);
  assert.equal(run.providerStart.firstVisibleAtMs, preserved.firstVisibleAtMs);
});

test("first receipts in two Codex streams survive failed run persistence without tracing deltas", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-codex-receipts-"));
  const databaseFile = path.join(directory, "traces.sqlite");
  const store = new CommandTraceWorkerStore({ databaseFile });
  const commandTrace = new CommandTraceService({ store });
  let reopened;
  t.after(async () => {
    await store.close();
    await reopened?.close();
    await rm(directory, { recursive: true, force: true });
  });
  await store.initialize();

  for (const key of ["alpha", "beta"]) {
    const run = { id: `run-${key}`, streamId: `stream-${key}`, provider: "codex",
      threadId: `thread-${key}`, turnId: `turn-${key}`, clientUserMessageId: `command-${key}`, status: "running" };
    markProviderTurnAccepted(run, { turnId: run.turnId });
    const service = createService(run, { commandTrace, saveState: async () => { throw new Error("disk failed"); } });
    const params = { threadId: run.threadId, turnId: run.turnId, itemId: "answer", delta: "synthetic private text" };
    await service.handle({ method: "item/agentMessage/delta", params: { ...params, agentHubHydrationReplay: true } });
    assert.deepEqual(await store.readCommandTimeline(run.clientUserMessageId), []);
    for (let i = 0; i < 300; i++) await service.handle({ method: "item/agentMessage/delta", params });
    const live = await store.readCommandTimeline(run.clientUserMessageId);
    assert.deepEqual(live.map(span => span.stage).sort(), ["first-content", "first-event", "first-visible"]);
    // The same first-receipt evidence can be replayed by the history owner.
    const history = new ManagedRunHistoryService({
      taskSyncStore: { history: () => [], recordHistory: async () => {} },
      mergeActiveHistory: (target, input) => target.push({ id: input.turnId, messages: [] }),
      hubExecutionOwner: "hub", nowIso: () => new Date().toISOString(), nowMs: Date.now, commandTrace,
    });
    assert.equal((await history.persist(run, { active: false, status: "completed" })).failed, undefined);
  }
  await store.close();
  reopened = new CommandTraceWorkerStore({ databaseFile });
  await reopened.initialize();
  for (const key of ["alpha", "beta"]) {
    const spans = (await reopened.readCommandTimeline(`command-${key}`)).filter(span => span.stage.startsWith("first-"));
    assert.deepEqual(spans.map(span => span.stage).sort(), ["first-content", "first-event", "first-visible"]);
    assert.ok(spans.every(({ metadata }) => metadata.threadId === `thread-${key}`
      && metadata.turnId === `turn-${key}` && metadata.streamId === `stream-${key}`));
    assert.doesNotMatch(JSON.stringify(spans), /private text|disk failed/u);
  }
});

for (const method of ["item/completed", "turn/completed"]) {
  test(`${method} retains an exact partial answer phase when the completion leaves it out`, async () => {
    const run = { id: "partial-run", provider: "codex", threadId: "thread-1", turnId: "turn-1", status: "running" };
    markProviderTurnAccepted(run, { turnId: run.turnId });
    let terminalItem;
    const service = createService(run, { completeManaged: async (_run, { eventTurn }) => {
      terminalItem = eventTurn.items[0];
    } });
    const identity = { threadId: run.threadId, turnId: run.turnId };
    const item = { id: "partial", type: "agentMessage" };
    await service.handle({ method: "item/started", params: {
      ...identity, item: { ...item, text: "", phase: "partial_answer" },
    } });
    const completed = { ...item, text: "Intermediate provider text" };
    await service.handle({ method, params: {
      ...identity,
      ...(method === "item/completed" ? { item: completed } : {
        turn: { id: run.turnId, status: "completed", items: [completed] },
      }),
    } });
    assert.ok(run.providerStart.firstContentAtMs > 0);
    assert.equal(run.providerStart.firstVisibleAtMs, undefined);
    assert.equal(run.responseItems.find((message) => message.id === item.id)?.phase, "partial_answer");
    assert.equal(run.responseText, "");
    assert.equal(completed.phase, undefined, "do not rewrite the provider event");
    if (method === "turn/completed") assert.equal(terminalItem?.phase, "partial_answer");
  });
}

test("terminal-only text fills missing receive milestones before terminal telemetry is committed", async () => {
  const run = { id: "run-terminal", provider: "codex", threadId: "thread-1", turnId: "terminal-only", status: "running" };
  markProviderTurnAccepted(run, { turnId: run.turnId });
  let committed;
  const service = createService(run, { completeManaged: async () => { committed = providerTurnTelemetrySnapshot(run); } });
  const before = Date.now();
  await service.handle({ method: "turn/completed", params: { threadId: run.threadId,
    turn: { id: run.turnId, status: "completed", items: [
      { id: "answer", type: "agentMessage", phase: "final_answer", text: "Terminal only" },
    ] } } });
  assert.ok(committed.firstContentAtMs >= before);
  assert.ok(committed.firstVisibleAtMs >= before);
  assert.equal(committed.finalPhase, "completed");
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

test("live reply placement follows first native occurrences independently of phase and steer acknowledgement", async () => {
  const threadId = "thread-exchange";
  const turnId = "turn-exchange";
  const run = { threadId, turnId, status: "running", userMessages: [] };
  const service = createService(run, { upsertReasoningBlock: upsertRunReasoningBlock });
  const notify = (method, params) => service.handle({ method, params: { threadId, turnId, ...params } });
  const user = (id, text) => ({ id, type: "userMessage", content: [{ type: "text", text }] });
  const reply = (id, text, phase) => ({ id, type: "agentMessage", text, phase });
  const observe = (kind, item) => notify(`item/${kind}`, { item });
  const root = user("root", "Start");
  const firstSteer = user("steer-one", "Clarify this");
  const secondSteer = user("steer-two", "Clarify more");
  const before = reply("prior", "Prior reply");
  const asyncReply = { ...reply("async", "Delivered reply", "final_answer"), delivery: "async" };
  const after = reply("after", "Reply to clarification", "partial_answer");
  const known = reply("known", "Reply to acknowledged clarification", "commentary");

  await observe("completed", root);
  run.userMessages.push({ role: "user", itemId: root.id });
  await observe("started", before);
  await notify("item/agentMessage/delta", { itemId: before.id, delta: "Prior reply" });
  await observe("started", firstSteer);
  run.userMessages.push({ role: "user", itemId: firstSteer.id });
  await observe("completed", { ...before, phase: "commentary" });
  assert.deepEqual(run.activityGroups[0].exchangeAfterUser, { itemId: root.id });

  await observe("completed", asyncReply);
  assert.equal(run.status, "running");
  const delivery = run.activityGroups.find(group => group.sourceItemId === asyncReply.id);
  assert.deepEqual(delivery?.exchangeAfterUser, { itemId: firstSteer.id });

  await observe("completed", secondSteer);
  await observe("completed", firstSteer);
  await observe("completed", asyncReply);
  assert.equal(run.activityGroups.filter(group => group.sourceItemId === asyncReply.id).length, 1);
  assert.deepEqual(run.activityGroups.find(group => group.sourceItemId === asyncReply.id).nativeOrder, delivery.nativeOrder);
  await observe("started", after);
  assert.deepEqual(run.activityGroups[2].exchangeAfterUser, { itemId: secondSteer.id });
  run.userMessages.push({ role: "user", itemId: secondSteer.id });
  await observe("completed", after);
  await observe("started", known);
  await observe("completed", known);
  assert.deepEqual(run.activityGroups[3].exchangeAfterUser, { itemId: secondSteer.id });

  const record = (type, payload) => JSON.stringify({ type, payload });
  const rolloutItem = (item, role) => record("response_item", {
    type: "message", id: item.id, role, phase: item.phase,
    content: item.content ?? [{ type: "output_text", text: item.text }],
    internal_chat_message_metadata_passthrough: { turn_id: turnId },
  });
  const rollout = parseCodexRolloutActivity([
    record("event_msg", { type: "task_started", turn_id: turnId }),
    rolloutItem(root, "user"),
    rolloutItem({ ...before, phase: "commentary" }, "assistant"),
    rolloutItem(firstSteer, "user"),
    record("event_msg", { type: "item_completed", turn_id: turnId,
      item: { ...asyncReply, type: "AgentMessage", content: [{ type: "Text", text: asyncReply.text }] } }),
    rolloutItem(secondSteer, "user"),
    rolloutItem(after, "assistant"), rolloutItem(known, "assistant"),
  ].join("\n") + "\n");
  const placement = groups => groups.map(group => [group.sourceItemId, group.exchangeAfterUser?.itemId]);
  assert.deepEqual(placement(run.activityGroups), placement(rollout.activityGroups[turnId]));
});

test("live tools keep the exact predecessor of their first native occurrence", async () => {
  const threadId = "thread-timeline";
  const turnId = "turn-timeline";
  const run = { provider: "codex", threadId, turnId, status: "running" };
  const service = createService(run, {
    appendActivity: appendRunActivity, upsertReasoningBlock: upsertRunReasoningBlock, itemActivity: codexItemActivity,
  });
  const notify = (method, params) => service.handle({ method, params: { threadId, turnId, ...params } });
  const user = (id) => ({ id, type: "userMessage", content: [{ type: "text", text: id }] });
  const tool = (id) => ({ id, type: "commandExecution", command: id });
  const reasoning = { id: "reasoning", type: "reasoning", summary: [] };
  await notify("item/started", { item: user("root") });
  await notify("item/started", { item: reasoning });
  await notify("item/started", { item: tool("first-tool") });
  await notify("item/started", { item: user("steer") });
  await notify("item/completed", { item: tool("first-tool") });
  await notify("item/started", { item: tool("second-tool") });
  await notify("item/reasoning/summaryTextDelta", { itemId: "reasoning", delta: "Visible summary" });
  await notify("item/completed", { item: tool("completion-without-start") });
  const positions = (groups) => new Map(groups.flatMap(group => group.activities).map(activity => [activity.id, activity]));
  const activities = positions(run.activityGroups);
  assert.equal(activities.get("item:first-tool").status, "completed");
  assert.deepEqual(activities.get("item:first-tool").exchangeAfterUser, { itemId: "root" });
  assert.deepEqual(activities.get("item:second-tool").exchangeAfterUser, { itemId: "steer" });
  assert.equal(activities.get("item:completion-without-start").exchangeAfterUser, undefined);
  const summary = run.activityGroups.find(group => group.sourceItemId === reasoning.id);
  assert.deepEqual(summary.exchangeAfterUser, { itemId: "root" });
  assert.equal(summary.nativeOrder.sequence, activities.get("item:second-tool").nativeOrder.sequence);
  assert.ok(summary.nativeOrder.index < activities.get("item:first-tool").nativeOrder.index);
  assert.ok(activities.get("item:first-tool").nativeOrder.index < activities.get("item:second-tool").nativeOrder.index);
  assert.equal(activities.get("item:completion-without-start").nativeOrder, undefined);

  const retained = codexTurnActivityGroups({ id: turnId, items: [
    user("root"), tool("first-tool"), user("steer"), tool("second-tool"),
  ] });
  assert.deepEqual(retained.flatMap(group => group.activities).map(activity => activity.exchangeAfterUser?.itemId),
    ["root", "steer"]);

  const responseRow = (item) => row("response_item", {
    ...item, internal_chat_message_metadata_passthrough: { turn_id: turnId },
  });
  const rollout = parseCodexRolloutActivity(row("event_msg", { type: "task_started", turn_id: turnId })
    + responseRow({ ...user("root"), type: "message", role: "user" })
    + responseRow({ type: "function_call", id: "first-tool", name: "first-tool" })
    + responseRow({ ...user("steer"), type: "message", role: "user" })
    + responseRow({ type: "function_call", id: "second-tool", name: "second-tool" })
    + responseRow({ type: "reasoning", id: reasoning.id, summary: [{ type: "summary_text", text: "Visible full summary" }] }));
  const observed = rollout.activityGroups[turnId];
  assert.deepEqual(observed.find(group => group.sourceItemId === reasoning.id).exchangeAfterUser, { itemId: "steer" });
  const readSnapshot = observer(async () => rollout);
  const applyObservation = (target, activityGroups, owner = {}) => readSnapshot.applyObserved(target, {
    provider: "codex", threadId, turnId, active: true, activityGroups, ...owner,
  });
  const liveEvidence = structuredClone(run.activityGroups);
  for (const owner of [{ threadId: "foreign-thread" }, { turnId: "foreign-turn" }, { turnId: undefined }]) {
    const other = { ...run, activityGroups: structuredClone(liveEvidence) };
    applyObservation(other, observed, owner);
    assert.equal(other.activityGroups.find(group => group.sourceItemId === reasoning.id).nativeOrder, undefined);
  }
  const ambiguous = structuredClone(observed);
  const observedTool = positions(ambiguous).get("item:second-tool");
  ambiguous.at(-1).activities.push({ ...observedTool });
  const withDuplicate = { ...run, activityGroups: structuredClone(liveEvidence) };
  applyObservation(withDuplicate, ambiguous);
  assert.equal(positions(withDuplicate.activityGroups).get("item:second-tool").nativeOrder, undefined);
  const fallback = parseCodexRolloutActivity(row("event_msg", { type: "task_started", turn_id: turnId })
    + responseRow({ type: "function_call", call_id: "second-tool", name: "second-tool" }));
  const withFallback = { ...run, activityGroups: structuredClone(liveEvidence) };
  applyObservation(withFallback, fallback.activityGroups[turnId]);
  assert.equal(positions(withFallback.activityGroups).get("item:second-tool").nativeOrder, undefined);

  const withoutFlatActivities = { ...run, activities: [], activityGroups: structuredClone(liveEvidence) };
  applyObservation(withoutFlatActivities, observed);
  const observedSummary = withoutFlatActivities.activityGroups.find(group => group.sourceItemId === reasoning.id);
  assert.equal(observedSummary.reasoning, "Visible full summary");
  assert.deepEqual(observedSummary.exchangeAfterUser, summary.exchangeAfterUser);
  assert.deepEqual(observedSummary.nativeOrder, summary.nativeOrder);
  assert.deepEqual(positions(withoutFlatActivities.activityGroups).get("item:second-tool").nativeOrder,
    activities.get("item:second-tool").nativeOrder);

  const restored = {};
  replaceRunActivityGroups(restored, withoutFlatActivities.activityGroups);
  const completed = { ...run, activityGroups: structuredClone(liveEvidence) };
  replaceRunActivityGroups(completed, retained);
  assert.deepEqual(positions(completed.activityGroups).get("item:second-tool").nativeOrder,
    activities.get("item:second-tool").nativeOrder);
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-native-trace-order-"));
  const filePath = path.join(directory, "task-sync.json");
  const databaseFile = path.join(directory, "task-sync.sqlite");
  const task = { provider: run.provider, threadId, projectRoot: directory };
  let store = new LocalTaskSyncStore({ filePath, databaseFile });
  try {
    await store.load();
    await store.recordHistory(task, [{ id: turnId, prompt: "Root", answer: "Final",
      activityGroups: restored.activityGroups }]);
    store.close();
    store = new LocalTaskSyncStore({ filePath, databaseFile });
    await store.load();
    await store.recordHistory(task, [{ id: turnId, prompt: "Root", answer: "Final",
      activityGroups: observed }]);
    store.close();
    store = new LocalTaskSyncStore({ filePath, databaseFile });
    await store.load();
    const groups = store.history(task)[0].activityGroups;
    assert.deepEqual(groups.find(group => group.sourceItemId === reasoning.id).nativeOrder, summary.nativeOrder);
    assert.deepEqual(positions(groups).get("item:second-tool").nativeOrder, activities.get("item:second-tool").nativeOrder);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("live reply keeps unknown placement after an unanchored first occurrence", async () => {
  const run = { threadId: "thread-gap", turnId: "turn-gap", status: "running", userMessages: [] };
  const service = createService(run, { upsertReasoningBlock: upsertRunReasoningBlock });
  const notify = (method, params) => service.handle({
    method, params: { threadId: run.threadId, turnId: run.turnId, ...params },
  });
  await notify("item/agentMessage/delta", { itemId: "reply", delta: "Text" });
  await notify("item/completed", {
    item: { type: "userMessage", id: "later", content: [{ type: "text", text: "Later" }] },
  });
  run.userMessages.push({ role: "user", itemId: "later" });
  await notify("item/completed", {
    item: { type: "agentMessage", id: "reply", text: "Text", phase: "final_answer", delivery: "async" },
  });
  await notify("item/completed", {
    item: { type: "agentMessage", id: "completion-only", text: "Another reply", phase: "partial_answer" },
  });
  await notify("item/completed", {
    agentHubHydrationReplay: true,
    item: { type: "agentMessage", id: "replayed-async", text: "Replayed reply", phase: "final_answer", delivery: "async" },
  });
  assert.equal(Object.hasOwn(run.activityGroups[0], "exchangeAfterUser"), false);
  assert.equal(Object.hasOwn(run.activityGroups[1], "exchangeAfterUser"), false);
  assert.equal(Object.hasOwn(run.activityGroups[2], "exchangeAfterUser"), false);
});

test("App Server stdout preserves delta ordering across live coalescing without granting it to hydration replay", { timeout: 15_000 }, async (t) => {
  for (const mode of ["same drain", "separate drains", "hydration replay"]) {
    await t.test(mode, async (scope) => {
      const run = { threadId: "thread-wire", turnId: "turn-wire", status: "running", userMessages: [] };
      const service = createService(run, { upsertReasoningBlock: upsertRunReasoningBlock });
      const child = new EventEmitter();
      child.pid = 321;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      const handled = [];
      let drained;
      const transport = new CodexAppServerTransport({
        spawnProcess: async () => child,
        stopProcessTree: async () => true,
        onMessage: message => {
          if (message.method === "test/drain") drained.resolve();
          else handled.push(service.handle(message));
        },
      });
      await transport.start();
      scope.after(() => transport.stop());
      const write = (...messages) => child.stdout.write(messages.map(message => JSON.stringify(message)).join("\n") + "\n");
      const frame = (method, params) => ({
        method, params: { threadId: run.threadId, turnId: run.turnId, ...params },
      });
      const user = id => frame("item/completed", {
        item: { id, type: "userMessage", content: [{ type: "text", text: id }] },
      });
      const flush = async () => {
        drained = Promise.withResolvers();
        write({ method: "test/drain" });
        await drained.promise;
        await Promise.all(handled.splice(0));
      };
      const delta = frame("item/agentMessage/delta", { itemId: "reply", delta: "Early" });
      const completion = frame("item/completed", {
        item: { id: "reply", type: "agentMessage", text: "Early reply", phase: "commentary" },
      });
      write(user("root"));
      await flush();
      if (mode === "hydration replay") {
        const outgoing = once(child.stdin, "data");
        const reading = transport.readThread(run.threadId, {
          fresh: true, includeTurns: false, applySnapshot: async () => {},
        });
        const [payload] = await outgoing;
        const { id } = JSON.parse(String(payload));
        write(delta, user("steer"), completion, { id, result: { thread: { id: run.threadId } } });
        await reading;
      } else if (mode === "separate drains") {
        write(delta);
        await flush();
        write(user("steer"), completion);
      } else {
        write(delta, user("steer"), completion);
      }
      await flush();
      assert.equal(run.activityGroups.length, 1);
      assert.equal(run.activityGroups[0].reasoning, "Early reply");
      assert.deepEqual(run.activityGroups[0].exchangeAfterUser,
        mode === "hydration replay" ? undefined : { itemId: "root" });
      if (mode === "hydration replay") {
        write(frame("item/agentMessage/delta", { itemId: "after-read", delta: "After read" }),
          frame("item/completed", {
            item: { id: "after-read", type: "agentMessage", text: "After read", phase: "commentary" },
          }));
        await flush();
        assert.equal(run.activityGroups[1].exchangeAfterUser, undefined);
      }
    });
  }
});

test("exact structured retry is persisted and cleared by response or terminal, foreign turn cannot alter it", async () => {
  const run = { provider: "codex", status: "running", turnId: "turn-network", threadId: "thread-network",
    responseText: "Partial response", providerStart: { turnId: "turn-network" } };
  let saves = 0;
  const service = createService(run, { saveState: async () => { saves++; } });
  const identity = { threadId: run.threadId, turnId: run.turnId };
  const retry = (message, scheme = "ws") => service.handle({ method: "error", params: { ...identity, willRetry: true,
    error: { message, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 504 } },
      additionalDetails: `upstream timed out; private provider detail, url: ${scheme}://fixture/v1/responses` } } });
  await retry("Reconnecting... 3/5");
  assert.equal(providerConnectionView(run).label, "Провайдер не ответил вовремя · Codex · Переподключение · попытка 3/5 · WebSocket");
  const revision = run.providerStart.connection.revision;
  await retry("Reconnecting... 3/5");
  assert.equal(run.providerStart.connection.revision, revision);
  assert.ok(run.providerStart.connection.sinceAt);
  assert.equal(JSON.stringify(run.providerStart).includes("private"), false);
  const warning = "Falling back from WebSockets to HTTPS transport. Private diagnostics.";
  await service.handle({ method: "warning", params: { threadId: run.threadId, message: warning } });
  assert.equal(run.providerStart.connection.revision, revision);
  await retry("Reconnecting... 1/5", "http");
  assert.match(providerConnectionView(run).label, /Перехожу на HTTP · попытка 1\/5 · WebSocket → HTTP/u);
  await service.handle({ method: "error", params: { threadId: run.threadId, turnId: "foreign", willRetry: false } });
  assert.equal(run.providerStart.connection.state, "switching-http");
  await service.handle({ method: "item/started", params: { ...identity, item: { id: "original-user", type: "userMessage" } } });
  assert.equal(run.providerStart.connection.state, "switching-http");
  await service.handle({ method: "item/plan/delta", params: { ...identity, itemId: "plan", delta: "continued" } });
  assert.equal(run.providerStart.connection, null);
  assert.equal(run.responseText, "Partial response");
  const resumedRevision = run.providerStart.connectionRevision;
  await retry("Reconnecting... 3/5");
  assert.equal(providerConnectionView(run), null);
  assert.equal(run.providerStart.connectionRevision, resumedRevision);
  await retry("Reconnecting... 4/5");
  assert.match(providerConnectionView(run).label, /попытка 4\/5 · WebSocket/u);
  await service.handle({ method: "error", params: { ...identity, willRetry: false } });
  assert.match(providerConnectionView(run).label, /уточняю исход хода/u);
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
