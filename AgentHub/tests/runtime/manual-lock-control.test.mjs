import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { runtimeMaintenance } from "../../runtime-maintenance.mjs";
import { TaskCommandService } from "../../src/application/task-command-service.mjs";
import { manualLockInventory } from "../../src/application/manual-lock-inventory.mjs";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { taskRepositoryKey } from "../../src/domain/task-git-reference.mjs";
import { createManualLockRoutes } from "../../src/composition/local-window-web/manual-lock-api.mjs";
import { DesktopControlServer } from "../../src/infrastructure/process/desktop-control.mjs";
import { withInterprocessLocks } from "../../src/infrastructure/process/interprocess-lock.mjs";
import { NAMED_WINDOWS_TASK_JOB } from "../../src/infrastructure/process/windows-task-process-owner.mjs";
import { createDesktopApplicationRouter } from "../../src/interfaces/desktop/desktop-application-router.mjs";
import { createRuntimeHealth } from "../../src/application/runtime-health.mjs";
import { LOCAL_WINDOW_ORIGIN } from "../../src/infrastructure/network/loopback-web-access.mjs";
import { MiniAppServer } from "../../src/interfaces/web/mini-app-server.mjs";

const execute = promisify(execFile);
const longPanelError = "Состояние ходов или допуск к остановке не подтверждены. ".repeat(9).trim();

test("manual lock inventory keeps exact actions with and without the new journal index", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ah-lock-read-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const databaseFile = path.join(root, "journal.sqlite");
  const catalog = new WorkspaceCatalogStore({ databaseFile });
  const taskBoard = new TaskBoardStore({ databaseFile });
  await catalog.load();
  taskBoard.list();
  const workspace = catalog.createWorkspace({ name: "Lock fixture" });
  const stream = catalog.createStream({ workspaceId: workspace.id, name: "Lock reader" });
  const db = new DatabaseSync(databaseFile);
  try {
    const addTask = db.prepare(`INSERT INTO hub_board_tasks(id,raw_text,created_at_ms,updated_at_ms,board_order,
      workflow_status,blocked_by_json,start_request_id,start_destination_stream_id,start_effect_state)
      VALUES(?,'fixture',1,1,?,?,?,?,?,'prepared')`);
    addTask.run("first", 1, "blocked", JSON.stringify({ taskId: "source", resultCommit: "commit" }), "start-exact", "absent");
    addTask.run("second", 2, "blocked", null, "foreign-start", "absent");
    const addOperation = db.prepare(`INSERT INTO hub_mcp_operations(request_id,workspace_id,stream_id,provider,
      provider_thread_id,tool_name,arguments_hash,status,receipt_state,created_at_ms,task_execution_json,
      interstream_content_hash,result_json) VALUES(?,?,?,'codex','fixture-thread',?,'exact-hash',?,?,?,?,?,?)`);
    const put = (id, tool, state, taskId, cancellation = null, interstreamHash = "") =>
      addOperation.run(id, workspace.id, stream.id, tool,
        ["failed", "succeeded"].includes(state) ? state : "pending", state, 1,
        taskId ? JSON.stringify({ taskId, arguments: { status: "testing" }, cancellation }) : null,
        interstreamHash, JSON.stringify({ unused: "fixture".repeat(512) }));
    put("start-exact", "hub_task_start", "succeeded", null);
    put("foreign-start", "hub_task_start", "succeeded", null, null, "foreign");
    put("task-integrate", "hub_task_status_update", "unknown", "first");
    put("cancel-original", "hub_task_claim", "failed", "first", {
      phase: "requested", cancellationRequestId: "cancel-exact",
    });
    put("stopped", "hub_task_claim", "failed", "first", { phase: "stopped" });
    put("unbound", "hub_task_claim", "reconciling", null);
    put("unrelated", "hub_stream_message_send", "pending", null);
    const inventory = () => manualLockInventory({ taskBoard, catalog }).locks;
    const indexed = inventory();
    assert.deepEqual(indexed.map(row => row.requestId ?? row.kind), [
      "cancel-original", "task-integrate", "unbound", "task-dependency", "start-exact", "foreign-start",
    ]);
    assert.deepEqual(indexed.map(row => row.canCancel ?? row.actions), [
      true, true, false, ["cancel-dependency-wait"], ["cancel-start"], [],
    ]);
    assert.equal(indexed[0].cancellationRequestId, "cancel-exact");
    assert.equal(indexed[1].targetStatus, "testing");
    assert.equal(indexed[1].argumentsHash, "exact-hash");
    db.exec("DROP INDEX hub_mcp_lock_inventory_idx");
    assert.deepEqual(inventory(), indexed);
  } finally { db.close(); taskBoard.close(); catalog.close(); }
});

