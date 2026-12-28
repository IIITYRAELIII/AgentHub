import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";


import {
  createInterstreamMessage,
  interstreamAuditContentHash,
} from "../../../src/domain/interstream-message.mjs";

import {
  DEVELOPER_RULES_MAX_BYTES,
  WorkspaceCatalogStore,
} from "../../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { TaskBoardStore } from "../../../src/infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogService } from "../../../src/application/workspace-catalog-service.mjs";
import { createWorkspaceCatalogMutationOwner } from "../../../src/application/sqlite-mutation-owner.mjs";



async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-workspaces-"));
  let id = 0;
  const store = new WorkspaceCatalogStore({
    databaseFile: path.join(directory, "journal.sqlite"),
    now: () => 1_700_000_000_000 + id,
    idFactory: () => `id-${++id}`,
  });
  await store.load();
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  return store;
}

test("new Stream settings and rules commit together and a repeated save reuses the result", async t => {
  const store = await fixture(t);
  const catalog = new WorkspaceCatalogService({ store: createWorkspaceCatalogMutationOwner(store) });
  const workspace = store.createWorkspace({ name: "Workspace for a new Stream" });
  const values = { workspaceId: workspace.id, creationId: "11111111-2222-4333-8444-555555555555",
    name: "New Stream", rules: "Initial rules", settings: { provider: "claude", model: "opus" } };
  await assert.rejects(catalog.createStream({ ...values, rules: "x".repeat(DEVELOPER_RULES_MAX_BYTES + 1) }), /rules exceed/u);
  assert.equal(store.stream(values.creationId), null);
  const [created, replay] = await Promise.all([catalog.createStream(values), catalog.createStream(values)]);
  assert.deepEqual(replay, created);
  assert.equal(created.id, values.creationId);
  assert.deepEqual(created.settings, values.settings);
  assert.equal(store.streamDeveloperRules(created.id).content, values.rules);
  assert.equal(store.streamDeveloperRules(created.id).revision, 1);
  await assert.rejects(catalog.createStream({ ...values, name: "Changed after commit" }), /уже создан/u);
  const [persisted] = store.hierarchy().find(entry => entry.id === workspace.id).streams;
  assert.equal(persisted.id, created.id);
  assert.deepEqual(persisted.threads, []);
});

