import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { DurableCommandReceipts, commandFingerprint } from "../../../src/infrastructure/persistence/durable-command-receipts.mjs";
import { SqliteDurableCommandReceipts } from "../../../src/infrastructure/persistence/sqlite-durable-command-receipts.mjs";

test("rollback retains exact original claims and outcomes without overwriting a conflicting journal", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-rollback-receipts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const currentFile = path.join(root, "current.json");
  const previousFile = path.join(root, "previous.json");
  const current = new DurableCommandReceipts({ file: currentFile });
  const previous = new DurableCommandReceipts({ file: previousFile });
  const fingerprint = commandFingerprint({ action: "send-message" });
  const started = {
    id: "started", fingerprint, action: "send-message", phase: "effect-started", effectStartedAtMs: 1,
    effectOwner: { pid: process.pid, token: "original-owner" }, createdAtMs: 1, updatedAtMs: 1,
  };
  const terminal = {
    id: "done", fingerprint, action: "send-message", phase: "completed", result: { accepted: true },
    createdAtMs: 2, updatedAtMs: 3,
  };
  const journal = (records) => JSON.stringify({ version: 1, records });
  await writeFile(currentFile, journal([started, terminal]));
  const conflicting = journal([{ ...terminal, result: { accepted: false } }]);
  await writeFile(previousFile, conflicting);
  await assert.rejects(previous.retainForRollback(current), /receipts disagree/u);
  assert.equal(await readFile(previousFile, "utf8"), conflicting);
  assert.equal(await readFile(currentFile, "utf8"), journal([started, terminal]));
  await writeFile(previousFile, journal([]));
  assert.equal(await previous.retainForRollback(current), 2);
  const imported = await readFile(previousFile, "utf8");
  assert.deepEqual(JSON.parse(imported).records, [started, terminal]);
  assert.equal(await new DurableCommandReceipts({ file: previousFile }).retainForRollback(current), 2);
  assert.equal(await readFile(previousFile, "utf8"), imported);
});

test("a failed rollback journal write leaves the prior publication intact for a repeat", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-rollback-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const from = path.join(root, "canonical.json");
  const to = path.join(root, "previous.json");
  const snapshot = (id) => ({
    id, fingerprint: commandFingerprint({ id }), action: "send-message", phase: "prepared",
    createdAtMs: 1, updatedAtMs: 1,
  });
  const original = JSON.stringify({ version: 1, records: Array.from({ length: 10 }, (_, index) => snapshot(`old-${index}`)) });
  await writeFile(to, original);
  await writeFile(from, JSON.stringify({ version: 1, records: [snapshot("new")] }));
  const current = new DurableCommandReceipts({ file: from });
  await assert.rejects(new DurableCommandReceipts({ file: to, maxPending: 10 }).retainForRollback(current), /capacity/u);
  assert.equal(await readFile(to, "utf8"), original);
  assert.equal(await new DurableCommandReceipts({ file: to }).retainForRollback(current), 1);
  assert.equal(JSON.parse(await readFile(to, "utf8")).records.length, 11);
});

test("durable receipt reconciles a crash after the effect without repeating it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-durable-receipt-"));
  const file = path.join(root, "receipts.json");
  let sideEffects = 0;
  let effectStarted;
  const started = new Promise((resolve) => { effectStarted = resolve; });
  const first = new DurableCommandReceipts({ file });
  void first.execute({
    id: "command-1",
    fingerprint: commandFingerprint({ action: "send-message", params: { text: "private" } }),
    action: "send-message",
    effect: async () => {
      sideEffects += 1;
      effectStarted();
      await new Promise(() => {});
    },
  });
  await started;

  const restarted = new DurableCommandReceipts({ file, isProcessAlive: () => false });
  const result = await restarted.execute({
    id: "command-1",
    fingerprint: commandFingerprint({ action: "send-message", params: { text: "private" } }),
    action: "send-message",
    effect: async () => {
      sideEffects += 1;
      return { duplicated: true };
    },
    reconcile: async () => ({ resolved: true, result: { delivered: true } }),
  });
  assert.deepEqual(result, { delivered: true });
  assert.equal(sideEffects, 1);
  assert.deepEqual(await restarted.execute({
    id: "command-1",
    fingerprint: commandFingerprint({ action: "send-message", params: { text: "private" } }),
    action: "send-message",
    effect: async () => { throw new Error("must use cached result"); },
  }), { delivered: true });
  assert.doesNotMatch(await readFile(file, "utf8"), /private/u);
});

