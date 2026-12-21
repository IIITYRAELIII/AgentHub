import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { TerminalTurnCommitService } from "../../src/application/terminal-turn-commit-service.mjs";
import { TurnEndDeliveryService } from "../../src/application/turn-end-delivery-service.mjs";
import { ManagedRunHistoryService } from "../../src/application/managed-run-history-service.mjs";
import { mergeActiveTaskHistory } from "../../src/application/task-history.mjs";
import { createInterstreamMessage } from "../../src/domain/interstream-message.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { ProviderRunTerminalStore } from "../../src/infrastructure/persistence/provider-run-terminal-store.mjs";
import { readCodexRolloutActivity } from "../../src/providers/codex/codex-rollout-activity.mjs";
import { readCodexTurnUsage } from "../../src/providers/codex/codex-turn-usage.mjs";
import { openCodeTerminalFailureFields } from "../../src/providers/opencode/opencode-v2-session.mjs";
import { TaskReadStateStore } from "../../src/infrastructure/persistence/task-read-state-store.mjs";
import { PersistentDeliveryOutbox } from "../../src/infrastructure/persistence/delivery-outbox.mjs";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";

test("provider diagnostics lose credentials and identifiers before SQLite commit and reopen", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-failure-diagnostics-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const terminal = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) });
  const reopened = new ProviderTurnTerminalStore({ dataDir, readOnly: true });
  const basic = Buffer.from("fixture-user:fixture-password").toString("base64");
  const opaque = "demo-opaque-service-value-not-a-real-key";
  const vendor = "AIza" + "Ab7Km9Yt0pQ2rV5WxC8DEfgH1jL6NsU3z";
  const projectId = "3407b5bf-ec15-4f4c-9a7e-ccb13bdc9013";
  const organizationId = "9DF79958-612E-4E31-B22F-4A2B00EDC6A9";
  const privateValues = [basic, opaque, vendor, projectId, organizationId];
  for (const [turnId, message, publicDetail, code = "invalid_credentials"] of [
    ["basic", `Access denied. Author\u001b[31mization: Basic ${basic}`, "invalid_credentials"],
    ["opaque", `Invalid API key "${opaque}" was supplied.`, "invalid_credentials"],
    ["vendor", `Provider refused ${vendor}`, "invalid_credentials: Provider refused [данные скрыты]"],
    ["dump", JSON.stringify([{ echoed: opaque }]), "invalid_credentials"],
    ["project", `Project "${projectId}" was not found.`, 'resource_not_found: Project "[данные скрыты]" was not found.',
      "resource_not_found"],
    ["organization", `Organization ${organizationId} has been disabled.`,
      "resource_not_found: Organization [данные скрыты] has been disabled.", "resource_not_found"],
  ]) {
    const identity = { provider: "opencode", threadId: "ses_fixture", turnId };
    const fields = openCodeTerminalFailureFields({
      response: { body: JSON.stringify({ error: { code, message } }) },
    }, "failed");
    assert.equal(fields.terminalFailureDetail, publicDetail);
    const { terminal: committed, outbox } = await terminal.commit({ ...identity, ...fields,
      status: "failed", completedAt: "2026-12-19T19:51:18.210Z", finalAnswer: "" });
    const durable = await reopened.get(identity);
    for (const value of [fields, committed, outbox, durable]) {
      const text = JSON.stringify(value);
      for (const privateValue of privateValues) assert.ok(!text.includes(privateValue), turnId);
    }
    assert.equal(durable.payload.completion.terminalFailureDetail, publicDetail);
    assert.equal(durable.lastMessage.terminalFailureDetail, publicDetail);
    assert.equal(durable.lastMessage.text, "");
  }
});

test("terminal history and delivery read the acknowledged revision without reloading the terminal or writing the command again", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-revision-"));
  const store = new ProviderTurnTerminalStore({ dataDir });
  const history = new LocalTaskSyncStore({ filePath: path.join(dataDir, "legacy.json"),
    databaseFile: path.join(dataDir, "history.sqlite") });
  t.after(async () => {
    await history.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await history.load();
  const identity = { provider: "codex", threadId: "revision-thread", turnId: "revision-turn", projectRoot: dataDir };
  const transitions = [];
  const terminal = new TerminalTurnCommitService({
    store,
    messageCommands: { async transitionMessageCommand(value) {
      transitions.push(value);
      return { changed: true, record: { id: value.clientUserMessageId } };
    } },
  });
  const committed = await terminal.commit({ ...identity, status: "completed",
    completedAt: "2026-09-29T11:45:44.000Z", finalAnswer: "Exact final",
    clientUserMessageId: "revision-command" }, { run: { ...identity, id: "revision-run" } });
  assert.equal(committed.commandReconciled, true);
  const get = store.get.bind(store);
  let fullReads = 0;
  store.get = (...args) => { fullReads += 1; return get(...args); };
  const managed = new ManagedRunHistoryService({
    taskSyncStore: history, terminalCommits: terminal, mergeActiveHistory: mergeActiveTaskHistory,
    nowMs: () => 123, nowIso: () => "2026-09-29T11:45:44.000Z",
  });
  const visible = [];
  const delivery = new TurnEndDeliveryService({
    terminalCommits: terminal, notifications: { markDelivered() {} },
    persistHistory: (...args) => managed.persist(...args),
    projectTurn: async () => ({}),
    rememberLastMessage: (_identity, answer, options) => visible.push([answer, options.terminalRevision]),
    rememberSeenTurn() {}, saveState: async () => {},
  });
  const result = await delivery.deliverOutbox(committed.outbox, { projectionOnly: true });
  assert.equal(result.projection, true);
  assert.equal(history.historyTurn(identity)?.answer, "Exact final");
  assert.deepEqual(visible, [["Exact final", 1], ["Exact final", 1]]);
  assert.equal((await store.pending()).length, 0);
  assert.equal(fullReads, 0);
  assert.deepEqual(transitions.map((value) => value.result.terminalRevision), [1]);
});

test("revision read reconciles an unconfirmed command and checks ACK against the current turn revision", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-unreconciled-revision-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new ProviderTurnTerminalStore({ dataDir });
  const identity = { provider: "codex", threadId: "revision-thread", turnId: "revision-turn" };
  const transitions = [];
  let failure = false;
  const terminal = new TerminalTurnCommitService({
    store,
    logger: { error() {} },
    messageCommands: { async transitionMessageCommand(value) {
      transitions.push(value);
      if (failure) return { conflict: true };
      return { changed: true, record: { id: value.clientUserMessageId } };
    } },
  });
  const completion = { ...identity, status: "completed", finalAnswer: "Initial", clientUserMessageId: "revision-command" };
  assert.equal((await terminal.commit(completion)).commandReconciled, true);
  failure = true;
  const next = await terminal.commit({ ...completion, finalAnswer: "Updated final" });
  assert.equal(next.terminal.terminalRevision, 2);
  assert.equal(next.commandReconciled, false);
  assert.deepEqual(await store.readRevision(identity), { terminalRevision: 2, commandAcknowledged: false });

  failure = false;
  const reopened = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }),
    messageCommands: terminal.messageCommands });
  assert.equal(await reopened.getRevision(identity), 2);
  assert.equal(await reopened.getRevision(identity), 2);
  assert.equal(await reopened.getRevision({ ...identity, turnId: "other-turn" }), null);
  assert.deepEqual(await store.readRevision(identity), { terminalRevision: 2, commandAcknowledged: true });
  assert.deepEqual(transitions.map((value) => value.result.terminalRevision), [1, 2, 2]);

  await store.acknowledgeCommand(next.outbox, { error: "message command not found; no admission owner" });
  assert.deepEqual(await store.readRevision(identity), { terminalRevision: 2, commandAcknowledged: false });
  assert.equal(await reopened.getRevision(identity), 2);
  assert.deepEqual(await store.readRevision(identity), { terminalRevision: 2, commandAcknowledged: true });
  assert.deepEqual(transitions.map((value) => value.result.terminalRevision), [1, 2, 2, 2]);
});