async function oldCatalogWithMissingFence(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-catalog-startup-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  const previous = new WorkspaceCatalogStore({ databaseFile });
  const startup = new WorkspaceCatalogStore({ databaseFile });
  let writer;
  t.after(async () => {
    if (writer?.isTransaction) writer.exec("ROLLBACK");
    writer?.close();
    startup.close();
    previous.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  await previous.load();
  const { workspace, stream } = previous.createWorkspaceWithStream({ name: "Existing Workspace" });
  const thread = { provider: "codex", threadId: "existing-thread" };
  previous.bindThread({ ...thread, streamId: stream.id, source: "created" });
  const before = previous.hierarchy();
  previous.close();
  writer = new DatabaseSync(databaseFile);
  writer.exec(`
    DROP TRIGGER hub_preparation_forward_legacy_fence;
    CREATE TABLE startup_writer_probe (value TEXT NOT NULL);
  `);
  assert.equal(writer.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  const hasFence = () => Boolean(writer.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND name = 'hub_preparation_forward_legacy_fence'",
  ).get());
  assert.equal(hasFence(), false);
  return { startup, databaseFile, writer, before, thread, hasFence };
}

test("Workspace catalog startup waits asynchronously for a WAL writer and preserves old data", async t => {
  const f = await oldCatalogWithMissingFence(t);
  f.writer.exec("BEGIN IMMEDIATE; INSERT INTO startup_writer_probe VALUES ('retained')");
  const release = setTimeout(() => f.writer.exec("COMMIT"), 120);
  t.after(() => clearTimeout(release));
  const timings = [];
  await f.startup.load({ onTiming: timing => timings.push(timing) });
  assert.deepEqual(f.startup.hierarchy(), f.before);
  assert.ok(f.startup.thread(f.thread));
  assert.equal(f.hasFence(), true);
  assert.equal(f.writer.prepare("SELECT value FROM startup_writer_probe").get().value, "retained");
  assert.equal(f.writer.prepare("PRAGMA quick_check").get().quick_check, "ok");
  assert.deepEqual(f.writer.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(timings.length, 1);
  assert.equal(timings[0].outcome, "ok");
  assert.ok(timings[0].attempts > 1 && timings[0].contentionWaitMs > 0);

  f.startup.close();
  await f.startup.load();
  assert.deepEqual(f.startup.hierarchy(), f.before);
  assert.equal(f.hasFence(), true);
});

test("Workspace catalog startup reports a persistent writer without admitting a partial migration", async t => {
  const f = await oldCatalogWithMissingFence(t);
  f.writer.exec("BEGIN IMMEDIATE");
  const timings = [];
  await assert.rejects(f.startup.load({ onTiming: timing => timings.push(timing) }),
    error => error.errcode === 5 && /database is locked/u.test(error.message));
  assert.equal(f.writer.isTransaction, true);
  assert.equal(f.hasFence(), false);
  assert.equal(timings.length, 1);
  assert.equal(timings[0].outcome, "error");
  assert.ok(timings[0].attempts > 1 && timings[0].contentionWaitMs > 0);
  assert.equal(f.startup.mutationDiagnostics().exhausted, 1);

  f.writer.exec("ROLLBACK");
  await f.startup.load();
  assert.deepEqual(f.startup.hierarchy(), f.before);
  assert.equal(f.hasFence(), true);
});


test("Workspace catalog startup rolls back schema work on a non-contention error", async t => {
  const f = await oldCatalogWithMissingFence(t);
  f.writer.exec(`
    DROP TRIGGER hub_workspaces_no_reuse_after_permanent_delete;
    CREATE TRIGGER fixture_refuses_catalog_version BEFORE UPDATE ON hub_workspace_catalog_meta
    WHEN OLD.key = 'schema_version'
    BEGIN SELECT RAISE(ABORT, 'fixture schema refusal'); END;
  `);
  const schema = () => f.writer.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type,name").all();
  const before = schema();
  const timings = [];
  await assert.rejects(f.startup.load({ onTiming: timing => timings.push(timing) }), /fixture schema refusal/u);
  assert.deepEqual(schema(), before);
  assert.equal(f.hasFence(), false);
  assert.equal(timings.length, 1);
  assert.equal(timings[0].attempts, 1);
  assert.equal(timings[0].outcome, "error");
  assert.equal(f.writer.prepare("PRAGMA quick_check").get().quick_check, "ok");
});

test("Workspace catalog startup preserves the SQLite error after automatic data rollback", async t => {
  const f = await oldCatalogWithMissingFence(t);
  f.writer.exec(`
    UPDATE hub_workspaces SET name = 'Experiments' WHERE system_key = 'experiments';
    CREATE TRIGGER fixture_refuses_legacy_name BEFORE UPDATE OF name ON hub_workspaces
    WHEN OLD.system_key = 'experiments' AND NEW.name = 'Other'
    BEGIN SELECT RAISE(ROLLBACK, 'fixture legacy name refusal'); END;
  `);
  const rows = () => f.writer.prepare("SELECT id, name FROM hub_workspaces ORDER BY id").all();
  const before = rows();
  const timings = [];
  await assert.rejects(f.startup.load({ onTiming: timing => timings.push(timing) }),
    error => error.errcode === 1811 && error.message === "fixture legacy name refusal");
  assert.deepEqual(rows(), before);
  assert.equal(timings[0]?.attempts, 1);
  assert.equal(timings[0]?.outcome, "error");
  assert.equal(f.writer.prepare("PRAGMA quick_check").get().quick_check, "ok");
  assert.deepEqual(f.writer.prepare("PRAGMA foreign_key_check").all(), []);
  f.writer.exec("DROP TRIGGER fixture_refuses_legacy_name");
  await f.startup.load();
  assert.deepEqual(f.startup.hierarchy(), f.before);
});

test("an automatic SQLite rollback unwinds nested catalog savepoints without masking the error", async t => {
  const f = await oldCatalogWithMissingFence(t);
  await f.startup.load();
  const existing = f.startup.hierarchy().find(workspace => workspace.name === "Existing Workspace");
  f.writer.exec(`
    CREATE TRIGGER fixture_refuses_nested_name BEFORE UPDATE OF name ON hub_workspaces
    WHEN NEW.name = 'Refused name'
    BEGIN SELECT RAISE(ROLLBACK, 'fixture nested refusal'); END;
  `);
  assert.throws(() => f.startup.transaction(() => {
    f.startup.createWorkspace({ name: "Uncommitted outer Workspace" });
    f.startup.transaction(() => f.startup.renameWorkspace(existing.id, "Refused name"));
  }), error => error.errcode === 1811 && error.message === "fixture nested refusal");
  assert.deepEqual(f.startup.hierarchy(), f.before);
  f.startup.createWorkspace({ name: "After rollback" });
  assert.ok(f.startup.hierarchy().some(workspace => workspace.name === "After rollback"));
});

test('exact Thread resolution retains current binding and bounded display semantics', async (t) => {
  const store = await fixture(t);
  const first = store.createWorkspaceWithStream({ name: 'First' });
  const second = store.createWorkspaceWithStream({ name: 'Second' });
  const reference = { provider: 'codex', threadId: 'same-thread' };
  store.bindThread({ ...reference, streamId: first.stream.id, projectRoot: 'D:/Synthetic', source: 'created' });
  const expected = () => {
    const thread = store.thread(reference);
    const stream = store.stream(thread.streamId);
    const workspace = store.workspace(stream.workspaceId);
    return { workspaceId: workspace.id, workspaceName: workspace.name, workspaceKind: workspace.kind,
      streamId: stream.id, streamOrdinal: stream.ordinal, streamName: stream.name,
      streamDisplayName: stream.displayName, threadPosition: thread.position, thread };
  };
  assert.deepEqual(store.resolveThread(reference), expected());
  assert.equal(store.resolveThread(reference).streamDisplayName, '');
  const sibling = store.createStream({ workspaceId: first.workspace.id });
  assert.deepEqual(store.resolveThread(reference), expected());
  assert.equal(store.resolveThread(reference).streamDisplayName, `Stream ${first.stream.ordinal}`);
  store.archiveStream(sibling.id);
  assert.deepEqual(store.resolveThread(reference), expected());
  assert.equal(store.resolveThread(reference).streamDisplayName, '');
  store.renameStream(first.stream.id, 'Explicit');
  store.renameWorkspace(first.workspace.id, 'Renamed');
  assert.deepEqual(store.resolveThread(reference), expected());
  assert.equal(store.resolveThread(reference).streamDisplayName, 'Explicit');
  store.rebindThread(reference, { streamId: second.stream.id, source: 'migration' });
  assert.deepEqual(store.resolveThread(reference), expected());
  assert.equal(store.resolveThread(reference).workspaceId, second.workspace.id);
  assert.equal(store.resolveThread({ provider: 'claude', threadId: reference.threadId }), null);
  assert.equal(store.resolveThread({ provider: 'codex', threadId: 'absent' }), null);
  assert.throws(() => store.resolveThread({ provider: 'foreign', threadId: reference.threadId }), /invalid provider/);
});

test('Thread point resolution observes another SQLite owner without a binding cache', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agent-hub-thread-point-'));
  const databaseFile = path.join(directory, 'journal.sqlite');
  const owner = new WorkspaceCatalogStore({ databaseFile });
  const peer = new WorkspaceCatalogStore({ databaseFile });
  t.after(async () => { owner.close(); peer.close(); await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); });
  await owner.load(); await peer.load();
  const initial = owner.createWorkspaceWithStream({ name: 'Initial' });
  const target = owner.createWorkspaceWithStream({ name: 'Target' });
  const identity = { provider: 'codex', threadId: 'shared-identity' };
  owner.bindThread({ ...identity, streamId: initial.stream.id, source: 'created' });
  assert.equal(owner.resolveThread(identity).workspaceName, 'Initial');
  peer.renameWorkspace(initial.workspace.id, 'Renamed externally');
  assert.equal(owner.resolveThread(identity).workspaceName, 'Renamed externally');
  peer.rebindThread(identity, { streamId: target.stream.id, source: 'migration' });
  const resolved = owner.resolveThread(identity);
  assert.equal(resolved.workspaceId, target.workspace.id);
  assert.equal(resolved.streamId, target.stream.id);
  assert.deepEqual(resolved.thread, owner.thread(identity));
  assert.equal(owner.resolveThread({ provider: 'claude', threadId: identity.threadId }), null);
});

test("nested catalog rollback preserves outer writes and the outer transaction remains usable", async (t) => {
  const store = await fixture(t);
  const failure = new Error("inner operation failed");
  await store.runMutation(() => store.transaction(() => {
    const kept = store.createWorkspaceWithStream({ name: "Kept" });
    assert.throws(() => store.transaction(() => {
      store.createWorkspaceWithStream({ name: "Discarded" });
      throw failure;
    }), (error) => error === failure);
    store.createStream({ workspaceId: kept.workspace.id, name: "After inner refusal" });
  }));
  assert.equal(store.hierarchy().some((workspace) => workspace.name === "Discarded"), false);
  const kept = store.hierarchy().find((workspace) => workspace.name === "Kept");
  assert.equal(kept.streams.length, 2);
  // Depth and SQLite ownership are released after the outer commit.
  store.createWorkspaceWithStream({ name: "Next transaction" });
  assert.equal(store.hierarchy().some((workspace) => workspace.name === "Next transaction"), true);
});

test("outer catalog refusal rolls back completed nested mutations together", async (t) => {
  const store = await fixture(t);
  const before = store.hierarchy();
  await assert.rejects(store.runMutation(() => store.transaction(() => {
    store.createWorkspaceWithStream({ name: "Must roll back" });
    throw new Error("outer operation failed");
  })), /outer operation failed/u);
  assert.deepEqual(store.hierarchy(), before);
  store.createWorkspaceWithStream({ name: "Recovered" });
  assert.equal(store.hierarchy().some((workspace) => workspace.name === "Recovered"), true);
});



test("Workspace mutation queue retries real SQLite contention and keeps timers responsive", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-workspace-contention-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  const store = new WorkspaceCatalogStore({ databaseFile });
  await store.load();
  const workspace = store.createWorkspace({ name: "Before contention" });
  const blocker = new DatabaseSync(databaseFile);
  blocker.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
  let timerFired = false;
  const timer = setTimeout(() => {
    timerFired = true;
    blocker.exec("COMMIT");
  }, 60);
  t.after(async () => {
    clearTimeout(timer);
    try { blocker.exec("ROLLBACK"); } catch {}
    blocker.close();
    store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const updated = await store.runMutation(
    () => store.renameWorkspace(workspace.id, "After contention"),
    { requestId: "workspace-contention", timeoutMs: 1_000 },
  );
  assert.equal(timerFired, true);
  assert.equal(updated.name, "After contention");
  assert.ok(store.mutationDiagnostics().retries > 0);
});

test("Workspace archive hides hierarchy, restores intact, and never expires", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-workspace-archive-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  let nowMs = 1_700_000_000_000;
  let id = 0;
  const store = new WorkspaceCatalogStore({
    databaseFile,
    now: () => nowMs,
    idFactory: () => `archive-id-${++id}`,
  });
  await store.load();
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const workspace = store.createWorkspace({ name: "Удалённый проект" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "Основной" });
  store.bindThread({ provider: "codex", threadId: "thread-1", streamId: stream.id });

  const archived = store.archiveWorkspace(workspace.id);
  assert.equal(archived.archivedAtMs, nowMs);
  assert.equal(archived.purgeAfterMs, null);
  assert.equal(store.hierarchy().some((item) => item.id === workspace.id), false);
  assert.deepEqual(store.archivedWorkspaces().map((item) => ({
    id: item.id,
    streamCount: item.streamCount,
    threadCount: item.threadCount,
  })), [{ id: workspace.id, streamCount: 1, threadCount: 1 }]);
  assert.equal(store.assignCatalogEntries([{
    provider: "codex",
    threadId: "thread-1",
    title: "Скрытый чат",
  }]).length, 0);

  nowMs += 365 * 24 * 60 * 60 * 1000;
  assert.equal(store.restoreWorkspace(workspace.id).archivedAtMs, null);
  assert.equal(store.hierarchy().find((item) => item.id === workspace.id).streams[0].threads.length, 1);

  store.archiveWorkspace(workspace.id);
  nowMs += 365 * 24 * 60 * 60 * 1000;
  assert.deepEqual(store.archivedWorkspaces().map((item) => item.id), [workspace.id]);
  assert.equal(store.workspace(workspace.id).id, workspace.id);
  assert.equal(store.stream(stream.id).id, stream.id);
  assert.equal(store.thread({ provider: "codex", threadId: "thread-1" }).threadId, "thread-1");
});

test("startup cancels every legacy archive purge deadline before projection", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-workspace-archive-migration-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  let store = new WorkspaceCatalogStore({ databaseFile, now: () => 100 });
  await store.load();
  const workspace = store.createWorkspace({ name: "Legacy archive" });
  store.archiveWorkspace(workspace.id);
  store.close();
  const raw = new DatabaseSync(databaseFile);
  raw.prepare("UPDATE hub_workspaces SET purge_after_ms = 50 WHERE id = ?").run(workspace.id);
  raw.exec(`CREATE INDEX IF NOT EXISTS hub_workspaces_archive_expiry_idx
    ON hub_workspaces(purge_after_ms) WHERE archived_at_ms IS NOT NULL`);
  raw.close();
  store = new WorkspaceCatalogStore({ databaseFile, now: () => 1_000 });
  await store.load();
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  assert.equal(store.workspace(workspace.id).purgeAfterMs, null);
  assert.deepEqual(store.archivedWorkspaces().map((item) => item.id), [workspace.id]);
  const migrated = new DatabaseSync(databaseFile);
  assert.equal(migrated.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'hub_workspaces_archive_expiry_idx'",
  ).get(), undefined);
  migrated.close();
});

test("permanent delete requires archive and exact current name and is idempotent", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ id: "workspace-delete", name: "Exact name" });
  store.createStream({ workspaceId: workspace.id });
  assert.throws(
    () => store.deleteArchivedWorkspace(workspace.id, workspace.name),
    /must be archived/u,
  );
  store.archiveWorkspace(workspace.id);
  assert.throws(
    () => store.deleteArchivedWorkspace(workspace.id, "Wrong name"),
    /confirmation name does not match/u,
  );
  assert.deepEqual(store.deleteArchivedWorkspace(workspace.id, workspace.name), {
    id: workspace.id,
    name: workspace.name,
    deleted: true,
  });
  assert.deepEqual(store.deleteArchivedWorkspace(workspace.id, workspace.name), {
    id: workspace.id,
    name: workspace.name,
    deleted: true,
  });
  assert.equal(store.workspace(workspace.id), null);
  assert.throws(
    () => store.createWorkspace({ id: workspace.id, name: "Replacement" }),
    /identity was permanently deleted/u,
  );
});

