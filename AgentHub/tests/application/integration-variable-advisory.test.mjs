import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TaskLifecycleService } from "../../src/application/task-lifecycle-service.mjs";
import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";

async function fixture(t, diagnostic) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-variable-lifecycle-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const catalog = new WorkspaceCatalogStore({ databaseFile }); await catalog.load();
  let store = new TaskBoardStore({ databaseFile });
  t.after(async () => { store.close(); catalog.close(); await rm(root, { recursive: true, force: true }); });
  const workspace = await catalog.runMutation(() => catalog.createWorkspace({ name: "Fixture", settings: {
    workingDirectory: root, releaseWorkflowEnabled: true,
  } }));
  const board = new TaskBoardService({ store, workspaceCatalog: catalog });
  const task = store.create({ text: "Executor task", bucket: "workspace", workspaceId: workspace.id });
  const lease = { async assertOwned() {} };
  const resultCommit = "b".repeat(40), devCommit = "c".repeat(40), awaitCommit = "d".repeat(40), tree = "e".repeat(40);
  const calls = [];
  const git = {
    withTaskLock: (_id, run) => run(lease), prepareOwned: async () => ({}),
    withTaskRepositoryRecoveryLock: (_id, _root, _lease, run) => run(lease),
    snapshotAndMergeOwned: async () => ({
      snapshot: { repositoryRoot: root, projectRoot: root, branch: "HUB-1", baseCommit: "a".repeat(40), headCommit: resultCommit },
      integration: { outcome: "integrated", resultProved: true, integrated: true,
        advisoryBaselineCommit: "1".repeat(40),
        dev: { projectRoot: root, branch: "dev", headCommit: devCommit } },
    }), cleanupOwned: async () => ({}), cleanupPreview: async () => ({}),
  };
  const preflight = {
    withAwaitTransition: (_id, run) => run(),
    prepareAwaitAcceptance: async ({ commitPrepared }) => commitPrepared({
      task: { taskId: task.id, resultCommit }, planRevision: "plan-1",
      releaseCandidates: [{ releaseRoot: root, preReleaseHead: awaitCommit, tree,
        baseCommit: "a".repeat(40), advisoryBaselineCommit: "2".repeat(40) }],
    }),
  };
  const service = new TaskLifecycleService({ taskBoard: board, workspaceCatalog: catalog, taskGitWorkspaces: git,
    releasePreflight: preflight, integrationVariableAdvisory: async input => {
      calls.push(input);
      return diagnostic(input);
    } });
  return { root, task, board, git, preflight, service, calls, devCommit, awaitCommit, tree,
    reopen() { store.close(); store = new TaskBoardStore({ databaseFile }); return store; } };
}

test("Test and Await keep successful status and persist the same advisory in canonical SQLite outcome/readback", async t => {
  const f = await fixture(t, async ({ compositions }) => ({ compositions: compositions.map(({ commit }) => ({
    commit, status: "warnings", warnings: [{ name: "lost", file: "src/app.mjs", line: 7, column: 2 }],
  })) }));
  for (const [status, stage, commit] of [["testing", "dev/Test", f.devCommit], ["awaiting_implementation", "PreRelease/Await", f.awaitCommit]]) {
    const operationId = `advisory-${status}`;
    const result = await f.service.updateWorkflowStatus({ taskId: f.task.id, status, operationId });
    assert.equal(result.task.workflowStatus, status);
    assert.equal(result.integrationAdvisory.advisoryOnly, true);
    assert.equal(result.integrationAdvisory.stage, stage);
    assert.equal(result.integrationAdvisory.taskId, f.task.id);
    assert.equal(result.integrationAdvisory.operationId, operationId);
    assert.equal(result.integrationAdvisory.diagnostic.compositions[0].commit, commit);
    assert.deepEqual(f.board.lifecycleOutcome(operationId).result.evidence.response.integrationAdvisory, result.integrationAdvisory);
  }
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].compositions[0].baselineCommit, "1".repeat(40));
  assert.deepEqual(f.calls[1].compositions, [{ repositoryRoot: f.root, commit: f.awaitCommit, expectedTree: f.tree, baselineCommit: "2".repeat(40) }]);
  const reopened = f.reopen();
  assert.equal(reopened.lifecycleOutcome("advisory-testing").result.evidence.response.integrationAdvisory.stage, "dev/Test");
  assert.equal(reopened.lifecycleOutcome("advisory-awaiting_implementation").result.evidence.response.integrationAdvisory.stage, "PreRelease/Await");
});

test("diagnostic rejection is visible and nonblocking in both integrations, without private exception text", async t => {
  const f = await fixture(t, async () => { throw new Error("private source/secret token"); });
  for (const status of ["testing", "awaiting_implementation"]) {
    const result = await f.service.updateWorkflowStatus({ taskId: f.task.id, status, operationId: status });
    assert.equal(result.task.workflowStatus, status);
    assert.equal(result.integrationAdvisory.status, "unavailable");
    assert.equal(JSON.stringify(result.integrationAdvisory).includes("secret"), false);
    assert.deepEqual(f.board.lifecycleOutcome(status).result.evidence.response.integrationAdvisory, result.integrationAdvisory);
  }
});

test("primary integration failure survives unchanged and never invokes diagnostic or commits status", async t => {
  const f = await fixture(t, async () => { throw new Error("diagnostic must not run"); });
  const failure = new Error("original Git failure");
  f.git.snapshotAndMergeOwned = async () => { throw failure; };
  await assert.rejects(f.service.updateWorkflowStatus({ taskId: f.task.id, status: "testing", operationId: "failed" }), error => error === failure);
  assert.equal(f.calls.length, 0);
  assert.equal(f.board.task(f.task.id).workflowStatus, "new");
  assert.equal(f.board.lifecycleTransition("failed").error, failure.message);
  assert.equal(f.board.lifecycleOutcome("failed"), null);
});

test("a diagnostic failure cannot replace a later primary terminal commit error", async t => {
  const f = await fixture(t, async () => { throw new Error("private diagnostic failure"); });
  const failure = new Error("original terminal CAS failure");
  f.board.commitWorkflowTransition = () => { throw failure; };
  await assert.rejects(f.service.updateWorkflowStatus({ taskId: f.task.id, status: "testing", operationId: "failed-cas" }), error => error === failure);
  assert.equal(f.calls.length, 1);
  assert.equal(f.board.task(f.task.id).workflowStatus, "new");
  assert.equal(f.board.lifecycleTransition("failed-cas").error, failure.message);
});
