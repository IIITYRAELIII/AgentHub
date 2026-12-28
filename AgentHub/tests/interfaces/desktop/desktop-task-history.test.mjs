import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ManagedRunHistoryService } from "../../../src/application/managed-run-history-service.mjs";
import { MessageReceiptRegistry } from "../../../src/infrastructure/persistence/message-receipts.mjs";
import { fitTaskHistoryPayload } from "../../../src/domain/response-budget.mjs";
import { codexItemActivity, turnActivityPreview } from "../../../src/domain/run-activity.mjs";
import { messageWithTaskReferences } from "../../../src/domain/task-board-task.mjs";
import { readCodexTracePage } from "../../../src/providers/codex/codex-trace-page.mjs";
import { codexTraceActivityDetails, codexTraceEntry } from "../../../src/providers/codex/codex-rollout-activity.mjs";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("display column migrates existing messages without rewriting their raw text", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-display-migration-"));
  const filePath = path.join(directory, "tasks.json");
  const task = { provider: "codex", threadId: "thread-1", projectRoot: directory };
  let store = new LocalTaskSyncStore({ filePath });
  try {
    await store.load();
    await store.recordHistory(task, [{ id: "turn-legacy", messages: [
      { role: "user", itemId: "old-user", clientUserMessageId: "old-client", text: "Обычное сообщение" },
    ] }]);
    store.close();
    const database = new DatabaseSync(path.join(directory, "journal.sqlite"));
    try {
      database.exec("ALTER TABLE task_read_model_messages DROP COLUMN display_text");
      database.prepare("UPDATE task_read_model_meta SET value = '11' WHERE key = 'schema_version'").run();
    } finally { database.close(); }
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    const message = store.history(task)[0].messages[0];
    assert.equal(message.text, "Обычное сообщение");
    assert.equal(message.clientUserMessageId, "old-client");
    assert.equal(message.userDisplay, undefined);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("receipt display survives terminal persistence, receipt eviction and provider history refresh", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-user-display-"));
  const filePath = path.join(directory, "tasks.json");
  const identity = { provider: "codex", threadId: "thread-1", clientUserMessageId: "client-1" };
  const receipts = new MessageReceiptRegistry({ limit: 1 });
  const displayText = "Как продолжать?\nОтвет: Делай";
  const raw = "Ответ на вопрос агента [call-123]\nИсходный Thread: thread-1\nИсходный ход: turn-original\n\n" + displayText;
  receipts.reserve(identity, "frozen-fingerprint", { accepted: true, displayText });
  let store = new LocalTaskSyncStore({ filePath });
  try {
    await store.load();
    const run = { ...identity, projectRoot: directory, turnId: "turn-answer", promptPreview: raw,
      userMessages: [{ role: "user", itemId: "user-answer", clientUserMessageId: identity.clientUserMessageId, text: raw }], responseText: "Готово" };
    const service = new ManagedRunHistoryService({ taskSyncStore: store, mergeActiveHistory: mergeActiveTaskHistory,
      receiptForMessage: (key) => receipts.get(key), nowIso: () => "2026-09-11T08:00:00.000Z", nowMs: () => 123, hubExecutionOwner: "hub" });
    assert.equal((await service.persist(run, { active: false, status: "completed" })).failed, undefined);
    const user = store.history(run)[0].messages.find((message) => message.role === "user");
    assert.equal(user.text, raw);
    assert.equal(user.userDisplay.text, displayText);
    receipts.reserve({ ...identity, clientUserMessageId: "next-client" }, "next-fingerprint", { accepted: true });
    assert.equal(receipts.get(identity), null);
    store.close();
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    const providerHistory = store.history(run).map((turn) => ({ ...turn, messages: turn.messages.map(({ userDisplay, ...message }) => message) }));
    await store.recordHistory(run, providerHistory);
    const setup = fixture({ run: null, history: store.history(run), receipts: { forMessage: (key) => receipts.get(key) } });
    const result = await setup.desktopTaskHistory({ provider: "codex", threadId: "thread-1", includeActive: false });
    const projected = result.items.find((turn) => turn.id === run.turnId).messages.find((message) => message.role === "user");
    assert.equal(projected.text, displayText);
    assert.equal(projected.clientUserMessageId, identity.clientUserMessageId);
    assert.equal(store.history(run)[0].messages.find((message) => message.role === "user").text, raw);
    setup.state.history[0].messages.find((message) => message.role === "user").userDisplay.threadId = "wrong-thread";
    const conflicting = await setup.desktopTaskHistory({ provider: "codex", threadId: "thread-1", includeActive: false });
    assert.equal(conflicting.items[0].messages.find((message) => message.role === "user").text, raw);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
import {
  createDesktopTaskHistoryFactory,
  mergeCachedTaskHistory,
  mergeDurableTaskHistory,
} from "../../../src/interfaces/desktop/desktop-task-history.mjs";
import { durableUserCommandItemId } from "../../../src/domain/stream-message-pin.mjs";
import {
  mergeActiveTaskHistory,
  mergeCompletedTaskHistory,
} from "../../../src/application/task-history.mjs";
const CODEX_CONTEXT_PROBE_PROMPT = "Ответь строго: AGENT_HUB_CONTEXT_PROBE_OK_V1";
const CODEX_CONTEXT_PROBE_RESPONSE = "AGENT_HUB_CONTEXT_PROBE_OK_V1";
import {
  createInterstreamMessage,
  interstreamAuditContentHash,
} from "../../../src/domain/interstream-message.mjs";
import { LocalTaskSyncStore } from "../../../src/infrastructure/persistence/task-sync-store.mjs";
import { ProviderRunTerminalStore, readHistoryLocalInterruptions } from "../../../src/infrastructure/persistence/provider-run-terminal-store.mjs";
import { ProviderTurnTerminalStore } from "../../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { TaskViewController } from "../../../src/interfaces/telegram/task-view-controller.mjs";
import { createTaskViewComposition } from "../../../src/composition/task-view-composition.mjs";
import { readCodexRolloutActivity, readCodexRolloutActivityOnCurrentThread } from "../../../src/providers/codex/codex-rollout-activity.mjs";

const ANNOTATION_SOURCE = {
  version: 1,
  provider: "codex",
  threadId: "thread-source",
  turnId: "turn-source",
  itemId: "item-source",
  role: "agent",
  messageKey: "provider\u001fcodex\u001fthread-source\u001fturn-source\u001fitem-source\u001fagent",
  surfaceKind: "message-body",
  surfaceIndex: 0,
  start: 0,
  end: 6,
  contentHash: `sha256:${"a".repeat(64)}`,
  surfaceHash: `sha256:${"b".repeat(64)}`,
  selectionHash: `sha256:${"c".repeat(64)}`,
};

test("first history accepts citation packets only from the exact committed final", async () => {
  const identity = { provider: "codex", threadId: "thread-1", turnId: "first-final" };
  const text = "Ответ Цитата 1";
  const summary = { ...identity, text, terminalRevision: 1, updatedAt: "2026-07-30T11:00:00Z" };
  const references = [{ index: 1, position: { start: 6, end: text.length },
    target: { clientUserMessageId: "cited-prompt", explicitBatch: true, batchScoped: true } }];
  const annotations = [{ text: "Exact source", annotation: "Comment" }];
  const source = { role: "user", itemId: "root", clientUserMessageId: "cited-prompt",
    text: "Question", responseAnnotations: annotations };
  const commentary = { role: "agent", itemId: "progress", phase: "commentary", text: "Progress" };
  const terminal = { ...summary, responseAnnotationReferences: references, userMessages: [source] };
  for (const candidate of [terminal, { ...terminal, terminalRevision: 2 }, { ...terminal, text: "Other" },
    { ...terminal, threadId: "foreign" }]) {
    const { desktopTaskHistory } = fixture({
      run: null,
      history: [{ id: identity.turnId, active: true, messages: [commentary] }],
      latestMessage: () => summary,
      committedAnswer: () => candidate,
    });
    const item = (await desktopTaskHistory({})).items.find(turn => turn.id === identity.turnId);
    if (candidate === terminal) {
      const final = item.messages.find(message => message.phase === "final");
      assert.equal(final.itemId, "first-final:agent:final");
      assert.deepEqual(final.responseAnnotationReferences, references);
      assert.deepEqual(item.messages.find(message => message.role === "user").responseAnnotations, annotations);
      assert.equal(item.messages.find(message => message.itemId === "progress").phase, "commentary");
    } else {
      assert.ok(item.messages.every(message => !message.responseAnnotationReferences && message.role !== "user"));
    }
  }
  const { desktopTaskHistory } = fixture({
    run: null,
    history: [{ id: identity.turnId, completed: true, terminalRevision: 1, answer: text,
      messages: [{ role: "agent", itemId: "native-final", phase: "final", text, responseAnnotationReferences: [] }] }],
    latestMessage: () => summary,
    committedAnswer: () => assert.fail("An indexed terminal does not require a second read"),
  });
  assert.deepEqual((await desktopTaskHistory({})).items[0].messages[0].responseAnnotationReferences, []);
});

test("the first OpenCode history read includes the exact committed final before the indexed write", async () => {
  const identity = { provider: "opencode", threadId: "native-thread", turnId: "native-turn" };
  const user = { role: "user", itemId: identity.turnId, clientUserMessageId: "original-command", text: "Question" };
  const group = { id: "before-final", phase: "commentary", sourceItemId: "commentary", reasoning: "Progress" };
  const body = "The whole answer.\nSecond paragraph.";
  const terminal = { ...identity, terminalRevision: 1, status: "completed", text: body,
    responseItemId: "exact-final-item", clientUserMessageId: user.clientUserMessageId, userMessages: [user],
    updatedAt: "2026-07-30T11:00:02Z", startedAt: "2026-07-30T11:00:00Z",
    openCodeHistory: { activityGroups: [group] } };
  const active = { id: identity.turnId, active: true, messages: [
    user, { role: "agent", itemId: "commentary", phase: "commentary", text: "Progress" },
  ] };
  const create = (committedAnswer, history = [active]) => fixture({
    activeProvider: identity.provider, threadId: identity.threadId, entries: [identity],
    run: null, history, committedAnswer, mergeActive: mergeActiveTaskHistory,
  }).desktopTaskHistory;
  const read = create(() => terminal);
  const knownFinal = { ...identity, revision: 1 };
  const { items: [item] } = await read({ knownFinal });
  assert.equal(item.completed, true);
  assert.equal(item.terminalRevision, 1);
  assert.equal(item.answer, body);
  assert.deepEqual(item.messages.map(({ role, itemId, phase, clientUserMessageId }) =>
    [role, itemId, phase, clientUserMessageId]), [
    ["user", user.itemId, undefined, user.clientUserMessageId],
    ["agent", terminal.responseItemId, "final", undefined],
  ]);
  assert.equal(item.activityGroups[0].reasoning, group.reasoning);
  const wrong = await create(() => ({ ...terminal, threadId: "other-thread" }))({ knownFinal });
  const newer = await read({ knownFinal: { ...knownFinal, revision: 2 } });
  assert.equal(wrong.items[0].completed, false);
  assert.equal(newer.items[0].completed, false);
  for (const completedAtRevision of [1, 2]) {
    const indexedGroup = { ...group, id: "indexed-proof", reasoning: "Indexed evidence" };
    const indexed = create(() => assert.fail("indexed final should skip the ledger"),
      [{ ...active, active: false, completed: true, status: "completed", completedAtRevision, answer: body,
        activityGroups: [indexedGroup] }]);
    const indexedPage = await indexed({ knownFinal });
    assert.equal(indexedPage.items[0].terminalRevision, completedAtRevision);
    assert.equal(indexedPage.items[0].activityGroups[0].reasoning, indexedGroup.reasoning);
  }
});

function fixture(overrides = {}) {
  const calls = {
    binding: null,
    merged: null,
    fit: null,
    attachments: [],
    refreshes: 0,
  };
  const entries = [{
    workspaceName: "Agent HUB",
    streamName: "Themes",
    provider: "codex",
    projectRoot: "D:/work",
    threadId: "thread-1",
    title: "Задача",
  }];
  const sourceHistory = Array.from({ length: 4 }, (_, index) => ({
    id: `turn-${index + 1}`,
    prompt: `Вопрос ${index + 1}`,
    answer: `Ответ ${index + 1}`,
    status: index === 3 ? "running" : "completed",
    active: index === 3,
    completed: index < 3,
    startedAt: `2026-07-30T10:0${index}:00.000Z`,
    completedAt: `2026-07-30T10:0${index}:30.000Z`,
    activities: Array.from({ length: 105 }, (__, activity) => activity),
    messages: [
      {
        itemId: `user-${index + 1}`,
        clientUserMessageId: `client-${index + 1}`,
        role: "user",
        text: `Сообщение ${index + 1}`,
      },
      {
        itemId: `agent-${index + 1}`,
        role: "agent",
        phase: "final",
        text: `Ответ агента ${index + 1}`,
      },
      { role: "tool", text: "Скрыто" },
    ],
  }));
  const state = {
    activeProvider: "codex",
    threadId: "thread-1",
    chatId: 42,
    entries,
    history: sourceHistory,
    run: {
      id: "run-1",
      provider: "codex",
      threadId: "thread-1",
      turnId: "turn-live",
      promptPreview: "Текущий вопрос",
      responseText: "Текущий ответ",
      clientUserMessageId: "client-live",
      userMessages: [
        { role: "user", clientUserMessageId: "client-live", text: "Текущий вопрос" },
        { role: "user", clientUserMessageId: "client-steer", text: "Уточнение" },
      ],
      responseItemId: "response-live",
      activities: [{ type: "reasoning" }],
      activityGroups: [{ id: "commentary-1", reasoning: "Проверяю.", activities: [{ type: "reasoning" }] }],
      startedAt: "2026-07-30T11:00:00.000Z",
      messageAttachments: [{ id: "live.png", name: "live.png", type: "image/png" }],
    },
    catalogRefresh: null,
    ...overrides,
  };
  if (!state.refresh) {
    state.refresh = async () => ({ history: structuredClone(state.history) });
  }
  const desktopTaskHistory = createDesktopTaskHistoryFactory({
    readQuestionAnswers: overrides.readQuestionAnswers,
    backgroundVisibility: overrides.backgroundVisibility,
    readLocalInterruptions: overrides.readLocalInterruptions,
    selection: {
      activeProvider: () => state.activeProvider,
      threadId: () => state.threadId,
      chatId: () => state.chatId,
    },
    catalog: {
      entries: () => state.entries,
      refresh: async () => state.catalogRefresh ? state.catalogRefresh() : state.entries,
    },
    historyReader: {
      ...(overrides.readPage ? { readPage: overrides.readPage } : {}),
      ...(overrides.readTurn ? { readTurn: overrides.readTurn } : {}),
      committedAnswer: overrides.committedAnswer,
      readCommittedCitation: overrides.readCommittedCitation,
      supersededAnswer: overrides.supersededAnswer,
      read: async (binding, options = {}) => {
        calls.binding = binding;
        const history = structuredClone(state.history);
        return {
          history: state.honorHistoryReadLimit && Number(options.limit) > 0
            ? history.slice(-Number(options.limit))
            : history,
        };
      },
      refresh: async (binding, options) => {
        calls.refreshes += 1;
        return state.refresh(binding, options);
      },
    },
    runs: {
      forTask: () => state.run,
    },
    latestMessage: overrides.latestMessage ?? (() => null),
    forgetLastMessage: overrides.forgetLastMessage ?? (async () => false),
    historyMerger: {
      mergeActive: overrides.mergeActive ?? ((history, active) => {
        calls.merged = active;
        history.push({ id: active.turnId, ...active });
      }),
      mergeCompleted: mergeCompletedTaskHistory,
    },
    receipts: overrides.receipts ?? {
      forMessage: (message) => ({
        ...message,
        createdAt: "2026-07-30T09:59:00.000Z",
        result: {
          attachments: [{ id: `${message.clientUserMessageId}.png`, type: "image/png" }],
        },
      }),
      forTurn: () => null,
    },
    interstreamOriginForClientMessage: overrides.interstreamOriginForClientMessage ?? (() => null),
    responseBudget: {
      fit: (payload, options) => {
        calls.fit = options;
        return state.fit ? state.fit(payload, options) : payload;
      },
    },
    attachmentImporter: async (sources) => {
      calls.attachments.push(sources);
      return sources.map((item) => ({
        id: item.value.split("/").at(-1),
        type: "image/png",
      }));
    },
  });
  return { desktopTaskHistory, state, calls };
}

test("explicit trace page uses the exact local binding without reading or merging conversation history", async () => {
  const request = { turnId: "turn-old", offset: 50, sourceHash: "prefix-hash" };
  const page = { turnId: request.turnId, groups: [], nextOffset: null };
  const { desktopTaskHistory, calls } = fixture({
    refresh: async (binding, options) => {
      assert.equal(binding.threadId, "thread-1");
      assert.deepEqual(options, { tracePage: request });
      return page;
    },
  });
  assert.deepEqual(await desktopTaskHistory({ provider: "codex", threadId: "thread-1", tracePage: request }),
    { provider: "codex", threadId: "thread-1", tracePage: page });
  assert.equal(calls.refreshes, 1);
  assert.equal(calls.binding, null);
  assert.equal(calls.merged, null);
  await assert.rejects(desktopTaskHistory({ provider: "codex", threadId: "foreign", tracePage: request }), /каталоге/u);
  assert.equal(calls.refreshes, 1);
});

test("durable history merges equivalent synthetic final-answer copies", () => {
  const history = mergeDurableTaskHistory([{
    id: "turn-1",
    messages: [{
      itemId: "turn-1:rollout-agent:final",
      role: "agent",
      text: "Готово",
    }],
  }], [{
    id: "turn-1",
    messages: [
      { itemId: "turn-1:agent:live", role: "agent", text: "Готово" },
      { itemId: "turn-1:agent:final", role: "agent", text: "Готово" },
    ],
  }]);

  assert.equal(history[0].messages.length, 1);
  assert.equal(history[0].messages[0].text, "Готово");
});

test("durable terminal final adopts exact provider citation references without a duplicate", () => {
  const turnId = "turn-citation-final";
  const [turn] = mergeDurableTaskHistory([{
    id: turnId,
    messages: [{
      itemId: "provider-final-item",
      role: "agent",
      phase: "final",
      text: "Цитата 1\nГотово",
      responseAnnotationReferences: [{ index: 1 }],
    }],
  }], [{
    id: turnId,
    messages: [{
      itemId: `${turnId}:rollout-agent:final`,
      role: "agent",
      text: "Цитата 1\nГотово",
    }],
  }]);

  assert.equal(turn.messages.length, 1);
  assert.equal(turn.messages[0].itemId, `${turnId}:rollout-agent:final`);
  assert.deepEqual(turn.messages[0].responseAnnotationReferences, [{ index: 1 }]);
});

test("durable terminal final never adopts citation references across an unsafe identity", () => {
  const turnId = "turn-citation-final";
  const cases = [{
    name: "wrong canonical target",
    canonicalItemId: `other-${turnId}:rollout-agent:final`,
    hydratedMessages: [{
      itemId: "provider-final-item",
      role: "agent",
      phase: "final",
      responseAnnotationReferences: [{ index: 1 }],
    }],
  }, {
    name: "non-final provider item",
    canonicalItemId: `${turnId}:rollout-agent:final`,
    hydratedMessages: [{
      itemId: "provider-commentary-item",
      role: "agent",
      phase: "commentary",
      responseAnnotationReferences: [{ index: 1 }],
    }],
  }, {
    name: "ambiguous provider final items",
    canonicalItemId: `${turnId}:rollout-agent:final`,
    hydratedMessages: [{
      itemId: "provider-final-one",
      role: "agent",
      phase: "final",
      responseAnnotationReferences: [{ index: 1 }],
    }, {
      itemId: "provider-final-two",
      role: "agent",
      phase: "final",
      responseAnnotationReferences: [{ index: 2 }],
    }],
  }];
  for (const { name, canonicalItemId, hydratedMessages } of cases) {
    const [turn] = mergeDurableTaskHistory([{
      id: turnId,
      messages: hydratedMessages,
    }], [{
      id: turnId,
      messages: [{
        itemId: canonicalItemId,
        role: "agent",
        text: "Готово",
      }],
    }]);

    const canonical = turn.messages.find((message) => (
      message.itemId === canonicalItemId
    ));
    assert.deepEqual(canonical?.responseAnnotationReferences ?? [], [], name);
    assert.equal(turn.messages.length, hydratedMessages.length + 1, name);
  }
});

test("sparse durable history does not erase an already known interstream author", () => {
  const history = mergeDurableTaskHistory([{
    id: "turn-1",
    messages: [{
      itemId: "turn-1:user",
      role: "user",
      text: "Проверь",
      author: "Agent HUB - Release Manager (Codex)",
    }],
  }], [{
    id: "turn-1",
    messages: [{ itemId: "turn-1:user", role: "user", text: "Проверь" }],
  }]);

  assert.equal(history[0].messages.some((message) => (
    message.author === "Agent HUB - Release Manager (Codex)"
  )), true);
});

test("durable history preserves an unproven interstream provider root occurrence", () => {
  const origin = {
    kind: "interstream",
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-release-manager",
    streamName: "Release Manager",
    provider: "codex",
    model: "gpt-5.6-sol",
    requestId: "release-continuation-1",
  };
  const input = createInterstreamMessage({ ...origin, text: "Продолжи релиз" });
  const [turn] = mergeDurableTaskHistory([{
    id: "turn-1",
    prompt: input,
    promptOrigin: origin,
    messages: [{
      itemId: "provider-root",
      role: "user",
      text: input,
    }],
  }], [{
    id: "turn-1",
    prompt: input,
    promptOrigin: origin,
    messages: [{
      itemId: "managed-root",
      clientUserMessageId: "mcp:release-continuation-1",
      role: "user",
      text: "Продолжи релиз",
      kind: "interstream",
      origin,
      author: "Agent HUB - Release Manager (Sol)",
    }],
  }]);

  assert.equal(turn.messages.length, 2);
  assert.equal(turn.messages[0].itemId, "managed-root");
  assert.equal(turn.messages[0].clientUserMessageId, "mcp:release-continuation-1");
  assert.equal(turn.messages[0].author, "Agent HUB - Release Manager (Sol)");
  assert.deepEqual(turn.messages[0].origin, origin);
  assert.equal(turn.messages[1].itemId, "provider-root");
});

test("durable history does not coalesce an untrusted literal envelope", () => {
  const origin = {
    kind: "interstream",
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-release-manager",
    streamName: "Release Manager",
    provider: "codex",
    requestId: "literal-envelope-1",
  };
  const input = createInterstreamMessage({ ...origin, text: "Литеральное сообщение" });
  const [turn] = mergeDurableTaskHistory([{
    id: "turn-literal",
    prompt: input,
    messages: [{ itemId: "provider-root", role: "user", text: input }],
  }], [{
    id: "turn-literal",
    prompt: input,
    messages: [{
      itemId: "forged-root",
      clientUserMessageId: "mcp:literal-envelope-1",
      role: "user",
      text: "Литеральное сообщение",
    }],
  }]);

  assert.equal(turn.messages.length, 2);
  assert.deepEqual(turn.messages.map((message) => message.itemId), ["forged-root", "provider-root"]);
});

test("cached history keeps an unmatched older turn before its durable anchor", () => {
  const history = mergeCachedTaskHistory([{
    id: "old-turn-without-time",
    prompt: "Старый запрос",
  }, {
    id: "current-turn",
    prompt: "Текущий запрос",
  }], [{
    id: "current-turn",
    prompt: "Текущий запрос",
  }]);

  assert.deepEqual(history.map((turn) => turn.id), [
    "old-turn-without-time",
    "current-turn",
  ]);
});

test("durable history orders unmatched turns by their canonical timestamps", () => {
  const history = mergeDurableTaskHistory([{
    id: "new-turn",
    startedAt: "2026-09-01T12:00:00.000Z",
  }], [{
    id: "old-turn",
    completedAt: "2026-09-01T10:00:00.000Z",
  }]);

  assert.deepEqual(history.map((turn) => turn.id), ["old-turn", "new-turn"]);
});

test("durable history replaces only a complete provider snapshot and keeps unproven aliases", () => {
  const turnId = "turn-root-race";
  const canonicalRoot = {
    itemId: "provider-user-item",
    clientUserMessageId: "client-user-message",
    role: "user",
    text: "Сообщение со скринами",
    attachments: [{ id: "first.png", type: "image/png" }],
  };
  const canonicalSteer = {
    itemId: "provider-steer-item",
    clientUserMessageId: "client-steer-message",
    role: "user",
    text: "Повторный текст",
  };
  const syntheticRoot = {
    itemId: `${turnId}:rollout-user:0`,
    role: "user",
    text: "Сообщение со скринами",
    attachments: [{ id: "second.png", type: "image/png" }],
  };
  const syntheticSteer = {
    itemId: `${turnId}:rollout-user:1`,
    role: "user",
    text: "Повторный текст",
  };

  const [canonicalHydrated] = mergeDurableTaskHistory(
    [{ id: turnId, userMessageSnapshotAuthority: "complete", messages: [canonicalRoot, canonicalSteer] }],
    [{ id: turnId, userMessageSnapshotAuthority: "complete", messages: [syntheticRoot, syntheticSteer] }],
  );
  assert.deepEqual(canonicalHydrated.messages.map((message) => message.itemId), [
    "provider-user-item",
    "provider-steer-item",
  ]);
  const [repeatedCanonicalHydration] = mergeDurableTaskHistory(
    [canonicalHydrated],
    [canonicalHydrated],
  );
  assert.deepEqual(repeatedCanonicalHydration.messages, canonicalHydrated.messages);

  const [unkeyedHydrated] = mergeDurableTaskHistory(
    [{ id: turnId, userMessageSnapshotAuthority: "complete", messages: [syntheticRoot, syntheticSteer] }],
    [{ id: turnId, userMessageSnapshotAuthority: "complete", messages: [canonicalRoot, canonicalSteer] }],
  );
  assert.deepEqual(unkeyedHydrated.messages.map((message) => message.itemId), [
    "provider-user-item",
    "provider-steer-item",
    `${turnId}:rollout-user:0`,
    `${turnId}:rollout-user:1`,
  ]);
});

test("durable history preserves a sparse canonical steer without ordinal migration", () => {
  const turnId = "turn-sparse-steer";
  const syntheticRoot = {
    itemId: `${turnId}:rollout-user:0`,
    role: "user",
    text: "11 сек..",
  };
  const syntheticSteer = {
    itemId: `${turnId}:rollout-user:1`,
    role: "user",
    text: "11 сек..",
    attachments: [{ id: "legacy.png", type: "image/png" }],
  };
  const canonicalSteer = {
    itemId: "canonical-steer",
    clientUserMessageId: "b74897d2-0ba2-48e8-a378-cde19f96dbb2",
    role: "user",
    text: "11 сек..",
    attachmentSources: [{ type: "path", value: "C:/AgentHub/attachments/canonical.png" }],
  };

  const [canonicalHydrated] = mergeDurableTaskHistory(
    [{ id: turnId, userMessageSnapshotAuthority: "complete", messages: [syntheticRoot, canonicalSteer] }],
    [{ id: turnId, userMessageSnapshotAuthority: "complete", messages: [syntheticRoot, syntheticSteer] }],
  );
  assert.deepEqual(canonicalHydrated.messages.map((message) => message.itemId), [
    `${turnId}:rollout-user:0`,
    "canonical-steer",
  ]);
  const [unkeyedHydrated] = mergeDurableTaskHistory(
    [{ id: turnId, userMessageSnapshotAuthority: "complete", messages: [syntheticRoot, syntheticSteer] }],
    [{ id: turnId, userMessageSnapshotAuthority: "complete", messages: [syntheticRoot, canonicalSteer] }],
  );
  assert.deepEqual(unkeyedHydrated.messages.map((message) => message.itemId), [
    "canonical-steer",
    `${turnId}:rollout-user:0`,
    `${turnId}:rollout-user:1`,
  ]);
  assert.equal(unkeyedHydrated.messages[0].clientUserMessageId, "b74897d2-0ba2-48e8-a378-cde19f96dbb2");
});

test("durable history preserves a real steer beside the root message", () => {
  const turnId = "turn-with-steer";
  const [turn] = mergeDurableTaskHistory([{
    id: turnId,
    messages: [{
      itemId: `${turnId}:rollout-user:0`,
      role: "user",
      text: "Корневой запрос",
    }],
  }], [{
    id: turnId,
    messages: [{
      itemId: "root-client",
      clientUserMessageId: "root-client",
      turnUserSlot: "root",
      role: "user",
      text: "Корневой запрос",
    }, {
      itemId: "steer-client",
      clientUserMessageId: "steer-client",
      turnUserSlot: "steer",
      role: "user",
      text: "Корневой запрос",
    }],
  }]);

  assert.deepEqual(turn.messages.map((message) => message.itemId), [
    "root-client",
    "steer-client",
    `${turnId}:rollout-user:0`,
  ]);
});

test("complete provider hydration replaces an unowned stale message without itemId enrichment", () => {
  const history = mergeDurableTaskHistory([{
    id: "turn-new",
    userMessageSnapshotAuthority: "complete",
    startedAt: "2026-08-09T20:02:33.000Z",
    completedAt: "2026-08-09T20:03:14.000Z",
    messages: [{
      itemId: "client-new",
      role: "user",
      text: "Новый запрос",
      time: "2026-08-09T20:02:33.000Z",
    }],
  }], [{
    id: "turn-new",
    userMessageSnapshotAuthority: "complete",
    startedAt: "2026-08-09T19:29:18.000Z",
    completedAt: "2026-08-09T20:03:14.000Z",
    messages: [{
      itemId: "client-new",
      role: "user",
      text: "Новый запрос",
      time: "2026-08-09T19:29:18.000Z",
      attachments: [{ id: "screen.png", type: "image/png" }],
    }],
  }]);

  assert.equal(history[0].startedAt, "2026-08-09T20:02:33.000Z");
  assert.equal(history[0].messages[0].time, "2026-08-09T20:02:33.000Z");
  assert.equal(history[0].messages[0].attachments, undefined);
});

test("desktop history replays source-owned incremental occurrences exactly once", () => {
  const first = {
    role: "user",
    text: "Одинаковый текст",
    sourceOccurrenceId: `codex-rollout:${"5".repeat(64)}`,
  };
  const appended = {
    ...first,
    sourceOccurrenceId: `codex-rollout:${"6".repeat(64)}`,
  };
  let history = [];
  const hydrate = (messages) => {
    history = mergeDurableTaskHistory([{
      id: "turn-incremental-replay",
      userMessageSnapshotAuthority: "incremental",
      messages,
    }], history);
  };

  hydrate([first]);
  hydrate([first]);
  hydrate([first]);
  assert.equal(history[0].messages.filter((message) => message.role === "user").length, 1);
  hydrate([first, appended]);
  hydrate([first, appended]);
  assert.deepEqual(
    history[0].messages.filter((message) => message.role === "user")
      .map((message) => message.sourceOccurrenceId),
    [first.sourceOccurrenceId, appended.sourceOccurrenceId],
  );
});

test("desktop history uses exact steer intake and leaves an untimed steer unknown", async () => {
  let receipt = { createdAt: "2026-09-09T16:05:45.479Z", result: {} };
  const { desktopTaskHistory, state } = fixture({
    run: null,
    receipts: {
      forMessage: ({ clientUserMessageId }) => clientUserMessageId === "steer" ? receipt : null,
      forTurn: () => null,
    },
  });
  state.history = [{
    id: "turn-timing", status: "completed", completed: true,
    startedAt: "2026-09-09T15:51:11.165Z", completedAt: "2026-09-09T16:10:00.000Z",
    messages: [
      { role: "user", clientUserMessageId: "root", itemId: "root", text: "Root" },
      { role: "user", clientUserMessageId: "steer", itemId: "steer", text: "Later",
        time: "2026-09-09T16:05:47.070Z" },
    ],
  }];
  const read = async () => (await desktopTaskHistory({ limit: 1, includeActive: false })).items[0].messages[1];
  assert.equal((await read()).time, receipt.createdAt);
  assert.equal((await read()).submittedAt, receipt.createdAt);
  delete state.history[0].messages[1].time;
  assert.equal((await read()).time, receipt.createdAt);
  receipt = null;
  // Previously observed message time remains valid in the history cache.
  assert.equal((await read()).time, "2026-09-09T16:05:47.070Z");
  const cold = fixture({
    run: null, history: state.history,
    receipts: { forMessage: () => null, forTurn: () => null },
  });
  const coldResult = await cold.desktopTaskHistory({ limit: 1, includeActive: false });
  assert.equal(coldResult.items[0].messages[1].time, null);
});

test("desktop history replaces an enriched App Server source occurrence", () => {
  const sourceOccurrenceId = `codex-app-server:${"b".repeat(64)}`;
  const initial = {
    role: "user",
    text: "Provider projection",
    sourceOccurrenceId,
  };
  const enriched = {
    role: "user",
    text: "Accepted projection",
    sourceOccurrenceId,
    clientUserMessageId: "desktop-accepted",
    origin: { streamId: "desktop-owner" },
  };
  let history = mergeDurableTaskHistory([{
    id: "desktop-enrichment-turn",
    userMessageSnapshotAuthority: "incremental",
    messages: [initial],
  }], []);
  history = mergeDurableTaskHistory([{
    id: "desktop-enrichment-turn",
    userMessageSnapshotAuthority: "incremental",
    messages: [enriched],
  }], history);
  history = mergeDurableTaskHistory([{
    id: "desktop-enrichment-turn",
    userMessageSnapshotAuthority: "incremental",
    messages: [initial],
  }], history);

  const users = history[0].messages.filter((message) => message.role === "user");
  assert.equal(users.length, 1);
  assert.equal(users[0].clientUserMessageId, "desktop-accepted");
  assert.deepEqual(users[0].origin, { streamId: "desktop-owner" });
});

test("the first DashBot click shows the bounded history while older turns are still loading", { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-dashbot-history-"));
  const rolloutPath = path.join(directory, "rollout.jsonl");
  const store = new LocalTaskSyncStore({ filePath: path.join(directory, "tasks.json") });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await store.load();
  const binding = { provider: "codex", threadId: "thread-1", streamId: "dashbot-stream",
    workspaceName: "Other", streamName: "DashBot", projectRoot: directory };
  const rows = [{ type: "session_meta", payload: { id: binding.threadId } }];
  const completedIds = ["first-done", ...Array.from({ length: 29 }, (_, index) => `old-${index + 2}`), "second-done"];
  for (const [index, turnId] of [...completedIds, "turn-live"].entries()) {
    const timestamp = new Date(Date.UTC(2026, 6, 30, 10, index)).toISOString();
    rows.push(
      { type: "event_msg", timestamp, payload: { type: "task_started", turn_id: turnId } },
      { type: "response_item", timestamp, payload: {
        type: "message", role: "user", id: `user-${turnId}`,
        internal_chat_message_metadata_passthrough: { turn_id: turnId },
        content: [{ type: "input_text", text: `Synthetic request ${turnId}` }],
      } },
    );
    if (turnId === "second-done") {
      const commentary = "x".repeat(8_000);
      for (let index = 0; index < 2_250; index += 1) {
        rows.push({ type: "event_msg", timestamp, payload: {
          type: "agent_message", turn_id: turnId, message: commentary, phase: "commentary",
        } });
      }
    }
    if (turnId !== "turn-live") {
      rows.push({ type: "event_msg", timestamp, payload: {
        type: "task_complete", turn_id: turnId, last_agent_message: `Result ${turnId}`,
      } });
    }
  }
  await writeFile(rolloutPath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const view = createTaskViewComposition({
    taskSyncStore: store,
    findCodexRolloutPath: async () => rolloutPath,
    readCodexRolloutActivity,
  });
  const reads = [];
  const releaseOlder = Promise.withResolvers();
  const startedOlder = Promise.withResolvers();
  const importedOlder = Promise.withResolvers();
  const { desktopTaskHistory, calls } = fixture({
    entries: [binding],
    backgroundVisibility: () => ({ thread: ref => ref.threadId === "thread-1" }),
    readPage: (refs, options) => store.readHistoryPage(refs, options),
    refresh: async (target, options) => {
      reads.push(Boolean(options.fullHistory));
      if (options.fullHistory) {
        startedOlder.resolve();
        await releaseOlder.promise;
      }
      const result = await view.readHistory(target, options);
      if (options.fullHistory) importedOlder.resolve();
      return result;
    },
    latestMessage: () => ({ turnId: "turn-live", text: "Live answer", updatedAt: "2026-07-30T11:00:00Z" }),
  });
  const query = { provider: binding.provider, threadId: binding.threadId, streamId: binding.streamId, limit: 30 };
  const cold = await desktopTaskHistory({ ...query, coldHistory: true });
  assert.equal(cold.total, 0);
  assert.deepEqual(reads, []);
  const followup = { ...query, refreshSource: true, preferLocalHistory: true };
  const settling = desktopTaskHistory({ ...followup, knownVersion: cold.version });
  let first;
  try {
    first = await Promise.race([
      settling,
      // The response must settle while the full reader is still held.
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error("Page is waiting on the older rollout")), 5_000);
        settling.then(() => clearTimeout(timer), () => clearTimeout(timer));
      }),
    ]);
    assert.deepEqual(first.items.map(turn => turn.id), ["second-done"]);
    assert.equal(first.total, 1);
    assert.equal(first.sourceFresh, false);
    assert.equal(first.recoveryDeferred, true);
    assert.ok(first.sourceRefreshId);
    await startedOlder.promise;
    assert.deepEqual(reads, [false, true]);
    assert.deepEqual(store.history(binding).map(turn => turn.id).sort(), ["second-done", "turn-live"]);
    const pending = await desktopTaskHistory({
      ...followup, knownVersion: first.version, sourceRefreshId: first.sourceRefreshId,
    });
    assert.equal(pending.notModified, true);
    assert.equal(pending.sourceFresh, false);
    assert.equal(pending.sourceRefreshId, first.sourceRefreshId);
  } finally {
    releaseOlder.resolve();
  }
  await importedOlder.promise;
  await new Promise(resolve => setImmediate(resolve));
  const page = await desktopTaskHistory({
    ...followup, knownVersion: first.version, sourceRefreshId: first.sourceRefreshId,
  });
  assert.deepEqual(reads, [false, true]);
  assert.equal(page.sourceFresh, true);
  assert.equal(calls.merged, null);
  assert.equal(page.recoveryDeferred, undefined);
  assert.equal(page.total, completedIds.length);
  assert.deepEqual(page.items.map(turn => turn.id), completedIds.slice(1));
  assert.equal(page.nextBefore, 1);
  assert.match(JSON.stringify(page.items), /Result second-done/u);
  assert.ok(store.history(binding).some(turn => turn.id === "turn-live"));
  const older = await desktopTaskHistory({ ...query, before: page.nextBefore });
  assert.deepEqual(older.items.map(turn => turn.id), ["first-done"]);
  const activity = await readCodexRolloutActivity(rolloutPath, {
    freshnessMs: Number.POSITIVE_INFINITY, tailBytes: Number.MAX_SAFE_INTEGER, reparseTail: true,
  });
  assert.deepEqual(Object.keys(activity.finalMessages), completedIds.slice(-8));
});

test("desktop task history resolves selection and merges the active run", async () => {
  const { desktopTaskHistory, calls } = fixture();
  const result = await desktopTaskHistory({ limit: 2 });

  assert.deepEqual(calls.binding, {
    provider: "codex",
    projectRoot: "D:/work",
    threadId: "thread-1",
    taskTitle: "Agent HUB - Themes",
    chatId: 42,
  });
  assert.deepEqual(calls.merged, {
    active: true,
    provider: "codex",
    turnId: "turn-live",
    prompt: "Текущий вопрос",
    answer: "Текущий ответ",
    clientUserMessageId: "client-live",
    userMessages: [
      { role: "user", clientUserMessageId: "client-live", text: "Текущий вопрос" },
      { role: "user", clientUserMessageId: "client-steer", text: "Уточнение" },
    ],
    responseItemId: "response-live",
    activities: [{ type: "reasoning" }],
    activityGroups: [{ id: "commentary-1", reasoning: "Проверяю.", activities: [{ type: "reasoning" }] }],
    startedAt: "2026-07-30T11:00:00.000Z",
    attachments: [{ id: "live.png", name: "live.png", type: "image/png" }],
  });
  assert.equal(result.total, 5);
  assert.equal(result.messageTotal, 8);
  assert.equal(result.title, "Agent HUB - Themes");
  assert.equal(result.start, 3);
  assert.equal(result.end, 5);
  assert.equal(result.nextBefore, 3);
  assert.deepEqual(result.items.map((item) => item.id), ["turn-4", "turn-live"]);
  assert.equal(result.items[0].messages[0].time, "2026-07-30T09:59:00.000Z");
  assert.equal(result.items[0].messages[0].submittedAt, "2026-07-30T09:59:00.000Z");
  assert.equal(result.items[0].messages[0].startedAt, "2026-07-30T10:03:00.000Z");
  assert.deepEqual(result.items[0].messages[0].attachments, [{
    id: "client-4.png",
    type: "image/png",
  }]);
  const versionBytes = Buffer.byteLength(JSON.stringify({ version: result.version, itemsVersion: result.itemsVersion })) - 1;
  assert.deepEqual(calls.fit, { ownedProjection: true, includeTruncationProof: true, reservedBytes: versionBytes, maxBytes: 3_500_000 });
  assert.match(result.version, /^[A-Za-z0-9_-]{22}$/u);
});

test("durable history retains legacy marker metadata and late user identity", async () => {
  const turn = { id: "probe-repair", prompt: CODEX_CONTEXT_PROBE_PROMPT, answer: "Ход завершён.", completed: true, contextProbe: false, messages: [] };
  const { desktopTaskHistory, state } = fixture({ run: null, history: [turn] });
  const initial = await desktopTaskHistory({ includeActive: false, limit: 10 });
  assert.deepEqual(initial.items.map((item) => item.id), [turn.id]);
  await new Promise((resolve) => setImmediate(resolve));
  state.history = [{ ...turn, operationKind: "probe", contextProbe: true }];
  const repaired = await desktopTaskHistory({ includeActive: false, limit: 10 });
  assert.deepEqual(repaired.items.map((item) => item.id), [turn.id]);
  state.history = [{ ...turn, operationKind: "user-turn", clientUserMessageId: "ordinary-command" }];
  const ordinary = await desktopTaskHistory({ includeActive: false, limit: 10 });
  assert.deepEqual(ordinary.items.map((item) => item.id), [turn.id]);
});

test("desktop task history preserves existing messages with legacy context identifiers", async () => {
  const { desktopTaskHistory } = fixture({
    run: null,
    history: [{
      id: "real-turn",
      prompt: "Рабочий запрос",
      answer: "Рабочий ответ",
      completed: true,
      messages: [],
    }, {
      id: "probe-turn",
      prompt: CODEX_CONTEXT_PROBE_PROMPT,
      answer: "Рабочий ответ",
      completed: true,
      clientUserMessageId: "agent-hub-context-probe:persisted",
      messages: [{
        itemId: "probe-user",
        role: "user",
        clientUserMessageId: "agent-hub-context-probe:persisted",
        text: CODEX_CONTEXT_PROBE_PROMPT,
      }, {
        itemId: "probe-answer",
        role: "agent",
        text: CODEX_CONTEXT_PROBE_RESPONSE,
      }],
    }],
  });

  const result = await desktopTaskHistory({ includeActive: false, limit: 10 });

  assert.deepEqual(result.items.map((item) => item.id), ["real-turn", "probe-turn"]);
});

test("cold history keeps standalone Codex browser commentary from an interrupted turn", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-browser-control-history-"));
  const filePath = path.join(directory, "tasks.json");
  const binding = { provider: "codex", threadId: "thread-1", projectRoot: directory };
  const marker = '::browser-complete{title="Проверил доступ к браузеру"}';
  const control = {
    id: "browser-control", sourceItemId: "browser-control", phase: "commentary", reasoning: marker,
    activities: [{ id: "tool-1", type: "tool", label: "Browser" }],
  };
  let store = new LocalTaskSyncStore({ filePath });
  try {
    await store.load();
    const historyOwner = new ManagedRunHistoryService({
      taskSyncStore: store, mergeActiveHistory: mergeActiveTaskHistory,
      hubExecutionOwner: "hub", nowIso: () => "2026-12-01T10:01:00Z",
      nowMs: () => Date.parse("2026-12-01T10:01:00Z"),
    });
    const run = {
      ...binding, id: "managed-run", turnId: "aborted", promptPreview: "Check browser",
      startedAt: "2026-12-01T10:00:00Z", responseText: marker,
      responseItemId: control.sourceItemId, activityGroups: [control],
    };
    await historyOwner.persist(run, { status: "aborted", active: false });
    const [aborted] = store.history(binding);
    const copy = aborted.messages.find(message => message.role === "agent");
    assert.equal(copy.itemId, control.sourceItemId);
    assert.equal(copy.phase, undefined);
    await store.recordHistory(binding, [
      aborted,
      {
        ...aborted, id: "different-item", prompt: "Keep another item",
        startedAt: "2026-12-01T10:02:00Z",
        messages: [copy, { ...copy, itemId: "another-item" }],
      },
      {
        ...aborted, id: "explicit-final", prompt: "Keep the exact final",
        startedAt: "2026-12-01T10:03:00Z", messages: [{ ...copy, phase: "final_answer" }],
      },
      {
        ...aborted, id: "another-turn", prompt: "Keep the other turn",
        startedAt: "2026-12-01T10:04:00Z", activityGroups: [], messages: [copy],
      },
      {
        ...aborted, id: "partial", prompt: "Keep the partial answer",
        startedAt: "2026-12-01T10:05:00Z",
        activityGroups: [control, {
          ...control, id: "partial", sourceItemId: "partial", phase: "partial_answer", activities: [],
        }],
        messages: [copy, { ...copy, itemId: "partial", phase: "partial_answer" }],
      },
    ]);
    store.close();
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    const retained = store.history(binding);
    const { desktopTaskHistory, calls } = fixture({ run: null, history: retained });
    const result = await desktopTaskHistory({ ...binding, includeActive: false, coldHistory: true, limit: 5 });
    const turns = new Map(result.items.map(item => [item.id, item]));
    const interrupted = turns.get("aborted");
    assert.equal(interrupted.status, "aborted");
    assert.equal(interrupted.activityGroups[0].reasoning, marker);
    const group = interrupted.activityGroups[0];
    assert.equal(group.activities, undefined);
    assert.equal(group.activityCount, 1);
    const { activityPage } = await desktopTaskHistory({ ...binding, activityPage: {
      turnId: interrupted.id, scope: "group", groupId: group.id, offset: 0,
    } });
    assert.equal(activityPage.entries[0].id, "tool-1");
    for (const [turnId, itemIds] of [
      ["aborted", [copy.itemId]], ["different-item", [copy.itemId, "another-item"]],
      ["explicit-final", [copy.itemId]], ["another-turn", [copy.itemId]], ["partial", [copy.itemId, "partial"]],
    ]) {
      const turn = turns.get(turnId);
      assert.equal(turn.answer, marker);
      assert.deepEqual(turn.messages.filter(message => message.role === "agent")
        .map(message => [message.itemId, message.text]), itemIds.map(id => [id, marker]));
    }
    assert.equal(turns.get("explicit-final").messages[0].phase, "final_answer");
    assert.equal(turns.get("partial").activityGroups[1].reasoning, marker);
    assert.deepEqual(store.history(binding), retained);
    assert.equal(retained.find(turn => turn.id === "aborted").answer, marker);
    assert.equal(calls.refreshes, 0);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("verified old probe identity cannot reappear as a fresh final after restart", async () => {
  const oldTurnId = "01a07cd5-b5cc-7b30-8078-e6abc2e9ce01";
  const oldClientId = "agent-hub-context-probe:de823030-9f98-40e6-9d93-066062d977c6";
  let saved = {
    provider: "codex", threadId: "thread-1", turnId: oldTurnId,
    text: CODEX_CONTEXT_PROBE_RESPONSE, updatedAt: "2026-09-29T11:44:42.991Z",
  };
  const removed = [];
  const history = [{
    id: oldTurnId,
    startedAt: "2026-09-07T17:06:00.000Z",
    completedAt: "2026-09-07T17:06:20.693Z",
    prompt: CODEX_CONTEXT_PROBE_PROMPT,
    answer: CODEX_CONTEXT_PROBE_RESPONSE,
    completed: true,
    messages: [{ role: "user", itemId: "old-probe", clientUserMessageId: oldClientId,
      text: CODEX_CONTEXT_PROBE_PROMPT }],
  }, {
    id: "ordinary-turn", startedAt: "2026-09-29T11:45:00.000Z",
    messages: [{ role: "user", itemId: "ordinary", clientUserMessageId: "user-continue",
      text: CODEX_CONTEXT_PROBE_PROMPT }],
  }];
  const create = () => fixture({
    run: null, history,
    latestMessage: () => saved,
    forgetLastMessage: async (identity) => {
      removed.push(identity.turnId);
      if (identity.turnId === saved?.turnId) saved = null;
      return true;
    },
  });
  for (const setup of [create(), create()]) {
    const result = await setup.desktopTaskHistory({ includeActive: false, limit: 10 });
    assert.deepEqual(result.items.map((turn) => turn.id), ["ordinary-turn"]);
    assert.equal(result.items[0].startedAt, "2026-09-29T11:45:00.000Z");
  }
  assert.deepEqual(removed, [oldTurnId, oldTurnId]);
});

test("paged history verifies an off-page saved probe by exact durable turn before overlay", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-paged-probe-"));
  const filePath = path.join(directory, "tasks.json");
  const store = new LocalTaskSyncStore({ filePath });
  const oldTurnId = "01a07cd5-b5cc-7b30-8078-e6abc2e9ce01";
  const oldClientId = "agent-hub-context-probe:de823030-9f98-40e6-9d93-066062d977c6";
  const binding = { provider: "codex", threadId: "thread-1" };
  const forgotten = [];
  try {
    await store.load();
    await store.recordHistory(binding, [{
      id: oldTurnId, startedAt: "2026-09-07T17:06:00.000Z", completed: true,
      answer: CODEX_CONTEXT_PROBE_RESPONSE,
      messages: [{ role: "user", itemId: "old-probe", clientUserMessageId: oldClientId,
        text: CODEX_CONTEXT_PROBE_PROMPT }],
    }, {
      id: "ordinary-turn", startedAt: "2026-09-29T11:45:00.000Z", completed: true,
      messages: [{ role: "user", itemId: "ordinary", clientUserMessageId: "user-continue",
        text: "Продолжай" }],
    }]);
    assert.equal(store.historyTurn({ ...binding, turnId: oldTurnId })?.id, oldTurnId);
    const setup = fixture({
      run: null,
      readPage: async (bindings, options) => store.historyPage(bindings, options),
      readTurn: async (identity) => store.historyTurn(identity),
      latestMessage: () => ({ ...binding, turnId: oldTurnId,
        text: CODEX_CONTEXT_PROBE_RESPONSE, updatedAt: "2026-09-29T11:44:42.991Z" }),
      forgetLastMessage: async (identity) => { forgotten.push(identity.turnId); return true; },
    });
    const result = await setup.desktopTaskHistory({ includeActive: false, limit: 1 });
    assert.deepEqual(result.items.map((turn) => turn.id), ["ordinary-turn"]);
    assert.deepEqual(forgotten, [oldTurnId]);
    assert.equal(store.historyTurn({ ...binding, turnId: "missing-turn" }), null);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("conflicting ordinary user identity prevents legacy probe suppression", async () => {
  const { desktopTaskHistory } = fixture({
    run: null,
    history: [{
      id: "mixed-turn", completed: true,
      clientUserMessageId: "agent-hub-context-probe:de823030-9f98-40e6-9d93-066062d977c6",
      messages: [{ role: "user", itemId: "real-user", clientUserMessageId: "ordinary-client",
        text: "Пользовательский запрос" }],
    }],
  });
  assert.deepEqual((await desktopTaskHistory({ includeActive: false })).items.map((turn) => turn.id), ["mixed-turn"]);
});

test("desktop task history preserves former marker text without metadata", async () => {
  const { desktopTaskHistory } = fixture({
    run: null,
    history: [{
      id: "user-turn",
      prompt: CODEX_CONTEXT_PROBE_PROMPT,
      answer: CODEX_CONTEXT_PROBE_RESPONSE,
      completed: true,
      messages: [{
        itemId: "user-message",
        role: "user",
        text: CODEX_CONTEXT_PROBE_PROMPT,
      }, {
        itemId: "user-answer",
        role: "agent",
        text: CODEX_CONTEXT_PROBE_RESPONSE,
      }],
    }],
  });

  const result = await desktopTaskHistory({ includeActive: false, limit: 10 });

  assert.deepEqual(result.items.map((item) => item.id), ["user-turn"]);
});

for (const topLevelIdentity of [true, false]) {
  test(`desktop task history keeps reserved probe text with user identity (top-level: ${topLevelIdentity})`, async () => {
    const { desktopTaskHistory } = fixture({
      run: null,
      history: [{
        id: "manual-probe-text",
        prompt: CODEX_CONTEXT_PROBE_PROMPT,
        answer: CODEX_CONTEXT_PROBE_RESPONSE,
        completed: true,
        ...(topLevelIdentity ? { clientUserMessageId: "client-manual-probe" } : {}),
        messages: [{
          itemId: "manual-user",
          role: "user",
          clientUserMessageId: "client-manual-probe",
          text: CODEX_CONTEXT_PROBE_PROMPT,
        }, {
          itemId: "manual-answer",
          role: "agent",
          text: CODEX_CONTEXT_PROBE_RESPONSE,
        }],
      }],
    });

    const result = await desktopTaskHistory({ includeActive: false, limit: 10 });

    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].prompt, CODEX_CONTEXT_PROBE_PROMPT);
    assert.equal(result.items[0].answer, CODEX_CONTEXT_PROBE_RESPONSE);
  });
}

test("desktop task history restores a reserved final from explicit journal identity before hydration", async () => {
  const blockedRefresh = new Promise(() => {});
  const { desktopTaskHistory } = fixture({
    run: null,
    history: [],
    refresh: async () => blockedRefresh,
    latestMessage: () => ({
      provider: "codex",
      threadId: "thread-1",
      turnId: "payload-only-user-turn",
      operationKind: "user-turn",
      contextProbe: false,
      clientUserMessageId: "client-manual-probe",
      text: CODEX_CONTEXT_PROBE_RESPONSE,
      updatedAt: "2026-09-01T16:00:00.000Z",
      terminalRevision: 1,
    }),
  });

  const result = await Promise.race([
    desktopTaskHistory({ includeActive: false, limit: 10 }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("journal overlay awaited provider hydration")), 100)),
  ]);

  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, "payload-only-user-turn");
  assert.equal(result.items[0].answer, CODEX_CONTEXT_PROBE_RESPONSE);
  assert.equal(result.items[0].messages.at(-1).text, CODEX_CONTEXT_PROBE_RESPONSE);
  assert.equal(result.items[0].terminalRevision, 1);
});