test("Task attachment and permanent delete serialize without orphan or false success", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-workspace-task-delete-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  const catalog = new WorkspaceCatalogStore({ databaseFile });
  await catalog.load();
  const taskBoard = new TaskBoardStore({ databaseFile });
  const layout = new DatabaseSync(databaseFile);
  t.after(async () => {
    layout.close();
    taskBoard.close();
    catalog.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const seedLayout = (workspaceId, position) => {
    layout.prepare(`
      INSERT INTO hub_board_workspace_order (workspace_id, position, updated_at_ms)
      VALUES (?, ?, 1)
    `).run(workspaceId, position);
    layout.prepare(`
      INSERT INTO hub_board_column_order (column_id, position, updated_at_ms)
      VALUES (?, ?, 1)
    `).run(workspaceId, position);
  };
  const layoutRows = (workspaceId) => ({
    legacy: layout.prepare(
      "SELECT position FROM hub_board_workspace_order WHERE workspace_id = ?",
    ).get(workspaceId)?.position ?? null,
    current: layout.prepare(
      "SELECT position FROM hub_board_column_order WHERE column_id = ?",
    ).get(workspaceId)?.position ?? null,
  });
  const attached = catalog.createWorkspace({ id: "workspace-attached", name: "Attached" });
  catalog.archiveWorkspace(attached.id);
  seedLayout(attached.id, 5);
  taskBoard.create({ text: "Attached Task", bucket: "workspace", workspaceId: attached.id });
  assert.throws(
    () => catalog.deleteArchivedWorkspace(attached.id, attached.name),
    /связанные Dashboard Task/u,
  );
  assert.equal(catalog.workspace(attached.id).id, attached.id);
  assert.deepEqual(layoutRows(attached.id), { legacy: 5, current: 5 });

  const rollback = catalog.createWorkspace({ id: "workspace-rollback", name: "Rollback" });
  catalog.archiveWorkspace(rollback.id);
  seedLayout(rollback.id, 7);
  layout.exec(`
    CREATE TRIGGER block_workspace_layout_cleanup
    BEFORE DELETE ON hub_board_column_order
    WHEN OLD.column_id = 'workspace-rollback'
    BEGIN
      SELECT RAISE(ABORT, 'layout cleanup blocked');
    END
  `);
  assert.throws(
    () => catalog.deleteArchivedWorkspace(rollback.id, rollback.name),
    /layout cleanup blocked/u,
  );
  assert.equal(catalog.workspace(rollback.id).id, rollback.id);
  assert.deepEqual(layoutRows(rollback.id), { legacy: 7, current: 7 });
  assert.equal(layout.prepare(
    "SELECT 1 FROM hub_workspace_deletion_fences WHERE workspace_id = ?",
  ).get(rollback.id), undefined);
  layout.exec("DROP TRIGGER block_workspace_layout_cleanup");

  const deleted = catalog.createWorkspace({ id: "workspace-deleted-first", name: "Deleted first" });
  catalog.archiveWorkspace(deleted.id);
  seedLayout(deleted.id, 10_000);
  assert.equal(catalog.deleteArchivedWorkspace(deleted.id, deleted.name).deleted, true);
  assert.deepEqual(layoutRows(deleted.id), { legacy: null, current: null });
  seedLayout(deleted.id, 20_000);
  assert.equal(catalog.deleteArchivedWorkspace(deleted.id, deleted.name).deleted, true);
  assert.deepEqual(layoutRows(deleted.id), { legacy: null, current: null });
  assert.throws(
    () => taskBoard.create({ text: "Late Task", bucket: "workspace", workspaceId: deleted.id }),
    /workspace was permanently deleted/u,
  );
  const future = catalog.createWorkspace({ id: "workspace-future", name: "Future" });
  taskBoard.moveColumn([attached.id, future.id], { columnId: future.id, beforeColumnId: "notes" });
  assert.ok(layoutRows(future.id).current < 100);
});

test("system Workspace cannot be archived", async (t) => {
  const store = await fixture(t);
  const system = store.ensureExperiments();
  assert.throws(() => store.archiveWorkspace(system.id), /cannot be archived/u);
  assert.throws(() => store.deleteArchivedWorkspace(system.id, system.name), /cannot be deleted/u);
});

test("workspace catalog revision is O(1) state that changes after a write", async (t) => {
  const store = await fixture(t);
  const initial = store.revision;

  store.hierarchy();
  assert.equal(store.revision, initial);
  store.createWorkspace({ name: "Revision boundary" });
  assert.ok(store.revision > initial);
});

test("workspace catalog read-only mode exposes hierarchy without running migrations", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-workspaces-read-only-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  let writer;
  let reader;
  try {
    writer = new WorkspaceCatalogStore({ databaseFile, now: () => 100 });
    await writer.load();
    const workspace = writer.createWorkspace({ name: "Read model" });
    const stream = writer.createStream({ workspaceId: workspace.id, name: "Queue" });
    writer.bindThread({
      provider: "codex",
      threadId: "10000000-0000-4000-8000-000000000020",
      streamId: stream.id,
      projectRoot: "D:/work",
    });
    writer.close();
    writer = null;

    reader = new WorkspaceCatalogStore({ databaseFile, readOnly: true });
    await reader.load();
    assert.equal(reader.revision, 0);
    assert.equal(
      reader.hierarchy().find((item) => item.id === workspace.id).streams[0].threads[0].threadId,
      "10000000-0000-4000-8000-000000000020",
    );
    assert.throws(
      () => reader.createWorkspace({ name: "Forbidden" }),
      /read.?only|attempt to write/iu,
    );
  } finally {
    writer?.close();
    reader?.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test("workspace catalog fails closed on a corrupt shared database", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-workspaces-corrupt-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  await writeFile(databaseFile, "not a sqlite database", "utf8");
  try {
    const store = new WorkspaceCatalogStore({ databaseFile });
    await assert.rejects(store.load(), /not a database/iu);
    assert.equal(await readFile(databaseFile, "utf8"), "not a sqlite database");
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test("Other is seeded once and cannot be renamed", async (t) => {
  const store = await fixture(t);
  const first = store.ensureExperiments();
  const second = store.ensureExperiments();
  assert.equal(first.id, second.id);
  assert.equal(first.name, "Other");
  assert.equal(first.kind, "system");
  assert.throws(() => store.renameWorkspace(first.id, "Other"), /cannot be renamed/u);
});

test("Workspace folder rename updates every member atomically and preserves settings", async (t) => {
  const store = await fixture(t);
  const first = store.createWorkspace({
    name: "Первый",
    settings: { catalogFolder: "Клиенты", workingDirectory: "first", taskPrefix: "ONE" },
  });
  const second = store.createWorkspace({
    name: "Второй",
    settings: { catalogFolder: "Клиенты", workingDirectory: "second" },
  });
  const untouched = store.createWorkspace({
    name: "Другой",
    settings: { catalogFolder: "Внутренние" },
  });
  store.archiveWorkspace(second.id);

  const folder = store.workspaceFolderCatalog().folders.find(item=>item.name === "Клиенты");
  const renamed = store.workspaceFolderCommand({ requestId: "rename-clients",action: "rename",
    payload: { folderId: folder.id,expectedRevision: folder.revision,name: " Заказчики " } });
  assert.equal(renamed.status,"succeeded");
  assert.equal(renamed.result.folder.name,"Заказчики");
  assert.equal(renamed.result.workspaceCount,2);
  assert.equal(store.workspace(first.id).settings.catalogFolder, "Заказчики");
  assert.equal(store.workspace(first.id).settings.workingDirectory, "first");
  assert.equal(store.workspace(first.id).settings.taskPrefix, "ONE");
  assert.equal(store.workspace(second.id).settings.catalogFolder, "Заказчики");
  assert.equal(store.workspace(second.id).settings.workingDirectory, "second");
  assert.equal(store.workspace(untouched.id).settings.catalogFolder, "Внутренние");
  const current = store.workspaceFolderCatalog().folders.find(item=>item.id === folder.id);
  const refused = store.workspaceFolderCommand({ requestId: "empty-folder-name",action: "rename",
    payload: { folderId: folder.id,expectedRevision: current.revision,name: "" } });
  assert.equal(refused.status,"rejected"); assert.equal(refused.error.code,"FOLDER_NAME_REQUIRED");
});

test("Workspace folder move preserves settings updated after a stale client snapshot", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({
    name: "Concurrent",
    settings: {
      catalogFolder: "Старая",
      workingDirectory: "old",
      taskPrefix: "RACE",
      releaseWorkflowEnabled: true,
    },
  });
  const staleClientSnapshot = structuredClone(workspace);

  store.workspaceFolderCommand({ requestId: "create-move-target", action: "create", payload: { name: "Клиенты" } });

  store.updateWorkspaceSettings(workspace.id, {
    ...workspace.settings,
    workingDirectory: "new-authoritative",
    concurrentMarker: "must-survive",
  });
  const from = store.workspaceFolderCatalog().folders.find(item=>item.name === staleClientSnapshot.settings.catalogFolder);
  const target = store.workspaceFolderCatalog().folders.find(item=>item.name === "Клиенты");
  assert.equal(store.workspaceFolderCommand({ requestId: "move-settings",action: "move",payload: {
    workspaceId: staleClientSnapshot.id,sourceFolderId: from.id,target: { id: target.id,revision: target.revision },
  } }).status,"succeeded");
  const moved = store.workspace(staleClientSnapshot.id);

  assert.deepEqual(moved.settings, {
    catalogFolder: "Клиенты",
    workingDirectory: "new-authoritative",
    taskPrefix: "RACE",
    releaseWorkflowEnabled: true,
    concurrentMarker: "must-survive",
  });
  assert.equal(store.workspaceFolderCommand({ requestId: "ungroup-settings",action: "move",payload: {
    workspaceId: staleClientSnapshot.id,sourceFolderId: target.id,target: null,
  } }).status,"succeeded");
  const ungrouped = store.workspace(staleClientSnapshot.id);
  assert.deepEqual(ungrouped.settings, {
    workingDirectory: "new-authoritative",
    taskPrefix: "RACE",
    releaseWorkflowEnabled: true,
    concurrentMarker: "must-survive",
  });
});

test("legacy Experiments name migrates to Other without replacing its Workspace", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-workspaces-other-migration-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  let store = new WorkspaceCatalogStore({ databaseFile, idFactory: () => "system-workspace" });
  await store.load();
  const originalId = store.ensureExperiments().id;
  store.close();

  const database = new DatabaseSync(databaseFile);
  database.prepare("UPDATE hub_workspaces SET name = 'Experiments' WHERE id = ?").run(originalId);
  database.close();

  store = new WorkspaceCatalogStore({ databaseFile });
  await store.load();
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const migrated = store.ensureExperiments();
  assert.equal(migrated.id, originalId);
  assert.equal(migrated.name, "Other");
});

test("Workspace comment is a persisted catalog property", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB", comment: "Сервер и клиенты" });
  assert.equal(workspace.comment, "Сервер и клиенты");
  assert.equal(store.updateWorkspaceComment(workspace.id, "Дашборд и интеграции").comment, "Дашборд и интеграции");
  assert.equal(store.hierarchy().find((item) => item.id === workspace.id).comment, "Дашборд и интеграции");
});

test("Workspace working directory is persisted in settings", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB" });
  const updated = store.updateWorkspaceSettings(workspace.id, {
    workingDirectory: "D:/work/AgentHub",
  });
  assert.deepEqual(updated.settings, {
    workingDirectory: "D:/work/AgentHub",
    taskPrefix: "",
    releaseWorkflowEnabled: false,
  });
  assert.deepEqual(
    store.hierarchy().find((item) => item.id === workspace.id).settings,
    updated.settings,
  );
});

test("Workspace Task prefix is persisted and validated", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB" });
  assert.equal(store.updateWorkspaceSettings(workspace.id, { taskPrefix: "HUB" }).settings.taskPrefix, "HUB");
  assert.throws(
    () => store.updateWorkspaceSettings(workspace.id, { taskPrefix: "-HUB" }),
    /Префикс Workspace/u,
  );
});

