import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, readdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { releaseIdentitySha256 as hash } from "../../../src/domain/legacy-task-publication-proof.mjs";
import { readHistoricalRetentionGeneration } from "../../../src/infrastructure/persistence/task-publication-history.mjs";

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "task-history-retention-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, "runtime.sqlite"), db = new DatabaseSync(file);
  db.exec(`CREATE TABLE release_operations(operation_id TEXT PRIMARY KEY,operation_json TEXT);
    CREATE TABLE release_candidate_generations(operation_id TEXT,generation INTEGER,identity_sha256 TEXT,generation_json TEXT,PRIMARY KEY(operation_id,generation));
    CREATE TABLE release_step_receipts(operation_id TEXT,generation INTEGER,step_id TEXT,attempt INTEGER,receipt_json TEXT,PRIMARY KEY(operation_id,generation,step_id,attempt));`);
  const first = { operationId: "original", generation: 1, selectedResults: [{ taskId: "task", resultCommit: "a".repeat(40), acceptanceRevision: 1 }],
    candidates: [{ repositoryRoot: dataDir, releaseRoot: path.join(dataDir, "clone"), generationRoot: path.join(dataDir, "old"),
      commit: "a".repeat(40), tree: "b".repeat(40), manifestHash: "c".repeat(64) }] };
  const old = { ...first, identitySha256: hash(first) };
  const next = { ...first, generation: 2, supersedesGeneration: 1,
    candidates: [{ ...first.candidates[0], generationRoot: path.join(dataDir, "next"), commit: "d".repeat(40) }] };
  const generation = { ...next, identitySha256: hash(next) };
  const authorization = { taskIds: ["task"], approvedTargets: [{ targetId: "production", kind: "git-runtime" }], validationMode: "full" };
  const effects = { generation: 2, publishStarted: { candidate: generation.identitySha256 }, targets: { production: { status: "applied" } } };
  const operation = { operationId: "original", requestId: "request", workspaceId: "workspace", streamId: "stream", threadId: "thread",
    runnerVersion: "historical", revision: 8, state: "done", currentGeneration: 2, selectedResults: first.selectedResults,
    authorization: { ...authorization, fingerprint: hash(authorization) }, publicationEffects: effects,
    createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z", completedAt: "2026-11-02T00:00:00.000Z" };
  db.prepare("INSERT INTO release_operations VALUES (?,?)").run("original", JSON.stringify(operation));
  for (const g of [old, generation]) db.prepare("INSERT INTO release_candidate_generations VALUES (?,?,?,?)")
    .run("original", g.generation, g.identitySha256, JSON.stringify(g));
  for (const step of ["validate", "finalize"]) {
    const input = { candidate: generation.identitySha256, ...(step === "finalize" ? { effects, selectedResults: first.selectedResults } : {}) };
    const receipt = { operationId: "original", generation: 2, status: "applied", input, inputSha256: hash(input) };
    db.prepare("INSERT INTO release_step_receipts VALUES (?,?,?,?,?)").run("original", 2, step, 1, JSON.stringify(receipt));
  }
  db.close();
  return { dataDir, file, old, generation, operation, read: n => readHistoricalRetentionGeneration({ dataDir, operationId: "original", generation: n }),
    change(fn) { const db = new DatabaseSync(file); try { fn(db); } finally { db.close(); } } };
}

test("Task history proves completed and exact superseded generations without writing historical data", async t => {
  const f = await fixture(t), before = await readFile(f.file);
  assert.equal(f.read(2).identitySha256, f.generation.identitySha256);
  const prior = f.read(1);
  assert.equal(prior.kind, "superseded-release-generation-retention-v1");
  assert.equal(prior.identitySha256, f.old.identitySha256);
  assert.equal(prior.completedIdentitySha256, f.generation.identitySha256);
  assert.equal(prior.candidates[0].commit, "a".repeat(40));
  assert.deepEqual(prior.supersedesChain.map(g => g.generation), [2, 1]);
  assert.deepEqual(await readFile(f.file), before);
});

test("Task historical retention refuses changed authorization, receipts, generation and predecessor chain", async t => {
  const f = await fixture(t);
  for (const patch of [{ state: "failed" }, { owner: { ownerId: "foreign" }, state: "compose" },
    { authorization: { ...f.operation.authorization, fingerprint: "0".repeat(64) } }]) {
    f.change(db => db.prepare("UPDATE release_operations SET operation_json=?").run(JSON.stringify({ ...f.operation, ...patch })));
    assert.equal(f.read(1), null);
  }
  f.change(db => { db.prepare("UPDATE release_operations SET operation_json=?").run(JSON.stringify(f.operation));
    db.prepare("UPDATE release_step_receipts SET receipt_json=json_set(receipt_json,'$.status','unknown') WHERE step_id='finalize'").run(); });
  assert.equal(f.read(2), null);
  f.change(db => db.prepare("UPDATE release_step_receipts SET receipt_json=json_set(receipt_json,'$.status','applied') WHERE step_id='finalize'").run());
  f.change(db => db.prepare("UPDATE release_candidate_generations SET generation_json=json_set(generation_json,'$.candidates[0].commit',?) WHERE generation=1").run("e".repeat(40)));
  assert.equal(f.read(1), null);
  assert.equal(f.read(2).identitySha256, f.generation.identitySha256);
});

test("Task historical retention missing or foreign original creates no database or substitute proof", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "task-history-absent-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  assert.equal(readHistoricalRetentionGeneration({ dataDir, operationId: "missing", generation: 1 }), null);
  assert.deepEqual(await readdir(dataDir), []);
  const f = await fixture(t);
  assert.equal(readHistoricalRetentionGeneration({ dataDir: f.dataDir, operationId: "foreign", generation: 2 }), null);
  assert.equal(f.read(0), null);
});
