import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { TurnEndDeliveryService } from "../../src/application/turn-end-delivery-service.mjs";
import { CommandTraceService } from "../../src/application/command-trace-service.mjs";
import { createCommandTraceComposition } from "../../src/composition/command-trace-composition.mjs";
import { AgentHubStartupCoordinator } from "../../src/application/agent-hub-startup-coordinator.mjs";
import { createRuntimeHealth } from "../../src/application/runtime-health.mjs";
import { TerminalTurnCommitService } from "../../src/application/terminal-turn-commit-service.mjs";
import { RunJournalService } from "../../src/application/run-journal-service.mjs";
import { createWorkLogUsageStore } from "../../src/application/work-log-usage-store.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { journalProjectFromWorkingDirectory } from "../../src/domain/journal-project-routing.mjs";
import { taskRepositoryKey } from "../../src/domain/task-git-reference.mjs";
import { JournalDatabase } from "../../src/infrastructure/persistence/journal-database.mjs";
import { WorkLogUsageRepository } from "../../src/infrastructure/persistence/work-log-usage-repository.mjs";
import { WorkLogUsageSyncWorkerStore } from "../../src/runtime/work-log-usage-sync-worker-client.mjs";
import { ProviderTurnTelemetryStore } from "../../src/infrastructure/persistence/provider-turn-telemetry-store.mjs";
import { TurnEndNotificationRegistry } from "../../src/application/turn-end-notifications.mjs";
import { createCodexTerminalAttachmentResolver } from "../../src/providers/codex/codex-terminal-attachments.mjs";
import { createCodexAssistantAttachmentImporter } from "../../src/providers/codex/codex-assistant-attachments.mjs";
import { CodexRunFinalizer } from "../../src/providers/codex/codex-run-finalizer.mjs";
import { recoverCompletionFromDatabase } from "../../turn-completion-recovery.mjs";
import { durationStartForRecord } from "../../src/domain/turn-duration-recovery.mjs";
import { TaskReadStateStore, taskHasUnreadAnswer } from "../../src/infrastructure/persistence/task-read-state-store.mjs";
import { DesktopReadModelService } from "../../src/interfaces/desktop/desktop-read-model-service.mjs";

async function fixture(t, count = 3, cleanup = null) {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-delivery-batch-"));
  t.after(async () => {
    await cleanup?.();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const terminal = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir: root }) });
  const completions = Array.from({ length: count }, (_, i) => ({
    provider: "codex", projectRoot: root, threadId: "thread", turnId: `turn-${i}`,
    status: "completed", finalAnswer: `Answer ${i}`, model: "gpt-6-astra",
    usage: { inputTokens: 100, outputTokens: 20 }, usageReported: true, resolveAccount: false,
    startedAt: `2026-09-09T10:${String(i).padStart(2, "0")}:00.000Z`,
    completedAt: `2026-09-09T10:${String(i).padStart(2, "0")}:30.000Z`,
  }));
  const rows = () => {
    const reader = new DatabaseSync(path.join(root, "runtime.sqlite"), { readOnly: true });
    try { return reader.prepare("SELECT turn_id, terminal_revision, state FROM provider_turn_terminal_outbox ORDER BY turn_id, terminal_revision").all(); }
    finally { reader.close(); }
  };
  const events = [];
  const service = new TurnEndDeliveryService({
    notifications: { values: () => completions, markDelivered() {} },
    terminalCommits: terminal, taskRuns: { forEvent: () => null },
    persistHistory: async (value) => events.push(["history", value.turnId]),
    projectTurn: async (value, options) => {
      assert.equal(options.deferProjection, true);
      events.push(["record", value.turnId]);
      return { projectionDeferred: true };
    },
    flushTurnProjections: async (values) => {
      events.push(["flush", values.map((value) => value.turnId)]);
      assert.ok(rows().filter((row) => values.some((value) => value.turnId === row.turn_id))
        .every((row) => row.state === "projecting"));
      return { projected: true };
    },
    rememberLastMessage: (value) => events.push(["message", value.turnId]),
    rememberSeenTurn() {}, saveState: async () => {},
    logger: { error: (...args) => events.push(["error", ...args]) },
  });
  return { root, terminal, completions, service, events, rows };
}

function seedMissingLegacyCompletion(dataDir, { provider, threadId, turnId, terminalRevision }, { explicitNull = false } = {}) {
  const database = new DatabaseSync(path.join(dataDir, "runtime.sqlite"));
  const payload = explicitNull
    ? "json_set(payload_json, '$.completion.completedAt', NULL)"
    : "json_remove(payload_json, '$.completion.completedAt')";
  try {
    const key = [provider, threadId, turnId, terminalRevision];
    const terminal = database.prepare(`UPDATE provider_turn_terminals SET payload_json = ${payload}
      WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision = ?
      RETURNING payload_json`).get(...key);
    assert.ok(terminal);
    assert.equal(database.prepare(`UPDATE provider_turn_terminal_outbox
      SET payload_json = CASE WHEN payload_json = '' THEN ? ELSE ${payload} END
      WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision = ?`)
      .run(terminal.payload_json, ...key).changes, 1);
  } finally { database.close(); }
}

test("fast terminal projection wakes do not reclaim a missing journal project", async t => {
  const state = await fixture(t, 2);
  state.completions.length = 0;
  const projectRetryMs = 5 * 60_000;
  const unavailable = path.join(state.root, "unmapped-project");
  let newProjectAvailable = false;
  const runJournal = new RunJournalService({
    findProject: root => root === unavailable && !newProjectAvailable ? null : { path: root },
    usageStore: { recordAutomaticAndProject: async fields => {
      state.events.push(["record", fields.turnId]);
      return { projectionDeferred: true };
    } },
  });
  state.service.projectTurn = (...args) => runJournal.projectTurn(...args);
  const previous = await state.terminal.commit({
    provider: "opencode", threadId: "local-thread", turnId: "unmapped-turn",
    projectRoot: unavailable, finalAnswer: "Retained even when the journal cannot index it",
    status: "completed", completedAt: "2026-09-09T10:00:30.000Z",
  });
  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 1 });
  const [pending] = await state.terminal.pendingProjections();
  assert.match(pending.lastError, /^Cannot find journal project for /u);
  assert.equal(pending.attempts, 1);
  assert.equal(pending.state, "pending");
  assert.deepEqual(await state.service.deliverOutbox(previous.outbox, { projectionOnly: true }),
    { projection: false, telegram: null });

  const terminal = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir: state.root }) });
  state.service.terminalCommits = terminal;
  state.service.now = () => Date.parse(pending.updatedAt) + projectRetryMs - 1;
  assert.deepEqual(await terminal.pendingProjections({ limit: 1,
    missingProjectRetryBefore: new Date(state.service.now() - projectRetryMs).toISOString(),
  }), []);
  const fresh = await terminal.commit({
    provider: "opencode", threadId: "next-thread", turnId: "new-turn", projectRoot: state.root,
    finalAnswer: "Finishes before the old project is available",
    status: "completed", completedAt: "2026-09-09T10:01:30.000Z",
  });
  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 1 });
  assert.equal(state.rows().find(row => row.turn_id === fresh.outbox.turnId).state, "delivered");
  const [stillPending] = await terminal.pendingProjections();
  assert.equal(stillPending.attempts, 1);
  assert.equal(stillPending.updatedAt, pending.updatedAt);
  assert.equal(stillPending.payload.completion.finalAnswer, previous.terminal.finalAnswer);

  newProjectAvailable = true;
  state.service.now = () => Date.parse(pending.updatedAt) + projectRetryMs;
  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 1 });
  const settled = await terminal.get(previous.outbox);
  assert.equal(state.rows().find(row => row.turn_id === previous.outbox.turnId).state, "delivered");
  assert.deepEqual(await terminal.pendingProjections(), []);
  assert.equal(settled.terminalRevision, pending.terminalRevision);
  assert.deepEqual(state.events.filter(([kind]) => kind === "record"), [
    ["record", "new-turn"], ["record", "unmapped-turn"],
  ]);

  newProjectAvailable = false;
  const afterRestart = await terminal.commit({
    ...previous.outbox.payload.completion, turnId: "startup-turn", finalAnswer: "Project returns at startup",
  });
  const claimed = await terminal.claim(afterRestart.outbox);
  const deferred = await terminal.retry(claimed, new Error(`Cannot find journal project for ${unavailable}`));
  state.service.now = () => Date.parse(deferred.updatedAt) + 1;
  newProjectAvailable = true;
  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 0 });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(await state.service.retryPendingProjections({ recoverProjecting: true }), { processed: 1 });
  const afterStartup = state.rows().find(row => row.turn_id === afterRestart.outbox.turnId);
  assert.equal(afterStartup.state, "delivered", JSON.stringify({ lastError: afterStartup.last_error,
    events: state.events.filter(event => event[0] === "error") }));
});

test("the legacy notification registry cannot bypass backoff on an idempotent terminal commit", async t => {
  const state = await fixture(t, 0);
  const notifications = new TurnEndNotificationRegistry();
  state.service.legacy.notifications = notifications;
  const completion = notifications.recordCompletion({
    provider: "opencode", threadId: "retained-thread", turnId: "retained-turn",
    projectRoot: state.root, finalAnswer: "Retained response",
    status: "completed", completedAt: "2026-09-09T10:00:30.000Z",
  });
  const journal = new RunJournalService({ findProject: () => null, usageStore: {} });
  state.service.projectTurn = (...args) => journal.projectTurn(...args);
  assert.deepEqual(await state.service.retryPendingProjections({ recoverProjecting: true }), { processed: 1 });
  const [failed] = await state.terminal.pendingProjections();
  assert.match(failed.lastError, /^Cannot find journal project for /u);
  assert.equal(failed.attempts, 1);
  assert.equal(notifications.values().length, 1);
  state.service.now = () => Date.parse(failed.updatedAt) + 10_000;

  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 0 });
  const [retained] = await state.terminal.pendingProjections();
  assert.equal(retained.attempts, 1);
  assert.equal(retained.updatedAt, failed.updatedAt);
  assert.equal(retained.terminalRevision, failed.terminalRevision);
  assert.equal((await state.terminal.get(completion)).finalAnswer, completion.finalAnswer);
});

test("legacy terminal handoff survives restart and leaves retry to the original outbox", async t => {
  const state = await fixture(t, 0);
  const notifications = new TurnEndNotificationRegistry();
  const input = {
    provider: "opencode", threadId: "retained-thread", turnId: "retained-turn",
    projectRoot: state.root, finalAnswer: "Retained response", chatId: 0, serviceTier: "default",
    status: "completed", completedAt: "2026-09-09T10:00:30.000Z",
  };
  const completion = notifications.recordCompletion(input);
  const { outbox } = await state.terminal.commit(completion);
  const original = await state.terminal.retry(await state.terminal.claim(outbox),
    new Error("Cannot find journal project for a retained root"));
  const retained = JSON.parse(JSON.stringify(notifications.snapshot()));
  let projectAvailable = false;
  const journal = new RunJournalService({
    findProject: () => projectAvailable ? { path: state.root } : null,
    usageStore: { recordAutomaticAndProject: async value => {
      state.events.push(["record", value.turnId]);
      return { projectionDeferred: true };
    } },
  });
  const create = () => {
    const registry = new TurnEndNotificationRegistry(retained);
    const terminal = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir: state.root }) });
    const commit = t.mock.method(terminal, "commit");
    const verify = t.mock.method(terminal, "confirmLegacyHandoffs");
    const service = new TurnEndDeliveryService({
      notifications: registry, terminalCommits: terminal, taskRuns: { forEvent: () => null },
      persistHistory: async () => {}, projectTurn: (...args) => journal.projectTurn(...args),
      flushTurnProjections: async () => ({ projected: true }),
      rememberLastMessage() {}, rememberSeenTurn() {}, saveState: async () => {},
      now: () => Date.parse(original.updatedAt) + 10_000,
    });
    return { registry, terminal, commit, verify, service };
  };
  for (let restart = 0; restart < 3; restart++) {
    const { registry, terminal, commit, verify, service } = create();
    assert.deepEqual(await service.retryPendingProjections(), { processed: 0 });
    assert.deepEqual(await service.retryPendingProjections(), { processed: 0 });
    assert.equal(verify.mock.callCount(), 1);
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(registry.values().length, 1);
    const [pending] = await terminal.pendingProjections();
    assert.equal(pending.terminalRevision, original.terminalRevision);
    assert.equal(pending.attempts, original.attempts);
    assert.equal(pending.updatedAt, original.updatedAt);
    if (restart === 2) {
      projectAvailable = true;
      service.now = () => Date.parse(original.updatedAt) + 5 * 60_000;
      assert.deepEqual(await service.retryPendingProjections(), { processed: 1 });
      assert.equal(commit.mock.callCount(), 0);
      assert.equal(registry.hasDelivered(completion), true);
      assert.equal((await terminal.get(completion)).terminalRevision, original.terminalRevision);
      assert.deepEqual(await terminal.pendingProjections(), []);
    }
  }
});