async function assertPanelLayout(surface, wide) {
  const [management, branch] = await surface.locator("main > section").all();
  const [left, right] = await Promise.all([management.boundingBox(), branch.boundingBox()]);
  assert.ok(Math.abs(left.width - right.width) < 1, JSON.stringify({ left, right }));
  if (wide) {
    assert.ok(left.x + left.width <= right.x && left.y === right.y, JSON.stringify({ left, right }));
    assert.ok(Math.abs(left.height - right.height) < 1, JSON.stringify({ left, right }));
  } else {
    assert.ok(left.x === right.x && left.y + left.height <= right.y, JSON.stringify({ left, right }));
  }
  const horizontal = await surface.locator("body").evaluate(body => ({
    width: body.clientWidth, scroll: body.scrollWidth,
    controlsFit: [...body.querySelectorAll("button:not([hidden])")].every(button => {
      const box = button.getBoundingClientRect();
      return box.left >= 0 && box.right <= body.clientWidth;
    }),
  }));
  assert.equal(horizontal.scroll, horizontal.width);
  assert.equal(horizontal.controlsFit, true);
}

async function compactFrameHeight(frame) {
  const deadline = Date.now() + 6_000;
  let actual;
  do {
    actual = await frame.locator("body").evaluate(body => ({
      viewport: window.innerHeight, content: Math.ceil(body.getBoundingClientRect().height),
    }));
    if (actual.content > 0 && actual.content === actual.viewport) return actual.viewport;
    await delay(50);
  } while (Date.now() < deadline);
  assert.equal(actual.viewport, actual.content, "embedded viewport must fit the panel body");
}

async function writeStoppedLock(lockPath, operationId) {
  const { stdout } = await execute(process.execPath, ["-p", "process.pid"], { windowsHide: true });
  const token = randomUUID();
  const ownerFile = `owner-${createHash("sha256").update(token).digest("hex")}.json`;
  await mkdir(lockPath, { recursive: true });
  await writeFile(path.join(lockPath, ownerFile), JSON.stringify({
    token, pid: Number(stdout.trim()), operationId, createdAt: Date.now(),
  }));
  return token;
}

test("offline runtime maintenance retires one exact stopped owner and reads back the same action after reopen", async t => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "ah-unlock-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const locks = path.join(runtimeRoot, "data", "locks");
  await mkdir(locks, { recursive: true });
  const target = path.join(locks, "task-lifecycle-original");
  const lockPath = `${target}.lock`;
  const token = await writeStoppedLock(lockPath, "original-claim");
  const inspect = async () => (await runtimeMaintenance("manual-locks", { runtimeRoot })).locks.find(row => row.lockPath === lockPath);
  const row = await inspect();
  assert.equal(row.status, "recoverable");
  assert.deepEqual(row.actions, ["retire"]);
  assert.equal(row.owner.operationId, "original-claim");
  assert.ok(!JSON.stringify(row).includes(token));
  const request = { runtimeRoot, requestId: randomUUID(), resourceId: row.resourceId, selection: row.selection };
  assert.equal((await runtimeMaintenance("manual-lock-retire", request)).disposition, "original-retired");
  assert.equal(await inspect(), undefined);
  await withInterprocessLocks([target], async lease => {
    const readback = await runtimeMaintenance("manual-lock-retire", request);
    assert.equal(readback.disposition, "original-retired");
    assert.equal(readback.lock.status, "held");
    assert.notEqual(readback.lock.selection, request.selection);
    await assert.rejects(runtimeMaintenance("manual-lock-retire", {
      ...request, selection: readback.lock.selection,
    }), /fingerprint conflict/u);
    await lease.assertOwned();
  });
});