test("exact later provider abort corrects one committed revision without replaying a turn", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-correction-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const identity = { provider: "codex", threadId: "thread-1", turnId: "turn-1" };
  const transitions = [];
  const messages = { transitionMessageCommand: async (value) => {
    transitions.push(value);
    return { changed: true };
  } };
  const service = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }), messageCommands: messages,
  });
  const runTerminals = new ProviderRunTerminalStore({ dataDir });
  await service.commit({ ...identity, status: "completed", completedAt: "2026-09-29T11:45:44.000Z",
    finalAnswer: "Premature answer", clientUserMessageId: "client-1" }, {
    run: { id: "run-1", clientUserMessageId: "client-1" },
  });
  await runTerminals.record({ ...identity, status: "completed" });
  const projections = [];
  const history = [];
  const delivery = new TurnEndDeliveryService({
    terminalCommits: service, runLifecycleTerminals: runTerminals,
    taskRuns: { forEvent: () => null }, notifications: { markDelivered: () => {} },
    persistHistory: async (...args) => history.push(args),
    projectTurn: async (...args) => { projections.push(args); return {}; },
    rememberLastMessage: () => {}, rememberSeenTurn: () => {}, saveState: async () => {},
  });
  const corrected = await delivery.correctFromExactProviderTerminal(identity, {
    status: "aborted", completedAt: "2026-09-29T11:58:02.936Z", finalAnswer: "",
  });
  assert.equal(corrected.corrected, true);
  assert.equal(corrected.terminal.terminalRevision, 2);
  assert.equal(corrected.terminal.status, "aborted");
  assert.equal(corrected.terminal.payload.completion.status, "aborted");
  assert.equal(corrected.terminal.payload.history.id, "run-1");
  assert.equal(corrected.outbox.channels.telegram.state, "not-requested");
  assert.equal(transitions.at(-1).state, "cancelled");
  assert.equal(transitions.at(-1).result.terminalRevision, 2);
  assert.equal(runTerminals.get(identity).status, "aborted");
  assert.equal(projections.length, 1);
  assert.equal(projections[0][0].status, "aborted");
  assert.equal(projections[0][0].terminalRevision, 2);
  assert.equal(history[0][1].status, "aborted");
  assert.equal((await service.store.get(identity)).terminalRevision, 2);
  assert.equal((await service.store.pending({ limit: 10 })).length, 0);

  const reopened = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }), messageCommands: messages,
  });
  assert.equal((await reopened.get(identity)).status, "aborted");
  assert.equal((await reopened.correctFromExactProviderTerminal(identity, {
    status: "aborted", completedAt: "2026-09-29T11:58:02.936Z",
  })).corrected, false);
  assert.equal((await reopened.correctFromExactProviderTerminal(identity, {
    status: "completed", completedAt: "2026-09-29T11:45:44.000Z",
  })).stale, true);
  assert.equal((await reopened.get(identity)).terminalRevision, 2);
  await delivery.correctFromExactProviderTerminal(identity, {
    status: "aborted", completedAt: "2026-09-29T11:58:02.936Z",
  });
  assert.equal(projections.length, 1);
});

test("DashBot keeps terminal diagnostics while suppressing fresh and recovered notifications", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-dashbot-terminal-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new ProviderTurnTerminalStore({ dataDir });
  const terminal = new TerminalTurnCommitService({ store });
  const bot = { provider: "codex", threadId: "dashbot", turnId: "existing" };
  const channels = { telegram: { requested: true, message: "Synthetic answer" } };
  const commit = (owner, identity) => owner.commit({
    ...identity, status: "completed", finalAnswer: "Synthetic answer",
  }, { channelIntents: channels });
  const previous = await commit(terminal, bot);
  assert.equal(previous.outbox.channels.telegram.state, "intent");
  const reopened = new TerminalTurnCommitService({
    store: new ProviderTurnTerminalStore({ dataDir }),
    isBackgroundThread: value => value.threadId === bot.threadId,
  });
  const fresh = await commit(reopened, { ...bot, turnId: "fresh" });
  assert.equal(fresh.outbox.channels.telegram.state, "not-requested");
  assert.equal((await reopened.get(bot)).payload.completion.finalAnswer, "Synthetic answer");
  assert.equal(await reopened.authorizeTelegramOutboxAttempt(previous.outbox, { deliveryId: "old" }), false);
  const ordinary = await commit(reopened, { ...bot, threadId: "ordinary", turnId: "ordinary" });
  assert.equal(ordinary.outbox.channels.telegram.state, "intent");
  assert.equal(await reopened.authorizeTelegramOutboxAttempt(ordinary.outbox, { deliveryId: "ordinary" }), true);
});

