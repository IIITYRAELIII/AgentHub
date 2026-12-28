import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendFile, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";

import { TerminalTurnCommitService } from "../../../src/application/terminal-turn-commit-service.mjs";
import { TurnEndDeliveryService } from "../../../src/application/turn-end-delivery-service.mjs";
import { ProviderTurnTerminalStore } from "../../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { createCodexAssistantAttachmentImporter } from "../../../src/providers/codex/codex-assistant-attachments.mjs";
import {
  CODEX_TERMINAL_ATTACHMENT_TAIL_BYTES,
  codexTerminalAttachmentSources,
  createCodexTerminalAttachmentResolver,
} from "../../../src/providers/codex/codex-terminal-attachments.mjs";
import {
  parseCodexRolloutActivity,
  readCodexAttachmentRecoveryActivity,
  readCodexRolloutActivityOnCurrentThread,
} from "../../../src/providers/codex/codex-rollout-activity.mjs";
import { CodexLifecycleController } from "../../../src/providers/codex/codex-lifecycle-controller.mjs";
import { codexRolloutActivityScanDiagnostics } from "../../../src/providers/codex/codex-rollout-activity-worker-client.mjs";
import { handleCodexStopHook } from "../../../src/providers/codex/codex-stop-hook.mjs";
import { codexTurnUsageFromJsonl, readCodexTurnUsage } from "../../../src/providers/codex/codex-turn-usage.mjs";

test("historical recovery reuses available PNGs until a file changes or a late result arrives", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pending-images-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const attachmentRoot = path.join(root, "stored");
  const file = path.join(root, "history.jsonl");
  const sources = ["one.png", "two.png"].map(name => ({ type: "generated-path", value: path.join(root, name) }));
  await writeFile(file, "initial");
  for (const source of sources) await writeFile(source.value, "png");
  let reads = 0, imports = 0, available = 1, settled = 0;
  const importer = createCodexAssistantAttachmentImporter({ attachmentRoot, temporaryRoot: root, generatedImageRoot: root });
  const resolver = createCodexTerminalAttachmentResolver({
    knownRolloutPath: () => file,
    importAttachments(...args) { imports++; return importer(...args); },
    readAttachmentRecoveryActivity: () => {
      reads++;
      return {
        pendingGeneratedImageTurnIds: available === 1 ? ["turn"] : [],
        terminalStatusesByTurnId: { turn: "completed" },
        generatedImageSources: { turn: sources.slice(0, available) },
      };
    },
  });
  const recover = () => resolver({ historicalRecovery: true, threadId: "thread",
    generatedImageSources: sources.slice(0, 1) }, "turn", {
    verifySnapshotCompleteness: true, imageGenerationCount: 1, onSettled() { settled++; },
  });
  const first = await recover();
  assert.equal(first.length, 1);
  const initialImports = imports;
  assert.deepEqual(await recover(), first);
  assert.deepEqual({ reads, imports, settled }, { reads: 1, imports: initialImports, settled: 0 });
  const retained = path.join(attachmentRoot, first[0].id);
  await rm(retained);
  assert.deepEqual(await recover(), first);
  assert.equal((await stat(retained)).size, 3);
  assert.equal(reads, 2);
  await rm(sources[0].value);
  await rm(retained);
  assert.equal((await recover())[0].missing, true);
  await writeFile(sources[0].value, "returned");
  assert.deepEqual(await recover(), first);
  assert.equal((await stat(retained)).size, 8);
  assert.equal(reads, 4);
  available = 2;
  await appendFile(file, "late");
  assert.equal((await recover()).length, 2);
  assert.deepEqual({ reads, settled }, { reads: 5, settled: 1 });
});