test("desktop task history preserves an identity-less work final that equals the probe marker", async () => {
  const { desktopTaskHistory } = fixture({
    run: null,
    history: [],
    latestMessage: () => ({
      provider: "codex",
      threadId: "thread-1",
      turnId: "legacy-synthetic-probe",
      text: CODEX_CONTEXT_PROBE_RESPONSE,
      updatedAt: "2026-09-01T16:00:00.000Z",
    }),
  });

  const result = await desktopTaskHistory({ includeActive: false, limit: 10 });

  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, "legacy-synthetic-probe");
  assert.equal(result.items[0].operationKind, "user-turn");
  assert.equal(result.items[0].answer, CODEX_CONTEXT_PROBE_RESPONSE);
  assert.equal(result.items[0].messages.at(-1).text, CODEX_CONTEXT_PROBE_RESPONSE);
});

test("desktop task history preserves the author of an interstream message", async () => {
  const { desktopTaskHistory, state } = fixture();
  state.history[3].messages[0].author = "Agent HUB · Themes (Codex)";

  const result = await desktopTaskHistory({ provider: "codex", threadId: "thread-1" });

  const turn = result.items.find((item) => item.id === "turn-4");
  assert.equal(turn.messages[0].author, "Agent HUB · Themes (Codex)");
});

