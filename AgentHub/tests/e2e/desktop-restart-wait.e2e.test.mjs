import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";

import { callDesktopControl } from "../../desktop-control.mjs";
import { CHAT_ID, cleanupE2eTemporaryRoot, E2eChildProcessOwner, FakeTelegramApi, stopPid, USER_ID, waitFor } from "../../e2e/telegram-harness.mjs";
import { defaultRuntimeRoot } from "../../src/infrastructure/filesystem/runtime-layout.mjs";
import { MaintenanceOperationStore } from "../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { launchBrowser, openFixture, snapshot } from "../public/composer-production.fixture.mjs";

const app = path.resolve(import.meta.dirname, "../..");
const execute = promisify(execFile);

for (const closeFault of [null, "live-provider", "open-stdio"]) {
test(closeFault ? `signed Desktop keeps the failed close, queue and writer fence (${closeFault})`
  : "the Configuration button and safe-restart script wait for one durable final and one Ready",
{ timeout: 90_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-desktop-restart-"));
  const environment = { ...process.env, LOCALAPPDATA: path.join(root, "local"), XDG_STATE_HOME: path.join(root, "state"),
    USERPROFILE: path.join(root, "home"), APPDATA: path.join(root, "appdata"), CODEX_HOME: path.join(root, "codex"),
    AGENT_HUB_ISOLATED_ACCEPTANCE: "1", AGENT_HUB_RELEASE_ID: "desktop-wait-fixture",
    AGENT_HUB_LAUNCHER: "", AGENT_HUB_DISABLE_SECRET_ACL: "1" };
  delete environment.NODE_OPTIONS;
  delete environment.AGENT_HUB_RESTART_OPERATION_ID;
  const preloads = [process.env.AGENT_HUB_TEST_DEPENDENCY_PRELOAD,
    closeFault && path.join(app, "tests/fixtures/restart-close-unjoined.cjs")].filter(Boolean);
  if (closeFault) environment.AGENT_HUB_TEST_RESTART_CLOSE_FAULT = closeFault;
  if (preloads.length) {
    environment.NODE_OPTIONS = preloads.map(file => `--require="${file.replaceAll("\\", "/")}"`).join(" ");
  }
  const runtimeRoot = defaultRuntimeRoot({ environment });
  const dataDir = path.join(runtimeRoot, "data");
  const projectRoot = path.join(runtimeRoot, "project");
  const fixtures = path.join(runtimeRoot, "fixtures");
  const stateFile = path.join(fixtures, "provider.json");
  const releaseTurn = path.join(fixtures, "finish-turn");
  const lockFile = path.join(dataDir, "bot.lock");
  const threadId = "10000000-0000-4000-8000-000000000001";
  const rollout = path.join(fixtures, `rollout-2026-01-01T00-00-00-${threadId}.jsonl`);
  environment.AGENT_HUB_RUNTIME_ROOT = runtimeRoot;
  environment.AGENT_HUB_CONFIG = path.join(runtimeRoot, "config.json");
  const owner = new E2eChildProcessOwner({ label: "Desktop restart wait fixture" });
  const telegram = new FakeTelegramApi();
  const operations = new MaintenanceOperationStore({ dataDir });
  const control = (action, params = {}) => callDesktopControl(action, params, { runtimeRoot, timeoutMs: 1_500 });
  const json = file => readFile(file, "utf8").then(JSON.parse);
  let browser;
  let child;
  let stderr = "";
  try {
    await Promise.all([projectRoot, fixtures, dataDir].map(directory => mkdir(directory, { recursive: true })));
    await telegram.start();
    const updatedAt = new Date();
    await writeFile(rollout, JSON.stringify({ timestamp: updatedAt.toISOString(), type: "session_meta",
      payload: { id: threadId, cwd: projectRoot, timestamp: updatedAt.toISOString(), originator: "codex" } }) + "\n");
    await writeFile(stateFile, JSON.stringify({ nextThread: 2, nextTurn: 1, nextMessage: 1, requestCounts: {}, threads: [{
      id: threadId, cwd: projectRoot, name: "Desktop restart fixture", preview: "", path: rollout,
      managedRolloutPath: rollout, turns: [], updatedAt: Math.floor(updatedAt.getTime() / 1000),
      model: "gpt-5.6-sol", reasoningEffort: "high", archived: false,
    }] }));
    await writeFile(path.join(dataDir, "state.json"), JSON.stringify({
      activeProjectRoot: projectRoot, activeProvider: "codex", threadIds: { codex: threadId, claude: null },
    }));
    await writeFile(environment.AGENT_HUB_CONFIG, JSON.stringify({
      components: { telegram: true, miniApp: false, androidApp: false, codexContextCleanup: false },
      telegramBotToken: "123:test-token", telegramApiBaseUrl: telegram.baseUrl,
      allowedUserIds: [USER_ID], allowedChatIds: [CHAT_ID], privateChatsOnly: true,
      provider: "codex", projectRoot, dataDir, codexExecutable: process.execPath,
      codexExecutableArgs: [path.join(app, "e2e/fake-codex-app-server.mjs"),
        "--state", stateFile, "--require-isolated-acceptance", "--whole-release-file", releaseTurn],
      codexExecutableAutoUpdate: false, createInitialThreadOnStartup: false,
      codexRolloutContext: { enabled: false }, codexRateLimitPolling: false, claudeRateLimitPolling: false,
      diagnostics: { sentry: { enabled: false, dsn: "" } },
    }));
    child = owner.start(() => spawn(process.execPath, [path.join(app, "agent-hub-main.mjs")], {
      cwd: app, env: environment, windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
    }));
    child.stderr.on("data", bytes => { stderr = (stderr + bytes).slice(-6000); });
    await Promise.race([
      waitFor(async () => (await control("runtime-health")).ready, "original Ready", 15_000),
      new Promise((_, reject) => child.once("exit", code => reject(new Error(`Hub exited during startup (${code})`)))),
    ]);
    const original = await json(lockFile);
    const selected = (await control("snapshot")).selected;
    assert.equal(selected.threadId, threadId);
    const input = "[whole-update-wait] Desktop restart";
    assert.equal((await control("send-message", { provider: "codex", threadId, streamId: selected.streamId, text: input,
      clientUserMessageId: "desktop-restart-held-turn" })).accepted, true);
    const turn = await waitFor(async () => (await json(stateFile)).threads.find(thread => thread.id === threadId)
      ?.turns.find(turn => turn.prompt === input && turn.status === "inProgress"), "provider holds the original turn", 15_000);

    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await openFixture(page, { surface: "browser", localWeb: true });
    let acknowledgement;
    let restartCalls = 0;
    let restartParams;
    let restartCommandId;
    await page.route("**/api/control", async route => {
      const { action, params, commandId } = route.request().postDataJSON();
      if (action !== "restart-server") return route.fallback();
      restartCalls += 1;
      restartParams = params;
      restartCommandId = commandId;
      try {
        acknowledgement = await callDesktopControl(action, params, { runtimeRoot, commandId });
        if (closeFault) return route.abort("connectionreset");
        const { restartPending, restartWaiting, restartBlockingCount } = await control("snapshot");
        const waiting = { ...snapshot(), restartPending, restartWaiting, restartBlockingCount };
        await route.fulfill({ json: { ok: true, id: commandId, result: { ...acknowledgement, snapshot: waiting } } });
      } catch (error) {
        await route.fulfill({ status: 400, json: { ok: false, id: commandId, error: error.message } });
      }
    });
    await page.locator('[data-view-button="server"]').click();
    const restartButton = page.getByRole("button", { name: "Перезапустить", exact: true });
    if (closeFault) {
      await restartButton.click();
      await waitFor(() => acknowledgement, "Desktop accepted before browser lost the reply");
    } else {
      const [response] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith("/api/control")
          && response.request().postDataJSON().action === "restart-server"),
        restartButton.click(),
      ]);
      assert.ok(response.ok(), await response.text());
    }
    assert.equal(acknowledgement.waiting, true, acknowledgement.message);
    assert.equal(restartCalls, 1);
    assert.deepEqual(Object.keys(restartParams).filter(key => !["clientTraceId", "clientTiming"].includes(key)), []);
    const waitingText = "Перезапуск запрошен. Hub дождётся завершения активных ходов.";
    if (!closeFault) await page.waitForFunction(text => window.__toastHistory.includes(text), waitingText);
    const operationId = acknowledgement.operationId;
    assert.equal(operations.getReadonly(operationId).phase, "waiting-for-work");
    const waitingSnapshot = await control("snapshot");
    assert.equal(waitingSnapshot.restartPending, true);
    assert.equal(waitingSnapshot.restartBlockingCount, 1);
    const { stdout } = await execute(process.execPath, [path.join(app, "request-safe-restart.mjs")],
      { cwd: app, env: environment, windowsHide: true, timeout: 15_000 });
    assert.match(stdout, /дождётся завершения активных ходов/u);
    assert.equal((await json(lockFile)).pid, original.pid);
    assert.equal(operations.getReadonly(operationId).phase, "waiting-for-work");
    assert.equal((await json(stateFile)).requestCounts["turn/interrupt"] ?? 0, 0);

    await writeFile(releaseTurn, "");
    if (closeFault) {
      await waitFor(async () => operations.getReadonly(operationId)?.phase === "cutover",
        "exact original enters cutover");
      const queued = { provider: "codex", threadId, streamId: selected.streamId,
        text: "queued during failed close", clientUserMessageId: "restart-close-queued" };
      await control("send-message", queued);
      const failure = await waitFor(async () => {
        const operation = operations.getReadonly(operationId);
        return operation?.status === "failed" ? operation : null;
      }, "exact terminal close failure");
      assert.equal(failure.metadata.restartCloseFailure, true);
      assert.match(failure.metadata.error, /Codex App Server timed out/u);
      await waitFor(async () => (await json(lockFile)).ready === false, "old Ready evidence withdrawn");
      const lock = await json(lockFile);
      assert.equal(lock.pid, original.pid);
      assert.equal(lock.instanceToken, original.instanceToken);
      assert.equal((await control("runtime-health")).ready, false);
      assert.equal(child.exitCode, null);
      const retry = await callDesktopControl("restart-server", restartParams, { runtimeRoot, commandId: restartCommandId });
      assert.equal(retry.operationId, operationId);
      const fresh = await control("restart-server");
      assert.equal(fresh.operationId, operationId);
      assert.equal(fresh.accepted, false);
      const failedSnapshot = await control("snapshot");
      assert.equal(failedSnapshot.restartPending, false);
      assert.equal(failedSnapshot.restartFailure.operationId, operationId);
      assert.equal(failedSnapshot.restartFailure.requiresRecovery, true);
      assert.equal(failedSnapshot.deferredInputs.filter(item => item.clientUserMessageId === queued.clientUserMessageId).length, 1);
      assert.equal((await json(stateFile)).threads[0].turns.filter(turn => turn.prompt === queued.text).length, 0);
      await page.route("**/api/snapshot?*", route => route.fulfill({ json: {
        ...snapshot(), version: "failed-close", restartPending: failedSnapshot.restartPending,
        restartFailure: failedSnapshot.restartFailure,
      } }));
      await page.reload();
      await page.locator('[data-restart-banner]').filter({ hasText: "Для восстановления" }).waitFor();
      assert.equal(operations.getReadonly(operationId).revision, failure.revision);
      const stages = await waitFor(() => {
        const traces = new DatabaseSync(path.join(dataDir, "command-traces.sqlite"), { readOnly: true });
        try {
          const rows = traces.prepare(`SELECT stage, outcome, round(monotonic_duration_ms) AS ms
            FROM command_trace_spans WHERE command_id = ? ORDER BY sequence`).all(operationId);
          return rows.some(row => row.stage === "restart-settle-unjoined-close" && row.outcome === "succeeded") && rows;
        } finally { traces.close(); }
      }, "persisted restart trace under the original operationId");
      const recorded = (stage, outcome) => stages.some(row => row.stage === `restart-${stage}` && row.outcome === outcome);
      assert.equal(recorded("close", "failed"), true);
      assert.equal(recorded("codex-process-tree-stop", "succeeded"), true);
      assert.equal(recorded("codex-process-exit", "succeeded"), closeFault === "open-stdio");
      assert.equal(recorded("codex-stdio-close", "started"), closeFault === "open-stdio");
      assert.equal(recorded("codex-stdio-close", "succeeded"), false);
      assert.equal(recorded("release-lock", "started"), false);
      t.diagnostic(JSON.stringify({ operationId, stages: stages.filter(row => row.stage.startsWith("restart-")) }));
      return;
    }
    const replacement = await waitFor(async () => {
      const lock = await json(lockFile);
      return lock.ready && lock.pid !== original.pid && lock;
    }, "replacement Ready after releasing the same turn", 35_000);
    assert.equal(replacement.restartOperationId, operationId);
    assert.equal(replacement.releaseId, original.releaseId);
    assert.notEqual(replacement.instanceToken, original.instanceToken);
    await waitFor(() => child.exitCode !== null, "original Hub exits");
    assert.equal(child.exitCode, 0, stderr);
    assert.equal((await control("runtime-health")).process.pid, replacement.pid);
    const receipt = operations.getReadonly(operationId);
    assert.equal(receipt.status, "succeeded");
    assert.equal(receipt.phase, "completed");
    assert.equal(receipt.metadata.oldPid, original.pid);
    const database = new DatabaseSync(path.join(dataDir, "runtime.sqlite"), { readOnly: true });
    try { assert.equal(database.prepare("SELECT count(*) AS total FROM maintenance_operations WHERE kind='restart'").get().total, 1); }
    finally { database.close(); }
    const journal = new DatabaseSync(path.join(dataDir, "journal.sqlite"), { readOnly: true });
    try {
      const rows = journal.prepare("SELECT record_json FROM journal_records WHERE provider='codex' AND thread_id=? AND turn_id=?").all(threadId, turn.id);
      assert.equal(rows.length, 1);
      assert.match(rows[0].record_json, /owned work completed/u);
    } finally { journal.close(); }
    assert.equal((await json(stateFile)).requestCounts["turn/interrupt"] ?? 0, 0);
    t.diagnostic("One original maintenance receipt and a new Ready instance followed the durable provider final in the isolated runtime.");
  } catch (error) {
    throw new Error(`${error.message}\n${stderr}`, { cause: error });
  } finally {
    await browser?.close();
    await owner.stop();
    const lock = await json(lockFile).catch(() => null);
    if (lock?.pid && lock.pid !== child?.pid && lock.restartOperationId) await stopPid(lock.pid);
    await telegram.stop();
    await cleanupE2eTemporaryRoot(root);
  }
});
}