test("durable receipt migrates projected legacy results before serving them", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-durable-migration-"));
  const file = path.join(root, "receipts.json");
  await writeFile(file, `${JSON.stringify({
    version: 1,
    records: [{
      id: "legacy",
      fingerprint: "same-command",
      action: "open-task",
      phase: "completed",
      result: { snapshot: { tasks: [{ output: "x".repeat(50_000) }] }, history: { items: [] } },
      createdAtMs: 1,
      updatedAtMs: 1,
    }],
  })}\n`);
  const receipts = new DurableCommandReceipts({
    file,
    projectResult: (result) => result?.snapshot ? { compact: true } : result,
  });

  assert.deepEqual(await receipts.execute({
    id: "legacy",
    fingerprint: "same-command",
    action: "open-task",
    effect: async () => assert.fail("legacy effect must not repeat"),
  }), { compact: true });
  const persisted = await readFile(file, "utf8");
  assert.doesNotMatch(persisted, /50000|history|output/u);
  assert.ok(Buffer.byteLength(persisted) < 1_000);
  await rm(root, { recursive: true, force: true });
});

test("receipt capacity never evicts an unresolved effect", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-durable-pending-"));
  const file = path.join(root, "receipts.json");
  const receipts = new DurableCommandReceipts({ file, maxItems: 100, maxPending: 10 });
  let started;
  const waiting = new Promise((resolve) => { started = resolve; });
  void receipts.execute({
    id: "unresolved",
    fingerprint: commandFingerprint({ action: "send-message", number: 0 }),
    action: "send-message",
    effect: async () => {
      started();
      await new Promise(() => {});
    },
  });
  await waiting;
  for (let index = 1; index <= 100; index += 1) {
    await receipts.execute({
      id: `completed-${index}`,
      fingerprint: commandFingerprint({ action: "read", index }),
      action: "read",
      effect: async () => ({ index }),
    });
  }
  let duplicate = false;
  const restarted = new DurableCommandReceipts({
    file, maxItems: 100, maxPending: 10, isProcessAlive: () => false,
  });
  const result = await restarted.execute({
    id: "unresolved",
    fingerprint: commandFingerprint({ action: "send-message", number: 0 }),
    action: "send-message",
    effect: async () => { duplicate = true; },
    reconcile: async () => ({ resolved: true, result: { delivered: true } }),
  });
  assert.deepEqual(result, { delivered: true });
  assert.equal(duplicate, false);
});

test("receipt refuses new effects rather than evicting unacknowledged results", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-durable-results-"));
  const receipts = new DurableCommandReceipts({ file: path.join(root, "receipts.json"), maxItems: 100 });
  for (let index = 0; index < 100; index += 1) {
    await receipts.execute({
      id: `result-${index}`,
      fingerprint: commandFingerprint({ index }),
      action: "mutation",
      effect: async () => ({ index }),
    });
  }
  let started = false;
  await assert.rejects(
    receipts.execute({
      id: "must-not-evict",
      fingerprint: commandFingerprint({ index: 101 }),
      action: "mutation",
      effect: async () => { started = true; },
    }),
    /unacknowledged results/,
  );
  assert.equal(started, false);
  assert.equal(await receipts.forget("result-0"), true);
  assert.deepEqual(await receipts.execute({
    id: "after-ack",
    fingerprint: commandFingerprint({ index: 102 }),
    action: "mutation",
    effect: async () => ({ accepted: true }),
  }), { accepted: true });
});

test("receipt acknowledgement can retire every command for one transport update", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "command-receipt-prefix-"));
  const receipts = new DurableCommandReceipts({ file: path.join(root, "receipts.json") });
  await receipts.execute({ id: "message:7:9:task.create", fingerprint: "one", action: "task.create", effect: async () => 1 });
  await receipts.execute({ id: "message:7:9:task.select", fingerprint: "two", action: "task.select", effect: async () => 2 });
  await receipts.execute({ id: "message:7:10:task.create", fingerprint: "three", action: "task.create", effect: async () => 3 });
  assert.equal(await receipts.forgetPrefix("message:7:9:"), 2);
  assert.equal(await receipts.forget("message:7:10:task.create"), true);
  await rm(root, { recursive: true, force: true });
});

test("receipt refuses new effects when unresolved receipt capacity is exhausted", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-durable-capacity-"));
  const receipts = new DurableCommandReceipts({ file: path.join(root, "receipts.json"), maxPending: 10 });
  const starts = [];
  for (let index = 0; index < 10; index += 1) {
    void receipts.execute({
      id: `stalled-${index}`,
      fingerprint: commandFingerprint({ index }),
      action: "mutate",
      effect: async () => {
        starts.push(index);
        await new Promise(() => {});
      },
    });
  }
  while (starts.length < 10) await new Promise((resolve) => setTimeout(resolve, 1));
  await assert.rejects(
    receipts.execute({
      id: "must-not-start",
      fingerprint: commandFingerprint({ index: 11 }),
      action: "mutate",
      effect: async () => { starts.push(11); },
    }),
    /capacity is exhausted/,
  );
  assert.deepEqual(starts.sort((left, right) => left - right), Array.from({ length: 10 }, (_, index) => index));
});