test("desktop task history uses durable origin before cleaning interstream message text", async () => {
  const origin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-release-manager",
    streamName: "Release Manager",
    provider: "codex",
  };
  const input = createInterstreamMessage({ ...origin, text: "Проверь доставку." });
  const { desktopTaskHistory, state } = fixture({ run: null });
  state.history = [{
    id: "legacy-interstream",
    prompt: input,
    promptOrigin: origin,
    answer: "Готово",
    completed: true,
    messages: [
      { itemId: "legacy-user", role: "user", origin, text: input, turnUserSlot: "root", submissionId: "root-submission" },
      { itemId: "legacy-agent", role: "agent", text: "Готово" },
    ],
  }];

  const result = await desktopTaskHistory({ includeActive: false, limit: 1 });

  assert.equal(result.items[0].prompt, "Проверь доставку.");
  assert.equal(result.items[0].promptAuthor, "Agent HUB - Release Manager (Codex)");
  assert.equal(result.items[0].messages[0].text, "Проверь доставку.");
  assert.equal(result.items[0].messages[0].author, "Agent HUB - Release Manager (Codex)");
  assert.equal(result.items[0].messages[0].turnUserSlot, "root");
  assert.equal(result.items[0].messages[0].submissionId, "root-submission");
});

test("desktop task history attributes a prompt-only interstream turn", async () => {
  const origin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-themes",
    streamName: "Themes",
    provider: "claude",
  };
  const input = createInterstreamMessage({ ...origin, text: "Проверь тему." });
  const { desktopTaskHistory, state } = fixture({ run: null });
  state.history = [{
    id: "prompt-only-interstream",
    prompt: input,
    promptOrigin: origin,
    answer: "Готово",
    completed: true,
    messages: [],
  }];

  const result = await desktopTaskHistory({ includeActive: false, limit: 1 });

  assert.equal(result.items[0].prompt, "Проверь тему.");
  assert.equal(result.items[0].promptAuthor, "Agent HUB - Themes (Claude)");
});

test("desktop task history trusts durable interstream origin after the envelope is removed", async () => {
  const origin = {
    kind: "interstream",
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-themes",
    streamName: "Themes",
    provider: "codex",
    model: "gpt-5.6-terra",
    sourceThreadId: "thread-themes",
    requestId: "request-1",
  };
  const { desktopTaskHistory, state } = fixture({ run: null });
  state.history = [{
    id: "durable-interstream",
    prompt: "Проверь тему.",
    promptAuthor: "Вы",
    promptOrigin: origin,
    answer: "Готово",
    completed: true,
    messages: [{
      itemId: "durable-user",
      role: "user",
      kind: "interstream",
      origin,
      author: "Вы",
      text: "Проверь тему.",
    }],
  }];

  const result = await desktopTaskHistory({ includeActive: false, limit: 1 });

  assert.equal(result.items[0].promptAuthor, "Agent HUB - Themes (Terra)");
  assert.deepEqual(result.items[0].promptOrigin, origin);
  assert.equal(result.items[0].messages[0].author, "Agent HUB - Themes (Terra)");
  assert.deepEqual(result.items[0].messages[0].origin, origin);
});

for (const provider of ["opencode", "codex"]) {
  test(`${provider} retained Dashboard Start preserves body, origin, and exact card on focused reads`, async () => {
    const origin = {
      workspaceId: "workspace-1", workspaceName: "Agent HUB", streamId: "stream-arch",
      streamName: "Arch", provider: "codex", model: "gpt-6.2-sol", sourceThreadId: "arch-thread",
      requestId: `start-${provider}`,
    };
    const clientUserMessageId = `mcp:${origin.requestId}`;
    const binding = { provider, threadId: "thread-1" };
    const reference = { kind: "task", taskId: "task-start", taskNumber: "HUB-1",
      title: "Example", intent: "start", workflowStatus: "new" };
    const request = provider === "codex" ? "Review the implementation." : "";
    const text = messageWithTaskReferences(request, [reference]);
    const envelope = createInterstreamMessage({ ...origin, text });
    const receipt = {
      ...binding, clientUserMessageId,
      result: { turnId: "start-turn", steered: false, displayText: "Task: Example", origin, attachments: [] },
    };
    const startUser = { role: "user", itemId: "start-user", clientUserMessageId, text };
    const manualUser = { role: "user", itemId: "manual-user", clientUserMessageId: "manual", text: envelope };
    const start = { id: "start-turn", prompt: envelope, completed: true, messages: [startUser, manualUser] };
    const neighbor = { id: "manual-turn", prompt: envelope, completed: true, messages: [manualUser] };
    const { desktopTaskHistory, state } = fixture({
      run: null, activeProvider: provider, readTurn: async ({ turnId }) => turnId === start.id ? structuredClone(start) : null,
      receipts: {
        forCommand: id => id === clientUserMessageId ? receipt : null,
        forMessage: key => key.provider === provider && key.threadId === binding.threadId
          && key.clientUserMessageId === clientUserMessageId ? receipt : null,
      },
    });
    state.entries[0].provider = provider;
    state.history = [start, neighbor];
    const loadHistory = (options) => desktopTaskHistory({ ...binding, includeActive: false,
      refreshSource: false, coldHistory: true, ...options });
    const check = (item) => {
      assert.equal(item.prompt, request);
      assert.equal(item.promptAuthor, "Agent HUB - Arch (Sol)");
      const [service, manual] = item.messages;
      assert.equal(service.clientUserMessageId, clientUserMessageId);
      assert.equal(service.text, request);
      assert.equal(service.origin.requestId, origin.requestId);
      assert.deepEqual(service.attachments.map(attachment => attachment.taskId), ["task-start"]);
      if (manual) {
        assert.equal(manual.text, envelope);
        assert.equal(manual.origin, undefined);
        assert.deepEqual(manual.attachments, []);
      }
    };
    const retained = await loadHistory({ limit: 2 });
    check(retained.items[0]);
    assert.equal(retained.items[1].prompt, envelope);
    assert.equal(retained.items[1].promptOrigin, undefined);
    const addressed = await loadHistory({ limit: 1, focusTurnId: start.id });
    check(addressed.focusedItem);

    const steerText = request || "Later steer";
    start.messages = [
      { ...startUser, text: request, origin, attachments: [reference], turnUserSlot: "root" },
      manualUser,
      { role: "user", itemId: "late-steer", clientUserMessageId: "steer", turnUserSlot: "steer", text: steerText },
    ];
    const clean = await loadHistory({ limit: 1, focusTurnId: start.id });
    check(clean.focusedItem);
    const steer = clean.focusedItem.messages.find(message => message.itemId === "late-steer");
    assert.equal(steer.text, steerText);
    assert.equal(steer.origin, undefined);
    assert.deepEqual(steer.attachments, []);

    // A cold page can have the exact stored turn without its child messages.
    // The focused read must still present the same command and its Task card.
    start.messages = [];
    const thin = await loadHistory({ limit: 1, focusTurnId: start.id });
    assert.equal(thin.focusedItem.messages.length, 1);
    check(thin.focusedItem);
  });
}