test("status correction never creates a new Telegram identity or revokes uncertain old delivery", async (t) => {
  for (const state of ["intent", "uncertain", "acked"]) {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), `hub-correction-${state}-`));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const identity = { provider: "codex", threadId: "thread-1", turnId: `turn-${state}` };
    const store = new ProviderTurnTerminalStore({ dataDir });
    const service = new TerminalTurnCommitService({ store });
    const first = await service.commit({ ...identity, status: "completed",
      completedAt: "2026-09-29T11:45:44.000Z", finalAnswer: "Earlier answer" }, {
      channelIntents: { telegram: { requested: true, message: "Earlier answer" } },
    });
    if (state !== "intent") await store.updateChannel(first.outbox, "telegram", state, {
      deliveryId: "original-delivery",
    });
    const corrected = await service.correctFromExactProviderTerminal(identity, {
      status: "aborted", completedAt: "2026-09-29T11:58:02.936Z",
    });
    assert.equal(corrected.terminal.terminalRevision, 2);
    assert.equal(corrected.outbox.channels.telegram.state, "not-requested");
    const old = await store.pending({ limit: 10 });
    assert.equal(old.some((item) => ["intent", "uncertain"].includes(item.channels.telegram.state)), false);
    if (state === "uncertain") {
      const database = new DatabaseSync(path.join(dataDir, "runtime.sqlite"), { readOnly: true });
      try {
        assert.equal(database.prepare(`SELECT telegram_state FROM provider_turn_terminal_outbox
          WHERE provider = ? AND thread_id = ? AND turn_id = ? AND terminal_revision = 1`).get(
          identity.provider, identity.threadId, identity.turnId,
        ).telegram_state, "superseded-uncertain");
      } finally { database.close(); }
      const lateAck = await store.updateChannel(first.outbox, "telegram", "acked", {
        deliveryId: "original-delivery",
      });
      assert.equal(lateAck.channels.telegram.state, "acked");
    }
    const sends = [];
    const delivery = new TurnEndDeliveryService({
      terminalCommits: service,
      finalizeRunDelivery: async (...args) => sends.push(args),
    });
    assert.deepEqual(await delivery.retryPendingTelegram(), { processed: 0 });
    assert.deepEqual(sends, [], "superseded old answer cannot be retried");
    const replay = await new TerminalTurnCommitService({
      store: new ProviderTurnTerminalStore({ dataDir }),
    }).correctFromExactProviderTerminal(identity, {
      status: "aborted", completedAt: "2026-09-29T11:58:02.936Z",
    });
    assert.equal(replay.corrected, false);
    assert.equal(replay.terminal.terminalRevision, 2);
  }
});

test("a persisted uncertain old Telegram attempt cannot resend after exact status correction and reopen", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-correct-telegram-reopen-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const identity = { provider: "codex", threadId: "thread-1", turnId: "turn-1" };
  const commits = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) });
  const first = await commits.commit({ ...identity, status: "completed",
    completedAt: "2026-09-29T11:45:44.000Z", finalAnswer: "Wrong old answer" }, {
    channelIntents: { telegram: { requested: true, message: "Wrong old answer" } },
  });
  const directoryPath = path.join(dataDir, "telegram-outbox");
  let sends = 0;
  const deliveryOptions = {
    directoryPath,
    onUncertain: (item) => commits.authorizeTelegramOutboxAttempt(item.intent, { deliveryId: item.id }),
    retryDelay: () => 0,
  };
  const original = new PersistentDeliveryOutbox({ ...deliveryOptions,
    deliver: async () => {
      sends += 1;
      const error = new Error("external outcome unknown");
      error.retryable = true;
      error.uncertain = true;
      throw error;
    },
  });
  await original.enqueue({ method: "sendMessage", body: { text: "Wrong old answer" },
    intent: { ...identity, terminalRevision: first.terminal.terminalRevision, final: true } });
  await original.flush();
  assert.equal(sends, 1);
  const corrected = await commits.correctFromExactProviderTerminal(identity, {
    status: "aborted", completedAt: "2026-09-29T11:58:02.936Z",
  });
  assert.equal(corrected.terminal.terminalRevision, 2);
  const reopenedCommits = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) });
  const reopened = new PersistentDeliveryOutbox({ ...deliveryOptions,
    onUncertain: (item) => reopenedCommits.authorizeTelegramOutboxAttempt(item.intent, { deliveryId: item.id }),
    deliver: async () => { sends += 1; return { message_id: 9 }; },
  });
  assert.deepEqual(await reopened.flush(), { delivered: 0, remaining: 0 });
  assert.equal(sends, 1);
  assert.equal((await reopenedCommits.get(identity)).terminalRevision, 2);
  assert.equal((await reopenedCommits.pending({ limit: 10 })).some((item) =>
    ["intent", "uncertain"].includes(item.channels.telegram.state)), false);
});

test("an in-flight same-turn Telegram attempt and exact correction share one authority lane", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-correct-telegram-race-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const identity = { provider: "codex", threadId: "thread-1", turnId: "turn-1" };
  const commits = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) });
  await commits.commit({ ...identity, status: "completed",
    completedAt: "2026-09-29T11:45:44.000Z", finalAnswer: "Wrong old answer" });
  const delivery = new TurnEndDeliveryService({ terminalCommits: commits,
    taskRuns: { forEvent: () => null }, notifications: { markDelivered: () => {} },
    persistHistory: async () => {}, projectTurn: async () => ({}),
    rememberLastMessage: () => {}, rememberSeenTurn: () => {}, saveState: async () => {},
  });
  let releaseAttempt;
  const held = new Promise((resolve) => { releaseAttempt = resolve; });
  let enteredAttempt;
  const entered = new Promise((resolve) => { enteredAttempt = resolve; });
  const attempt = delivery.withTelegramOutboxAttempt({ intent: { ...identity, terminalRevision: 1 } }, async () => {
    assert.equal((await commits.get(identity)).terminalRevision, 1);
    enteredAttempt();
    await held;
  });
  await entered;
  const correction = delivery.correctFromExactProviderTerminal(identity, {
    status: "aborted", completedAt: "2026-09-29T11:58:02.936Z",
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await commits.get(identity)).terminalRevision, 1,
    "correction cannot pass an already-started external attempt");
  releaseAttempt();
  await attempt;
  await correction;
  assert.equal((await commits.get(identity)).terminalRevision, 2);
});

