import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  BugReportTaskCapture,
  bugReportTaskText,
} from "../../src/application/bug-report-task-capture.mjs";
import { createTaskBoardMutationOwner } from "../../src/application/sqlite-mutation-owner.mjs";
import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { openBoard } from "../public/dashboard-task-drop.fixture.mjs";

function fixture(workspaces = [{ id: "agent-hub", name: "Agent HUB" }]) {
  const calls = [];
  const taskBoard = {
    create: (payload) => {
      calls.push(["create", payload]);
      return { id: "task-1", bucket: "backlog", ...payload };
    },
    workspaces: () => workspaces,
  };
  return { calls, taskBoard };
}

test("personal bug report capture places a Task into Agent HUB by name without Telegram triage", async () => {
  const { calls, taskBoard } = fixture([{ id: "agent-hub", name: "  agent   hub " }]);
  const capture = new BugReportTaskCapture({ taskBoard, workspaceName: "Agent HUB" });
  const result = await capture.capture({
    id: "12345678-1234-4234-8234-123456789abc",
    folder: "AgentHub/Bugs/bug-12345678-1234-4234-8234-123456789abc",
    screenshots: 2,
  }, { text: "Не открывается карточка" });

  assert.equal(result.workspaceId, "agent-hub");
  assert.equal(result.bucket, "workspace");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "create");
  assert.equal(calls[0][1].source, "bug-report");
  assert.equal(calls[0][1].sourceKey, "bug-report:12345678-1234-4234-8234-123456789abc");
  assert.match(calls[0][1].text, /^Не открывается карточка\n\nОтчёт: AgentHub\/Bugs\/bug-12345678/u);
  assert.deepEqual(calls[0][1].sourceDetails, {
    bugReportId: "12345678-1234-4234-8234-123456789abc",
    folder: "AgentHub/Bugs/bug-12345678-1234-4234-8234-123456789abc",
    reportFile: "AgentHub/Bugs/bug-12345678-1234-4234-8234-123456789abc/report.md",
    screenshots: 2,
  });
});

test("missing configured Workspace leaves a fresh bug report in Backlog", async () => {
  const { calls, taskBoard } = fixture([{ id: "other", name: "Other" }]);
  const result = await new BugReportTaskCapture({ taskBoard, workspaceName: "Agent HUB" }).capture({
    id: "12345678-1234-4234-8234-123456789abc",
    folder: "AgentHub/Bugs/bug-12345678-1234-4234-8234-123456789abc",
  }, { text: "Проверить fallback" });

  assert.equal(result.bucket, "backlog");
  assert.equal(calls.length, 1);
});

test("bug report capture is disabled when no personal Workspace name is configured", async () => {
  const capture = new BugReportTaskCapture({ workspaceName: "" });
  assert.equal(await capture.capture({ id: "id", folder: "folder" }, { text: "Не создавать" }), null);
});

test("bug report Task text preserves long descriptions and their report path", () => {
  const text = bugReportTaskText({
    id: "12345678-1234-4234-8234-123456789abc",
    folder: "AgentHub/Bugs/bug-12345678-1234-4234-8234-123456789abc",
    text: "а".repeat(20_000),
  });
  assert.equal(text, `${"а".repeat(20_000)}\n\nОтчёт: AgentHub/Bugs/bug-12345678-1234-4234-8234-123456789abc/report.md`);
});

test("first personal bug report scan imports existing reports before recording its baseline", async () => {
  const { calls, taskBoard } = fixture([{ id: "agent-hub", name: "Agent HUB" }]);
  const saved = [];
  const capture = new BugReportTaskCapture({
    taskBoard,
    workspaceName: "Agent HUB",
    reports: {
      addedSince: async (revision) => {
        assert.equal(revision, "");
        return {
          head: "a".repeat(40),
          baseline: true,
          reports: [{
            id: "12345678-1234-4234-8234-123456789abc",
            folder: "AgentHub/Bugs/bug-12345678-1234-4234-8234-123456789abc",
            text: "Уже был в Git",
            screenshots: 0,
          }],
        };
      },
    },
    cursorStore: {
      load: async () => "",
      save: async (revision) => saved.push(revision),
    },
  });

  assert.deepEqual(await capture.scan(), {
    captured: 1, baseline: true, head: "a".repeat(40),
  });
  assert.deepEqual(saved, ["a".repeat(40)]);
  assert.equal(calls[0][1].sourceKey, "bug-report:12345678-1234-4234-8234-123456789abc");
  assert.match(calls[0][1].text, /^Уже был в Git/u);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].workspaceId, "agent-hub");
});