test("desktop task history recovers a legacy task assignment from exact MCP audit identity", async () => {
  const envelopeOrigin = {
    kind: "interstream",
    workspaceId: "workspace-1",
    workspaceName: "Original Workspace",
    streamId: "stream-release-manager",
    streamName: "Release Manager",
    provider: "codex",
    model: "gpt-5.6-sol",
    sourceThreadId: "thread-release-manager",
    requestId: "legacy-assignment-1",
  };
  const auditOrigin = {
    ...envelopeOrigin,
    workspaceName: "Renamed Workspace",
    streamName: "S4",
  };
  delete auditOrigin.model;
  const resolved = [];
  const input = createInterstreamMessage({ ...envelopeOrigin, text: "Начни работу над Task" });
  const audit = {
    ...auditOrigin,
    toolName: "hub_task_start",
    argumentsHash: "a".repeat(64),
    contentHash: interstreamAuditContentHash(input),
  };
  const { desktopTaskHistory, state } = fixture({
    run: null,
    interstreamOriginForClientMessage: (clientUserMessageId) => {
      resolved.push(clientUserMessageId);
      return clientUserMessageId === "mcp:legacy-assignment-1" ? audit : null;
    },
  });
  state.history = [{
    id: "legacy-assignment",
    prompt: input,
    answer: "Принято",
    completed: true,
    messages: [{
      itemId: "legacy-provider-root",
      role: "user",
      text: input,
    }, {
      itemId: "legacy-managed-root",
      clientUserMessageId: "mcp:legacy-assignment-1",
      role: "user",
      text: "Начни работу над Task",
    }],
  }];

  const result = await desktopTaskHistory({ includeActive: false, limit: 1 });

  assert.equal(result.items[0].promptAuthor, "Original Workspace - Release Manager (Sol)");
  assert.equal(result.items[0].prompt, "Начни работу над Task");
  assert.deepEqual(result.items[0].promptOrigin, envelopeOrigin);
  assert.equal(result.items[0].messages.length, 1);
  assert.equal(result.items[0].messages[0].itemId, "legacy-provider-root");
  assert.equal(result.items[0].messages[0].author, "Original Workspace - Release Manager (Sol)");
  assert.equal(result.items[0].messages[0].text, "Начни работу над Task");
  assert.equal(result.items[0].messages[0].kind, "interstream");
  assert.deepEqual(result.items[0].messages[0].origin, envelopeOrigin);
  assert.deepEqual(resolved, ["mcp:legacy-assignment-1"]);
});

test("desktop task history keeps a stable-conflicting audited envelope literal", async () => {
  const origin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-release-manager",
    streamName: "Release Manager",
    provider: "codex",
    sourceThreadId: "thread-release-manager",
    requestId: "conflicting-audit-1",
  };
  const input = createInterstreamMessage({ ...origin, text: "Keep literal." });
  const { desktopTaskHistory, state } = fixture({
    run: null,
    interstreamOriginForClientMessage: () => ({
      ...origin,
      streamId: "stream-other",
      toolName: "hub_stream_message_send",
      argumentsHash: "a".repeat(64),
      contentHash: interstreamAuditContentHash(input),
    }),
  });
  state.history = [{
    id: "conflicting-audit",
    prompt: input,
    completed: true,
    messages: [{
      itemId: "provider-root",
      clientUserMessageId: "mcp:conflicting-audit-1",
      role: "user",
      text: input,
    }],
  }];

  const result = await desktopTaskHistory({ includeActive: false, limit: 1 });

  assert.equal(result.items[0].prompt, input);
  assert.equal(result.items[0].messages[0].text, input);
  assert.equal(result.items[0].promptOrigin, undefined);
  assert.equal(result.items[0].messages[0].origin, undefined);
});

test("desktop task history rejects a conflicting durable message identity", async () => {
  const origin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-release-manager",
    streamName: "Release Manager",
    provider: "codex",
    sourceThreadId: "thread-release-manager",
    requestId: "durable-a",
  };
  const input = createInterstreamMessage({ ...origin, text: "Keep literal." });
  const { desktopTaskHistory, state } = fixture({ run: null });
  state.history = [{
    id: "conflicting-durable",
    prompt: input,
    completed: true,
    messages: [{
      itemId: "provider-root",
      clientUserMessageId: "mcp:durable-b",
      origin,
      role: "user",
      text: input,
    }],
  }];

  const result = await desktopTaskHistory({ includeActive: false, limit: 1 });

  assert.equal(result.items[0].prompt, input);
  assert.equal(result.items[0].messages[0].text, input);
  assert.equal(result.items[0].messages[0].clientUserMessageId, undefined);
  assert.equal(result.items[0].messages[0].author, undefined);
  assert.equal(result.items[0].messages[0].origin, undefined);
});

test("desktop task history keeps an audit-correlated substituted body literal", async () => {
  const origin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-release-manager",
    streamName: "Release Manager",
    provider: "codex",
    sourceThreadId: "thread-release-manager",
    requestId: "substituted-audit-1",
  };
  const admitted = createInterstreamMessage({ ...origin, text: "Admitted body." });
  const substituted = createInterstreamMessage({ ...origin, text: "Substituted body." });
  const { desktopTaskHistory, state } = fixture({
    run: null,
    interstreamOriginForClientMessage: () => ({
      ...origin,
      toolName: "hub_stream_message_send",
      argumentsHash: "a".repeat(64),
      contentHash: interstreamAuditContentHash(admitted),
    }),
  });
  state.history = [{
    id: "substituted-audit",
    prompt: substituted,
    completed: true,
    messages: [{
      itemId: "provider-root",
      clientUserMessageId: "mcp:substituted-audit-1",
      role: "user",
      text: substituted,
    }],
  }];

  const result = await desktopTaskHistory({ includeActive: false, limit: 1 });

  assert.equal(result.items[0].prompt, substituted);
  assert.equal(result.items[0].messages[0].text, substituted);
  assert.equal(result.items[0].promptOrigin, undefined);
  assert.equal(result.items[0].messages[0].origin, undefined);
});

test("desktop task history leaves ordinary user input unattributed", async () => {
  const { desktopTaskHistory, state } = fixture({
    run: null,
    interstreamOriginForClientMessage: () => null,
  });
  state.history = [{
    id: "ordinary-user",
    prompt: "Обычный вопрос",
    answer: "Ответ",
    completed: true,
    messages: [{
      itemId: "ordinary-user-message",
      clientUserMessageId: "user-message-1",
      role: "user",
      text: "Обычный вопрос",
    }],
  }];

  const result = await desktopTaskHistory({ includeActive: false, limit: 1 });

  assert.equal("promptAuthor" in result.items[0], false);
  assert.equal("author" in result.items[0].messages[0], false);
  assert.equal("kind" in result.items[0].messages[0], false);
  assert.equal("origin" in result.items[0].messages[0], false);
});

test("desktop task history does not reactivate a completed registry run", async () => {
  const { desktopTaskHistory, state } = fixture();
  state.run.status = "completed";
  state.run.promptPreview = "Устаревший активный запрос";
  state.run.responseText = "Устаревший промежуточный ответ";
  state.history[3].active = false;
  state.history[3].completed = true;
  state.history[3].status = "completed";
  state.history[3].answer = "Сохранённый финальный ответ";
  state.history[3].messages[1].text = "Сохранённый финальный ответ";

  const result = await desktopTaskHistory({ provider: "codex", threadId: "thread-1" });

  const turn = result.items.find((item) => item.id === "turn-4");
  assert.equal(turn.active, false);
  assert.equal(turn.answer, "Сохранённый финальный ответ");
  assert.equal(turn.messages.at(-1).text, "Сохранённый финальный ответ");
});

test("desktop task history hides an empty maintenance completion after restart", async () => {
  const { state } = fixture({ run: null });
  state.history = [{
    id: "real-turn",
    prompt: "Рабочий запрос",
    answer: "Рабочий ответ",
    completed: true,
    messages: [],
  }, {
    id: "empty-maintenance-turn",
    prompt: "",
    answer: "Ход завершён без текстового ответа.",
    completed: true,
    messages: [{ role: "agent", text: "Ход завершён без текстового ответа." }],
  }];
  const factory = createDesktopTaskHistoryFactory({
    selection: {
      activeProvider: () => state.activeProvider,
      threadId: () => state.threadId,
      chatId: () => state.chatId,
    },
    catalog: { entries: () => state.entries },
    historyReader: { read: async () => ({ history: structuredClone(state.history) }) },
    runs: { forTask: () => null },
    latestMessage: () => ({
      turnId: "empty-maintenance-turn",
      text: "Ход завершён без текстового ответа.",
      updatedAt: "2026-08-08T19:28:32.000Z",
    }),
    historyMerger: {
      mergeActive() {},
      mergeCompleted: mergeCompletedTaskHistory,
    },
    responseBudget: { fit: (payload) => payload },
  });

  const result = await factory({ includeActive: false, limit: 10 });

  assert.deepEqual(result.items.map((item) => item.id), ["real-turn"]);
});

test("desktop task history hides a stale auto-compaction transfer after rotation", async () => {
  const { desktopTaskHistory, state } = fixture({ run: null });
  state.history = [{
    id: "real-turn",
    prompt: "Рабочий запрос",
    answer: "Финальный ответ",
    completed: true,
    messages: [],
  }, {
    id: "auto-compact-0",
    prompt: "Сообщение с вложением",
    answer: "Полный цикл commentary предыдущего хода",
    completed: false,
    messages: [{ role: "agent", text: "Полный цикл commentary предыдущего хода" }],
  }];

  const result = await desktopTaskHistory({ includeActive: false, limit: 10 });

  assert.deepEqual(result.items.map((item) => item.id), ["real-turn"]);
});

test("desktop task history combines provider Threads in global chronological order", async () => {
  const factory = createDesktopTaskHistoryFactory({
    selection: {
      activeProvider: () => "codex",
      threadId: () => "thread-2",
      chatId: () => 42,
    },
    catalog: {
      entries: () => [{
        streamId: "stream-1",
        provider: "codex",
        projectRoot: "D:/work",
        threadId: "thread-2",
        title: "Workspace",
      }],
      threadsForStream: () => [
        { provider: "codex", threadId: "thread-1", projectRoot: "D:/work" },
        { provider: "codex", threadId: "thread-2", projectRoot: "D:/work" },
      ],
    },
    historyReader: {
      read: async ({ threadId }) => ({
        history: [{
          id: `turn-${threadId}`,
          prompt: threadId,
          answer: `answer-${threadId}`,
          startedAt: threadId === "thread-1"
            ? "2026-08-15T01:10:00.000Z"
            : "2026-08-15T01:00:00.000Z",
        }],
      }),
    },
    runs: {
      forTask: () => ({
        provider: "codex",
        threadId: "thread-1",
        turnId: "stale-live-turn",
        responseText: "Старый live-ответ",
      }),
    },
    latestMessage: () => ({
      provider: "codex",
      threadId: "thread-1",
      turnId: "stale-final-turn",
      text: "Старый финальный ответ",
      updatedAt: "2026-07-30T09:00:00.000Z",
    }),
    historyMerger: {
      mergeActive: (history) => history.push({ id: "unexpected-live" }),
      mergeCompleted: (history) => history.push({ id: "unexpected-final" }),
    },
    responseBudget: { fit: (payload) => payload },
  });
  const result = await factory({ streamId: "stream-1", provider: "codex", threadId: "thread-2" });
  assert.equal(result.streamId, "stream-1");
  assert.deepEqual(result.items.map((item) => item.id), ["turn-thread-2", "turn-thread-1"]);
});

test("desktop Stream history uses the SQLite page without reading every Thread", async () => {
  const reads = [];
  const factory = createDesktopTaskHistoryFactory({
    selection: {
      activeProvider: () => "claude",
      threadId: () => "thread-current",
      chatId: () => 42,
    },
    catalog: {
      entries: () => [{
        streamId: "stream-1",
        provider: "claude",
        projectRoot: "D:/work",
        threadId: "thread-current",
        title: "Workspace",
      }],
      threadsForStream: () => [
        { provider: "codex", threadId: "thread-old", projectRoot: "D:/work" },
        { provider: "claude", threadId: "thread-current", projectRoot: "D:/work" },
      ],
    },
    historyReader: {
      read: async (binding) => {
        reads.push(binding.threadId);
        throw new Error("full Thread history must not be read");
      },
      readPage: async (bindings, options) => {
        assert.deepEqual(bindings.map(({ provider, threadId }) => ({ provider, threadId })), [
          { provider: "codex", threadId: "thread-old" },
          { provider: "claude", threadId: "thread-current" },
        ]);
        assert.equal(options.limit, 2);
        return {
          total: 597,
          messageTotal: 1_429,
          start: 595,
          end: 597,
          items: [{
            provider: "codex",
            threadId: "thread-old",
            turn: {
              id: "turn-old",
              prompt: "Старый вопрос",
              answer: "Старый ответ",
              completed: true,
              startedAt: "2026-08-28T10:00:00.000Z",
              messages: [],
            },
          }, {
            provider: "claude",
            threadId: "thread-current",
            turn: {
              id: "turn-current",
              prompt: "Текущий вопрос",
              answer: "Текущий ответ",
              completed: true,
              startedAt: "2026-08-28T11:00:00.000Z",
              messages: [],
            },
          }],
        };
      },
    },
    runs: { forTask: () => null },
    latestMessage: () => null,
    historyMerger: { mergeActive() {}, mergeCompleted() {} },
    responseBudget: { fit: (payload) => payload },
  });

  const result = await factory({
    streamId: "stream-1",
    provider: "claude",
    threadId: "thread-current",
    limit: 2,
  });

  assert.deepEqual(reads, []);
  assert.equal(result.total, 597);
  assert.equal(result.messageTotal, 1_429);
  assert.equal(result.start, 595);
  assert.equal(result.end, 597);
  assert.deepEqual(result.items.map(({ id, provider, threadId }) => ({ id, provider, threadId })), [
    { id: "turn-old", provider: "codex", threadId: "thread-old" },
    { id: "turn-current", provider: "claude", threadId: "thread-current" },
  ]);
});

test("addressed history reuses the saved completion revision from the exact turn read", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-addressed-revision-"));
  const store = new LocalTaskSyncStore({ filePath: path.join(directory, "history.json") });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await store.load();
  const binding = { provider: "codex", threadId: "thread-1", streamId: "stream-1" };
  const reference = { index: 1, position: { start: 0, end: 8 }, target: { clientUserMessageId: "quote-command" } };
  const turn = (id, day, completion = {}) => ({
    id, status: "completed", completed: true, startedAt: `2026-09-${day}T01:00:00Z`,
    prompt: `Question for ${id}`, answer: "Цитата 1",
    messages: [{
      itemId: `${id}-final`, role: "agent", phase: "final_answer", text: "Цитата 1",
      responseAnnotationReferences: [reference],
    }],
    ...completion,
  });
  await store.recordHistory(binding, [
    turn("stored", "01", { completedAtRevision: 7 }),
    turn("unknown", "02"),
    turn("recent", "03"),
  ]);
  const reads = [];
  let canonicalRevision;
  const factory = createDesktopTaskHistoryFactory({
    selection: { activeProvider: () => binding.provider, threadId: () => binding.threadId, chatId: () => 42 },
    catalog: { entries: () => [binding], threadsForStream: () => [binding] },
    runs: { forTask: () => null },
    historyReader: {
      readPage: (bindings, options) => {
        reads.push("page");
        return store.historyPage(bindings, options);
      },
      readTurn: identity => {
        reads.push(`turn:${identity.provider}/${identity.threadId}/${identity.turnId}`);
        const saved = store.historyTurn(identity);
        assert.equal(saved.terminalRevision, undefined);
        return canonicalRevision === undefined ? saved : { ...saved, terminalRevision: canonicalRevision };
      },
      read: () => assert.fail("addressed history must not read the full Thread"),
      refresh: () => assert.fail("addressed history must not refresh the provider"),
    },
    responseBudget: { fit: payload => payload },
  });
  async function check(id, expectedRevision) {
    reads.length = 0;
    const result = await factory({ ...binding, limit: 1, refreshSource: false, focusTurnId: id });
    assert.deepEqual(reads, ["page", `turn:codex/thread-1/${id}`]);
    assert.deepEqual(result.items.map(item => item.id), ["recent"]);
    assert.equal(result.focusedItem.id, id);
    assert.equal(result.focusedItem.provider, binding.provider);
    assert.equal(result.focusedItem.threadId, binding.threadId);
    assert.equal(result.focusedItem.terminalRevision, expectedRevision);
    assert.deepEqual(result.focusedItem.messages[0].responseAnnotationReferences, [reference]);
  }
  await check("unknown", null);
  canonicalRevision = 9;
  await check("stored", 9);
  canonicalRevision = undefined;
  await check("stored", 7);
});

test("desktop Stream history refreshes only its current Thread and exposes a failed refresh", async () => {
  const refreshes = [];
  let unavailable = true;
  const factory = createDesktopTaskHistoryFactory({
    selection: {
      activeProvider: () => "codex",
      threadId: () => "thread-current",
      chatId: () => 42,
    },
    catalog: {
      entries: () => [{
        streamId: "stream-1",
        provider: "codex",
        projectRoot: "D:/work",
        threadId: "thread-current",
        title: "Workspace",
      }],
      threadsForStream: () => [
        { provider: "codex", threadId: "thread-old", projectRoot: "D:/work" },
        { provider: "codex", threadId: "thread-current", projectRoot: "D:/work" },
      ],
    },
    historyReader: {
      read: async ({ threadId }) => ({
        history: [{
          id: `turn-${threadId}`,
          prompt: `prompt-${threadId}`,
          answer: `answer-${threadId}`,
          completed: true,
        }],
      }),
      refresh: async ({ threadId }) => {
        refreshes.push(threadId);
        if (unavailable) throw new Error("provider is starting");
        return { sourceFresh: true };
      },
    },
    runs: { forTask: () => null },
    historyMerger: {
      mergeActive: () => {},
      mergeCompleted: () => {},
    },
    latestMessage: () => null,
    responseBudget: { fit: (payload) => payload },
  });

  const request = {
    streamId: "stream-1",
    provider: "codex",
    threadId: "thread-current",
    refreshSource: true,
  };
  const result = await factory(request);

  assert.deepEqual(refreshes, ["thread-current"]);
  assert.equal(result.sourceFresh, false);
  assert.deepEqual(result.items.map((item) => item.id), ["turn-thread-old", "turn-thread-current"]);
  const stillUnavailable = await factory({ ...request, knownVersion: result.version });
  assert.equal(stillUnavailable.notModified, true);
  assert.equal(stillUnavailable.sourceFresh, false);
  unavailable = false;
  const recovered = await factory(request);
  assert.equal(recovered.sourceFresh, true);
  const unchanged = await factory({ ...request, knownVersion: recovered.version });
  assert.equal(unchanged.notModified, true);
  assert.equal(unchanged.sourceFresh, true);
});

test("desktop Stream history resolves a stale request and preserves mixed-provider turn provenance", async () => {
  const factory = createDesktopTaskHistoryFactory({
    selection: {
      activeProvider: () => "claude",
      threadId: () => "thread-new",
      chatId: () => 42,
    },
    catalog: {
      entries: () => [{
        streamId: "stream-1",
        provider: "codex",
        projectRoot: "D:/work",
        threadId: "thread-old",
        title: "Retained old Thread",
      }, {
        streamId: "stream-1",
        provider: "claude",
        projectRoot: "D:/work",
        threadId: "thread-new",
        title: "Workspace",
      }],
      threadsForStream: () => [
        { provider: "codex", threadId: "thread-old", projectRoot: "D:/work" },
        { provider: "claude", threadId: "thread-new", projectRoot: "D:/work" },
      ],
    },
    historyReader: {
      read: async ({ provider, threadId }) => ({
        history: [{
          id: `turn-${threadId}`,
          prompt: `prompt-${provider}`,
          answer: `answer-${provider}`,
          completed: true,
          startedAt: provider === "codex"
            ? "2026-08-15T01:00:00.000Z"
            : "2026-08-15T02:00:00.000Z",
        }],
      }),
    },
    runs: { forTask: () => null },
    historyMerger: {
      mergeActive: () => {},
      mergeCompleted: () => {},
    },
    receipts: {
      forMessage: () => null,
      forTurn: () => null,
    },
    latestMessage: () => null,
    responseBudget: { fit: (payload) => payload },
  });

  const result = await factory({
    streamId: "stream-1",
    provider: "codex",
    threadId: "thread-old",
  });

  assert.equal(result.streamId, "stream-1");
  assert.equal(result.provider, "claude");
  assert.equal(result.threadId, "thread-new");
  assert.deepEqual(result.items.map(({ id, provider, threadId }) => ({ id, provider, threadId })), [
    { id: "turn-thread-old", provider: "codex", threadId: "thread-old" },
    { id: "turn-thread-new", provider: "claude", threadId: "thread-new" },
  ]);
});