test("an empty Stream persists the settings for its future Thread", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB" });
  const stream = store.createStream({
    workspaceId: workspace.id,
    settings: { provider: "codex", model: "gpt-5", project: "D:/later" },
  });
  assert.deepEqual(stream.settings, { provider: "codex", model: "gpt-5", project: "D:/later" });
  const updated = store.updateStreamSettings(stream.id, {
    provider: "claude", model: "sonnet", autoApprove: false,
  });
  assert.deepEqual(updated.settings, { provider: "claude", model: "sonnet", autoApprove: false });
  assert.deepEqual(
    store.hierarchy().find((item) => item.id === workspace.id).streams[0].settings,
    updated.settings,
  );
});

test("archiving a Stream hides it without losing its Thread history", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "Old" });
  store.bindThread({ provider: "codex", threadId: "thread-old", streamId: stream.id });

  const archived = store.archiveStream(stream.id);

  assert.ok(archived.archivedAtMs);
  assert.deepEqual(store.threadsForStream(stream.id).map((thread) => thread.threadId), ["thread-old"]);
  assert.equal(
    store.hierarchy().find((item) => item.id === workspace.id).streams.length,
    0,
  );
  assert.deepEqual(store.assignCatalogEntries([{
    provider: "codex", threadId: "thread-old", projectRoot: "D:/work",
  }]), []);
  assert.equal(store.archiveStream(stream.id).archivedAtMs, archived.archivedAtMs);
});

test.skip("retired Workspace release registry ownership model", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB", settings: { releaseWorkflowEnabled: true } });
  const firstStream = store.createStream({ workspaceId: workspace.id, name: "One" });
  const secondStream = store.createStream({ workspaceId: workspace.id, name: "Two" });
  store.bindThread({ provider: "codex", threadId: "one", streamId: firstStream.id });
  store.bindThread({ provider: "codex", threadId: "two", streamId: secondStream.id });
  const first = store.recordReleaseChange({
    provider: "codex", threadId: "one", turnId: "turn-one", summary: "First",
    changedFiles: ["AgentHub/app.js", "AgentHub/server.mjs"], diffHash: "first",
  });
  const repeated = store.recordReleaseChange({
    provider: "codex", threadId: "one", turnId: "turn-one", summary: "First updated",
    changedFiles: ["AgentHub/app.js"], diffHash: "updated", status: "ready",
  });
  assert.equal(repeated.id, first.id);
  assert.equal(repeated.status, "ready");
  assert.equal(store.releaseChanges(workspace.id).length, 1);
  store.recordReleaseChange({
    provider: "codex", threadId: "one", turnId: "turn-one", summary: "Observed again",
    changedFiles: ["AgentHub/app.js"], diffHash: "again",
  });
  assert.equal(store.releaseChange({ provider: "codex", threadId: "one", turnId: "turn-one" }).status, "ready");
  const second = store.recordReleaseChange({
    provider: "codex", threadId: "two", turnId: "turn-two", summary: "Second",
    changedFiles: ["AgentHub/app.js"], diffHash: "second",
  });
  assert.deepEqual(second.files, []);
  assert.deepEqual(second.observedFiles, ["AgentHub/app.js"]);
  store.updateReleaseChangeFiles(second.id, ["AgentHub/app.js"]);
  const plan = store.releasePlan(workspace.id);
  assert.equal(plan.ready.length, 1);
  const registry = store.releaseRegistry(workspace.id, { limit: 1 });
  assert.equal(registry.total, 2);
  assert.equal(registry.changes.length, 1);
  assert.deepEqual(registry.counts, { draft: 1, ready: 1, blocked: 0, released: 0, discarded: 0 });
  assert.deepEqual(plan.conflicts, [{
    projectRoot: "",
    file: "AgentHub/app.js",
    changes: [
      { id: first.id, streamId: firstStream.id, status: "ready" },
      { id: second.id, streamId: secondStream.id, status: "draft" },
    ],
  }]);
  store.recordReleaseChange({
    provider: "codex", threadId: "two", turnId: "turn-two", summary: "Second isolated",
    changedFiles: ["AgentHub/other.js"], diffHash: "isolated",
  });
  store.updateReleaseChangeFiles(second.id, ["AgentHub/other.js"]);
  store.updateReleaseChangeStatus(second.id, "ready");
  assert.equal(store.releasePlan(workspace.id).conflicts.length, 0);
  assert.throws(() => store.updateReleaseChangeStatus(first.id, "released"), /reserved/u);
  const completed = store.completeRelease(workspace.id);
  assert.equal(completed.released.length, 2);
  assert.deepEqual(store.releaseChanges(workspace.id), []);
});

test("detached historical Threads remain resolvable but cannot become active", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-workspaces-detached-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  try {
    let store = new WorkspaceCatalogStore({ databaseFile, now: () => 100 });
    await store.load();
    const workspace = store.createWorkspace({ name: "Test secondary history" });
    const stream = store.createStream({ workspaceId: workspace.id });
    store.bindThread({
      provider: "codex",
      threadId: "production-thread",
      streamId: stream.id,
      projectRoot: "D:/production",
      source: "created",
    });
    store.close();

    const database = new DatabaseSync(databaseFile);
    database.prepare("UPDATE hub_threads SET detached_at_ms = ?").run(200);
    database.close();

    store = new WorkspaceCatalogStore({ databaseFile, now: () => 300 });
    await store.load();
    assert.equal(store.activeThread(stream.id), null);
    assert.equal(store.resolveThread({
      provider: "codex",
      threadId: "production-thread",
    }).thread.detachedAtMs, 200);
    store.bindThread({
      provider: "codex",
      threadId: "secondary-thread",
      streamId: stream.id,
      projectRoot: "D:/secondary",
      source: "rebirth",
    });
    assert.equal(store.activeThread(stream.id).threadId, "secondary-thread");
    assert.deepEqual(
      store.threadsForStream(stream.id).map((thread) => thread.threadId),
      ["production-thread", "secondary-thread"],
    );
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test.skip("retired Workspace release registry completion model", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB", settings: { releaseWorkflowEnabled: true } });
  const firstStream = store.createStream({ workspaceId: workspace.id, name: "One" });
  const secondStream = store.createStream({ workspaceId: workspace.id, name: "Two" });
  store.bindThread({ provider: "codex", threadId: "one", streamId: firstStream.id });
  store.bindThread({ provider: "codex", threadId: "two", streamId: secondStream.id });
  store.recordReleaseChange({
    provider: "codex", threadId: "one", turnId: "turn-one", changedFiles: ["AgentHub/app.js"], status: "ready",
  });
  store.recordReleaseChange({
    provider: "codex", threadId: "two", turnId: "turn-two", changedFiles: ["AgentHub/app.js"], status: "ready",
  });
  const plan = store.releasePlan(workspace.id);
  const evidence = {
    planRevision: plan.revision,
    expectedRevision: "abc",
    verificationSummary: "Integrated overlap verified",
    conflictsResolved: true,
  };
  assert.throws(
    () => store.completeRelease(workspace.id, { expectedPlanRevision: plan.revision, verificationEvidence: evidence }),
    /overlapping files/u,
  );
  assert.throws(
    () => store.completeRelease(workspace.id, { conflictsResolved: true }),
    /revision-bound verification evidence/u,
  );
  const completed = store.completeRelease(workspace.id, {
    expectedPlanRevision: plan.revision,
    verificationEvidence: evidence,
    conflictsResolved: true,
  });
  assert.equal(completed.released.length, 2);
});

test("Workspace events are ordered, cursor-based and idempotent by dedupe key", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "Events" });
  const first = store.recordWorkspaceEvent({
    workspaceId: workspace.id,
    streamId: stream.id,
    type: "task.updated",
    subjectId: "task-1",
    payload: { title: "First" },
    dedupeKey: "task-1:first",
  });
  const replay = store.recordWorkspaceEvent({
    workspaceId: workspace.id,
    streamId: stream.id,
    type: "task.updated",
    subjectId: "task-1",
    payload: { title: "Ignored replay" },
    dedupeKey: "task-1:first",
  });
  const second = store.recordWorkspaceEvent({
    workspaceId: workspace.id,
    type: "release.completed",
    payload: { changeIds: [] },
  });
  assert.equal(replay.sequence, first.sequence);
  assert.deepEqual(
    store.workspaceEvents(workspace.id, { afterSequence: first.sequence, limit: 10 })
      .map((event) => event.sequence),
    [second.sequence],
  );
});