async function startPanel(t, runtimeRoot) {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address();
  await new Promise(resolve => reservation.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const entry = fileURLToPath(new URL("../../src/composition/local-window-web/panel-server.mjs", import.meta.url));
  const panel = spawn(process.execPath, [entry, String(port)], {
    env: { ...process.env, AGENT_HUB_RUNTIME_ROOT: runtimeRoot },
    stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
  });
  let diagnostic = "";
  panel.stderr.on("data", bytes => { diagnostic += bytes; });
  panel.on("error", error => { diagnostic += error.message; });
  const panelClosed = new Promise(resolve => panel.once("close", resolve));
  t.after(async () => {
    panel.kill();
    await panelClosed;
  });
  const deadline = Date.now() + 8_000;
  let ready = false;
  while (!ready && Date.now() < deadline && panel.exitCode === null && panel.signalCode === null) {
    ready = await fetch(origin, { signal: AbortSignal.timeout(500) }).then(response => response.ok, () => false);
    if (!ready) await delay(50);
  }
  assert.ok(ready, diagnostic || "The local panel did not start");
  return origin;
}

test("the local lock API retires an exact lock and reads back a lost reply while Hub IPC is absent", { timeout: 30_000 }, async t => {
  const { chromium } = await import("playwright");
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "ah-panel-lock-"));
  const lockPath = path.join(runtimeRoot, "data", "journal.sqlite.lock");
  await writeStoppedLock(lockPath, "stopped-journal");
  const origin = await startPanel(t, runtimeRoot);
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const unauthenticated = await fetch(origin + "/api/locks");
  assert.equal(unauthenticated.status, 403);
  assert.equal((await fetch(origin + "/manual-locks.js")).status, 404);
  const browser = await chromium.launch(process.platform === "win32" ? { channel: "msedge" } : {});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(origin);
  const token = await page.locator('meta[name="panel-token"]').getAttribute("content");
  assert.ok(token);
  const forbidden = await fetch(origin + "/api/locks", {
    method: "POST", headers: { origin: "http://example.invalid", "x-panel-token": token,
      "content-type": "application/json" }, body: "{}",
  });
  assert.equal(forbidden.status, 403);
  const inventory = async () => {
    const response = await fetch(origin + "/api/locks", { headers: { "x-panel-token": token } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const observed = await inventory();
  assert.equal(observed.desktopStatus, "unknown");
  const original = observed.locks.find(row => row.owner?.operationId === "stopped-journal");
  assert.ok(original?.actions.includes("retire"));
  const command = { action: "retire", original, requestId: randomUUID() };
  const submit = () => page.evaluate(async command => {
    try {
      const response = await fetch("/api/locks", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Panel-Token": document.querySelector('meta[name="panel-token"]').content,
        },
        body: JSON.stringify(command),
      });
      return { status: response.status, result: await response.json() };
    } catch { return null; }
  }, command);
  let lost = false;
  await page.route("**/api/locks", async route => {
    if (route.request().method() === "POST" && !lost) {
      lost = true;
      assert.equal((await route.fetch()).status(), 200);
      await route.abort();
    } else await route.continue();
  });
  assert.equal(await submit(), null);
  await page.reload();
  const readback = await submit();
  assert.equal(readback.status, 200);
  assert.equal(readback.result.disposition, "original-retired");
  assert.equal((await inventory()).locks.some(row => row.owner?.operationId === "stopped-journal"), false);

  if (process.platform !== "win32") return;
  const repositoryRoot = path.join(runtimeRoot, "repository");
  await mkdir(repositoryRoot);
  await execute("git", ["init", "-q"], { cwd: repositoryRoot, windowsHide: true });
  const key = taskRepositoryKey(repositoryRoot);
  const guardId = randomUUID();
  const guardOwner = "repository-native-" + key;
  const data = path.join(runtimeRoot, "data");
  const guardDir = path.join(data, "task-process-tree-guards", guardOwner);
  const receiptDir = path.join(data, "task-process-tree-recoveries", guardOwner);
  await Promise.all([mkdir(guardDir, { recursive: true }), mkdir(receiptDir, { recursive: true })]);
  const guardPath = path.join(guardDir, key + ".json");
  const recordId = createHash("sha256").update("native-" + guardId).digest("hex");
  await writeFile(path.join(receiptDir, recordId + ".json.started"), JSON.stringify({ version: 1, guardId }));
  await writeFile(guardPath, JSON.stringify({
    version: 2, taskId: guardOwner, guardId, repositoryRoot, operationId: null, operationTaskId: null,
    jobProtocol: NAMED_WINDOWS_TASK_JOB,
  }));
  const guard = (await inventory()).locks.find(row => row.guardId === guardId);
  assert.ok(guard?.actions.includes("recover-git-guard"));
  assert.equal(guard.lockPath, guardPath);
  const recovery = await page.request.post(origin + "/api/locks", {
    headers: { origin, "x-panel-token": token },
    data: { action: "recover-git-guard", original: guard, requestId: randomUUID() },
  });
  assert.equal(recovery.status(), 200);
  const result = await recovery.json();
  assert.equal(result.guardId, guardId);
  assert.equal(result.state, "git-guard-released");
  assert.equal(result.retirement, "windows-owned-job-retired-without-result");
  assert.equal((await inventory()).locks.some(row => row.guardId === guardId), false);
});

