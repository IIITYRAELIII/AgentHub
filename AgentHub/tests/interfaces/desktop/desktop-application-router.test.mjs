import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { createServer, request } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createDesktopApplicationRouter } from "../../../src/interfaces/desktop/desktop-application-router.mjs";
import { createRuntimeHealth } from "../../../src/application/runtime-health.mjs";
import { deviceSessionMessage, TrustedDeviceStore } from "../../../src/infrastructure/persistence/trusted-device-store.mjs";
import { launchEmbeddedChromium } from "../../../src/infrastructure/process/embedded-chromium.mjs";
import { MiniAppServer } from "../../../src/interfaces/web/mini-app-server.mjs";
import { createLocalWebviewSession } from "../../../src/interfaces/web/local-webview-session.mjs";
import { CodexEmbeddedBrowser } from "../../../src/providers/codex/codex-embedded-browser.mjs";

function router(calls, { omit = [], overrides = {} } = {}) {
  const handler = async (params) => ({ params });
  const handlers = Object.fromEntries([
    "snapshot", "runtimeHealth", "retryStartup", "taskHistory", "rateLimitHistory", "usageHistory", "search", "workspaceMessageSearch", "markTaskRead",
    "openTask", "openTurn", "workspaceMessageOpen", "sendMessage", "taskDiff", "deferredInput",
    "statusDetails", "speakLastAnswer", "restartServer", "setAutostart", "refreshModelCatalog",
    "updateServerConfiguration", "readPreTurnInstructions", "updateGlobalPreTurnInstructions",
    "readRootAgents", "updateRootAgents", "compactContext", "openAttachment", "uploadAttachment", "browseDirectory", "submitBugReport", "reportDiagnostic",
    "trustedDevices", "createDevicePairing", "revokeDevice",
    "messagePinSet", "messagePinsClear",
    "renameWorkspace", "createWorkspaceFromStream", "mergeWorkspaces", "renameStream", "moveStream",
    "boardTaskCreate", "boardTaskIngest", "boardTaskUpdate", "boardTaskDiff", "boardTaskChecklist", "boardTaskChecklistLinkedAction", "boardTaskAttachmentAdd", "boardTaskStatus", "boardTaskMove", "boardTaskComplete", "boardTaskRemove",
    "boardTaskStart", "boardColumnMove", "boardColumnComment",
    "boardWorkspaceMove",
    "usageSync", "usageSyncStatus", "usageSyncNow", "usageSyncInvite", "usageSyncEnroll", "usageSyncDeviceLabel",
  ].map((name) => [name, handler]));
  Object.assign(handlers, overrides);
  for (const name of omit) delete handlers[name];
  return createDesktopApplicationRouter({
    handlers,
    commands: {
      dispatch: async (...args) => { calls.push(args); return { accepted: true }; },
      settingTarget: (params) => ({
        streamId: params.streamId,
        provider: params.provider,
        threadId: params.threadId,
      }),
    },
  });
}

test("Desktop application router requires the Task workflow status handler", () => {
  assert.throws(
    () => router([], { omit: ["boardTaskStatus"] }),
    /boardTaskStatus is required/u,
  );
});

test("Desktop startup needs no retired Spark handler and cannot dispatch the retired retry", async () => {
  const calls = [];
  const control = router(calls);
  const result = await control.handleDesktopControl({ action: "snapshot", params: {},
    context: { source: "desktop-control" } });
  assert.equal(result.params.maxResponseBytes, 3_500_000);
  await assert.rejects(control.handleDesktopControl({ action: "board-task-retry-triage",
    params: { id: "retained-task" }, context: { source: "desktop-control" } }),
  /Неизвестная desktop-команда/u);
  assert.deepEqual(calls, []);
});

test("explicit Task operation cancellation reaches its owner beside a blocked Test", async () => {
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const control = router([], { overrides: {
    boardTaskStatus: async () => { enter(); await held; return { stopped: true }; },
    boardTaskOperationCancel: async params => { release(); return { cancellation: { phase: "stopped", requestId: params.operationRequestId } }; },
  } });
  const pending = control.handleDesktopControl({ action: "board-task-status", params: { id: "exact-task", status: "testing" },
    context: { source: "desktop-control", commandId: "held-test" } });
  await entered;
  const result = await control.handleDesktopControl({ action: "board-task-operation-cancel",
    params: { id: "exact-task", operationRequestId: "held-test" },
    context: { source: "desktop-control", commandId: "explicit-cancel" } });
  assert.equal(result.cancellation.requestId, "held-test");
  assert.deepEqual(await pending, { stopped: true });
});