test("Workspace catalog startup backfills old MCP receipts before indexing lock inventory", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-legacy-receipts-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const legacy = new DatabaseSync(databaseFile);
  try {
    legacy.exec(`
      CREATE TABLE hub_mcp_operations (
        request_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        stream_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_thread_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        arguments_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
        result_json TEXT,
        error_text TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        completed_at_ms INTEGER
      ) WITHOUT ROWID;
      INSERT INTO hub_mcp_operations
        (request_id, workspace_id, stream_id, provider, provider_thread_id, tool_name,
         arguments_hash, status, result_json, created_at_ms, completed_at_ms)
      VALUES ('retained-start', 'workspace-1', 'stream-1', 'codex', 'legacy-thread',
              'hub_task_start', 'retained-hash', 'succeeded', '{"saved":true}', 1, 2);
    `);
  } finally { legacy.close(); }

  for (const phase of ["first writable open", "cold reopen"]) {
    const catalog = new WorkspaceCatalogStore({ databaseFile });
    try {
      await catalog.load();
      const { requestId, status, receiptState, result } = catalog.mcpOperation("retained-start");
      assert.deepEqual({ requestId, status, receiptState, result }, {
        requestId: "retained-start",
        status: "succeeded",
        receiptState: "succeeded",
        result: { saved: true },
      }, phase);
      const database = new DatabaseSync(databaseFile, { readOnly: true });
      try {
        assert.ok(database.prepare(`
          SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'hub_mcp_lock_inventory_idx'
        `).get(), phase);
      } finally { database.close(); }
    } finally { catalog.close(); }
  }
});

test("Task execution reads seek live and interrupted receipts after upgrade and reopen", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-execution-index-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  const initial = new WorkspaceCatalogStore({ databaseFile });
  try { await initial.load(); }
  finally { initial.close(); }
  const writer = new DatabaseSync(databaseFile);
  t.after(async () => {
    writer.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  writer.exec("DROP INDEX IF EXISTS hub_task_execution_pending_idx; DROP INDEX IF EXISTS hub_task_cancel_requested_idx");
  const insert = writer.prepare(`INSERT INTO hub_mcp_operations
    (request_id, actor_kind, tool_name, arguments_hash, status, receipt_state, created_at_ms, task_execution_json)
    VALUES (?, 'authenticated-user', 'hub_task_status_update', 'hash', ?, ?, ?, ?)`);
  function add(id, state, time, taskId = "target", cancellation = null) {
    insert.run(id, ["unknown", "reconciling"].includes(state) ? "pending" : state, state, time,
      JSON.stringify({ protocol: "task-operation-interruption-v1", taskId, taskWorkspaceId: null, cancellation }));
  }
  add("done", "succeeded", 1);
  add("failure", "failed", 2);
  add("other", "pending", 3, "other", { phase: "requested" });
  add("stopped", "failed", 4, "target", { phase: "stopped" });
  add("unknown", "unknown", 3);
  add("recovering", "reconciling", 3);
  add("active", "pending", 5);

  const expected = ["recovering", "unknown", "stopped", "active"];
  for (const phase of ["before upgrade", "upgrade", "reopen"]) {
    const readOnly = phase === "before upgrade";
    const catalog = new WorkspaceCatalogStore({ databaseFile, readOnly });
    try {
      await catalog.load();
      const prepare = DatabaseSync.prototype.prepare;
      const plans = [];
      const capture = t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
        plans.push(...prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all("target"));
        return prepare.call(this, sql);
      });
      let rows;
      try {
        rows = catalog.taskOperationExecutions("target");
        assert.equal(catalog.hasRequestedTaskCancellation("target"), phase === "reopen");
        assert.equal(catalog.hasRequestedTaskCancellation("other"), true);
      }
      finally { capture.mock.restore(); }
      assert.deepEqual(rows.map(row => row.requestId), expected, phase);
      if (readOnly) continue;
      assert.ok(plans.some(({ detail }) => detail.includes("hub_task_cancel_requested_idx")), JSON.stringify(plans));
      assert.ok(plans.some(({ detail }) => detail.includes("SEARCH hub_mcp_operations USING INDEX hub_task_execution_pending_idx")),
        JSON.stringify(plans));
      if (phase === "upgrade") {
        writer.exec(`UPDATE hub_mcp_operations SET receipt_state='succeeded', status='succeeded' WHERE request_id='active';
          UPDATE hub_mcp_operations SET task_execution_json=json_set(task_execution_json,
            '$.cancellation', json_object('phase', 'requested')) WHERE request_id='failure'`);
        expected.pop();
        expected.unshift("failure");
      }
      assert.equal(catalog.hasRequestedTaskCancellation("target"), true);
      const updated = catalog.taskOperationExecutions("target");
      assert.deepEqual(updated.map(row => row.requestId), expected);
      assert.equal(updated[0].taskExecution.cancellation.phase, "requested");
    } finally { catalog.close(); }
  }
});

test("MCP mutation audit is idempotent and scoped to its Workspace", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB" });
  const otherWorkspace = store.createWorkspace({ name: "Other project" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "MCP" });
  const operation = {
    requestId: "request-1",
    workspaceId: workspace.id,
    streamId: stream.id,
    provider: "codex",
    threadId: "thread-1",
    toolName: "hub_task_update",
    argumentsHash: "hash-1",
  };

  assert.equal(store.beginMcpOperation(operation).replayed, false);
  assert.equal(store.beginMcpOperation(operation).replayed, true);
  store.completeMcpOperation(operation.requestId, { taskId: "task-1" });
  assert.deepEqual(store.beginMcpOperation(operation).result, { taskId: "task-1" });
  assert.equal(store.mcpOperation(operation.requestId).status, "succeeded");
  assert.equal(store.mcpOperation("missing-request"), null);
  assert.equal(store.mcpOperations(workspace.id).length, 1);
  assert.equal(store.mcpOperations(otherWorkspace.id).length, 0);
  assert.throws(
    () => store.beginMcpOperation({ ...operation, argumentsHash: "hash-2" }),
    /already used/u,
  );
});

test("MCP receipt stays successful when the returned payload exceeds one MiB", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "MCP" });
  const operation = {
    requestId: "large-result", workspaceId: workspace.id, streamId: stream.id,
    provider: "codex", threadId: "thread-1", toolName: "hub_task_update", argumentsHash: "hash-large",
  };
  store.beginMcpOperation(operation);
  store.completeMcpOperation(operation.requestId, { payload: "x".repeat(1024 * 1024 + 1) });
  const receipt = store.beginMcpOperation(operation);
  assert.equal(receipt.status, "succeeded");
  assert.equal(receipt.result.receiptCompacted, true);
  assert.equal(receipt.result.outcome, "succeeded");
});

test("crash-after-begin receipt becomes explicit unknown instead of blind replay", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "MCP" });
  const operation = {
    requestId: "crash-after-begin", workspaceId: workspace.id, streamId: stream.id,
    provider: "codex", threadId: "thread-1", toolName: "hub_task_update", argumentsHash: "hash-crash",
  };
  assert.equal(store.beginMcpOperation(operation).replayed, false);
  assert.equal(store.beginMcpOperation(operation).replayed, true);
  store.markMcpOperationUnknown(operation.requestId, new Error("authoritative readback unavailable"));
  const receipt = store.beginMcpOperation(operation);
  assert.equal(receipt.status, "unknown");
  assert.match(receipt.error, /readback unavailable/u);
});

test("operator reconciliation terminalizes only the exact unknown receipt by CAS", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "Release Manager" });
  const operation = {
    requestId: "unknown-workflow", workspaceId: workspace.id, streamId: stream.id,
    provider: "codex", threadId: "thread-1", toolName: "hub_task_status_update", argumentsHash: "hash-workflow",
  };
  store.beginMcpOperation(operation);
  store.markMcpOperationUnknown(operation.requestId, new Error("process tree unproven"));
  const settled = store.completeUnknownMcpOperation(operation.requestId, {
    workspaceId: workspace.id,
    toolName: operation.toolName,
    result: { task: { id: "task-1" } },
    reconciliation: { guardId: "guard-1", proof: { kind: "system-restart-after-guard" } },
  });
  assert.equal(settled.status, "succeeded");
  assert.equal(settled.receiptState, "succeeded");
  assert.equal(settled.result.task.id, "task-1");
  assert.equal(settled.result.operatorReconciliation.guardId, "guard-1");
  assert.throws(() => store.completeUnknownMcpOperation(operation.requestId, {
    workspaceId: workspace.id,
    toolName: operation.toolName,
    result: {},
    reconciliation: {},
  }), /receipt state does not match/u);

  const failedOperation = { ...operation, requestId: "unknown-workflow-failed" };
  store.beginMcpOperation(failedOperation);
  store.markMcpOperationUnknown(failedOperation.requestId, new Error("process tree unproven"));
  const failed = store.failUnknownMcpOperation(failedOperation.requestId, {
    workspaceId: workspace.id,
    toolName: failedOperation.toolName,
    error: new Error("authoritative failure"),
    reconciliation: { detail: "x".repeat(70 * 1024) },
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.result.receiptCompacted, true);
  assert.equal(failed.result.outcome, "failed");
});

test("MCP audit resolves only exact successful interstream message provenance", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "Release Manager" });
  const operation = {
    requestId: "assignment-1",
    workspaceId: workspace.id,
    streamId: stream.id,
    provider: "codex",
    threadId: "thread-release-manager",
    toolName: "hub_task_start",
    argumentsHash: "a".repeat(64),
  };
  store.beginMcpOperation(operation);
  assert.equal(store.interstreamOriginForClientMessage("mcp:assignment-1"), null);
  assert.throws(
    () => store.completeMcpOperation(operation.requestId, { task: { id: "task-1" } }),
    /no admitted content hash/u,
  );
  const rawMessage = createInterstreamMessage({
    workspaceId: workspace.id,
    workspaceName: "Agent HUB",
    streamId: stream.id,
    streamName: "Release Manager",
    provider: "codex",
    sourceThreadId: "thread-release-manager",
    requestId: "assignment-1",
    text: "Начать работу",
  });
  const contentHash = interstreamAuditContentHash(rawMessage);
  store.bindMcpOperationInterstreamContentHash(operation.requestId, contentHash);
  assert.throws(
    () => store.bindMcpOperationInterstreamContentHash(operation.requestId, "b".repeat(64)),
    /does not match the original admission/u,
  );
  store.completeMcpOperation(operation.requestId, { task: { id: "task-1" } });

  assert.deepEqual(store.interstreamOriginForClientMessage("mcp:assignment-1"), {
    kind: "interstream",
    workspaceId: workspace.id,
    workspaceName: "Agent HUB",
    streamId: stream.id,
    streamName: "Release Manager",
    provider: "codex",
    sourceThreadId: "thread-release-manager",
    requestId: "assignment-1",
    origin: {
      kind: "interstream",
      workspaceId: workspace.id,
      workspaceName: "Agent HUB",
      streamId: stream.id,
      streamName: "Release Manager",
      provider: "codex",
      sourceThreadId: "thread-release-manager",
      requestId: "assignment-1",
    },
    toolName: "hub_task_start",
    argumentsHash: "a".repeat(64),
    contentHash,
  });
  assert.equal(store.interstreamOriginForClientMessage("assignment-1"), null);
  assert.equal(store.interstreamOriginForClientMessage("mcp:missing"), null);
});