test("the two control groups fit a narrow panel and keep commands and feedback in their group", { timeout: 35_000 }, async t => {
  const { chromium } = await import("playwright");
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "ah-panel-controls-"));
  const origin = await startPanel(t, runtimeRoot);
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const browser = await chromium.launch(process.platform === "win32" ? { channel: "msedge" } : {});
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, colorScheme: "dark" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const dev = { repository: runtimeRoot, ref: "refs/heads/dev", commit: "b".repeat(40) };
  const commands = [];
  let branchReads = 0;
  let lockReads = 0;
  let status = { state: "ready", release: `local-branch-${"a".repeat(40)}-9c24f45a7ea9e466`, commit: "a".repeat(40) };
  await page.route("**/api/locks", route => { lockReads++; return route.abort(); });
  await page.route("**/api/status", route => route.fulfill({ json: status }));
  await page.route("**/api/branches", route => {
    branchReads++;
    return route.fulfill({ json: { branches: [dev] } });
  });
  await page.route("**/api/command", route => {
    const command = route.request().postDataJSON();
    commands.push(command);
    if (command.action === "launch-branch-after-turns") {
      status = { ...status, active: { ...command, phase: "waiting", activeCount: 2 } };
    } else {
      const state = command.action === "stop-now" ? "stopped" : "ready";
      const operation = { ...(command.action === "reconcile" ? status.operation : command), phase: state };
      status = { ...status, state, active: null, operation };
    }
    return route.fulfill({ status: 202, json: { id: command.id } });
  });
  await page.goto(origin);
  const management = page.getByRole("region", { name: "Управление Agent Hub" });
  const branch = page.getByRole("region", { name: "Запуск ветки" });
  assert.equal(await page.title(), "Управление Agent Hub");
  assert.equal(await page.locator("main > *").count(), 2);
  await management.getByText("Hub готов", { exact: true }).waitFor();
  await management.getByText(status.release, { exact: true }).waitFor();
  await management.getByText(status.commit, { exact: true }).waitFor();
  const picker = branch.getByRole("combobox", { name: "Ветка" });
  await picker.selectOption({ label: "dev" });
  await assertPanelLayout(page, true);
  const evidenceDir = process.env.AGENT_HUB_UI_EVIDENCE_DIR;
  if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, "panel-wide.png") });
  status = { ...status, operation: { id: randomUUID(), action: "launch-branch-after-turns", phase: "failed", error: longPanelError } };
  await branch.getByRole("alert").getByText(longPanelError, { exact: true }).waitFor();
  await assertPanelLayout(page, true);
  if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, "panel-wide-error.png") });

  await page.setViewportSize({ width: 320, height: 830 });
  await assertPanelLayout(page, false);
  if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, "panel-narrow-error.png"), fullPage: true });
  status = { ...status, operation: null };
  await branch.getByRole("alert").getByText(longPanelError, { exact: true }).waitFor({ state: "hidden" });
  await assertPanelLayout(page, false);
  assert.equal(await page.getByRole("button").count(), 5);
  if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, "panel-narrow.png"), fullPage: true });

  await branch.getByRole("button", { name: "Обновить список веток" }).click();
  await page.waitForFunction(() => !document.querySelector("#branch").disabled);
  assert.equal(branchReads, 2);
  assert.equal(await picker.locator("option:checked").textContent(), "dev");
  await branch.getByRole("button", { name: "Запустить ветку", exact: true }).click();
  await branch.getByText("Запуск ветки · Hub готов", { exact: true }).waitFor();
  await branch.getByRole("button", { name: "Запустить ветку после ходов" }).click();
  await branch.getByText("Запуск ветки после ходов · Ждём завершения ходов (2)", { exact: true }).waitFor();
  assert.equal(await management.getByRole("button", { name: "Завершить Hub" }).isDisabled(), true);
  status = { ...status, operation: { ...status.active, phase: "unknown" }, active: null };
  await branch.getByRole("button", { name: "Проверить результат" }).click();
  await branch.getByText("Запуск ветки после ходов · Hub готов", { exact: true }).waitFor();
  await management.getByRole("button", { name: "Перезапустить сейчас" }).click();
  await management.getByText("Перезапуск · Hub готов", { exact: true }).waitFor();
  await management.getByRole("button", { name: "Завершить Hub" }).click();
  await management.getByText("Остановка Hub · Hub остановлен", { exact: true }).waitFor();
  assert.deepEqual(commands.map(({ action }) => action),
    ["launch-branch", "launch-branch-after-turns", "reconcile", "restart-now", "stop-now"]);
  assert.deepEqual(commands.slice(0, 2).map(({ branch }) => branch), [dev, dev]);
  assert.equal(commands[2].id, commands[1].id);
  assert.ok(commands.slice(2).every(command => command.branch === undefined));
  assert.equal(lockReads, 0);
  assert.deepEqual(errors, []);
});