test("Desktop application router keeps attachment preparation local and outside command dispatch", async () => {
  const calls = [];
  const control = router(calls);
  const request = { action: "attachment-upload", params: { method: "GET", path: "/api/attachment-upload" } };
  const result = await control.handleDesktopControl({ ...request, context: { source: "desktop-control" } });
  assert.equal(result.params.path, request.params.path);
  assert.deepEqual(calls, []);
  await assert.rejects(control.handleDesktopControl({ ...request, context: { source: "trusted-device" } }), /локаль|local/iu);
});

test("Desktop application router forwards the exact startup generation for recovery", async () => {
  const control = router([]);
  const result = await control.handleDesktopControl({
    action: "retry-startup", params: { startedAtMs: 1234 },
    context: { source: "desktop-control", userId: "7" },
  });
  assert.equal(result.params.startedAtMs, 1234);
});

test("installer cutover and refusal wake can only reach their owner through Desktop IPC", async () => {
  const calls = [];
  const control = router([], { overrides: {
    claimInstallerWaitCutover: async ({ operationId }) => calls.push(["claim", operationId]),
    wakeRefusedInstallerWait: async ({ operationId }) => calls.push(["wake", operationId]),
  } });
  for (const action of ["installer-wait-cutover", "installer-wait-wake"]) {
    const params = { operationId: "original-installer" };
    for (const source of ["local-mini-app", "trusted-device", "telegram"]) {
      await assert.rejects(control.handleDesktopControl({ action, params, context: { source } }), /Desktop IPC/u);
    }
    await control.handleDesktopControl({ action, params, context: { source: "desktop-control" } });
  }
  assert.deepEqual(calls, [["claim", "original-installer"], ["wake", "original-installer"]]);
});

test("runtime health only returns the wait scope on an explicit authenticated Desktop IPC request", async () => {
  const control = router([], { overrides: {
    runtimeHealth: ({ includeInstallerWaitScope }) => includeInstallerWaitScope ? { localBranchWaitDataDir: "private" } : {},
  } });
  for (const source of ["local-mini-app", "local-vscode-webview", "trusted-device", "telegram", undefined]) {
    const reply = await control.handleDesktopControl({ action: "runtime-health",
      params: { includeInstallerWaitScope: true, source: "desktop-control" }, context: { source } });
    assert.deepEqual(reply, {});
  }
  const ipc = params => control.handleDesktopControl({ action: "runtime-health", params, context: { source: "desktop-control" } });
  assert.deepEqual(await ipc({}), {});
  assert.deepEqual(await ipc({ includeInstallerWaitScope: true }), { localBranchWaitDataDir: "private" });
});

test("manual lock inventory and Task actions require authenticated Desktop IPC", async () => {
  const calls = [];
  const control = router([], { overrides: {
    manualLockInventory: () => calls.push("list"),
    cancelDesktopPreparedStart: params => calls.push(params.launchRequestId),
    cancelDesktopDependencyWait: params => calls.push(params.operationId),
  } });
  for (const action of ["manual-lock-inventory", "manual-cancel-prepared-start", "manual-cancel-dependency-wait"]) {
    const params = { launchRequestId: "selected-start", operationId: "selected-dependency" };
    for (const source of ["local-mini-app", "trusted-device", "telegram"]) {
      await assert.rejects(control.handleDesktopControl({ action, params, context: { source } }), /Desktop IPC/u);
    }
    await control.handleDesktopControl({ action, params, context: { source: "desktop-control" } });
  }
  assert.deepEqual(calls, ["list", "selected-start", "selected-dependency"]);
});

test("online terminal recovery reaches its owner only through authenticated Desktop IPC", async () => {
  let runs = 0;
  const control = router([], { overrides: {
    reconcileTerminalCommands: async () => ({ reconciled: ++runs }),
  } });
  const request = { action: "reconcile-terminal-commands", params: {} };
  for (const source of ["local-mini-app", "local-vscode-webview", "trusted-device", "telegram", undefined]) {
    await assert.rejects(control.handleDesktopControl({ ...request, context: { source } }), /Desktop IPC/u);
  }
  assert.equal(runs, 0);
  assert.deepEqual(await control.handleDesktopControl({ ...request, context: { source: "desktop-control" } }),
    { reconciled: 1 });
});