test("terminal resolver imports all ideate outputs from a production-shaped rollout", async () => {
  const imported = [];
  const resolver = createCodexTerminalAttachmentResolver({
    knownRolloutPath: async () => "C:/rollout.jsonl",
    readRolloutActivity: async (_rolloutPath, options) => {
      assert.equal(options.freshnessMs, Number.POSITIVE_INFINITY);
      assert.equal(options.tailBytes, CODEX_TERMINAL_ATTACHMENT_TAIL_BYTES);
      assert.equal(options.reparseTail, true);
      const output = (savedPath) => ({
        type: "response_item",
        payload: {
          type: "function_call_output",
          output: [
            { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" },
            {
              type: "input_text",
              text: `Generated images are saved to C:/generated as ${savedPath} by default.`,
            },
          ],
          internal_chat_message_metadata_passthrough: { turn_id: "turn-ideate" },
        },
      });
      return parseCodexRolloutActivity([
        { type: "event_msg", payload: { type: "task_started", turn_id: "turn-ideate" } },
        output("C:/generated/one.png"),
        { type: "compacted", payload: { turn_id: "internal-compaction" } },
        output("C:/generated/two.png"),
        output("C:/generated/three.png"),
        { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-ideate", last_agent_message: "Три концепта Rain" } },
      ].map((entry) => JSON.stringify(entry)).join("\n"));
    },
    importAttachments: async (sources) => {
      imported.push(...sources);
      return sources.map((source) => ({
        id: `codex-generated-${source.value.split("/").at(-1)}`,
        name: "Изображение",
        type: "image/png",
      }));
    },
  });

  const attachments = await resolver({ threadId: "thread-1" }, "turn-ideate");

  assert.deepEqual(imported.map((source) => source.value), [
    "C:/generated/one.png",
    "C:/generated/two.png",
    "C:/generated/three.png",
  ]);
  assert.deepEqual(attachments.map((attachment) => attachment.id), [
    "codex-generated-one.png",
    "codex-generated-two.png",
    "codex-generated-three.png",
  ]);
});

test("live finalization uses its foreground rollout reader without enabling diagnostics", async () => {
  const calls = [];
  const completed = { finalMessages: { "turn-1": "Text" } };
  const resolver = createCodexTerminalAttachmentResolver({
    readRolloutActivity: async (_rolloutPath, options) => {
      calls.push(["background", options.reparseTail]);
      return completed;
    },
    readTerminalRolloutActivity: async (_rolloutPath, options, onTiming) => {
      calls.push(["foreground", options.reparseTail, onTiming]);
      return completed;
    },
    retryDelaysMs: [0],
  });
  const run = { threadId: "thread-1", rolloutPath: "C:/rollout.jsonl" };
  assert.deepEqual(await resolver(run, "turn-1", { foreground: true }), []);
  assert.deepEqual(await resolver({ ...run, historicalRecovery: true }, "turn-1"), []);
  assert.deepEqual(calls, [["foreground", true, undefined], ["background", true]]);
});

test("terminal repair recovers six outputs across the cold tail and preserves them after reopen", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-six-images-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const generatedRoot = path.join(root, "generated_images");
  const attachmentRoot = path.join(root, "attachments");
  const rollout = path.join(root, "rollout.jsonl");
  const threadId = "thread-six-images";
  const turnId = "turn-six-images";
  await mkdir(generatedRoot, { recursive: true });
  const imagePaths = Array.from({ length: 6 }, (_, index) => (
    path.join(generatedRoot, `exec-${index + 1}.png`)
  ));
  const expectedIds = imagePaths.map((source) => (
    `codex-generated-${createHash("sha256").update(path.resolve(source)).digest("hex")}.png`
  ));
  await Promise.all(imagePaths.map((file, index) => writeFile(file, `image-${index + 1}`)));
  const imageEvent = (savedPath, index) => ({
    timestamp: `2026-09-11T22:3${index}:00Z`,
    type: "event_msg",
    payload: {
      type: "item_completed",
      thread_id: threadId,
      turn_id: turnId,
      item: {
        type: "Extension",
        kind: "image_gen.generation",
        id: `exec-${index + 1}`,
        status: "completed",
        failure: null,
        savedPath,
      },
    },
  });
  const jsonl = (rows) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
  await writeFile(rollout, jsonl([
    ...imagePaths.slice(0, 3).map(imageEvent),
    { type: "response_item", payload: { type: "reasoning", summary: "x".repeat(
      CODEX_TERMINAL_ATTACHMENT_TAIL_BYTES + 1024,
    ) } },
    ...imagePaths.slice(3).map((savedPath, index) => imageEvent(savedPath, index + 3)),
    { timestamp: "2026-09-11T22:38:04Z", type: "event_msg",
      payload: { type: "task_complete", turn_id: turnId, last_agent_message: "Шесть" } },
  ]));

  const importAttachments = createCodexAssistantAttachmentImporter({
    attachmentRoot,
    temporaryRoot: root,
    generatedImageRoot: generatedRoot,
  });
  const partial = await importAttachments(imagePaths.slice(3).map((value) => ({
    type: "generated-path",
    value,
  })));
  const completion = {
    provider: "codex",
    threadId,
    turnId,
    status: "completed",
    finalAnswer: "Шесть",
    completedAt: "2026-09-11T22:38:04Z",
    imageGenerationCount: 6,
    responseAttachments: partial,
  };
  const firstTerminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir: root }),
  });
  const first = await firstTerminal.commit(completion, {
    run: {
      id: "run-six-images",
      streamId: "stream-six-images",
      userMessages: [{ role: "user", text: "Шесть концептов" }],
    },
  });
  const projected = [];
  const deliveryDependencies = {
    notifications: { values: () => [], markDelivered() {} },
    taskRuns: { forEvent: () => null },
    persistHistory: async (history) => { projected.push(structuredClone(history)); },
    projectTurn: async () => null,
    rememberLastMessage() {},
    rememberSeenTurn() {},
    saveState: async () => {},
    logger: { error() {} },
  };
  await new TurnEndDeliveryService({
    ...deliveryDependencies,
    terminalCommits: firstTerminal,
  }).deliverOutbox(first.outbox);

  const restartedTerminal = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir: root }),
  });
  const restartedDelivery = new TurnEndDeliveryService({
    ...deliveryDependencies,
    terminalCommits: restartedTerminal,
  });
  const resolver = createCodexTerminalAttachmentResolver({
    readRolloutActivity: readCodexRolloutActivityOnCurrentThread,
    importAttachments,
    retryDelaysMs: [0],
  });
  let resolutions = 0;
  let resolvedAttachments = [];
  const repair = () => restartedDelivery.reconcileResponseAttachments(completion, {
    expectedCount: 6,
    resolveAttachments: async () => {
      resolutions += 1;
      resolvedAttachments = await resolver({
        threadId,
        rolloutPath: rollout,
        historicalRecovery: true,
      }, turnId);
      return resolvedAttachments;
    },
  });
  const repaired = await repair();
  const replay = await repair();
  const reopened = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir: root }),
  });
  const durable = await reopened.get(completion);

  assert.equal(partial.length, 3);
  assert.equal(repaired.enriched, true);
  assert.equal(replay.enriched, false);
  assert.equal(resolutions, 1);
  assert.deepEqual(resolvedAttachments.map((item) => item.id), expectedIds);
  assert.deepEqual(projected.at(-1).responseAttachments.map((item) => item.id), expectedIds);
  assert.deepEqual(durable.payload.completion.responseAttachments.map((item) => item.id), expectedIds);
  assert.deepEqual(durable.payload.history.responseAttachments.map((item) => item.id), expectedIds);
  assert.equal((await readdir(attachmentRoot)).length, 6);
});