test("legacy handoff uses the current notification after an unavailable or stale worker proof", async t => {
  const state = await fixture(t, 0);
  const registry = new TurnEndNotificationRegistry();
  state.service.legacy.notifications = registry;
  const input = {
    provider: "opencode", threadId: "thread", turnId: "changing-turn",
    projectRoot: state.root, finalAnswer: "Original response", status: "completed",
    completedAt: "2026-09-09T10:00:30.000Z",
  };
  const completion = registry.recordCompletion(input);
  const { outbox } = await state.terminal.commit(completion);
  const original = await state.terminal.retry(await state.terminal.claim(outbox),
    new Error("Cannot find journal project for a retained root"));
  state.service.now = () => Date.parse(original.updatedAt) + 10_000;
  const originalCommit = state.terminal.commit.bind(state.terminal);
  const seen = [];
  t.mock.method(state.terminal, "commit", (candidate, options) => {
    seen.push({ finalAnswer: candidate.finalAnswer, projectRoot: candidate.projectRoot });
    return originalCommit(candidate, options);
  });
  const prove = state.terminal.confirmLegacyHandoffs.bind(state.terminal);
  t.mock.method(state.terminal, "confirmLegacyHandoffs", () => { throw new Error("fixture worker error"); });
  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 0 });
  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 0 });
  assert.equal(seen.length, 1, "successful fallback hands off the original unchanged source");
  assert.ok(state.events.some(event => event[1] === "Cannot confirm legacy terminal handoff:"));

  // Give the source a new version while a valid proof for the old version is in flight.
  registry.retract(input);
  registry.recordCompletion(input);
  const changedRoot = path.join(state.root, "late-proof");
  const checked = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.mock.method(state.terminal, "confirmLegacyHandoffs", async (values, signal) => {
    const proved = await prove(values, signal);
    checked.resolve(proved);
    await resume.promise;
    return proved;
  });
  state.service.projectTurn = async () => { throw new Error("Cannot find journal project for late fixture"); };
  const drain = state.service.retryPendingProjections();
  let proved;
  try {
    proved = await checked.promise;
    registry.recordCompletion({ ...input, finalAnswer: "Updated response", projectRoot: changedRoot });
  } finally { resume.resolve(); }
  assert.deepEqual(proved, [0]);
  assert.deepEqual(await drain, { processed: 1 });
  assert.deepEqual(seen.at(-1), { finalAnswer: "Updated response", projectRoot: changedRoot });
  const updated = await state.terminal.get(completion);
  assert.equal(updated.terminalRevision, 2);
  assert.equal(updated.payload.completion.projectRoot, changedRoot);
  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 0 });
  assert.equal(seen.length, 2);
});

test("Telegram can settle during projection backoff without changing the retry time", async t => {
  const state = await fixture(t, 1);
  const [completion] = state.completions.splice(0);
  const { outbox } = await state.terminal.commit(completion, {
    channelIntents: { telegram: {
      requested: true, run: { ...completion, chatId: 7 }, message: completion.finalAnswer,
    } },
  });
  const failed = await state.terminal.retry(await state.terminal.claim(outbox),
    new Error("Cannot find journal project for a retained root"));
  state.service.now = () => Date.parse(failed.updatedAt) + 10_000;
  const delivered = [];
  state.service.finalizeRunDelivery = async (_run, { message, terminalIntent }) => {
    const deliveryId = "test-delivery";
    if (!await state.terminal.authorizeTelegramOutboxAttempt(terminalIntent, { deliveryId })) return;
    delivered.push(message);
    await state.terminal.acknowledgeChannel(terminalIntent, { deliveryId });
  };
  await new Promise(resolve => setTimeout(resolve, 5));

  assert.deepEqual(await state.service.deliverOutbox(outbox), { projection: false, telegram: undefined });
  assert.deepEqual(await state.service.deliverOutbox(outbox), { projection: false, telegram: undefined });
  assert.deepEqual(await state.service.retryPendingTelegram(), { processed: 0 });
  assert.deepEqual(delivered, [completion.finalAnswer]);
  const [pendingProjection] = await state.terminal.pendingProjections();
  assert.equal(pendingProjection.attempts, 1);
  assert.equal(pendingProjection.updatedAt, failed.updatedAt);
  assert.equal(pendingProjection.channels.telegram.state, "acked");
  assert.ok(pendingProjection.channels.telegram.updatedAt > failed.updatedAt);

  state.service.now = () => Date.parse(failed.updatedAt) + 300_000;
  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 1 });
  assert.equal(state.rows()[0].state, "delivered");
  assert.deepEqual(delivered, [completion.finalAnswer]);
});

test("startup rechecks missing-project rows across pages without retrying a new failure", async t => {
  const state = await fixture(t, 0);
  const unavailable = "retained-000";
  for (let index = 0; index < 106; index++) {
    const turnId = `retained-${String(index).padStart(3, "0")}`;
    const { outbox } = await state.terminal.commit({
      provider: "opencode", threadId: "startup-thread", turnId, projectRoot: state.root,
      finalAnswer: "Retained answer", status: "completed", completedAt: "2026-09-09T10:00:30.000Z",
    });
    const claimed = await state.terminal.claim(outbox);
    await state.terminal.retry(claimed, new Error("Cannot find journal project for a retained root"));
    // Startup should also make an interrupted claim with the old error eligible.
    if (index === 105) await state.terminal.claim(outbox);
  }
  const projectTurn = state.service.projectTurn;
  state.service.projectTurn = (value, options) => {
    if (value.turnId === unavailable) throw new Error("Cannot find journal project for a retained root");
    return projectTurn(value, options);
  };
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(await state.service.retryPendingProjections({ recoverProjecting: true }), { processed: 100 });
  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 6 });
  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 0 });
  const pending = await state.terminal.pendingProjections();
  assert.deepEqual(pending.map(item => [item.turnId, item.attempts]), [[unavailable, 2]]);
  assert.equal((await state.terminal.get(pending[0])).finalAnswer, "Retained answer");
});

async function completionRecoveryFixture(t, { includeNestedProjects = false } = {}) {
  let usage, worker, journal, telemetry;
  const state = await fixture(t, 0, async () => {
    if (usage) await usage.close();
    else await worker?.close();
    await telemetry?.close();
    journal?.close();
  });
  const databaseFile = path.join(state.root, "journal.sqlite");
  journal = new JournalDatabase(databaseFile);
  telemetry = new ProviderTurnTelemetryStore({ databaseFile });
  const openOwner = () => {
    worker = new WorkLogUsageSyncWorkerStore({ databaseFile, deviceId: "device-local" });
    usage = createWorkLogUsageStore({
      ledgerFile: path.join(state.root, "retired.json"), databaseFile,
      defaultProjectRoot: state.root, usageSyncStore: worker, includeNestedProjects,
      usageSyncDeviceId: "device-local", usageSyncRuntimeHomeIds: { codex: "home-local" },
      repositoryFactory: (options) => new WorkLogUsageRepository(options),
      workspaceCatalogStore: {
        resolveThread: (reference) => ({
          workspaceId: "workspace", workspaceName: "Workspace",
          streamId: reference.threadId, streamName: reference.threadId,
        }),
        assignUnknownThread: () => null,
      },
    });
    const commits = new TerminalTurnCommitService({
      store: new ProviderTurnTerminalStore({ dataDir: state.root }),
      readTerminalTelemetry: (identity) => telemetry.terminalEvidence(identity),
    });
    const runJournal = new RunJournalService({
      usageStore: usage, defaultProjectRoot: state.root, projectionProjectRoots: [state.root],
      findProject: (root) => root === state.root ? { path: root } : null,
    });
    Object.assign(state.service, {
      terminalCommits: commits,
      projectTurn: (...args) => runJournal.projectTurn(...args),
      ensureTurnUsageFact: (...args) => runJournal.ensureTurnUsageFact(...args),
      readTurnProjection: (...args) => runJournal.turnProjectionStatus(...args),
      flushTurnProjections: (...args) => runJournal.flushTurnProjections(...args),
      recoverTurnCompletion: (...args) => runJournal.recoverTurnCompletion(...args),
      finalizeRunDelivery: async () => assert.fail("repair must not send Telegram"),
    });
    return { commits, usage, worker, runJournal };
  };
  const readIndex = () => {
    const db = new DatabaseSync(databaseFile, { readOnly: true });
    try {
      return db.prepare(`SELECT turn_id AS turnId, date, workspace_id AS workspaceId,
        stream_id AS streamId, completed_at_ms AS completedAtMs FROM journal_turn_index ORDER BY turn_id`).all();
    } finally { db.close(); }
  };
  const dropLegacyTime = (item) => seedMissingLegacyCompletion(state.root, item);
  return { ...state, journal, telemetry, openOwner, readIndex, dropLegacyTime };
}

const historicalCompletion = {
  provider: "codex", threadId: "evidence-thread", turnId: "older",
  status: "completed", finalAnswer: "Original final", model: "gpt-6-astra",
  usage: { inputTokens: 1000, outputTokens: 100 }, usageReported: true, resolveAccount: false,
  startedAt: "2026-11-19T09:25:06.232Z", completedAt: "2026-11-19T10:25:10.714Z",
};

test("legacy terminal without a model settles once against an enriched journal record", async t => {
  const state = await completionRecoveryFixture(t);
  const { commits, runJournal } = state.openOwner();
  const known = { ...historicalCompletion, projectRoot: state.root };
  const legacy = { ...known, model: "" };
  const { outbox } = await commits.commit(legacy);
  await runJournal.projectTurn(known, { body: known.finalAnswer, deferProjection: true });
  await runJournal.ensureTurnUsageFact(known);
  await runJournal.flushTurnProjections([known]);
  assert.equal((await runJournal.turnProjectionStatus(legacy)).current, true);

  state.service.projectTurn = async () => assert.fail("the enriched journal is already current");
  assert.equal((await state.service.deliverOutbox(outbox)).projection, true);
  await state.service.retryPendingProjections();
  assert.deepEqual(await commits.pendingProjections(), []);
  assert.equal((await state.journal.getRecord(legacy)).model, known.model);
  assert.equal((await commits.get(legacy)).payload.completion.model, "");
});

test("terminal readback still rejects a different supplied model, usage or body", async t => {
  const state = await completionRecoveryFixture(t);
  const { commits, runJournal } = state.openOwner();
  for (const [field, value] of Object.entries({
    model: "another-model", usage: { inputTokens: 17, outputTokens: 100 }, body: "Different final",
  })) {
    const completion = { ...historicalCompletion, projectRoot: state.root, turnId: field,
      model: field === "model" ? historicalCompletion.model : "" };
    const { outbox } = await commits.commit(completion);
    state.service.readTurnProjection = async input => {
      const status = await runJournal.turnProjectionStatus(input);
      if (!status?.record) return status;
      return { ...status, record: { ...status.record, [field]: value } };
    };
    await assert.rejects(state.service.deliverOutbox(outbox), /readback is incomplete/u, field);
    assert.ok((await commits.pendingProjections()).some(item => item.turnId === field));
  }
});