test("exact Task launch cancellation terminalizes an unknown receipt without a replay lease", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "Release Manager" });
  const operation = {
    requestId: "stuck-launch",
    workspaceId: workspace.id,
    streamId: stream.id,
    provider: "codex",
    threadId: "thread-release-manager",
    toolName: "hub_task_start",
    argumentsHash: "a".repeat(64),
  };
  store.beginMcpOperation(operation);
  store.beginMcpOperationReconciliation(operation.requestId);
  store.markMcpOperationUnknown(operation.requestId, new Error("startup cannot replay a prepared launch"));

  const cancelled = store.cancelMcpOperation(operation.requestId, {
    taskId: "task-1",
    cancellationRequestId: "cancel-stuck-launch",
  });
  assert.equal(cancelled.status, "failed");
  assert.deepEqual(cancelled.result, {
    cancelled: true,
    taskId: "task-1",
    cancellationRequestId: "cancel-stuck-launch",
  });
  assert.match(cancelled.error, /cancelled by exact reconciliation/u);
  assert.deepEqual(store.cancelMcpOperation(operation.requestId, {
    taskId: "task-1",
    cancellationRequestId: "later-cancel-retry",
  }), cancelled);
  assert.throws(
    () => store.cancelMcpOperation(operation.requestId, {
      taskId: "task-2",
      cancellationRequestId: "wrong-task-cancel",
    }),
    /not cancellable/u,
  );
  assert.equal(store.beginMcpOperation(operation).status, "failed");

  const admitted = { ...operation, requestId: "admitted-launch" };
  store.beginMcpOperation(admitted);
  store.bindMcpOperationInterstreamContentHash(admitted.requestId, "b".repeat(64));
  assert.throws(() => store.cancelMcpOperation(admitted.requestId, {
    taskId: "task-2",
    cancellationRequestId: "cancel-admitted-launch",
  }), /admitted interstream content/u);
});

test.skip("retired release registry same-Stream overlap model", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB", settings: { releaseWorkflowEnabled: true } });
  const stream = store.createStream({ workspaceId: workspace.id, name: "One" });
  store.bindThread({ provider: "codex", threadId: "one", streamId: stream.id });
  for (const turnId of ["turn-one", "turn-two"]) {
    const change = store.recordReleaseChange({
      provider: "codex", threadId: "one", turnId,
      changedFiles: ["AgentHub/app.js"],
    });
    store.updateReleaseChangeStatus(change.id, "ready");
  }
  assert.deepEqual(store.releasePlan(workspace.id).conflicts, []);
});

test.skip("retired release registry changelog ownership model", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB", settings: { releaseWorkflowEnabled: true } });
  const firstStream = store.createStream({ workspaceId: workspace.id, name: "One" });
  const secondStream = store.createStream({ workspaceId: workspace.id, name: "Two" });
  store.bindThread({ provider: "codex", threadId: "one", streamId: firstStream.id });
  store.bindThread({ provider: "codex", threadId: "two", streamId: secondStream.id });
  for (const [threadId, turnId, source] of [
    ["one", "turn-one", "AgentHub/one.mjs"],
    ["two", "turn-two", "AgentHub/two.mjs"],
  ]) {
    store.recordReleaseChange({
      provider: "codex",
      threadId,
      turnId,
      projectRoot: "D:/VSC_Tyrael",
      changedFiles: [source, "Utilities/CHANGELOG.md"],
      status: "ready",
    });
  }

  assert.deepEqual(store.releasePlan(workspace.id).conflicts, []);
});

test.skip("retired release registry path conflict model", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB", settings: { releaseWorkflowEnabled: true } });
  const firstStream = store.createStream({ workspaceId: workspace.id, name: "One" });
  const secondStream = store.createStream({ workspaceId: workspace.id, name: "Two" });
  store.bindThread({ provider: "codex", threadId: "one", streamId: firstStream.id });
  store.bindThread({ provider: "codex", threadId: "two", streamId: secondStream.id });
  store.recordReleaseChange({
    provider: "codex", threadId: "one", turnId: "turn-one", projectRoot: "D:/VSC_Tyrael",
    changedFiles: ["Utilities/AgentHub/src/../src/app.mjs"], status: "ready",
  });
  store.recordReleaseChange({
    provider: "codex", threadId: "two", turnId: "turn-two", projectRoot: "d:\\vsc_tyrael\\utilities",
    changedFiles: ["AgentHub\\src\\app.mjs"], status: "ready",
  });

  assert.equal(store.releasePlan(workspace.id).conflicts.length, 1);
});

test.skip("retired release registry immutable payload model", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB", settings: { releaseWorkflowEnabled: true } });
  const stream = store.createStream({ workspaceId: workspace.id, name: "One" });
  store.bindThread({ provider: "codex", threadId: "one", streamId: stream.id });
  const draft = store.recordReleaseChange({
    provider: "codex", threadId: "one", turnId: "turn-one", summary: "Draft",
    changedFiles: ["AgentHub/first.mjs"], diffHash: "first",
  });
  assert.deepEqual(draft.files, []);
  assert.deepEqual(draft.observedFiles, ["AgentHub/first.mjs"]);
  assert.throws(() => store.updateReleaseChangeStatus(draft.id, "ready"), /explicit file selection/u);
  store.updateReleaseChangeFiles(draft.id, ["AgentHub/first.mjs"]);
  const ready = store.updateReleaseChangeStatus(draft.id, "ready");
  const observed = store.recordReleaseChange({
    provider: "codex", threadId: "one", turnId: "turn-one", summary: "Changed after ready",
    changedFiles: ["AgentHub/second.mjs"], diffHash: "second",
  });
  assert.deepEqual(observed.files, ["AgentHub/first.mjs"]);
  assert.equal(observed.summary, "Draft");
  assert.equal(observed.diffHash, "first");
  assert.equal(observed.revision, ready.revision);

  const plan = store.releasePlan(workspace.id);
  store.completeRelease(workspace.id, {
    expectedPlanRevision: plan.revision,
    verificationEvidence: {
      planRevision: plan.revision,
      expectedRevision: "abc",
      verificationSummary: "Published and smoke-tested",
    },
  });
  assert.throws(() => store.updateReleaseChangeStatus(draft.id, "draft"), /immutable/u);
  const released = store.recordReleaseChange({
    provider: "codex", threadId: "one", turnId: "turn-one", summary: "Changed after release",
    changedFiles: ["AgentHub/third.mjs"], diffHash: "third",
  });
  assert.equal(released.status, "released");
  assert.deepEqual(released.files, ["AgentHub/first.mjs"]);
});

test.skip("retired release registry plan CAS model", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB", settings: { releaseWorkflowEnabled: true } });
  const stream = store.createStream({ workspaceId: workspace.id, name: "One" });
  store.bindThread({ provider: "codex", threadId: "one", streamId: stream.id });
  const first = store.recordReleaseChange({
    provider: "codex", threadId: "one", turnId: "turn-one", changedFiles: ["AgentHub/first.mjs"], status: "ready",
  });
  const verifiedPlan = store.releasePlan(workspace.id);
  store.recordReleaseChange({
    provider: "codex", threadId: "one", turnId: "turn-two", changedFiles: ["AgentHub/second.mjs"], status: "ready",
  });

  assert.throws(
    () => store.completeRelease(workspace.id, {
      expectedPlanRevision: verifiedPlan.revision,
      verificationEvidence: {
        planRevision: verifiedPlan.revision,
        expectedRevision: "abc",
        verificationSummary: "Published and smoke-tested",
      },
    }),
    /revision conflict/u,
  );
  assert.equal(store.releaseChange({ provider: "codex", threadId: "one", turnId: "turn-one" }).status, "ready");
  assert.equal(first.status, "ready");
});

test.skip("retired release registry schema migration", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-workspaces-legacy-release-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  const database = new DatabaseSync(databaseFile);
  database.exec(`
    CREATE TABLE hub_workspaces (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, system_key TEXT UNIQUE,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, settings_json TEXT NOT NULL DEFAULT '{}'
    ) WITHOUT ROWID;
    CREATE TABLE hub_streams (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, ordinal INTEGER NOT NULL, name TEXT,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, archived_at_ms INTEGER
    ) WITHOUT ROWID;
    CREATE TABLE hub_release_changes (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, stream_id TEXT NOT NULL, provider TEXT NOT NULL,
      provider_thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, project_root TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '', files_json TEXT NOT NULL DEFAULT '[]', diff_hash TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
      UNIQUE (provider, provider_thread_id, turn_id)
    ) WITHOUT ROWID;
    INSERT INTO hub_workspaces VALUES ('workspace', 'Legacy', 'user', NULL, 1, 1, '{}');
    INSERT INTO hub_streams VALUES ('stream', 'workspace', 1, 'Legacy', 1, 1, NULL);
    INSERT INTO hub_release_changes VALUES (
      'change', 'workspace', 'stream', 'codex', 'thread', 'turn', 'D:/repo', 'Legacy',
      '["AgentHub/app.mjs"]', 'hash', 'ready', 1, 1
    );
  `);
  database.close();
  const store = new WorkspaceCatalogStore({ databaseFile });
  await store.load();
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  assert.equal(store.releasePlan("workspace").ready[0].revision, 1);
  assert.equal(store.releasePlan("workspace").ready[0].status, "ready");
  assert.deepEqual(store.changeSets("workspace"), []);
});





