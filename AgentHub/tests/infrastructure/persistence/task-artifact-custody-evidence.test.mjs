import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, access } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { WorkspaceCatalogStore } from "../../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { TaskBoardStore } from "../../../src/infrastructure/persistence/task-board-store.mjs";
import { taskArtifactCustodyEvidence } from "../../../src/infrastructure/persistence/task-artifact-custody-evidence.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-artifact-custody-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const catalog = await new WorkspaceCatalogStore({ databaseFile }).load();
  const workspace = catalog.createWorkspace({ name: "Artifact evidence" });
  const board = new TaskBoardStore({ databaseFile });
  const task = board.create({ text: "Legacy artifact", bucket: "workspace", workspaceId: workspace.id, taskPrefix: "HUB" });
  t.after(async () => { board.close(); catalog.close(); await rm(root, { recursive: true, force: true }); });
  const begin = requestId => catalog.beginMcpOperation({ requestId, workspaceId: workspace.id, actorKind: "authenticated-user",
    toolName: "hub_task_status_update", argumentsHash: "a".repeat(64), taskExecution: { protocol: "task-operation-interruption-v1",
      taskId: task.id, taskWorkspaceId: workspace.id, arguments: { task_id: task.id, status: "testing" } } });
  return { root, databaseFile, catalog, board, task, begin };
}

test("legacy terminal lifecycle projection reads without inventing an artifact creation receipt", async t => {
  const f = await fixture(t);
  const empty = taskArtifactCustodyEvidence(f.root, f.task.id);
  assert.equal(empty.originalCount, 0); assert.deepEqual(empty.retainedUnknownOriginals, []);
  f.begin("original"); f.catalog.completeMcpOperation("original", { fixture: true });
  const original = f.catalog.mcpOperation("original");
  const observed = taskArtifactCustodyEvidence(f.root, f.task.id);
  assert.equal(observed.originalCount, 1); assert.notEqual(observed.originalsSha256, empty.originalsSha256);
  assert.deepEqual(f.catalog.mcpOperation("original"), original);
});

test("pending or requested cancellation remains a retention blocker", async t => {
  const f = await fixture(t); f.begin("pending");
  assert.throws(() => taskArtifactCustodyEvidence(f.root, f.task.id), /unresolved/u);
  f.catalog.completeMcpOperation("pending", {});
  const db = new DatabaseSync(f.databaseFile);
  try {
    const row = db.prepare("SELECT task_execution_json FROM hub_mcp_operations WHERE request_id=?").get("pending");
    const execution = JSON.parse(row.task_execution_json); execution.cancellation = { phase: "requested" };
    db.prepare("UPDATE hub_mcp_operations SET task_execution_json=? WHERE request_id=?").run(JSON.stringify(execution), "pending");
  } finally { db.close(); }
  assert.throws(() => taskArtifactCustodyEvidence(f.root, f.task.id), /unresolved/u);
});

test("terminal stopped execution preserves retained-unknown effects and complete raw row", async t => {
  const f = await fixture(t); f.begin("stopped"); f.catalog.completeMcpOperation("stopped", {});
  const db = new DatabaseSync(f.databaseFile);
  let before;
  try {
    const row = db.prepare("SELECT task_execution_json FROM hub_mcp_operations WHERE request_id=?").get("stopped");
    const execution = JSON.parse(row.task_execution_json);
    execution.cancellation = { phase: "stopped", effects: "retained_unknown", original: { requestId: "stopped", status: "pending" } };
    db.prepare("UPDATE hub_mcp_operations SET task_execution_json=? WHERE request_id=?").run(JSON.stringify(execution), "stopped");
    before = db.prepare("SELECT * FROM hub_mcp_operations WHERE request_id=?").get("stopped");
  } finally { db.close(); }
  assert.deepEqual(taskArtifactCustodyEvidence(f.root, f.task.id).retainedUnknownOriginals, ["stopped"]);
  const read = new DatabaseSync(f.databaseFile, { readOnly: true });
  try { assert.deepEqual(read.prepare("SELECT * FROM hub_mcp_operations WHERE request_id=?").get("stopped"), before); }
  finally { read.close(); }
});

test("missing canonical database refuses without creating a schema", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-artifact-missing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.throws(() => taskArtifactCustodyEvidence(root, "missing"));
  await assert.rejects(access(path.join(root, "journal.sqlite")), { code: "ENOENT" });
});