test("journal delivery settles saved and legacy project bindings after worktree removal", async t => {
  const state = await completionRecoveryFixture(t, { includeNestedProjects: true });
  const repository = state.root;
  const original = path.join(repository, "app");
  const managedCheckoutRoot = path.join(state.root, "task-worktrees");
  const worktree = key => path.join(managedCheckoutRoot, "11111111-1111-4111-8111-111111111111", key);
  const knownCheckout = worktree(taskRepositoryKey(repository));
  let workspaceDirectory = original;
  const setProjectResolver = runJournal => {
    runJournal.resolveJournalProject = (directory, { streamId } = {}) =>
      journalProjectFromWorkingDirectory(directory, {
        managedCheckoutRoot,
        configuredProject: runJournal.findProject,
        workspaceDirectory: streamId ? workspaceDirectory : null,
        registeredDirectories: () => [repository],
      });
  };

  const firstOwner = state.openOwner();
  setProjectResolver(firstOwner.runJournal);
  const launch = { streamId: "workspace-stream" };
  const workingDirectory = path.join(knownCheckout, "app");
  const ordinary = await firstOwner.runJournal.projectForWorkingDirectory(original, launch);
  const isolated = await firstOwner.runJournal.projectForWorkingDirectory(workingDirectory, launch);
  assert.equal(ordinary.path, original);
  assert.equal(isolated.path, original);

  const stable = { ...historicalCompletion, turnId: "stable", projectRoot: workingDirectory };
  const first = await firstOwner.commits.commit(stable, { run: { ...stable, journalProjectRoot: isolated.path } });
  assert.equal(first.terminal.terminalRevision, 1);
  assert.equal(first.terminal.payload.completion.journalProjectRoot, original);
  workspaceDirectory = path.join(repository, "moved");
  const second = await firstOwner.commits.commit({ ...stable, finalAnswer: "Revised final" });
  assert.equal(second.terminal.terminalRevision, 2);
  assert.equal(second.terminal.payload.completion.journalProjectRoot, original);

  const legacy = { ...historicalCompletion, turnId: "legacy", projectRoot: knownCheckout };
  const unknown = { ...historicalCompletion, turnId: "unknown", projectRoot: worktree("000000000000") };
  await firstOwner.commits.commit(legacy);
  await firstOwner.commits.commit(unknown);

  await firstOwner.usage.close();
  const { commits, usage, runJournal } = state.openOwner();
  setProjectResolver(runJournal);
  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 3 });
  assert.equal((await commits.get(stable)).payload.completion.journalProjectRoot, original);
  assert.equal((await usage.getTurn(stable)).projectRoot, original);
  assert.equal((await usage.getTurn(legacy)).projectRoot, repository);
  assert.equal(await usage.getTurn(unknown), null);
  const [pending] = await commits.pendingProjections();
  assert.equal(pending.turnId, unknown.turnId);
  assert.match(pending.lastError, /^Cannot find journal project for /u);

  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 0 });
  assert.deepEqual(state.readIndex().map(row => row.turnId), ["legacy", "stable"]);
});
test("an identical terminal retry saves a first journal binding without repeating delivery", async t => {
  const state = await completionRecoveryFixture(t);
  const { commits, usage, runJournal } = state.openOwner();
  const completion = {
    ...historicalCompletion, turnId: "late-exact-journal-project",
    projectRoot: path.join(state.root, "removed-managed-copy"),
  };
  const channelIntents = { telegram: {
    requested: true, run: { ...completion, chatId: 7 }, message: completion.finalAnswer,
  } };
  runJournal.findManagedProject = async () => null;
  const first = await commits.commit(completion, { channelIntents });
  const deliveryId = "already-delivered";
  assert.equal(await commits.authorizeTelegramOutboxAttempt(first.outbox, { deliveryId }), true);
  await commits.acknowledgeChannel(first.outbox, { deliveryId });

  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 1 });
  const [unmapped] = await commits.pendingProjections();
  assert.match(unmapped.lastError, /^Cannot find journal project for /u);
  const database = new DatabaseSync(path.join(state.root, "runtime.sqlite"));
  try {
    assert.equal(database.prepare(`
      UPDATE provider_turn_terminal_outbox SET payload_json = ?
      WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision = ?
    `).run(JSON.stringify(unmapped.payload), completion.provider, completion.threadId,
      completion.turnId, unmapped.terminalRevision).changes, 1);
  } finally { database.close(); }

  const run = { ...completion, journalProjectRoot: state.root };
  const enriched = await commits.commit(completion, { run, channelIntents });
  assert.equal(enriched.created, false);
  assert.equal(enriched.terminal.terminalRevision, first.terminal.terminalRevision);
  assert.equal(enriched.terminal.contentHash, first.terminal.contentHash);
  assert.equal(enriched.terminal.committedAt, first.terminal.committedAt);
  assert.equal(enriched.outbox.payload.completion.journalProjectRoot, state.root);
  assert.deepEqual(enriched.outbox.channels, unmapped.channels);
  assert.equal(enriched.outbox.updatedAt, unmapped.updatedAt);
  assert.equal(enriched.outbox.attempts, unmapped.attempts);
  const repeated = await commits.commit(completion, {
    run: { ...run, journalProjectRoot: path.join(state.root, "other-project") }, channelIntents,
  });
  assert.equal(repeated.terminal.payload.completion.journalProjectRoot, state.root);
  assert.equal(repeated.outbox.payload.completion.journalProjectRoot, state.root);

  state.service.now = () => Date.parse(unmapped.updatedAt) + 300_000;
  assert.deepEqual(await state.service.retryPendingProjections(), { processed: 1 });
  assert.equal((await commits.get(completion)).payload.completion.journalProjectRoot, state.root);
  assert.equal((await usage.getTurn(completion)).projectRoot, state.root);
  assert.equal(state.rows().find(row => row.turn_id === completion.turnId).state, "delivered");
  assert.deepEqual(await commits.pendingProjections(), []);
  assert.deepEqual(await state.service.retryPendingTelegram(), { processed: 0 });
});

test("terminal usage read and worker timings retain the original command ID", async (t) => {
  const state = await completionRecoveryFixture(t);
  const { commits, usage, worker } = state.openOwner();
  const trace = createCommandTraceComposition({ dataDir: state.root });
  try {
    await trace.initialize();
    state.service.commandTrace = trace.service;
    usage.setTraceService(trace.service);
    worker.setTraceService(trace.service);
    const commandId = "terminal-usage-original";
    const completion = { ...historicalCompletion, projectRoot: state.root,
      clientUserMessageId: commandId, finalAnswer: "PRIVATE FINAL RESULT" };
    const committed = await commits.commit(completion);
    await state.service.deliverOutbox(committed.outbox);
    const spans = await trace.service.readCommandTimeline(commandId);
    const read = spans.find(span => span.stage === "journal-usage-fact-record-read" && span.outcome === "succeeded");
    const measured = spans.find(span => span.stage === "usage-worker-request"
      && span.metadata.action === "ensure-turn-fact" && span.outcome === "succeeded");
    assert.ok(read?.metadata.queueWaitMs >= 0);
    assert.ok(read?.metadata.ownerWorkMs >= 0);
    assert.ok(measured?.metadata.queueWaitMs >= 0);
    assert.ok(measured?.metadata.durationMs >= 0);
    assert.ok(measured?.metadata.workerThreadId > 0);
    assert.ok(spans.some(span => span.stage === "terminal-usage-fact" && span.outcome === "succeeded"));
    assert.ok(spans.some(span => span.stage === "terminal-outbox-ack" && span.outcome === "succeeded"));
    assert.doesNotMatch(JSON.stringify([read.metadata, measured.metadata]), /PRIVATE FINAL RESULT/u);
    const [fact] = await worker.events();
    const refined = { ...fact, usage: { ...fact.usage, inputTokens: fact.usage.inputTokens + 100 } };
    for (const [originalId, expectedUpdates] of [["terminal-usage-update", 1], ["terminal-usage-replay", 0]]) {
      const result = await worker.ensureTurnFact(refined, { traceCommandId: originalId });
      assert.equal(result.updated, expectedUpdates);
      assert.equal(Object.hasOwn(result, "queueWaitMs"), false);
      const persisted = (await trace.service.readCommandTimeline(originalId))
        .find(span => span.stage === "usage-worker-request" && span.outcome === "succeeded");
      assert.equal(persisted?.metadata.updated, expectedUpdates);
      assert.ok(persisted?.metadata.queueWaitMs >= 0);
      assert.ok(persisted?.metadata.durationMs >= 0);
    }
    const rejectedId = "terminal-usage-rejected";
    await assert.rejects(worker.ensureTurnFact({}, { traceCommandId: rejectedId }), /local usage turn fact identity/u);
    const rejected = (await trace.service.readCommandTimeline(rejectedId))
      .find(span => span.stage === "usage-worker-request" && span.outcome === "failed");
    assert.ok(rejected?.metadata.queueWaitMs >= 0);
    assert.ok(rejected?.metadata.durationMs >= 0);
    assert.equal((await worker.events()).length, 1);
  } finally { await trace.store.close(); }
});

test("terminal projection retries a changed measurement mask and acknowledges the exact persisted fact", async (t) => {
  const state = await completionRecoveryFixture(t);
  const { commits, runJournal } = state.openOwner();
  const trace = createCommandTraceComposition({ dataDir: state.root });
  try {
    await trace.initialize();
    state.service.commandTrace = trace.service;
    const completion = { ...historicalCompletion, projectRoot: state.root,
      clientUserMessageId: "measured-terminal", usage: { inputTokens: 23, outputTokens: 0,
        measuredTokenFields: "inputTokens,outputTokens" } };
    const committed = await commits.commit(completion);
    const ensure = (...args) => runJournal.ensureTurnUsageFact(...args);
    state.service.ensureTurnUsageFact = async (...args) => {
      const result = await ensure(...args);
      const db = new DatabaseSync(path.join(state.root, "journal.sqlite"));
      try {
        assert.equal(db.prepare("UPDATE usage_sync_events SET measured_token_fields = 'inputTokens'").run().changes, 1);
      } finally { db.close(); }
      return result;
    };
    await assert.rejects(state.service.deliverOutbox(committed.outbox), /readback is incomplete/u);
    const pending = await commits.pendingProjections();
    assert.equal(pending.length, 1);
    state.service.ensureTurnUsageFact = ensure;
    assert.equal((await state.service.deliverOutbox(pending[0])).projection, true);
    const checked = await runJournal.turnProjectionStatus(completion);
    assert.equal(checked.usageFact.usage.measuredTokenFields, "inputTokens,outputTokens");
    assert.equal(checked.current, true);
    assert.deepEqual(await commits.pendingProjections(), []);
    const spans = await trace.service.readCommandTimeline(completion.clientUserMessageId);
    assert.ok(spans.some(span => span.stage === "terminal-outbox-retry" && span.metadata.usageFactMatches === false));
    assert.equal(spans.filter(span => span.stage === "terminal-outbox-ack" && span.outcome === "succeeded").length, 1);
  } finally { await trace.store.close(); }
});