test("late verified nested exec outputs enrich the exact delivered terminal and survive replay", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-late-exec-images-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, "project");
  const generatedRoot = path.join(root, "generated_images");
  const attachmentRoot = path.join(root, "attachments");
  const rollout = path.join(root, "rollout.jsonl");
  const identity = {
    provider: "codex",
    threadId: "thread-late-exec-images",
    turnId: "turn-late-exec-images",
  };
  await mkdir(projectRoot, { recursive: true });
  await mkdir(generatedRoot, { recursive: true });
  const imageBytes = [1, 2, 3].map((index) => Buffer.from(`png-output-${index}`));
  const imagePaths = imageBytes.map((_bytes, index) => (
    path.join(generatedRoot, `exec-${index + 1}.png`)
  ));
  await Promise.all(imagePaths.map((file, index) => writeFile(file, imageBytes[index])));
  const exact = (payload) => ({
    ...payload,
    internal_chat_message_metadata_passthrough: { turn_id: identity.turnId },
  });
  const outputBlocks = [{ type: "input_text", text: "Script completed" }];
  for (const [index, generatedPath] of imagePaths.entries()) {
    outputBlocks.push(
      { type: "input_text", text: `Variant ${index + 1}` },
      { type: "input_image", image_url: `data:image/png;base64,${imageBytes[index].toString("base64")}` },
      {
        type: "input_text",
        text: `Generated images are saved to ${generatedRoot} as ${generatedPath} by default.`,
      },
    );
  }
  const rows = [
    {
      timestamp: "2026-09-13T20:10:20.455Z",
      type: "event_msg",
      payload: { type: "task_started", turn_id: identity.turnId },
    },
    {
      timestamp: "2026-09-13T20:10:51.817Z",
      type: "response_item",
      payload: exact({
        type: "custom_tool_call",
        name: "exec",
        call_id: "call-late-exec-images",
        input: "const result = await tools.image_gen__imagegen({prompt: 'three'}); generatedImage(result);",
      }),
    },
    ...imagePaths.map((savedPath, index) => ({
      timestamp: `2026-09-13T20:11:${String(11 + index).padStart(2, "0")}.000Z`,
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: identity.threadId,
        turn_id: identity.turnId,
        item: {
          type: "Extension",
          kind: "image_gen.generation",
          id: `exec-${index + 1}`,
          status: "completed",
          result: outputBlocks[index * 3 + 2].image_url,
          failure: null,
          savedPath,
        },
      },
    })),
    {
      timestamp: "2026-09-13T20:11:57.861Z",
      type: "response_item",
      payload: exact({
        type: "custom_tool_call_output",
        call_id: "call-late-exec-images",
        output: outputBlocks,
      }),
    },
    {
      timestamp: "2026-09-13T20:12:07.561Z",
      type: "response_item",
      payload: exact({
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "Три фона для Котла" }],
      }),
    },
    {
      timestamp: "2026-09-13T20:12:07.731Z",
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: identity.turnId,
        last_agent_message: "Три фона для Котла",
      },
    },
  ];
  await writeFile(rollout, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);

  const terminalCommits = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir: root }),
  });
  const initial = await terminalCommits.commit({
    ...identity,
    projectRoot,
    status: "completed",
    finalAnswer: "Три фона для Котла",
    completedAt: "2026-09-13T20:12:07.731Z",
    responseAttachments: [],
  }, {
    run: {
      id: "run-late-exec-images",
      streamId: "stream-late-exec-images",
      userMessages: [{ role: "user", text: "Сделай три фона" }],
    },
  });
  const historyProjections = [];
  const delivery = new TurnEndDeliveryService({
    notifications: { values: () => [], markDelivered() {} },
    taskRuns: { forEvent: () => null },
    terminalCommits,
    persistHistory: async (history) => { historyProjections.push(structuredClone(history)); },
    projectTurn: async () => null,
    rememberLastMessage() {},
    rememberSeenTurn() {},
    saveState: async () => {},
    logger: { error() {} },
  });
  await delivery.deliverOutbox(initial.outbox);

  const importAttachments = createCodexAssistantAttachmentImporter({
    attachmentRoot,
    temporaryRoot: root,
    generatedImageRoot: generatedRoot,
  });
  const resolveTerminalAttachments = createCodexTerminalAttachmentResolver({
    readRolloutActivity: readCodexRolloutActivityOnCurrentThread,
    importAttachments,
    retryDelaysMs: [0],
  });
  const managedRun = { status: "completed" };
  const controller = new CodexLifecycleController({
    config: { projects: [{ path: projectRoot }], dataDir: root },
    findProject: (value) => path.resolve(value) === path.resolve(projectRoot)
      ? { path: projectRoot }
      : null,
    codexTurnStarts: new Map(),
    setBoundedMapValue: (map, key, value) => map.set(key, value),
    setHookReceipt() {},
    taskRuns: { forEvent: () => managedRun, reindex() {} },
    saveState: async () => {},
    taskTitle: async () => "Images",
    taskGitDiff: async () => "",
    turnEndNotifications: {
      hasDelivered: () => true,
      recordCompletion: () => null,
    },
    resolveTerminalAttachments,
    repairTurnEndAttachments: (target, options) => (
      delivery.reconcileResponseAttachments(target, options)
    ),
    defaultNotificationChatId: () => null,
    projectTurnUsageToWorkLog: async () => null,
    rememberLastTaskMessage() {},
    lastSeenTaskTurnIds: new Map(),
    deliverTurnEndNotification: async () => {},
  });
  const forward = (command, args, options) => controller.handle({
    command,
    args,
    cwd: options.cwd,
    environment: options.environment,
  });
  const hookInput = {
    hook_event_name: "Stop",
    session_id: identity.threadId,
    turn_id: identity.turnId,
    cwd: projectRoot,
    transcript_path: rollout,
  };

  const firstHook = await handleCodexStopHook(hookInput, {
    readUsage: readCodexTurnUsage,
    forward,
  });
  const afterFirst = await new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir: root }),
  }).get(identity);
  const secondHook = await handleCodexStopHook(hookInput, {
    readUsage: readCodexTurnUsage,
    forward,
  });
  const afterReplay = await new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir: root }),
  }).get(identity);
  const durableAttachments = afterFirst.payload.completion.responseAttachments;

  assert.equal(firstHook.payload.imageGenerationCount, 3);
  assert.equal(firstHook.payload.generatedImageSources.length, 3);
  assert.equal(JSON.stringify(firstHook.payload).includes("base64"), false);
  assert.deepEqual(secondHook.payload.generatedImageSources, firstHook.payload.generatedImageSources);
  assert.equal(afterFirst.terminalRevision, 2);
  assert.equal(afterReplay.terminalRevision, 2);
  assert.deepEqual(afterFirst.payload.history.responseAttachments, durableAttachments);
  assert.deepEqual(afterReplay.payload.completion.responseAttachments, durableAttachments);
  assert.equal(durableAttachments.length, 3);
  assert.equal(historyProjections.length, 2);
  assert.deepEqual(historyProjections[1].responseAttachments, durableAttachments);
  assert.deepEqual(await Promise.all(durableAttachments.map(async (attachment) => (
    createHash("sha256").update(await readFile(path.join(attachmentRoot, attachment.id))).digest("hex")
  ))), imageBytes.map((bytes) => createHash("sha256").update(bytes).digest("hex")));
});

