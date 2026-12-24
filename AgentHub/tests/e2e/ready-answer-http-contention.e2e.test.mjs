import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { callDesktopControl } from "../../desktop-control.mjs";
import { TerminalTurnCommitService } from "../../src/application/terminal-turn-commit-service.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { messageCommandLedgerPath } from "../../src/infrastructure/persistence/message-command-ledger-store.mjs";
import { runtimeDatabasePath } from "../../src/infrastructure/persistence/runtime-state-store.mjs";
import { createLocalWebviewSession } from "../../src/interfaces/web/local-webview-session.mjs";
import { CHAT_ID, E2eChildProcessOwner, FakeTelegramApi, USER_ID, e2eTimeoutMs, waitFor } from "../../e2e/telegram-harness.mjs";

const app = path.resolve(import.meta.dirname, "../..");
const threadId = "10000000-0000-4000-8000-000000000001";
const peerThreadId = "10000000-0000-4000-8000-000000000003";
const olderTurn = "10000000-0000-4000-8000-000000000002";

async function seedReadDatabase(dataDir, projectRoot) {
  const terminal = new TerminalTurnCommitService({ store: new ProviderTurnTerminalStore({ dataDir }) });
  const completion = {
    provider: "codex", threadId, turnId: olderTurn, projectRoot, operationKind: "user-turn",
    startedAt: "2026-12-19T17:00:00.000Z", completedAt: "2026-12-19T17:01:00.000Z",
  };
  await terminal.commit({ ...completion, status: "completed", finalAnswer: "Earlier revision" });
  const failure = await terminal.commit({ ...completion, status: "failed", terminalFailureCode: "cyber_policy",
    finalAnswer: "Visible commentary before failure" });
  assert.equal(failure.terminal.terminalRevision, 2);

  const database = new DatabaseSync(runtimeDatabasePath(dataDir));
  try {
    // A settled badge must use the exact compact status, even if the historical
    // body projection subsequently becomes unavailable to the snapshot reader.
    database.prepare(`UPDATE provider_turn_terminals SET
      last_message_json=json_remove(last_message_json,'$.terminalFailureCode')
      WHERE provider='codex' AND thread_id=? AND turn_id=? AND terminal_revision=2`)
      .run(threadId, olderTurn);
    database.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<180000)
      INSERT INTO provider_turn_terminals(provider,thread_id,turn_id,terminal_revision,status,final_answer,
        usage_identity,last_message_json,payload_json,content_hash,committed_at,payload_bytes)
      SELECT 'codex',?,printf('archived-%06d',n),1,'completed','','fixture',NULL,'{}','fixture','2026-12-19',0 FROM seq`)
      .run(threadId);
  } finally { database.close(); }
}

async function loopbackPort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}

test("a saturated ready-answer SQLite read cannot hold HTTP intake or the admitted turn", { timeout: e2eTimeoutMs(25_000) }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-held-ready-read-"));
  const dataDir = path.join(root, "data");
  const projectRoot = path.join(root, "project");
  const configFile = path.join(root, "config.json");
  const providerState = path.join(root, "fake-codex.json");
  const rollout = path.join(root, `rollout-${threadId}.jsonl`);
  const peerRollout = path.join(root, `rollout-${peerThreadId}.jsonl`);
  const marker = name => path.join(root, name);
  const telegram = new FakeTelegramApi();
  const owner = new E2eChildProcessOwner({ label: "ready-answer HTTP Agent Hub" });
  t.after(async () => {
    await writeFile(marker("released"), "");
    await owner.stop();
    await telegram.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await Promise.all([mkdir(dataDir), mkdir(projectRoot)]);
  const port = await loopbackPort();
  await telegram.start();
  await writeFile(configFile, JSON.stringify({
    components: { telegram: true, miniApp: true, androidApp: false, codexContextCleanup: false },
    telegramBotToken: "123:test-token", telegramApiBaseUrl: telegram.baseUrl,
    allowedUserIds: [USER_ID], allowedChatIds: [CHAT_ID],
    miniApp: { host: "127.0.0.1", port, quickTunnel: { enabled: false }, worker: { enabled: false } },
    provider: "codex", projectRoot, dataDir,
    codexExecutable: process.execPath,
    codexExecutableArgs: [path.join(app, "e2e", "fake-codex-app-server.mjs"), "--state", providerState],
    codexExecutableAutoUpdate: false, createInitialThreadOnStartup: false,
    codexRolloutContext: { enabled: false }, codexRateLimitPolling: false, claudeRateLimitPolling: false,
    diagnostics: { sentry: { enabled: false, dsn: "" } },
  }));
  const rolloutEntries = [
    { type: "session_meta", payload: { id: threadId, cwd: projectRoot, originator: "codex_vscode" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: olderTurn } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: olderTurn } },
  ];
  await writeFile(rollout, rolloutEntries.map(entry => JSON.stringify({
    timestamp: new Date().toISOString(), ...entry,
  })).join("\n") + "\n");
  await writeFile(peerRollout, JSON.stringify({
    timestamp: new Date().toISOString(), type: "session_meta",
    payload: { id: peerThreadId, cwd: projectRoot, originator: "codex_vscode" },
  }) + "\n");
  await writeFile(providerState, JSON.stringify({
    nextThread: 2, nextTurn: 1, nextMessage: 1, requestCounts: {}, crashedOnce: false,
    threads: [{ id: threadId, path: rollout, cwd: projectRoot, name: "Read concurrency fixture", preview: "",
      updatedAt: Math.floor(Date.now() / 1000), turns: [], archived: false, model: "gpt-5.6-sol", reasoningEffort: "high" },
    { id: peerThreadId, path: peerRollout, cwd: projectRoot, name: "Independent chat", preview: "",
      updatedAt: Math.floor(Date.now() / 1000), turns: [], archived: false, model: "gpt-5.6-sol", reasoningEffort: "high" }],
  }));
  await writeFile(path.join(dataDir, "state.json"), JSON.stringify({
    activeProvider: "codex", activeProjectRoot: projectRoot,
    threadIds: { codex: threadId, claude: null }, activeThreadTitle: "Read concurrency fixture",
  }));
  await seedReadDatabase(dataDir, projectRoot);

  let stderr = "";
  const child = owner.start(() => spawn(process.execPath, [
    "--import", new URL("../fixtures/hold-ready-answer-sqlite.mjs", import.meta.url).href,
    path.join(app, "agent-hub-main.mjs"),
  ], {
    cwd: app, windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^AGENT_HUB_/iu.test(name))),
      AGENT_HUB_CONFIG: configFile, AGENT_HUB_RUNTIME_ROOT: root,
      AGENT_HUB_LAUNCHER: "", AGENT_HUB_DISABLE_SECRET_ACL: "1",
      HUB_SNAPSHOT_TEST_GATE: root, HUB_SNAPSHOT_TEST_THREAD: threadId },
  }));
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-6000); });
  await waitFor(async () => {
    if (child.exitCode != null) throw new Error(`isolated Hub exited ${child.exitCode}: ${stderr}`);
    const status = await callDesktopControl("runtime-health", {}, { runtimeRoot: root }).catch(() => null);
    return status?.ready;
  }, "isolated HTTP Hub Ready", 12_000);
  const secret = (await readFile(marker("local-web.secret"), "utf8")).trim();
  const authorization = "webview " + createLocalWebviewSession(secret).token;
  const origin = `http://127.0.0.1:${port}`;
  async function request(route, options = {}) {
    const response = await fetch(origin + route, { ...options,
      headers: { Authorization: authorization, ...options.headers } });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }

  const control = (action, params, commandId, timeout = 5_000) => request("/api/control", {
    method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(timeout),
    body: JSON.stringify({ action, params, commandId }),
  }).then(response => response.result);
  const markerIdentity = { provider: "codex", threadId, turnId: olderTurn, revision: 2 };

  const summaryStartedAt = performance.now();
  const summary = await request("/api/snapshot?compactSnapshot=1&snapshotProtocol=4&readyAnswerSummary=1"
    + "&clientHttpRequestId=cold-ready-answer-summary");
  const summaryMs = performance.now() - summaryStartedAt;
  const compact = summary.collectionDeltas.conversations.reset.find(card => card.threadId === threadId);
  assert.equal(compact.readyAnswers, undefined);
  assert.equal(compact.readyAnswerQueue.count, 1);
  assert.equal(compact.readyAnswerQueue.first.revision, 2);
  assert.equal(compact.readyAnswerQueue.failed.terminalFailureCode, "cyber_policy");
  assert.equal(summary.snapshotTiming.readyAnswerWorkerCards, 0);
  assert.ok(summary.snapshotTiming.readyAnswerCompactCards > 0);
  t.diagnostic(JSON.stringify({ kind: "cold-ready-answer-summary", retainedTerminals: 180_001, summaryMs,
    taskProjectionMs: summary.snapshotTiming.taskProjectionMs, workerCards: summary.snapshotTiming.readyAnswerWorkerCards }));
  const page = await control("snapshot", { view: "ready-answers-page", provider: "codex", threadId }, "addressed-ready-answer-page");
  assert.deepEqual(page, { answers: [compact.readyAnswerQueue.first], next: null });

  await writeFile(marker("armed"), "");
  let snapshotSettled = false;
  const snapshot = request("/api/snapshot?compactSnapshot=1&clientHttpRequestId=slow-ready-answer")
    .finally(() => { snapshotSettled = true; });
  snapshot.catch(() => {});
  try {
    await waitFor(() => existsSync(marker("entered")), "ready-answer SQLite read entered", 6_000);
    const marked = await control("mark-task-read", { final: markerIdentity, scope: "queue",
      clientTraceId: "read-during-cold-snapshot" }, "mark-during-cold-snapshot");
    assert.equal(marked?.marked, true, JSON.stringify(marked));
    assert.equal(marked.cursor.answerRevision, markerIdentity.revision);
    const clientUserMessageId = "local-send-while-ready-read-is-held";
    const startedAt = performance.now();
    const response = await request("/api/control", {
      method: "POST", headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({ commandId: "send-during-ready-read", action: "send-message",
        params: { provider: "codex", threadId, clientUserMessageId, text: "[hold] same original command" } }),
    });
    const ackMs = performance.now() - startedAt;
    assert.equal(response.result?.accepted, true, JSON.stringify(response));
    assert.equal(response.result.clientUserMessageId, clientUserMessageId);
    const ledger = new DatabaseSync(messageCommandLedgerPath(dataDir), { readOnly: true });
    try {
      const row = ledger.prepare("SELECT state,accepted_at_ms,receipt_json,result_json FROM message_commands WHERE client_user_message_id=?");
      const current = row.get(clientUserMessageId);
      const persisted = JSON.parse(current.receipt_json);
      assert.ok(current.accepted_at_ms > 0);
      assert.equal(persisted.result.clientUserMessageId, clientUserMessageId);
      const admitted = await waitFor(() => {
        const candidate = row.get(clientUserMessageId);
        const result = JSON.parse(candidate.result_json ?? "null") ?? JSON.parse(candidate.receipt_json).result;
        return candidate.state === "started" && result?.providerAccepted && result.turnId && result;
      }, "ready exact turn admitted before snapshot release", 5_000).catch(async error => {
        const state = await readFile(providerState, "utf8").then(JSON.parse);
        throw new Error([error.message, JSON.stringify(row.get(clientUserMessageId)),
          JSON.stringify(state.requestCounts), stderr].join("\n"));
      });
      assert.equal(admitted.clientUserMessageId, clientUserMessageId);
      assert.equal(admitted.threadId, threadId);
    } finally { ledger.close(); }
    assert.equal(snapshotSettled, false, "snapshot completed before its SQLite read was released");
    t.diagnostic(JSON.stringify({ retainedTerminals: 180_001, ackMs, admittedMs: performance.now() - startedAt }));
  } finally {
    await writeFile(marker("released"), "");
  }
  const first = await snapshot;
  const task = first.tasks.find(task => task.threadId === threadId);
  const failed = task?.readyAnswers?.find(answer => answer.turnId === olderTurn);
  assert.deepEqual({ provider: failed?.provider, threadId: failed?.threadId, revision: failed?.revision,
    status: failed?.status, code: failed?.terminalFailureCode },
  { provider: "codex", threadId, revision: 2, status: "failed", code: "cyber_policy" });

  await Promise.all([unlink(marker("entered")), unlink(marker("released"))]);
  await writeFile(marker("armed"), "");
  let repeatSettled = false;
  const repeat = request(`/api/snapshot?compactSnapshot=1&knownVersion=${encodeURIComponent(first.version)}&clientHttpRequestId=repeat-ready-answer`)
    .finally(() => { repeatSettled = true; });
  repeat.catch(() => {});
  try {
    await waitFor(() => existsSync(marker("entered")), "repeat snapshot SQLite read entered", 6_000);
    const opened = await control("open-task", { provider: "codex", threadId: peerThreadId }, "open-during-repeat");
    assert.equal(opened?.snapshotDeferred, true, JSON.stringify(opened));
    assert.equal(opened.selectionChanged, true);
    assert.equal(opened.history.threadId, peerThreadId);
    const steerId = "local-steer-while-ready-read-is-held";
    const steer = await control("send-message", { provider: "codex", threadId, clientUserMessageId: steerId,
      followUpMode: "steer", text: "same original clarification" }, "steer-during-repeat");
    assert.equal(steer?.accepted, true, JSON.stringify(steer));
    assert.equal(steer.clientUserMessageId, steerId);
    const ledger = new DatabaseSync(messageCommandLedgerPath(dataDir), { readOnly: true });
    try {
      const row = ledger.prepare("SELECT accepted_at_ms,receipt_json FROM message_commands WHERE client_user_message_id=?").get(steerId);
      assert.ok(row?.accepted_at_ms > 0);
      assert.equal(JSON.parse(row.receipt_json).result.clientUserMessageId, steerId);
    } finally { ledger.close(); }
    await waitFor(async () => {
      const state = JSON.parse(await readFile(providerState, "utf8"));
      const turn = state.threads.find(item => item.id === threadId)?.turns.find(item => item.id === steer.turnId);
      return turn?.items.some(item => item.clientId === steerId);
    }, "the ready clarification reached the exact provider turn", 5_000);
    const queuedId = "queued-codex-steer-while-ready-read-is-held";
    const queued = await control("send-message", { provider: "codex", threadId, clientUserMessageId: queuedId,
      followUpMode: "queue", text: "same saved clarification" }, queuedId);
    assert.equal(queued.queued, true);
    const params = { id: queued.id, clientUserMessageId: queuedId, action: "steer" };
    const steerStarted = performance.now();
    const moved = await control("deferred-input", params, "manual-steer-during-repeat");
    const manualSteerAckMs = performance.now() - steerStarted;
    assert.equal(moved.steered, true);
    assert.equal(moved.turnId, steer.turnId);
    assert.equal(moved.clientUserMessageId, queuedId);
    const retried = await control("deferred-input", params, "manual-steer-retry-during-repeat");
    assert.equal(retried.turnId, moved.turnId);
    assert.equal(retried.clientUserMessageId, queuedId);
    const verify = new DatabaseSync(messageCommandLedgerPath(dataDir), { readOnly: true });
    try {
      const saved = verify.prepare("SELECT state, result_json FROM message_commands WHERE client_user_message_id=?").get(queuedId);
      assert.equal(saved.state, "completed");
      assert.equal(JSON.parse(saved.result_json).turnId, moved.turnId);
    } finally { verify.close(); }
    const provider = JSON.parse(await readFile(providerState, "utf8"));
    const turn = provider.threads.find(item => item.id === threadId)?.turns.find(item => item.id === moved.turnId);
    assert.equal(turn?.items.filter(item => item.clientId === queuedId).length, 1);
    t.diagnostic(JSON.stringify({ kind: "manual-codex-steer", manualSteerAckMs, commandId: queuedId }));
    assert.equal(repeatSettled, false, "repeat snapshot completed before its SQLite read was released");
  } finally { await writeFile(marker("released"), ""); }
  const newer = await repeat;
  assert.notEqual(newer.version, first.version);
  const current = newer.tasks.find(task => task.threadId === threadId);
  assert.equal(current.readCursor.answerTurnId, olderTurn);
  assert.equal(current.readCursor.answerRevision, markerIdentity.revision);
  assert.ok(!current.readyAnswers.some(answer => answer.turnId === olderTurn));

  await Promise.all([unlink(marker("entered")), unlink(marker("released"))]);
  await writeFile(marker("armed-addressed"), "");
  const retryStartedAt = performance.now();
  const fast = await control("mark-task-read", { final: markerIdentity, scope: "queue",
    clientTraceId: "exact-mark-without-worker" }, "exact-mark-without-worker");
  assert.equal(fast.marked, true);
  assert.equal(fast.cursor.answerRevision, markerIdentity.revision);
  assert.equal(existsSync(marker("entered")), false, "an exact indexed retry must bypass the addressed worker");
  t.diagnostic(JSON.stringify({ kind: "exact-read-marker", commandId: "exact-mark-without-worker",
    retainedTerminals: 180_001, retryMs: performance.now() - retryStartedAt, addressedWorkerReads: 0 }));
  await writeFile(marker("force-addressed-worker"), "");
  let addressedSettled = false;
  const addressed = control("mark-task-read", { final: markerIdentity, scope: "queue",
    clientTraceId: "held-exact-read-state" }, "held-exact-read-state", 15_000)
    .finally(() => { addressedSettled = true; });
  addressed.catch(() => {});
  try {
    await waitFor(() => existsSync(marker("entered")), "addressed read-state query entered", 6_000);
    const clientUserMessageId = "independent-send-during-addressed-read";
    const accepted = await control("send-message", { provider: "codex", threadId: peerThreadId,
      clientUserMessageId, text: "[hold] independent input" }, clientUserMessageId);
    assert.equal(accepted?.accepted, true, JSON.stringify(accepted));
    assert.equal(accepted.clientUserMessageId, clientUserMessageId);
    const ledger = new DatabaseSync(messageCommandLedgerPath(dataDir), { readOnly: true });
    try {
      const row = ledger.prepare("SELECT accepted_at_ms,receipt_json FROM message_commands WHERE client_user_message_id=?")
        .get(clientUserMessageId);
      assert.ok(row?.accepted_at_ms > 0);
      assert.equal(JSON.parse(row.receipt_json).result.clientUserMessageId, clientUserMessageId);
    } finally { ledger.close(); }
    await waitFor(async () => {
      const state = JSON.parse(await readFile(providerState, "utf8"));
      return state.threads.find(item => item.id === peerThreadId)?.turns.some(
        turn => turn.items.some(item => item.clientId === clientUserMessageId));
    }, "independent input reached the provider during addressed read-state", 5_000);
    assert.equal(addressedSettled, false);
  } finally { await writeFile(marker("released"), ""); }
  const duplicate = await addressed;
  assert.equal(duplicate.marked, true);
  assert.equal(duplicate.cursor.answerRevision, markerIdentity.revision);
});