test("Codex releases after durable final and resumes attachment discovery after reopening", async (t) => {
  const state = await fixture(t, 1);
  const known = { id: "codex-generated-early", name: "early.png" };
  const late = { id: "codex-generated-late", name: "late.png" };
  const run = { ...state.completions[0], id: "attachment-run", clientUserMessageId: "attachment-command",
    responseAttachments: [known],
    rolloutChangeTrackingKnown: true, telegramDeliveryRequested: false };
  const { promise: atRelease, resolve: enterRelease } = Promise.withResolvers();
  const { promise: release, resolve: leaveRelease } = Promise.withResolvers();
  const { promise: scanned, resolve: enterScan } = Promise.withResolvers();
  const { promise: scan, resolve: leaveScan } = Promise.withResolvers();
  const timers = new Map();
  let nextTimer = 0;
  const waitFor = async (condition) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail("attachment recovery did not settle");
  };
  let now = 0;
  let scans = 0;
  let releases = 0;
  const recoveryTrace = [];
  const newStore = () => new ProviderTurnTerminalStore({ dataDir: state.root });
  const createOwner = (store, resolveCodexTerminalAttachments) => {
    const owner = new TurnEndDeliveryService({
      notifications: { markDelivered() {} },
      terminalCommits: new TerminalTurnCommitService({ store }),
      attachmentRecoveryStore: store, resolveCodexTerminalAttachments,
      commandTrace: new CommandTraceService({
        store: { appendBestEffort(span) { recoveryTrace.push(span); return true; } },
      }),
      taskRuns: { forEvent: () => null }, now: () => now,
      setTimer(fn, delay) { const id = ++nextTimer; timers.set(id, { fn, delay }); return id; },
      clearTimer(id) { timers.delete(id); },
    });
    owner.deliverOutbox = async () => null;
    owner.retryPendingProjections = async () => {};
    return owner;
  };
  const flushTimers = () => {
    for (const [id, timer] of [...timers]) {
      if (timer.delay > 0) continue;
      timers.delete(id);
      timer.fn();
    }
  };
  const firstStore = newStore();
  const first = createOwner(firstStore, () => { scans++; });
  const finalizer = new CodexRunFinalizer({
    notifications: { get: () => null, recordCompletion: value => value },
    turnStarts: new Map(), runTitle: () => "Task", currentChatId: () => null,
    defaultNotificationChatId: () => null, discardContextCompaction: async () => false,
    commitTerminal: (...args) => first.commit(...args),
    deliverTerminal: async () => null, markRunCompleted: async () => {},
    completeRun: async () => { releases++; enterRelease(); await release; },
    holdAttachmentRecovery: id => first.holdAttachmentRecovery(id),
    resolveTerminalAttachments: async () => assert.fail("foreground attachment scan"),
  });
  const finalizing = finalizer.finalize(run, { answer: "Preserved final", tracker: { imageGenerationCount: 2 } });
  await atRelease;
  const committed = await firstStore.get(run);
  assert.equal(committed.finalAnswer, "Preserved final");
  assert.deepEqual(committed.payload.completion.responseAttachments, [known]);
  assert.equal((await firstStore.nextAttachmentRecoveries()).length, 1);
  first.startProjectionRecovery();
  flushTimers();
  await firstStore.nextAttachmentRecoveries();
  assert.equal(scans, 0);
  leaveRelease();
  await finalizing;
  first.stopProjectionRecovery();
  await firstStore.nextAttachmentRecoveries();

  const reopened = newStore();
  const second = createOwner(reopened, async (details, turnId, { onSettled, onRolloutLookup, verifySnapshotCompleteness }) => {
    assert.equal(details.threadId, run.threadId);
    assert.equal(turnId, run.turnId);
    assert.equal(verifySnapshotCompleteness, true);
    assert.equal(details.imageGenerationCount, 2);
    scans++;
    if (scans === 1) {
      assert.equal(await onRolloutLookup(async () => null), null);
      const failure = new Error("private diagnostic detail");
      await assert.rejects(onRolloutLookup(async () => { throw failure; }), error => error === failure);
      assert.equal(await onRolloutLookup(async () => "rollout"), "rollout");
      enterScan();
      await scan;
      return [known];
    }
    onSettled();
    return [known, late];
  });
  second.startProjectionRecovery();
  t.after(() => second.stopProjectionRecovery());
  flushTimers();
  await scanned;
  assert.equal(releases, 1);
  assert.equal((await reopened.get(run)).terminalRevision, 1);
  leaveScan();
  await waitFor(async () => (await reopened.nextAttachmentRecoveries())[0]?.retryAtMs > 0);
  now = (await reopened.nextAttachmentRecoveries())[0].retryAtMs;
  second.stopProjectionRecovery();
  second.startProjectionRecovery();
  flushTimers();
  await waitFor(async () => (await reopened.nextAttachmentRecoveries()).length === 0);
  const enriched = await reopened.get(run);
  assert.equal(enriched.finalAnswer, "Preserved final");
  assert.equal(enriched.terminalRevision, 2);
  assert.deepEqual(enriched.payload.history.responseAttachments, [known, late]);
  assert.equal(releases, 1);
  const lookups = recoveryTrace.filter(span => span.stage === "codex-terminal-attachment-lookup");
  assert.deepEqual([...new Set(lookups.map(span => span.commandId))], [run.clientUserMessageId]);
  assert.deepEqual(lookups.map(span => span.outcome),
    ["started", "unknown", "started", "failed", "started", "succeeded"]);
  assert.equal(JSON.stringify(lookups).includes("private diagnostic detail"), false);
});

