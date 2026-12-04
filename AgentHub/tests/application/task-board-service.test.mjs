import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BugReportTaskCapture } from "../../src/application/bug-report-task-capture.mjs";
import { createTaskBoardMutationOwner } from "../../src/application/sqlite-mutation-owner.mjs";
import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { recoverTaskBoardStartup } from "../../src/composition/infrastructure-composition.mjs";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";

async function fixture(t, classify) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-task-service-"));
  const store = new TaskBoardStore({ databaseFile: path.join(directory, "journal.sqlite") });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const workspaces = [
    { id: "agent-hub", name: "Agent Hub", systemKey: null, streams: [] },
    { id: "other", name: "Other", systemKey: "experiments", streams: [] },
  ];
  const workspaceCatalog = {
    hierarchy: () => workspaces,
    workspace: (id) => workspaces.find((item) => item.id === id) ?? null,
    stream: () => null,
  };
  return new TaskBoardService({ store, workspaceCatalog, classify, autoPlaceConfidence: 0.82 });
}

test("snapshot revision reads owner revisions without building hierarchy or board", () => {
  let hierarchyCalls = 0;
  const legacyAdoptions = [];
  const store = {
    revision: 7,
    create: () => null,
    task: () => null,
    list: () => { throw new Error("board snapshot must not be built"); },
    move: () => null,
    markStarted: () => null,
    orderedColumnIds: () => { throw new Error("board layout must not be built"); },
    moveColumn: () => null,
    reassignWorkspace: () => 0,
    notesComment: () => { throw new Error("board layout must not be built"); },
    setNotesComment: () => "",
    claim: () => null,
    claimedTaskForTurn: () => null,
    recordTaskTurn: () => null,
    releaseTasks: () => [],
    completeRelease: () => null,
    adoptLegacyGitReference: (payload) => {
      legacyAdoptions.push(payload);
      return { id: payload.taskId, workspaceId: "workspace-1", status: "open", bucket: "workspace" };
    },
  };
  const service = new TaskBoardService({
    store,
    workspaceCatalog: {
      revision: 11,
      hierarchy: () => {
        hierarchyCalls += 1;
        return [];
      },
    },
  });

  assert.equal(service.snapshotRevision, "7:11");
  assert.equal(hierarchyCalls, 0);
  assert.equal(service.adoptLegacyGitReference({ taskId: "legacy-1", evidenceTurnId: "turn-1" }).id, "legacy-1");
  assert.deepEqual(legacyAdoptions, [{ taskId: "legacy-1", evidenceTurnId: "turn-1" }]);
});

test("Spark correction and confident Workspace suggestion place a Task automatically", async (t) => {
  const service = await fixture(t, async () => ({
    title: "Исправить дашборд",
    description: "Нужно исправить дашборд Agent Hub.",
    correctedText: "Исправить дашборд Agent Hub",
    category: "task",
    workspaceId: "agent-hub",
    confidence: 0.94,
    reason: "Упомянут Agent Hub",
  }));
  const created = await service.create({ text: "исправить дашборд агент хаб", source: "telegram" });
  await service.waitForTriage();
  const task = service.task(created.id);
  assert.equal(task.correctedText, "Исправить дашборд Agent Hub");
  assert.equal(task.title, "Исправить дашборд Agent Hub");
  assert.equal(task.description, "");
  assert.equal(task.bucket, "workspace");
  assert.equal(task.workspaceId, "agent-hub");
});

test("uncertain Spark suggestion leaves a Task in the backlog", async (t) => {
  const service = await fixture(t, async () => ({
    title: "Что-то проверить",
    description: "",
    correctedText: "Что-то проверить",
    category: "unknown",
    workspaceId: null,
    confidence: 0.31,
    reason: "Не хватает контекста",
  }));
  const created = await service.create({ text: "чтото проверить", source: "telegram" });
  await service.waitForTriage();
  const task = service.task(created.id);
  assert.equal(task.bucket, "backlog");
  assert.equal(task.taskNumber, "");
  assert.equal(task.triageStatus, "completed");
});

