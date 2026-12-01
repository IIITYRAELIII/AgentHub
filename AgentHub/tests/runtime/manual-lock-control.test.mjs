import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { runtimeMaintenance } from "../../runtime-maintenance.mjs";
import { createManualLockRoutes } from "../../src/composition/local-window-web/manual-lock-api.mjs";
import { withInterprocessLocks } from "../../src/infrastructure/process/interprocess-lock.mjs";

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

test("the local panel can retire an exact lock in a real browser while Hub IPC is absent", async t => {
  const { chromium } = await import("playwright");
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "ah-panel-lock-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const lockPath = path.join(runtimeRoot, "data", "journal.sqlite.lock");
  await writeStoppedLock(lockPath, "stopped-journal");
  const token = randomUUID();
  let dispatch;
  const server = createServer(async (request, response) => {
    if (request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><meta name="panel-token" content="${token}"><main></main><script src="/manual-locks.js" defer></script>`);
    } else if (!await dispatch(request, response)) response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  dispatch = createManualLockRoutes({ runtimeRoot, origin, token });
  const forbidden = await fetch(origin + "/api/locks", {
    method: "POST", headers: { origin: "http://example.invalid", "x-panel-token": token,
      "content-type": "application/json" }, body: "{}",
  });
  assert.equal(forbidden.status, 403);
  const browser = await chromium.launch(process.platform === "win32" ? { channel: "msedge" } : {});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.on("dialog", dialog => { void dialog.accept(); });
  let lost = false;
  await page.route("**/api/locks", async route => {
    if (route.request().method() === "POST" && !lost) {
      lost = true;
      assert.equal((await route.fetch()).status(), 200);
      await route.abort();
    } else await route.continue();
  });
  await page.goto(origin);
  await page.getByText("Hub control is unavailable. Showing local evidence.").waitFor();
  await page.getByText(/stopped-journal/u).waitFor();
  await page.getByRole("button", { name: "Release stopped lock" }).click();
  await page.getByText(/Outcome unknown/u).waitFor();
  await page.reload();
  await page.getByRole("button", { name: /Check Release stopped lock/u }).click();
  await page.getByText("The original lock was released.").waitFor();
  await page.getByText(/stopped-journal/u).waitFor({ state: "detached" });
});