test("Stream history head selection refuses missing lineage and preserves exact Thread reads", async () => {
  const old = { streamId: "lineage", provider: "codex", threadId: "old", position: 1 };
  const current = { ...old, threadId: "current", position: 2 };
  let entries = [old, current];
  let threads = [old, current];
  let reads = 0;
  const history = createDesktopTaskHistoryFactory({
    selection: { activeProvider: () => "codex", threadId: () => "old", chatId: () => null },
    catalog: { entries: () => entries, threadsForStream: () => threads },
    historyReader: { read: async () => { reads += 1; return { history: [] }; } },
    runs: { forTask: () => null },
    historyMerger: { mergeActive: () => {}, mergeCompleted: () => {} },
    responseBudget: { fit: value => value },
  });
  const request = { streamId: "lineage", provider: "codex", threadId: "old", includeActive: false };
  assert.equal((await history(request)).threadId, "current");
  entries = [current, old];
  assert.equal((await history(request)).threadId, "current", "catalog ordering is not head authority");
  assert.equal((await history({ provider: "codex", threadId: "old", includeActive: false })).threadId, "old");
  threads = [old, { ...current, detachedAtMs: 1 }];
  assert.equal((await history(request)).threadId, "old", "detached later Thread is not the current head");
  const readCount = reads;
  for (const absent of [[], [{ ...old, detachedAtMs: 1 }], [current]]) {
    threads = absent;
    entries = [old];
    await assert.rejects(history(request), /Поток не найден в локальном каталоге/u);
    assert.equal(reads, readCount, "missing current authority cannot read an old page as its substitute");
  }
});

test("history includes frozen answers for the fitted page only and leaves conditional reads cheap", async () => {
  const id = "question-answer:" + "a".repeat(64);
  const answer = { dialog: true, text: "Details", questions: [], answers: {} };
  const batches = [];
  const { desktopTaskHistory } = fixture({
    run: null, history: [{ id: "turn", completed: true, messages: [
      { role: "user", itemId: "user", clientUserMessageId: id, text: "Answer" },
      { role: "agent", itemId: "final", text: "OK" },
    ] }],
    readQuestionAnswers: ({ messages }) => { batches.push(messages); return [answer]; },
  });
  const request = { includeActive: false, includeQuestionAnswers: true };
  const page = await desktopTaskHistory(request);
  const identity = { provider: "codex", threadId: "thread-1", clientUserMessageId: id };
  assert.deepEqual(batches, [[identity]]);
  assert.deepEqual(page.questionAnswers, [{ ...identity, answer }]);
  assert.ok((await desktopTaskHistory({ ...request, knownVersion: page.version })).notModified);
  assert.equal(batches.length, 1);
  answer.text = "x".repeat(65000 * 2);
  const small = await desktopTaskHistory({ ...request, maxResponseBytes: 65536 });
  assert.equal(small.questionAnswers, undefined);
  assert.deepEqual(small.items, page.items);
});

test("desktop task history returns a compact marker for an unchanged completed page", async () => {
  const { desktopTaskHistory, calls } = fixture();
  const first = await desktopTaskHistory({ limit: 2, includeActive: false });
  const unchanged = await desktopTaskHistory({
    limit: 2,
    includeActive: false,
    knownVersion: first.version,
  });

  assert.equal(calls.merged, null);
  assert.deepEqual(unchanged, {
    provider: "codex",
    threadId: "thread-1",
    notModified: true,
    version: first.version,
  });
});

test("the fitted history items have a version independent of page metadata", async () => {
  const { desktopTaskHistory, state } = fixture({ run: null });
  const request = { limit: 2, includeActive: false };
  const first = await desktopTaskHistory(request);
  state.entries[0].streamName = "Renamed Stream";
  const renamed = await desktopTaskHistory({ ...request, knownVersion: first.version });
  assert.equal(renamed.title, "Agent HUB - Renamed Stream");
  assert.notEqual(renamed.version, first.version);
  assert.equal(renamed.itemsVersion, first.itemsVersion);
  state.history.at(-1).messages[1].text = "Updated message";
  const changed = await desktopTaskHistory({ ...request, knownVersion: renamed.version });
  assert.notEqual(changed.itemsVersion, renamed.itemsVersion);
});

test("desktop task history overlays a saved final before provider hydration catches up", async () => {
  const { desktopTaskHistory, state } = fixture({ run: null });
  state.history[3].activityGroups = [{
    id: "group-1",
    reasoning: "Проверяю.",
    activities: [{ id: "tool-1", type: "command" }],
  }];
  const factory = createDesktopTaskHistoryFactory({
    selection: {
      activeProvider: () => state.activeProvider,
      threadId: () => state.threadId,
      chatId: () => state.chatId,
    },
    catalog: { entries: () => state.entries },
    historyReader: {
      read: async () => ({ history: structuredClone(state.history) }),
    },
    runs: { forTask: () => null },
    latestMessage: () => ({
      turnId: "turn-4",
      text: "Сохранённый финальный ответ",
      updatedAt: "2026-07-30T10:04:45.000Z",
    }),
    historyMerger: {
      mergeActive() {},
      mergeCompleted: mergeCompletedTaskHistory,
    },
    responseBudget: { fit: (payload) => payload },
  });

  const result = await factory({ limit: 1, includeActive: false });

  assert.equal(result.items[0].answer, "Сохранённый финальный ответ");
  assert.equal(result.items[0].messages.at(-1).text, "Сохранённый финальный ответ");
  assert.equal(result.items[0].activityCount, 105);
  assert.equal(result.items[0].activities, undefined);
  assert.deepEqual(result.items[0].activityGroups, [{ id: "group-1", reasoning: "Проверяю.", activityCount: 1 }]);
  assert.equal(result.items[0].completed, true);
  assert.equal(typeof desktopTaskHistory, "function");
});

test("desktop task history never assigns an old final to an unrelated active turn", async () => {
  const state = fixture({ run: null }).state;
  state.history = [{
    id: "maintenance-turn",
    prompt: "",
    answer: "",
    status: "inProgress",
    active: true,
    completed: false,
    startedAt: "2026-08-08T17:09:19.000Z",
    messages: [],
  }];
  const factory = createDesktopTaskHistoryFactory({
    selection: {
      activeProvider: () => state.activeProvider,
      threadId: () => state.threadId,
      chatId: () => state.chatId,
    },
    catalog: { entries: () => state.entries },
    historyReader: { read: async () => ({ history: structuredClone(state.history) }) },
    runs: { forTask: () => null },
    latestMessage: () => ({
      turnId: "previous-user-turn",
      text: "Релиз завершён",
      updatedAt: "2026-08-08T14:21:46.000Z",
    }),
    historyMerger: {
      mergeActive() {},
      mergeCompleted: mergeCompletedTaskHistory,
    },
    responseBudget: { fit: (payload) => payload },
  });

  const result = await factory({ limit: 10, includeActive: false });

  assert.equal(result.items[0].id, "maintenance-turn");
  assert.equal(result.items[0].answer, "");
  assert.deepEqual(result.items[0].messages, []);
});

test("desktop task history keeps a saved final beside a later active user turn", async () => {
  const state = fixture({ run: null }).state;
  state.history = [{
    id: "previous-user-turn",
    prompt: "Закрепи Fake",
    answer: "Релиз",
    status: "completed",
    active: false,
    completed: true,
    startedAt: "2026-08-08T14:00:00.000Z",
    completedAt: "2026-08-08T14:21:46.000Z",
    messages: [
      { role: "user", text: "Закрепи Fake" },
      { role: "agent", phase: "final", text: "Релиз" },
    ],
  }];
  state.run = {
    provider: "codex",
    threadId: state.threadId,
    turnId: "current-user-turn",
    promptPreview: "Почему пропал предыдущий ответ?",
    responseText: "",
    clientUserMessageId: "current-client",
    userMessages: [{
      role: "user",
      clientUserMessageId: "current-client",
      text: "Почему пропал предыдущий ответ?",
      time: "2026-08-08T01:01:00.000Z",
    }],
    startedAt: "2026-08-08T17:09:19.000Z",
    messageAttachments: [],
  };
  const factory = createDesktopTaskHistoryFactory({
    selection: {
      activeProvider: () => state.activeProvider,
      threadId: () => state.threadId,
      chatId: () => state.chatId,
    },
    catalog: { entries: () => state.entries },
    historyReader: { read: async () => ({ history: structuredClone(state.history) }) },
    runs: { forTask: () => state.run },
    latestMessage: () => ({
      turnId: "previous-user-turn",
      text: "Релиз завершён",
      updatedAt: "2026-08-08T14:21:46.000Z",
      terminalRevision: 2,
    }),
    historyMerger: {
      mergeActive: mergeActiveTaskHistory,
      mergeCompleted: mergeCompletedTaskHistory,
    },
    responseBudget: { fit: (payload) => payload },
  });

  const result = await factory({ limit: 10 });

  assert.deepEqual(result.items.map((item) => item.id), ["previous-user-turn", "current-user-turn"]);
  const previous = result.items.find((item) => item.id === "previous-user-turn");
  const current = result.items.find((item) => item.id === "current-user-turn");
  assert.equal(previous.answer, "Релиз завершён");
  assert.equal(previous.completed, true);
  assert.equal(previous.terminalRevision, 2);
  assert.equal(current.answer, "");
  assert.equal(current.active, true);
  assert.equal(current.messages[0].time, "2026-08-08T01:01:00.000Z");
  assert.equal(current.messages[0].submittedAt, "2026-08-08T01:01:00.000Z");
  assert.equal(current.messages[0].startedAt, "2026-08-08T17:09:19.000Z");
});

test("desktop task history returns durable history while provider hydration is still blocked", async () => {
  let releaseRefresh;
  const blockedRefresh = new Promise((resolve) => { releaseRefresh = resolve; });
  const { desktopTaskHistory, calls } = fixture({
    run: null,
    refresh: async () => blockedRefresh,
    catalogRefresh: async () => new Promise(() => {}),
  });

  const result = await Promise.race([
    desktopTaskHistory({ limit: 1 }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("durable history did not return promptly")), 100)),
  ]);
  assert.equal(result.total, 4);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.refreshes, 1);
  releaseRefresh({ history: [] });
});

test("desktop task history exposes a new durable completion before hydration refresh", async () => {
  const blockedRefresh = new Promise(() => {});
  const { desktopTaskHistory, state } = fixture({
    run: null,
    refresh: async () => blockedRefresh,
  });
  await desktopTaskHistory({ limit: 1, includeActive: false });
  state.history.push({
    id: "turn-new",
    prompt: "Новый вопрос",
    answer: "Новый финальный ответ",
    status: "completed",
    active: false,
    completed: true,
    messages: [
      { itemId: "turn-new:user", role: "user", text: "Новый вопрос" },
      { itemId: "turn-new:agent", role: "agent", phase: "final", text: "Новый финальный ответ" },
    ],
  });

  const result = await desktopTaskHistory({ limit: 1, includeActive: false });

  assert.equal(result.items[0].id, "turn-new");
  assert.equal(result.items[0].messages[0].text, "Новый вопрос");
  assert.equal(result.items[0].messages[1].text, "Новый финальный ответ");
});

test("desktop task history imports private screenshot references for the visible page", async () => {
  const { desktopTaskHistory, state, calls } = fixture({ run: null });
  state.history[3].messages[0].attachmentSources = [{
    type: "path",
    value: "C:/Temp/codex-clipboard-test.png",
  }];

  const result = await desktopTaskHistory({ limit: 1 });

  assert.deepEqual(calls.attachments, [[{
    type: "path",
    value: "C:/Temp/codex-clipboard-test.png",
  }]]);
  assert.deepEqual(result.items[0].messages[0].attachments, [{
    id: "codex-clipboard-test.png",
    type: "image/png",
  }]);
});

test("desktop task history hides Codex image transport tags but keeps the attachment", async () => {
  const { desktopTaskHistory, state } = fixture({ run: null });
  const imageTag = [
    "Посмотри",
    '<image name="[Image #1]" path="C:\\Temp\\screen.png">',
    "</image>",
  ].join("\n");
  state.history[3].prompt = imageTag;
  state.history[3].messages[0].text = imageTag;
  state.history[3].messages[0].attachments = [{
    id: "screen.png",
    name: "screen.png",
    type: "image/png",
  }];
  state.history[3].messages[1].text = "Пример <image path=\"public.png\"></image>";

  const result = await desktopTaskHistory({ limit: 1 });

  assert.equal(result.items[0].prompt, "Посмотри");
  assert.equal(result.items[0].messages[0].text, "Посмотри");
  assert.deepEqual(result.items[0].messages[0].attachments, [{
    id: "screen.png",
    name: "screen.png",
    type: "image/png",
  }]);
  assert.equal(
    result.items[0].messages[1].text,
    'Пример <image path="public.png"></image>',
  );
});

test("image-only durable messages keep a visible attachment label", async () => {
  const { desktopTaskHistory, state } = fixture({ run: null });
  state.history[3].messages[0].text = [
    '<image name="[Image #1]" path="C:\\Temp\\screen.png">',
    "</image>",
  ].join("\n");
  state.history[3].messages[0].attachments = [{ id: "screen.png", type: "image/png" }];

  const result = await desktopTaskHistory({ limit: 1 });

  assert.equal(result.items[0].messages[0].text, "Изображение");
  assert.equal(result.items[0].messages[0].attachments.length, 1);
});

test("desktop task history imports generated images attached to an assistant message", async () => {
  const { desktopTaskHistory, state, calls } = fixture({ run: null });
  state.history[3].messages[1].attachmentSources = [{
    type: "generated-path",
    value: "C:/Users/test/.codex/generated_images/thread/call.png",
  }];

  const result = await desktopTaskHistory({ limit: 1 });

  assert.deepEqual(calls.attachments, [[{
    type: "generated-path",
    value: "C:/Users/test/.codex/generated_images/thread/call.png",
  }]]);
  assert.deepEqual(result.items[0].messages[1].attachments, [{
    id: "call.png",
    type: "image/png",
  }]);
});

test("desktop task history hides cached Codex inspection images from assistant answers", async () => {
  const { desktopTaskHistory, state } = fixture({ run: null });
  state.history[3].messages[1].attachments = Array.from(
    { length: 8 },
    (_, index) => ({ id: `codex-viewed-page-${index + 1}.png`, type: "image/png" }),
  );
  state.history[3].messages[1].attachmentSources = Array.from(
    { length: 8 },
    (_, index) => ({ type: "view-path", value: `C:/Temp/page-${index + 1}.png` }),
  );

  const result = await desktopTaskHistory({ limit: 1 });

  assert.deepEqual(result.items[0].messages[1].attachments, []);
});

test("desktop task history restores screenshot sources lost from the durable cache", async () => {
  const { desktopTaskHistory, state, calls } = fixture({
    run: null,
    receipts: { forMessage: () => null, forTurn: () => null },
  });
  const providerHistory = structuredClone(state.history);
  providerHistory[3].messages[0].attachmentSources = [{
    type: "data",
    value: "data:image/png;base64,aGVsbG8=",
  }];
  state.history[3].messages[0].attachments = [];
  state.refresh = async () => ({ history: providerHistory });

  const initial = await desktopTaskHistory({ limit: 1 });
  assert.deepEqual(initial.items[0].messages[0].attachments, []);
  await new Promise((resolve) => setImmediate(resolve));
  const result = await desktopTaskHistory({ limit: 1 });

  assert.deepEqual(calls.attachments, [[{
    type: "data",
    value: "data:image/png;base64,aGVsbG8=",
  }]]);
  assert.deepEqual(result.items[0].messages[0].attachments, [{
    id: "png;base64,aGVsbG8=",
    type: "image/png",
  }]);
});

test("desktop task history exposes structured response annotations", async () => {
  const { desktopTaskHistory, state } = fixture({ run: null });
  state.history[3].promptAnnotations = [{
    text: "Цитата",
    annotation: "Комментарий",
    source: ANNOTATION_SOURCE,
  }];
  state.history[3].promptRequest = "Общий вопрос";
  state.history[3].messages[0].responseAnnotations = state.history[3].promptAnnotations;
  state.history[3].messages[0].responseAnnotationRequest = state.history[3].promptRequest;
  state.history[3].messages[1].responseAnnotationReferences = [{ index: 1 }];

  const result = await desktopTaskHistory({ limit: 1 });

  assert.deepEqual(result.items[0].promptAnnotations, [{
    text: "Цитата",
    annotation: "Комментарий",
    source: ANNOTATION_SOURCE,
  }]);
  assert.equal(result.items[0].promptRequest, "Общий вопрос");
  assert.deepEqual(result.items[0].messages[0].responseAnnotations, [{
    text: "Цитата",
    annotation: "Комментарий",
    source: ANNOTATION_SOURCE,
  }]);
  assert.deepEqual(result.items[0].messages[1].responseAnnotationReferences, [{ index: 1 }]);
});

test("desktop task history retains positioned references and explicit legacy absence", async () => {
  for(const references of [[{index:2,position:{start:5,end:13}},{index:1,position:{start:28,end:36}}],[{index:1}]]) {
    const { desktopTaskHistory,state }=fixture({run:null});
    state.history[3].messages[1].text='Git\n\nЦитата 2\n\nDependencies\nЦитата 1';
    state.history[3].messages[1].responseAnnotationReferences=references;
    const result=await desktopTaskHistory({limit:1});
    assert.deepEqual(result.items[0].messages[1].responseAnnotationReferences,references);
  }
});

test("desktop task history preserves pagination, field limits and response budget", async () => {
  const longAnswer = "я".repeat(2_000);
  const { desktopTaskHistory, state, calls } = fixture({ run: null });
  state.history[1].answer = longAnswer;
  state.history[1].messages[1].text = longAnswer;

  const result = await desktopTaskHistory({
    provider: "codex",
    threadId: "thread-1",
    before: 3,
    limit: 2,
    maxAnswerChars: 1_000,
    maxResponseBytes: 1,
  });

  assert.equal(result.start, 1);
  assert.equal(result.end, 3);
  assert.equal(result.nextBefore, 1);
  assert.equal(result.items[0].answer.length, 1_000);
  assert.equal(result.items[0].messages[1].text.length, 1_000);
  assert.equal(result.items[0].activityCount, 105);
  assert.equal(result.items[0].activities, undefined);
  assert.equal(result.items[0].messages.some((message) => message.role === "tool"), false);
  const versionBytes = Buffer.byteLength(JSON.stringify({ version: result.version, itemsVersion: result.itemsVersion })) - 1;
  assert.deepEqual(calls.fit, { ownedProjection: true, includeTruncationProof: true, reservedBytes: versionBytes, maxBytes: 64 * 1_024 });
});

test("scrollback fits the full versioned payload at all transport caps", async () => {
  const { desktopTaskHistory, state } = fixture({ run: null });
  const final = 'Ответ "🌙"\\\u0001'.repeat(800);
  state.history = [0, 1, 2].map(index => ({
    id: `retained-${index}`, completed: true, terminalRevision: 1,
    messages: [{ itemId: `user-${index}`, role: "user", text: "Question" },
      { itemId: `final-${index}`, role: "agent", phase: "final", text: final }],
    ...(index === 0 ? { activityGroups: [{ id: "reasoning", reasoning: "x", activities: [] }] } : {}),
  }));
  const request = { provider: "codex", threadId: "thread-1", before: 2, limit: 2 };
  const unbounded = await desktopTaskHistory(request);
  const fullBytes = value => Buffer.byteLength(JSON.stringify(value));
  const withoutVersion = { ...unbounded, version: undefined, itemsVersion: undefined };
  state.fit = fitTaskHistoryPayload;
  for (const maxResponseBytes of [65_536, 850_000, 3_500_000]) {
    state.history[0].activityGroups[0].reasoning = "x".repeat(maxResponseBytes - fullBytes(withoutVersion) - 3);
    const result = await desktopTaskHistory({ ...request, maxResponseBytes });
    assert.ok(fullBytes(result) <= maxResponseBytes);
    assert.equal(result.version.length, 22);
    assert.equal(result.itemsVersion.length, 22);
    assert.deepEqual(result.items.map(item => item.messages.at(-1).text), [final, final]);
    assert.deepEqual([result.start, result.end, result.nextBefore], [0, 2, null]);
  }
  state.history[0].activityGroups[0].reasoning = "x".repeat(90_000);
  const focused = await desktopTaskHistory({ ...request, focusTurnId: "retained-0", maxResponseBytes: 65_536 });
  assert.ok(fullBytes(focused) <= 65_536);
  assert.equal(focused.focusedItem.id, "retained-0");
  assert.equal(focused.focusedItem.messages.at(-1).text, final);
});

