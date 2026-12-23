import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { claimCustodyFixture } from "../fixtures/claim-custody-public-fixture.mjs";
import { SPEC_DRIVEN_DEVELOPMENT } from "../../src/domain/workspace-task-workflow.mjs";
import { TaskLifecycleService } from "../../src/application/task-lifecycle-service.mjs";
import { importCompositionWithPorts } from "../helpers/composition-ports.fixture.mjs";

function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
async function wiring(f, lifecycle, services = {}) {
  const { createDesktopRunRouterWiring } = await importCompositionWithPorts(
    new URL("../../src/composition/desktop-run-router-wiring-composition.mjs", import.meta.url), {
      "./desktop-run-input-composition.mjs": { createDesktopRunInputComposition: () => ({ desktopMessageController: { sendMessage() {} } }) },
      "./desktop-router-composition.mjs": { createDesktopRouterComposition: options => ({ handlers: options.handlers }) },
      "../application/task-board-launch-service.mjs": { TaskBoardLaunchService: class {} },
    });
  return createDesktopRunRouterWiring({ config: { dataDir: f.root }, constants: {}, state: {},
    services: { hubMcpService: f.hub, workspaceCatalog: f.catalog, taskBoard: f.tasks, taskLifecycle: lifecycle, taskGitWorkspaces: f.workspaces, ...services },
    desktop: { snapshot: async () => ({ boardTasks: f.tasks.snapshot() }) } }).handlers;
}
async function terminal(f, id, hash) {
  for (;;) {
    const value = f.hub.readDesktopTaskOperation({}, id, hash);
    if (value.taskOperation.terminal || value.taskOperation.status === "unknown") return value;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

test("actual Desktop factory admits held Test/Await and returns canonical terminal Git/SQL through its read owner", { timeout: 30000 }, async t => {
  const f = await claimCustodyFixture(t), workspace = f.catalog.workspace(f.prior.workspaceId);
  await f.catalog.updateWorkspaceSettings(workspace.id, { ...workspace.settings, releaseWorkflowEnabled: true });
  await writeFile(path.join(f.source.projectRoot, "source.txt"), "functional Test result\n");
  const entered = deferred(), release = deferred(), snapshot = f.workspaces.snapshotAndMergeOwned.bind(f.workspaces);
  f.workspaces.snapshotAndMergeOwned = async (...args) => { entered.resolve(); await release.promise; return snapshot(...args); };
  const lifecycle = new TaskLifecycleService({ taskBoard: f.tasks, workspaceCatalog: f.catalog,
    taskGitWorkspaces: f.workspaces, releasePreflight: { withAwaitTransition: async (_id, work) => work() } });
  const handlers = await wiring(f, lifecycle), id = "desktop-actual-test";
  let admission;
  try {
    admission = await handlers.boardTaskStatus({ id: f.prior.id, status: "testing" }, { commandId: id });
    assert.equal(admission.taskOperation.requestId, id); assert.equal(admission.taskOperation.terminal, false);
    await entered.promise;
    const read = handlers.boardTaskRead({ id: f.prior.id, operationRequestId: id, argumentsHash: admission.taskOperation.argumentsHash });
    assert.equal(read.operation.taskOperation.phase, "pending_git");
    assert.equal(read.operation.taskOperation.actorKind, "authenticated-user");
    assert.equal(read.operation.taskOperation.provider, null);
    assert.equal(f.tasks.task(f.prior.id).workflowStatus, f.prior.workflowStatus);
  } finally { release.resolve(); }
  const result = await terminal(f, id, admission.taskOperation.argumentsHash);
  assert.equal(result.taskOperation.status, "succeeded", JSON.stringify(result));
  assert.equal(result.result.task.workflowStatus, "testing");
  assert.equal(f.tasks.task(f.prior.id).workflowStatus, "testing");
  assert.equal(f.tasks.task(f.prior.id).gitReferences.length, 1);
  const awaitEntered = deferred(), awaitRelease = deferred();
  lifecycle.releasePreflight.prepareAwaitAcceptance = async ({ acceptingTask, commitPrepared }) => {
    awaitEntered.resolve(); await awaitRelease.promise;
    return commitPrepared({ task: { ...acceptingTask, resultCommit: f.tasks.task(f.prior.id).gitReferences[0].resultCommit }, planRevision: "controlled-release-port" });
  };
  let awaiting;
  try {
    awaiting = await handlers.boardTaskStatus({ id: f.prior.id, status: "awaiting_implementation" }, { commandId: "desktop-actual-await" });
    await awaitEntered.promise;
    assert.equal(awaiting.taskOperation.terminal, false);
    assert.equal(f.tasks.task(f.prior.id).workflowStatus, "testing");
    assert.equal(handlers.boardTaskRead({ id: f.prior.id, operationRequestId: "desktop-actual-await", argumentsHash: awaiting.taskOperation.argumentsHash }).operation.taskOperation.phase, "pending_git");
  } finally { awaitRelease.resolve(); }
  const accepted = await terminal(f, "desktop-actual-await", awaiting.taskOperation.argumentsHash);
  assert.equal(accepted.taskOperation.status, "succeeded", JSON.stringify(accepted));
  assert.equal(f.tasks.task(f.prior.id).workflowStatus, "awaiting_implementation");
  assert.equal(f.tasks.task(f.prior.id).gitReferences[0].resultCommit, result.result.task.gitReferences[0].resultCommit);
});

test("only the repository owner collects all saved defaults into one new Agent HUB task", async t => {
  const f = await claimCustodyFixture(t, { unassigned: true });
  const destination = await f.catalog.createWorkspace({ name: "Agent HUB" });
  let account = { status: "connected", account: { id: 95281881 } };
  const handlers = await wiring(f, {}, {
    githubAccount: { snapshot: async () => account }, readContextRules: () => f.catalog.contextRulesCatalog(),
  });
  const local = { source: "desktop-control" };
  const paired = { source: "trusted-device", ownerAccess: true, userId: "owner", deviceId: "phone" };
  const request = { contextRuleChanges: true, operationId: "all-defaults", text: "ignored", workspaceId: f.prior.workspaceId };
  assert.equal((await handlers.readContextRules({})).canCreateRuleTask, true);
  const empty = await handlers.boardTaskCreate({ ...request, operationId: "empty-defaults" }, local);
  const rejected = await terminal(f, "empty-defaults", empty.taskOperation.argumentsHash);
  assert.equal(rejected.taskOperation.status, "failed");
  assert.match(rejected.taskOperation.error, /совпадают/u);
  assert.equal(f.tasks.ruleChangeCard(), null);
  for (const [ruleId, content] of [[SPEC_DRIVEN_DEVELOPMENT.id, "Правка SDD"],
    ["builtin-auto-review", "Изменения ревью"], ["builtin-task-requirements", "Уточнить всё"],
    ["builtin-task-specification", "Согласовать план"], ["custom-only", "Личные данные"]]) {
    await f.catalog.saveContextSharedRule({ ruleId, name: "Тест", content, expectedRevision: ruleId === "custom-only" ? 0 : 1 });
  }
  await assert.rejects(handlers.boardTaskCreate(request, { ...paired, ownerAccess: false }), /владельцу/u);
  const original = account;
  for (account of [{ status: "connected", account: { id: 5, login: "IIITYRAELIII" } }, { ...original, status: "expired" }]) {
    assert.equal((await handlers.readContextRules({})).canCreateRuleTask, false);
    await assert.rejects(handlers.boardTaskCreate(request, local), /владельцу/u);
  }
  account = original;
  const receipt = await handlers.boardTaskCreate(request, paired);
  const result = await terminal(f, request.operationId, receipt.taskOperation.argumentsHash);
  assert.equal(result.taskOperation.status, "succeeded", result.taskOperation.error);
  const task = f.tasks.task(result.result.id);
  assert.equal(task.workspaceId, destination.id);
  assert.equal(task.workflowStatus, "new");
  assert.equal(task.streamId, null);
  assert.match(task.description, /\+Правка SDD[\s\S]*\+Изменения ревью[\s\S]*-Collect the user[\s\S]*\+Уточнить всё[\s\S]*\+Согласовать план/u);
  assert.doesNotMatch(task.description, /Личные данные|builtin-team-lead|ignored/u);
  assert.equal((await handlers.boardTaskCreate(request, local)).result.id, task.id);
});

test("rule changes reuse the active card across windows and restarts, including damaged blocks and rollback", async t => {
  const f = await claimCustodyFixture(t, { unassigned: true });
  const destination = await f.catalog.createWorkspace({ name: "Agent HUB" });
  const stream = await f.catalog.createStream({ workspaceId: destination.id, name: "Editor" });
  const neighbor = await f.tasks.create({ workspaceId: destination.id, text: "Обновить предопределённые правила" });
  let owner = true;
  const handlers = await wiring(f, {}, {
    githubAccount: { snapshot: async () => ({ status: "connected", account: { id: owner ? 95281881 : 1 } }) },
    readContextRules: () => f.catalog.contextRulesCatalog(),
  });
  const submit = async operationId => {
    const receipt = await handlers.boardTaskCreate({ operationId, contextRuleChanges: true }, { source: "desktop-control" });
    const done = await terminal(f, operationId, receipt.taskOperation.argumentsHash);
    assert.equal(done.taskOperation.status, "succeeded", done.taskOperation.error);
    return done.result;
  };
  const save = (expectedRevision, content) => f.catalog.saveContextSharedRule({
    ruleId: "builtin-task-requirements", expectedRevision, name: "Требования", content, restore: !content,
  });
  await save(1, "Начальная правка");
  const [first, second] = await Promise.all([submit("window-1"), submit("window-2")]);
  const { id } = first;
  assert.equal(second.id, id);
  assert.notEqual(id, neighbor.id);
  assert.equal((await handlers.readContextRules({})).ruleChangeCard.id, id);
  const initial = f.tasks.task(id);
  await f.tasks.update({ id, title: "Новый заголовок", description: "До\n" + initial.description + "\nПосле",
    requirements: "Требования", specification: "Постановка" });
  await f.tasks.claim({ id, workspaceId: destination.id, streamId: stream.id, provider: "codex",
    threadId: "editor-thread", turnId: "editor-turn", operationId: "editor-claim" });
  const before = f.tasks.task(id);
  const reopened = await f.open();
  assert.deepEqual({ ...reopened.tasks.ruleChangeCard() }, { id, title: before.title, taskNumber: before.taskNumber });
  await save(2, "Новая правка");
  owner = false;
  assert.equal((await handlers.readContextRules({})).ruleChangeCard, null);
  await assert.rejects(submit("wrong-owner"), /владельцу/u);
  assert.equal(f.tasks.task(id).description, before.description);
  owner = true;
  assert.equal((await submit("refresh")).id, id);
  const after = reopened.tasks.task(id);
  for (const key of ["title", "taskNumber", "streamId", "workflowStatus", "status", "requirements", "specification", "boardOrder"]) {
    assert.equal(after[key], before[key], key);
  }
  assert.equal(after.description, before.description.replace("Начальная правка", "Новая правка"));
  assert.equal((await submit("same")).ruleTaskAction, "unchanged");
  assert.equal(f.tasks.task(id).revision, after.revision);
  await save(3);
  await submit("rollback");
  const rolledBack = f.tasks.task(id).description;
  assert.match(rolledBack, /^До[\s\S]*Изменений нет[\s\S]*После$/u);
  assert.doesNotMatch(rolledBack, /Новая правка/u);
  const broken = rolledBack.replace("Конец изменений правил", "Сохрани это");
  await f.tasks.update({ id, description: broken });
  await save(4, "После повреждения");
  await submit("repair");
  assert.ok(f.tasks.task(id).description.startsWith(broken + "\n\n"));
  await save(5, "Ещё правка");
  await submit("repair-refresh");
  assert.doesNotMatch(f.tasks.task(id).description, /После повреждения/u);
  assert.ok(f.tasks.task(id).description.startsWith(broken + "\n\n"));
  await f.tasks.update({ id, description: "Оставили только заметку" });
  await submit("deleted-block");
  assert.match(f.tasks.task(id).description, /^Оставили только заметку\n\n[\s\S]*Ещё правка/u);
  await save(6);
  const rollback = await submit("rollback-before-close");
  assert.equal(rollback.id, id);
  assert.match(f.tasks.task(id).description, /Изменений нет/u);
  await f.tasks.complete({ id });
  assert.equal(f.tasks.ruleChangeCard(), null);
  const archived = f.tasks.task(id);
  const replay = await handlers.boardTaskCreate({ operationId: "rollback-before-close", contextRuleChanges: true },
    { source: "desktop-control" });
  assert.equal(replay.taskOperation.status, "succeeded");
  assert.deepEqual(replay.result, rollback);
  assert.equal(f.tasks.ruleChangeCard(), null);
  assert.deepEqual(f.tasks.task(id), archived);
  await save(7, "Новая правка");
  const next = await submit("after-close");
  assert.notEqual(next.id, id);
  await f.tasks.setWorkflowStatus({ id: next.id, status: "done" });
  assert.equal(f.tasks.ruleChangeCard(), null);
  const last = await submit("after-done");
  assert.notEqual(last.id, next.id);
  await f.tasks.remove({ id: last.id });
  assert.equal(f.tasks.ruleChangeCard(), null);
  assert.notEqual((await submit("after-delete")).id, last.id);
  assert.equal(f.tasks.task(id).status, "done");
  assert.equal(f.tasks.task(next.id).workflowStatus, "done");
  assert.equal(f.tasks.task(neighbor.id).description, neighbor.description);
});

test("actual Desktop create/update keep user identity and one durable operation per real action", async t => {
  const f = await claimCustodyFixture(t), handlers = await wiring(f, {});
  const created = await handlers.boardTaskCreate({ workspaceId: f.prior.workspaceId, text: "Created by the user", operationId: "desktop-create" }, { commandId: "outer-create" });
  const creation = await terminal(f, "desktop-create", created.taskOperation.argumentsHash);
  assert.equal(creation.taskOperation.status, "succeeded");
  const id = creation.result.id, before = f.tasks.task(id);
  const updated = await handlers.boardTaskUpdate({ id, title: "Updated by the user", operationId: "desktop-update" }, { commandId: "outer-update" });
  const update = await terminal(f, "desktop-update", updated.taskOperation.argumentsHash);
  assert.equal(update.taskOperation.status, "succeeded", JSON.stringify(update));
  assert.equal(f.tasks.task(id).title, "Updated by the user");
  assert.equal(f.tasks.task(id).revision, before.revision + 1);
  const repeat = await handlers.boardTaskUpdate({ id, title: "Updated by the user", operationId: "desktop-update" }, { commandId: "different-outer-reply" });
  assert.equal(repeat.taskOperation.status, "succeeded");
  assert.equal(f.tasks.task(id).revision, before.revision + 1);
  assert.equal(f.catalog.mcpOperation("desktop-update").actorKind, "authenticated-user");
});

for (const action of ["Complete", "Remove"]) test(`actual Desktop ${action} preview and confirmation retain separate originals and canonical cleanup result`, async t => {
  const f = await claimCustodyFixture(t);
  const task = await f.tasks.create({ text: "Disposable user card", bucket: "workspace", workspaceId: f.prior.workspaceId });
  const lifecycle = new TaskLifecycleService({ taskBoard: f.tasks, workspaceCatalog: f.catalog, taskGitWorkspaces: f.workspaces });
  const handlers = await wiring(f, lifecycle), method = handlers[`boardTask${action}`];
  const previewId = `desktop-${action}-preview`, confirmId = `desktop-${action}-confirm`;
  const admitted = await method({ id: task.id }, { commandId: previewId });
  const preview = await terminal(f, previewId, admitted.taskOperation.argumentsHash);
  assert.equal(preview.taskOperation.status, "succeeded", JSON.stringify(preview));
  assert.equal(preview.result.confirmationRequired, true); assert.equal(f.tasks.task(task.id).status, task.status);
  const next = await method({ id: task.id, confirmCleanup: true, expectedCleanupToken: preview.result.cleanupToken }, { commandId: confirmId });
  const confirmed = await terminal(f, confirmId, next.taskOperation.argumentsHash);
  assert.equal(confirmed.taskOperation.status, "succeeded", JSON.stringify(confirmed));
  const read = handlers.boardTaskRead({ id: task.id, operationRequestId: confirmId, argumentsHash: next.taskOperation.argumentsHash });
  assert.deepEqual(read.operation.result, confirmed.result);
  assert.equal(f.catalog.mcpOperation(previewId).result.cleanupToken, preview.result.cleanupToken);
  if (action === "Remove") { assert.equal(confirmed.result.deleted, true); assert.throws(() => f.tasks.task(task.id)); }
  else assert.equal(f.tasks.task(task.id).status, "done");
});
