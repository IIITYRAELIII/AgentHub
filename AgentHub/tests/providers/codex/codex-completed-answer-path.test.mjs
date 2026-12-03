import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { CodexCompletionService } from "../../../src/providers/provider-completion-services.mjs";
import { CommandTraceService } from "../../../src/application/command-trace-service.mjs";
import { createStoppedTurnRolloutReader } from "../../../src/providers/codex/codex-stopped-turn-rollout.mjs";
import { createCodexTerminalAttachmentResolver } from "../../../src/providers/codex/codex-terminal-attachments.mjs";
import { TerminalTurnCommitService } from "../../../src/application/terminal-turn-commit-service.mjs";
import { ProviderTurnTerminalStore } from "../../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { CodexRunFinalizer } from "../../../src/providers/codex/codex-run-finalizer.mjs";
import { CodexTaskSnapshotService } from "../../../src/providers/codex/codex-task-snapshot-service.mjs";
import { readCodexCompletedTurnAnswer, readCodexTerminalAttachmentActivity } from "../../../src/providers/codex/codex-rollout-activity.mjs";

const threadId = "thread-exact";
const turnId = "turn-exact";
const record = (type, payload) => JSON.stringify({ type, payload }) + "\n";

test("exact completed rollout final reaches durable managed terminal without a full metadata scan",
  () => assertQueueRelease("completed"));
test("interrupted turn persists its partial answer and releases once while background scans are blocked",
  () => assertQueueRelease("interrupted"));

test("an explicitly empty Codex final releases the queue without a full rollout or provider read",
  () => assertQueueRelease("completed", { emptyFinal: true }));
test("an empty final with an image-producing tool still resolves terminal attachments",
  () => assertQueueRelease("completed", { emptyFinal: true, imageTool: true }));

test("a late exact response item preserves the final in the durable terminal",
  () => assertQueueRelease("completed", { emptyFinal: true, lateFinal: true }));
test("an unscoped record after another turn starts still requires attachment resolution",
  () => assertQueueRelease("completed", { emptyFinal: true, lateUnknown: true }));
test("a late exact image after another turn starts still requires attachment resolution",
  () => assertQueueRelease("completed", { emptyFinal: true, lateImage: true }));