test("run-terminal CAS refusal cannot be reported as a successful correction", async () => {
  const identity = { provider: "codex", threadId: "thread-1", turnId: "turn-1" };
  const delivery = new TurnEndDeliveryService({
    terminalCommits: { correctFromExactProviderTerminal: async () => ({
      corrected: true, terminal: { ...identity, status: "aborted", terminalRevision: 2 }, outbox: {},
    }) },
    runLifecycleTerminals: {
      get: () => ({ status: "completed", committedAt: "2026-09-29T11:45:44.000Z" }),
      correctFromExactTerminal: async () => ({ corrected: false, current: { status: "completed" } }),
    },
    taskRuns: null, notifications: null,
  });
  delivery.deliverOutbox = async () => assert.fail("Cannot project a partially corrected terminal");
  await assert.rejects(delivery.correctFromExactProviderTerminal(identity, {
    status: "aborted", completedAt: "2026-09-29T11:58:02.936Z",
  }), /run terminal correction did not settle/u);
});

test("restart resumes the same correction after the terminal CAS but before run-state and projection", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-correction-restart-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const identity = { provider: "codex", threadId: "thread-1", turnId: "turn-1" };
  const firstCommits = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) });
  const runTerminals = new ProviderRunTerminalStore({ dataDir });
  await firstCommits.commit({ ...identity, status: "completed",
    completedAt: "2026-09-29T11:45:44.000Z", finalAnswer: "Earlier answer" });
  await runTerminals.record({ ...identity, status: "completed" });
  const interrupted = new TurnEndDeliveryService({
    terminalCommits: firstCommits,
    runLifecycleTerminals: {
      get: (key) => runTerminals.get(key),
      correctFromExactTerminal: () => { throw new Error("process stopped between stores"); },
    },
  });
  const exactTerminal = { status: "aborted", completedAt: "2026-09-29T11:58:02.936Z" };
  await assert.rejects(interrupted.correctFromExactProviderTerminal(identity, exactTerminal),
    /process stopped between stores/u);
  assert.equal((await firstCommits.get(identity)).terminalRevision, 2);
  assert.equal(runTerminals.get(identity).status, "completed");

  const projections = [];
  const resumed = new TurnEndDeliveryService({
    terminalCommits: new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) }),
    runLifecycleTerminals: new ProviderRunTerminalStore({ dataDir }),
    taskRuns: { forEvent: () => null }, notifications: { markDelivered: () => {} },
    persistHistory: async () => {},
    projectTurn: async (completion) => { projections.push(completion.terminalRevision); return {}; },
    rememberLastMessage: () => {}, rememberSeenTurn: () => {}, saveState: async () => {},
  });
  assert.equal((await resumed.correctFromExactProviderTerminal(identity, exactTerminal)).corrected, false);
  assert.equal(runTerminals.get(identity).status, "aborted");
  assert.deepEqual(projections, []);
  await resumed.retryPendingProjections();
  assert.deepEqual(projections, [2]);
  await resumed.retryPendingProjections();
  assert.deepEqual(projections, [2]);
});

test("terminal commit closes the matching message command through idempotent CAS", async () => {
  const transitions = [];
  let committed = null;
  const service = new TerminalTurnCommitService({
    store: {
      commit: async (value) => {
        committed = value;
        return ({
        terminal: {
          provider: "codex",
          threadId: "thread-1",
          turnId: "turn-1",
          terminalRevision: 3,
          status: "completed",
          payload: { history: { id: "run-1", clientUserMessageId: "message-1" } },
        },
        outbox: {},
        });
      },
      get: async () => null,
    },
    messageCommands: {
      transitionMessageCommand: async (transition) => transitions.push(transition),
    },
  });

  await service.commit({
    provider: "codex",
    threadId: "thread-1",
    turnId: "turn-1",
    status: "completed",
    finalAnswer: "готово",
  }, {
    run: { id: "run-1", clientUserMessageId: "message-1" },
  });

  assert.equal(transitions.length, 1);
  assert.equal(transitions[0].clientUserMessageId, "message-1");
  assert.equal(transitions[0].state, "completed");
  assert.equal(transitions[0].result.terminalRevision, 3);
  assert.equal(committed.payload.completion.runId, "run-1");
  assert.equal(committed.payload.history.id, "run-1");
});

test("terminal commit keeps structured response annotations beside the canonical answer", async () => {
  let stored = null;
  const service = new TerminalTurnCommitService({
    store: {
      commit: async (value) => {
        stored = value;
        return {
          terminal: {
            provider: "codex",
            threadId: "thread-annotation",
            turnId: "turn-annotation",
            terminalRevision: 1,
            status: "completed",
            payload: value.payload,
          },
          outbox: {},
        };
      },
      get: async () => null,
    },
  });
  const responseAnnotations = [{ text: "Фрагмент", annotation: "Почему?" }];

  await service.commit({
    provider: "codex",
    threadId: "thread-annotation",
    turnId: "turn-annotation",
    status: "completed",
    finalAnswer: "Связь сохранена",
    responseAnnotationReferences: [{ index: 1 }],
  }, {
    run: {
      id: "run-annotation",
      userMessages: [{ role: "user", text: "Комментарий", responseAnnotations }],
    },
  });

  assert.equal(stored.finalAnswer, "Связь сохранена");
  assert.deepEqual(stored.payload.history.responseAnnotationReferences, [{ index: 1 }]);
  assert.deepEqual(stored.payload.history.userMessages[0].responseAnnotations, responseAnnotations);
});

test("terminal commit keeps live citation refs when completion tracking is empty", async () => {
  let stored = null;
  const service = new TerminalTurnCommitService({
    store: {
      commit: async (value) => {
        stored = value;
        return {
          terminal: {
            provider: "codex",
            threadId: "thread-annotation",
            turnId: "turn-annotation",
            terminalRevision: 1,
            status: "completed",
            payload: value.payload,
          },
          outbox: {},
        };
      },
      get: async () => null,
    },
  });

  await service.commit({
    provider: "codex",
    threadId: "thread-annotation",
    turnId: "turn-annotation",
    status: "completed",
    finalAnswer: "Цитата 1\nСвязь сохранена",
    responseAnnotationReferences: [],
  }, {
    run: {
      id: "run-annotation",
      responseItemId: "provider-final-item",
      responseAnnotationReferences: [{ index: 1 }],
    },
  });

  assert.deepEqual(stored.payload.history.responseAnnotationReferences, [{ index: 1 }]);
});

