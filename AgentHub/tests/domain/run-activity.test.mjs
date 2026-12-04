import assert from "node:assert/strict";
import test from "node:test";
import {
  appendRunActivity,
  codexItemActivity,
  replaceRunActivityGroups,
  turnActivityPreview,
  turnActivitySeries,
  upsertRunReasoningBlock,
} from "../../src/domain/run-activity.mjs";

test("activity previews partition chronological calls across reasoning and retain native start positions", () => {
  const nativeOrder = index => ({ sequence: "observed", index });
  const activity = (id, index) => ({ id, detail: "private tool output", nativeOrder: nativeOrder(index) });
  const entries = Array.from({ length: 50 }, (_, index) => activity(`tool-${index}`, index + 4));
  const after = activity("later-tool", 57);
  const activityGroups = [
    { id: "opening", reasoning: "First", nativeOrder: nativeOrder(1), activities: entries.slice(0, 27) },
    { id: "unlabelled-batch", activities: entries.slice(27) },
    { id: "next", reasoning: "Next", nativeOrder: nativeOrder(56), activities: [after] },
    { id: "late-observed", reasoning: "Late arrival, early start", nativeOrder: nativeOrder(2), activities: [] },
  ];
  const { activityTimeline } = turnActivityPreview({ activityGroups });
  assert.deepEqual(activityTimeline.map(entry => entry.groupIndex ?? `tools:${entry.count}`), [0, 3, "tools:50", 2, "tools:1"]);
  const ids = activityTimeline.filter(entry => entry.seriesId).map(entry => entry.seriesId);
  const { series } = turnActivitySeries({ activityGroups });
  assert.deepEqual(series.get(ids[0]), entries);
  assert.deepEqual(series.get(ids[1]), [after]);
  assert.doesNotMatch(JSON.stringify(turnActivityPreview({ activityGroups })), /private tool output/u);
});

test("aliases and absent predecessors do not split consecutive tool calls", () => {
  const root = { role: "user", clientUserMessageId: "root-client", itemId: "native-root" };
  const saved = { clientUserMessageId: root.clientUserMessageId, itemId: "saved-root",
    sourceOccurrenceId: "rollout-root" };
  const live = { clientUserMessageId: root.clientUserMessageId, itemId: root.itemId };
  const calls = [{ id: "saved-0", exchangeAfterUser: saved }, { id: "saved-1", exchangeAfterUser: saved },
    { id: "partial", exchangeAfterUser: { itemId: saved.itemId } },
    { id: "live", exchangeAfterUser: live }, { id: "unbound" }];
  const turn = { messages: [root], activityGroups: [{ id: "thought", reasoning: "Reasoning", activities: calls.slice(0, 3) }] };
  const initial = turnActivitySeries(turn).timeline[1].seriesId;
  turn.activityGroups[0].activities = calls.slice(0, 4);
  assert.deepEqual(turnActivitySeries(turn).timeline.map(value => value.groupIndex ?? value.count), [0, 4]);
  turn.activityGroups[0].activities = calls;
  const { timeline, series } = turnActivitySeries(turn);
  assert.deepEqual(timeline.map(value => value.groupIndex ?? value.count), [0, 5]);
  assert.equal(timeline[1].seriesId, initial);
  assert.deepEqual(series.get(initial), calls);
});

test("a reused item ID cannot absorb a different confirmed follow-up", () => {
  const root = { role: "user", clientUserMessageId: "root", itemId: "reused-item" };
  const steer = { role: "user", clientUserMessageId: "steer", itemId: "reused-item" };
  const calls = [{ id: "before", exchangeAfterUser: root },
    { id: "partial", exchangeAfterUser: { itemId: root.itemId } },
    { id: "after", exchangeAfterUser: steer }];
  const group = { id: "tools", activities: calls.slice(0, 2) };
  const turn = { userMessages: [root, steer], activityGroups: [group] };
  const prior = turnActivitySeries(turn).timeline[0].seriesId;
  group.activities = calls;
  const { timeline, series } = turnActivitySeries(turn);
  assert.deepEqual(timeline.map(row => [row.count, row.exchangeAfterUser]),
    [[2, { clientUserMessageId: "root" }], [1, { clientUserMessageId: "steer" }]]);
  assert.equal(timeline[0].seriesId, prior);
  assert.deepEqual(series.get(prior), calls.slice(0, 2));
  assert.deepEqual(series.get(timeline[1].seriesId), calls.slice(2));
});

test("a real follow-up still separates adjacent calls when a predecessor is missing", () => {
  const root = { role: "user", clientUserMessageId: "root", itemId: "root-item" };
  const steer = { role: "user", clientUserMessageId: "steer", itemId: "steer-item" };
  const calls = [{ id: "before" }, { id: "after", exchangeAfterUser: steer }, { id: "after-unbound" }];
  const turn = { userMessages: [root, steer], activityGroups: [{ id: "tools", activities: calls }] };
  const { timeline, series } = turnActivitySeries(turn);
  assert.deepEqual(timeline.map(value => value.count), [1, 2]);
  assert.equal(timeline[1].exchangeAfterUser.clientUserMessageId, "steer");
  assert.deepEqual(series.get(timeline[0].seriesId), calls.slice(0, 1));
  assert.deepEqual(series.get(timeline[1].seriesId), calls.slice(1));
});