test.skip("retired destructive release registry discard", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB", settings: { releaseWorkflowEnabled: true } });
  const stream = store.createStream({ workspaceId: workspace.id, name: "S1" });
  store.bindThread({ provider: "codex", threadId: "thread", streamId: stream.id });
  store.recordReleaseChange({
    provider: "codex", threadId: "thread", turnId: "turn", changedFiles: ["AgentHub/app.js"],
  });
  store.recordChangeSetObservation({
    workspaceId: workspace.id,
    ownerStreamId: stream.id,
    generatedChangeSetId: "change-set",
    provider: "codex",
    threadId: "thread",
    turnId: "turn",
    files: ["AgentHub/app.js"],
  });

  const guarded = store.updateWorkspaceSettings(workspace.id, { releaseWorkflowEnabled: false });
  assert.equal(guarded.releaseWorkflowUpdate.requiresDiscardConfirmation, true);
  assert.equal(store.workspace(workspace.id).settings.releaseWorkflowEnabled, true);
  assert.equal(store.releaseRegistry(workspace.id).pendingTotal, 2);

  const disabled = store.updateWorkspaceSettings(
    workspace.id,
    { releaseWorkflowEnabled: false },
    { discardReleaseEntries: true },
  );
  assert.equal(disabled.settings.releaseWorkflowEnabled, false);
  assert.deepEqual(disabled.releaseWorkflowUpdate.discarded, {
    legacyCount: 1,
    changeSetCount: 1,
    total: 2,
  });
  assert.equal(store.releaseRegistry(workspace.id).pendingTotal, 0);
  assert.equal(store.releaseChange({ provider: "codex", threadId: "thread", turnId: "turn" }).status, "discarded");
  assert.equal(store.changeSet("change-set").status, "discarded");
  assert.equal(
    store.changeSetEvents("change-set").at(-1).payload.authorizationSource,
    "workspace-release-workflow",
  );
});



test("Release Manager role migrates once from legacy role or exact name without runtime fallback", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-release-manager-role-migration-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  let store = new WorkspaceCatalogStore({ databaseFile });
  await store.load();
  const workspace = store.createWorkspace({ name: "Agent HUB" });
  const byName = store.createStream({ workspaceId: workspace.id, name: "Architect" });
  const byRole = store.createStream({ workspaceId: workspace.id, name: "Release" });
  const regular = store.createStream({ workspaceId: workspace.id, name: "S1" });
  store.close();

  const database = new DatabaseSync(databaseFile);
  database.prepare("DELETE FROM hub_workspace_catalog_meta WHERE key IN ('architect_stream_settings_migrated_v1', 'release_manager_stream_settings_migrated_v1')").run();
  database.prepare("UPDATE hub_streams SET settings_json = ? WHERE id = ?")
    .run(JSON.stringify({ releaseRole: "architect" }), byRole.id);
  database.close();

  store = new WorkspaceCatalogStore({ databaseFile });
  await store.load();
  assert.equal(store.stream(byName.id).settings.releaseManager, true);
  assert.equal(store.stream(byRole.id).settings.releaseManager, true);
  assert.equal("architect" in store.stream(byRole.id).settings, false);
  assert.equal("releaseRole" in store.stream(byRole.id).settings, false);
  assert.equal(store.stream(regular.id).settings.releaseManager, undefined);
  const laterName = store.createStream({ workspaceId: workspace.id, name: "Release Manager" });
  assert.equal(laterName.settings.releaseManager, undefined);
  store.close();
});

test("role rename preserves disabled and explicit new settings across SQLite reopen", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-role-rename-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  let store = new WorkspaceCatalogStore({ databaseFile });
  await store.load();
  const workspace = store.createWorkspace({ name: "Roles" });
  const variants = [
    [{ architect: true, model: "kept" }, { releaseManager: true, model: "kept" }],
    [{ architect: false, teamLead: true }, { releaseManager: false, teamLead: true }],
    [{ architect: true, releaseManager: false }, { releaseManager: false }],
    [{ architect: false, releaseManager: true }, { releaseManager: true }],
  ].map(([old, expected], index) => ({ old, expected,
    id: store.createStream({ workspaceId: workspace.id, name: `Role ${index}` }).id }));
  store.close();
  const database = new DatabaseSync(databaseFile);
  database.prepare("DELETE FROM hub_workspace_catalog_meta WHERE key = 'release_manager_stream_settings_migrated_v1'").run();
  for (const item of variants) database.prepare("UPDATE hub_streams SET settings_json = ? WHERE id = ?")
    .run(JSON.stringify(item.old), item.id);
  database.close();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    store = new WorkspaceCatalogStore({ databaseFile });
    await store.load();
    for (const item of variants) assert.deepEqual(store.stream(item.id).settings, item.expected);
    store.close();
  }
});

test("Workspace and Stream developer rules keep versioned revisions", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "Rules" });

  assert.equal(store.workspaceDeveloperRules(workspace.id).content, "");
  assert.equal(store.updateWorkspaceDeveloperRules(workspace.id, "First").revision, 2);
  assert.equal(store.updateWorkspaceDeveloperRules(workspace.id, "Second").revision, 3);
  assert.equal(store.updateWorkspaceDeveloperRules(workspace.id, "Second").revision, 3);
  assert.equal(store.updateWorkspaceDeveloperRules(workspace.id, "").revision, 4);
  assert.equal(store.updateWorkspaceDeveloperRules(workspace.id, "").revision, 4);
  assert.equal(store.updateStreamDeveloperRules(stream.id, "Stream rule").revision, 1);
  assert.equal(store.workspaceDeveloperRules(workspace.id).content, "");
  assert.equal(store.streamDeveloperRules(stream.id).content, "Stream rule");
});

test("developer rules enforce a 32 KiB UTF-8 limit for each scope", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Limits" });
  const stream = store.createStream({ workspaceId: workspace.id });
  const allowed = "я".repeat(DEVELOPER_RULES_MAX_BYTES / 2);

  assert.equal(store.updateWorkspaceDeveloperRules(workspace.id, allowed).content, allowed);
  assert.throws(
    () => store.updateWorkspaceDeveloperRules(workspace.id, "overflow" + allowed),
    /exceed/u,
  );
  assert.throws(
    () => store.updateWorkspaceDeveloperRules(workspace.id, `${allowed}я`),
    /exceed/u,
  );
  assert.throws(
    () => store.updateStreamDeveloperRules(stream.id, `${allowed}я`),
    /exceed/u,
  );
});

test("moving a Stream changes inherited Workspace developer rules", async (t) => {
  const store = await fixture(t);
  const firstWorkspace = store.createWorkspace({ name: "First" });
  const secondWorkspace = store.createWorkspace({ name: "Second" });
  const moving = store.createStream({ workspaceId: firstWorkspace.id, name: "Moving" });
  store.createStream({ workspaceId: firstWorkspace.id, name: "Keep source" });
  store.bindThread({ provider: "codex", threadId: "thread-1", streamId: moving.id });
  store.updateWorkspaceDeveloperRules(firstWorkspace.id, "First workspace");
  store.updateWorkspaceDeveloperRules(secondWorkspace.id, "Second workspace");
  store.updateStreamDeveloperRules(moving.id, "Stream rule");

  assert.equal(
    store.developerRulesForStream(moving.id).workspace.content,
    "First workspace",
  );
  const inherited = store.developerRulesForThread({ provider: "codex", threadId: "thread-1" });
  assert.equal(inherited.workspace.content, "First workspace");
  assert.deepEqual(inherited.stream, store.streamDeveloperRules(moving.id));
  store.moveStream(moving.id, secondWorkspace.id);
  const effective = store.developerRulesForThread({ provider: "codex", threadId: "thread-1" });
  assert.equal(
    effective.workspace.content,
    "Second workspace",
  );
  assert.equal(effective.stream.content, "Stream rule");
});

test("hierarchy exposes current developer rules to clients", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Rules" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "Inherited" });
  store.updateWorkspaceDeveloperRules(workspace.id, "Workspace rule");
  store.updateStreamDeveloperRules(stream.id, "Stream rule");

  const hierarchy = store.hierarchy();
  assert.equal(hierarchy[0].developerRules.content, "Workspace rule");
  assert.equal(hierarchy[0].streams[0].developerRules.content, "Stream rule");
});

test("a Stream can be pinned first without replacing its siblings", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Ordered" });
  const first = store.createStream({ workspaceId: workspace.id, name: "First" });
  const pinned = store.createStream({ workspaceId: workspace.id, name: "Pinned" });
  const last = store.createStream({ workspaceId: workspace.id, name: "Last" });

  assert.equal(store.moveStreamToStart(pinned.id).ordinal, 1);
  assert.deepEqual(
    store.hierarchy().find((item) => item.id === workspace.id).streams.map((stream) => stream.id),
    [pinned.id, first.id, last.id],
  );
});

test("Stream order is persisted as contiguous server ordinals", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Ordered" });
  const first = store.createStream({ workspaceId: workspace.id, name: "First" });
  const second = store.createStream({ workspaceId: workspace.id, name: "Second" });
  const third = store.createStream({ workspaceId: workspace.id, name: "Third" });

  store.transaction(() => store.reorderStream(third.id, second.id));
  assert.deepEqual(
    store.hierarchy().find((item) => item.id === workspace.id).streams
      .map((stream) => [stream.id, stream.ordinal]),
    [[first.id, 1], [third.id, 2], [second.id, 3]],
  );

  store.transaction(() => store.reorderStream(first.id, null));
  assert.deepEqual(
    store.hierarchy().find((item) => item.id === workspace.id).streams
      .map((stream) => [stream.id, stream.ordinal]),
    [[third.id, 1], [second.id, 2], [first.id, 3]],
  );
});

