import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createReleaseOperationServices } from "../../src/composition/release-operation-composition.mjs";
import { TaskGitWorkspaceService } from "../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { createTaskOperationTimingBatchRecorder, measureTaskOperation } from "../../src/infrastructure/process/task-operation-timing.mjs";

async function fixture(t, prepare, record) {
  const root = await mkdtemp(path.join(os.tmpdir(), "release-compose-timing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const forbidden = () => assert.fail("No publication, provider, lifecycle or cleanup effect");
  const services = createReleaseOperationServices({ dataDir: root, runtimeRoot: root,
    workspaceCatalog: { workspace: forbidden, hierarchy: forbidden }, taskBoard: { task: forbidden, releaseTasks: forbidden },
    taskGitWorkspaces: new TaskGitWorkspaceService({ dataDir: root, recordTiming: record }),
    releasePreflight: { prepareOperationGeneration: prepare,
      validateOperationGeneration: forbidden, operationSelection: forbidden,
      withAwaitTransition: forbidden },
    taskLifecycle: { setReleaseOperationWake() {}, setReleaseOperationPrepare() {} },
    publication: { publish: forbidden, readback: forbidden },
    finalization: { finalize: forbidden }, observeOperation: () => {} });
  return services.operations;
}
const input = generation => ({ operation: { operationId: "original-release", workspaceId: "workspace",
  authorization: { taskIds: ["selected"], approvedTargets: [], fingerprint: "original-authority" },
  privatePayload: "must-not-be-logged" }, generation });

test("actual release composition establishes original/generation timing and flushes failure", async t => {
  const batches = [], failure = new Error("private failure must not be logged");
  const record = createTaskOperationTimingBatchRecorder(events => batches.push(events));
  const owner = await fixture(t, async ({ generation }) => {
    return measureTaskOperation("release:capture-prepared", async () => {
      for (let i = 0; i < 520; i++) await measureTaskOperation("release:git-command", () => i, { detail: true });
      if (generation === 2) throw failure;
      return { releaseCandidates: [], planRevision: "unchanged-plan" };
    });
  }, record);
  const first = await owner.compose(input(1));
  assert.equal(first.sourceFingerprint, "unchanged-plan:original-authority");
  await assert.rejects(owner.compose(input(2)), error => error === failure);
  const events = batches.flat();
  assert.equal(events.filter(e => e.stage === "trace-summary").length, 2,
    "compose must create a root context, constructor injection alone is insufficient");
  for (const generation of [1, 2]) {
    const own = events.filter(e => e.generation === generation);
    assert.ok(own.length);
    assert.ok(own.every(e => e.operationId === "original-release"));
    assert.equal(own.filter(e => e.stage === "release:git-command" && e.phase === "start").length, 512);
    const summary = own.find(e => e.stage === "trace-summary");
    assert.equal(summary.suppressedDetailSpans, 8);
    assert.equal(summary.aggregateSemantics, "inclusive-nested-not-additive");
    assert.equal(summary.stageAggregates.find(e => e.stage === "release:git-command").count, 520);
    assert.equal(own.at(-1).stage, "timing-sink-final");
    assert.equal(own.find(e => e.stage === "workflow" && e.phase === "end").outcome,
      generation === 1 ? "ok" : "error");
  }
  assert.equal(new Set(events.filter(e => e.stage === "trace-summary").map(e => e.traceId)).size, 2);
  const wire = JSON.stringify(events);
  assert.ok(!wire.includes(failure.message) && !wire.includes("must-not-be-logged"));
  assert.ok(batches.every(batch => batch.length <= 16));
});

test("compose keeps return/error identity when its existing timing sink fails", async t => {
  const value = { releaseCandidates: [], planRevision: "exact-result" };
  const error = new Error("original rejection");
  for (const record of [() => { throw new Error("sink"); }, () => Promise.reject(new Error("sink"))]) {
    const owner = await fixture(t, async ({ generation }) => {
      if (generation === 2) throw error;
      return value;
    }, record);
    assert.equal((await owner.compose(input(1))).sourceFingerprint, "exact-result:original-authority");
    await assert.rejects(owner.compose(input(2)), e => e === error);
  }
});