test("Desktop model catalog refresh uses the local owner without changing Stream or Thread settings", async () => {
  const calls = [];
  const control = router(calls, { overrides: {
    refreshModelCatalog: async () => ({ refreshed: true, snapshot: { settings: { models: [] } } }),
  } });
  assert.equal((await control.handleDesktopControl({
    action: "refresh-model-catalog", params: {}, context: { source: "desktop-control" },
  })).refreshed, true);
  assert.deepEqual(calls, []);
  await assert.rejects(control.handleDesktopControl({
    action: "refresh-model-catalog", params: {}, context: { source: "trusted-device" },
  }), /доступна владельцу Agent Hub/u);
});

test("Desktop application router addresses mutations explicitly", async () => {
  const calls = [];
  const control = router(calls);
  await control.handleDesktopControl({
    action: "select-task",
    params: { streamId: "stream-1", provider: "codex", threadId: "thread-1" },
    context: { source: "desktop", userId: "7" },
  });
  assert.equal(calls[0][0], "task.select");
  assert.equal(calls[0][2].clientId, "desktop:7");
  assert.equal(calls[0][3].target.streamId, "stream-1");
});

test("Desktop application router delegates release commands without a second workflow", async () => {
  const actions = [];
  const control = router([], { overrides: {
    releaseOperationRun: async (params) => { actions.push(["run", params]); return { operationId: "operation-1" }; },
    releaseOperationGet: async (params) => { actions.push(["get", params]); return { operation: { state: "done" } }; },
    releaseOperationContinue: async (params) => { actions.push(["continue", params]); return { accepted: true }; },
  } });
  assert.equal((await control.handleDesktopControl({
    action: "release-operation-run",
    params: { requestId: "request-1" },
    context: { source: "desktop-control", commandId: "request-1" },
  })).operationId, "operation-1");
  assert.equal((await control.handleDesktopControl({
    action: "release-operation-get", params: { operationId: "operation-1" },
    context: { source: "desktop-control" },
  })).operation.state, "done");
  assert.equal((await control.handleDesktopControl({
    action: "release-operation-continue",
    params: { operationId: "operation-1" },
    context: { source: "desktop-control", commandId: "continue-1" },
  })).accepted, true);
  assert.deepEqual(actions.map(([action]) => action), ["run", "get", "continue"]);
});

test("Desktop application router exposes durable message pin mutations", async () => {
  const control = router([]);
  const pinned = await control.handleDesktopControl({
    action: "message-pin-set",
    params: { streamId: "stream-1", messageKey: "message:v1:answer", pinned: true },
    context: { source: "trusted-device", userId: "7" },
  });
  const cleared = await control.handleDesktopControl({
    action: "message-pins-clear",
    params: { streamId: "stream-1" },
    context: { source: "trusted-device", userId: "7" },
  });
  assert.equal(pinned.params.pinned, true);
  assert.equal(cleared.params.streamId, "stream-1");
});

test("Desktop application router creates a Workspace from an existing Stream", async () => {
  const calls = [];
  const control = router(calls);
  await control.handleDesktopControl({
    action: "create-workspace-from-stream",
    params: { streamId: "stream-1", name: "New Workspace" },
    context: { source: "desktop", userId: "7" },
  });
  assert.equal(calls[0][0], "workspace.create-from-stream");
  assert.equal(calls[0][1].streamId, "stream-1");
  assert.equal(calls[0][1].name, "New Workspace");
});

test("Desktop application router creates a Workspace before any provider Thread", async () => {
  const calls = [];
  const control = router(calls);
  await control.handleDesktopControl({
    action: "create-workspace",
    params: { name: "New Workspace", comment: "Описание" },
    context: { source: "desktop", userId: "7" },
  });
  assert.equal(calls[0][0], "workspace.create");
  assert.deepEqual(calls[0][1], {
    name: "New Workspace", comment: "Описание", maxResponseBytes: 3_500_000,
  });
});

test("Desktop application router dispatches Stream rotation to the exact Thread", async () => {
  const calls = [];
  const control = router(calls);
  await control.handleDesktopControl({
    action: "rotate-stream",
    params: { streamId: "stream-1", provider: "codex", threadId: "thread-1" },
    context: { source: "desktop", userId: "7" },
  });
  assert.equal(calls[0][0], "stream.rotate");
  assert.deepEqual(calls[0][3].target, {
    streamId: "stream-1", provider: "codex", projectRoot: null, threadId: "thread-1",
  });
});