test("Stream order cannot reference another Workspace", async (t) => {
  const store = await fixture(t);
  const firstWorkspace = store.createWorkspace({ name: "First" });
  const secondWorkspace = store.createWorkspace({ name: "Second" });
  const stream = store.createStream({ workspaceId: firstWorkspace.id });
  const foreign = store.createStream({ workspaceId: secondWorkspace.id });

  assert.throws(
    () => store.transaction(() => store.reorderStream(stream.id, foreign.id)),
    /before stream not found in workspace/u,
  );
  assert.equal(store.stream(stream.id).ordinal, 1);
});

test("legacy Workspace catalog gains the comment property without losing data", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-workspaces-legacy-comment-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  const database = new DatabaseSync(databaseFile);
  database.exec(`
    CREATE TABLE hub_workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      system_key TEXT UNIQUE,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      settings_json TEXT NOT NULL DEFAULT '{}'
    ) WITHOUT ROWID;
    INSERT INTO hub_workspaces
      (id, name, kind, system_key, created_at_ms, updated_at_ms, settings_json)
    VALUES ('legacy', 'Legacy', 'user', NULL, 1, 1, '{}');
  `);
  database.close();
  const store = new WorkspaceCatalogStore({ databaseFile });
  await store.load();
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  assert.equal(store.workspace("legacy").comment, "");
  assert.equal(store.updateWorkspaceComment("legacy", "После миграции").comment, "После миграции");
});

test("unknown Threads receive separate Streams in Other", async (t) => {
  const store = await fixture(t);
  const first = store.assignUnknownThread({ provider: "codex", threadId: "one" });
  const repeated = store.assignUnknownThread({ provider: "codex", threadId: "one" });
  const second = store.assignUnknownThread({ provider: "claude", threadId: "two" });
  assert.equal(first.streamId, repeated.streamId);
  assert.notEqual(first.streamId, second.streamId);
  assert.equal(first.workspaceName, "Other");
  assert.equal(second.streamOrdinal, 2);
});

test("a Stream keeps stable streamId across sequential provider Threads", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Agent HUB" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "Themes" });
  store.bindThread({ provider: "codex", threadId: "old", streamId: stream.id, source: "migration" });
  store.bindThread({ provider: "codex", threadId: "new", streamId: stream.id, source: "rebirth" });
  const oldThread = store.resolveThread({ provider: "codex", threadId: "old" });
  const newThread = store.resolveThread({ provider: "codex", threadId: "new" });
  assert.equal(oldThread.streamId, stream.id);
  assert.equal(newThread.streamId, stream.id);
  assert.equal(oldThread.threadPosition, 1);
  assert.equal(newThread.threadPosition, 2);
});

test("moving a Thread creates a new Stream and removes its empty old Stream", async (t) => {
  const store = await fixture(t);
  const firstWorkspace = store.createWorkspace({ name: "First" });
  const secondWorkspace = store.createWorkspace({ name: "Second" });
  const stream = store.createStream({ workspaceId: firstWorkspace.id });
  store.bindThread({ provider: "codex", threadId: "one", streamId: stream.id });
  const moved = store.moveThreadToNewStream(
    { provider: "codex", threadId: "one" },
    { workspaceId: secondWorkspace.id, streamName: "Moved" },
  );
  assert.equal(moved.workspaceId, secondWorkspace.id);
  assert.equal(moved.streamName, "Moved");
  assert.equal(store.stream(stream.id), null);
});

test("catalog discovery keeps unbound Threads in separate Other Streams", async (t) => {
  const store = await fixture(t);
  const input = [{ provider: "codex", threadId: "one", title: "Task" }];
  const first = store.assignCatalogEntries(input);
  const second = store.assignCatalogEntries(input);
  assert.deepEqual(first, second);
  assert.equal(first[0].workspaceName, "Other");
  assert.equal(first[0].workspaceKind, "system");
  assert.equal(first[0].streamName, null);
  assert.equal(first[0].streamDisplayName, "");
  assert.match(first[0].streamId, /^id-\d+$/u);
  assert.equal(store.hierarchy().some((item) => item.name === "Task"), false);
  assert.equal(store.hierarchy().find((item) => item.name === "Other").streams.length, 1);
});

test("catalog enrichment preserves automatic Other bindings", async (t) => {
  const store = await fixture(t);
  const automatic = store.assignUnknownThread({ provider: "codex", threadId: "one" });
  const [resolved] = store.assignCatalogEntries([{ provider: "codex", threadId: "one", title: "Old task" }]);
  assert.equal(resolved.workspaceName, "Other");
  assert.equal(resolved.workspaceKind, "system");
  assert.equal(resolved.streamId, automatic.streamId);
  assert.equal(store.hierarchy().find((item) => item.name === "Other").streams.length, 1);
});

test("catalog enrichment preserves explicit Other placement", async (t) => {
  const store = await fixture(t);
  const experiments = store.ensureExperiments();
  const stream = store.createStream({ workspaceId: experiments.id, name: "Intentional" });
  store.bindThread({ provider: "codex", threadId: "one", streamId: stream.id, source: "migration" });
  const [resolved] = store.assignCatalogEntries([{ provider: "codex", threadId: "one", title: "Task" }]);
  assert.equal(resolved.workspaceId, experiments.id);
  assert.equal(resolved.streamName, "Intentional");
});

test("catalog enrichment keeps user Workspace names stable after discovery", async (t) => {
  const store = await fixture(t);
  const workspace = store.createWorkspace({ name: "Original" });
  const stream = store.createStream({ workspaceId: workspace.id });
  store.bindThread({ provider: "codex", threadId: "one", streamId: stream.id, source: "created" });
  store.renameWorkspace(workspace.id, "Personal name");
  const [second] = store.assignCatalogEntries([{ provider: "codex", threadId: "one", title: "Provider changed" }]);
  assert.equal(second.workspaceName, "Personal name");
});

test("legacy task data survives the default one-Workspace-per-Thread upgrade", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-workspaces-legacy-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  const legacy = new DatabaseSync(databaseFile);
  legacy.exec(`
    CREATE TABLE task_read_model_tasks (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      project_root TEXT NOT NULL,
      title TEXT NOT NULL,
      PRIMARY KEY(provider, thread_id)
    ) WITHOUT ROWID;
    CREATE TABLE journal_records (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      record_json TEXT NOT NULL,
      PRIMARY KEY(provider, thread_id, turn_id)
    ) WITHOUT ROWID;
  `);
  legacy.prepare("INSERT INTO task_read_model_tasks VALUES (?, ?, ?, ?)")
    .run("codex", "old-one", "D:/repo", "Old one");
  legacy.prepare("INSERT INTO task_read_model_tasks VALUES (?, ?, ?, ?)")
    .run("claude", "old-two", "D:/repo", "Old two");
  legacy.prepare("INSERT INTO journal_records VALUES (?, ?, ?, ?)")
    .run("codex", "old-one", "turn-1", '{"answer":"preserved"}');
  legacy.close();

  let id = 0;
  const store = new WorkspaceCatalogStore({
    databaseFile,
    idFactory: () => `legacy-id-${++id}`,
  });
  await store.load();
  const assigned = store.assignCatalogEntries([
    { provider: "codex", threadId: "old-one", title: "Old one", projectRoot: "D:/repo" },
    { provider: "claude", threadId: "old-two", title: "Old two", projectRoot: "D:/repo" },
  ]);
  assert.deepEqual(assigned.map((item) => [item.workspaceName, item.streamName]), [
    ["Other", null],
    ["Other", null],
  ]);
  assert.equal(store.hierarchy().filter((item) => item.kind === "user").length, 0);
  assert.equal(store.hierarchy().find((item) => item.name === "Other").streams.length, 2);
  store.close();

  const verified = new DatabaseSync(databaseFile, { readOnly: true });
  assert.equal(verified.prepare("SELECT COUNT(*) AS count FROM task_read_model_tasks").get().count, 2);
  assert.equal(
    verified.prepare("SELECT record_json FROM journal_records WHERE turn_id = ?").get("turn-1").record_json,
    '{"answer":"preserved"}',
  );
  verified.close();
  await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
});

test("merging Workspaces preserves Streams and compacts their ordinals", async (t) => {
  const store = await fixture(t);
  const source = store.createWorkspace({ name: "Source" });
  const target = store.createWorkspace({ name: "Target" });
  const first = store.createStream({ workspaceId: source.id, name: "One" });
  const second = store.createStream({ workspaceId: source.id, name: "Two" });
  store.bindThread({ provider: "codex", threadId: "one", streamId: first.id });
  store.bindThread({ provider: "claude", threadId: "two", streamId: second.id });
  store.mergeWorkspaces(source.id, target.id);
  assert.equal(store.workspace(source.id), null);
  assert.deepEqual(
    store.hierarchy().find((item) => item.id === target.id).streams.map((item) => item.name),
    ["One", "Two"],
  );
});

test("rebindThread can replace an automatic Other assignment during migration", async (t) => {
  const store = await fixture(t);
  const automatic = store.assignUnknownThread({ provider: "codex", threadId: "one" });
  const workspace = store.createWorkspace({ name: "Real" });
  const stream = store.createStream({ workspaceId: workspace.id });
  const rebound = store.rebindThread(
    { provider: "codex", threadId: "one" },
    { streamId: stream.id, source: "migration" },
  );
  assert.equal(rebound.streamId, stream.id);
  assert.equal(store.stream(automatic.streamId), null);
});

test("moving the last Stream removes its empty user Workspace but preserves Other", async (t) => {
  const store = await fixture(t);
  const source = store.createWorkspace({ name: "Source" });
  const target = store.createWorkspace({ name: "Target" });
  const sourceStream = store.createStream({ workspaceId: source.id });
  const experiments = store.ensureExperiments();
  const experimentStream = store.createStream({ workspaceId: experiments.id });
  store.moveStream(sourceStream.id, target.id);
  store.moveStream(experimentStream.id, target.id);
  assert.equal(store.workspace(source.id), null);
  assert.equal(store.workspace(experiments.id)?.name, "Other");
});
