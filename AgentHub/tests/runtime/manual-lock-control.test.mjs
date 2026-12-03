import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { runtimeMaintenance } from "../../runtime-maintenance.mjs";
import { TaskCommandService } from "../../src/application/task-command-service.mjs";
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

test("the local panel entry can retire an exact lock in a real browser while Hub IPC is absent", { timeout: 30_000 }, async t => {
  const { chromium } = await import("playwright");
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "ah-panel-lock-"));
  const lockPath = path.join(runtimeRoot, "data", "journal.sqlite.lock");
  await writeStoppedLock(lockPath, "stopped-journal");
  const origin = await startPanel(t, runtimeRoot);
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const unauthenticated = await fetch(origin + "/api/locks");
  assert.equal(unauthenticated.status, 403);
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
  let lost = false;
  await page.route("**/api/locks", async route => {
    if (route.request().method() === "POST" && !lost) {
      lost = true;
      assert.equal((await route.fetch()).status(), 200);
      await route.abort();
    } else await route.continue();
  });
  await page.getByText("Управление Hub недоступно. Показаны локальные данные.").waitFor();
  await page.getByText(/stopped-journal/u).waitFor();
  await page.getByRole("button", { name: "Освободить блокировку" }).click();
  await page.getByRole("button", { name: "Подтвердить" }).click();
  await page.getByText(/Результат неизвестен/u).waitFor();
  await page.reload();
  await page.getByRole("button", { name: /Проверить результат · Освободить блокировку/u }).click();
  await page.getByText("Исходная блокировка снята.").waitFor();
  await page.getByText(/stopped-journal/u).waitFor({ state: "detached" });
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
  await page.getByRole("button", { name: "Refresh Locks" }).click();
  const row = page.getByRole("listitem").filter({ hasText: guardId });
  await row.getByText(guardPath, { exact: false }).waitFor();
  await row.getByRole("button", { name: "Recover Git guard" }).click();
  await page.getByText(`Git guard ${guardId} released. Git result unknown.`).waitFor();
  await row.waitFor({ state: "detached" });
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
  const stoppedLock = path.join(data, "journal.sqlite.lock");
  await writeStoppedLock(stoppedLock, "embedded-journal");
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
  const page = await browser.newPage();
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
  await frame.getByText(/embedded-journal/u).waitFor();
  await frame.getByRole("button", { name: "Освободить блокировку" }).click();
  await frame.getByRole("button", { name: "Отмена" }).click();
  await frame.getByRole("button", { name: "Освободить блокировку" }).click();
  await frame.getByRole("button", { name: "Подтвердить" }).click();
  await frame.getByText("Исходная блокировка снята.").waitFor();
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