test("activity detail loads only by exact Stream and turn and paginates without duplicating reasoning", async () => {
  const actions = Array.from({ length: 30 }, (_, index) => ({
    id: `action-${index}`, type: "tool", label: "MCP call", detail: '"\\\r\n🌙'.repeat(630),
  }));
  const turn = { id: "turn-addressed", completed: true, terminalRevision: 1,
    messages: [{ itemId: "final-addressed", role: "agent", phase: "final", text: "Answer" }],
    activities: actions, activityGroups: [{ id: "commentary-addressed", reasoning: "Retained thought", activities: actions }],
  };
  const exactReads = [];
  const { desktopTaskHistory, state, calls } = fixture({ run: null, history: [turn], fit: fitTaskHistoryPayload,
    readTurn: async identity => {
      exactReads.push(identity);
      return identity.turnId === turn.id ? turn : null;
    },
  });
  state.entries = [{ ...state.entries[0], streamId: "stream-addressed" }];
  const identity = { provider: "codex", threadId: "thread-1", streamId: "stream-addressed" };
  const preview = await desktopTaskHistory({ ...identity, coldHistory: true });
  assert.deepEqual(exactReads, []);
  assert.equal(preview.items[0].activities, undefined);
  assert.equal(preview.items[0].activityCount, 30);
  assert.deepEqual(preview.items[0].activityGroups, [{ id: "commentary-addressed", reasoning: "Retained thought", activityCount: 30 }]);
  assert.ok(!JSON.stringify(preview).includes("MCP call"));
  const request = { ...identity, maxResponseBytes: 65_536 };
  const activityPage = { turnId: turn.id, scope: "grouped", offset: 0 };
  const first = await desktopTaskHistory({ ...request, activityPage });
  assert.deepEqual(exactReads, [{ provider: "codex", threadId: "thread-1", turnId: turn.id }]);
  assert.ok(first.activityPage.nextOffset > 0);
  assert.equal(first.tracePage, undefined);
  assert.ok(!JSON.stringify(first).includes("Retained thought"));
  const entries = [...first.activityPage.entries];
  for (let offset = first.activityPage.nextOffset; offset != null;) {
    const result = await desktopTaskHistory({ ...request, activityPage: { ...activityPage, offset, generation: first.activityPage.generation } });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= request.maxResponseBytes);
    entries.push(...result.activityPage.entries);
    offset = result.activityPage.nextOffset;
  }
  assert.deepEqual(entries, actions);
  const [{ groupIndex }, { seriesId, count }] = preview.items[0].activityTimeline;
  assert.equal(groupIndex, 0);
  assert.equal(count, actions.length);
  const seriesPage = { ...activityPage, scope: "series", groupId: seriesId };
  const series = (await desktopTaskHistory({ ...request, activityPage: seriesPage })).activityPage;
  assert.deepEqual(series.entries, first.activityPage.entries);
  assert.equal(series.nextOffset, first.activityPage.nextOffset);
  await assert.rejects(() => desktopTaskHistory({ ...request, activityPage: { ...seriesPage, groupId: "foreign-series" } }), /Группа действий недоступна/u);
  assert.equal(calls.refreshes, 0);
  await assert.rejects(() => desktopTaskHistory({ ...request, threadId: "foreign-thread", activityPage }), /Некорректный источник/u);
  await assert.rejects(() => desktopTaskHistory({ ...request, activityPage: { ...activityPage, scope: "group", groupId: "foreign-group" } }), /Группа действий недоступна/u);
  await assert.rejects(() => desktopTaskHistory({ ...request, activityPage: { ...activityPage, offset: 1, generation: "stale" } }), /Список действий изменился/u);
});

test("exact command detail preserves empty native evidence and returns read errors", async () => {
  const turn = { id: "turn-addressed-command", completed: true, terminalRevision: 1,
    messages: [{ itemId: "final-addressed-command", role: "agent", phase: "final", text: "Answer" }],
    activities: [{ id: "item:cmd", type: "command", toolName: "exec_command", label: "Command", detail: "echo legacy" }],
  };
  let nativeDetail = { toolCommand: "" };
  let readError = null;
  const { desktopTaskHistory, state } = fixture({
    run: null, history: [turn], fit: fitTaskHistoryPayload,
    readTurn: async () => turn,
    refresh: async (_source, { tracePage }) => {
      if (readError) throw readError;
      return { turnId: turn.id, activityId: tracePage.activityId, activityDetail: nativeDetail };
    },
  });
  state.entries = [{ ...state.entries[0], streamId: "stream-addressed" }];
  const read = () => desktopTaskHistory({ provider: "codex", threadId: "thread-1", streamId: "stream-addressed",
    activityPage: { turnId: turn.id, scope: "turn", offset: 0, activityId: "item:cmd" } });
  assert.equal((await read()).activityPage.entries[0].parameters, "");
  nativeDetail = { toolCommand: "echo native" };
  assert.equal((await read()).activityPage.entries[0].parameters, "echo native");
  nativeDetail = null;
  assert.equal((await read()).activityPage.entries[0].parameters, "echo legacy");
  readError = new Error("Cannot read exact command");
  await assert.rejects(read, readError);
});

test("a published live series address survives append while continuation remains exact", async () => {
  const { desktopTaskHistory, state } = fixture({ fit: fitTaskHistoryPayload });
  const identity = { provider: "codex", threadId: "thread-1", streamId: "stream-addressed" };
  state.entries = [{ ...state.entries[0], streamId: identity.streamId }];
  const action = index => ({ id: `call-${index}`, type: "tool", label: `Call ${index}` });
  const first = { ...action(1), exchangeAfterUser: { clientUserMessageId: "client-live",
    itemId: "saved-root", sourceOccurrenceId: "retained-root" } };
  const partial = { ...action(4), exchangeAfterUser: { itemId: "saved-root" } };
  const second = { ...action(2), exchangeAfterUser: { clientUserMessageId: "client-live", itemId: "native-root" } };
  const afterSteer = { ...action(5), exchangeAfterUser: { clientUserMessageId: "client-steer", itemId: "native-root" } };
  const following = action(3);
  const group = { id: "first", reasoning: "First thought", activities: [first] };
  Object.assign(state.run, { ...identity, status: "running",
    activities: [first, following], activityGroups: [group,
      { id: "following", reasoning: "Second thought", activities: [following] }],
  });
  const series = () => turnActivityPreview(state.run).activityTimeline.filter(item => item.seriesId);
  const [published, other] = series();
  const activityPage = { turnId: state.run.turnId, scope: "series", groupId: published.seriesId, offset: 0 };
  const original = (await desktopTaskHistory({ ...identity, activityPage })).activityPage;
  assert.deepEqual(original.entries, [first]);
  // The actual handler sees the appended action by the time the earlier click arrives.
  group.activities.push(partial, second, afterSteer);
  const appended = (await desktopTaskHistory({ ...identity, activityPage })).activityPage;
  assert.deepEqual(appended.entries, [first, partial, second]);
  assert.equal(series()[0].seriesId, published.seriesId);
  const [, steerSeries, followingSeries] = series();
  assert.equal(steerSeries.exchangeAfterUser.clientUserMessageId, "client-steer");
  assert.equal(followingSeries.seriesId, other.seriesId);
  assert.deepEqual((await desktopTaskHistory({ ...identity, activityPage: { ...activityPage,
    groupId: steerSeries.seriesId } })).activityPage.entries, [afterSteer]);
  await assert.rejects(() => desktopTaskHistory({ ...identity, activityPage: { ...activityPage,
    offset: 1, generation: original.generation } }), /Список действий изменился/u);
  assert.deepEqual((await desktopTaskHistory({ ...identity, activityPage: { ...activityPage,
    groupId: other.seriesId } })).activityPage.entries, [following]);
  await assert.rejects(() => desktopTaskHistory({ ...identity, activityPage: { ...activityPage,
    groupId: "foreign-series" } }), /Группа действий недоступна/u);
});

for (const sourceProof of [undefined, "turn-range-v1"]) test(
  `archived activity reads allow append and reject rewritten bytes under the same action IDs (${sourceProof ?? "full prefix"})`, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-archive-activities-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const rollout = path.join(directory, "rollout.jsonl");
  const identity = { provider: "codex", threadId: "thread-1", streamId: "stream-archive" };
  const turnId = "turn-archive";
  const line = row => JSON.stringify(row) + "\n";
  const action = (callId, name) => line({ type: "response_item",
    payload: { type: "function_call", call_id: callId, name, arguments: "{}" } });
  const prefix = line({ type: "session_meta", payload: { id: identity.threadId } })
    + line({ type: "event_msg", payload: { type: "task_started", turn_id: turnId } });
  const original = prefix + action("action-1", "fixture_before");
  const appended = action("action-2", "fixture_append");
  await writeFile(rollout, original);
  const { desktopTaskHistory, state } = fixture({ run: null,
    refresh: (owner, { tracePage }) => {
      assert.equal(owner.threadId, identity.threadId);
      return readCodexTracePage(rollout, tracePage);
    },
  });
  state.entries = [{ ...state.entries[0], streamId: identity.streamId }];
  const { tracePage } = await desktopTaskHistory({ ...identity, tracePage: { turnId, offset: 0, sourceProof } });
  const { generation, sourceSize, sourceHash } = tracePage;
  assert.match(sourceHash, sourceProof ? /^turn-range-v1:/u : /^[a-f0-9]{64}$/u);
  const group = tracePage.groups.find(value => value.activityCount === 1);
  assert.ok(group);
  assert.equal(group.activities, undefined);
  const activityPage = { turnId, scope: "archive", groupId: group.id, offset: 0,
    archiveSource: { generation, sourceSize, sourceHash } };
  const read = page => desktopTaskHistory({ ...identity, activityPage: page });
  const first = (await read(activityPage)).activityPage;
  assert.equal(first.entries.length, 1);
  const seriesRequest = { ...activityPage, scope: "archive-series", groupId: tracePage.activityTimeline[0].seriesId,
    archiveSource: { ...activityPage.archiveSource, offset: tracePage.offset } };
  assert.deepEqual((await read(seriesRequest)).activityPage.entries, first.entries);
  await appendFile(rollout, appended);
  assert.deepEqual((await read(activityPage)).activityPage, first);
  assert.deepEqual((await read(seriesRequest)).activityPage.entries, first.entries);
  const continued = { ...activityPage, offset: 1, generation: first.generation };
  assert.deepEqual((await read(continued)).activityPage.entries, []);

  await writeFile(rollout, prefix + action("action-1", "fixture_after_") + appended);
  const rewritten = (await desktopTaskHistory({ ...identity, tracePage: { turnId, offset: 0 } })).tracePage;
  await assert.rejects(() => read(seriesRequest), /Trace source (?:prefix |range )?changed/u);
  assert.equal(rewritten.groups[0].id, group.id);
  assert.notEqual(rewritten.sourceHash, sourceHash);
  for (const request of [activityPage, continued]) {
    await assert.rejects(() => read(request), /Trace source (?:prefix |range )?changed/u);
  }
  await assert.rejects(() => read({ ...activityPage, archiveSource: undefined }), /Некорректный источник архива/u);
});

test("desktop task history can await provider hydration for a completed image response", async () => {
  const { desktopTaskHistory, state, calls } = fixture({ run: null });
  const providerHistory = structuredClone(state.history);
  providerHistory[3].active = false;
  providerHistory[3].completed = true;
  providerHistory[3].status = "completed";
  providerHistory[3].messages[1].attachmentSources = [{
    type: "generated-path",
    value: "C:/Users/test/.codex/generated_images/thread/generated.png",
  }];
  state.refresh = async () => ({ history: providerHistory });

  const result = await desktopTaskHistory({
    limit: 1,
    includeActive: false,
    refreshSource: true,
  });

  assert.equal(calls.refreshes, 1);
  assert.deepEqual(result.items[0].messages[1].attachments, [{
    id: "generated.png",
    type: "image/png",
  }]);
});

test("latest history returns its local page while one exact source refresh is pending", async () => {
  const provider = Promise.withResolvers();
  const started = Promise.withResolvers();
  const localTurn = { id: "durable-turn", completed: true, answer: "Local answer" };
  let latest = localTurn;
  let holdPage;
  const reads = [];
  const { desktopTaskHistory, calls } = fixture({
    run: null,
    readPage: async ([binding]) => {
      const turn = latest;
      reads.push(turn.answer);
      await holdPage?.promise;
      return { total: 1, start: 0, end: 1, items: [{ ...binding, turn }] };
    },
    refresh: async () => {
      started.resolve();
      await provider.promise;
      latest = { ...localTurn, answer: "Refreshed answer" };
      return { history: [latest] };
    },
  });
  const request = { refreshSource: true, preferLocalHistory: true };
  const first = desktopTaskHistory(request);
  const boundary = await Promise.race([
    first.then((page) => ({ page })),
    started.promise.then(() => new Promise((resolve) => setImmediate(() => resolve({ page: null })))),
  ]);
  try {
    assert.ok(boundary.page, "the local page must return before the provider is released");
    assert.equal(boundary.page.items[0].answer, "Local answer");
    assert.equal(boundary.page.sourceFresh, false);
    assert.ok(boundary.page.sourceRefreshId);
    await started.promise;
    const unchanged = await desktopTaskHistory({
      ...request, sourceRefreshId: boundary.page.sourceRefreshId, knownVersion: boundary.page.version,
    });
    assert.equal(unchanged.notModified, true);
    assert.equal(calls.refreshes, 1);
  } finally {
    if (!boundary.page) provider.resolve();
  }
  holdPage = Promise.withResolvers();
  const racingPage = desktopTaskHistory({
    ...request, sourceRefreshId: boundary.page.sourceRefreshId,
  });
  provider.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  holdPage.resolve();
  const raced = await racingPage;
  assert.equal(raced.items[0].answer, "Local answer");
  assert.equal(raced.sourceFresh, false);
  assert.equal(raced.sourceRefreshId, boundary.page.sourceRefreshId);
  const settled = await desktopTaskHistory({
    ...request, sourceRefreshId: boundary.page.sourceRefreshId, knownVersion: boundary.page.version,
  });
  assert.equal(settled.sourceFresh, undefined);
  assert.equal(settled.sourceRefreshId, undefined);
  assert.equal(settled.items[0].answer, "Refreshed answer");
  assert.equal(calls.refreshes, 1);
  assert.deepEqual(reads, ["Local answer", "Local answer", "Local answer", "Refreshed answer"]);
});

test("a delayed latest history continuation reuses a newer result only for the same Thread", async () => {
  const refreshes = [];
  const latest = new Map();
  const turn = (threadId) => ({
    id: `turn-${threadId}`, completed: true, answer: latest.get(threadId) ?? "Local answer",
  });
  const entry = (threadId) => ({ streamId: "stream-1", provider: "codex", projectRoot: "D:/work", threadId });
  const { desktopTaskHistory, state } = fixture({
    run: null,
    entries: [entry("thread-1")],
    readPage: async ([binding]) => ({
      total: 1, start: 0, end: 1, items: [{ ...binding, turn: turn(binding.threadId) }],
    }),
    refresh: async ({ threadId }) => {
      refreshes.push(threadId);
      latest.set(threadId, `Answer ${refreshes.length}`);
      return { history: [turn(threadId)] };
    },
  });
  const request = { streamId: "stream-1", threadId: "thread-1", refreshSource: true, preferLocalHistory: true };
  const first = await desktopTaskHistory(request);
  assert.ok(first.sourceRefreshId);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(refreshes, ["thread-1"]);

  const newer = await desktopTaskHistory({ ...request, preferLocalHistory: false });
  assert.equal(newer.items[0].answer, "Answer 2");
  const delayed = await desktopTaskHistory({ ...request, sourceRefreshId: first.sourceRefreshId });
  assert.equal(delayed.items[0].answer, "Answer 2");
  assert.equal(delayed.sourceFresh, undefined);
  assert.equal(delayed.sourceRefreshId, undefined);
  assert.deepEqual(refreshes, ["thread-1", "thread-1"]);

  state.entries = [entry("thread-2")];
  const rotated = await desktopTaskHistory({ ...request, sourceRefreshId: first.sourceRefreshId });
  assert.equal(rotated.threadId, "thread-2");
  assert.equal(rotated.items[0].answer, "Local answer");
  assert.equal(rotated.sourceFresh, false);
  assert.ok(rotated.sourceRefreshId);
  assert.notEqual(rotated.sourceRefreshId, first.sourceRefreshId);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(refreshes, ["thread-1", "thread-1", "thread-2"]);
});

test("latest history returns an empty committed page while its first turn is being recovered", async () => {
  const provider = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { desktopTaskHistory, calls } = fixture({
    run: null,
    readPage: async () => ({ total: 0, start: 0, end: 0, items: [], recoveryDeferred: true }),
    refresh: async () => {
      started.resolve();
      await provider.promise;
      return { history: [] };
    },
  });
  const request = { refreshSource: true, preferLocalHistory: true };
  const pages = Promise.all([desktopTaskHistory(request), desktopTaskHistory(request)]);
  try {
    const result = await Promise.race([
      pages,
      started.promise.then(() => new Promise((resolve) => setImmediate(() => resolve(null)))),
    ]);
    assert.ok(result, "both latest pages must return while the provider refresh is pending");
    for (const page of result) {
      assert.deepEqual(page.items, []);
      assert.equal(page.recoveryDeferred, true);
      assert.equal(page.sourceFresh, false);
      assert.ok(page.sourceRefreshId);
    }
    assert.equal(result[0].sourceRefreshId, result[1].sourceRefreshId);
    await started.promise;
    assert.equal(calls.refreshes, 1);
  } finally {
    provider.resolve();
    await pages;
  }
});

test("latest history still awaits provider refresh for an empty local page without pending recovery", async () => {
  const refresh = Promise.withResolvers();
  const started = Promise.withResolvers();
  let latest;
  const reads = [];
  const { desktopTaskHistory, calls } = fixture({
    run: null,
    readPage: async ([binding]) => {
      const items = latest ? [{ ...binding, turn: latest }] : [];
      reads.push(items.length);
      return { total: items.length, start: 0, end: items.length, items };
    },
    refresh: async () => {
      started.resolve();
      await refresh.promise;
      latest = { id: "provider-turn", completed: true, answer: "Provider answer" };
      return { history: [latest] };
    },
  });
  const page = desktopTaskHistory({ refreshSource: true, preferLocalHistory: true });
  await started.promise;
  assert.deepEqual(reads, [0]);
  refresh.resolve();
  const result = await page;
  assert.equal(result.items[0].answer, "Provider answer");
  assert.equal(result.sourceFresh, undefined);
  assert.equal(result.sourceRefreshId, undefined);
  assert.equal(calls.refreshes, 1);
  assert.deepEqual(reads, [0, 1]);
});

test("desktop task history returns the preceding page for a supplied cursor", async () => {
  const { desktopTaskHistory, state } = fixture({
    run: null,
    honorHistoryReadLimit: true,
  });
  state.history = Array.from({ length: 27 }, (_, index) => ({
    id: `turn-${index + 1}`,
    prompt: `Вопрос ${index + 1}`,
    answer: `Ответ ${index + 1}`,
    status: "completed",
    completed: true,
    startedAt: `2026-07-30T10:${String(index).padStart(2, "0")}:00.000Z`,
    completedAt: `2026-07-30T10:${String(index).padStart(2, "0")}:30.000Z`,
    messages: [
      { itemId: `user-${index + 1}`, role: "user", text: `Сообщение ${index + 1}` },
      { itemId: `agent-${index + 1}`, role: "agent", phase: "final", text: `Ответ ${index + 1}` },
    ],
  }));

  const newest = await desktopTaskHistory({ limit: 10 });
  const older = await desktopTaskHistory({ before: newest.nextBefore, limit: 10 });

  assert.deepEqual(newest.items.map((item) => item.id), [
    "turn-18", "turn-19", "turn-20", "turn-21", "turn-22",
    "turn-23", "turn-24", "turn-25", "turn-26", "turn-27",
  ]);
  assert.equal(newest.nextBefore, 17);
  assert.deepEqual(older.items.map((item) => item.id), [
    "turn-8", "turn-9", "turn-10", "turn-11", "turn-12",
    "turn-13", "turn-14", "turn-15", "turn-16", "turn-17",
  ]);
  assert.equal(older.start, 7);
  assert.equal(older.end, 17);
  assert.equal(older.nextBefore, 7);
});

test("desktop history keeps receipt-backed pin eligibility across full and paged reads", async () => {
  const { desktopTaskHistory, state } = fixture({
    run: null,
    honorHistoryReadLimit: true,
  });
  state.history = Array.from({ length: 3 }, (_, index) => ({
    id: `receipt-turn-${index + 1}`,
    status: "completed",
    completed: true,
    startedAt: `2026-09-0${index + 5}T08:00:00.000Z`,
    messages: [
      {
        itemId: "",
        clientUserMessageId: `receipt-command-${index + 1}`,
        role: "user",
        text: `Сообщение ${index + 1}`,
      },
      { itemId: `receipt-answer-${index + 1}`, role: "agent", text: "Ответ" },
    ],
  }));
  const assertPinnableUsers = (result) => {
    for (const turn of result.items) {
      const user = turn.messages.find((message) => message.role === "user");
      assert.equal(user.itemId, durableUserCommandItemId(user.clientUserMessageId));
      assert.equal(user.semanticSlot, "user-command");
      assert.equal(user.pinEligible, true);
    }
  };

  const full = await desktopTaskHistory({ limit: 3 });
  assertPinnableUsers(full);
  const newest = await desktopTaskHistory({ limit: 1 });
  assertPinnableUsers(newest);
  const preceding = await desktopTaskHistory({ before: newest.nextBefore, limit: 1 });
  assertPinnableUsers(preceding);
  assert.notEqual(
    newest.items[0].messages[0].messageKey,
    preceding.items[0].messages[0].messageKey,
  );
});

