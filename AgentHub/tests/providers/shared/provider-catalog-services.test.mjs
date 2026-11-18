import assert from "node:assert/strict";
import test from "node:test";
import {
  ClaudeCatalogProjectionService,
  CodexCatalogProjectionService,
} from "../../../src/providers/provider-catalog-services.mjs";
import { codexCatalogEntry, selectExactActiveCodexTurnId } from "../../../src/providers/codex/codex-rollout-activity.mjs";

async function catalogActivity(activity, turns, existingRun = null) {
  const service = new CodexCatalogProjectionService({
    readTitleHistories: async () => new Map(), findProject: () => ({ path: "D:/Work", name: "Work" }),
    rememberRolloutPath() {}, readActivity: async () => activity, runForTask: () => existingRun,
    selectActiveTurnId: selectExactActiveCodexTurnId, capturedOwner: () => null, runtimeActive: async () => true,
    agentHubPid: () => 1, resolveOwner: async () => "vscode", catalogEntry: codexCatalogEntry,
    modelLabel: model => model, threadResponseTitle: () => "", confirmationKey: () => "", expectedTitle: () => "",
    clearExpectedTitle() {}, preferredTitle: () => "Task", pinnedTitle: () => "", setThreadName: async () => {},
    reconcilePinnedTitle: (_provider, _threadId, title) => ({ title, changed: false }), savePinnedTitles: async () => {}, saveState: async () => {},
  });
  return (await service.project([{ id: "thread-a", cwd: "D:/Work", path: "thread-a.jsonl", turns }]))[0];
}

test("exact native terminal absorbs a late inProgress catalog turn without hiding unknown activity", async () => {
  const idle = { running: false, activeTurnIds: [], internalTurnIds: [], startedAtMsByTurnId: {}, lastActivityAtMs: 20 };
  const turns = [{ id: "compaction-turn", status: "inProgress" }];
  for (const terminal of ["completed", "failed", "aborted"]) {
    const entry = await catalogActivity({ ...idle, terminalStatusesByTurnId: { "compaction-turn": terminal } }, turns);
    assert.equal(entry.running, false); assert.equal(entry.activityUnknown === true, false);
  }
  for (const terminalStatusesByTurnId of [{}, { foreign: "completed" }, { "compaction-turn": "unknown" }]) {
    const entry = await catalogActivity({ ...idle, terminalStatusesByTurnId }, turns);
    assert.equal(entry.running, false); assert.equal(entry.activityUnknown, true);
  }
});

test("an old completed turn cannot hide a newer native live turn or contradictory active evidence", async () => {
  const live = { running: true, activeTurnIds: ["new-turn"], internalTurnIds: [], startedAtMsByTurnId: { "new-turn": 30 },
    lastActivityAtMs: 40, terminalStatusesByTurnId: { "old-turn": "completed" } };
  const entry = await catalogActivity(live, [{ id: "old-turn", status: "inProgress" }, { id: "new-turn", status: "inProgress" }], { turnId: "old-turn" });
  assert.equal(entry.running, true); assert.equal(entry.turnId, "new-turn");
  assert.equal(entry.activityUnknown === true, false);
  const contradictory = await catalogActivity({ ...live, terminalStatusesByTurnId: { "new-turn": "completed" } }, [{ id: "new-turn", status: "inProgress" }]);
  assert.equal(contradictory.running, true); assert.equal(contradictory.turnId, "new-turn");
  await assert.rejects(catalogActivity({ ...live, activeTurnIds: ["new-turn", "other-turn"] }, [
    { id: "new-turn", status: "inProgress" }, { id: "other-turn", status: "inProgress" },
  ]), /several Codex turns are active/u);
});