test("terminal commit persists raw prompt and drops oversized provider message identity", async () => {
  let stored = null;
  const service = new TerminalTurnCommitService({
    store: {
      commit: async (value) => {
        stored = value;
        return {
          terminal: {
            provider: value.provider,
            threadId: value.threadId,
            turnId: value.turnId,
            terminalRevision: 1,
            status: value.status,
            payload: value.payload,
          },
          outbox: {},
        };
      },
      get: async () => null,
    },
  });
  const oversized = "x".repeat(201);

  await service.commit({
    provider: "codex",
    threadId: "thread-bounded",
    turnId: "turn-bounded",
    status: "completed",
    finalAnswer: "Done",
    clientUserMessageId: oversized,
  }, {
    run: {
      id: "run-bounded",
      rawPrompt: "raw transport prompt",
      promptPreview: "display body",
      clientUserMessageId: oversized,
      userMessages: [{ role: "user", text: "display body", clientUserMessageId: oversized }],
    },
  });

  assert.equal(stored.payload.history.promptPreview, "raw transport prompt");
  assert.equal(stored.payload.history.clientUserMessageId, null);
  assert.equal(stored.payload.history.userMessages[0].clientUserMessageId, undefined);
  assert.equal(stored.payload.completion.clientUserMessageId, undefined);
});

test("terminal commit drops conflicting top-level and root interstream identity", async () => {
  let stored = null;
  const service = new TerminalTurnCommitService({
    store: {
      commit: async (value) => {
        stored = value;
        return { terminal: { ...value, terminalRevision: 1, payload: value.payload }, outbox: {} };
      },
      get: async () => null,
    },
  });
  const origin = {
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-1",
    streamName: "Release Manager",
    provider: "codex",
    sourceThreadId: "thread-source",
    requestId: "request-a",
  };

  await service.commit({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-1",
    turnId: "turn-conflict",
    status: "completed",
    finalAnswer: "Done",
    clientUserMessageId: "mcp:request-a",
    messageOrigin: origin,
    userMessages: [{
      role: "user",
      text: "raw",
      clientUserMessageId: "mcp:request-b",
      origin: { ...origin, requestId: "request-b" },
    }],
  }, {
    run: {
      id: "run-conflict",
      rawPrompt: "raw",
      clientUserMessageId: "mcp:request-a",
      messageOrigin: origin,
      userMessages: [{
        role: "user",
        text: "raw",
        clientUserMessageId: "mcp:request-b",
        origin: { ...origin, requestId: "request-b" },
      }],
    },
  });

  assert.equal(stored.payload.completion.clientUserMessageId, undefined);
  assert.equal(stored.payload.completion.messageOrigin, undefined);
  assert.equal(stored.payload.completion.userMessages[0].clientUserMessageId, undefined);
  assert.equal(stored.payload.history.clientUserMessageId, null);
  assert.equal(stored.payload.history.messageOrigin, undefined);
  assert.equal(stored.payload.history.userMessages[0].clientUserMessageId, undefined);
});

test("live command recovery settles only the exact old origin conflict without changing history", async t => {
  const { RuntimeStateStore } = await import("../../src/infrastructure/persistence/runtime-state-store.mjs");
  const { messageCommandFixture } = await import("../fixtures/message-command-ledger.mjs");
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-origin-recovery-"));
  let now = Date.parse("2026-12-01T00:00:00Z");
  const commands = new RuntimeStateStore({ dataDir, messageCommandOptions: { now: () => now } });
  t.after(async () => { await commands.close(); await rm(dataDir, { recursive: true, force: true }); });
  const store = new ProviderTurnTerminalStore({ dataDir });
  const terminalCommits = new TerminalTurnCommitService({ store, messageCommands: commands,
    logger: { error() {} } });
  const activeRuns = [];
  const delivery = new TurnEndDeliveryService({ terminalCommits, taskRuns: { values: () => activeRuns },
    persistHistory: () => assert.fail("Recovery must not write history"),
    projectTurn: () => assert.fail("Recovery must not schedule projection") });
  const addCommand = async (label, identity, { foreignReceipt = false, steered = false } = {}) => {
    const clientUserMessageId = `mcp:${label}`;
    const origin = { workspaceId: "workspace-1", workspaceName: "Workspace", streamId: "sender",
      streamName: "Sender", provider: "codex", sourceThreadId: "source-thread", requestId: label };
    const runId = `run-${label}`;
    const result = { ...identity, runId, streamId: "destination", providerAccepted: true,
      steered, origin, clientUserMessageId };
    const receiptResult = foreignReceipt ? { ...result, streamId: "foreign-destination" } : result;
    await commands.saveDeferredIntake({
      ...messageCommandFixture({ clientUserMessageId, itemId: label, fingerprint: label,
        item: { ...identity, streamId: result.streamId }, receipt: { streamId: receiptResult.streamId, result: receiptResult } }),
      destination: "queued",
    });
    await commands.transitionMessageCommand({ clientUserMessageId, state: "started", result });
    return { clientUserMessageId, origin, runId };
  };
  const addTerminal = async (label, options = {}) => {
    const identity = { provider: "codex", threadId: "thread-1", turnId: `turn-${label}` };
    const { clientUserMessageId, origin, runId } = await addCommand(label, identity, options);
    const status = "completed";
    const result = await store.commit({
      ...identity, status, finalAnswer: "The original answer",
      payload: {
        ...(options.payloadConflict ? { commandIdentityConflicted: true } : {}),
        completion: { ...identity, status, runId, operationKind: "user-turn" },
        history: { ...identity, id: runId, commandIdentityConflicted: true, operationKind: "user-turn",
          promptPreview: createInterstreamMessage({ ...origin, text: "The original body" }),
          providerStart: { state: "observed", turnId: identity.turnId,
            clientUserMessageId: options.foreignStart ? "mcp:foreign" : clientUserMessageId },
          userMessages: [
            { itemId: clientUserMessageId, role: "user", kind: "interstream",
              text: "The original body", sourceOccurrenceId: `codex-rollout:${"a".repeat(64)}` },
            { role: "user", text: "Native input" },
          ],
        },
      },
    });
    return { identity, clientUserMessageId, terminal: result.terminal, outbox: result.outbox };
  };
  await addCommand("expired-competitor", { provider: "codex", threadId: "thread-1", turnId: "turn-expired" });
  now += 60 * 60 * 1000;
  const positive = await addTerminal("exact");
  const expired = await addTerminal("expired");
  await addCommand("steered", positive.identity, { steered: true });
  const foreignStart = await addTerminal("foreign-start", { foreignStart: true });
  const foreignReceipt = await addTerminal("foreign-receipt", { foreignReceipt: true });
  const payloadConflict = await addTerminal("payload-conflict", { payloadConflict: true });
  const ambiguous = await addTerminal("ambiguous");
  const active = await addTerminal("active-before-mutation");
  const revised = await addTerminal("revised-before-mutation");
  const originalMutation = store.withCurrentCommandRevision.bind(store);
  store.withCurrentCommandRevision = async (value, id, operation, options) => {
    if (id === expired.clientUserMessageId && commands.messageCommand("mcp:expired-competitor").state === "started") {
      now = Date.parse("2026-12-04T00:30:00Z");
      commands.configureMessageCommandExpiry({ isProtected: record => record.clientUserMessageId !== "mcp:expired-competitor" });
      assert.equal(commands.expireMessageCommands().expired, 1);
      const competing = commands.messageCommand("mcp:expired-competitor");
      assert.equal(competing.state, "cancelled");
      assert.equal(competing.result.expired, true);
      assert.equal(competing.receipt.result.providerAccepted, true);
    }
    if (id === active.clientUserMessageId) {
      activeRuns.push({ ...active.identity, turnId: null, clientUserMessageId: id, status: "running" });
    }
    if (id === revised.clientUserMessageId) {
      await store.commit({ ...revised.identity, status: "completed", finalAnswer: "Newer answer",
        payload: { completion: { clientUserMessageId: "mcp:new-owner" } } });
    }
    if (id === ambiguous.clientUserMessageId && !commands.messageCommand("mcp:competing")) {
      await addCommand("competing", ambiguous.identity, { foreignReceipt: true });
    }
    return originalMutation(value, id, operation, options);
  };
  const before = commands.messageCommand(positive.clientUserMessageId);
  assert.throws(() => delivery.reconcileConflictedCommands(() => false), /Ready runtime/u);
  assert.deepEqual(await terminalCommits.reconcileStartupCommands(), { reconciled: 0 });
  assert.deepEqual(await delivery.reconcileConflictedCommands(() => true), { reconciled: 1 });
  const after = commands.messageCommand(positive.clientUserMessageId);
  assert.equal(after.state, "completed");
  assert.equal(after.result.terminalRevision, positive.terminal.terminalRevision);
  assert.equal(after.revision, before.revision + 1);
  assert.deepEqual(after.receipt, before.receipt);
  assert.deepEqual(after.item, before.item);
  assert.deepEqual(await terminalCommits.get(positive.identity), positive.terminal);
  assert.equal((await store.readRevision(positive.identity)).commandAcknowledged, false);
  for (const { clientUserMessageId } of [expired, foreignStart, foreignReceipt, payloadConflict, ambiguous, active, revised]) {
    assert.equal(commands.messageCommand(clientUserMessageId).state, "started", clientUserMessageId);
  }
  for (const id of ["mcp:steered", "mcp:competing"]) {
    assert.equal(commands.messageCommand(id).state, "started", id);
  }
  assert.deepEqual(await delivery.reconcileConflictedCommands(() => true), { reconciled: 0 });
  assert.equal(commands.messageCommand(positive.clientUserMessageId).revision, after.revision);
});