test("temporary reconciliation failure does not terminal-fail or replay the effect", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-durable-retry-"));
  const file = path.join(root, "receipts.json");
  let started;
  const waiting = new Promise((resolve) => { started = resolve; });
  const first = new DurableCommandReceipts({ file });
  void first.execute({
    id: "retryable",
    fingerprint: commandFingerprint({ action: "mutation" }),
    action: "mutation",
    effect: async () => {
      started();
      await new Promise(() => {});
    },
  });
  await waiting;
  let replayed = false;
  const restarted = new DurableCommandReceipts({ file, isProcessAlive: () => false });
  await assert.rejects(
    restarted.execute({
      id: "retryable",
      fingerprint: commandFingerprint({ action: "mutation" }),
      action: "mutation",
      effect: async () => { replayed = true; },
      reconcile: async () => ({ resolved: false, error: "temporary lookup outage" }),
    }),
    /temporary lookup outage/,
  );
  assert.equal(replayed, false);
  assert.deepEqual(await restarted.execute({
    id: "retryable",
    fingerprint: commandFingerprint({ action: "mutation" }),
    action: "mutation",
    effect: async () => { replayed = true; },
    reconcile: async () => ({ resolved: true, result: { recovered: true } }),
  }), { recovered: true });
  assert.equal(replayed, false);
});

test("separate receipt instances wait for a live effect owner and return its result", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-durable-receipt-race-"));
  const file = path.join(root, "receipts.json");
  let sideEffects = 0;
  let effectStarted;
  const started = new Promise((resolve) => { effectStarted = resolve; });
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const first = new DurableCommandReceipts({ file });
  const firstResult = first.execute({
    id: "command-1",
    fingerprint: "same-command",
    effect: async () => {
      sideEffects += 1;
      effectStarted();
      await blocked;
      return { delivered: true };
    },
  });
  await started;
  const second = new DurableCommandReceipts({ file });
  const secondResult = second.execute({
    id: "command-1",
    fingerprint: "same-command",
    effect: async () => {
      sideEffects += 1;
      return { duplicated: true };
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  assert.deepEqual(await firstResult, { delivered: true });
  assert.deepEqual(await secondResult, { delivered: true });
  assert.equal(sideEffects, 1);
});

test("an in-flight receipt rejects a different command fingerprint", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-durable-fingerprint-"));
  const receipts = new DurableCommandReceipts({ file: path.join(root, "receipts.json") });
  let effectStarted;
  let release;
  const started = new Promise((resolve) => { effectStarted = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const first = receipts.execute({
    id: "command-1",
    fingerprint: "first-command",
    effect: async () => {
      effectStarted();
      await blocked;
      return { delivered: true };
    },
  });
  await started;

  await assert.rejects(
    receipts.execute({
      id: "command-1",
      fingerprint: "different-command",
      effect: async () => assert.fail("conflicting effect must not start"),
    }),
    /fingerprint conflict/,
  );
  release();
  assert.deepEqual(await first, { delivered: true });
});

test("an old receipt with a live reused PID is reconciled after its maximum effect age", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-durable-receipt-pid-reuse-"));
  const file = path.join(root, "receipts.json");
  let started;
  const waiting = new Promise((resolve) => { started = resolve; });
  const first = new DurableCommandReceipts({ file });
  void first.execute({
    id: "old-command",
    fingerprint: "same-command",
    effect: async () => {
      started();
      await new Promise(() => {});
    },
  });
  await waiting;
  await new Promise((resolve) => setTimeout(resolve, 35));
  const restarted = new DurableCommandReceipts({
    file,
    isProcessAlive: () => true,
    effectWaitTimeoutMs: 25,
    effectMaxAgeMs: 25,
  });
  assert.deepEqual(await restarted.execute({
    id: "old-command",
    fingerprint: "same-command",
    effect: async () => { throw new Error("must reconcile"); },
    reconcile: async () => ({ resolved: true, result: { reconciled: true } }),
  }), { reconciled: true });
});

test("sqlite receipts import a large legacy journal without rewriting it on ACK", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-sqlite-receipts-"));
  const legacyFile = path.join(root, "desktop-control-receipts.json");
  const databaseFile = path.join(root, "desktop-control-receipts.sqlite");
  const records = Array.from({ length: 600 }, (_, index) => ({
    id: `legacy-${index}`,
    fingerprint: `fingerprint-${index}`,
    action: "send-message",
    phase: "completed",
    result: { accepted: true, index },
    createdAtMs: index + 1,
    updatedAtMs: index + 1,
  }));
  await writeFile(legacyFile, `${JSON.stringify({ version: 1, records })}\n`);
  const receipts = new SqliteDurableCommandReceipts({ file: databaseFile, legacyFile });
  const startedAt = performance.now();
  assert.deepEqual(await receipts.execute({
    id: "new-command",
    fingerprint: "new-command-fingerprint",
    action: "send-message",
    effect: async () => ({ accepted: true }),
  }), { accepted: true });
  assert.ok(performance.now() - startedAt < 1_000);
  assert.deepEqual(await receipts.execute({
    id: "new-command",
    fingerprint: "new-command-fingerprint",
    action: "send-message",
    effect: async () => assert.fail("same command must not run twice"),
  }), { accepted: true });
  assert.equal((await readFile(legacyFile, "utf8")).length, JSON.stringify({ version: 1, records }).length + 1);
  assert.equal(await receipts.forget("new-command"), true);
  await receipts.close();
  await rm(root, { recursive: true, force: true });
});

test("sqlite receipts reconcile an interrupted effect exactly once", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-sqlite-reconcile-"));
  const file = path.join(root, "receipts.sqlite");
  let started;
  const waiting = new Promise((resolve) => { started = resolve; });
  const first = new SqliteDurableCommandReceipts({ file });
  void first.execute({
    id: "interrupted",
    fingerprint: "same-command",
    action: "send-message",
    effect: async () => {
      started();
      await new Promise(() => {});
    },
  });
  await waiting;
  let replayed = false;
  const restarted = new SqliteDurableCommandReceipts({ file, isProcessAlive: () => false });
  assert.deepEqual(await restarted.execute({
    id: "interrupted",
    fingerprint: "same-command",
    action: "send-message",
    effect: async () => { replayed = true; },
    reconcile: async () => ({ resolved: true, result: { recovered: true } }),
  }), { recovered: true });
  assert.equal(replayed, false);
  await first.close();
  await restarted.close();
  await rm(root, { recursive: true, force: true });
});