test("terminal sources exclude reference, input and view_image materializations", () => {
  assert.deepEqual(codexTerminalAttachmentSources({
    generatedImageSources: {
      "turn-output": [
        { type: "path", value: "C:/input/reference.png" },
        { type: "view-path", value: "C:/input/viewed.png" },
        { type: "display-path", value: "C:/input/displayed.png" },
        { type: "generated-path", value: "C:/generated/one.png" },
        { type: "generated-path", value: "C:/generated/two.png" },
      ],
    },
  }, "turn-output"), [
    { type: "generated-path", value: "C:/generated/one.png" },
    { type: "generated-path", value: "C:/generated/two.png" },
  ]);
});

test("known ImageGen recovery imports exact parser provenance without rereading the rollout", async () => {
  let reads = 0;
  const imported = [];
  const resolver = createCodexTerminalAttachmentResolver({
    knownRolloutPath: async () => "C:/rollout.jsonl",
    readRolloutActivity: async () => { reads += 1; return {}; },
    importAttachments: async (sources) => {
      imported.push(...sources);
      return [{ id: "codex-generated-before-rebirth.png" }];
    },
  });

  const result = await resolver({
    threadId: "thread-reborn",
    generatedImageSources: [{
      type: "generated-path",
      value: "C:/generated/before-rebirth.png",
    }],
  }, "turn-before-rebirth");

  assert.deepEqual(result, [{ id: "codex-generated-before-rebirth.png" }]);
  assert.equal(reads, 0);
  assert.deepEqual(imported, [{
    type: "generated-path",
    value: "C:/generated/before-rebirth.png",
  }]);
});

test("background completeness verification keeps Stop hook sources and reads the exact late image", async () => {
  const early = { type: "generated-path", value: "C:/generated/early.png" };
  const savedEarly = { ...early, value: "c:/generated/early.png" };
  const late = { type: "generated-path", value: "C:/generated/late.png" };
  const calls = [];
  let settled = 0;
  const resolver = createCodexTerminalAttachmentResolver({
    readRolloutActivity: async (file) => {
      calls.push(["background", file]);
      return { terminalStatusesByTurnId: { "turn-1": "completed" }, generatedImageSources: {
        "turn-1": [early, late],
        "other-turn": [{ type: "generated-path", value: "C:/generated/other.png" }],
      } };
    },
    readTerminalRolloutActivity: async () => assert.fail("verification used the foreground reader"),
    importAttachments: async (sources) => {
      calls.push(["import", sources.map(({ value }) => value)]);
      return sources.map(({ value }) => ({ id: path.win32.basename(value) }));
    },
    retryDelaysMs: [0],
  });
  const result = await resolver({ rolloutPath: "C:/rollout.jsonl", generatedImageSources: [savedEarly] },
    "turn-1", { verifySnapshotCompleteness: true, onSettled: () => { settled++; } });
  assert.deepEqual(result, [{ id: "early.png" }, { id: "late.png" }]);
  assert.equal(settled, 1);
  assert.deepEqual(calls, [
    ["import", [savedEarly.value]],
    ["background", "C:/rollout.jsonl"],
    ["import", [early.value, late.value]],
  ]);
});