test("terminal acceptance repairs one started command and sparse revisions retain its start", async t => {
  const { RuntimeStateStore } = await import("../../src/infrastructure/persistence/runtime-state-store.mjs");
  const { messageCommandFixture } = await import("../fixtures/message-command-ledger.mjs");
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-capacity-"));
  const commands = new RuntimeStateStore({ dataDir, messageCommandOptions: { maxActiveCommands: 1 } });
  t.after(async () => { await commands.close(); await rm(dataDir, { recursive: true, force: true }); });
  const store = new ProviderTurnTerminalStore({ dataDir });
  const identity = { provider: "codex", threadId: "thread-1", turnId: "turn-exact" };
  const id = "accepted-command";
  const first = messageCommandFixture({ clientUserMessageId: id });
  await commands.saveDeferredIntake({ ...first, destination: "queued" });
  await commands.transitionMessageCommand({ clientUserMessageId: id, state: "started",
    result: { ...identity, providerAccepted: true, runId: "run-exact", providerAcceptedAt: null } });
  const next = messageCommandFixture({ clientUserMessageId: "another-command", fingerprint: "next-fingerprint" });
  assert.throws(() => commands.saveDeferredIntake({ ...next, destination: "queued" }),
    { code: "MESSAGE_COMMAND_CAPACITY_EXHAUSTED" });

  const previousWriter = new TerminalTurnCommitService({ store });
  const completion = { ...identity, status: "completed", finalAnswer: "first" };
  const providerStart = { state: "observed", turnId: identity.turnId, clientUserMessageId: id };
  await previousWriter.commit(completion, { run: { ...identity, id: "run-exact", providerStart } });
  const sparse = await previousWriter.commit({ ...completion, finalAnswer: "corrected" });
  assert.equal(sparse.terminal.terminalRevision, 2);
  assert.deepEqual(sparse.terminal.payload.history.providerStart, providerStart);
  assert.equal(sparse.outbox.channels.command.clientUserMessageId, id);
  const service = new TerminalTurnCommitService({ store, messageCommands: commands });
  await service.reconcileStartupCommands();
  const after = commands.messageCommand(id);
  assert.equal(after.state, "completed");
  assert.equal(after.result.terminalRevision, 2);
  assert.equal(after.result.providerAccepted, true);
  assert.equal(after.result.providerAcceptedAt, null);
  assert.deepEqual(await service.reconcileStartupCommands(), { reconciled: 0 });
  assert.equal(commands.messageCommand(id).revision, after.revision);
  assert.equal((await commands.saveDeferredIntake({ ...next, destination: "queued" })).duplicate, false);
  assert.equal((await commands.saveDeferredIntake({ ...first, destination: "queued" })).duplicate, true);
  assert.equal(commands.messageCommand(id).state, "completed");
  await service.commit({ ...completion, finalAnswer: "another correction" });
  const corrected = commands.messageCommand(id);
  assert.equal(corrected.result.terminalRevision, 3);
  assert.equal(corrected.result.providerAccepted, true);
  assert.equal(corrected.result.providerAcceptedAt, null);
});