test("a rejected runtime command cannot move another command's progress or reconciliation", { timeout: 30_000 }, async t => {
  const { chromium } = await import("playwright");
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "ah-panel-two-owners-"));
  const origin = await startPanel(t, runtimeRoot);
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const browser = await chromium.launch(process.platform === "win32" ? { channel: "msedge" } : {});
  t.after(() => browser.close());
  const page = await browser.newPage();
  const ready = { state: "ready", release: "runtime", commit: "a".repeat(40) };
  const original = { id: randomUUID(), action: "launch-branch-after-turns", phase: "unknown" };
  const commands = [];
  let status = ready;
  await page.route("**/api/status", route => route.fulfill({ json: status }));
  await page.route("**/api/branches", route => route.fulfill({ json: { branches: [] } }));
  await page.route("**/api/command", route => {
    const command = route.request().postDataJSON();
    commands.push(command);
    if (command.action === "restart-now") {
      status = { ...ready, operation: original };
      return route.fulfill({ status: 409, json: { error: "Another command is in progress." } });
    }
    status = { ...ready, operation: { ...original, phase: "ready" } };
    return route.fulfill({ status: 202, json: { id: command.id } });
  });
  await page.goto(origin);
  const management = page.getByRole("region", { name: "Управление Agent Hub" });
  const branch = page.getByRole("region", { name: "Запуск ветки" });
  await management.getByRole("button", { name: "Перезапустить сейчас" }).click();
  await management.getByRole("alert").getByText("Another command is in progress.", { exact: true }).waitFor();
  await branch.getByText("Запуск ветки после ходов · Ждём результата", { exact: true }).waitFor();
  await branch.getByRole("button", { name: "Проверить результат" }).click();
  await branch.getByText("Запуск ветки после ходов · Hub готов", { exact: true }).waitFor();
  assert.equal(commands.length, 2);
  assert.notEqual(commands[0].id, original.id);
  assert.deepEqual(commands[1], { action: "reconcile", id: original.id });
});

test("the panel server binds a branch command refusal after HTTP acceptance to that command", { timeout: 30_000 }, async t => {
  const { chromium } = await import("playwright");
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "ah-panel-branch-refusal-"));
  const directory = path.join(runtimeRoot, "data", "local-window");
  await mkdir(directory, { recursive: true });
  const original = { id: randomUUID(), action: "restart-now", phase: "ready" };
  await writeFile(path.join(directory, "current.json"), JSON.stringify(original));
  const origin = await startPanel(t, runtimeRoot);
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const browser = await chromium.launch(process.platform === "win32" ? { channel: "msedge" } : {});
  t.after(() => browser.close());
  const page = await browser.newPage();
  const commit = "b".repeat(40);
  await page.route(origin + "/api/status", route => route.fulfill({
    json: { state: "ready", release: "runtime", commit, operation: original },
  }), { times: 1 });
  await page.route(origin + "/api/branches", route => route.fulfill({
    json: { branches: [{ repository: runtimeRoot, ref: "refs/heads/dev", commit }] },
  }));
  await page.goto(origin);
  const management = page.getByRole("region", { name: "Управление Agent Hub" });
  const branch = page.getByRole("region", { name: "Запуск ветки" });
  await branch.getByRole("combobox").selectOption({ label: "dev" });
  const replyPromise = page.waitForResponse(origin + "/api/command");
  await branch.getByRole("button", { name: "Запустить ветку", exact: true }).click();
  const reply = await replyPromise;
  assert.equal(reply.status(), 202);
  const message = "Точный экземпляр Hub не подтверждён";
  await branch.getByRole("alert").getByText(message, { exact: true }).waitFor();
  await management.getByText("Перезапуск · Hub готов", { exact: true }).waitFor();
  assert.equal(await management.getByText(message, { exact: true }).count(), 0);
  const after = await (await fetch(origin + "/api/status")).json();
  assert.deepEqual(after.operation, original);
  const { id } = reply.request().postDataJSON();
  assert.notEqual(id, original.id);
  assert.deepEqual(after.commandError, { id, action: "launch-branch", message });
  await page.reload();
  await branch.getByRole("alert").getByText(message, { exact: true }).waitFor();
  await management.getByText("Перезапуск · Hub готов", { exact: true }).waitFor();
});

