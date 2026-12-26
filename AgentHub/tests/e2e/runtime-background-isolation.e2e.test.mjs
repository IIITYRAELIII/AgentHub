import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { TerminalTurnCommitService } from "../../src/application/terminal-turn-commit-service.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { messageCommandLedgerPath } from "../../src/infrastructure/persistence/message-command-ledger-store.mjs";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { runtimeDatabasePath } from "../../src/infrastructure/persistence/runtime-state-store.mjs";
import { createLocalWebviewSession } from "../../src/interfaces/web/local-webview-session.mjs";
import { CHAT_ID, E2eChildProcessOwner, FakeTelegramApi, USER_ID, e2eTimeoutMs, waitFor } from "../../e2e/telegram-harness.mjs";

const app = path.resolve(import.meta.dirname, "../..");
const threadId = "10000000-0000-4000-8000-000000000001";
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
    database.prepare("UPDATE ready_answer_index SET revision=1 WHERE provider='codex' AND thread_id=? AND turn_id=?")
      .run(threadId, olderTurn);
    assert.ok(database.prepare("SELECT 1 FROM stale_ready_answer WHERE provider='codex' AND thread_id=? AND turn_id=?")
      .get(threadId, olderTurn));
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

async function verifyRuntime(t, { journalReadback = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-held-terminal-recovery-"));
  const dataDir = path.join(root, "data");
  const projectRoot = path.join(root, "project");
  const configFile = path.join(root, "config.json");
  const providerState = path.join(root, "fake-codex.json");
  const rollout = path.join(root, `rollout-${threadId}.jsonl`);
  const marker = name => path.join(root, name);
  const telegram = new FakeTelegramApi();
  const owner = new E2eChildProcessOwner({ label: "terminal recovery HTTP Agent Hub" });
  t.after(async () => {
    await writeFile(marker("released"), "");
    await writeFile(marker("journal-released"), "");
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
  await writeFile(providerState, JSON.stringify({
    nextThread: 2, nextTurn: 1, nextMessage: 1, requestCounts: {}, crashedOnce: false,
    threads: [{ id: threadId, path: rollout, cwd: projectRoot, name: "Read concurrency fixture", preview: "",
      updatedAt: Math.floor(Date.now() / 1000), turns: [], archived: false, model: "gpt-5.6-sol", reasoningEffort: "high" }],
  }));
  await writeFile(path.join(dataDir, "state.json"), JSON.stringify({
    activeProvider: "codex", activeProjectRoot: projectRoot,
    threadIds: { codex: threadId, claude: null }, activeThreadTitle: "Read concurrency fixture",
  }));
  await seedReadDatabase(dataDir, projectRoot);
  let streamId;
  if (journalReadback) {
    const databaseFile = path.join(dataDir, "journal.sqlite");
    const catalog = new WorkspaceCatalogStore({ databaseFile });
    const history = new LocalTaskSyncStore({ filePath: path.join(dataDir, "task-sync.json"), databaseFile });
    try {
      await catalog.load();
      await history.load();
      const workspace = catalog.createWorkspace({ name: "Terminal readback fixture" });
      const stream = catalog.createStream({ workspaceId: workspace.id, name: "Already readable chat" });
      streamId = stream.id;
      catalog.updateStreamSettings(streamId, { project: projectRoot });
      const target = { workspaceId: workspace.id, streamId, provider: "codex", threadId, projectRoot };
      catalog.bindThread(target);
      await history.recordHistory(target, [{ id: "retained-history", completed: true, status: "completed",
        messages: [{ role: "agent", itemId: "retained-answer", text: "Available before journal readback" }] }]);
    } finally {
      await history.close();
      await catalog.close();
    }
  }

  let stderr = "";
  let stdout = "";
  const child = owner.start(() => spawn(process.execPath, [
    "--import", new URL("../fixtures/hold-terminal-recovery-sqlite.mjs", import.meta.url).href,
    path.join(app, "agent-hub-main.mjs"),
  ], {
    cwd: app, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^AGENT_HUB_/iu.test(name))),
      AGENT_HUB_CONFIG: configFile, AGENT_HUB_RUNTIME_ROOT: root,
      AGENT_HUB_LAUNCHER: "", AGENT_HUB_DISABLE_SECRET_ACL: "1",
      HUB_TERMINAL_RECOVERY_TEST_GATE: root, HUB_TERMINAL_RECOVERY_TEST_PROJECT: projectRoot },
  }));
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout = (stdout + chunk).slice(-6000); });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-6000); });
  const secret = await waitFor(() => {
    if (child.exitCode != null) throw new Error(`isolated Hub exited ${child.exitCode}: ${stderr}`);
    return readFile(marker("local-web.secret"), "utf8").then(value => value.trim());
  }, "local web session secret", 12_000).catch(error => {
    throw new Error([error.message, stdout, stderr].filter(Boolean).join("\n"));
  });
  const authorization = "webview " + createLocalWebviewSession(secret).token;
  const origin = `http://127.0.0.1:${port}`;
  async function request(route, options = {}) {
    const response = await fetch(origin + route, { ...options,
      headers: { Authorization: authorization, ...options.headers } });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }

  await waitFor(() => request("/api/control", {
    method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(1_000),
    body: JSON.stringify({ action: "runtime-health", params: {} }),
  }).then(response => response.result?.ready), "isolated HTTP Hub Ready", 12_000);
  if (journalReadback) {
    await writeFile(marker("journal-armed"), "");
    await writeFile(marker("released"), "");
    await waitFor(() => existsSync(marker("entered-journal-readback")),
      "terminal journal SQLite read entered", 8_000);
    try {
      const control = (action, params) => request("/api/control", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(5_000),
        body: JSON.stringify({ action, params }),
      });
      const started = performance.now();
      const historyId = "history-during-terminal-journal-readback";
      const page = await control("task-history", { provider: "codex", threadId, streamId, clientTraceId: historyId });
      assert.equal(page.ok, true, JSON.stringify(page));
      assert.equal(page.result?.threadId, threadId, JSON.stringify(page.result));
    assert.match(JSON.stringify(page.result), /Available before journal readback/u);
      const pageMs = performance.now() - started;
      const clientUserMessageId = "send-during-terminal-journal-readback";
      const response = await control("send-message", { provider: "codex", threadId, streamId,
        clientUserMessageId, text: "[hold] Send during the held journal worker" });
      assert.equal(response.result?.accepted, true, JSON.stringify(response));
      assert.equal(response.result.clientUserMessageId, clientUserMessageId);
      const ledger = new DatabaseSync(messageCommandLedgerPath(dataDir), { readOnly: true });
      try {
        const row = ledger.prepare("SELECT accepted_at_ms,receipt_json FROM message_commands WHERE client_user_message_id=?")
          .get(clientUserMessageId);
        assert.ok(row.accepted_at_ms > 0);
        assert.equal(JSON.parse(row.receipt_json).result.clientUserMessageId, clientUserMessageId);
      } finally { ledger.close(); }
      assert.equal(existsSync(marker("finished-journal-readback")), false);
      t.diagnostic(JSON.stringify({ kind: "terminal-journal-readback", historyId, clientUserMessageId,
        pageMs, ackMs: performance.now() - started - pageMs }));
    } finally {
      await writeFile(marker("journal-released"), "");
    }
    await waitFor(() => existsSync(marker("finished-journal-readback")),
      "terminal journal SQLite read released", 5_000);
    return;
  }
  await writeFile(marker("armed"), "");
  await waitFor(() => {
    if (child.exitCode != null) throw new Error(`isolated Hub exited ${child.exitCode}: ${stderr}`);
    return existsSync(marker("entered-outbox")) && existsSync(marker("entered-stale"));
  }, "terminal recovery SQLite read entered", 12_000).catch(error => {
    throw new Error([error.message, stdout, stderr].filter(Boolean).join("\n"));
  });

  try {
    const poll = (id, version = "") => request("/api/snapshot?" + new URLSearchParams({
      snapshotProtocol: "4", compactSnapshot: "1", clientHttpRequestId: id, conversationsVersion: version,
    }));
    const first = await waitFor(async () => {
      const result = await poll("catalog-delta-cold");
      return result.collectionDeltas?.conversations.reset?.filter(card =>
        card.threadId.startsWith("snapshot-workload-")).length === 300 ? result : null;
    }, "published 300 synthetic conversations", 7_000);
    const cold = first.collectionDeltas.conversations;
    const unchanged = await poll("catalog-delta-rebuild", cold.version);
    assert.deepEqual(unchanged.collectionDeltas.conversations, { baseVersion: cold.version, version: cold.version });
    assert.equal(unchanged.snapshotTiming.conversationSerializations, 0);
    assert.equal(unchanged.snapshotTiming.catalogTerminalReads, 0);

    const known = new URLSearchParams({
      snapshotProtocol: "4", compactSnapshot: "1", clientHttpRequestId: "catalog-delta-not-modified",
      knownVersion: unchanged.version,
    });
    for (const [name, collection] of Object.entries(unchanged.collectionDeltas)) {
      known.set(name + "Version", collection.version);
    }
    const conditional = await request("/api/snapshot?" + known);
    assert.equal(conditional.notModified, true);
    assert.equal(conditional.snapshotTiming.cacheHit, true);
    assert.equal(conditional.snapshotTiming.catalogTerminalReads, 0);
    assert.equal(conditional.snapshotTiming.conversationItems, 0);

    await writeFile(marker("conversation-changed"), "");
    const next = await waitFor(async () => {
      const result = await poll("catalog-delta-change", cold.version);
      return result.collectionDeltas.conversations.upserts?.some(card => card.title === "Changed catalog entry")
        ? result : null;
    }, "one changed conversation in the published catalog", 5_000);
    const delta = next.collectionDeltas.conversations;
    assert.deepEqual(delta.upserts.map(card => card.threadId), ["snapshot-workload-0"]);
    assert.equal(next.snapshotTiming.conversationSerializations, 1);
    assert.equal(next.snapshotTiming.catalogTerminalReads, 0);
    const summary = await request("/api/snapshot?compactSnapshot=1&snapshotProtocol=4&readyAnswerSummary=1"
      + "&clientHttpRequestId=catalog-ready-answer-summary");
    const summaryCards = summary.collectionDeltas.conversations.reset;
    assert.equal(summaryCards.length, 301);
    assert.ok(summaryCards.every(card => card.readyAnswerQueue && card.readyAnswers === undefined));
    assert.ok(summary.snapshotTiming.readyAnswerCompactCards >= 300);
    assert.ok(summary.snapshotTiming.readyAnswerWorkerCards <= 1);
    t.diagnostic(JSON.stringify({ kind: "catalog-ready-answer-summary", ...summary.snapshotTiming }));
    t.diagnostic(JSON.stringify({ kind: "snapshot-workload", syntheticCards: 300, totalCards: delta.order.length,
      originalRequestIds: ["catalog-delta-not-modified", "catalog-delta-rebuild", "catalog-delta-change"],
      notModified: conditional.snapshotTiming,
      unchanged: unchanged.snapshotTiming, changed: next.snapshotTiming }));

    const clientUserMessageId = "local-send-while-terminal-recovery-is-held";
    const startedAt = performance.now();
    const response = await request("/api/control", {
      method: "POST", headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({ commandId: "send-during-terminal-recovery", action: "send-message",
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
      }, "ready exact turn admitted before terminal recovery release", 5_000).catch(async error => {
        const state = await readFile(providerState, "utf8").then(JSON.parse);
        throw new Error([error.message, JSON.stringify(row.get(clientUserMessageId)),
          JSON.stringify(state.requestCounts), stderr].join("\n"));
      });
      assert.equal(admitted.clientUserMessageId, clientUserMessageId);
      assert.equal(admitted.threadId, threadId);
      const state = JSON.parse(await readFile(providerState, "utf8"));
      const turn = state.threads.find(thread => thread.id === threadId)?.turns.find(turn => turn.id === admitted.turnId);
      assert.ok(turn?.items.some(item => item.clientId === clientUserMessageId), "the provider received the original command");
    } finally { ledger.close(); }
    for (const kind of ["outbox", "stale"]) {
      assert.equal(existsSync(marker(`finished-${kind}`)), false, `${kind} finished before ACK and provider dispatch`);
    }
    t.diagnostic(JSON.stringify({ retainedTerminals: 180_001, ackMs, admittedMs: performance.now() - startedAt }));
  } finally {
    await writeFile(marker("released"), "");
  }
  await waitFor(() => ["outbox", "stale"].every(kind => existsSync(marker(`finished-${kind}`))),
    "terminal recovery reads released", 5_000);

}



test("terminal projection recovery cannot hold HTTP intake or the admitted turn",
  { timeout: e2eTimeoutMs(25_000) }, t => verifyRuntime(t));

test("terminal journal readback cannot hold the history page or durable message intake",
  { timeout: e2eTimeoutMs(25_000) }, t => verifyRuntime(t, { journalReadback: true }));
