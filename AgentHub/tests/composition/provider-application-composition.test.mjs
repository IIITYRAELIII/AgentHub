import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { providerApplicationFixture } from "../helpers/provider-application.fixture.mjs";

import { resumePostTurnWork } from "../../src/composition/provider-application-composition.mjs";
import { TaskRunRegistry } from "../../src/domain/task-runs.mjs";

test("provider startup measures the maintenance layout and keeps working after a migration failure", async t => {
  const stages = [];
  const fixture = await providerApplicationFixture(t, {
    async measureStartup(stage, operation) {
      if (stage === "pre-web-maintenance-layout") {
        stages.push(stage);
        throw new Error("simulated SQLite failure");
      }
      return operation();
    },
  });
  assert.deepEqual(stages, ["pre-web-maintenance-layout"]);
  assert.deepEqual(fixture.mcp.activeRuns(), []);
});

test("provider application shares current registries across MCP, completion, snapshots and catalog", async (t) => {
  const f = await providerApplicationFixture(t);
  const completion = f.inputs.createRunCompletionComposition;
  for (const name of ["createRunCompletionComposition", "createProviderSnapshotComposition", "createProviderOperationComposition", "createProviderStartupComposition"]) {
    assert.equal(f.inputs[name].taskRuns, f.runRegistry, name);
  }
  assert.deepEqual(f.mcp.activeRuns(), []);
  const run = { id: "original-run", provider: "codex", threadId: "thread-exact", status: "running" };
  f.runs.push(run);
  assert.deepEqual(f.mcp.activeRuns(), [run]);
  f.deferred.push({ id: "original-message", state: "queued" });
  assert.deepEqual(f.mcp.deferredInputs(), [{ id: "original-message", state: "queued" }]);
  assert.equal(completion.currentTarget().threadId, "thread-exact");
  await completion.saveState();
  const correction = f.inputs.createCodexObservabilityComposition.correctCommittedTerminal;
  assert.equal(correction({ turnId: "turn-exact", revision: 2 }), "corrected");
  assert.deepEqual(f.events, [["save"], ["correct", { turnId: "turn-exact", revision: 2 }]]);
});

test("pending runtime restart wakes deferred inputs before considering safe restart", async () => {
  const events = [];
  let finishMaintenance;
  const maintenance = new Promise((resolve) => { finishMaintenance = resolve; });

  assert.equal(resumePostTurnWork({
    maintenance,
    restartPending: true,
    wakeDeferredInputs: () => events.push("wake"),
    scheduleDeferredRestartIfReady: () => events.push("restart"),
  }), "deferred-inputs");
  assert.deepEqual(events, ["wake"]);

  finishMaintenance();
  await maintenance;
  await Promise.resolve();
  assert.deepEqual(events, ["wake", "restart"]);
});

test("completed turn wakes deferred inputs when restart is not pending", () => {
  const events = [];
  assert.equal(resumePostTurnWork({
    maintenance: Promise.resolve(),
    restartPending: false,
    wakeDeferredInputs: () => events.push("wake"),
    scheduleDeferredRestartIfReady: () => events.push("restart"),
  }), "deferred-inputs");
  assert.deepEqual(events, ["wake"]);
});

test("queued Codex subscription release observes active Thread runs without rebinding them", async (t) => {
  const cases = [
    { name: "one active run in a different Stream", threads: ["thread-exact"], canRelease: false },
    { name: "two active runs in different Streams", threads: ["thread-exact", "thread-exact"], canRelease: false },
    { name: "another active Thread", threads: ["thread-other"], canRelease: true },
  ];
  for (const { name, threads, canRelease } of cases) {
    await t.test(name, async (t) => {
      const taskRuns = new TaskRunRegistry();
      const requests = [];
      const transport = { running: true, generation: 1 };
      const f = await providerApplicationFixture(t, {
        taskRuns,
        api: { wakeDeferredInputs() {}, sendRpc: (method, params, options) => {
          requests.push({ method, params, options });
          return Promise.resolve({ status: "skipped" });
        } },
        late: {
          codexTransport: () => transport,
          runCoordinator: () => ({ hasPendingAdmission: () => false }),
        },
      });
      await f.inputs.createRunCompletionComposition.afterCompletion({
        id: "retired-run", provider: "codex", executionOwner: "hub", streamId: "retired-stream",
        threadId: "thread-exact", turnId: "completed-turn", providerTerminalStatus: "completed",
      });
      await setImmediate();
      assert.equal(requests.length, 1);
      const [{ method, params, options }] = requests;
      assert.equal(method, "thread/unsubscribe");
      assert.deepEqual(params, { threadId: "thread-exact" });

      const streamIds = threads.map((_, index) => "current-stream-" + index);
      for (const [index, threadId] of threads.entries()) {
        taskRuns.add({ id: "active-run-" + index, provider: "codex", threadId,
          streamId: streamIds[index], status: "running" });
      }
      const revision = taskRuns.revision;
      assert.equal(options.canUnsubscribe(), canRelease);
      assert.deepEqual(taskRuns.values().map((run) => run.streamId), streamIds);
      assert.equal(taskRuns.revision, revision);
    });
  }
});