test("inconclusive attachment lookups back off, keep known files prompt and settle on exact evidence", async t => {
  const saved = await fixture(t, 2);
  const completion = { ...saved.completions[0], clientUserMessageId: "attachment-backoff" };
  await saved.terminal.commit(completion, { attachmentRecovery: { imageGenerationCount: 0 } });
  let now = 1;
  let rolloutAvailable = false;
  let rolloutShowsImage = true;
  let observedTurnId = completion.turnId;
  let lookups = 0;
  let owner;
  let pump;
  const imagePath = path.join(saved.root, "late.png");
  const attachmentRoot = path.join(saved.root, "attachments");
  const imported = createCodexAssistantAttachmentImporter({
    attachmentRoot, generatedImageRoot: saved.root, temporaryRoot: saved.root,
  });
  const spans = [];
  const projections = [];
  const resolver = createCodexTerminalAttachmentResolver({
    knownRolloutPath: async () => {
      lookups++;
      return rolloutAvailable ? "private-path" : null;
    },
    readRolloutActivity: async () => ({
      terminalStatusesByTurnId: { [observedTurnId]: "completed" },
      generatedImageSources: rolloutShowsImage
        ? { [observedTurnId]: [{ type: "generated-path", value: imagePath }] } : {},
    }),
    importAttachments: imported,
  });
  const createOwner = store => {
    const service = new TurnEndDeliveryService({
      notifications: { markDelivered() {} },
      terminalCommits: new TerminalTurnCommitService({ store }),
      attachmentRecoveryStore: store, resolveCodexTerminalAttachments: resolver,
      commandTrace: new CommandTraceService({
        store: { appendBestEffort(span) { spans.push(span); return true; } },
      }),
      taskRuns: { forEvent: () => null }, now: () => now,
      setTimer(fn) { pump = fn; return fn; },
      clearTimer(fn) { if (pump === fn) pump = null; },
    });
    service.retryPendingProjections = async () => {};
    service.deliverOutbox = async item => { projections.push(item.terminalRevision); };
    return service;
  };
  t.after(() => owner?.stopProjectionRecovery());
  const runAt = async (store, at, expected) => {
    now = at;
    owner?.stopProjectionRecovery();
    owner = createOwner(store);
    owner.startProjectionRecovery();
    pump();
    for (let retry = 0; retry < 100; retry++) {
      const [job] = await store.nextAttachmentRecoveries();
      if ((job?.retryAtMs ?? null) === expected && pump) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail("attachment recovery did not reach the expected deadline");
  };
  const store = saved.terminal.store;
  await runAt(store, 1, 30_001);
  await runAt(new ProviderTurnTerminalStore({ dataDir: saved.root }), 30_001, 90_001);
  await runAt(store, 60_001, 90_001);
  assert.equal(lookups, 2);
  assert.equal((await store.nextAttachmentRecoveries())[0].details.quietAttempts, 2);
  assert.deepEqual(spans.filter(span => span.stage === "codex-terminal-attachment-recovery" && span.outcome === "unknown")
    .map(span => span.metadata.recoveryCheck),
    ["rollout-not-found", "rollout-not-found"]);

  rolloutAvailable = true;
  await runAt(store, 90_001, 120_001);
  const firstFound = await store.get(completion);
  const [missing] = firstFound.payload.completion.responseAttachments;
  assert.equal(firstFound.terminalRevision, 2);
  assert.equal(missing.missing, true);

  rolloutAvailable = false;
  const reopened = new ProviderTurnTerminalStore({ dataDir: saved.root });
  await runAt(reopened, 120_001, 150_001);
  await runAt(reopened, 150_001, 180_001);
  assert.equal((await reopened.nextAttachmentRecoveries())[0].details.quietAttempts, 0);
  assert.equal((await reopened.get(completion)).terminalRevision, 2);
  assert.deepEqual(projections, [2]);

  rolloutAvailable = true;
  rolloutShowsImage = false;
  await runAt(reopened, 180_001, 210_001);
  assert.equal((await reopened.get(completion)).terminalRevision, 2);
  assert.deepEqual(projections, [2]);

  rolloutShowsImage = true;
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  await writeFile(imagePath, bytes);
  await runAt(reopened, 210_001, null);
  const terminal = await store.get(completion);
  assert.equal(terminal.terminalRevision, 3);
  const [{ id, missing: stillMissing }] = terminal.payload.completion.responseAttachments;
  assert.equal(id, missing.id);
  assert.equal(stillMissing, undefined);
  assert.deepEqual(await readFile(path.join(attachmentRoot, id)), bytes);
  await runAt(reopened, 240_001, null);
  assert.deepEqual(projections, [2, 3]);
  assert.equal(lookups, 7);
  assert.equal(JSON.stringify(spans).includes("late.png"), false);

  const noImage = saved.completions[1];
  await saved.terminal.commit(noImage, { attachmentRecovery: { imageGenerationCount: 0 } });
  observedTurnId = noImage.turnId;
  rolloutShowsImage = false;
  await runAt(reopened, 240_001, null);
  await runAt(reopened, 270_001, null);
  assert.equal(lookups, 8);
  assert.equal((await reopened.get(noImage)).terminalRevision, 1);
  assert.deepEqual(projections, [2, 3]);
});

test("attachment recovery joins an existing exact terminal and stays settled on replay after reopening", async (t) => {
  const state = await fixture(t, 1);
  const completion = state.completions[0];
  const options = { attachmentRecovery: { imageGenerationCount: 1 }, preserveResponseAttachments: true };
  const initial = await state.terminal.commit(completion);
  const repeated = await state.terminal.commit(completion, options);
  assert.equal(repeated.terminal.terminalRevision, initial.terminal.terminalRevision);
  const [pending] = await state.terminal.store.nextAttachmentRecoveries();
  assert.equal(pending.turnId, completion.turnId);
  const image = { id: "codex-generated-late", name: "late.png" };
  const enriched = await state.terminal.enrichResponseAttachments(completion, {
    mergeRecovered: true, resolveAttachments: () => [image],
  });
  assert.equal(enriched.terminal.terminalRevision, 2);
  await state.terminal.store.updateAttachmentRecovery(pending, null);

  const reopened = new ProviderTurnTerminalStore({ dataDir: state.root });
  const result = await new TerminalTurnCommitService({ store: reopened }).commit(completion, options);
  assert.equal(result.terminal.terminalRevision, 2);
  assert.deepEqual(result.terminal.payload.completion.responseAttachments, [image]);
  assert.deepEqual(result.terminal.payload.history.responseAttachments, [image]);
  assert.deepEqual(await reopened.nextAttachmentRecoveries(), []);
});

test("repeated real Codex finalization retains the exact durable time after delivery and registry restart", async (t) => {
  const state = await completionRecoveryFixture(t);
  const owner = state.openOwner();
  const { service } = state;
  let notifications = new TurnEndNotificationRegistry();
  let clock = new Date(historicalCompletion.completedAt);
  const launch = () => new CodexRunFinalizer({
    turnStarts: new Map(), notifications, resolveTerminalAttachments: async () => [],
    discardContextCompaction: async () => false, refreshTaskDiff: async () => {},
    runTitle: () => "Fixture", currentChatId: () => null, defaultNotificationChatId: () => null,
    commitTerminal: (...args) => service.commit(...args),
    deliverTerminal: async (item) => {
      await service.deliverOutbox(item);
      notifications.markDelivered(item);
    },
    markRunCompleted: async () => {}, completeRun: async () => {},
  });
  const run = {
    ...historicalCompletion, id: "run-1", projectRoot: state.root, telegramDeliveryRequested: false,
  };
  const finish = (finalizer, answer) => finalizer.finalize(run, {
    answer, tracker: { usage: historicalCompletion.usage, reported: true, model: historicalCompletion.model },
  });
  t.mock.timers.enable({ apis: ["Date"], now: clock });
  try {
    const finalizer = launch();
    await finish(finalizer, "First final");
    assert.equal(notifications.get(run), null);
    clock = new Date("2026-11-26T10:45:00Z");
    t.mock.timers.setTime(clock.getTime());
    await finish(finalizer, "Enriched final");
    assert.equal((await owner.commits.store.get(run)).payload.completion.completedAt, historicalCompletion.completedAt);
    // The in-memory registry after restart can return a new observation for this old identity.
    notifications = new TurnEndNotificationRegistry();
    const restarted = launch();
    await finish(restarted, "New final metadata");
    await finish(restarted, "New final metadata");
    const latest = await owner.commits.store.get(run);
    assert.equal(latest.terminalRevision, 3);
    assert.equal(latest.lastMessage.updatedAt, historicalCompletion.completedAt);
    assert.equal(latest.payload.completion.completedAt, historicalCompletion.completedAt);
    assert.deepEqual(state.readIndex().map((row) => row.completedAtMs), [Date.parse(historicalCompletion.completedAt)]);
    assert.equal((await owner.worker.events()).length, 1);
  } finally {
    t.mock.timers.reset();
  }
});

test("legacy missing time is repaired from the exact earlier revision across pending recovery and acknowledged rebuild", async (t) => {
  const state = await completionRecoveryFixture(t);
  let owner = state.openOwner();
  const target = { ...historicalCompletion, projectRoot: state.root };
  const pending = { ...target, turnId: "pending", finalAnswer: "Pending final" };
  const independent = { ...target, threadId: "parallel-thread", turnId: "parallel",
    finalAnswer: "Independent long turn", completedAt: "2026-11-19T10:55:00.000Z" };
  const nowDay = { ...target, turnId: "control", finalAnswer: "Correct current day",
    startedAt: "2026-11-26T10:01:00.000Z", completedAt: "2026-11-26T10:02:00.000Z" };
  const erroneousAt = "2026-11-26T10:41:37.878Z";
  const oldRuntimeEvidence = async (completion) => {
    const first = await owner.commits.commit(completion);
    await owner.commits.acknowledge(await owner.commits.claim(first.outbox));
    const later = await owner.commits.commit({ ...completion, finalAnswer: completion.finalAnswer + " enriched" });
    state.dropLegacyTime(later.outbox);
    await state.telemetry.upsert({ ...completion, finalPhase: "completed",
      completedAtMs: Date.parse(completion.completedAt) + 11 });
    return later.outbox;
  };
  const acknowledged = await oldRuntimeEvidence(target);
  await owner.commits.acknowledge(await owner.commits.claim(acknowledged));
  const pendingOutbox = await oldRuntimeEvidence(pending);
  await state.service.deliverOutbox((await owner.commits.commit(independent)).outbox);
  await state.service.deliverOutbox((await owner.commits.commit(nowDay)).outbox);
  await owner.usage.recordAutomaticAndProject({ ...target, completedAt: erroneousAt,
    accountKey: "chatgpt:historical", accountAttribution: "exact", deferProjection: true });
  const prior = { ...(await state.journal.getRecord(target)), observedAt: erroneousAt };
  await state.journal.upsertRecords([prior]);
  await owner.runJournal.ensureTurnUsageFact(target);
  await owner.runJournal.flushTurnProjections([target]);
  const beforeFact = (await owner.worker.events()).find((entry) => entry.completedAt === erroneousAt);
  assert.ok(beforeFact);
  assert.equal(state.readIndex().find((row) => row.turnId === target.turnId).completedAtMs, Date.parse(erroneousAt));

  await owner.usage.close();
  owner = state.openOwner();
  await state.service.retryPendingProjections({ recoverProjecting: true });
  const repaired = await owner.usage.getTurn(pending);
  assert.ok(repaired, JSON.stringify(state.events.filter(event => event[0] === "error")));
  assert.equal(repaired.completedAt, pending.completedAt);
  assert.equal(state.rows().find((row) => row.turn_id === pending.turnId
    && row.terminal_revision === pendingOutbox.terminalRevision).state, "delivered");
  const pinned = { expectedCompletedAt: erroneousAt };
  const request = { ...pinned, threadId: target.threadId, turnId: target.turnId,
    terminalRevision: acknowledged.terminalRevision, runtimeDataDir: state.root,
    databaseFile: path.join(state.root, "journal.sqlite") };
  assert.equal((await state.service.recoverJournalCompletion({ ...acknowledged, terminalRevision: 1 }, pinned)).eligible, false);
  const cli = fileURLToPath(new URL("../../turn-completion-recovery.mjs", import.meta.url));
  const command = [cli, state.root, request.databaseFile, request.threadId, request.turnId,
    String(request.terminalRevision), request.expectedCompletedAt];
  const preview = JSON.parse(execFileSync(process.execPath, command, { encoding: "utf8" }));
  assert.deepEqual(preview, await state.service.recoverJournalCompletion(acknowledged, pinned));
  assert.throws(() => execFileSync(process.execPath, [...command, "--apply"], { stdio: "pipe" }),
    /Apply requires the configured turn-end delivery owner/u);
  await assert.rejects(recoverCompletionFromDatabase({ ...request, apply: true }), /configured.*owner/u);
  assert.deepEqual(preview.recovery, {
    originalCompletedAt: erroneousAt, completedAt: target.completedAt, terminalRevision: 2,
    sourceRevision: 1, providerCompletedAt: "2026-11-19T10:25:10.725Z",
  });
  assert.equal(preview.applied, false);
  assert.deepEqual(await state.journal.getRecord(target), prior);

  const historyOptions = { range: "all", now: Date.parse("2026-11-27T12:00:00Z") };
  const beforeHistory = await owner.usage.usageHistory(historyOptions);
  const beforeRepairEffects = state.events.length;
  const beforeRows = state.rows();
  owner.runJournal.flushTurnProjections = async () => { throw new Error("interrupted after write"); };
  await assert.rejects(state.service.recoverJournalCompletion(acknowledged, { ...pinned, apply: true }),
    /interrupted after write/u);
  await owner.usage.close();
  owner = state.openOwner();
  const retry = await recoverCompletionFromDatabase({ ...request, apply: true, turnEndDelivery: state.service });
  assert.equal(retry.unchanged, true);
  assert.equal(retry.projectionPending, false);
  assert.deepEqual(state.rows(), beforeRows);
  assert.equal(state.events.length, beforeRepairEffects);
  assert.deepEqual(await state.journal.getRecord(target), {
    ...prior, completedAt: target.completedAt, completionRecovery: preview.recovery,
  });
  const indexed = state.readIndex();
  assert.equal(indexed.length, 4);
  assert.ok(indexed.every((row) => row.workspaceId === "workspace"));
  assert.equal(indexed.find((row) => row.turnId === target.turnId).streamId, target.threadId);
  const expectedDate = new Date(target.completedAt).toLocaleDateString("ru-RU");
  assert.equal(indexed.find((row) => row.turnId === target.turnId).date, expectedDate);
  assert.equal(indexed.filter((row) => row.date === expectedDate).length, 3);
  assert.equal(indexed.filter((row) => row.date === new Date(erroneousAt).toLocaleDateString("ru-RU")).length, 1);
  const facts = await owner.worker.events();
  assert.equal(facts.length, 4);
  const repairedFact = facts.find((entry) => entry.eventId === beforeFact.eventId);
  assert.equal(repairedFact.completedAt, target.completedAt);
  assert.deepEqual(repairedFact.usage, beforeFact.usage);
  const history = await owner.usage.usageHistory(historyOptions);
  assert.ok(history.totalDurationSeconds >= 10_800 && history.totalDurationSeconds < 20_000,
    "valid long and overlapping turns remain counted");
  assert.equal(history.totalCredits, beforeHistory.totalCredits, "all four turns retain their original token usage");
  const creditsOn = (history, date) => history.points.filter((point) => (
    new Date(point.at).toLocaleDateString("ru-RU") === date
  )).reduce((sum, point) => sum + point.credits, 0);
  const erroneousDate = new Date(erroneousAt).toLocaleDateString("ru-RU");
  assert.ok(creditsOn(history, expectedDate) > creditsOn(beforeHistory, expectedDate));
  assert.ok(creditsOn(history, erroneousDate) < creditsOn(beforeHistory, erroneousDate));
  const later = "2026-11-19T10:25:42.000Z";
  const correction = await state.service.correctFromExactProviderTerminal(acknowledged,
    { status: "aborted", completedAt: later, finalAnswer: "Confirmed corrected status" });
  assert.equal(correction.corrected, true);
  assert.equal((await owner.usage.getTurn(target)).completedAt, later);
  assert.equal((await state.service.recoverJournalCompletion(acknowledged, { ...pinned, apply: true })).eligible, false);
});

test("exact telemetry backfills missing completion while an unproven time remains undated and separately counted", async (t) => {
  const state = await completionRecoveryFixture(t);
  const owner = state.openOwner();
  const known = { ...historicalCompletion, projectRoot: state.root, runId: "known-run",
    turnId: "known-from-telemetry", completedAt: "" };
  const unknown = { ...known, runId: "right-run", turnId: "unknown" };
  const verifiedAt = historicalCompletion.completedAt;
  await state.telemetry.upsert({ ...known, finalPhase: "completed", completedAtMs: Date.parse(verifiedAt) });
  await state.telemetry.upsert({ ...unknown, runId: "some-other-run",
    finalPhase: "completed", completedAtMs: Date.parse(verifiedAt) });
  await owner.commits.commit(known);
  await owner.commits.commit(unknown);
  await state.service.retryPendingProjections();
  assert.ok(state.rows().every((row) => row.state === "delivered"));
  assert.equal((await owner.runJournal.turnProjectionStatus(unknown)).current, true);
  assert.equal((await owner.usage.getTurn(known)).completedAt, verifiedAt);
  assert.equal((await owner.usage.getTurn(unknown)).completedAt, "");
  assert.deepEqual(state.readIndex().map((row) => row.turnId), [known.turnId]);
  assert.equal((await owner.worker.events()).length, 1);
  const history = await owner.usage.usageHistory({ range: "all", now: Date.parse("2026-11-27T12:00:00Z") });
  assert.equal(history.undatedUsage.turnCount, 1);
  assert.equal(history.undatedUsage.credits, history.totalCredits);
  assert.ok(history.totalCredits > 0);
});


test("historical completion repair refuses a superseded terminal revision before changing its journal or usage fact", async (t) => {
  const state = await completionRecoveryFixture(t);
  const owner = state.openOwner();
  const target = { ...historicalCompletion, projectRoot: state.root };
  const wrong = "2026-11-26T10:41:37.878Z";
  const later = "2026-11-19T10:28:00.000Z";
  const first = await owner.commits.commit(target);
  await owner.commits.acknowledge(await owner.commits.claim(first.outbox));
  const second = await owner.commits.commit({ ...target, finalAnswer: "Missing legacy date" });
  await owner.commits.acknowledge(await owner.commits.claim(second.outbox));
  state.dropLegacyTime(second.outbox);
  await owner.usage.recordAutomaticAndProject({ ...target, completedAt: wrong, deferProjection: true });
  const previous = { ...(await state.journal.getRecord(target)), observedAt: wrong };
  await state.journal.upsertRecords([previous]);
  await owner.runJournal.ensureTurnUsageFact(target);
  await owner.runJournal.flushTurnProjections([target]);
  const expectedFacts = await owner.worker.events();

  const pinned = gate();
  const resume = gate();
  const readEvidence = owner.commits.completionTimeEvidence.bind(owner.commits);
  owner.commits.completionTimeEvidence = async (identity, options) => {
    const evidence = await readEvidence(identity, options);
    if (options?.verifyTelemetry) {
      pinned.resolve(evidence);
      await resume.promise;
    }
    return evidence;
  };
  const apply = state.service.recoverJournalCompletion(second.outbox, { expectedCompletedAt: wrong, apply: true });
  const peer = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir: state.root }) });
  try {
    assert.equal((await within(pinned.promise, "repair did not pin rev2")).terminalRevision, 2);
    const correction = await peer.correctFromExactProviderTerminal(target, {
      status: "aborted", completedAt: later, finalAnswer: "New authoritative terminal",
    });
    assert.equal(correction.corrected, true);
    assert.equal(correction.terminal.terminalRevision, 3);
  } finally {
    resume.resolve();
  }
  assert.deepEqual(await apply, { eligible: false, applied: false, reason: "stale-terminal-revision" });
  assert.deepEqual(await state.journal.getRecord(target), previous);
  assert.deepEqual(await owner.worker.events(), expectedFacts);
  await state.service.retryPendingProjections();
  assert.equal((await state.journal.getRecord(target)).completedAt, later);
  assert.equal((await owner.worker.events()).length, 1);
});