test("Desktop application router creates a provider Thread inside an existing Stream", async () => {
  const calls = [];
  const control = router(calls);
  await control.handleDesktopControl({
    action: "new-task",
    params: { streamId: "stream-1", provider: "claude" },
    context: { source: "desktop", userId: "7" },
  });
  assert.equal(calls[0][0], "task.create");
  assert.deepEqual(calls[0][1], {
    streamId: "stream-1",
    provider: "claude",
    maxResponseBytes: 3_500_000,
  });
});

test("Desktop application router dispatches settings to the client task identity", async () => {
  const calls = [];
  const control = router(calls);
  await control.handleDesktopControl({
    action: "update-setting",
    params: {
      name: "reasoning",
      value: "high",
      streamId: "stream-client",
      provider: "claude",
      threadId: "thread-client",
    },
    context: { source: "vscode", userId: "7" },
  });
  assert.equal(calls[0][0], "settings.update");
  assert.equal(calls[0][2].clientId, "vscode:7");
  assert.deepEqual(calls[0][3].target, {
    streamId: "stream-client",
    provider: "claude",
    threadId: "thread-client",
  });
});

test("Desktop application router enforces Mini App history limits", async () => {
  const control = router([]);
  const result = await control.handleDesktopControl({
    action: "task-history",
    params: { limit: 99, maxAnswerChars: 999_999 },
    context: { source: "telegram-mini-app" },
  });
  assert.equal(result.params.limit, 10);
  assert.equal(result.params.maxAnswerChars, 75_000);
});

test("Desktop application router exposes root AGENTS read and serialized update", async () => {
  const control = router([]);
  assert.equal((await control.handleDesktopControl({
    action: "read-root-agents", params: { path: "C:/ignored" },
  })).params.path, "C:/ignored");
  assert.equal((await control.handleDesktopControl({
    action: "update-root-agents", params: { content: "# Rules" },
  })).params.content, "# Rules");
});

test("Desktop application router exposes the local directory picker", async () => {
  const control = router([]);
  const result = await control.handleDesktopControl({
    action: "browse-directory",
    params: { initialPath: "D:\\projects" },
    context: { source: "local-mini-app" },
  });
  assert.equal(result.params.initialPath, "D:\\projects");
});

test("Desktop application router exposes pre-turn instructions read and Global update", async () => {
  const control = router([]);
  assert.equal((await control.handleDesktopControl({
    action: "read-pre-turn-instructions", params: {},
  })).params.constructor, Object);
  assert.equal((await control.handleDesktopControl({
    action: "update-global-pre-turn-instructions", params: { content: "Rules" },
  })).params.content, "Rules");
});

test("Desktop application router exposes runtime health without a Web server", async () => {
  const control = router([]);
  const result = await control.handleDesktopControl({ action: "runtime-health", params: {} });
  assert.deepEqual(result.params, { maxResponseBytes: 3_500_000 });
});

test("Desktop application router archives, restores, and exactly deletes a Workspace", async () => {
  const calls = [];
  const control = router(calls);
  for (const action of ["archive-workspace", "restore-workspace"]) {
    await control.handleDesktopControl({
      action,
      params: { workspaceId: "workspace-1" },
      context: { source: "desktop", userId: "7" },
    });
  }
  await control.handleDesktopControl({
    action: "delete-archived-workspace",
    params: { workspaceId: "workspace-1", confirmationName: "Exact name" },
    context: { source: "desktop", userId: "7" },
  });
  assert.deepEqual(calls.map(([type, payload]) => [type, payload.workspaceId]), [
    ["workspace.archive", "workspace-1"],
    ["workspace.restore", "workspace-1"],
    ["workspace.delete-archived", "workspace-1"],
  ]);
  assert.equal(calls[2][1].confirmationName, "Exact name");
});

test("Desktop application router renames a Workspace folder atomically", async () => {
  const calls = [];
  const control = router(calls);
  await control.handleDesktopControl({
    action: "rename-workspace-folder",
    params: { fromFolderName: "Клиенты", toFolderName: "Заказчики" },
    context: { source: "desktop", userId: "7" },
  });
  assert.deepEqual(calls.map(([type, payload]) => [type, payload]), [[
    "workspace.folder.rename",
    { fromFolderName: "Клиенты", toFolderName: "Заказчики", maxResponseBytes: 3_500_000 },
  ]]);
});