test("a stale branch reconciliation refusal follows the addressed receipt across reload", { timeout: 30_000 }, async t => {
  const { chromium } = await import("playwright");
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "ah-panel-stale-reconcile-"));
  const directory = path.join(runtimeRoot, "data", "local-window");
  await mkdir(directory, { recursive: true });
  const branchOperation = { id: randomUUID(), action: "launch-branch-after-turns", phase: "unknown" };
  const newer = { id: randomUUID(), action: "restart-now", phase: "ready" };
  const originalFile = path.join(directory, branchOperation.id + ".json");
  const currentFile = path.join(directory, "current.json");
  const originalBytes = JSON.stringify(branchOperation);
  const currentBytes = JSON.stringify(newer);
  await writeFile(originalFile, originalBytes);
  await writeFile(currentFile, currentBytes);
  const origin = await startPanel(t, runtimeRoot);
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const browser = await chromium.launch(process.platform === "win32" ? { channel: "msedge" } : {});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route(origin + "/api/status", route => route.fulfill({
    json: { state: "ready", release: "runtime", commit: "a".repeat(40), operation: branchOperation },
  }), { times: 1 });
  await page.route(origin + "/api/branches", route => route.fulfill({ json: { branches: [] } }));
  await page.goto(origin);
  const management = page.getByRole("region", { name: "Управление Agent Hub" });
  const branch = page.getByRole("region", { name: "Запуск ветки" });
  const replyPromise = page.waitForResponse(origin + "/api/command");
  await branch.getByRole("button", { name: "Проверить результат" }).click();
  const reply = await replyPromise;
  assert.equal(reply.status(), 202);
  assert.deepEqual(reply.request().postDataJSON(), { action: "reconcile", id: branchOperation.id });
  const message = "The original command changed or already finished.";
  await branch.getByRole("alert").getByText(message, { exact: true }).waitFor();
  const status = await (await fetch(origin + "/api/status")).json();
  assert.deepEqual(status.operation, newer);
  assert.deepEqual(status.commandError, {
    id: branchOperation.id, action: "reconcile", originalAction: branchOperation.action, message,
  });
  await page.reload();
  await branch.getByRole("alert").getByText(message, { exact: true }).waitFor();
  await management.getByText("Перезапуск · Hub готов", { exact: true }).waitFor();
  assert.equal(await management.getByText(message, { exact: true }).count(), 0);
  assert.equal(await readFile(originalFile, "utf8"), originalBytes);
  assert.equal(await readFile(currentFile, "utf8"), currentBytes);
});