test("a later exact completion correction retains HUB-417 start proof and enforces chronology", async (t) => {
  const state = await completionRecoveryFixture(t);
  const owner = state.openOwner();
  const staleStart = "2026-11-16T10:00:00.000Z";
  const provenStart = "2026-11-19T10:23:00.000Z";
  const laterEnd = "2026-11-19T10:28:00.000Z";
  const wrong = "2026-11-26T10:41:37.878Z";
  const target = { ...historicalCompletion, projectRoot: state.root, turnId: "combined-recovery",
    runId: "combined-run", startedAt: staleStart };
  const predecessor = { ...target, turnId: "predecessor", runId: "predecessor-run",
    threadId: target.threadId, completedAt: "2026-11-16T10:30:00.000Z" };
  const first = await owner.commits.commit(target);
  await owner.commits.acknowledge(await owner.commits.claim(first.outbox));
  const second = await owner.commits.commit({ ...target, finalAnswer: "Missing legacy date" });
  await owner.commits.acknowledge(await owner.commits.claim(second.outbox));
  state.dropLegacyTime(second.outbox);
  await owner.usage.recordAutomaticAndProject({ ...predecessor, deferProjection: true });
  await owner.usage.recordAutomaticAndProject({ ...target, completedAt: wrong, deferProjection: true });
  const stored = await state.journal.getRecord(target);
  await state.journal.upsertRecords([{ ...stored, observedAt: wrong }]);
  const telemetry = { ...target, requestedAtMs: Date.parse(provenStart) - 2000,
    acceptedAtMs: Date.parse(provenStart) - 1000, turnStartedAtMs: Date.parse(provenStart),
    completedAtMs: Date.parse(target.completedAt), finalPhase: "completed" };
  await state.telemetry.upsert(telemetry);
  const start = await owner.usage.recoverTurnDuration(target,
    { predecessorTurnId: predecessor.turnId, telemetry }, { apply: true });
  assert.equal(start.recovery.startedAt, provenStart);
  assert.equal((await state.service.recoverJournalCompletion(second.outbox, {
    expectedCompletedAt: wrong, apply: true,
  })).applied, true);
  assert.equal(durationStartForRecord(await state.journal.getRecord(target)), provenStart);
  const correction = await state.service.correctFromExactProviderTerminal(target, {
    status: "aborted", completedAt: laterEnd, finalAnswer: "Later exact finish",
  });
  assert.equal(correction.corrected, true);
  const after = await state.journal.getRecord(target);
  assert.equal(after.startedAt, staleStart);
  assert.deepEqual(after.durationRecovery, start.recovery);
  assert.equal(after.completionRecovery.originalCompletedAt, wrong);
  assert.equal(after.completedAt, laterEnd);
  assert.equal(durationStartForRecord(after), provenStart);
  assert.equal(durationStartForRecord({ ...after, completedAt: "2026-11-19T10:22:00.000Z" }), "");
  assert.equal(durationStartForRecord({ ...after, runId: "foreign-run" }), staleStart);
  for (const turnTimeMode of ["start", "middle", "end"]) {
    const history = await owner.usage.usageHistory({
      range: "24h", turnTimeMode, now: Date.parse("2026-11-19T12:00:00Z"),
    });
    assert.equal(history.totalDurationSeconds, 300);
  }
});


test("telemetry-dated unread final survives newer terminal and reopening the ready-answer reader", async (t) => {
  let readState;
  t.after(async () => { await readState?.close(); });
  const state = await completionRecoveryFixture(t);
  const owner = state.openOwner();
  state.service.rememberLastMessage = (...args) => owner.runJournal.rememberLastMessage(...args);
  const first = { ...historicalCompletion, projectRoot: state.root, runId: "telemetry-exact-run",
    turnId: "telemetry-dated-unread", completedAt: "" };
  const expectedAt = historicalCompletion.completedAt;
  await state.telemetry.upsert({ ...first, finalPhase: "completed", completedAtMs: Date.parse(expectedAt) });
  const raw = await owner.commits.commit(first);
  assert.equal((await state.service.deliverOutbox(raw.outbox)).projection, true);
  assert.equal((await state.journal.getRecord(first)).completedAt, expectedAt);
  assert.equal((await owner.commits.store.get(first)).payload.completion.completedAt, "");
  assert.equal(state.rows().find((row) => row.turn_id === first.turnId).state, "delivered");

  const openReadState = async () => {
    readState = new TaskReadStateStore({ dataDir: state.root });
    await readState.initialize();
    return new DesktopReadModelService({
      snapshot: async ({ projectTask }) => projectTask(first), resolveReadTask: () => null,
      readStateStore: readState, trustedDeviceUserId: () => "local",
      lastTaskMessage: (...args) => owner.runJournal.lastMessageRecord(...args), hasUnread: taskHasUnreadAnswer,
    });
  };
  const firstModel = await openReadState();
  assert.deepEqual((await firstModel.snapshot()).readyAnswers.map((row) => row.turnId), [first.turnId]);

  const later = { ...first, runId: "later-dated-run", turnId: "later-dated-unread", finalAnswer: "Newer final",
    startedAt: "2026-11-19T10:27:00.000Z", completedAt: "2026-11-19T10:29:00.000Z" };
  const committed = await owner.commits.commit(later);
  assert.equal((await state.service.deliverOutbox(committed.outbox)).projection, true);
  await readState.close();
  const after = await (await openReadState()).snapshot();
  assert.equal(after.readCursor, null);
  assert.deepEqual(after.readyAnswers.map((row) => [row.turnId, row.revision, row.completedAt]),
    [[first.turnId, 1, expectedAt], [later.turnId, 1, later.completedAt]]);
  const reopened = new ProviderTurnTerminalStore({ dataDir: state.root });
  const restored = await reopened.get(first);
  assert.equal(restored.lastMessage.updatedAt, expectedAt);
  assert.equal(restored.payload.completion.completedAt, "");

  const superseded = { ...first, turnId: "superseded-ready", runId: "superseded-run" };
  await state.telemetry.upsert({ ...superseded, finalPhase: "completed", completedAtMs: Date.parse(expectedAt) });
  const pending = await owner.commits.commit(superseded);
  const claim = await owner.commits.claim(pending.outbox);
  const correction = await owner.commits.correctFromExactProviderTerminal(superseded, {
    status: "aborted", completedAt: later.completedAt, finalAnswer: "New exact terminal",
  });
  assert.equal(correction.corrected, true);
  assert.equal(await owner.commits.acknowledge({ ...claim, resolvedCompletedAt: expectedAt }), null);
  const current = readState.readyAnswers("codex", first.threadId, null).find((row) => row.turnId === superseded.turnId);
  assert.equal(current.revision, 2);
  assert.equal(current.completedAt, later.completedAt);
});

test("pending legacy completions use bounded shared projections and ACK only after each flush", async (t) => {
  const state = await fixture(t, 18);
  await state.service.retryPending();
  const flushes = state.events.filter(([event]) => event === "flush");
  assert.deepEqual(flushes.map(([, ids]) => ids.length), [16, 2]);
  assert.equal(state.rows().length, 18);
  assert.ok(state.rows().every((row) => row.state === "delivered"));
  const firstFlush = state.events.findIndex(([event]) => event === "flush");
  for (const completion of state.completions.slice(0,16)) {
    const history = state.events.findIndex(([event,id]) => event === "history" && id === completion.turnId);
    const message = state.events.findIndex(([event,id]) => event === "message" && id === completion.turnId);
    assert.ok(history >= 0 && message > history && message < firstFlush,
      'each exact final becomes readable after its own history and before shared journal flush');
  }
  assert.equal(state.events.filter(([event]) => event === "message").length, 36);
  await state.service.retryPending();
  assert.equal(state.events.filter(([event]) => event === "flush").length, 2);
});

function gate() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise,resolve};
}

async function within(promise, description, timeoutMs = 1_500) {
  let timer;
  try {
    return await Promise.race([promise,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new Error(description)),timeoutMs);
    })]);
  } finally {clearTimeout(timer);}
}

test('independent recovery preparation proceeds while an earlier history write is held',async t=>{
  const state=await fixture(t,18);
  const first=gate(),secondEntered=gate();
  const history=state.service.persistHistory;
  state.service.persistHistory=async value=>{
    if(value.turnId==='turn-0')await first.promise;
    if(value.turnId==='turn-1')secondEntered.resolve();
    return history(value);
  };
  const drain=state.service.retryPendingProjections();
  try {
    await within(secondEntered.promise,'second exact turn was serialized behind unrelated held history');
    assert.equal(state.events.some(([event])=>event==='flush'),false);
    assert.equal(state.events.some(([event,id])=>event==='history'&&id==='turn-16'),false,
      'the next page must not bypass the active bounded page');
    assert.equal(state.rows().some(row=>row.state==='delivered'),false);
  } finally {first.resolve();await drain;}
  assert.deepEqual(state.events.filter(([event])=>event==='flush').map(([,ids])=>ids.length),[16,2]);
  assert.ok(state.rows().every(row=>row.state==='delivered'));
});

test('batch persistence fences can coalesce without acknowledging any held save',async t=>{
  const state=await fixture(t,3);
  const stateWritten=gate(),secondSaveEntered=gate();let saves=0;
  state.service.saveState=async()=>{
    saves+=1;if(saves===2)secondSaveEntered.resolve();await stateWritten.promise;
  };
  const drain=state.service.retryPendingProjections();
  try {
    await within(secondSaveEntered.promise,'a later persistence fence was serialized behind the first save');
    assert.ok(state.rows().every(row=>row.state==='projecting'),'no ACK may precede durable state');
    assert.equal(state.events.filter(([event])=>event==='flush').length,1);
  } finally {stateWritten.resolve();await drain;}
  assert.equal(saves,3);assert.ok(state.rows().every(row=>row.state==='delivered'));
});

test('startup is ready while exact projection persistence and ACK remain fenced',async t=>{
  const state=await fixture(t,3);
  const written=gate(),saving=gate();let saveCount=0,ready=0,timers=0;
  state.service.saveState=async()=>{if(++saveCount===3)saving.resolve();await written.promise;};
  const health=createRuntimeHealth(),noop=async()=>{};
  const startup=new AgentHubStartupCoordinator({telegramEnabled:false,health,
    startMiniApp:noop,startDesktopControl:noop,startRuntimeCommand:noop,startHubMcp:noop,
    sanitizeRollouts:noop,initializeProvider:noop,providerIsRunning:()=>true,
    recoverRuns:noop,retryTerminalProjections:()=>state.service.retryPendingProjections({recoverProjecting:true}),
    retryNotifications:noop,restoreBackgroundJobs:noop,registerTelegramCommands:noop,
    hasPendingRestart:()=>true,finalizeRestart:noop,
    markReady:async()=>{ready+=1;},
    startTimers:()=>{timers+=1;},readyMessage:()=>'',backfillProviderMetadata:noop,
    pollTelegram:noop,waitForever:noop,log(){},logError(){},
  });
  const start=startup.start();
  try {
    await within(saving.promise,'startup did not reach the bounded projection persistence fences');
    assert.equal(health.snapshot().ready,true);assert.equal(ready,1);assert.equal(timers,1);
    assert.ok(state.rows().every(row=>row.state==='projecting'));
  } finally {written.resolve();await start;await startup.waitForBackgroundWork();}
  assert.equal(ready,1);assert.equal(timers,1);assert.equal(health.snapshot().ready,true);
});

test('a late older preparation cannot replace a newer last-message projection',async t=>{
  const state=await fixture(t,2);
  const older=gate(),newer=gate();
  const journal=new RunJournalService({usageStore:{},findProject:()=>({path:state.root})});
  state.service.rememberLastMessage=(...args)=>journal.rememberLastMessage(...args);
  state.service.persistHistory=async value=>{if(value.turnId==='turn-0')await older.promise;};
  state.service.projectTurn=async value=>{if(value.turnId==='turn-1')newer.resolve();return {projectionDeferred:true};};
  const drain=state.service.retryPendingProjections();
  try {
    await within(newer.promise,'newer independent preparation did not progress');
    assert.equal(journal.lastMessageRecord(state.completions[1]).turnId,'turn-1');
  } finally {older.resolve();await drain;}
  assert.equal(journal.lastMessageRecord(state.completions[1]).turnId,'turn-1');
  assert.equal(journal.lastMessage(state.completions[1]),'Answer 1');
});

test('a rejected persistence fence keeps only its unacknowledged revision retryable',async t=>{
  const state=await fixture(t,3);let attempts=0;
  state.service.saveState=async()=>{if(++attempts===1)throw new Error('durable state unavailable');};
  await state.service.retryPendingProjections();
  assert.deepEqual(state.rows().map(row=>row.state),['pending','delivered','delivered']);
  assert.equal(state.service.delivering.size,0);
  state.completions.splice(0);state.service.saveState=async()=>{};
  await state.service.retryPendingProjections();assert.ok(state.rows().every(row=>row.state==='delivered'));
});

test("failed or deferred shared projection leaves every exact revision retryable", async (t) => {
  const state = await fixture(t);
  const successful = state.service.flushTurnProjections;
  for (const failure of [new Error("worker failed"), { projectionDeferred: true, reason: "stale-journal-revision" }, undefined]) {
    state.service.flushTurnProjections = async () => {
      if (failure instanceof Error) throw failure;
      return failure;
    };
    await state.service.retryPending();
    assert.ok(state.rows().every((row) => row.state === "pending" && row.terminal_revision === 1));
    assert.equal(state.events.filter(([event]) => event === "message").length, 3);
    state.events.splice(0);
    assert.equal(state.service.delivering.size, 0);
  }
  state.service.flushTurnProjections = successful;
  await state.service.retryPending();
  assert.ok(state.rows().every((row) => row.state === "delivered" && row.terminal_revision === 1));
});