test("personal bug report scan captures reports added by a later Git pull", async () => {
  const { calls, taskBoard } = fixture([{ id: "agent-hub", name: "Agent HUB" }]);
  let cursor = "a".repeat(40);
  const capture = new BugReportTaskCapture({
    taskBoard,
    workspaceName: "Agent HUB",
    reports: {
      addedSince: async (revision) => {
        assert.equal(revision, "a".repeat(40));
        return {
          head: "b".repeat(40),
          baseline: false,
          reports: [{
            id: "12345678-1234-4234-8234-123456789abc",
            folder: "AgentHub/Bugs/bug-12345678-1234-4234-8234-123456789abc",
            text: "Пришло через pull",
            screenshots: 1,
          }],
        };
      },
    },
    cursorStore: {
      load: async () => cursor,
      save: async (revision) => { cursor = revision; },
    },
  });

  assert.deepEqual(await capture.scan(), {
    captured: 1, baseline: false, head: "b".repeat(40),
  });
  assert.equal(cursor, "b".repeat(40));
  assert.equal(calls[0][1].source, "bug-report");
  assert.match(calls[0][1].text, /^Пришло через pull/u);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].workspaceId, "agent-hub");
});

test("personal bug report starts at the top of both Task views and retries preserve manual placement", async (t) => {
  let classifyCalls = 0;
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-bug-report-order-"));
  const store = new TaskBoardStore({ databaseFile: path.join(directory, "journal.sqlite") });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const workspaces = [
    { id: "agent-hub", name: "Agent Hub", streams: [] },
    { id: "other", name: "Other", streams: [] },
  ];
  const service = new TaskBoardService({
    store: createTaskBoardMutationOwner(store),
    workspaceCatalog: {
      hierarchy: () => workspaces,
      workspace: (id) => workspaces.find((item) => item.id === id),
    },
    classify: async () => { classifyCalls += 1; return {}; },
  });
  const target = { bucket: "workspace", workspaceId: "agent-hub" };
  const first = await service.create({ ...target, text: "First existing Task" });
  const second = await service.create({ ...target, text: "Second existing Task" });
  await service.move({ ...target, id: first.id, beforeId: second.id });
  const capture = new BugReportTaskCapture({
    taskBoard: service,
    workspaceName: "Agent HUB",
  });
  const report = {
    id: "12345678-1234-4234-8234-123456789abc",
    folder: "AgentHub/Bugs/bug-12345678-1234-4234-8234-123456789abc",
    screenshots: 1,
  };
  const { api, document, window } = await openBoard();
  window.AgentHubActivityRailLayout.setTaskWorkspace = () => {};
  const orderIn = (container) => container.querySelectorAll("[data-board-task-id]")
    .map((card) => card.dataset.boardTaskId);
  const assertOrders = (expected) => {
    document.documentElement.dataset.view = "dashboard";
    api.setSnapshot({ tasks: service.snapshot({ compactPresentation: true }), workspaces: service.workspaces() });
    const column = document.querySelector('.task-board-column[data-board-destination="workspace:agent-hub"]');
    const dashboard = orderIn(column);
    document.documentElement.dataset.view = "chat";
    api.setSelectedContext({ workspaceId: "agent-hub", streamId: "current-stream" });
    api.syncVisibleProjection();
    const chat = orderIn(document.querySelector("[data-workspace-task-list]"));
    assert.deepEqual({ dashboard, chat }, { dashboard: expected, chat: expected });
  };
  assertOrders([first.id, second.id]);

  const task = await capture.capture(report, { text: "Не открывается карточка" });
  await service.waitForTriage();

  assert.equal(task.bucket, "workspace");
  assert.equal(task.workspaceId, "agent-hub");
  assert.equal(task.triageStatus, "disabled");
  assert.equal(classifyCalls, 0);
  assertOrders([task.id, first.id, second.id]);

  const reordered = await service.move({ ...target, id: task.id, beforeId: second.id });
  const [retry, sameRetry] = await Promise.all([capture.capture(report), capture.capture(report)]);
  assert.equal(retry.id, task.id);
  assert.equal(retry.revision, reordered.revision);
  assert.deepEqual(sameRetry, retry);
  assertOrders([first.id, task.id, second.id]);

  await service.move({ id: task.id, bucket: "workspace", workspaceId: "other" });
  const moved = await capture.capture(report);
  assert.equal(moved.id, task.id);
  assert.equal(moved.workspaceId, "other");
  assertOrders([first.id, second.id]);
});