test("sqlite startup prune removes only interrupted receipts of a known exited owner after legacy import", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-prune-interrupted-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "desktop-control-receipts.sqlite");
  const legacyFile = path.join(root, "desktop-control-receipts.json");
  const child = spawnSync(process.execPath, ["-e", ""], { timeout: 5_000, windowsHide: true });
  assert.equal(child.status, 0);
  assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
  const interrupted = (id, pid, fields = {}) => ({
    id, fingerprint: id, action: "deferred-input", phase: "effect-started",
    effectOwner: { pid }, effectStartedAtMs: 1, createdAtMs: 1, updatedAtMs: 1, ...fields,
  });
  const protectedRecords = [
    interrupted("live", process.pid),
    interrupted("unknown", null),
    interrupted("prepared-without-owner", null, { phase: "prepared" }),
    interrupted("completed", child.pid, { phase: "completed", result: { accepted: true } }),
    interrupted("reconciled", child.pid, { phase: "reconciled" }),
    interrupted("failed", child.pid, { phase: "failed", error: "synthetic failure" }),
    interrupted("feedback", child.pid, { action: "submit-bug-report" }),
  ];
  await writeFile(legacyFile, JSON.stringify({ version: 1, records: [
    interrupted("exited", child.pid),
    interrupted("prepared-by-exited", child.pid, { phase: "prepared" }),
    ...protectedRecords,
  ] }));
  const list = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare("SELECT id, phase FROM durable_command_receipts ORDER BY id").all()
        .map(({ id, phase }) => [id, phase]);
    } finally {
      db.close();
    }
  };
  const expected = protectedRecords.map(({ id, phase }) => [id, phase]).toSorted();
  const options = { file, legacyFile, retainedAction: { action: "submit-bug-report" } };
  const first = new SqliteDurableCommandReceipts(options);
  try {
    await first.pruneInterrupted();
    assert.deepEqual(list(), expected);
  } finally {
    await first.close();
  }
  const second = new SqliteDurableCommandReceipts(options);
  try {
    await second.pruneInterrupted();
    assert.deepEqual(list(), expected);
    assert.deepEqual(await second.execute({
      id: "completed", fingerprint: "completed", action: "deferred-input",
      effect: () => assert.fail("Completed effect must not be rerun"),
    }), { accepted: true });
  } finally {
    await second.close();
  }
});