test("desktop task history never assigns turn receipts to unkeyed provider occurrences", async () => {
  const { desktopTaskHistory, state } = fixture({
    run: null,
    receipts: {
      forMessage: () => null,
      forTurn: () => [{
        clientUserMessageId: "root-receipt",
        result: {
          displayText: "Текст receipt не используется для identity",
          attachments: [{ id: "root.png", type: "image/png" }],
        },
      }, {
        clientUserMessageId: "steer-receipt",
        result: {
          displayText: "Другой текст receipt тоже не используется",
          attachments: [{ id: "steer.png", type: "image/png" }],
        },
      }],
    },
  });
  state.history = [{
    id: "turn-with-steer",
    prompt: "Корневой запрос",
    answer: "Ответ",
    completed: true,
    messages: [
      {
        itemId: "turn-with-steer:rollout-user:0",
        role: "user",
        text: "Корневой запрос",
      },
      {
        itemId: "turn-with-steer:rollout-user:1",
        role: "user",
        text: "Уточнение",
      },
      { itemId: "final", role: "agent", text: "Ответ" },
    ],
  }];

  const result = await desktopTaskHistory({ limit: 1, includeActive: false });

  assert.equal(result.items[0].messages[0].clientUserMessageId, undefined);
  assert.deepEqual(result.items[0].messages[0].attachments, []);
  assert.equal(result.items[0].messages[1].clientUserMessageId, undefined);
  assert.deepEqual(result.items[0].messages[1].attachments, []);
});

test("desktop task history leaves an external occurrence unbound when one receipt remains", async () => {
  const receipts = [{
    clientUserMessageId: "root-receipt",
    result: { attachments: [] },
  }, {
    clientUserMessageId: "steer-receipt",
    result: {
      attachments: [{ id: "steer.png", type: "image/png" }],
      responseAnnotations: [{ text: "Ветка", annotation: "сделал?" }],
      responseAnnotationRequest: "Уточнение без service markup",
    },
  }];
  const { desktopTaskHistory, state } = fixture({
    run: null,
    receipts: {
      forMessage: ({ clientUserMessageId }) => (
        receipts.find((receipt) => receipt.clientUserMessageId === clientUserMessageId) ?? null
      ),
      forTurn: () => receipts,
    },
  });
  state.history = [{
    id: "turn-with-partial-identities",
    prompt: "Корневой запрос\n\nУточнение",
    completed: true,
    messages: [{
      itemId: "provider-root",
      clientUserMessageId: "root-receipt",
      role: "user",
      text: "Корневой запрос",
    }, {
      itemId: "turn-with-partial-identities:rollout-user:1",
      role: "user",
      text: "Уточнение",
      responseAnnotations: [{ text: "Ветка", annotation: "сделал?" }],
      responseAnnotationRequest: [
        "Уточнение без service markup",
        '<image name=[Image #1] path="C:/AgentHub/attachments/steer.png">',
        "</image>",
      ].join("\n"),
    }],
  }];

  const result = await desktopTaskHistory({ limit: 1, includeActive: false });
  assert.equal(result.items[0].messages[1].clientUserMessageId, undefined);
  assert.equal(result.items[0].messages[1].responseAnnotationRequest, "Уточнение без service markup");
  assert.deepEqual(result.items[0].messages[1].attachments, []);
});

test("desktop task history keeps turn attachments on the root user only", async () => {
  const rootAttachment = { id: "screen.png", type: "image/png" };
  const { desktopTaskHistory, state } = fixture({
    run: null,
    receipts: {
      forMessage: () => null,
      forTurn: () => [{
        clientUserMessageId: "root-receipt",
        result: { attachments: [rootAttachment] },
      }],
    },
  });
  state.history = [{
    id: "turn-with-one-screen",
    prompt: "Проанализируй изображение",
    completed: true,
    attachments: [rootAttachment],
    messages: [{
      itemId: "turn-with-one-screen:rollout-user:0",
      role: "user",
      text: "Проанализируй изображение",
    }, {
      itemId: "turn-with-one-screen:rollout-user:1",
      role: "user",
      text: "Дубля уже нет",
    }],
  }];

  const result = await desktopTaskHistory({ limit: 1, includeActive: false });

  assert.deepEqual(result.items[0].messages[0].attachments, [rootAttachment]);
  assert.deepEqual(result.items[0].messages[1].attachments, []);
});