test("background completeness verification preserves a known image if the rollout is unavailable", async () => {
  const early = { type: "generated-path", value: "C:/generated/early.png" };
  const errors = [];
  const resolver = createCodexTerminalAttachmentResolver({
    readRolloutActivity: async () => { throw new Error("unavailable"); },
    importAttachments: async (sources) => sources.map(({ value }) => ({ id: value })),
    retryDelaysMs: [0],
    logger: { error: (...args) => errors.push(args) },
  });
  const result = await resolver({ rolloutPath: "C:/rollout.jsonl", generatedImageSources: [early] },
    "turn-1", { verifySnapshotCompleteness: true });
  assert.deepEqual(result, [{ id: early.value }]);
  assert.equal(errors.length, 1);
});

test("attachment recovery settles quoted ImageGen activity in a small rollout", { timeout: 5000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-attachment-quoted-image-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const rolloutPath = path.join(root, "rollout.jsonl");
  const threadId = "thread";
  const entry = (type, payload) => JSON.stringify({ type, payload }) + "\n";
  const turn = (turnId, call) => entry("event_msg", { type: "task_started", turn_id: turnId })
    + entry("response_item", { ...call, turn_id: turnId })
    + entry("event_msg", { type: "task_complete", turn_id: turnId, last_agent_message: "Done" });
  await writeFile(rolloutPath, entry("session_meta", { id: threadId })
    + turn("text-turn", {
      type: "custom_tool_call", name: "exec", call_id: "printed",
      input: 'text("tools.image_gen__imagegen({})"); /* tools.image_gen__imagegen({}) */',
    })
    + turn("command-turn", {
      type: "function_call", name: "exec_command", call_id: "searched",
      arguments: JSON.stringify({ cmd: "rg 'tools.image_gen__imagegen' tests" }),
    })
    + turn("image-turn", {
      type: "custom_tool_call", name: "exec", call_id: "generated",
      input: 'void import.meta; const result = await tools.image_gen__imagegen({ prompt: "diagram" }); generatedImage(result);',
    }));
  const imported = [];
  const resolver = createCodexTerminalAttachmentResolver({
    readAttachmentRecoveryActivity: readCodexAttachmentRecoveryActivity,
    importAttachments(sources) {
      imported.push(...sources);
      return [{ id: "codex-generated-diagram.png" }];
    },
  });
  const store = new ProviderTurnTerminalStore({ dataDir: root });
  const terminalCommits = new TerminalTurnCommitService({ store });
  const original = {
    provider: "codex", threadId, turnId: "text-turn",
    status: "completed", finalAnswer: "Done", projectRoot: root, responseAttachments: [],
  };
  await terminalCommits.commit(original, { attachmentRecovery: { rolloutPath, imageGenerationCount: 0 } });
  let wake;
  let finishRecovery;
  const recovery = new Promise(resolve => { finishRecovery = resolve; });
  const delivery = new TurnEndDeliveryService({
    terminalCommits, attachmentRecoveryStore: store, resolveCodexTerminalAttachments: resolver,
    setTimer(fn) { wake = fn; return fn; }, clearTimer() {},
    commandTrace: {
      startBestEffortSpan({ stage }) {
        return stage === "codex-terminal-attachment-recovery" ? { finish: finishRecovery } : undefined;
      },
    },
  });
  delivery.retryPendingProjections = async () => {};
  delivery.startProjectionRecovery();
  try {
    wake();
    const result = await recovery;
    assert.equal(result.outcome, "succeeded");
    assert.equal(result.metadata.recoveryCheck, "settled");
    assert.equal(result.metadata.retryDelayMs, null);
    const reopened = new ProviderTurnTerminalStore({ dataDir: root });
    assert.deepEqual(await reopened.nextAttachmentRecoveries(), []);
    assert.equal((await reopened.get(original)).terminalRevision, 1);
  } finally { delivery.stopProjectionRecovery(); }

  async function resolve(turnId) {
    let settled = false;
    const items = await resolver({ rolloutPath, threadId, historicalRecovery: true }, turnId, {
      verifySnapshotCompleteness: true,
      onSettled: () => { settled = true; },
    });
    return { settled, items };
  }
  assert.deepEqual(await resolve("command-turn"), { settled: true, items: [] });
  assert.deepEqual(await resolve("image-turn"), { settled: false, items: [] });
  assert.deepEqual(imported, []);
  const imagePath = "C:/generated/diagram.png";
  await appendFile(rolloutPath, entry("response_item", {
    type: "custom_tool_call_output", call_id: "generated", turn_id: "image-turn",
    output: [{ type: "input_text", text: "Generated images are saved to disk as " + imagePath }],
  }));
  assert.deepEqual(await resolve("image-turn"), {
    settled: true, items: [{ id: "codex-generated-diagram.png" }],
  });
  assert.deepEqual(imported, [{ type: "generated-path", value: imagePath }]);
});