test("the independent browser entry opens the panel while stopped and the Hub plus its embedded panel when Ready", { timeout: 40_000 }, async t => {
  const { chromium } = await import("playwright");
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "ah-browser-entry-"));
  let browser, hub, pipe;
  t.after(async () => {
    await browser?.close();
    await pipe?.close();
    await hub?.close();
  });
  const data = path.join(runtimeRoot, "data");
  const releaseId = "isolated";
  const secret = randomUUID().replaceAll("-", "") + "browser-entry";
  const lock = path.join(data, "bot.lock");
  await mkdir(data);
  await writeFile(path.join(runtimeRoot, "current.json"), JSON.stringify({ current: releaseId }));
  await writeFile(path.join(runtimeRoot, "local-web.secret"), secret);
  const origin = await startPanel(t, runtimeRoot);
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  browser = await chromium.launch(process.platform === "win32" ? { channel: "msedge" } : {});
  const entry = origin + "/hub";
  const probe = await fetch(entry, { method: "HEAD" });
  assert.equal(probe.status, 204);
  assert.equal(probe.headers.get("x-agent-hub-panel"), "1");
  assert.equal((await fetch(origin + "/embed?proof=off")).status, 403);
  const cold = await browser.newPage();
  await cold.goto(entry);
  assert.equal(cold.url(), origin + "/");
  assert.equal(await cold.title(), "Управление Agent Hub");
  await cold.getByText("Hub остановлен", { exact: true }).waitFor();
  await cold.getByRole("region", { name: "Запуск ветки" }).waitFor();
  assert.equal(await cold.locator("main > *").count(), 2);
  await assert.rejects(readFile(lock), { code: "ENOENT" });
  await cold.close();

  const health = createRuntimeHealth();
  health.begin();
  health.complete();
  let embedRequests = 0;
  hub = new MiniAppServer({ port: 0, health, localAccessSecret: secret,
    journalDatabaseFile: path.join(data, "browser-test.sqlite"),
    openLocalWindow: async () => { embedRequests += 1; } });
  const { url } = await hub.start();
  await writeFile(path.join(runtimeRoot, "config.json"), JSON.stringify({ miniApp: { port: Number(new URL(url).port) } }));
  pipe = new DesktopControlServer({ runtimeRoot, protectSecret: async () => {}, handler: async request => {
    assert.equal(request.action, "runtime-health");
    return { ready: true, live: true, process: { pid: process.pid, releaseId } };
  } });
  await pipe.start();
  const running = JSON.stringify({ ready: true, pid: process.pid, releaseId, instanceToken: randomUUID() });
  await writeFile(lock, running);
  const page = await browser.newPage({ viewport: { width: 1800, height: 900 } });
  await page.route(LOCAL_WINDOW_ORIGIN + "/**", async route => {
    const original = new URL(route.request().url());
    const headers = { ...route.request().headers() };
    if (headers.origin === LOCAL_WINDOW_ORIGIN) headers.origin = origin;
    await route.fulfill({ response: await route.fetch({ url: origin + original.pathname + original.search, headers }) });
  });
  await page.goto(entry);
  assert.equal(new URL(page.url()).origin, new URL(url).origin);
  assert.equal(embedRequests, 0);
  await page.locator('[data-view-button="server"]').click();
  await page.evaluate(() => window.AgentHub.setServerStatus({
    process: { status: "running" }, autostart: { supported: true },
    configuration: [{ key: "logMaxFiles", value: 10, type: "number" }],
  }));
  await page.getByText("Запускать Agent Hub и панель управления при входе в Windows", { exact: true }).waitFor();
  const section = page.locator("[data-local-window-action]");
  assert.equal(await section.evaluate(element => element.open), false);
  assert.equal(await section.locator("iframe").getAttribute("src"), null);
  await page.route("**/api/local-window/embed", route => route.fulfill({ status: 503 }), { times: 1 });
  await section.locator("summary").click();
  await section.getByText(/Не удалось встроить панель/u).waitFor();
  assert.equal(await section.getByRole("link", { name: "Открыть панель отдельно" }).getAttribute("href"),
    LOCAL_WINDOW_ORIGIN + "/open");
  await section.locator("summary").click();
  await section.getByText("Управление Agent Hub", { exact: true }).click();
  const frame = section.frameLocator("iframe");
  await frame.getByRole("heading", { name: "Управление Agent Hub" }).waitFor();
  await frame.getByRole("region", { name: "Запуск ветки" }).waitFor();
  assert.equal(await frame.locator("main > *").count(), 2);
  await frame.getByRole("button", { name: "Запустить ветку после ходов" }).waitFor();
  const lastOperation = path.join(data, "local-window", "current.json");
  await mkdir(path.dirname(lastOperation), { recursive: true });
  const evidenceDir = process.env.AGENT_HUB_UI_EVIDENCE_DIR;
  for (const { width, name, wide } of [{ width: 1800, name: "wide", wide: true }, { width: 390, name: "narrow", wide: false }]) {
    await page.setViewportSize({ width, height: 900 });
    const cleanHeight = await compactFrameHeight(frame);
    await assertPanelLayout(frame, wide);
    const alert = frame.getByRole("alert").getByText(longPanelError, { exact: true });
    await writeFile(lastOperation, JSON.stringify({
      id: randomUUID(), action: "launch-branch-after-turns", phase: "failed", error: longPanelError,
    }));
    await alert.waitFor();
    const errorHeight = await compactFrameHeight(frame);
    assert.ok(errorHeight > cleanHeight, JSON.stringify({ name, cleanHeight, errorHeight }));
    await assertPanelLayout(frame, wide);
    assert.equal(await frame.getByRole("button").count(), 5);
    if (evidenceDir) await section.screenshot({ path: path.join(evidenceDir, `embed-${name}-error.png`) });
    await unlink(lastOperation);
    await alert.waitFor({ state: "hidden" });
    assert.equal(await compactFrameHeight(frame), cleanHeight);
    if (evidenceDir) await section.screenshot({ path: path.join(evidenceDir, `embed-${name}.png`) });
    console.log("embedded panel %s: %d → %d → %d px", name, cleanHeight, errorHeight, cleanHeight);
  }
  const height = await section.locator("iframe").evaluate((element, origin) => {
    const event = { data: { type: "agent-hub-panel-height", height: 1 } };
    window.dispatchEvent(new MessageEvent("message", { ...event, origin, source: window }));
    window.dispatchEvent(new MessageEvent("message", { ...event, origin: location.origin, source: element.contentWindow }));
    return element.style.height;
  }, LOCAL_WINDOW_ORIGIN);
  assert.notEqual(height, "1px");
  await section.locator("summary").click();
  await section.locator("summary").click();
  await frame.getByRole("heading", { name: "Управление Agent Hub" }).waitFor();
  assert.equal(embedRequests, 1);
  assert.equal(page.context().pages().length, 1);
  assert.equal(await readFile(lock, "utf8"), running);
  await page.close();
  await hub.close();
  const unresponsive = await fetch(entry, { redirect: "manual" });
  assert.equal(unresponsive.headers.get("location"), "/");
});