test("Workspace move numbers an existing card and preserves its content and workflow", async (t) => {
  const service = await fixture(t);
  const workspace = service.workspaceCatalog.workspace("agent-hub");
  const legacy = await service.create({ text: "Existing Task\n\nOriginal description", workspaceId: workspace.id });
  assert.equal(legacy.taskNumber, "");
  workspace.settings = { taskPrefix: "HUB" };
  const existing = await service.create({ text: "Numbered Task", workspaceId: workspace.id });
  const moved = await service.move({
    id: legacy.id, bucket: "workspace", workspaceId: workspace.id, beforeId: existing.id,
  });
  assert.equal(moved.taskNumber, "HUB-2");
  for (const field of ["rawText", "title", "description", "workflowStatus", "status", "workspaceId", "streamId"]) {
    assert.equal(moved[field], legacy[field], field);
  }
  assert.ok(moved.boardOrder < service.task(existing.id).boardOrder);

  const backlog = await service.create({ text: "Backlog Task" });
  assert.equal(backlog.taskNumber, "");
  const placement = { id: backlog.id, bucket: "workspace", workspaceId: workspace.id };
  assert.equal((await service.move(placement)).taskNumber, "HUB-3");
  assert.equal((await service.move(placement)).taskNumber, "HUB-3");
  assert.equal(service.task(existing.id).taskNumber, "HUB-1");
  assert.equal((await service.create({ text: "Next Task", workspaceId: workspace.id })).taskNumber, "HUB-4");
});

test("Telegram bundle rules are passed to Spark outside the Task text", async (t) => {
  let classifierInput;
  const service = await fixture(t, async (input) => {
    classifierInput = input;
    return {
      title: "Исправить дату документа",
      description: "Пересланный контекст и уточнение пользователя.",
      correctedText: input.text,
      category: "task",
      workspaceId: null,
      confidence: 0.4,
      reason: "Workspace не определён",
    };
  });
  const text = "--- Сообщение 1 · Переслано · Клиент ---\nИсправить дату документа";
  await service.create({ text, source: "telegram", sourceDetails: { bundleId: "bundle-1" } });
  await service.waitForTriage();
  assert.equal(classifierInput.text, text);
  assert.equal(classifierInput.inputKind, "telegram-forward-bundle");
  assert.doesNotMatch(classifierInput.text, /Ниже пакет сообщений/u);
});

test("a following forward retriages the preceding Telegram Task instead of creating another", async (t) => {
  const classifierInputs = [];
  const service = await fixture(t, async (input) => {
    classifierInputs.push(input.text);
    return {
      title: input.text.includes("Переслано") ? "КЭМЗ: изменить механизм отчёта" : "КЭМЗ",
      description: "",
      correctedText: input.text,
      category: "task",
      workspaceId: null,
      confidence: 0.4,
      reason: "Workspace не определён",
    };
  });
  const task = await service.create({
    text: "КЭМЗ",
    source: "telegram",
    sourceDetails: { updateId: 798, chatId: 42, userId: 42, messageId: 18 },
  });
  await service.waitForTriage();
  const mergedText = "--- Сообщение 1 · Вы ---\nКЭМЗ\n\n--- Сообщение 2 · Переслано · Иван ---\nКонтекст";
  const merged = await service.mergeSourceMessage({
    source: "telegram",
    chatId: 42,
    userId: 42,
    messageId: 18,
    text: mergedText,
    sourceDetails: { bundleId: "bundle-1", chatId: 42, userId: 42 },
  });
  assert.equal(merged.id, task.id);
  await service.waitForTriage();
  assert.equal(service.task(task.id).title, "КЭМЗ: изменить механизм отчёта");
  assert.deepEqual(classifierInputs, ["КЭМЗ", mergedText]);
  assert.equal(service.snapshot().length, 1);
});

test("a Telegram text reply retriages the same Task with the clarification", async (t) => {
  const classifierInputs = [];
  const service = await fixture(t, async (input) => {
    classifierInputs.push(input.text);
    return {
      title: input.text.includes("надо сдать") ? "Экзамены: надо сдать" : "Экзамены",
      description: "",
      correctedText: input.text,
      category: "task",
      workspaceId: null,
      confidence: 0.4,
      reason: "Workspace не определён",
    };
  });
  const task = await service.create({
    text: "ЭКЗАМЕНЫ",
    source: "telegram",
    sourceDetails: { chatId: 42, userId: 42, messageId: 2 },
  });
  await service.waitForTriage();
  const clarified = await service.appendSourceMessage({
    source: "telegram",
    chatId: 42,
    userId: 42,
    messageId: 2,
    text: "надо сдать..",
    sourceDetails: { chatId: 42, userId: 42, messageId: 3, replyToMessageId: 2 },
  });
  await service.waitForTriage();

  assert.equal(clarified.id, task.id);
  assert.equal(service.task(task.id).title, "Экзамены: надо сдать");
  assert.equal(classifierInputs.length, 2);
  assert.match(classifierInputs[1], /ЭКЗАМЕНЫ[\s\S]*надо сдать/u);
  assert.equal(service.snapshot().length, 1);
});