test("Desktop application router moves a Workspace with a narrow folder command", async () => {
  const calls = [];
  const control = router(calls);
  await control.handleDesktopControl({
    action: "move-workspace-to-folder",
    params: { workspaceId: "workspace-1", folderName: "Клиенты" },
    context: { source: "desktop", userId: "7" },
  });
  assert.deepEqual(calls.map(([type, payload]) => [type, payload]), [[
    "workspace.folder.move",
    { workspaceId: "workspace-1", folderName: "Клиенты", maxResponseBytes: 3_500_000 },
  ]]);
});

test("Desktop application router exposes Sync to authenticated remote contexts", async () => {
  const received = [];
  const actions = [
    ["usage-sync", "usageSync"],
    ["usage-sync-status", "usageSyncStatus"],
    ["usage-sync-now", "usageSyncNow"],
    ["usage-sync-invite", "usageSyncInvite"],
    ["usage-sync-enroll", "usageSyncEnroll"],
    ["usage-sync-device-label", "usageSyncDeviceLabel"],
  ];
  const overrides = Object.fromEntries(actions.map(([action, handlerName]) => [
    handlerName,
    async (params, context) => {
      received.push({ action, context, requestToken: params.requestToken });
      return { action, requestToken: params.requestToken };
    },
  ]));
  const control = router([], { overrides });

  for (const source of ["trusted-device", "telegram-mini-app"]) {
    for (const [action] of actions) {
      const context = { source, userId: `${source}-user` };
      const requestToken = `${source}:${action}`;
      assert.deepEqual(await control.handleDesktopControl({
        action,
        params: { requestToken },
        context,
      }), { action, requestToken });
      assert.equal(received.at(-1).context, context);
    }
  }

  assert.deepEqual(received.map(({ action, context }) => [context.source, action]),
    ["trusted-device", "telegram-mini-app"].flatMap((source) => (
      actions.map(([action]) => [source, action])
    )));
});

test("Desktop application router forwards diagnostic events", async () => {
  const control = router([]);
  const result = await control.handleDesktopControl({
    action: "report-diagnostic",
    params: { name: "TypeError", message: "render failed" },
    context: { source: "vscode", userId: "7" },
  });
  assert.equal(result.params.message, "render failed");
});

test("Desktop application router keeps the legacy Workspace move alias", async () => {
  const control = router([]);
  const result = await control.handleDesktopControl({
    action: "board-workspace-move",
    params: { workspaceId: "workspace-2", beforeWorkspaceId: "workspace-1" },
  });
  assert.equal(result.params.workspaceId, "workspace-2");
  assert.equal(result.params.beforeWorkspaceId, "workspace-1");
});

test("Desktop application router saves Task presentation fields", async () => {
  const control = router([]);
  const result = await control.handleDesktopControl({
    action: "board-task-update",
    params: { id: "board-1", title: "Новый заголовок", description: "Описание" },
  });
  assert.deepEqual(result.params, {
    id: "board-1", title: "Новый заголовок", description: "Описание", maxResponseBytes: 3_500_000,
  });
});

test("Desktop Task diff is an addressed read without mutation dispatch", async () => {
  const calls = [];
  const control = router(calls);
  const result = await control.handleDesktopControl({
    action: "board-task-diff", params: { id: "exact-task" },
  });
  assert.equal(result.params.id, "exact-task");
  assert.deepEqual(calls, []);
});

test("Desktop application router exposes the checklist mutation boundary", async () => {
  const control = router([]);
  const params = {
    id: "board-1", operation: "add", text: "Проверить", expectedRevision: 1, requestId: "check-1",
  };
  const result = await control.handleDesktopControl({ action: "board-task-checklist", params });
  assert.deepEqual(result.params, { ...params, maxResponseBytes: 3_500_000 });
});

test("Desktop application router exposes the exact linked Task action boundary", async () => {
  const control = router([]);
  const params = {
    id: "parent", itemId: "item-1", linkedTaskId: "child", action: "done_and_close",
    expectedTaskRevision: 7, expectedLinkedTaskRevision: 3, requestId: "linked-action-1",
  };
  const result = await control.handleDesktopControl({
    action: "board-task-checklist-linked-action",
    params,
  });
  assert.deepEqual(result.params, { ...params, maxResponseBytes: 3_500_000 });
});

test("Desktop application router marks read outside the command ledger", async () => {
  const calls = [];
  const control = router(calls);
  const result = await control.handleDesktopControl({
    action: "mark-task-read",
    params: { final: { provider: "codex", threadId: "thread-1", turnId: "turn-1", revision: 2 } },
  });
  assert.equal(result.params.final.revision, 2);
  assert.deepEqual(calls, []);
});

