import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  fitTaskHistoryPayload,
  truncateUtf8,
  utf8ByteLength,
  TaskHistoryResponseBudgetError,
} from "../../src/domain/response-budget.mjs";

test("truncateUtf8 preserves valid Russian UTF-8", () => {
  const value = truncateUtf8("Привет 🌧️".repeat(1_000), 257);
  assert.ok(utf8ByteLength(value) <= 257);
  assert.doesNotMatch(value, /\uFFFD/u);
});

test("oversized cold history preserves the snapshot final across colliding Thread turn IDs", () => {
  const item = (threadId, revision, answer) => ({
    provider: "codex", threadId, id: "same-id", terminalRevision: revision, completed: true,
    prompt: "request", answer, messages: [],
  });
  const known = item("a", 2, "Complete final");
  const newer = item("b", 2, "other answer");
  const payload = { start: 7, end: 10, total: 10, nextBefore: 7, items: [
    known, newer, { id: "pending", prompt: '\\"🌧️'.repeat(20_000) },
  ] };
  const result = fitTaskHistoryPayload(payload, { maxBytes: 65_536, preferCompleteTail: true,
    knownFinal: { provider: "codex", threadId: "a", turnId: "same-id", revision: 2 } });
  assert.deepEqual(result.items, [known]);
  assert.deepEqual([result.start, result.end, result.nextBefore, result.total], [7, 8, 7, 10]);
});

test("an oversized complete annotation reports a typed budget failure without altering quote or locator", () => {
  const payload = { items: [{ id: "turn", messages: [{ itemId: "item", role: "user", text: "comment",
    responseAnnotations: [{ text: "quote".repeat(20_000), source: { messageKey: "exact-source", contentHash: "retained-hash" } }],
  }] }] };
  const original = structuredClone(payload);
  assert.throws(() => fitTaskHistoryPayload(payload, { maxBytes: 65_536 }), (error) => (
    error instanceof TaskHistoryResponseBudgetError
    && error.code === "TASK_HISTORY_RESPONSE_BUDGET_EXCEEDED"
    && error.maxBytes === 65_536
  ));
  assert.deepEqual(payload, original);
});

test("page fitting preserves a short complete final before trimming activity detail", () => {
  const answer = "А".repeat(658);
  assert.equal(utf8ByteLength(answer), 1316);
  for (const field of ["answer", "messages"]) {
    const text = field === "answer" ? { answer } : {
      messages: [{ itemId: "final", role: "agent", phase: "final", text: answer }],
    };
    const item = { provider: "codex", threadId: "thread", id: "turn", terminalRevision: 2,
      completed: true, activities: [{ detail: "x".repeat(70_000) }], ...text };
    const page = { start: 4, end: 5, total: 5, nextBefore: 4, items: [item] };
    const options = { maxBytes: 65_536, includeTruncationProof: true };
    const fitted = fitTaskHistoryPayload(page, options);
    assert.equal(fitted.transportTruncated, true);
    assert.deepEqual(fitted.items[0], { ...item, activities: [] });
    assert.deepEqual([fitted.start, fitted.end, fitted.nextBefore], [4, 5, 4]);
    assert.ok(utf8ByteLength(JSON.stringify(fitted)) <= options.maxBytes);
  }
});

test("latest and older history pages keep all visible finals before optional activity detail", () => {
  const requested = [3478, 1537, 2064, 1233].map((bytes, index) => {
    const text = "А".repeat(Math.floor((bytes - 1) / 2)) + "x".repeat(bytes % 2 ? 1 : 2);
    const user = { role: "user", text: "request",
      responseAnnotations: [{ text: "exact quote", source: { messageKey: "source", contentHash: "exact" } }] };
    const final = { itemId: `final-${index}`, role: "agent", phase: "final_answer", text };
    return { provider: "codex", threadId: "thread", id: `turn-${index}`, terminalRevision: 2,
      completed: true, answer: text,
      activities: Array.from({ length: 10 }, () => ({ detail: "x".repeat(1550) })),
      activityGroups: [{ phase: "commentary", sourceItemId: "commentary", reasoning: "x".repeat(1400) }],
      messages: index === 1 ? [user, { role: "agent", itemId: "commentary", phase: "commentary", text: "commentary" }]
        : [user, final, { role: "agent", kind: "subagent", text: "subagent" }],
    };
  });
  const options = { maxBytes: 65_536, includeTruncationProof: true };
  for (const [start, total] of [[6, 10], [2, 10]]) {
    const page = { start, end: start + requested.length, nextBefore: start, total, items: requested };
    const fitted = fitTaskHistoryPayload(page, options);
    assert.ok(utf8ByteLength(JSON.stringify(fitted)) <= options.maxBytes);
    assert.equal(fitted.transportTruncated, true);
    assert.deepEqual([fitted.start, fitted.end, fitted.nextBefore], [page.start, page.end, page.nextBefore]);
    assert.equal(fitted.items.length, requested.length);
    for (const [index, item] of fitted.items.entries()) {
      const original = requested[index];
      assert.deepEqual([item.id, item.provider, item.threadId, item.terminalRevision],
        [original.id, original.provider, original.threadId, original.terminalRevision]);
      assert.deepEqual(item.messages[0], original.messages[0]);
      if (index === 1) {
        assert.equal(item.answer === original.answer, true, item.id);
        assert.equal(item.transportOriginalAnswerSha256, undefined);
      } else {
        assert.equal(item.messages[1].text === original.messages[1].text, true, item.id);
        assert.equal(item.messages[1].transportOriginalTextSha256, undefined);
      }
    }
  }
});