test("attachment recovery settles old exact turns outside the tail of a large rollout", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-attachment-large-rollout-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const rolloutPath = path.join(root, "rollout.jsonl");
  const entry = (type, payload) => JSON.stringify({ type, payload }) + "\n";
  const event = (type, turn_id, details = {}) => entry("event_msg", { type, turn_id, ...details });
  const done = turnId => event("task_complete", turnId, { last_agent_message: "Done" });
  const imagePath = "C:/generated/for-original.png";
  const imageOutput = entry("response_item", { type: "custom_tool_call_output", call_id: "original-image",
    output: [{ type: "input_text", text: `Generated images are saved to disk as ${imagePath}` }],
  });
  const textStart = event("task_started", "text-turn");
  const commandCall = entry("response_item", { type: "custom_tool_call", name: "exec", call_id: "print-fixture",
    turn_id: "text-turn",
    input: 'text("tools.image_gen__imagegen({ prompt: ... })"); /* tools.image_gen__imagegen({}) */',
  });
  const quotedImage = entry("response_item", { type: "custom_tool_call_output", call_id: "print-fixture",
    turn_id: "text-turn",
    output: [{ type: "input_text", text: 'Output:\nconst result = "Generated images are saved to disk as C:/generated/fake.png";' }],
  });
  const textTurn = textStart + commandCall + quotedImage + done("text-turn");
  assert.deepEqual(codexTerminalAttachmentSources(parseCodexRolloutActivity(textTurn), "text-turn"), []);
  assert.deepEqual(codexTurnUsageFromJsonl(textTurn, "text-turn").generatedImageSources ?? [], []);
  const replacedPath = "C:/generated/for-rewritten-turn.png";
  const insertedImage = event("image_generation_end", "rewritten-turn", {
    saved_path: replacedPath, call_id: "rewritten-image", status: "completed",
  });
  const neutralRecord = entry("metadata", { ignored: "x".repeat(
    Buffer.byteLength(insertedImage) - Buffer.byteLength(entry("metadata", { ignored: "" })),
  ) });
  const rewrittenStart = event("task_started", "rewritten-turn");
  await writeFile(rolloutPath, entry("session_meta", { id: "original-thread" }));
  const file = await open(rolloutPath, "r+");
  try {
    for (let mib = 1; mib <= 246; mib++) await file.write("\n", mib * 1024 * 1024 - 1);
  } finally { await file.close(); }
  const imageTurn = event("task_started", "image-turn")
    + entry("response_item", { type: "custom_tool_call", name: "exec", call_id: "original-image", turn_id: "image-turn",
      input: 'void import.meta; const result = await tools.image_gen__imagegen({ prompt: "diagram" }); generatedImage(result);',
    })
    + imageOutput
    + done("image-turn");
  const expectedSources = [{ type: "generated-path", value: imagePath }];
  assert.deepEqual(codexTerminalAttachmentSources(parseCodexRolloutActivity(imageTurn), "image-turn"), expectedSources);
  assert.deepEqual(codexTurnUsageFromJsonl(imageTurn, "image-turn").generatedImageSources, expectedSources);
  await appendFile(rolloutPath, "\n"
    + textTurn
    + imageTurn
    + event("task_started", "pending-turn")
    + entry("response_item", { type: "custom_tool_call", name: "imagegen", call_id: "pending", turn_id: "pending-turn" })
    + done("pending-turn")
    + event("task_started", "newer-turn")
    + rewrittenStart);
  const neutralOffset = (await stat(rolloutPath)).size;
  await appendFile(rolloutPath, neutralRecord + done("rewritten-turn"));
  const filler = entry("metadata", { ignored: "x".repeat(256 * 1024) });
  await appendFile(rolloutPath, filler.repeat(68) + done("newer-turn"));
  const tail = await readCodexRolloutActivityOnCurrentThread(rolloutPath, {
    tailBytes: CODEX_TERMINAL_ATTACHMENT_TAIL_BYTES, exactTerminalTurnId: "text-turn",
    includeHistoricalImages: false, freshnessMs: Infinity,
  });
  assert.equal(tail.terminalStatusesByTurnId["text-turn"], undefined);
  assert.equal(tail.terminalStatusesByTurnId["newer-turn"], "completed");
  const imported = [];
  const resolver = createCodexTerminalAttachmentResolver({
    readAttachmentRecoveryActivity: readCodexAttachmentRecoveryActivity,
    readRolloutActivity: () => assert.fail("historical recovery used the bounded tail"),
    importAttachments(sources) {
      imported.push(...sources);
      return sources.map(() => ({ id: "codex-generated-original.png" }));
    },
  });
  async function resolve(turnId, threadId = "original-thread") {
    let settled = false;
    const items = await resolver({ rolloutPath, threadId, historicalRecovery: true }, turnId, {
      verifySnapshotCompleteness: true,
      onSettled: () => { settled = true; },
    });
    return { settled, items };
  }
  const fullScan = "terminalAttachment.attachmentRecoveryIndex";
  const appendScan = "terminalAttachment.attachmentRecoveryAppend";
  const cachedScan = "terminalAttachment.attachmentRecoveryCached";
  const before = codexRolloutActivityScanDiagnostics();
  const initialSize = (await stat(rolloutPath)).size;
  assert.deepEqual(await resolve("text-turn"), { settled: true, items: [] });
  const store = new ProviderTurnTerminalStore({ dataDir: root });
  const terminalCommits = new TerminalTurnCommitService({ store });
  const completion = {
    provider: "codex", threadId: "original-thread", turnId: "text-turn",
    status: "completed", finalAnswer: "Done", projectRoot: root, responseAttachments: [],
  };
  await terminalCommits.commit(completion, { attachmentRecovery: { rolloutPath, imageGenerationCount: 0 } });
  assert.equal((await store.nextAttachmentRecoveries()).length, 1);
  let wake;
  const delivery = new TurnEndDeliveryService({
    terminalCommits, attachmentRecoveryStore: store, resolveCodexTerminalAttachments: resolver,
    setTimer(fn) { wake = fn; return fn; }, clearTimer() {},
  });
  delivery.retryPendingProjections = async () => {};
  delivery.startProjectionRecovery();
  try {
    wake();
    for (let attempt = 0; attempt < 100 && (await store.nextAttachmentRecoveries()).length; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const reopened = new ProviderTurnTerminalStore({ dataDir: root });
    assert.deepEqual(await reopened.nextAttachmentRecoveries(), []);
    const durable = await reopened.get(completion);
    assert.equal(durable.terminalRevision, 1);
    assert.deepEqual(durable.payload.completion.responseAttachments, []);
  } finally { delivery.stopProjectionRecovery(); }
  assert.deepEqual(await resolve("rewritten-turn"), { settled: true, items: [] });
  assert.deepEqual(await resolve("pending-turn"), { settled: false, items: [] });
  assert.deepEqual(await resolve("image-turn", "different-thread"), { settled: false, items: [] });
  assert.deepEqual(await resolve("image-turn"), { settled: true, items: [{ id: "codex-generated-original.png" }] });
  assert.deepEqual(imported, [{ type: "generated-path", value: imagePath }]);
  const laterCalls = Array.from({ length: 130 }, (_, index) =>
    entry("response_item", { type: "custom_tool_call", name: "exec", call_id: `later-${index}`,
      turn_id: "newer-turn", input: 'text("log")',
    })).join("");
  const repeatedOutputs = laterCalls + imageOutput + quotedImage;
  await appendFile(rolloutPath, repeatedOutputs);
  assert.deepEqual(await resolve("text-turn"), { settled: true, items: [] });
  assert.deepEqual(await resolve("image-turn"), { settled: true, items: [{ id: "codex-generated-original.png" }] });
  const latePath = "C:/generated/for-pending.png";
  const append = event("image_generation_end", "pending-turn", {
    saved_path: latePath, call_id: "pending", status: "completed",
  });
  const cut = Math.floor(append.length / 2);
  await appendFile(rolloutPath, append.slice(0, cut));
  assert.deepEqual(await resolve("pending-turn"), { settled: false, items: [] });
  await appendFile(rolloutPath, append.slice(cut));
  assert.deepEqual(await resolve("pending-turn"), { settled: true, items: [{ id: "codex-generated-original.png" }] });
  assert.deepEqual(imported.at(-1), { type: "generated-path", value: latePath });
  const after = codexRolloutActivityScanDiagnostics();
  assert.equal(after[fullScan].replies - (before[fullScan]?.replies ?? 0), 1);
  assert.equal(after[appendScan].streamBytes - (before[appendScan]?.streamBytes ?? 0),
    Buffer.byteLength(repeatedOutputs) + cut + Buffer.byteLength(append));
  assert.equal(after[appendScan].proofBytes - (before[appendScan]?.proofBytes ?? 0),
    3 * initialSize + 2 * Buffer.byteLength(repeatedOutputs) + cut);
  assert.equal(after[cachedScan].streamBytes - (before[cachedScan]?.streamBytes ?? 0), 0);
  assert.equal((after[cachedScan].proofBytes ?? 0) - (before[cachedScan]?.proofBytes ?? 0), 0);

  const insert = await open(rolloutPath, "r+");
  try { await insert.write(insertedImage, neutralOffset); }
  finally { await insert.close(); }
  await appendFile(rolloutPath, event("task_complete", "foreign-turn"));
  assert.deepEqual(await resolve("rewritten-turn"),
    { settled: true, items: [{ id: "codex-generated-original.png" }] });
  assert.deepEqual(imported.at(-1), { type: "generated-path", value: replacedPath });
  const afterImageRewrite = codexRolloutActivityScanDiagnostics();
  assert.equal(afterImageRewrite[fullScan].replies - after[fullScan].replies, 1);

  const removed = done("text-turn").replace("task_complete", "task_unproven");
  assert.equal(Buffer.byteLength(removed), Buffer.byteLength(done("text-turn")));
  const rewrite = await open(rolloutPath, "r+");
  try { await rewrite.write(removed, 246 * 1024 * 1024 + 1 + Buffer.byteLength(textStart + commandCall + quotedImage)); }
  finally { await rewrite.close(); }
  await appendFile(rolloutPath, event("task_started", "appended-turn"));
  assert.deepEqual(await resolve("text-turn"), { settled: false, items: [] });
  assert.equal(codexRolloutActivityScanDiagnostics()[fullScan].replies - afterImageRewrite[fullScan].replies, 1);

  await appendFile(rolloutPath, imageOutput.replace("for-original", "unattributed"));
  assert.deepEqual(await resolve("image-turn"), { settled: false, items: [{ id: "codex-generated-original.png" }] });
  assert.equal(imported.some(source => source.value.includes("unattributed")), false);
});