test("Desktop application router changes a Task workflow status", async () => {
  const control = router([]);
  const result = await control.handleDesktopControl({
    action: "board-task-status",
    params: { id: "board-1", status: "awaiting_implementation" },
  });
  assert.equal(result.params.id, "board-1");
  assert.equal(result.params.status, "awaiting_implementation");
});

test("Desktop application router adds files to a Dashboard Task", async () => {
  const control = router([]);
  const result = await control.handleDesktopControl({
    action: "board-task-attachment-add",
    params: { id: "board-1", attachments: ["D:/runtime/attachments/file.bin"] },
  });
  assert.deepEqual(result.params, {
    id: "board-1",
    attachments: ["D:/runtime/attachments/file.bin"],
    maxResponseBytes: 3_500_000,
  });
});

test("Desktop application router accepts a message beside a blocked mutation", async () => {
  let releaseBlocked;
  const blocked = new Promise((resolve) => { releaseBlocked = resolve; });
  const handlers = Object.fromEntries([
    "snapshot", "runtimeHealth", "taskHistory", "rateLimitHistory", "usageHistory", "search", "workspaceMessageSearch", "markTaskRead",
    "openTask", "openTurn", "workspaceMessageOpen", "sendMessage", "taskDiff", "deferredInput",
    "statusDetails", "speakLastAnswer", "restartServer", "setAutostart",
    "updateServerConfiguration", "readPreTurnInstructions", "updateGlobalPreTurnInstructions",
    "readRootAgents", "updateRootAgents", "compactContext", "openAttachment", "browseDirectory", "submitBugReport", "reportDiagnostic",
    "trustedDevices", "createDevicePairing", "revokeDevice",
    "messagePinSet", "messagePinsClear",
    "boardTaskCreate", "boardTaskIngest", "boardTaskUpdate", "boardTaskDiff", "boardTaskChecklist", "boardTaskChecklistLinkedAction", "boardTaskAttachmentAdd", "boardTaskStatus", "boardTaskMove", "boardTaskComplete", "boardTaskRemove",
    "boardTaskStart", "boardColumnMove", "boardColumnComment",
    "boardWorkspaceMove",
    "usageSync", "usageSyncStatus", "usageSyncNow", "usageSyncInvite", "usageSyncEnroll", "usageSyncDeviceLabel",
  ].map((name) => [name, async () => ({ accepted: true, name })]));
  handlers.restartServer = async () => blocked;
  const control = createDesktopApplicationRouter({
    handlers,
    commands: {
      dispatch: async () => ({ accepted: true }),
      settingTarget: () => ({}),
    },
  });

  const restart = control.handleDesktopControl({ action: "restart-server", params: {} });
  await new Promise((resolve) => setImmediate(resolve));
  const message = await control.handleDesktopControl({ action: "send-message", params: { text: "сейчас" } });
  assert.deepEqual(message, { accepted: true, name: "sendMessage" });
  releaseBlocked();
  await restart;
});

test("Desktop application router accepts a restart beside a blocked mutation", async () => {
  let releaseBlocked;
  const blocked = new Promise((resolve) => { releaseBlocked = resolve; });
  const handlers = Object.fromEntries([
    "snapshot", "runtimeHealth", "taskHistory", "rateLimitHistory", "usageHistory", "search", "workspaceMessageSearch", "markTaskRead",
    "openTask", "openTurn", "workspaceMessageOpen", "sendMessage", "taskDiff", "deferredInput",
    "statusDetails", "speakLastAnswer", "restartServer", "setAutostart",
    "updateServerConfiguration", "readPreTurnInstructions", "updateGlobalPreTurnInstructions",
    "readRootAgents", "updateRootAgents", "compactContext", "openAttachment", "browseDirectory", "submitBugReport", "reportDiagnostic",
    "trustedDevices", "createDevicePairing", "revokeDevice",
    "messagePinSet", "messagePinsClear",
    "boardTaskCreate", "boardTaskIngest", "boardTaskUpdate", "boardTaskDiff", "boardTaskChecklist", "boardTaskChecklistLinkedAction", "boardTaskAttachmentAdd", "boardTaskStatus", "boardTaskMove", "boardTaskComplete", "boardTaskRemove",
    "boardTaskStart", "boardColumnMove", "boardColumnComment",
    "boardWorkspaceMove",
    "usageSync", "usageSyncStatus", "usageSyncNow", "usageSyncInvite", "usageSyncEnroll", "usageSyncDeviceLabel",
  ].map((name) => [name, async () => ({ accepted: true, name })]));
  const control = createDesktopApplicationRouter({
    handlers,
    commands: {
      dispatch: async (type) => (type === "settings.update" ? blocked : { accepted: true }),
      settingTarget: () => ({}),
    },
  });

  const setting = control.handleDesktopControl({ action: "update-setting", params: { name: "model", value: "sol" } });
  await new Promise((resolve) => setImmediate(resolve));
  const restart = await control.handleDesktopControl({ action: "restart-server", params: {} });
  assert.deepEqual(restart, { accepted: true, name: "restartServer" });
  releaseBlocked();
  await setting;
});