test("history pagination leaves independently fitting finals intact when their combined text exceeds the budget", () => {
  const items = ["oldest", "middle", "newest"].map(id => ({
    id, completed: true, messages: [{ itemId: id + "-final", role: "agent", phase: "final",
      text: id + " " + "А".repeat(18_000) }],
  }));
  const read = before => fitTaskHistoryPayload({
    start: 0, end: before, total: items.length, nextBefore: null, items: items.slice(0, before),
  }, { maxBytes: 65_536, includeTruncationProof: true });
  const newest = read(items.length);
  const middle = read(newest.nextBefore);
  const oldest = read(middle.nextBefore);
  assert.deepEqual([newest, middle, oldest].map(page => [page.start, page.end, page.nextBefore]),
    [[2, 3, 2], [1, 2, 1], [0, 1, null]]);
  assert.deepEqual([...oldest.items, ...middle.items, ...newest.items], items);
  for (const page of [newest, middle, oldest]) assert.ok(utf8ByteLength(JSON.stringify(page)) <= 65_536);
});

test("page fitting shrinks the unused answer field before the displayed exact final", () => {
  const answer = "А".repeat(20_000);
  const knownFinal = { provider: "codex", threadId: "thread", turnId: "turn", revision: 2 };
  const item = { provider: "codex", threadId: "thread", id: "turn", terminalRevision: 2,
    completed: true, answer, activities: [{ detail: "x".repeat(40_000) }],
    messages: [{ itemId: "final", role: "agent", phase: "final", text: answer }] };
  const page = { start: 4, end: 5, total: 5, nextBefore: 4, items: [item] };
  for (const options of [{}, { preferCompleteTail: true, knownFinal }]) {
    const fitted = fitTaskHistoryPayload(page, { ...options, maxBytes: 65_536,
      includeTruncationProof: true });
    const [final] = fitted.items;
    assert.equal(final.messages[0].text === answer, true);
    assert.equal(final.messages[0].transportOriginalTextSha256, undefined);
    assert.ok(utf8ByteLength(final.answer) < utf8ByteLength(answer));
    assert.ok(utf8ByteLength(JSON.stringify(fitted)) <= 65_536);
    assert.deepEqual([fitted.start, fitted.end, fitted.nextBefore], [4, 5, 4]);
  }
});

test("task history is fitted by bytes and keeps the newest identity", () => {
  const payload = {
    provider: "codex",
    threadId: "thread",
    title: "Задача",
    total: 10,
    start: 8,
    end: 10,
    nextBefore: 8,
    items: [8, 9].map((index) => ({
      id: `turn-${index}`,
      prompt: "Запрос ".repeat(20_000),
      answer: "Ответ ".repeat(20_000),
      activities: Array.from({ length: 100 }, () => ({ detail: "Действие".repeat(100) })),
      activityGroups: [{
        id: `reasoning-${index}`,
        reasoning: "Рассуждение ".repeat(20_000),
        activities: Array.from({ length: 105 }, (_, activityIndex) => ({
          id: `call-${activityIndex}`,
          label: "Вызов инструмента",
          detail: "Действие".repeat(100),
        })),
      }],
      messages: [
        { itemId: `u-${index}`, role: "user", text: "Запрос ".repeat(20_000) },
        { itemId: `a-${index}`, role: "agent", text: "Ответ ".repeat(20_000) },
      ],
    })),
  };
  const result = fitTaskHistoryPayload(payload, { maxBytes: 96 * 1_024 });
  assert.ok(utf8ByteLength(JSON.stringify(result)) <= 96 * 1_024);
  assert.equal(result.provider, "codex");
  assert.equal(result.threadId, "thread");
  assert.equal(result.items.at(-1).id, "turn-9");
  assert.equal(result.transportTruncated, true);
  assert.ok(result.items.at(-1).activityGroups.length > 0);
});