test("legacy recovery matches a unique accepted binding and preserves ambiguous or foreign commands", async t => {
  const { RuntimeStateStore, runtimeDatabasePath } = await import("../../src/infrastructure/persistence/runtime-state-store.mjs");
  const { messageCommandFixture } = await import("../fixtures/message-command-ledger.mjs");
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-recover-"));
  const commands = new RuntimeStateStore({ dataDir });
  t.after(async () => { await commands.close(); await rm(dataDir, { recursive: true, force: true }); });
  const store = new ProviderTurnTerminalStore({ dataDir });
  const record = async (id, threadId, turnId, { accepted = true, exactReceipt = false, steered = false } = {}) => {
    const result = { provider: "codex", threadId, turnId, providerAccepted: accepted,
      runId: "run-" + id, streamId: "stream-1", steered };
    const input = messageCommandFixture({ clientUserMessageId: id, itemId: id,
      item: { threadId, streamId: result.streamId }, receipt: { streamId: result.streamId,
        ...(exactReceipt ? { result } : {}) } });
    await commands.saveDeferredIntake({ ...input, destination: "queued" });
    await commands.transitionMessageCommand({ clientUserMessageId: id, state: "started", result });
  };
  await record("unique", "thread-1", "same-turn", { exactReceipt: true });
  await record("other-thread", "thread-2", "same-turn", { exactReceipt: true });
  await record("unique-no-proof", "thread-1", "same-turn", { accepted: false });
  await record("ambiguous-a", "thread-1", "ambiguous", { exactReceipt: true });
  await record("ambiguous-b", "thread-1", "ambiguous", { exactReceipt: true });
  await record("no-receipt", "thread-1", "empty");
  await record("steered", "thread-1", "empty", { exactReceipt: true, steered: true });
  await record("previous-exact", "thread-1", "sparse");
  await record("wrong-command", "thread-1", "conflict", { exactReceipt: true });
  const identity = { provider: "codex", threadId: "thread-1" };
  for (const turnId of ["same-turn", "ambiguous", "empty", "sparse", "conflict"]) {
    const previousId = turnId === "sparse" ? "previous-exact" : turnId === "conflict" ? "another-id" : null;
    await store.commit({ ...identity, turnId, status: "completed", finalAnswer: "previous",
      ...(previousId ? { payload: { history: { ...identity, turnId, id: "run-" + previousId,
        providerStart: { state: "observed", turnId, clientUserMessageId: previousId } } } } : {}) });
    await store.commit({ ...identity, turnId, status: "completed", finalAnswer: "current" });
  }
  const database = new DatabaseSync(runtimeDatabasePath(dataDir));
  try {
    database.exec("UPDATE provider_turn_terminal_outbox SET payload_json = '' WHERE terminal_revision = 1 AND turn_id IN ('same-turn', 'empty')");
    database.exec("UPDATE provider_turn_terminals SET payload_json = json_remove(payload_json, '$.history', '$.commandIdentityConflicted') WHERE terminal_revision = 2 AND turn_id IN ('sparse', 'conflict')");
    database.exec("UPDATE provider_turn_terminal_outbox SET command_state = 'not-required', command_client_user_message_id = NULL WHERE terminal_revision = 2");
  } finally { database.close(); }
  const service = new TerminalTurnCommitService({ store, messageCommands: commands });
  assert.deepEqual(await service.reconcileStartupCommands({ activeRun: command => command.turnId === "sparse" }),
    { reconciled: 1 });
  assert.equal(commands.messageCommand("previous-exact").state, "started");
  assert.deepEqual(await service.reconcileStartupCommands(), { reconciled: 1 });
  for (const id of ["unique", "previous-exact"]) {
    assert.equal(commands.messageCommand(id).state, "completed", id);
    assert.equal(commands.messageCommand(id).result.terminalRevision, 2, id);
  }
  for (const id of ["other-thread", "unique-no-proof", "ambiguous-a", "ambiguous-b", "no-receipt", "steered", "wrong-command"]) {
    assert.equal(commands.messageCommand(id).state, "started", id);
  }
  assert.equal((await store.readRevision({ ...identity, turnId: "same-turn" })).commandAcknowledged, true);
  assert.equal((await store.readRevision({ ...identity, turnId: "ambiguous" })).commandAcknowledged, false);
  assert.deepEqual(await service.reconcileStartupCommands(), { reconciled: 0 });
});

test("startup skips active intents, inconsistent receipt occupancy and an intervening terminal revision", async t => {
  const { RuntimeStateStore } = await import("../../src/infrastructure/persistence/runtime-state-store.mjs");
  const { messageCommandFixture } = await import("../fixtures/message-command-ledger.mjs");
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-fence-"));
  const commands = new RuntimeStateStore({ dataDir });
  t.after(async () => { await commands.close(); await rm(dataDir, { recursive: true, force: true }); });
  const store = new ProviderTurnTerminalStore({ dataDir });
  const writer = new TerminalTurnCommitService({ store });
  const add = async (label, { withIntent = false, foreignReceipt = false } = {}) => {
    const id = "command-" + label;
    const completion = { provider: "codex", threadId: "thread-1", turnId: label, status: "completed", finalAnswer: label };
    const result = { ...completion, streamId: "stream-1", providerAccepted: true, runId: "run-" + label };
    const receiptResult = foreignReceipt ? { ...result, streamId: "stream-other" } : result;
    const input = messageCommandFixture({ clientUserMessageId: id, itemId: id, item: { streamId: "stream-1" },
      receipt: { streamId: receiptResult.streamId, result: receiptResult } });
    await commands.saveDeferredIntake({ ...input, destination: "queued" });
    await commands.transitionMessageCommand({ clientUserMessageId: id, state: "started", result });
    await writer.commit(completion, withIntent ? { run: { ...completion, id: result.runId,
      providerStart: { state: "observed", turnId: label, clientUserMessageId: id } } } : {});
    return completion;
  };
  const active = await add("a-active", { withIntent: true });
  await add("b-healthy", { withIntent: true });
  await add("c-foreign", { foreignReceipt: true });
  const late = await add("d-late");
  const readRevision = store.readRevision.bind(store);
  let correction;
  store.readRevision = async (identity, options) => {
    const snapshot = await readRevision(identity, options);
    if (!correction && identity.turnId === late.turnId) {
      correction = await store.commit({ ...late, status: "failed", finalAnswer: "corrected",
        payload: { completion: { clientUserMessageId: "another-command" } } });
    }
    return snapshot;
  };
  const terminal = new TerminalTurnCommitService({ store, messageCommands: commands });
  const report = await terminal.reconcileStartupCommands({ activeRun: key => key.turnId === active.turnId });
  assert.deepEqual(report, { reconciled: 1 });
  assert.equal(commands.messageCommand("command-b-healthy").state, "completed");
  for (const label of [active.turnId, "c-foreign", late.turnId]) {
    assert.equal(commands.messageCommand("command-" + label).state, "started", label);
  }
  assert.equal((await readRevision(active)).commandAcknowledged, false);
  assert.equal((await readRevision(late)).terminalRevision, 2);
  assert.equal(correction.terminal.status, "failed");
});