test("terminal resolver retries until the exact rollout final is visible", async () => {
  const savedPath = "C:/generated/direct.png";
  const completeActivity = parseCodexRolloutActivity([
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        output: [
          { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" },
          {
            type: "input_text",
            text: `Generated images are saved to C:/generated as ${savedPath} by default.`,
          },
        ],
        internal_chat_message_metadata_passthrough: { turn_id: "turn-direct" },
      },
    },
    { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-direct", last_agent_message: "Done" } },
  ].map((entry) => JSON.stringify(entry)).join("\n"));
  let reads = 0;
  const waits = [];
  const resolver = createCodexTerminalAttachmentResolver({
    knownRolloutPath: async () => "C:/rollout.jsonl",
    readRolloutActivity: async () => {
      reads += 1;
      return reads === 1 ? {
        finalMessages: { "turn-direct": "Done" },
        generatedImageSources: {},
        activityGroups: {
          "turn-direct": [{
            activities: [{
              type: "tool",
              detail: "image_gen__imagegen",
              status: "completed",
            }],
          }],
        },
      } : completeActivity;
    },
    importAttachments: async (sources) => sources.map(() => ({
      id: "codex-generated-direct.png",
      name: "Изображение",
      type: "image/png",
    })),
    retryDelaysMs: [0, 100],
    wait: async (milliseconds) => { waits.push(milliseconds); },
  });

  const attachments = await resolver({ threadId: "thread-1" }, "turn-direct");

  assert.equal(reads, 2);
  assert.deepEqual(waits, [100]);
  assert.deepEqual(attachments.map((attachment) => attachment.id), ["codex-generated-direct.png"]);
});