test("fitting an owned history page leaves shared activity and reasoning intact", () => {
  const reasoning = "Рассуждение 🌧".repeat(3_000);
  const activities = Object.freeze(Array.from({ length: 24 }, (_, id) => Object.freeze({
    id, detail: 'Ответ "\\"\n'.repeat(450),
  })));
  const group = Object.freeze({ reasoning, activities });
  const page = { start: 9, end: 10, nextBefore: 9, items: [{
    id: "turn", activityGroups: [group], activities,
    messages: [{ role: "agent", text: "Ответ".repeat(8_000) }],
  }] };
  const options = { maxBytes: 65_536, reservedBytes: 35 };
  const copied = fitTaskHistoryPayload(page, options);
  const owned = fitTaskHistoryPayload(page, { ...options, ownedProjection: true });
  assert.equal(owned, page);
  assert.deepEqual(owned, copied);
  assert.ok(utf8ByteLength(JSON.stringify(owned)) <= options.maxBytes - options.reservedBytes);
  assert.ok(owned.items[0].activityGroups[0].activities.length < activities.length);
  assert.equal(group.reasoning, reasoning);
  assert.equal(group.activities, activities);
  assert.equal(activities.length, 24);
});

test("dropping a turn budgets the new pagination cursor and JSON escaping exactly", () => {
  const latest = { id: "latest", metadata: '\\"🌧\n\u0001'.repeat(31) };
  const page = { start: 9, end: 11, nextBefore: 9, items: [
    { id: "older", metadata: "🧭".repeat(30_000) }, latest,
  ] };
  const expected = { ...page, start: 10, nextBefore: 10, items: [latest], transportTruncated: true };
  const fittedBytes = utf8ByteLength(JSON.stringify(expected));
  const options = { maxBytes: 65_536, reservedBytes: 65_536 - fittedBytes };
  assert.deepEqual(fitTaskHistoryPayload(page, options), expected);
  assert.throws(() => fitTaskHistoryPayload(page, { ...options, reservedBytes: options.reservedBytes + 1 }),
    TaskHistoryResponseBudgetError);
  assert.equal(page.items.length, 2);
});

test("copy mode accounts for every JSON occurrence of the same activity group", () => {
  const shared = { id: "shared", activities: [{ detail: "x".repeat(100_000) }] };
  const page = { start: 0, end: 1, nextBefore: null, items: [
    { id: "turn", activityGroups: [shared, shared] },
  ] };
  const fitted = fitTaskHistoryPayload(page, { maxBytes: 65_536 });
  const [first, second] = fitted.items[0].activityGroups;
  assert.equal(first, second);
  assert.deepEqual(first.activities, []);
  assert.ok(utf8ByteLength(JSON.stringify(fitted)) <= 65_536);
  assert.equal(shared.activities[0].detail.length, 100_000);
});

test("transport proof identifies only text that the fitter actually clipped", () => {
  const long = 'Полный текст "\\"🌧\n'.repeat(8_000);
  const literal = "Короткий ответ\n…[усечено по лимиту транспорта]";
  const page = { items: [
    { id: "literal", completed: true, messages: [{ role: "agent", text: literal }] },
    { id: "message", completed: true, messages: [{ role: "agent", text: long }] },
    { id: "fallback", completed: true, answer: long },
  ] };
  const options = { maxBytes: 65_536, includeTruncationProof: true };
  const fitted = fitTaskHistoryPayload(page, options);
  const digest = createHash("sha256").update(JSON.stringify(long)).digest("hex");
  assert.deepEqual(fitted.items[0].messages[0], { role: "agent", text: literal });
  assert.equal(fitted.items[1].messages[0].transportOriginalTextSha256, digest);
  assert.equal(fitted.items[2].transportOriginalAnswerSha256, digest);
  assert.notEqual(fitted.items[1].messages[0].text, long);
  assert.notEqual(fitted.items[2].answer, long);
  assert.ok(utf8ByteLength(JSON.stringify(fitted)) <= options.maxBytes);
  const withoutProof = fitTaskHistoryPayload(page, { maxBytes: options.maxBytes });
  const reservedBytes = options.maxBytes - utf8ByteLength(JSON.stringify(withoutProof));
  assert.deepEqual(fitTaskHistoryPayload(page, { ...options, reservedBytes }), withoutProof);
});