test("a typed Codex task_complete reaches the canonical terminal, ready snapshot and reopened history", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-terminal-failure-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new ProviderTurnTerminalStore({ dataDir });
  const opts = { filePath: path.join(dataDir, "legacy.json"), databaseFile: path.join(dataDir, "history.sqlite") };
  const history = new LocalTaskSyncStore(opts);
  await history.load();
  const terminal = new TerminalTurnCommitService({ store });
  const managed = new ManagedRunHistoryService({
    taskSyncStore: history, terminalCommits: terminal, mergeActiveHistory: mergeActiveTaskHistory,
    nowMs: () => Date.now(), nowIso: () => new Date().toISOString(),
  });
  const delivery = new TurnEndDeliveryService({
    terminalCommits: terminal, notifications: { markDelivered() {} },
    persistHistory: (...args) => managed.persist(...args),
    projectTurn: async () => ({}), rememberLastMessage() {}, rememberSeenTurn() {}, saveState: async () => {},
  });

  const thread = { provider: "codex", threadId: "synthetic-thread", projectRoot: dataDir };
  const startedAt = "2026-12-19T19:50:40.000Z";
  const completedAt = "2026-12-19T19:51:18.210Z";
  const secret = "sk-fixture-private-provider-detail";
  const message = `Unsupported model: ${secret}`;
  const rolloutPath = path.join(dataDir, "rollout.jsonl");
  const event = (timestamp, type, fields) => ({ timestamp, type: "event_msg", payload: { type, ...fields } });
  for (const [turnId, rawError, code] of [
    ["typed", { codex_error_info: "cyber_policy", message }, "cyber_policy"],
    ["untyped", { codex_error_info: "other", message }, undefined],
    ["empty-failed", {}, undefined],
    ["success", undefined, undefined],
  ]) {
    const identity = { ...thread, turnId };
    const events = [
      event(startedAt, "task_started", { turn_id: turnId }),
      event(completedAt, "task_complete", { turn_id: turnId, last_agent_message: null, error: rawError }),
    ];
    await writeFile(rolloutPath, events.map(value => JSON.stringify(value)).join("\n") + "\n");
    const activity = await readCodexRolloutActivity(rolloutPath, { fresh: true });
    const detail = turnId === "untyped" ? "Unsupported model: [данные скрыты]" : undefined;
    assert.equal(activity.terminalFailuresByTurnId?.[turnId]?.terminalFailureCode, code);
    assert.equal(activity.terminalFailuresByTurnId?.[turnId]?.terminalFailureDetail, detail);
    const completion = await readCodexTurnUsage(rolloutPath, turnId);
    assert.equal(completion.status, rawError ? "failed" : "completed");
    const answer = turnId === "empty-failed" ? "" : "Полученный текст";
    const run = { ...identity, promptPreview: "Пользовательский запрос", responseText: answer,
      responseItemId: "commentary", startedAt };
    const committed = await terminal.commit({ ...identity, status: completion.status,
      terminalFailureCode: completion.terminalFailureCode, terminalFailureDetail: completion.terminalFailureDetail,
      finalAnswer: answer, startedAt, completedAt }, { run });
    assert.equal(committed.terminal.payload.completion.terminalFailureCode, code);
    assert.equal(committed.terminal.payload.completion.terminalFailureDetail, detail);
    assert.equal(JSON.stringify(committed.terminal).includes(secret), false);
    if (code || detail) {
      const sparse = await terminal.commit({ ...identity, status: completion.status,
        finalAnswer: answer, startedAt, completedAt }, { run });
      assert.equal(sparse.created, false);
      assert.equal(sparse.terminal.payload.completion.terminalFailureCode, code);
      assert.equal(sparse.terminal.payload.completion.terminalFailureDetail, detail);
    }
    assert.equal((await delivery.deliverOutbox(committed.outbox, { projectionOnly: true })).projection, true);
  }
  await history.close();
  const reopened = new LocalTaskSyncStore(opts);
  const read = new TaskReadStateStore({ dataDir });
  try {
    await reopened.load();
    for (const [turnId, status, code] of [
      ["typed", "failed", "cyber_policy"], ["untyped", "failed", undefined],
      ["empty-failed", "failed", undefined], ["success", "completed", undefined],
    ]) {
      const turn = reopened.historyTurn({ ...thread, turnId });
      assert.equal(turn.status, status);
      assert.equal(turn.terminalFailureCode, code);
      assert.equal(turn.terminalFailureDetail, turnId === "untyped" ? "Unsupported model: [данные скрыты]" : undefined);
      assert.equal(turn.answer, turnId === "empty-failed" ? "" : "Полученный текст");
    }
    await read.initialize();
    const ready = read.readyAnswers(thread.provider, thread.threadId);
    assert.equal(ready.find(value => value.turnId === "typed")?.terminalFailureCode, "cyber_policy");
    assert.equal(ready.find(value => value.turnId === "untyped")?.status, "failed");
    assert.equal(ready.find(value => value.turnId === "empty-failed")?.status, "failed");
    assert.equal(ready.find(value => value.turnId === "success")?.status, undefined);
    const updated = await terminal.commit({ ...thread, turnId: "typed", status: "failed",
      finalAnswer: "Новый текст", startedAt, completedAt });
    assert.equal(updated.terminal.terminalRevision, 2);
    assert.equal(updated.terminal.payload.completion.terminalFailureCode, undefined);
    assert.equal(read.readyAnswers(thread.provider, thread.threadId)
      .find(value => value.turnId === "typed")?.terminalFailureCode, undefined);
  } finally {
    await read.close();
    await reopened.close();
  }
});