test("terminal resolver does not delay an exact final without generated images", async () => {
  let reads = 0;
  const resolver = createCodexTerminalAttachmentResolver({
    knownRolloutPath: async () => "C:/rollout.jsonl",
    readRolloutActivity: async () => {
      reads += 1;
      return { finalMessages: { "turn-text": "Обычный ответ" }, generatedImageSources: {} };
    },
    importAttachments: async () => [],
    retryDelaysMs: [0, 100, 300],
    wait: async () => { throw new Error("ordinary terminal must not wait"); },
  });

  assert.deepEqual(await resolver({ threadId: "thread-1" }, "turn-text"), []);
  assert.equal(reads, 1);
});

test("a stopped turn waits for late images if the rollout or tracker still expects an output", async () => {
  for (const reason of ["tracker", "tool", "other-turn", "unavailable"]) {
    const turnId = "turn-image";
    let reads = 0;
    const resolver = createCodexTerminalAttachmentResolver({
      retryDelaysMs: [0, 0],
      readRolloutActivity: async () => {
        reads += 1;
        if (reads === 2) return { generatedImageSources: {
          [turnId]: [{ type: "generated-path", value: "image.png" }],
        } };
        return {
          terminalStatusesByTurnId: { [reason === "other-turn" ? "other" : turnId]: "aborted" },
          sourceUnavailable: reason === "unavailable",
          activityGroups: reason === "tool" ? { [turnId]: [{ activities: [
            { type: "tool", detail: "image_gen__imagegen", status: "running" },
          ] }] } : {},
        };
      },
      importAttachments: async () => [{ id: "image" }],
    });
    const result = await resolver({ rolloutPath: "rollout.jsonl" }, turnId, {
      imageGenerationCount: reason === "tracker" ? 1 : 0,
    });
    assert.deepEqual(result, [{ id: "image" }], reason);
    assert.equal(reads, 2, reason);
  }
});

test("a stopped turn retains an imagegen call before the trace tail until its output arrives", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-stopped-image-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rolloutPath = path.join(root, "rollout.jsonl");
  const turnId = "stopped";
  const record = (type, payload) => JSON.stringify({ type, payload }) + "\n";
  await writeFile(rolloutPath, [
    record("event_msg", { type: "task_started", turn_id: turnId }),
    record("response_item", { type: "function_call", turn_id: turnId, call_id: "img",
      name: "imagegen", arguments: "{}", status: "running" }),
    record("irrelevant", { filler: "x".repeat(4096) }),
    record("event_msg", { type: "turn_aborted", turn_id: turnId }),
  ].join(""));
  let waits = 0;
  const resolver = createCodexTerminalAttachmentResolver({
    retryDelaysMs: [0, 1],
    readRolloutActivity: (file, options) => readCodexRolloutActivityOnCurrentThread(file, { ...options, tailBytes: 1024 }),
    wait: async () => {
      waits++;
      await appendFile(rolloutPath, record("response_item", { type: "function_call_output", call_id: "img",
        output: [{ type: "output_text", text: "Generated images are saved to C:/generated as C:/generated/late.png by default." }] }));
    },
    importAttachments: async (sources) => sources.map(({ value }) => ({ id: value })),
  });
  assert.deepEqual(await resolver({ rolloutPath }, turnId), [{ id: "C:/generated/late.png" }]);
  assert.equal(waits, 1);
});