test("rollout history preserves authors, trusted bodies and two images after a cold SQLite reload", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-history-projection-"));
  const filePath = path.join(directory, "tasks.json");
  const task = { provider: "codex", threadId: "thread-1", projectRoot: directory };
  let store = new LocalTaskSyncStore({ filePath });
  const images = ["first.png", "second.png"].map((id) => ({ id, name: "image.png", type: "image/png" }));
  const origin = {
    kind: "interstream", workspaceId: "hub", workspaceName: "Agent HUB",
    streamId: "themes", streamName: "Themes", provider: "codex", model: "gpt-5.6-terra",
    sourceThreadId: "themes-thread", requestId: "design-review",
  };
  const wrapped = createInterstreamMessage({ ...origin, text: "Проверь дизайн" });
  try {
    await store.load();
    const view = new TaskViewController({
      taskSyncStore: store,
      findCodexRolloutPath: async () => "rollout.jsonl",
      readCodexRolloutActivity: async () => ({
        userMessages: { "turn-projection": [
          { itemId: "image-user", clientUserMessageId: "image-client", role: "user", text: "Проверь скриншоты",
            attachmentSources: images.map((image) => ({ type: "path", value: image.id })) },
          { itemId: "msg-child", role: "agent", kind: "subagent", author: "Субагент (Terra)",
            agentThreadId: "child-thread", model: "gpt-5.6-terra", text: "Отчёт" },
          { itemId: "trusted-user", clientUserMessageId: "mcp:design-review", role: "user", origin, text: wrapped },
          { itemId: "literal-user", clientUserMessageId: "literal-client", role: "user", text: wrapped },
        ] },
        finalMessages: { "turn-projection": "Итог" },
      }),
      attachmentImporter: async (sources) => {
        assert.deepEqual(sources.map((source) => source.value), images.map((image) => image.id));
        return structuredClone(images);
      },
    });
    await view.readHistory(task, { completedOnly: true });
    store.close();
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    const { desktopTaskHistory } = fixture({
      history: store.history(task), run: null,
      receipts: { forMessage: () => null, forTurn: () => [] },
    });
    const result = await desktopTaskHistory({ limit: 1, includeActive: false });
    const messages = result.items[0].messages;
    assert.deepEqual(messages.find((message) => message.clientUserMessageId === "image-client").attachments, images);
    const subagent = messages.find((message) => message.itemId === "msg-child");
    assert.equal(subagent.role, "agent");
    assert.equal(subagent.kind, "subagent");
    assert.equal(subagent.author, "Субагент (Terra)");
    assert.equal(subagent.agentThreadId, "child-thread");
    const trusted = messages.find((message) => message.clientUserMessageId === "mcp:design-review");
    assert.equal(trusted.text, "Проверь дизайн");
    assert.deepEqual(trusted.origin, origin);
    const literal = messages.find((message) => message.clientUserMessageId === "literal-client");
    assert.equal(literal.role, "user");
    assert.equal(literal.text, wrapped);
    assert.equal(literal.author, undefined);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("explicit archival recovery persists a report outside the cold live tail without changing real users", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-archive-history-"));
  const filePath = path.join(directory, "tasks.json");
  const rolloutPath = path.join(directory, "rollout.jsonl");
  const task = { provider: "codex", threadId: "thread-1", projectRoot: directory };
  const turnId = "archived-turn";
  let store = new LocalTaskSyncStore({ filePath });
  try {
    await writeFile(rolloutPath, [
      { type: "session_meta", payload: { id: task.threadId } },
      { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
      { type: "response_item", timestamp: "2026-09-09T11:48:29.467Z", payload: {
        type: "message", role: "user", id: "child-report",
        internal_chat_message_metadata_passthrough: { turn_id: turnId }, content: [{ type: "input_text",
          text: `<subagent_notification>${JSON.stringify({ agent_path: "child", status: { completed: "Отчёт" } })}</subagent_notification>`,
        }],
      } },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
    const original = await readCodexRolloutActivityOnCurrentThread(rolloutPath);
    const sourceOccurrenceId = original.userMessages[turnId][0].sourceOccurrenceId;
    await appendFile(rolloutPath, JSON.stringify({ type: "padding", text: "x".repeat(17 * 1024 * 1024) }) + "\n");
    await appendFile(rolloutPath, JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "latest-turn" } }) + "\n");
    await store.load();
    await store.recordHistory(task, [{ id: turnId, prompt: "Проверь", answer: "Итог", completed: true, status: "completed", messages: [
      { itemId: "root", role: "user", clientUserMessageId: "real-client", text: "Отчёт" },
      { itemId: "child-report", role: "user", text: "Отчёт", sourceOccurrenceId },
    ] }]);
    await store.save();
    const view = createTaskViewComposition({ taskSyncStore: store, findCodexRolloutPath: async () => rolloutPath, readCodexRolloutActivity });
    await view.readHistory(task, { completedOnly: true });
    assert.equal(store.history(task)[0].messages.find((message) => message.itemId === "child-report").role, "user");
    const withoutReport = store.history(task).map((turn) => ({
      ...turn, messages: turn.messages.filter((message) => message.itemId !== "child-report"),
    }));
    await store.recordHistory(task, withoutReport);
    await store.save();
    await appendFile(rolloutPath, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: turnId, last_agent_message: "Итог" } }) + "\n");
    const harness = fixture({ history: store.history(task), run: null, refresh: async (binding, options) => {
      const result = await view.readHistory(binding, { ...options, completedOnly: true });
      harness.state.history = store.history(task);
      return result;
    } });
    const response = await harness.desktopTaskHistory({ provider: task.provider, threadId: task.threadId, repairSubagentTurnIds: [turnId], includeActive: false });
    const report = response.items.find((turn) => turn.id === turnId).messages.find((message) => message.itemId === "child-report");
    assert.equal(report.role, "agent");
    assert.equal(report.kind, "subagent");
    assert.equal(report.time, "2026-09-09T11:48:29.467Z");
    await view.readHistory(task, { completedOnly: true });
    store.close();
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    const messages = store.history(task)[0].messages;
    assert.equal(messages.find((message) => message.itemId === "child-report").role, "agent");
    assert.equal(messages.find((message) => message.clientUserMessageId === "real-client").role, "user");
    assert.equal(messages.filter((message) => message.kind === "subagent").length, 1);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("fresh bounded history repairs only the exact preexisting misclassified subagent occurrence across SQLite reload", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-history-existing-subagent-"));
  const filePath = path.join(directory, "tasks.json");
  const task = { provider: "codex", threadId: "thread-1", projectRoot: directory };
  const turnId = "turn-existing-subagent";
  const sourceOccurrenceId = `codex-rollout:${"a".repeat(64)}`;
  const root = { itemId: "root", clientUserMessageId: "root-client", role: "user", text: "Проверь" };
  const genuineUser = { itemId: "literal", clientUserMessageId: "literal-client", role: "user", text: "Отчёт" };
  const ghost = { itemId: "msg-child", sourceOccurrenceId, role: "user", text: "Отчёт" };
  let store = new LocalTaskSyncStore({ filePath });
  let refreshCount = 0;
  try {
    await store.load();
    await store.recordHistory(task, [{
      id: turnId, prompt: "Проверь", answer: "Итог", completed: true, status: "completed",
      userMessageSnapshotAuthority: "incremental", messages: [root, genuineUser, ghost],
    }]);
    await store.save();
    store.close();
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    assert.equal(store.history(task)[0].messages.find((message) => message.itemId === "msg-child").role, "user");
    const view = new TaskViewController({
      taskSyncStore: store,
      findCodexRolloutPath: async () => "rollout.jsonl",
      readCodexRolloutActivity: async (_path, options) => {
        refreshCount += 1;
        assert.equal(options.tailBytes, 16 * 1024 * 1024);
        return {
          userMessageSnapshotAuthorityByTurnId: { [turnId]: "incremental" },
          userMessages: { [turnId]: [root, genuineUser, {
            ...ghost, role: "agent", kind: "subagent", agentThreadId: "child-thread",
            author: "Субагент (Terra)", model: "gpt-5.6-terra",
          }] },
          finalMessages: { [turnId]: "Итог" },
        };
      },
    });
    const harness = fixture({
      history: store.history(task), run: null,
      receipts: { forMessage: () => null, forTurn: () => [] },
      refresh: async () => {
        const result = await view.readHistory(task, { completedOnly: true });
        harness.state.history = store.history(task);
        return result;
      },
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await harness.desktopTaskHistory({
        provider: task.provider, threadId: task.threadId, limit: 1, includeActive: false, refreshSource: true,
      });
      const messages = result.items[0].messages;
      assert.deepEqual(messages.filter((message) => message.itemId === "msg-child").map((message) => message.role), ["agent"]);
      assert.equal(messages.find((message) => message.clientUserMessageId === "literal-client").text, "Отчёт");
      assert.equal(messages.find((message) => message.role === "agent" && message.kind === "subagent").author, "Субагент (Terra)");
    }
    assert.equal(refreshCount, 2);
    const staleHistory = [{
      id: turnId, prompt: "Проверь", answer: "Итог", completed: true, status: "completed",
      userMessageSnapshotAuthority: "incremental", messages: [root, genuineUser, ghost],
    }];
    const refreshedHistory = store.history(task);
    for (const [cached, durable] of [[staleHistory, refreshedHistory], [refreshedHistory, staleHistory]]) {
      const merged = mergeCachedTaskHistory(cached, durable);
      assert.deepEqual(merged[0].messages.filter((message) => message.itemId === "msg-child").map((message) => message.role), ["agent"]);
    }
    store.close();
    store = new LocalTaskSyncStore({ filePath });
    await store.load();
    assert.deepEqual(store.history(task)[0].messages.filter((message) => message.itemId === "msg-child").map((message) => message.role), ["agent"]);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("desktop task history restores receipt attachments from an explicit empty message list", async () => {
  const { desktopTaskHistory } = fixture({
    history: [{
      id: "turn-attachments",
      completed: true,
      messages: [{
        itemId: "user-attachments",
        clientUserMessageId: "client-attachments",
        role: "user",
        text: "Проверь скриншот",
        attachments: [],
      }],
    }],
    receipts: {
      forMessage: () => ({
        clientUserMessageId: "client-attachments",
        result: { attachments: [{ id: "screen.png", type: "image/png" }] },
      }),
    },
  });

  const result = await desktopTaskHistory({ limit: 1, includeActive: false });
  assert.equal(result.items[0].messages[0].attachments[0].id, "screen.png");
});

test("desktop task history renders a Task-only message without a service label", async () => {
  const taskPrompt = [
    "# Attached Agent Hub Tasks",
    "",
    "- [Dashboard Task: Проверка](agent-hub://task/board-1) · status: new · intent: context",
    "",
    "Открой актуальное содержимое Task командой MCP `hub_task_get` по `taskId` из ссылки.",
    "",
    "# My request",
    "",
    "Учти прикреплённые Dashboard Task как контекст; само прикрепление не является просьбой выполнять их.",
  ].join("\n");
  const reference = {
    kind: "task",
    taskId: "board-1",
    taskNumber: null,
    title: "Проверка",
    workflowStatus: "new",
    workspaceId: null,
    intent: "context",
  };
  const { desktopTaskHistory } = fixture({
    run: null,
    history: [{
      id: "turn-task",
      completed: true,
      messages: [{
        itemId: "user-task",
        clientUserMessageId: "client-task",
        role: "user",
        text: taskPrompt,
      }],
    }],
    receipts: {
      forMessage: () => ({ result: {} }),
      forTurn: () => null,
    },
  });

  const result = await desktopTaskHistory({ limit: 1, includeActive: false });

  assert.equal(result.items[0].messages[0].text, "");
  assert.deepEqual(result.items[0].messages[0].attachments, [reference]);
});

test("desktop task history preserves subagent identity metadata", async () => {
  const { desktopTaskHistory } = fixture({
    history: [{
      id: "turn-subagent",
      completed: true,
      messages: [{
        itemId: "agent-child",
        role: "agent",
        text: "Проверено",
        kind: "subagent",
        agentThreadId: "child-thread",
        model: "gpt-5.6-terra",
      }],
    }],
  });

  const result = await desktopTaskHistory({ limit: 1, includeActive: false });
  assert.deepEqual(result.items[0].messages[0], {
    itemId: "agent-child",
    role: "agent",
    text: "Проверено",
    kind: "subagent",
    agentThreadId: "child-thread",
    model: "gpt-5.6-terra",
    time: null,
    attachments: [],
    pinEligible: false,
    messageKey: "",
    sourceAlias: '["codex","thread-1","turn-subagent","agent-child","agent"]',
    semanticSlot: "",
  });
});

test("desktop task history hydrates only visible turns and evicts old hydrated turns", async () => {
  const { desktopTaskHistory, state, calls } = fixture({ run: null });
  state.history = Array.from({ length: 42 }, (_, index) => ({
    id: `turn-${index + 1}`,
    userMessageSnapshotAuthority: "complete",
    prompt: `Вопрос ${index + 1}`,
    answer: `Ответ ${index + 1}`,
    status: "completed",
    completed: true,
    messages: [{
      itemId: `user-${index + 1}`,
      role: "user",
      text: `Сообщение ${index + 1}`,
      attachmentSources: [{ type: "data", value: `data:image/png;base64,turn-${index + 1}` }],
    }],
  }));

  const newest = await desktopTaskHistory({ includeActive: false, limit: 1 });
  assert.equal(newest.items[0].id, "turn-42");
  assert.equal(calls.attachments.length, 1);

  for (let before = 41; before >= 1; before -= 1) {
    await desktopTaskHistory({ includeActive: false, before, limit: 1 });
  }
  await desktopTaskHistory({ includeActive: false, limit: 1 });

  assert.equal(calls.attachments.length, 43);
});

test("legacy VSC chronology survives initial load hydration reconnect journal and reload", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-legacy-chronology-"));
  const filePath = path.join(directory, "task-sync.json");
  const databaseFile = path.join(directory, "journal.sqlite");
  const binding = {
    streamId: "stream-legacy",
    provider: "codex",
    threadId: "thread-vsc-codex",
    projectRoot: "D:/work",
    title: "Legacy VSC chronology",
  };
  const providerHistory = [{
    id: "legacy-vsc-1",
    prompt: "Старый VSC-запрос",
    answer: "Старый VSC-ответ",
    status: "completed",
    completed: true,
    messages: [
      { itemId: "legacy-vsc-user-1", role: "user", text: "Старый VSC-запрос" },
      { itemId: "legacy-vsc-agent-1", role: "agent", phase: "final", text: "Старый VSC-ответ" },
    ],
  }, {
    id: "legacy-vsc-2",
    prompt: "Ещё один старый VSC-запрос",
    answer: "Ещё один старый VSC-ответ",
    status: "completed",
    completed: true,
    messages: [
      { itemId: "legacy-vsc-user-2", role: "user", text: "Ещё один старый VSC-запрос" },
      { itemId: "legacy-vsc-agent-2", role: "agent", phase: "final", text: "Ещё один старый VSC-ответ" },
    ],
  }, {
    id: "modern-codex-1",
    prompt: "Современный запрос",
    answer: "Современный ответ",
    status: "completed",
    completed: true,
    startedAt: "2026-09-01T20:00:00.000Z",
    completedAt: "2026-09-01T20:01:00.000Z",
    messages: [
      {
        itemId: "modern-codex-user-1",
        role: "user",
        text: "Современный запрос",
        time: "2026-09-01T20:00:00.000Z",
      },
      {
        itemId: "modern-codex-agent-1",
        role: "agent",
        phase: "final",
        text: "Современный ответ",
        time: "2026-09-01T20:01:00.000Z",
      },
    ],
  }];
  let store = new LocalTaskSyncStore({ filePath, databaseFile });
  await store.load();
  await store.recordHistory(binding, providerHistory);
  let savedCompletion = null;
  const createHistory = () => createDesktopTaskHistoryFactory({
    selection: {
      activeProvider: () => binding.provider,
      threadId: () => binding.threadId,
      chatId: () => 42,
    },
    catalog: {
      entries: () => [binding],
      threadsForStream: () => [binding],
    },
    historyReader: {
      read: async () => ({ history: store.history(binding) }),
      readPage: async (references, options) => store.historyPage(references, options),
      refresh: async () => ({ history: structuredClone(providerHistory) }),
    },
    runs: { forTask: () => null },
    latestMessage: () => savedCompletion,
    historyMerger: {
      mergeActive: mergeActiveTaskHistory,
      mergeCompleted: mergeCompletedTaskHistory,
    },
    responseBudget: { fit: (payload) => payload },
  });
  const expectedIds = ["legacy-vsc-1", "legacy-vsc-2", "modern-codex-1"];
  const assertChronology = (result) => {
    assert.deepEqual(result.items.map((item) => item.id), expectedIds);
    assert.equal(new Set(result.items.map((item) => item.id)).size, expectedIds.length);
    assert.equal(result.items[0].startedAt, null);
    assert.equal(result.items[0].completedAt, null);
    assert.equal(result.items[0].messages[0].time, null);
  };
  try {
    const initialHistory = createHistory();
    assertChronology(await initialHistory({ streamId: binding.streamId, limit: 10 }));
    assertChronology(await initialHistory({
      streamId: binding.streamId,
      limit: 10,
      refreshSource: true,
    }));

    savedCompletion = {
      provider: binding.provider,
      threadId: binding.threadId,
      turnId: "modern-codex-1",
      text: "Современный ответ из journal overlay",
      updatedAt: "2026-09-01T20:01:30.000Z",
      terminalRevision: 2,
    };
    const overlaid = await initialHistory({ streamId: binding.streamId, limit: 10 });
    assertChronology(overlaid);
    assert.equal(overlaid.items.at(-1).answer, "Современный ответ из journal overlay");

    const reconnectedHistory = createHistory();
    assertChronology(await reconnectedHistory({ streamId: binding.streamId, limit: 10 }));

    store.close();
    store = new LocalTaskSyncStore({ filePath, databaseFile });
    await store.load();
    savedCompletion = null;
    const reloadedHistory = createHistory();
    assertChronology(await reloadedHistory({ streamId: binding.streamId, limit: 10 }));
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("desktop task history rejects invalid and missing tasks", async () => {
  const { desktopTaskHistory, state } = fixture();
  await assert.rejects(
    desktopTaskHistory({ provider: "other", threadId: "thread-1" }),
    /Укажите корректный поток/,
  );
  state.entries = [];
  await assert.rejects(
    desktopTaskHistory({ provider: "codex", threadId: "missing" }),
    /Поток не найден/,
  );
});

test("history API extracts retained raw quotes without receipts and keeps explicit annotation authority", async () => {
  const annotations = [{ text: "Изменения карточки отменены", annotation: "чё?", source: ANNOTATION_SOURCE }];
  const raw = `<response-annotations>${JSON.stringify(annotations)}</response-annotations>\n## My request:\n`;
  const explicit = [{ text: "Explicit quote", annotation: "Explicit comment", source: ANNOTATION_SOURCE }];
  const setup = fixture({ run: null, receipts: { forMessage: () => null, forTurn: () => null }, history: [{
    id: "raw-quote-turn", completed: true, active: false, status: "completed", messages: [
      { role: "user", itemId: "raw-quote", clientUserMessageId: "raw-client", text: raw },
      { role: "user", itemId: "explicit-quote", clientUserMessageId: "explicit-client", text: raw,
        responseAnnotations: explicit, responseAnnotationRequest: "" },
      { role: "user", itemId: "plain", clientUserMessageId: "plain-client", text: "чё?" },
      { role: "user", itemId: "malformed", clientUserMessageId: "malformed-client",
        text: '<response-annotations>{broken</response-annotations>\n## My request:\nЗапрос' },
    ],
  }] });
  const { items } = await setup.desktopTaskHistory({ provider: "codex", threadId: "thread-1", includeActive: false });
  const users = items[0].messages;
  assert.deepEqual(users[0].responseAnnotations, annotations);
  assert.equal(users[0].text, "чё?");
  assert.equal(users[0].responseAnnotationRequest, "");
  assert.deepEqual(users[1].responseAnnotations, explicit);
  assert.equal(users[1].responseAnnotationRequest, "");
  assert.equal(users[2].responseAnnotations, undefined);
  assert.equal(users[3].responseAnnotations, undefined);
  assert.equal(users[3].text, "Запрос");
  assert.equal(setup.state.history[0].messages[0].text, raw);
});

test("provisional exact final skips the terminal read when no exact annotation is missing", async () => {
  const identity = { provider: "codex", threadId: "thread-1", turnId: "first-final" };
  const text = "Result Цитата 1";
  const summary = { ...identity, text, terminalRevision: 1, updatedAt: "2026-07-30T11:00:00Z" };
  const annotations = [{ text: "Exact source", annotation: "Comment" }];
  const thin = { role: "user", itemId: "root", clientUserMessageId: "cited-prompt", text: "Question" };
  const final = { role: "agent", phase: "final", itemId: "native-final", text };
  const references = [{ index: 1, position: { start: 7, end: text.length },
    target: { clientUserMessageId: "cited-prompt", explicitBatch: true, batchScoped: true } }];
  for (const { projected, users, receiptAnnotations, expectedAnnotations } of [
    { projected: [], users: [thin] },
    { projected: references, users: [{ ...thin, responseAnnotations: annotations }], expectedAnnotations: annotations },
    { projected: references, users: [{ ...thin, responseAnnotations: [] }], expectedAnnotations: [] },
    { projected: references, users: [thin, { ...thin, itemId: "ambiguous" }] },
    { projected: references, users: [thin], receiptAnnotations: annotations, expectedAnnotations: annotations },
  ]) {
    let receiptReads = 0;
    const { desktopTaskHistory } = fixture({
      run: null,
      history: [{ id: identity.turnId, active: true, terminalRevision: 1,
        messages: [...users, { ...final, responseAnnotationReferences: projected }] }],
      latestMessage: () => summary,
      committedAnswer: () => assert.fail("The current projection needs no missing citation data"),
      receipts: { forMessage: () => {
        receiptReads += 1;
        return receiptAnnotations ? { result: { responseAnnotations: receiptAnnotations } } : null;
      } },
    });
    const item = (await desktopTaskHistory({})).items.find(turn => turn.id === identity.turnId);
    const refs = item.messages.find(message => message.itemId === final.itemId).responseAnnotationReferences;
    assert.deepEqual(refs, projected);
    assert.deepEqual(item.messages.find(message => message.role === "user").responseAnnotations, expectedAnnotations);
    if (receiptAnnotations) assert.equal(receiptReads, 1);
  }
});


test("first history inserts missing addressed steer in original order", async () => {
  const identity = { provider: "codex", threadId: "thread-1", turnId: "first-final" };
  const text = "Result Цитата 1";
  const summary = { ...identity, text, terminalRevision: 1, updatedAt: "2026-07-30T11:00:00Z" };
  const user = (id) => ({ role: "user", itemId: id, clientUserMessageId: id,
    text: id, responseAnnotations: [{ text: id, annotation: id }] });
  const packets = ["root", "steer-earlier", "steer-later"].map(user);
  const references = [{ index: 1, position: { start: 7, end: text.length },
    target: { clientUserMessageId: "steer-earlier", explicitBatch: true, batchScoped: true } }];
  const final = { role: "agent", phase: "final", itemId: "native-final", text };
  const { desktopTaskHistory } = fixture({
    run: null,
    history: [{ id: identity.turnId, active: true, messages: [packets[0], packets[2], final] }],
    latestMessage: () => summary,
    committedAnswer: () => ({ ...summary, responseItemId: final.itemId, clientUserMessageId: "root",
      responseAnnotationReferences: references, userMessages: packets }),
  });
  const item = (await desktopTaskHistory({})).items.find(turn => turn.id === identity.turnId);
  const order = item.messages.filter(message => message.role === "user").map(message => message.clientUserMessageId);
  assert.deepEqual(order, ["root", "steer-earlier", "steer-later"]);
});

test("a citation reread refuses a superseded body until history publishes the replacement", async () => {
  const identity = { provider: "codex", threadId: "thread-1", turnId: "revised-final" };
  const text = "Answer Цитата 1";
  const summary = { ...identity, text, terminalRevision: 1, updatedAt: "2026-07-30T11:00:00Z" };
  let revision = 1;
  let reads = 0;
  const retained = { id: identity.turnId, completed: true, terminalRevision: 1, answer: text,
    messages: [{ role: "agent", itemId: `${identity.turnId}:agent:final`, phase: "final", text }] };
  const { desktopTaskHistory, state } = fixture({
    run: null, history: [retained], latestMessage: () => summary,
    supersededAnswer: key => revision > key.revision,
    readCommittedCitation: async key => {
      assert.deepEqual(key, { ...identity, revision: 1 });
      reads++;
      revision = 2;
      return undefined;
    },
  });
  await assert.rejects(desktopTaskHistory({}), { code: "ERR_HISTORY_TERMINAL_REVISION_CHANGED" });
  assert.equal(reads, 1);
  const replacement = "Replacement answer";
  state.history = [{ ...retained, terminalRevision: 2, answer: replacement,
    messages: [{ ...retained.messages[0], text: replacement, responseAnnotationReferences: [] }] }];
  const { items } = await desktopTaskHistory({});
  assert.equal(items[0].terminalRevision, 2);
  assert.equal(items[0].messages[0].text, replacement);
  assert.equal(reads, 1);
});

test("only exact retired local custody marks saved history, until a native terminal exists", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-interrupted-history-"));
  const binding = { provider: "codex", threadId: "thread-1", streamId: "stream-1", projectRoot: dataDir };
  const time = "2026-12-20T12:00:00Z";
  const evidence = { ...binding, runId: "old-run", turnId: "retained", commandId: "local-command",
    startedAt: time, requestedAt: time, acceptedAt: time };
  const proof = { kind: "previous-hub-local-execution", source: "canonical-runtime-snapshot",
    restoredAt: "2026-12-20T12:01:00Z" };
  const turns = [
    { id: "retained", client: evidence.commandId },
    { id: "unknown", client: "unproven-command" },
    { id: "different-command", client: "unexpected" },
    { id: "another-stream", client: evidence.commandId },
    { id: "unaccepted", client: evidence.commandId },
    { id: "ambiguous", client: evidence.commandId },
  ].map(({ id, client }) => ({ id, active: true, completed: false, status: "inProgress", startedAt: time,
    messages: [{ itemId: id + "-prompt", role: "user", clientUserMessageId: client, text: "First request" },
      { itemId: id + "-commentary", role: "agent", phase: "commentary", text: "Saved commentary" },
      { itemId: id + "-partial", role: "agent", phase: "partial_answer", text: "Saved partial" }] }));
  try {
    const store = new ProviderRunTerminalStore({ dataDir });
    for (const [runId, turnId, extra] of [
      ["old-run", "retained", {}],
      ["foreign-command", "different-command", {}],
      ["foreign-stream", "another-stream", { streamId: "foreign-stream" }],
      ["before-accept", "unaccepted", { acceptedAt: null }],
      ["ambiguous-one", "ambiguous", {}],
      ["ambiguous-two", "ambiguous", {}],
    ]) await store.recordLocalExecutionRetirement({ identity: { ...evidence, runId, turnId, ...extra }, proof });
    const read = candidates => readHistoryLocalInterruptions(dataDir, candidates);
    const { desktopTaskHistory, calls, state } = fixture({ entries: [binding], history: turns,
      run: null, readLocalInterruptions: read });
    const get = () => desktopTaskHistory({ ...binding, coldHistory: true, focusTurnId: "retained", includeActive: false });
    let page = await get();
    assert.deepEqual(page.items.filter(item => item.localExecutionInterrupted).map(item => item.id), ["retained"]);
    assert.equal(page.focusedItem.status, "unknown");
    assert.equal(page.focusedItem.active, false);
    assert.equal(page.focusedItem.completed, false);
    assert.equal(page.focusedItem.terminalRevision, null);
    assert.deepEqual(page.focusedItem.messages.map(({ itemId }) => itemId), turns[0].messages.map(({ itemId }) => itemId));
    assert.equal(calls.refreshes, 0);
    assert.equal(store.get(evidence), null);
    state.run = { ...binding, turnId: "new-turn", status: "running" };
    assert.equal((await get()).focusedItem.localExecutionInterrupted, true, "new run in the same Thread does not shadow retained history");
    state.run.turnId = "retained";
    assert.equal((await get()).focusedItem.localExecutionInterrupted, undefined, "a live exact run wins even when the caller excludes its overlay");
    state.run = null;
    const native = new ProviderTurnTerminalStore({ dataDir });
    await native.commit({ ...evidence, status: "completed", finalAnswer: "Actual final", payload: {} });
    const pending = (await get()).focusedItem;
    assert.equal(pending.localExecutionInterrupted, undefined);
    assert.equal(pending.terminalProjectionPending, true);
    assert.equal(pending.status, "unknown");
    assert.equal(pending.active, false);
    assert.equal(pending.completed, false);
    assert.equal(pending.terminalRevision, null);
    assert.equal(pending.answer, "");
    assert.deepEqual(pending.messages.map(({ itemId, phase }) => [itemId, phase]), [
      ["retained-prompt", undefined], ["retained-commentary", "commentary"], ["retained-partial", "partial_answer"],
    ]);
    Object.assign(turns[0], { active: false, completed: true, status: "completed", terminalRevision: 1 });
    turns[0].messages.push({ itemId: "actual-final-id", role: "agent", phase: "final", text: "Actual final" });
    page = await get();
    assert.equal(page.focusedItem.terminalRevision, 1);
    assert.equal(page.focusedItem.messages.at(-1).itemId, "actual-final-id");
    assert.equal(page.focusedItem.localExecutionInterrupted, undefined);
    assert.equal(page.focusedItem.terminalProjectionPending, undefined);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("tool summaries omit parameters and exact detail returns only the addressed call", async () => {
  const calls = [
    { id: "first-tool", type: "tool", label: "Инструмент завершён", detail: "exec_command", toolName: "exec_command",
      status: "completed" },
    { id: "other-tool", type: "tool", label: "Ошибка", detail: "shell", toolName: "shell",
      status: "failed" },
    { id: "message-search", type: "tool", detail: "mcp__agent_hub__hub_messages_search", status: "completed" },
  ];
  const turn = { id: "tools-turn", completed: true, terminalRevision: 1, activities: calls, messages: [] };
  const detailReads = [];
  const { desktopTaskHistory, state } = fixture({ run: null, history: [turn], fit: fitTaskHistoryPayload,
    readTurn: async () => turn, refresh: async (source, { tracePage }) => {
      detailReads.push([source.threadId, tracePage.turnId, tracePage.activityId]);
      return { ...tracePage, activityDetail: {
        toolCommand: tracePage.activityId === "first-tool" ? "git status --short" : "api_key=SYNTHETIC_PRIVATE value",
        ...(tracePage.activityId === "first-tool" ? {
          execInput: 'const auth = "eyJSYNTHETIC_CONTEXT.signature"; await tools.exec_command({ cmd: "git status --short" });',
        } : {
          execInput: 'tools.example({ "context_token": `SYNTHETIC_PRIVATE`, "apiKey": "SYNTHETIC_PRIVATE" });',
        }),
      } };
    } });
  state.entries = [{ ...state.entries[0], streamId: "tools-stream" }];
  const identity = { provider: "codex", threadId: "thread-1", streamId: "tools-stream" };
  const request = { turnId: turn.id, scope: "turn", offset: 0, summaryOnly: true };
  const read = activityPage => desktopTaskHistory({ ...identity, activityPage }).then(result => result.activityPage);
  const list = await read(request);
  assert.deepEqual(list.entries.map(entry => entry.action), ["command", "command", "searchMessages"]);
  assert.doesNotMatch(JSON.stringify(list), /git status|SYNTHETIC_PRIVATE|execInput/);
  assert.deepEqual(detailReads, []);
  const first = await read({ ...request, activityId: "first-tool" });
  assert.equal(first.entries.length, 1);
  assert.equal(first.entries[0].parameters, "git status --short");
  assert.match(first.entries[0].execInput, /tools\.exec_command/);
  assert.doesNotMatch(first.entries[0].execInput, /SYNTHETIC_CONTEXT|signature/);
  const other = await read({ ...request, activityId: "other-tool" });
  assert.equal(other.entries[0].status, "failed");
  assert.match(other.entries[0].execInput, /tools\.example/);
  assert.doesNotMatch(JSON.stringify(other), /SYNTHETIC_PRIVATE|git status/);
  await assert.rejects(() => read({ ...request, activityId: "missing-tool" }), /недоступен/u);
  assert.deepEqual(detailReads, [["thread-1", turn.id, "first-tool"], ["thread-1", turn.id, "other-tool"]]);
});

test("saved exec code does not turn a tool name into a command or parameter", async () => {
  const calls = [
    { type: "response_item", payload: {
      id: "shell", type: "custom_tool_call", name: "exec", input: 'await tools.shell_command(load("args"));',
    } },
    { type: "response_item", payload: {
      id: "patch", type: "custom_tool_call", name: "exec", input: 'await tools.apply_patch(load("args"));',
    } },
    { type: "response_item", payload: {
      id: "known", type: "custom_tool_call", name: "exec", input: 'await tools.shell_command({ cmd: "git status --short" });',
    } },
    { type: "response_item", payload: {
      id: "search", type: "custom_tool_call", name: "exec",
      input: 'await tools.mcp__agent_hub__hub_messages_search({ mode: "phrase" });',
    } },
  ];
  const activities = calls.map(call => codexTraceEntry(call).activities[0]);
  activities.push({ id: "legacy", type: "command", detail: "git diff\nFinished", status: "completed" });
  const turn = { id: "exec-code-turn", completed: true, terminalRevision: 1, activities, messages: [] };
  const { desktopTaskHistory, state } = fixture({ run: null, history: [turn], fit: fitTaskHistoryPayload,
    readTurn: async () => turn,
    refresh: async (_source, { tracePage }) => {
      const call = calls.find(record => tracePage.activityId === "item:" + record.payload.id);
      return { ...tracePage, activityDetail: codexTraceActivityDetails(call, tracePage.activityId) };
    } });
  state.entries = [{ ...state.entries[0], streamId: "tools-stream" }];
  const projection = await Promise.all(activities.map(async ({ id }) => {
    const { activityPage } = await desktopTaskHistory({
      provider: "codex", threadId: "thread-1", streamId: "tools-stream",
      activityPage: { turnId: turn.id, scope: "turn", offset: 0, summaryOnly: true, activityId: id },
    });
    const [entry] = activityPage.entries;
    return { id: entry.id, toolName: entry.toolName, parameters: entry.parameters, execInput: entry.execInput };
  }));
  assert.deepEqual(projection.map(({ id, parameters }) => [id, parameters]), [
    ["item:shell", ""], ["item:patch", ""], ["item:known", "git status --short"],
    ["item:search", "mode = phrase"], ["legacy", "git diff"],
  ]);
  assert.deepEqual(projection.slice(0, 2).map(entry => entry.toolName), ["shell_command", "apply_patch"]);
  assert.deepEqual(projection.map(entry => entry.execInput), [...calls.map(call => call.payload.input), undefined]);
});

test("ordinary trace presentation does not publish private worker fields", async () => {
  const request = { turnId: "turn-projection", offset: 0 };
  const page = { turnId: request.turnId, groups: [], nextOffset: null,
    activityDetail: { toolCommand: "SYNTHETIC_PROJECTION_MARKER" } };
  let received;
  const { desktopTaskHistory } = fixture({ refresh: async (_source, options) => {
    received = options.tracePage;
    return page;
  } });
  const result = await desktopTaskHistory({ provider: "codex", threadId: "thread-1", tracePage: { ...request, activityId: "item:private" } });
  assert.equal(Object.hasOwn(result.tracePage, "activityDetail"), false,
    "ordinary trace responses must filter private worker fields");
  assert.deepEqual(received, request, "ordinary trace requests must omit worker-only fields");
});

test("an addressed failed tool returns its saved error instead of its generic completion label", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-failed-tool-detail-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const rollout = path.join(directory, "rollout.jsonl");
  const turnId = "turn-tool-failure";
  const item = { type: "mcpToolCall", id: "mcp-call", server: "agent_hub", tool: "hub_task_get",
    arguments: { task_id: "missing-task" }, status: "failed", error: { message: "Synthetic task was not found" } };
  const unsafe = { ...item, id: "unsafe-call", error: { message: "Authorization: Basic SYNTHETIC_PRIVATE" } };
  const withoutError = { ...item, id: "no-error-call", error: {} };
  const items = [item, unsafe, withoutError];
  const rows = [
    { type: "session_meta", payload: { id: "thread-1" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    ...items.map(item => ({ type: "event_msg", payload: { type: "item_completed", turn_id: turnId, item } })),
  ];
  await writeFile(rollout, rows.map(row => JSON.stringify(row) + "\n").join(""));
  const activities = items.map(item => codexItemActivity(item, true));
  const turn = { id: turnId, completed: true, terminalRevision: 1, activities, messages: [] };
  const { desktopTaskHistory, state } = fixture({ run: null, history: [turn], readTurn: async () => turn,
    refresh: (owner, { tracePage }) => readCodexTracePage(rollout, { ...tracePage, expectedSessionId: owner.threadId }) });
  state.entries = [{ ...state.entries[0], streamId: "failure-probe-stream" }];
  const open = activityId => desktopTaskHistory({
    provider: "codex", threadId: "thread-1", streamId: "failure-probe-stream",
    activityPage: { turnId, scope: "turn", offset: 0, summaryOnly: true, activityId },
  }).then(({ activityPage }) => activityPage.entries[0]);
  const detail = await open("item:mcp-call");
  assert.equal(detail.status, "failed");
  assert.equal(detail.failure, "Synthetic task was not found");
  for (const id of ["item:unsafe-call", "item:no-error-call"]) {
    const row = await open(id);
    assert.equal(row.status, "failed");
    assert.equal(row.failure, undefined);
    assert.doesNotMatch(JSON.stringify(row), /SYNTHETIC_PRIVATE/u);
  }
});