test("trusted devices may delegate enrollment and owner authority controls server configuration", async () => {
  const control = router([]);
  for (const source of ["telegram-mini-app", "shared-dashboard-bot", ""]) {
    await assert.rejects(
      () => control.handleDesktopControl({ action: "create-device-pairing", params: {}, context: { source, userId: "7" } }),
      /локальному Hub или доверенному устройству/u,
      `device enrollment must be refused for ${source || "an unnamed source"}`,
    );
  }
  for (const source of ["desktop-control", "local-mini-app", "trusted-device"]) {
    assert.ok(await control.handleDesktopControl({
      action: "create-device-pairing",
      params: {},
      context: { source, userId: "7" },
    }));
  }
  for (const source of ["trusted-device", "telegram-mini-app", "shared-dashboard-bot", ""]) {
    await assert.rejects(
      () => control.handleDesktopControl({ action: "update-server-configuration", params: {}, context: { source, userId: "7" } }),
      /доступна владельцу Agent Hub/u,
    );
  }
  for (const source of ["desktop-control", "local-mini-app"]) {
    assert.ok(await control.handleDesktopControl({
      action: "update-server-configuration",
      params: {},
      context: { source, userId: "7" },
    }));
  }
});

test("Browser panel admits verified local and paired sources only", async () => {
  const sources = [];
  const control = router([], { overrides: {
    browserPanel: async (params, context) => {
      sources.push(context.source);
      return params;
    },
  } });
  const call = (source) => control.handleDesktopControl({
    action: "browser-panel", params: { action: "view", source: "local-mini-app" }, context: { source },
  });
  for (const source of ["desktop-control", "local-mini-app", "local-vscode-webview", "trusted-device"]) {
    assert.equal((await call(source)).action, "view");
  }
  for (const source of ["telegram-mini-app", "shared-dashboard-bot", undefined]) {
    await assert.rejects(call(source), /локальному Agent Hub или доверенному устройству/u);
  }
  assert.deepEqual(sources, ["desktop-control", "local-mini-app", "local-vscode-webview", "trusted-device"]);
});