test("Codex live activities stay under the current commentary block", () => {
  const run = { id: "run-1", provider: "codex", turnId: "turn-1", activities: [] };
  upsertRunReasoningBlock(run, { id: "comment-1", text: "Проверяю." });
  appendRunActivity(run, { id: "tool-1", type: "tool", label: "Поиск" });
  upsertRunReasoningBlock(run, { id: "comment-2", text: "Исправляю." });
  appendRunActivity(run, { id: "tool-2", type: "tool", label: "Правка" });
  appendRunActivity(run, { id: "tool-1", type: "tool", label: "Поиск завершён", status: "completed" });
  assert.deepEqual(run.activityGroups.map((group) => ({
    reasoning: group.reasoning,
    activities: group.activities.map((activity) => activity.label),
  })), [{
    reasoning: "Проверяю.",
    activities: ["Поиск завершён"],
  }, {
    reasoning: "Исправляю.",
    activities: ["Правка"],
  }]);
});

test("run activities preserve more than one hundred calls and update by stable id", () => {
  const run = { activities: [] };
  for (let index = 0; index < 105; index += 1) {
    appendRunActivity(run, { id: `item:${index}`, label: `Item ${index}` });
  }
  appendRunActivity(run, { id: "item:104", label: "Updated", status: "completed" });
  assert.equal(run.activities.length, 105);
  assert.deepEqual(run.activities.at(-1), {
    id: "item:104",
    type: "stage",
    label: "Updated",
    detail: "",
    status: "completed",
    time: run.activities.at(-1).time,
  });
});

test("the activity budget keeps the exact UTF-8 suffix for a flat run after reopen", () => {
  const maxBytes = 2_500_000;
  const run = { provider: "claude" };
  const time = "2026-12-04T00:00:00.000Z";
  const escapedMultibyte = "🦊я\"\\\n".repeat(180_000);
  const first = { id: "first", time, detail: escapedMultibyte };
  const second = { id: "second", time, detail: "" };
  appendRunActivity(run, first);
  appendRunActivity(run, second);
  const pad = maxBytes - Buffer.byteLength(JSON.stringify(run.activities));
  assert.ok(pad > 0);
  second.detail = "a".repeat(pad);
  appendRunActivity(run, second);
  assert.equal(Buffer.byteLength(JSON.stringify(run.activities)), maxBytes);
  assert.deepEqual(run.activities.map(activity => activity.id), ["first", "second"]);

  const reloaded = JSON.parse(JSON.stringify(run));
  for (const target of [run, reloaded]) {
    appendRunActivity(target, { ...second, detail: second.detail + "b" });
    assert.deepEqual(target.activities.map(activity => activity.id), ["second"]);
    assert.equal(target.activities[0].detail.length, pad + 1);
    appendRunActivity(target, { id: "oversized", time, detail: "界".repeat(900_000) });
    assert.equal(target.activities.length, 1);
    assert.equal(target.activities[0].id, "oversized");
    assert.ok(Buffer.byteLength(JSON.stringify(target.activities)) > maxBytes);
  }
  assert.deepEqual(reloaded, run);
});

test("Codex group accounting stays exact across native replacement and a tool update", () => {
  const run = { provider: "codex", threadId: "thread", turnId: "turn" };
  const detail = "🦊".repeat(287_500);
  const time = "2026-12-04T00:00:00.000Z";
  const groups = ["older", "newer"].map(id => ({
    id: `reasoning:${id}`, reasoning: id, activities: [{ id, detail, time }],
  }));
  replaceRunActivityGroups(run, groups);
  assert.deepEqual(run.activityGroups.map(group => group.id), ["reasoning:older", "reasoning:newer"]);
  const reopened = JSON.parse(JSON.stringify(run));
  for (const target of [run, reopened]) {
    appendRunActivity(target, { id: "newer", detail: detail + "я".repeat(110_000), status: "completed", time });
    assert.deepEqual(target.activityGroups.map(group => group.id), ["reasoning:newer"]);
    assert.equal(target.activityGroups[0].activities[0].status, "completed");
    upsertRunReasoningBlock(target, { id: "newer", text: "Updated" });
    assert.equal(target.activityGroups[0].reasoning, "Updated");
    assert.ok(Buffer.byteLength(JSON.stringify(target.activityGroups)) < 2_500_000);
  }
  assert.deepEqual(reopened, run);
});

test("Codex item activity projects commands, tools and compaction", () => {
  assert.deepEqual(codexItemActivity({ id: "1", type: "commandExecution", command: "npm test" }, false), {
    id: "item:1", status: "running", type: "command", label: "Выполняется команда", detail: "npm test",
  });
  assert.equal(codexItemActivity({ id: "2", type: "mcpToolCall", server: "db", tool: "query" }, true).detail, "db/query");
  assert.equal(codexItemActivity({ id: "3", type: "contextCompaction" }, true).label, "Контекст свёрнут");
  assert.equal(codexItemActivity({ type: "unknown" }, false), null);
});

test("Codex item activity distinguishes real subagents from agent messages", () => {
  assert.equal(codexItemActivity({ id: "msg", type: "agentMessage", text: "Обычный ответ" }, true), null);
  assert.equal(codexItemActivity({ id: "other", type: "agenticReview" }, true), null);
  assert.deepEqual(codexItemActivity({
    id: "spawn",
    type: "collabAgentToolCall",
    tool: "spawnAgent",
    status: "completed",
    model: "gpt-5.6-terra",
    reasoningEffort: "high",
    receiverThreadIds: ["child-thread"],
  }, true), {
    id: "item:spawn",
    status: "completed",
    type: "subagent",
    label: "Субагент запущен",
    detail: "gpt-5.6-terra · high · child-thread",
  });
  assert.equal(codexItemActivity({
    id: "started", type: "subAgentActivity", kind: "started", agentPath: "/root/check",
  }, true).label, "Субагент начал работу");
  assert.equal(codexItemActivity({
    id: "wait",
    type: "collabAgentToolCall",
    tool: "wait",
    status: "completed",
    agentsStates: { "child-thread": { status: "completed", message: "Готово" } },
  }, true).label, "Субагент завершил работу");
});