test("a DashBot result for the old text leaves a newer clarification pending", { timeout: 3_000 }, async (t) => {
  const firstStarted = Promise.withResolvers();
  const allowFirst = Promise.withResolvers();
  const secondStarted = Promise.withResolvers();
  const allowSecond = Promise.withResolvers();
  const calls = [];
  const service = await fixture(t, async ({ text }) => {
    calls.push(text);
    if (calls.length === 1) {
      firstStarted.resolve();
      await allowFirst.promise;
      return { title: "Устаревший результат", correctedText: "Старый текст", category: "task" };
    }
    secondStarted.resolve();
    await allowSecond.promise;
    return { title: "Актуальный результат", correctedText: text, category: "task" };
  });
  try {
    const task = await service.create({ text: "Старый текст", source: "telegram",
      sourceDetails: { chatId: 42, userId: 42, messageId: 1 } });
    await firstStarted.promise;
    await service.appendSourceMessage({ source: "telegram", chatId: 42, userId: 42, messageId: 1, text: "Новое уточнение" });
    allowFirst.resolve();
    await secondStarted.promise;
    assert.match(calls[1], /Новое уточнение/u);
    assert.notEqual(service.task(task.id).title, "Устаревший результат");
    allowSecond.resolve();
    await service.waitForTriage();
    assert.equal(service.task(task.id).title, "Актуальный результат");
    assert.equal(calls.length, 2);
  } finally {
    allowFirst.resolve();
    allowSecond.resolve();
    await service.waitForTriage();
  }
});

test("disabled Spark leaves new Tasks idle and clears recovered triage", async () => {
  let disabled = 0;
  const created = [];
  const service = new TaskBoardService({
    store: {
      create: (value) => {
        created.push(value);
        return { id: "task-disabled", triageStatus: value.triageStatus };
      },
      task: () => null,
      list: () => [],
      move: () => null,
      markStarted: () => null,
      orderedColumnIds: (ids) => [...ids, "notes"],
      moveColumn: () => null,
      reassignWorkspace: () => 0,
      notesComment: () => "",
      setNotesComment: () => "",
      claim: () => null,
      claimedTaskForTurn: () => null,
      recordTaskTurn: () => null,
      releaseTasks: () => [],
      completeRelease: () => null,
      adoptLegacyGitReference: () => null,
      disablePendingTriage: () => { disabled += 1; return 1; },
    },
    workspaceCatalog: { hierarchy: () => [] },
    autoPlaceConfidence: 0,
  });
  const task = service.create({ text: "Без классификации" });
  const recovery = await service.recoverPendingTriage();
  assert.equal(task.triageStatus, "disabled");
  assert.equal(created[0].triageStatus, "disabled");
  assert.equal(service.autoPlaceConfidence, 0);
  assert.equal(disabled, 1);
  assert.deepEqual(recovery, { mode: "disabled", disabled: 1, scheduled: 0 });
});