async function assertQueueRelease(status, {
  emptyFinal = false, imageTool = false, lateFinal = false, lateUnknown = false, lateImage = false,
} = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codex-completed-answer-"));
  const rolloutPath = path.join(directory, "rollout.jsonl");
  const fullAnswer = emptyFinal && !lateFinal ? "Поток завершён: completed" : "Передал S2 на ревью; затем полный результат и вывод.";
  const itemText = emptyFinal ? "" : "Передал S2 на рев";
  let releaseOutbox;
  let releaseFullScan;
  try {
    await writeFile(rolloutPath, [
      record("session_meta", { id: threadId }),
      record("event_msg", { type: "task_complete", turn_id: "other-turn", last_agent_message: "Other" }),
      record("event_msg", { type: "task_started", turn_id: turnId }),
      ...(imageTool ? [record("event_msg", { type: "item_completed", thread_id: threadId, turn_id: turnId,
        item: { type: "Extension", kind: "image_gen.generation", status: "inProgress" } })] : []),
      record("event_msg", { type: "item_completed", thread_id: threadId, turn_id: turnId, item: {
        type: "AgentMessage", phase: "final_answer", content: [{ type: "Text", text: itemText }],
      } }),
      ...(status === "interrupted" ? [
        record("event_msg", { type: "agent_message", turn_id: turnId, message: fullAnswer }),
        record("event_msg", { type: "turn_aborted", turn_id: turnId }),
      ] : [
        record("response_item", { type: "message", role: "assistant", phase: "final_answer",
          content: [{ type: "output_text", text: itemText }] }),
        record("event_msg", { type: "task_complete", turn_id: turnId,
          last_agent_message: emptyFinal ? null : fullAnswer }),
      ]),
      ...(lateFinal ? [record("response_item", { type: "message", role: "assistant", phase: "final_answer",
        internal_chat_message_metadata_passthrough: { turn_id: turnId },
        content: [{ type: "output_text", text: fullAnswer }] })] : []),
      ...(lateUnknown || lateImage ? [record("event_msg", { type: "task_started", turn_id: "later-turn" })] : []),
      ...(lateUnknown ? [record("response_item", { type: "unclassified_tool_output" })] : []),
      ...(lateImage ? [record("event_msg", { type: "item_completed", thread_id: threadId, turn_id: turnId,
        item: { type: "Extension", kind: "image_gen.generation", status: "completed" } })] : []),
      record("event_msg", { type: "task_complete", turn_id: "later-turn", last_agent_message: "Later" }),
    ].join(""), "utf8");

    const events = [];
    const terminal = new TerminalTurnCommitService({
      store: new ProviderTurnTerminalStore({ dataDir: directory }),
    });
    let notifyOutbox;
    const outboxGate = new Promise((resolve) => { releaseOutbox = resolve; });
    const outboxStarted = new Promise((resolve) => { notifyOutbox = resolve; });
    const fullScanGate = new Promise((resolve) => { releaseFullScan = resolve; });
    const run = {
      id: "run-exact", provider: "codex", streamId: "stream-exact", threadId, turnId,
      status: "running", responseText: itemText, projectRoot: directory,
      clientUserMessageId: "command-exact", rolloutPath,
      startedAt: "2026-09-29T07:00:00.000Z", userMessages: [], promptPreview: "Prompt",
      rolloutChangeTrackingKnown: true, telegramDeliveryRequested: false,
    };
    const spans = [];
    const commandTrace = new CommandTraceService({
      store: { appendBestEffort: (span) => spans.push(span) },
    });
    const readStoppedTurnRollout = createStoppedTurnRolloutReader(commandTrace);
    const snapshot = new CodexTaskSnapshotService({
      readStoppedTurnRollout,
      knownRolloutPath: async () => rolloutPath,
      readCompletedTurnAnswer: readCodexCompletedTurnAnswer,
      readRolloutActivity: async () => {
        if (lateFinal) return {};
        events.push("full-scan");
        await fullScanGate;
        throw new Error("full rollout scan entered");
      },
      rolloutTurnState: () => ({}), capturedOwner: () => null,
      runtimeActive: async () => true, resolveOwner: async () => "agent-hub",
      readThread: async () => {
        if (!lateFinal) throw new Error("provider read entered");
        return { thread: { turns: [{ id: turnId,
          items: [{ type: "agentMessage", phase: "final_answer", text: fullAnswer }] }] } };
      },
      selectTurn: () => null, turnSnapshot: () => ({}), turnStartedAt: () => null,
      describeItem: () => "", hubOwner: () => "agent-hub", agentHubPid: () => 1,
      modelLabel: (value) => value, reasoningLabels: {}, runtimeLabel: (value) => value,
      delay: async () => {}, reindexRun: () => {}, logger: { warn: (message) => events.push(message) },
    });
    let attachmentReads = 0;
    const finalizer = new CodexRunFinalizer({
      commandTrace,
      turnStarts: new Map(),
      notifications: {
        get: () => null,
        recordCompletion: (completion) => completion,
      },
      discardContextCompaction: async () => false,
      finalizeRunDelivery: async () => {}, refreshTaskDiff: async () => {},
      runTitle: () => "Task", currentChatId: () => null, defaultNotificationChatId: () => null,
      saveState: async () => {},
      commitTerminal: async (completion, options) => {
        events.push("commit");
        assert.equal(completion.finalAnswer, fullAnswer);
        return terminal.commit(completion, options);
      },
      deliverTerminal: async () => {
        events.push("outbox");
        notifyOutbox();
        await outboxGate;
        return null;
      },
      markRunCompleted: async (value) => { value.status = "completed"; events.push("completed"); },
      completeRun: async () => { events.push("released"); },
      resolveTerminalAttachments: status === "completed" ? async () => {
        attachmentReads++;
        return [];
      } : createCodexTerminalAttachmentResolver({
        readTerminalRolloutActivity: readCodexTerminalAttachmentActivity, readRolloutActivity: () => fullScanGate,
        wait: () => { throw new Error("unexpected attachment retry"); },
      }),
      formatUsage: () => "", logger: { error: (message) => events.push(message) },
    });
    const completion = new CodexCompletionService({
      commandTrace,
      runForTask: () => run, consumeTracker: () => ({ usage: {}, reported: false }),
      waitForCompletion: async () => null,
      finalizeDelivery: (value, result) => {
        if (emptyFinal && !lateFinal) {
          assert.equal(result.emptyFinal?.mayHaveAttachments, imageTool || lateUnknown || lateImage);
        }
        return finalizer.finalize(value, result);
      },
      finishProgress: async () => { events.push("progress"); },
      completedAnswer: (...args) => snapshot.completedAnswer(...args),
      rememberSeenTurn: async () => {}, rememberLastMessage: (_value, answer) => {
        assert.equal(answer, fullAnswer);
      },
      temporaryFiles: new Map(), speechButtons: new Map(),
    });
    const delivery = completion.completeManaged(run, { eventTurn: {
      id: turnId, status,
      items: [{ type: "agentMessage", phase: "final_answer", text: itemText }],
    } });
    const timeout = new AbortController();
    try {
      await Promise.race([
        outboxStarted,
        delay(2_000, null, { signal: timeout.signal }).then(() => {
          throw new Error("durable terminal waited for rollout scan");
        }),
      ]);
    } finally {
      timeout.abort();
    }
    const persisted = await terminal.get({ provider: "codex", threadId, turnId });
    assert.equal(persisted.finalAnswer, fullAnswer);
    if (emptyFinal) {
      assert.equal(attachmentReads, imageTool || lateFinal || lateUnknown || lateImage ? 1 : 0);
      assert.ok(spans.some((span) => span.stage === "codex-terminal-answer-tail"
        && span.outcome === "succeeded" && span.commandId === run.clientUserMessageId));
      assert.equal(spans.some((span) => span.stage === "codex-terminal-answer-thread"), lateFinal);
    }
    if (status === "interrupted") {
      assert.equal(persisted.status, "aborted");
      const reads = ["codex-stop-answer-read", "codex-terminal-attachment-rollout"];
      const finished = spans.filter((span) => span.outcome === "succeeded" && reads.includes(span.stage));
      assert.deepEqual(finished.map((span) => span.stage), reads);
      for (const span of finished) {
        assert.equal(span.commandId, run.clientUserMessageId);
        assert.equal(span.metadata.turnId, turnId);
        assert.ok(span.metadata.readMs >= 0);
        assert.ok(span.metadata.queueWaitMs >= 0);
      }
    }
    assert.equal(persisted.payload.completion.finalAnswer, fullAnswer);
    assert.equal(run.status, "completed");
    assert.equal(run.responseText, fullAnswer);
    assert.deepEqual(events, ["progress", "commit", "completed", "released", "outbox"]);
    releaseOutbox();
    releaseFullScan();
    await delivery;
  } finally {
    releaseFullScan?.();
    releaseOutbox?.();
    await rm(directory, { recursive: true, force: true });
  }
}