test("legacy migration batch retains pending work beyond the store's default recovery page", async (t) => {
  const state = await fixture(t, 18);
  const pending = state.terminal.pending.bind(state.terminal);
  state.terminal.pending = () => pending({ limit: 2 });
  await state.service.retryPending();
  assert.equal(state.rows().length, 18);
  assert.ok(state.rows().every((row) => row.state === "delivered"));
});

test("one failed history does not acknowledge that turn or starve successful batch members", async (t) => {
  const state = await fixture(t);
  state.service.persistHistory = async (value) => {
    if (value.turnId === "turn-1") throw new Error("history unavailable");
  };
  await state.service.retryPending();
  assert.deepEqual(state.rows().map((row) => row.state), ["delivered", "pending", "delivered"]);
  assert.deepEqual(state.events.find(([event]) => event === "flush")[1], ["turn-0", "turn-2"]);
});

test("same-revision live delivery cannot steal a staged claim and late correction keeps its own pending revision", async (t) => {
  const state = await fixture(t, 1);
  const original = state.completions[0];
  const committed = await state.terminal.commit(original);
  state.service.flushTurnProjections = async () => {
    assert.equal(await state.service.deliverOutbox(committed.outbox), false);
    await state.terminal.commit({ ...original, finalAnswer: "Richer exact final" });
    return { projected: true };
  };
  await state.service.retryPending();
  assert.deepEqual(state.rows().map((row) => [row.terminal_revision, row.state]), [[1, "superseded"], [2, "pending"]]);
  assert.equal(state.events.filter(([event]) => event === "message").length, 1);
  state.completions.splice(0);
  state.service.flushTurnProjections = async () => ({ projected: true });
  await state.service.retryPending();
  assert.deepEqual(state.rows().map((row) => [row.terminal_revision, row.state]), [[1, "superseded"], [2, "delivered"]]);
  assert.equal((await state.terminal.get(original)).finalAnswer, "Richer exact final");
});

test("a correction during saved-state persistence delivers only the newer terminal revision", async (t) => {
  const state = await fixture(t, 1);
  const original = state.completions[0];
  original.clientUserMessageId = "command-1";
  await state.terminal.commit(original, {
    channelIntents: { telegram: { requested: true, run: { ...original, chatId: 7 }, message: original.finalAnswer } },
  });
  state.completions.splice(0);
  const lastMessages = new RunJournalService({ usageStore: {}, findProject: () => ({ path: state.root }) });
  state.service.rememberLastMessage = (...args) => lastMessages.rememberLastMessage(...args);
  state.service.logger = { error: (...args) => state.events.push(["error", ...args]) };
  let visible = 0;
  const telegram = [];
  state.service.commandTrace = { recordBestEffort: () => { visible += 1; } };
  state.service.finalizeRunDelivery = async (_run, options) => { telegram.push(options); };
  state.service.saveState = async () => {
    await state.terminal.commit({ ...original, finalAnswer: "Newer final" });
    lastMessages.rememberLastMessage(original, "Newer final", { terminalRevision: 2 });
  };
  await state.service.retryPending();
  assert.equal(lastMessages.lastMessage(original), "Newer final", JSON.stringify(state.events));
  assert.equal(visible, 0);
  assert.equal(telegram.length, 1);
  assert.equal(telegram[0].message, "Newer final");
  assert.deepEqual(state.rows().map((row) => [row.terminal_revision, row.state]), [[1, "superseded"], [2, "pending"]]);
});

test("automatic and explicit work-log records persist before one real canonical worker projection", async (t) => {
  const state = await fixture(t, 3);
  state.completions[1].message = { workLogId: "cc9b43ae-080f-48bf-bc2e-75af63603acd" };
  const databaseFile = path.join(state.root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({
    databaseFile, deviceId: "device-local", defaultRuntimeHomeIds: { codex: "home-local" },
  });
  const usage = createWorkLogUsageStore({
    ledgerFile: path.join(state.root, "retired.json"), databaseFile,
    defaultProjectRoot: state.root, usageSyncStore: worker,
    usageSyncDeviceId: "device-local", usageSyncRuntimeHomeIds: { codex: "home-local" },
    repositoryFactory: (options) => new WorkLogUsageRepository(options),
  });
  const runJournal = new RunJournalService({
    usageStore: usage, defaultProjectRoot: state.root, projectionProjectRoots: [state.root],
    findProject: (root) => root === state.root ? { path: root } : null,
  });
  let projections = 0;
  const project = worker.projectJournal.bind(worker);
  worker.projectJournal = (...args) => { projections += 1; return project(...args); };
  state.service.projectTurn = (...args) => runJournal.projectTurn(...args);
  state.service.ensureTurnUsageFact = (...args) => runJournal.ensureTurnUsageFact(...args);
  state.service.readTurnProjection = (...args) => runJournal.turnProjectionStatus(...args);
  state.service.flushTurnProjections = async (...args) => {
    assert.equal(projections, 0);
    const ledger = await journal.loadLedger();
    assert.equal(Object.keys(ledger.turns).length, 3);
    assert.ok(state.rows().every((row) => row.state === "projecting"));
    return runJournal.flushTurnProjections(...args);
  };
  try {
    await state.service.retryPending();
    assert.equal(projections, 1);
    const statuses = await Promise.all(state.completions.map((completion) => runJournal.turnProjectionStatus(completion)));
    assert.ok(state.rows().every((row) => row.state === "delivered"), JSON.stringify({ events: state.events, statuses }));
    const snapshot = JSON.stringify(await journal.snapshot());
    for (const value of state.completions) assert.ok(snapshot.includes(value.finalAnswer));
    assert.equal((await journal.getRecord(state.completions[1])).workLogId, state.completions[1].message.workLogId);
    const reader = new DatabaseSync(databaseFile, { readOnly: true });
    try {
      assert.equal(reader.prepare("SELECT COUNT(*) AS count FROM journal_turn_index").get().count, 3);
      assert.equal(reader.prepare("SELECT COUNT(*) AS count FROM usage_sync_events").get().count, 3);
    } finally { reader.close(); }
  } finally {
    await usage.close();
    journal.close();
  }
});

test("canonical recovery preserves enriched partial success and does not infer a missing turn account", async (t) => {
  const state = await fixture(t, 1);
  state.completions.splice(0);
  const databaseFile = path.join(state.root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile, deviceId: "device-local" });
  let ambientAccountReads = 0;
  const usage = createWorkLogUsageStore({
    ledgerFile: path.join(state.root, "retired.json"), databaseFile,
    defaultProjectRoot: state.root, usageSyncStore: worker,
    usageSyncDeviceId: "device-local", usageSyncRuntimeHomeIds: { codex: "home-local" },
    resolveAccount: async () => {
      ambientAccountReads += 1;
      return { accountKey: "chatgpt:ambient", accountAttribution: "exact" };
    },
    repositoryFactory: (options) => new WorkLogUsageRepository(options),
  });
  const runJournal = new RunJournalService({
    usageStore: usage, defaultProjectRoot: state.root, projectionProjectRoots: [state.root],
    findProject: (root) => root === state.root ? { path: root } : null,
  });
  state.service.projectTurn = (...args) => runJournal.projectTurn(...args);
  state.service.flushTurnProjections = (...args) => runJournal.flushTurnProjections(...args);
  state.service.ensureTurnUsageFact = (...args) => runJournal.ensureTurnUsageFact(...args);
  state.service.readTurnProjection = (...args) => runJournal.turnProjectionStatus(...args);
  let telegramDeliveries = 0;
  state.service.finalizeRunDelivery = async () => { telegramDeliveries += 1; };

  const base = {
    provider: "codex", projectRoot: state.root, threadId: "thread-recovery",
    status: "completed", finalAnswer: "Exact retained final", model: "gpt-6-astra",
    serviceTier: "priority", usage: { inputTokens: 100, cachedInputTokens: 50, outputTokens: 20 },
    usageReported: true, startedAt: "2026-09-17T09:00:00.000Z", completedAt: "2026-09-17T09:01:00.000Z",
  };
  const enriched = { ...base, turnId: "partial", taskTitle: "Enriched task", prompt: "Enriched prompt" };
  await usage.recordAutomaticAndProject({
    ...enriched, title: "Enriched title", body: enriched.finalAnswer,
    accountKey: "chatgpt:historical", accountAttribution: "exact",
    resolveAccount: false, deferProjection: true,
  });
  await runJournal.ensureTurnUsageFact(enriched);
  await runJournal.flushTurnProjections([enriched]);
  const staleFactWriter = new DatabaseSync(databaseFile);
  try {
    staleFactWriter.prepare(`
      UPDATE usage_sync_events
      SET input_tokens = 999, total_tokens = 1069
      WHERE event_id LIKE 'usage:%'
    `).run();
  } finally { staleFactWriter.close(); }
  const staleProjection = await runJournal.turnProjectionStatus(enriched);
  assert.equal(staleProjection.usageFactMatches, false);
  assert.equal(staleProjection.current, false);
  const committedPartial = await state.terminal.commit({ ...base, turnId: "partial" });
  const claimedPartial = await state.terminal.claim(committedPartial.outbox);
  await state.terminal.retry(claimedPartial, new Error("Journal projection could not commit after a journal revision conflict"));
  const before = await usage.getTurn(enriched);

  await state.service.retryPendingProjections();
  const repairedProjection = await runJournal.turnProjectionStatus(enriched);
  assert.equal(repairedProjection.usageFactMatches, true, JSON.stringify(repairedProjection));
  assert.equal(repairedProjection.indexFresh, true);
  assert.ok(repairedProjection.projectionSource.revision >= repairedProjection.recordRevision);
  assert.equal(repairedProjection.current, true, JSON.stringify(repairedProjection));
  const after = await usage.getTurn(enriched);
  assert.equal(after.taskTitle, before.taskTitle);
  assert.equal(after.prompt, before.prompt);
  assert.equal(after.title, before.title);
  assert.equal(after.accountKey, "chatgpt:historical");
  assert.equal(after.accountAttribution, "exact");

  await usage.recordAutomaticAndProject({
    ...enriched, taskTitle: "Newer retained task title", title: "Newer retained title",
    body: enriched.finalAnswer, resolveAccount: false, deferProjection: true,
  });
  const staleIndex = await runJournal.turnProjectionStatus(enriched);
  assert.ok(staleIndex.projectionSource.revision < staleIndex.recordRevision);
  assert.equal(staleIndex.current, false);
  await runJournal.flushTurnProjections([enriched]);
  const refreshedIndex = await runJournal.turnProjectionStatus(enriched);
  assert.ok(refreshedIndex.projectionSource.revision >= refreshedIndex.recordRevision);
  assert.equal(refreshedIndex.indexFresh, true);
  assert.equal(refreshedIndex.current, true);

  const missing = { ...base, turnId: "missing" };
  const committedMissing = await state.terminal.commit(missing);
  const claimedMissing = await state.terminal.claim(committedMissing.outbox);
  await state.terminal.retry(claimedMissing, Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }));
  await state.service.retryPendingProjections();
  const recovered = await usage.getTurn(missing);
  assert.ok(recovered);
  assert.equal(recovered.accountKey, "");
  assert.equal(recovered.accountAttribution, "inferred");
  assert.equal(ambientAccountReads, 0);
  assert.equal((await runJournal.turnProjectionStatus(missing)).current, true);
  assert.equal(telegramDeliveries, 0);

  const correction = await state.terminal.commit({
    ...enriched,
    completedAt: null,
    usage: {},
    usageReported: false,
    imageGenerationCount: 2,
    estimatedCredits: 4.5,
    estimateKind: "terminal-estimate",
  });
  assert.equal(correction.outbox.state, "pending");
  // Simulate an outbox already written by the old runtime. The current
  // terminal writer would retain the date from the prior revision.
  seedMissingLegacyCompletion(state.root, correction.outbox, { explicitNull: true });
  const prior = await runJournal.turnProjectionStatus(enriched);
  assert.equal(prior.current, true);
  assert.equal(Number(prior.record.imageGenerationCount) || 0, 0);
  const claimedCorrection = await state.terminal.claim(correction.outbox);
  await state.terminal.retry(claimedCorrection, new Error("Previous startup was interrupted"));
  await state.service.retryPendingProjections();
  const corrected = await runJournal.turnProjectionStatus(enriched);
  assert.equal(corrected.current, true);
  assert.deepEqual(corrected.record.usage, prior.record.usage);
  for (const entry of [corrected.record, corrected.usageFact]) {
    assert.equal(entry.completedAt, prior.record.completedAt);
    assert.equal(entry.usageReported, true);
    assert.equal(entry.usage.inputTokens, prior.record.usage.inputTokens);
    assert.equal(entry.imageGenerationCount, 2);
    assert.equal(entry.estimatedCredits, 4.5);
    assert.equal(entry.estimateKind, "terminal-estimate");
  }
  assert.deepEqual(await state.terminal.pendingProjections(), []);
  assert.equal((await state.terminal.get(enriched)).payload.completion.completedAt, null);

  const reader = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    assert.equal(reader.prepare("SELECT COUNT(*) AS count FROM journal_records WHERE thread_id = ?").get(base.threadId).count, 2);
    assert.equal(reader.prepare("SELECT COUNT(*) AS count FROM usage_sync_events WHERE event_id LIKE 'usage:%'").get().count, 2);
    assert.equal(reader.prepare("SELECT input_tokens FROM usage_sync_events WHERE event_id LIKE 'usage:%' ORDER BY completed_ms LIMIT 1").get().input_tokens, 100);
    assert.equal(reader.prepare("SELECT COUNT(*) AS count FROM journal_turn_index WHERE thread_id = ?").get(base.threadId).count, 2);
    assert.equal(state.rows().filter((row) => row.state === "delivered" && row.terminal_revision === 1).length, 2);
    assert.equal(state.rows().filter((row) => row.state === "delivered").length, 3);
  } finally {
    reader.close();
    await usage.close();
    journal.close();
  }
});