test("startup awaits branded pending-triage recovery and fails closed on queued persistence rejection", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-triage-recovery-"));
  const successStore = new TaskBoardStore({ databaseFile: path.join(directory, "success.sqlite") });
  const rejectedStore = new TaskBoardStore({ databaseFile: path.join(directory, "rejected.sqlite") });
  t.after(async () => {
    successStore.close();
    rejectedStore.close();
    await rm(directory, { recursive: true, force: true });
  });
  successStore.create({ text: "pending success" });
  rejectedStore.create({ text: "pending rejected" });
  const workspaceCatalog = { hierarchy: () => [] };
  const successService = new TaskBoardService({
    store: createTaskBoardMutationOwner(successStore), workspaceCatalog,
  });
  const success = await recoverTaskBoardStartup(successService);
  assert.deepEqual(success, { mode: "disabled", disabled: 1, scheduled: 0 });
  assert.equal(successStore.pendingTriage().length, 0);

  rejectedStore.runMutation = async () => { throw new Error("queued persistence unavailable"); };
  const rejectedService = new TaskBoardService({
    store: createTaskBoardMutationOwner(rejectedStore), workspaceCatalog,
  });
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  let startupContinued = false;
  try {
    await assert.rejects((async () => {
      await recoverTaskBoardStartup(rejectedService);
      startupContinued = true;
    })(), (error) => {
      assert.equal(error.message, "Task triage startup recovery failed");
      assert.equal(error.cause?.message, "queued persistence unavailable");
      return true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(startupContinued, false);
    assert.deepEqual(unhandled, []);
    assert.equal(rejectedStore.pendingTriage().length, 1);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("manual dashboard creation never starts Spark triage", async (t) => {
  let classifyCalls = 0;
  const service = await fixture(t, async () => { classifyCalls += 1; return {}; });
  const task = await service.create({ text: "Создано вручную", source: "hub" });
  await service.waitForTriage();
  assert.equal(task.triageStatus, "disabled");
  assert.equal(classifyCalls, 0);
});

test("Dashboard snapshot exposes attachment descriptors without local paths", async (t) => {
  const service = await fixture(t);
  await service.create({
    text: "Проверить скриншот",
    source: "hub",
    sourceDetails: { attachments: ["D:/runtime/attachments/screenshot.jpg"] },
  });
  const [task] = service.snapshot();
  assert.deepEqual(task.attachments, [{
    id: "screenshot.jpg",
    name: "screenshot.jpg",
    type: "image/jpeg",
    isImage: true,
  }]);
  assert.equal(Object.hasOwn(task.sourceDetails, "attachments"), false);
  assert.doesNotMatch(JSON.stringify(task), /D:\/runtime/u);
});

test("personal bug report capture bypasses Spark and resolves Agent HUB by name", async (t) => {
  let classifyCalls = 0;
  const service = await fixture(t, async () => { classifyCalls += 1; return {}; });
  const task = await new BugReportTaskCapture({
    taskBoard: service,
    workspaceName: "Agent HUB",
  }).capture({
    id: "12345678-1234-4234-8234-123456789abc",
    folder: "AgentHub/Bugs/bug-12345678-1234-4234-8234-123456789abc",
    screenshots: 1,
  }, { text: "Не открывается карточка" });
  await service.waitForTriage();

  assert.equal(task.bucket, "workspace");
  assert.equal(task.workspaceId, "agent-hub");
  assert.equal(task.triageStatus, "disabled");
  assert.equal(classifyCalls, 0);
});

test("dashboard updates a Task title and description", async (t) => {
  const service = await fixture(t);
  const task = await service.create({ text: "Черновик", source: "hub" });
  const updated = await service.update({
    id: task.id,
    title: "Готовый заголовок",
    description: "Подробное описание",
  });
  assert.equal(updated.title, "Готовый заголовок");
  assert.equal(updated.description, "Подробное описание");
});

test("dashboard keeps Other last while the remaining columns stay movable", async (t) => {
  const service = await fixture(t);
  assert.deepEqual(service.layout().columnOrder, ["workspace:agent-hub", "notes", "workspace:other"]);
  assert.deepEqual(service.workspaces().map((workspace) => workspace.name), ["Agent Hub", "Other"]);
  await service.moveColumn({ columnId: "notes", beforeColumnId: "workspace:agent-hub" });
  assert.deepEqual(service.layout().columnOrder, ["notes", "workspace:agent-hub", "workspace:other"]);
  await service.moveColumn({ columnId: "workspace:agent-hub" });
  assert.deepEqual(service.layout().columnOrder, ["notes", "workspace:agent-hub", "workspace:other"]);
  service.workspaceCatalog.hierarchy().push({ id: "new", name: "New", systemKey: null, streams: [] });
  assert.deepEqual(
    service.layout().columnOrder,
    ["notes", "workspace:agent-hub", "workspace:new", "workspace:other"],
  );
  assert.throws(
    () => service.moveColumn({ columnId: "workspace:other", beforeColumnId: "workspace:agent-hub" }),
    /всегда остаётся последним/u,
  );
});
