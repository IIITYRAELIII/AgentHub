import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { callDesktopControl } from "../../desktop-control.mjs";
import { cleanupE2eTemporaryRoot, E2eChildProcessOwner, waitFor } from "../../e2e/telegram-harness.mjs";
import { installerScope } from "../../src/application/installer-cutover.mjs";
import { MaintenanceOperationStore } from "../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { externalRuntimeMaintenanceCheckpoint } from "../../src/infrastructure/persistence/runtime-maintenance-checkpoint.mjs";
import { readInstanceLockOwner, SingleInstanceGuard } from "../../src/infrastructure/process/instance-lock.mjs";

const app = path.resolve(import.meta.dirname, "../..");

test("the started Desktop IPC binds maintenance CAS to the ready Hub instance", { timeout: 45_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-checkpoint-"));
  const dataDir = path.join(root, "data");
  const projectRoot = path.join(root, "project");
  const config = path.join(root, "config.json");
  const owner = new E2eChildProcessOwner({ label: "runtime maintenance checkpoint" });
  try {
    await mkdir(projectRoot);
    await writeFile(config, JSON.stringify({
      components: { telegram: false, miniApp: false, androidApp: false, codexContextCleanup: false },
      provider: "codex", projectRoot, dataDir,
      codexExecutable: process.execPath,
      codexExecutableArgs: [path.join(app, "e2e/fake-codex-app-server.mjs"), "--state", path.join(root, "provider.json")],
      codexExecutableAutoUpdate: false, createInitialThreadOnStartup: false,
      codexRolloutContext: { enabled: false }, codexRateLimitPolling: false, claudeRateLimitPolling: false,
      diagnostics: { sentry: { enabled: false, dsn: "" } },
    }));
    const loadBlocker = path.join(root, "hold-event-loop.mjs");
    const hold = path.join(root, "hold");
    const held = path.join(root, "held");
    await writeFile(loadBlocker, `
      import { existsSync, writeFileSync } from "node:fs";
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(hold)})) return;
        clearInterval(timer);
        writeFileSync(${JSON.stringify(held)}, "");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4_000);
      }, 20);
      timer.unref();
    `);
    const env = { ...process.env, AGENT_HUB_CONFIG: config, AGENT_HUB_RUNTIME_ROOT: root,
      AGENT_HUB_RELEASE_ID: "checkpoint-fixture", AGENT_HUB_ISOLATED_ACCEPTANCE: "1",
      AGENT_HUB_LAUNCHER: "", AGENT_HUB_DISABLE_SECRET_ACL: "1",
      USERPROFILE: path.join(root, "home"), APPDATA: path.join(root, "appdata"),
      LOCALAPPDATA: path.join(root, "localappdata"), CODEX_HOME: path.join(root, "codex") };
    delete env.NODE_OPTIONS;
    const child = owner.start(() => spawn(process.execPath, ["--import", pathToFileURL(loadBlocker).href, path.join(app, "agent-hub-main.mjs")], {
      cwd: app, env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
    }));
    let diagnostics = "";
    child.stderr.on("data", bytes => { diagnostics = (diagnostics + bytes).slice(-4000); });
    const control = (action, params = {}) => callDesktopControl(action, params, { runtimeRoot: root, timeoutMs: 1_200 });
    const health = await waitFor(async () => {
      const result = await control("runtime-health");
      return result.ready && result;
    }, "started Desktop IPC reaches Ready", 25_000).catch(error => {
      throw new Error(`${error.message}\n${diagnostics}`, { cause: error });
    });
    const readyOwner = JSON.parse(await readFile(path.join(dataDir, "bot.lock"), "utf8"));
    const { instanceToken, ready, pid } = readyOwner;
    assert.ok(instanceToken);
    assert.equal(ready, true);
    assert.equal(health.process.pid, pid);

    const operationId = "checkpoint-fixture";
    const record = { ...installerScope(dataDir), operationId, status: "running", phase: "installer-waiting",
      metadata: { autonomousInstaller: { runtimeRoot: root, mode: "wait", waitAdmissionProtocol: 2 } } };
    const checkpoints = new MaintenanceOperationStore({ dataDir });
    const create = { action: "create", record, dataDir, operationId, instanceId: instanceToken };
    assert.equal((await control("runtime-maintenance-checkpoint", create)).revision, 1);
    const transition = { action: "transition", dataDir, operationId, revision: 1,
      changes: { status: "succeeded", outcome: "succeeded", phase: "ready" } };
    await assert.rejects(control("runtime-maintenance-checkpoint", { ...transition, instanceId: randomUUID() }),
      /Runtime maintenance checkpoint owner changed/u);
    assert.equal(checkpoints.getReadonly(operationId).revision, 1);
    const directWriteForbidden = () => assert.fail("verified Ready cannot use the offline writer");
    await writeFile(hold, "");
    await waitFor(async () => {
      await readFile(held);
      return true;
    }, "replacement event loop enters the hold", 2_000);
    const started = performance.now();
    // Prove the actual short instance socket request fails during the hold.
    // The original CAS must nevertheless be pending on signed Desktop control.
    const [reply] = await Promise.all([
      externalRuntimeMaintenanceCheckpoint(checkpoints, root, transition, {
        readyOwner, write: directWriteForbidden,
      }).then(result => ({ result }), error => ({ error })),
      assert.rejects(readInstanceLockOwner(dataDir), /Timed out reading Agent Hub instance identity/u)
        .then(() => assert.equal(checkpoints.getReadonly(operationId).revision, 1)),
    ]);
    if (reply.error) throw reply.error;
    const { result } = reply;
    t.diagnostic(`Instance probe expired during hold; signed CAS returned after ${Math.round(performance.now() - started)} ms`);
    assert.ok(result.applied);
    const receipt = checkpoints.getReadonly(operationId);
    assert.deepEqual(receipt, result.operation);
    assert.equal(receipt.phase, "ready");
    assert.equal(receipt.revision, 2);
    await owner.stop();
    const lockFile = path.join(dataDir, "bot.lock");
    await unlink(lockFile).catch(error => { if (error.code !== "ENOENT") throw error; });
    const offline = new SingleInstanceGuard({ dataDir });
    await offline.acquire({ writeRecord: false });
    try {
      await assert.rejects(externalRuntimeMaintenanceCheckpoint(checkpoints, root, transition, {
        readyOwner, write: directWriteForbidden,
      }), /Runtime maintenance checkpoint owner changed/u);
      assert.equal(await readInstanceLockOwner(dataDir), null);
      await writeFile(lockFile, JSON.stringify(readyOwner));
      await assert.rejects(externalRuntimeMaintenanceCheckpoint(checkpoints, root, transition, {
        readyOwner, write: directWriteForbidden,
      }), { code: "HUB_READY_CHECKPOINT_UNCONFIRMED" });
      assert.equal(checkpoints.getReadonly(operationId).revision, 2);
    } finally { await offline.release(); }
  } finally {
    await owner.stop();
    await cleanupE2eTemporaryRoot(root);
  }
});