test("cold recovery settles a sparse terminal page without rewriting already-current journal rows", { timeout: 30_000 }, async (t) => {
  let usage, database, trace;
  t.after(async () => { await trace?.close(); await usage?.close(); database?.close(); });
  const state = await fixture(t, 7);
  const completions = state.completions.splice(0);
  const databaseFile = path.join(state.root, "journal.sqlite");
  database = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile, deviceId: "local" });
  usage = createWorkLogUsageStore({
    ledgerFile: path.join(state.root, "retired.json"), databaseFile, defaultProjectRoot: state.root,
    usageSyncStore: worker, usageSyncDeviceId: "local", usageSyncRuntimeHomeIds: { codex: "home" },
    repositoryFactory: (options) => new WorkLogUsageRepository(options),
  });
  const journal = new RunJournalService({
    usageStore: usage, defaultProjectRoot: state.root, projectionProjectRoots: [state.root],
    findProject: (root) => ({ path: root }),
  });
  const retained = completions.slice(0, 5);
  for (const entry of retained) {
    await usage.recordAutomaticAndProject({ ...entry, title: "Retained title", body: entry.finalAnswer,
      accountKey: "chatgpt:historical", accountAttribution: "exact", deferProjection: true });
    await journal.ensureTurnUsageFact(entry);
  }
  await journal.flushTurnProjections(retained);
  const before = await Promise.all(retained.map((entry) => journal.turnProjectionStatus(entry)));
  assert.ok(before.every((entry) => entry.current));
  const journalsWritten = [], usageChecked = [], historyWritten = [], flushed = [];
  for (const [index, entry] of completions.entries()) {
    const completion = index < 6 ? { ...entry, completedAt: null } : entry;
    if (index === 0) Object.assign(completion, { usage: {}, usageReported: false });
    const first = await state.terminal.commit({ ...completion, finalAnswer: "Previous partial terminal" });
    const latest = await state.terminal.commit(completion);
    assert.equal(latest.outbox.terminalRevision, first.outbox.terminalRevision + 1);
    if (index < 6) seedMissingLegacyCompletion(state.root, latest.outbox, { explicitNull: true });
    assert.ok(await state.terminal.claim(latest.outbox));
  }
  state.service.persistHistory = async (entry) => historyWritten.push([entry.turnId, entry.terminalRevision]);
  state.service.projectTurn = async (entry, options) => {
    journalsWritten.push(entry.turnId);
    return journal.projectTurn(entry, options);
  };
  state.service.ensureTurnUsageFact = async (entry) => {
    usageChecked.push(entry.turnId);
    return journal.ensureTurnUsageFact(entry);
  };
  state.service.readTurnProjection = (entry) => journal.turnProjectionStatus(entry);
  state.service.flushTurnProjections = async (entries) => {
    flushed.push(entries.map((entry) => entry.turnId));
    return journal.flushTurnProjections(entries);
  };
  const saveGate = gate(), saving = gate();
  state.service.saveState = async () => { saving.resolve(); await saveGate.promise; };
  trace = createCommandTraceComposition({ dataDir: state.root });
  await trace.initialize();
  state.service.commandTrace = trace.service;
  const startupTraceId = "fixture-sparse-terminal-startup";
  const health = createRuntimeHealth(), noop = async () => {};
  const startup = new AgentHubStartupCoordinator({ telegramEnabled: true, health,
    startMiniApp: noop, startDesktopControl: noop, startRuntimeCommand: noop, startHubMcp: noop,
    sanitizeRollouts: noop, initializeProvider: noop, providerIsRunning: () => true, backfillProviderMetadata: noop,
    retryTerminalProjections: (options) => state.service.retryPendingProjections({ ...options, recoverProjecting: true }),
    retryNotifications: (options) => state.service.retryPendingTelegram(options), restoreBackgroundJobs: noop, registerTelegramCommands: noop,
    hasPendingRestart: () => true, finalizeRestart: noop, markReady: noop, startTimers: noop,
    readyMessage: () => "", pollTelegram: noop, waitForever: noop, log() {}, logError(...args) { t.diagnostic(JSON.stringify(args)); },
    startupTraceId, commandTrace: trace.service,
  });
  const started = performance.now();
  const start = startup.start();
  try {
    await start;
    await within(saving.promise, "background delivery did not reach its persistence fence", 10_000);
    assert.equal(health.snapshot().ready, true);
    assert.equal(state.rows().filter((row) => row.state === "delivered").length, 0);
  } finally { saveGate.resolve(); await start; await startup.waitForBackgroundWork(); }
  t.diagnostic(JSON.stringify({ recoveryMs: performance.now() - started,
    journalWrites: journalsWritten.length, usageChecks: usageChecked.length, flushes: flushed.length,
    pending: (await state.terminal.pendingProjections()).length }));
  assert.equal(health.snapshot().ready, true);
  assert.deepEqual(journalsWritten.sort(), ["turn-5", "turn-6"]);
  assert.deepEqual(usageChecked.sort(), ["turn-5", "turn-6"]);
  assert.deepEqual(flushed.flat().sort(), ["turn-5", "turn-6"]);
  assert.deepEqual(historyWritten.sort(), completions.map((entry) => [entry.turnId, 2]));
  assert.deepEqual(await state.terminal.pendingProjections(), []);
  const after = await Promise.all(retained.map((entry) => journal.turnProjectionStatus(entry)));
  assert.ok(after.every((entry) => entry.current));
  assert.deepEqual(after.map((entry) => [entry.record, entry.recordRevision]),
    before.map((entry) => [entry.record, entry.recordRevision]));
  assert.equal((await state.terminal.get(retained[0])).payload.completion.completedAt, null);
  assert.equal((await state.terminal.get(retained[0])).payload.completion.usageReported, false);
  assert.equal((await journal.turnProjectionStatus(completions[5])).current, true);
  assert.ok((await journal.turnProjectionStatus(completions[6])).current);
  const retainedSpans = await trace.service.readCommandTimeline("terminal:codex:thread:turn-0");
  assert.ok(retainedSpans.some((span) => span.stage === "terminal-outbox-ack" && span.outcome === "succeeded"));
  assert.deepEqual(retainedSpans.filter(span => span.metadata.startupTraceId !== startupTraceId).map(span => span.stage), []);
  assert.ok(retainedSpans.every((span) => span.stage !== "terminal-journal-project"));
  const startupSpans = await trace.service.readCommandTimeline(`startup:${startupTraceId}`);
  const notifications = startupSpans.filter((span) => span.stage === "startup-notifications");
  assert.equal(notifications.length, 6);
  for (const action of ["terminal-admission", "terminal-projections", "telegram-delivery"]) {
    const spans = notifications.filter(span => span.metadata.action === action);
    assert.deepEqual(spans.map(span => span.outcome), ["started", "succeeded"]);
    assert.equal(spans[0].metadata.operationSpanId, spans[1].metadata.operationSpanId);
  }
  assert.ok(notifications.every((span) => span.metadata.startupTraceId === startupTraceId
    && span.metadata.operationId === "notifications"));
  assert.notEqual(notifications[0].metadata.operationSpanId, notifications[2].metadata.operationSpanId);
  assert.ok(startupSpans.some((span) => span.stage === "terminal-legacy-migration" && span.outcome === "succeeded"));
  const reopened = new TurnEndDeliveryService({
    terminalCommits: new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir: state.root }) }),
    taskRuns: state.service.taskRuns, persistHistory: state.service.persistHistory,
  });
  assert.deepEqual(await reopened.retryPendingProjections({ recoverProjecting: true }), { processed: 0 });
  assert.equal(historyWritten.length, 7);
});

test("a sparse current revision repairs a historically wrong completion date before ACK", async (t) => {
  const state = await fixture(t, 1);
  const [completion] = state.completions.splice(0);
  const databaseFile = path.join(state.root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile, deviceId: "device-local" });
  const usage = createWorkLogUsageStore({
    ledgerFile: path.join(state.root, "retired.json"), databaseFile,
    defaultProjectRoot: state.root, usageSyncStore: worker,
    usageSyncDeviceId: "device-local", usageSyncRuntimeHomeIds: { codex: "home-local" },
    repositoryFactory: (options) => new WorkLogUsageRepository(options),
  });
  const runJournal = new RunJournalService({
    usageStore: usage, defaultProjectRoot: state.root, projectionProjectRoots: [state.root],
    findProject: (root) => root === state.root ? { path: root } : null,
  });
  state.service.projectTurn = (...args) => runJournal.projectTurn(...args);
  state.service.flushTurnProjections = (...args) => runJournal.flushTurnProjections(...args);
  state.service.ensureTurnUsageFact = (...args) => runJournal.ensureTurnUsageFact(...args);
  state.service.readTurnProjection = (...args) => runJournal.turnProjectionStatus(...args);
  state.service.rememberLastMessage = (...args) => runJournal.rememberLastMessage(...args);
  let sends = 0;
  state.service.finalizeRunDelivery = async () => { sends += 1; };
  const snapshot = () => {
    const db = new DatabaseSync(path.join(state.root, "runtime.sqlite"), { readOnly: true });
    try {
      return db.prepare("SELECT terminal_revision, state, attempt_count, payload_json FROM provider_turn_terminal_outbox ORDER BY terminal_revision").all();
    } finally {
      db.close();
    }
  };
  try {
    const historical = await state.terminal.commit(completion);
    await state.terminal.acknowledge(await state.terminal.claim(historical.outbox));
    const current = await state.terminal.commit({
      ...completion, completedAt: null, finalAnswer: "Reconciled terminal",
      usage: {}, usageReported: false,
    });
    const corrupted = {
      ...completion, finalAnswer: "Reconciled terminal", completedAt: "2026-11-24T03:25:02.265Z",
    };
    await runJournal.projectTurn(corrupted, { body: corrupted.finalAnswer, deferProjection: true });
    await runJournal.ensureTurnUsageFact(corrupted);
    await runJournal.flushTurnProjections([corrupted]);
    const before = snapshot();
    assert.equal((await runJournal.turnProjectionStatus(corrupted)).current, true);
    assert.equal((await usage.getTurn(completion)).completedAt, corrupted.completedAt);

    await state.service.retryPendingProjections({ recoverProjecting: true });
    const after = snapshot();
    const proof = await runJournal.turnProjectionStatus(current.terminal);
    assert.equal(proof.record.completedAt, completion.completedAt);
    assert.equal(proof.index.completedAtMs, Date.parse(completion.completedAt));
    assert.equal(proof.usageFact.completedAt, completion.completedAt);
    assert.equal(proof.current, true);
    assert.equal(proof.record.usageReported, true);
    assert.equal(proof.record.usage.inputTokens, 100);
    assert.equal(proof.record.usage.outputTokens, 20);
    assert.equal(runJournal.lastMessageRecord(completion).updatedAt, completion.completedAt);
    assert.deepEqual(after[0], before[0]);
    assert.equal(after[1].payload_json, before[1].payload_json);
    assert.equal(after[1].state, "delivered");
    await state.service.retryPendingProjections();
    assert.deepEqual(snapshot(), after);
    assert.equal(sends, 0);
  } finally {
    await usage.close();
    journal.close();
  }
});