test("manual stop keeps Desktop custody on failed local persistence and survives lost HTTP after ACK", { timeout: 15_000 }, async () => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "ah-panel-stop-"));
  const data = path.join(runtimeRoot, "data");
  await mkdir(data);
  const resultFile = path.join(data, "local-window", "lock-action-receipts.json");
  const run = { id: randomUUID(), provider: "codex", threadId: randomUUID(), turnId: randomUUID(), projectRoot: runtimeRoot };
  const stopResult = { accepted: true, stopRequested: true };
  let calls = 0;
  const service = new TaskCommandService({
    resolveTarget: async params => params,
    runForTask: () => run,
    providerCancel: async current => {
      assert.equal(current.turnId, run.turnId);
      if (++calls === 1) await mkdir(resultFile);
      return stopResult;
    },
  });
  const router = createDesktopApplicationRouter({
    handlers: new Proxy({}, { get: () => () => null }),
    commands: { settingTarget: () => null, dispatch: (type, payload) => {
      assert.equal(type, "run.cancel");
      return service.cancel(payload);
    } },
    receiptFile: path.join(data, "control-receipts.json"),
  });
  const acknowledged = Promise.withResolvers();
  const acknowledgements = [];
  const pipe = new DesktopControlServer({
    runtimeRoot,
    protectSecret: async () => {},
    handler: router.handleDesktopControl,
    onResultDelivered: async ({ id }) => {
      const retired = await router.forgetDesktopControl(id);
      acknowledgements.push({ id, retired });
      acknowledged.resolve();
      return retired;
    },
  });
  const command = { action: "cancel-run", original: run, requestId: randomUUID() };
  const token = randomUUID();
  let dispatch;
  let loseReply = false;
  const server = createServer(async (request, response) => {
    if (loseReply) {
      loseReply = false;
      response.end = () => {
        request.socket.destroy();
        return response;
      };
    }
    await dispatch(request, response);
  });
  try {
    await pipe.start();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    const open = () => createManualLockRoutes({ runtimeRoot, origin, token });
    const submit = (body = command) => fetch(origin + "/api/locks", {
      method: "POST",
      headers: { origin, "x-panel-token": token, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    dispatch = open();
    assert.equal((await submit()).status, 503);
    assert.equal(calls, 1);
    assert.deepEqual(acknowledgements, []);
    await rmdir(resultFile);
    loseReply = true;
    await assert.rejects(submit(), TypeError);
    await Promise.race([
      acknowledged.promise,
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("Desktop did not acknowledge the original result")), 5_000).unref();
      }),
    ]);
    assert.deepEqual(acknowledgements, [{ id: command.requestId, retired: true }]);
    dispatch = open();
    const replies = await Promise.all([submit(), submit()]);
    for (const response of replies) {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), stopResult);
    }
    const changed = await submit({ ...command, original: { ...run, turnId: randomUUID() } });
    assert.equal(changed.status, 503);
    assert.match((await changed.json()).error, /fingerprint conflict/u);
    assert.equal(calls, 1);
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await pipe.close();
    await rm(runtimeRoot, { recursive: true, force: true });
  }
});