test("bounded final reader fails closed for a different source or incomplete record", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codex-completed-answer-"));
  const rolloutPath = path.join(directory, "rollout.jsonl");
  try {
    await writeFile(rolloutPath, [
      record("session_meta", { id: threadId }),
      record("event_msg", { type: "task_complete", turn_id: turnId, last_agent_message: "Полный ответ" }),
      '{"type":"event_msg","payload":{"type":"task_complete",',
    ].join(""), "utf8");
    assert.equal(await readCodexCompletedTurnAnswer(rolloutPath, threadId, turnId), "Полный ответ");
    assert.equal(await readCodexCompletedTurnAnswer(rolloutPath, "other-thread", turnId), "");
    assert.equal(await readCodexCompletedTurnAnswer(rolloutPath, threadId, "missing-turn"), "");
    assert.equal(await readCodexCompletedTurnAnswer(rolloutPath, threadId, turnId, { tailBytes: 70 }), "");
    const completeRecord = record("event_msg", {
      type: "task_complete", turn_id: turnId, last_agent_message: "Граничный ответ",
    });
    await writeFile(rolloutPath, record("session_meta", { id: threadId }) + completeRecord, "utf8");
    assert.equal(await readCodexCompletedTurnAnswer(rolloutPath, threadId, turnId, {
      tailBytes: Buffer.byteLength(completeRecord),
    }), "Граничный ответ");
    await writeFile(rolloutPath, [
      record("session_meta", { id: threadId }),
      record("event_msg", { type: "task_complete", turn_id: turnId, last_agent_message: "Старый ответ" }),
      record("event_msg", {
        type: "task_complete", turn_id: turnId, last_agent_message: "Неуспешный ход", error: "failed",
      }),
    ].join(""), "utf8");
    assert.equal(await readCodexCompletedTurnAnswer(rolloutPath, threadId, turnId), "");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("empty completion proof requires a complete exact turn and preserves late or conflicting text", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codex-empty-final-"));
  const rolloutPath = path.join(directory, "rollout.jsonl");
  const session = record("session_meta", { id: threadId });
  const start = record("event_msg", { type: "task_started", turn_id: turnId });
  const terminal = record("event_msg", { type: "task_complete", turn_id: turnId, last_agent_message: null });
  const item = (text, ownerThread = threadId, ownerTurn = turnId) => record("event_msg", {
    type: "item_completed", thread_id: ownerThread, turn_id: ownerTurn,
    item: { type: "AgentMessage", phase: "final_answer", content: [{ type: "Text", text }] },
  });
  const cases = [
    { name: "exact empty final", body: start + item("") + terminal, expected: null },
    { name: "missing start", body: item("") + terminal, expected: "" },
    { name: "missing final item", body: start + terminal, expected: "" },
    { name: "wrong thread", body: start + item("", "other-thread") + terminal, expected: "" },
    { name: "wrong turn", body: start + item("", threadId, "other-turn") + terminal, expected: "" },
    { name: "earlier text", body: start + item("answer") + item("") + terminal, expected: "" },
    { name: "late text", body: start + item("") + terminal + item("answer"), expected: "" },
  ];
  try {
    for (const { name, body, expected } of cases) {
      await writeFile(rolloutPath, session + body, "utf8");
      assert.equal(await readCodexCompletedTurnAnswer(rolloutPath, threadId, turnId), expected, name);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