test("Codex local catalog projects titles without admitting optional pricing repair", async () => {
  const titleWrites = [];
  const catalogOptions = [];
  const service = new CodexCatalogProjectionService({
    backfillPricing: async () => { throw new Error('optional pricing backfill must remain owned by post-readiness startup'); },
    readTitleHistories: async () => new Map([["thread-1", {
      currentTitle: "Local title",
      recoverableTitle: "",
    }]]),
    findProject: () => ({ path: "D:/Work" }),
    rememberRolloutPath() {},
    readActivity: async () => ({
      running: false,
      activeTurnIds: [],
      internalTurnIds: [],
      startedAtMsByTurnId: {},
      lastActivityAtMs: 1,
      model: null,
    }),
    runForTask: () => null,
    selectActiveTurnId: () => null,
    capturedOwner: () => null,
    runtimeActive: async () => false,
    agentHubPid: () => 1,
    resolveOwner: async () => null,
    catalogEntry: (thread, project, options) => {
      catalogOptions.push(options);
      return {
        provider: "codex",
        threadId: thread.id,
        projectRoot: project.path,
        title: "Fallback",
      };
    },
    modelLabel: (model) => model,
    threadResponseTitle: () => "",
    confirmationKey: () => "codex:thread-1",
    expectedTitle: () => "",
    clearExpectedTitle() {},
    preferredTitle: (_appServerTitle, history) => history.currentTitle,
    pinnedTitle: () => "",
    setThreadName: async (...args) => titleWrites.push(args),
    reconcilePinnedTitle: (_provider, _threadId, title) => ({ title, changed: false }),
    savePinnedTitles: async () => {},
    saveState: async () => {},
  });

  const entries = await service.project([{
    id: "thread-1",
    cwd: "D:/Work",
    path: "thread-1.jsonl",
    discoverySource: "local-rollout",
  }]);

  assert.equal(entries[0].title, "Local title");
  assert.equal(catalogOptions[0].activeTurnId, null);
  assert.deepEqual(titleWrites, []);
});

test("Codex catalog projection forwards only an exact non-internal turn identity", async () => {
  const projectedOptions = [];
  const dependencies = {
    backfillPricing: async () => {},
    readTitleHistories: async () => new Map(),
    findProject: () => ({ path: "D:/Work" }),
    rememberRolloutPath() {},
    readActivity: async () => ({
      running: true,
      activeTurnIds: ["user-turn"],
      internalTurnIds: [],
      startedAtMsByTurnId: { "user-turn": 10 },
      lastActivityAtMs: 20,
      model: null,
    }),
    runForTask: () => null,
    selectActiveTurnId: () => "user-turn",
    capturedOwner: () => null,
    runtimeActive: async () => true,
    agentHubPid: () => 1,
    resolveOwner: async () => "vscode",
    catalogEntry: (_thread, _project, options) => {
      projectedOptions.push(options);
      return { provider: "codex", threadId: "thread-1", title: "Task" };
    },
    modelLabel: (model) => model,
    threadResponseTitle: () => "",
    confirmationKey: () => "codex:thread-1",
    expectedTitle: () => "",
    clearExpectedTitle() {},
    preferredTitle: () => "Task",
    pinnedTitle: () => "",
    setThreadName: async () => {},
    reconcilePinnedTitle: (_provider, _threadId, title) => ({ title, changed: false }),
    savePinnedTitles: async () => {},
    saveState: async () => {},
  };
  const service = new CodexCatalogProjectionService(dependencies);

  await service.project([{ id: "thread-1", cwd: "D:/Work", path: "thread-1.jsonl" }]);
  assert.equal(projectedOptions[0].activeTurnId, "user-turn");

  dependencies.readActivity = async () => ({
    running: true,
    activeTurnIds: [],
    internalTurnIds: ["probe-turn"],
    startedAtMsByTurnId: {},
    lastActivityAtMs: 30,
    model: null,
  });
  dependencies.selectActiveTurnId = () => "probe-turn";
  const internalService = new CodexCatalogProjectionService(dependencies);
  await internalService.project([{ id: "thread-1", cwd: "D:/Work", path: "thread-1.jsonl" }]);
  assert.equal(projectedOptions[1].activeTurnId, null);
});

test("Claude catalog projection keeps provider identity separate from stream identity", async () => {
  const service = new ClaudeCatalogProjectionService({
    audit: async () => {},
    findProject: () => ({ path: "D:/Work" }),
    applyManagedCancellation: (snapshot) => snapshot,
    catalogEntry: (snapshot, project) => ({
      provider: "claude", threadId: snapshot.sessionId, streamId: snapshot.streamId, projectRoot: project.path,
    }),
  });
  const entries = await service.project([{ sessionId: "session-1", streamId: "stream-1", cwd: "D:/Work" }]);
  assert.equal(entries[0].streamId, "stream-1");
  assert.equal(entries[0].threadId, "session-1");
  assert.equal(entries[0].titleAuthoritative, true);
});

test("Claude catalog projection does not wait for transcript audit", async () => {
  let releaseAudit;
  const auditStarted = new Promise((resolve) => {
    releaseAudit = () => resolve();
  });
  const service = new ClaudeCatalogProjectionService({
    audit: () => auditStarted,
    findProject: () => ({ path: "D:/Work" }),
    applyManagedCancellation: (snapshot) => snapshot,
    catalogEntry: (snapshot, project) => ({
      provider: "claude", threadId: snapshot.sessionId, projectRoot: project.path,
    }),
  });

  const entries = await service.project([{ sessionId: "session-1", cwd: "D:/Work" }]);

  assert.equal(entries.length, 1);
  releaseAudit();
});