const chromiumCache = process.env.AGENT_HUB_TEST_CHROMIUM_CACHE;
test("paired domain Browser controls the same Chromium as local WebView and MCP", {
  skip: !chromiumCache && "set AGENT_HUB_TEST_CHROMIUM_CACHE to an isolated cache with the pinned Chromium",
  timeout: 45_000,
}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-domain-browser-"));
  const secret = "b".repeat(43);
  const devices = new TrustedDeviceStore({ filePath: path.join(root, "devices.json") });
  const health = createRuntimeHealth();
  health.begin();
  health.complete();
  const owner = new CodexEmbeddedBrowser({ dataDir: root,
    launch: (directory, signal) => launchEmbeddedChromium(directory, signal, chromiumCache) });
  const sources = [];
  const control = router([], { overrides: { browserPanel: (params, context) => {
    sources.push(context.source);
    return owner.panel(params);
  } } });
  const service = new MiniAppServer({ port: 0, health, localAccessSecret: secret, deviceStore: devices,
    journalDatabase: { subscribe: () => () => {}, version: "browser-fixture", html: () => "" },
    controlHandler: control.handleDesktopControl });
  const fixture = createServer((_incoming, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      .end('<!doctype html><title>Shared domain browser</title><input aria-label="Name" style="height:40px"><button onclick="this.textContent=&quot;MCP clicked&quot;">Click fixture</button>');
  });
  let proxy;
  t.after(async () => {
    await owner.stop();
    for (const server of [proxy, fixture].filter(Boolean)) {
      server.closeAllConnections();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  await devices.load();
  const { url } = await service.start();
  await new Promise(resolve => fixture.listen(0, "127.0.0.1", resolve));
  const target = `http://127.0.0.1:${fixture.address().port}/site`;
  proxy = createServer((incoming, outgoing) => {
    const upstream = request(new URL(incoming.url, url), { method: incoming.method, headers: {
      ...incoming.headers, host: "hub-browser.test", "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https",
    } }, response => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    outgoing.on("close", () => upstream.destroy());
    upstream.on("error", () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  const domain = `http://127.0.0.1:${proxy.address().port}`;
  const controlAt = (base, headers, params, action = "browser-panel") => fetch(new URL("/api/control", base), {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ action, params }),
  });
  assert.equal((await controlAt(domain, {}, { action: "start", source: "local-mini-app" })).status, 401);
  assert.deepEqual(sources, []);
  const origin = "https://hub-browser.test";
  const keys = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pairing = await devices.createPairing("42");
  const { device } = await devices.pair({ code: pairing.code, name: "Domain fixture", platform: "Windows",
    publicKey: Buffer.from(await webcrypto.subtle.exportKey("spki", keys.publicKey)).toString("base64url") });
  const challenge = await devices.createChallenge({ deviceId: device.id, origin });
  const proof = deviceSessionMessage({ ...challenge, origin, deviceId: device.id });
  const signature = Buffer.from(await webcrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, keys.privateKey, Buffer.from(proof),
  )).toString("base64url");
  const session = await devices.createSession({ deviceId: device.id, challengeId: challenge.challengeId, signature });
  const headers = { Cookie: `agent_hub_device=${session.token}` };
  const panel = async params => {
    const response = await controlAt(domain, headers, params);
    const message = await response.json();
    assert.equal(response.status, 200, message.error);
    return message.result;
  };

  assert.equal((await panel({ action: "start" })).state, "starting");
  const caller = { provider: "codex", workspaceId: "workspace", streamId: "domain-fixture" };
  let state;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    ({ state } = await owner.manage(caller, { action: "status" }));
    if (state !== "starting") break;
    await delay(50);
  }
  assert.equal(state, "ready");
  const { selected: tabId } = await panel({ action: "new" });
  await panel({ action: "navigate", tabId, url: target });
  const { frame, tabs } = await panel({ action: "view", tabId });
  assert.equal(tabs.find(tab => tab.id === tabId).url, target);
  assert.equal(Buffer.from(frame.jpeg, "base64").subarray(0, 3).toString("hex"), "ffd8ff");
  await panel({ action: "click", tabId, x: 20, y: 20 });
  await panel({ action: "text", tabId, text: "Entered from domain" });
  const mcp = async (name, args) => (await owner.call(caller, { name, arguments: args })).content
    .map(part => part.text ?? "").join("\n");
  assert.match(await mcp("browser_tabs", { action: "list" }), /\/site/u);
  await mcp("browser_tabs", { action: "select", index: 0 });
  const observed = await mcp("browser_snapshot", {});
  assert.match(observed, /Entered from domain/u);
  const clickRef = observed.match(/button "Click fixture" \[ref=(\w+)\]/u)?.[1];
  assert.ok(clickRef);
  await mcp("browser_click", { target: clickRef, element: "Click fixture" });
  assert.match(await mcp("browser_snapshot", {}), /MCP clicked/u);

  const local = await fetch(new URL("/api/local-session", url), {
    method: "POST", headers: { Authorization: `local ${secret}`, "Content-Type": "application/json" }, body: "{}",
  });
  const auth = { Cookie: local.headers.get("set-cookie").split(";", 1)[0] };
  const webview = { Authorization: `webview ${createLocalWebviewSession(secret).token}` };
  for (const localHeaders of [auth, webview]) {
    const response = await controlAt(url, localHeaders, { action: "view", tabId });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).result.tabs, tabs);
  }
  assert.equal((await controlAt(domain, headers, {}, "update-server-configuration")).status, 400);
  const admitted = sources.length;
  await devices.revoke("42", device.id);
  assert.equal((await controlAt(domain, headers, { action: "view", tabId })).status, 403);
  assert.equal(sources.length, admitted);
  assert.ok(sources.includes("trusted-device") && sources.includes("local-mini-app")
    && sources.includes("local-vscode-webview"));
});

test("remote sources keep listing and revoking trusted devices", async () => {
  const control = router([]);
  for (const action of ["trusted-devices", "revoke-device"]) {
    assert.ok(await control.handleDesktopControl({
      action,
      params: { deviceId: "018f6c86-3f34-7a31-8f27-16f5b96cce10" },
      context: { source: "trusted-device", userId: "7" },
    }));
  }
});
