import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { listLocalBranches } from "../../src/runtime/local-window-branches.mjs";
import { taskRepositoryKey } from "../../src/domain/task-git-reference.mjs";
import { LocalWindowControl, observeLocalRuntime } from "../../src/runtime/local-window-control.mjs";
import { LocalWindowBranchWait } from "../../src/runtime/local-window-branch-wait.mjs";
import { upgradePanelAfterLocalLaunch } from "../../src/runtime/local-window-panel-upgrade.mjs";
import { claimInstallerWaitCutover, installerAdmissionClosed, installerCutoverOperation, installerCutoverSnapshot, wakeRefusedInstallerWait } from "../../src/application/installer-cutover.mjs";
import { MaintenanceOperationStore } from "../../src/infrastructure/persistence/maintenance-operation-store.mjs";

import { RuntimeStateStore } from "../../src/infrastructure/persistence/runtime-state-store.mjs";
import { RunCoordinator } from "../../src/application/run-coordinator.mjs";
import { DeferredInputStore } from "../../src/application/deferred-input-store.mjs";
import { DeferredInputService } from "../../src/application/deferred-input-service.mjs";
import { captureRuntimeReleaseBinding, readRuntimePointer, writeRuntimePointer } from "../../src/infrastructure/filesystem/runtime-installation-custody.mjs";
import { runtimePointerTransition } from "../../src/infrastructure/filesystem/runtime-release-retention-policy.mjs";

const root = () => mkdtemp(path.join(os.tmpdir(), "local-window-"));
const original = "11111111-1111-4111-8111-111111111111";
const next = "22222222-2222-4222-8222-222222222222";
const instance = "33333333-3333-4333-8333-333333333333";
const commit = "a".repeat(40);

test("an unreachable desktop control endpoint keeps the exact live Hub instance", async (t) => {
  const runtimeRoot = await root();
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  await mkdir(path.join(runtimeRoot, "data"));
  await writeFile(path.join(runtimeRoot, "current.json"), JSON.stringify({ current: "current" }));
  await writeFile(path.join(runtimeRoot, "data", "bot.lock"),
    JSON.stringify({ instanceToken: instance, pid: 42, releaseId: "current", ready: true }));
  const state = await observeLocalRuntime(runtimeRoot, { isAlive: pid => pid === 42,
    control: async () => { throw new Error("hung"); } });
  assert.equal(state.state, "running");
  assert.equal(state.instanceToken, instance);
  assert.equal(state.pid, 42);
});

test("a lost reply reads the original, without retiring or launching again", async (t) => {
  const runtimeRoot = await root();
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const directory = path.join(runtimeRoot, "data", "local-window");
  let state = { state: "running", pid: 42, instanceToken: instance, release: "old", commit };
  const effects = [];
  const controller = new LocalWindowControl({ runtimeRoot, observe: async () => state,
    runHost: async (action, id) => {
      effects.push(action);
      if (action === "--local-window-retire") state = { state: "stopped", release: "old", commit };
      if (action === "--local-window-launch") {
        await writeFile(path.join(directory, id + ".launched"), "666");
        state = { state: "ready", pid: 50, launch: id, release: "old", commit };
        throw new Error("lost reply");
      }
    },
  });
  const request = { action: "restart-now", id: original };
  assert.equal((await controller.request(request)).operation.phase, "unknown");
  assert.equal((await controller.request(request)).operation.phase, "ready");
  assert.equal((await controller.request({ action: "reconcile", id: original })).operation.phase, "ready");
  assert.deepEqual(effects, ["--local-window-retire", "--local-window-launch", "--local-window-parent"]);
});

test("late Ready after same-ID reconciliation upgrades the old panel", { skip: process.platform !== "win32" }, async t => {
  await t.test("legacy panel", t => checkLateReadyPanelUpgrade(t, false));
  await t.test("older browser panel", t => checkLateReadyPanelUpgrade(t, true));
  await t.test("two-group panel", t => checkLateReadyPanelUpgrade(t, true, true));
});

async function checkLateReadyPanelUpgrade(t, modern, twoGroups = false) {
  const runtimeRoot = await root();
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const directory = path.join(runtimeRoot, "data", "local-window");
  const pointer = path.join(runtimeRoot, "current.json");
  const previous = "legacy";
  const release = "local-branch-" + commit + "-1234567890abcdef";
  for (const id of [previous, release]) {
    const body = path.join(runtimeRoot, "releases", id);
    await mkdir(body, { recursive: true });
    const sources = ["src/composition/local-window-web/panel-server.mjs"];
    if (modern || id === release) sources.push("src/composition/local-window-web/browser-entry.mjs");
    if ((modern && id === release) || twoGroups) sources.push("src/domain/local-window-panel-package.mjs");
    if (twoGroups && id === release) sources.push("src/runtime/local-window-branch-wait-observation.mjs");
    const files = [];
    for (const relative of sources) {
      const target = path.join(body, relative);
      const content = Buffer.from("export {};");
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
      files.push({ path: relative, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") });
    }
    await writeFile(path.join(body, "package.json"), '{"name":"agent-hub","version":"2.2.0"}');
    await writeFile(path.join(body, "runtime-manifest.json"),
      JSON.stringify({ releaseId: id, version: "2.2.0", publicationRevision: commit, files }));
  }
  const choose = async id => {
    const installed = await captureRuntimeReleaseBinding(path.join(runtimeRoot, "releases", id), id);
    const { pointer } = runtimePointerTransition({ pointer: await readRuntimePointer(runtimeRoot), installed });
    await writeRuntimePointer(runtimeRoot, { ...pointer, localWindowRelease: previous });
    return installed;
  };
  await choose(previous);
  let state = { state: "stopped", release: previous };
  const hostCalls = [];
  const controller = new LocalWindowControl({ runtimeRoot, observe: async () => state,
    build: async () => ({ releaseId: release, commit }), install: ({ releaseId }) => choose(releaseId),
    runHost: async (action, id) => {
      hostCalls.push(action);
      if (action === "--local-window-launch") {
        await writeFile(path.join(directory, id + ".launched"), "666");
        state = { state: "ready", pid: 50, release, commit, launch: id };
        throw new Error("Lost launch reply");
      }
      assert.equal(action, "--local-window-parent");
    },
  });
  const launch = await controller.request({ action: "launch-branch", id: original,
    branch: { repository: runtimeRoot, ref: "refs/heads/dev", commit } });
  assert.equal(launch.operation.phase, "unknown");
  const expectedBinding = await captureRuntimeReleaseBinding(path.join(runtimeRoot, "releases", release), release);
  assert.deepEqual(launch.operation.installedBinding, expectedBinding);
  const effects = [];
  const upgrade = upgradePanelAfterLocalLaunch({
    runtimeRoot, releaseId: release, operationId: original,
    retire: async request => { effects.push(request.operationId); }, openPanel: async () => { effects.push("open"); },
  });
  await delay(150);
  assert.deepEqual(effects, []);
  assert.equal(JSON.parse(await readFile(pointer, "utf8")).localWindowRelease, previous);
  const reconcile = await controller.request({ action: "reconcile", id: original });
  assert.equal(reconcile.operation.phase, "ready");
  assert.deepEqual(reconcile.operation.installedBinding, expectedBinding);
  const timeout = new AbortController();
  try {
    assert.equal(await Promise.race([upgrade, delay(8_000, false, { signal: timeout.signal })]), true);
  } finally { timeout.abort(); }
  assert.equal(JSON.parse(await readFile(pointer, "utf8")).localWindowRelease, release);
  assert.deepEqual(effects, [original, "open"]);
  assert.deepEqual(hostCalls, ["--local-window-launch", "--local-window-parent"]);
}

for (const interrupted of [false, true]) {
  test(interrupted ? "reconciliation fences an interrupted original before a fresh restart"
    : "a native refusal before launch permits a fresh restart", async (t) => {
    const runtimeRoot = await root();
    t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
    const directory = path.join(runtimeRoot, "data", "local-window");
    const state = { state: "stopped", release: "old", commit };
    const effects = [];
    const controller = new LocalWindowControl({ runtimeRoot, observe: async () => state,
      runHost: async (action, id, release) => {
        effects.push([action, id]);
        if (action === "--local-window-cancel-unstarted" || !interrupted) {
          await writeFile(path.join(directory, id + ".launching"),
            JSON.stringify({ original: id, release, error: "Native refused the original" }), { flag: "wx" });
        }
        if (action === "--local-window-launch") throw new Error("Native helper exited");
      },
    });
    const request = { action: "restart-now", id: original };
    assert.equal((await controller.request(request)).operation.phase, interrupted ? "unknown" : "failed");
    assert.equal((await controller.request({ action: "reconcile", id: original })).operation.phase, "failed");
    assert.equal((await controller.request(request)).operation.phase, "failed");
    await controller.request({ action: "restart-now", id: next });
    assert.deepEqual(effects, [
      ["--local-window-launch", original],
      ...(interrupted ? [["--local-window-cancel-unstarted", original]] : []),
      ["--local-window-launch", next],
    ]);
  });
}

test("a branch build failure preserves the live runtime and allows retry with another exact selection", async (t) => {
  const runtimeRoot = await root();
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const directory = path.join(runtimeRoot, "data", "local-window");
  let state = { state: "running", pid: 42, instanceToken: instance, release: "old", commit: "b".repeat(40) };
  const effects = [];
  const controller = new LocalWindowControl({ runtimeRoot, observe: async () => state,
    build: async (_, __, id) => {
      if (id === original) throw new Error("build failed");
      return { releaseId: "exact", commit, sourceCleanupWarning: "Could not remove the prepared source checkout" };
    },
    install: async ({ releaseId }) => {
      effects.push("install");
      state = { state: "stopped", release: releaseId, commit };
    },
    runHost: async (action, id) => {
      effects.push(action);
      if (action === "--local-window-retire") state = { state: "stopped", release: "old", commit: "b".repeat(40) };
      if (action === "--local-window-launch") {
        await writeFile(path.join(directory, id + ".launched"), "666");
        state = { state: "ready", pid: 50, launch: id, release: "exact", commit };
      }
    },
  });
  const branch = { repository: runtimeRoot, ref: "refs/heads/feature", commit };
  const failed = (await controller.request({ action: "launch-branch", id: original, branch })).operation;
  assert.equal(failed.phase, "failed");
  assert.equal(failed.error, "build failed");
  assert.equal(failed.sourceCleanupWarning, undefined);
  assert.equal(state.release, "old");
  assert.deepEqual(effects, []);
  const result = await controller.request({ action: "launch-branch", id: next, branch });
  assert.equal(result.operation.phase, "ready");
  assert.equal(result.operation.commit, commit);
  assert.equal(result.operation.sourceCleanupWarning, "Could not remove the prepared source checkout");
  const replay = await controller.request({ action: "launch-branch", id: next, branch });
  assert.deepEqual(replay.operation, result.operation);
  assert.deepEqual(effects, ["--local-window-retire", "install", "--local-window-launch", "--local-window-parent"]);
});

for (const [scenario, expectedRefusal] of [
  ["legacy", undefined], ["junction", undefined],
  ["legacy-junction", { stage: "drain", code: "original-not-visible" }],
  ["unknown", { stage: "drain", code: "unknown-turn-activity" }],
  ["foreign", { stage: "scope", code: "different-runtime-storage" }],
  ["changed-instance", { stage: "drain", code: "runtime-instance" }],
]) {
  test(`branch wait records exact admission and reconciliation for ${scenario}`, async t => {
    const workspace = await root();
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const runtimeRoot = path.join(workspace, "physical");
    const launchRoot = scenario === "legacy" ? runtimeRoot : path.join(workspace, "launch");
    const dataDir = path.join(runtimeRoot, "data");
    const launchDataDir = path.join(launchRoot, "data");
    const directory = path.join(dataDir, "local-window");
    await mkdir(dataDir, { recursive: true });
    if (scenario === "foreign") await mkdir(launchDataDir, { recursive: true });
    else if (scenario !== "legacy") await symlink(runtimeRoot, launchRoot, process.platform === "win32" ? "junction" : "dir");
    const store = new MaintenanceOperationStore({ dataDir: launchDataDir });
    store.activeFor({ kind: "restart", streamId: "test", threadId: "test" });
    const originalProcess = { pid: 42, instanceId: "ready-instance", releaseId: "old" };
    let runs = [{ status: "running", activityUnknown: scenario === "unknown" }, { status: "finishing" }];
    let state = { state: "ready", pid: 42, instanceToken: instance, release: "old", commit: "b".repeat(40) };
    const effects = [], observations = [], trace = [];
    let observationsBeforeClaim = 0, claims = 0;
    const observe = () => ({ live: true, ready: true, process: originalProcess,
      installerCutover: installerCutoverSnapshot({ operation: installerCutoverOperation(store, launchDataDir), runs }) });
    const branchWait = new LocalWindowBranchWait({ root: runtimeRoot, dataDir,
      control: async (action, params) => {
        if (action === "installer-wait-wake") return true;
        if (action === "runtime-health") {
          const health = observe();
          if (params.includeInstallerWaitScope && scenario !== "legacy" && scenario !== "legacy-junction") {
            return { ...health, localBranchWaitDataDir: launchDataDir };
          }
          if (scenario === "changed-instance") return { ...health, process: { ...originalProcess, instanceId: "different" } };
          return health;
        }
        if (++claims === 1) runs = [{ status: "running" }];
        const result = await claimInstallerWaitCutover({ store, dataDir: launchDataDir, observe, isStopping: () => false }, params);
        observations.push([result.installerCutover.activeCount, result.installerCutover.admissionClosed]);
        return result;
      },
      sleep: async () => {
        assert.deepEqual(effects, []);
        assert.equal(observe().installerCutover.admissionClosed, false);
        runs = ++observationsBeforeClaim === 1 ? [{ status: "finishing" }] : [];
      },
    });
    const controller = new LocalWindowControl({ runtimeRoot, branchWait, observe: async () => state,
      trace: { recordBestEffort: span => trace.push(span) },
      build: async () => ({ releaseId: "exact", commit }),
      install: async ({ releaseId, beforePointerCommit }) => {
        await beforePointerCommit();
        effects.push("install");
        state = { state: "stopped", release: releaseId, commit };
      },
      runHost: async (action, id) => {
        effects.push(action);
        if (action === "--local-window-retire") {
          assert.equal(observe().installerCutover.admissionClosed, true);
          assert.deepEqual(runs, []);
          state = { state: "stopped", release: "old" };
        } else if (action === "--local-window-launch") {
          await writeFile(path.join(directory, id + ".launched"), "666");
          state = { state: "ready", release: "exact", commit, pid: 50, launch: id };
          if (scenario === "junction") throw new Error("lost reply after native launch");
        }
      },
    });
    const command = { action: "launch-branch-after-turns", id: original,
      branch: { repository: runtimeRoot, ref: "refs/heads/feature", commit } };
    const phases = [];
    const result = await controller.request(command, ({ operation }) => phases.push(operation.phase));
    assert.ok(phases.includes("waiting"));
    assert.equal(result.operation.commit, commit);
    assert.equal(result.operation.phase, expectedRefusal ? "failed" : scenario === "junction" ? "unknown" : "ready", result.operation.error);
    assert.deepEqual(result.operation.waitRefusal, expectedRefusal);
    const replay = await controller.request({ action: "reconcile", id: original });
    assert.equal(replay.operation.phase, expectedRefusal ? "failed" : "ready");
    assert.deepEqual(replay.operation.waitRefusal, expectedRefusal);
    if (expectedRefusal) {
      assert.deepEqual(trace.at(-1).metadata, expectedRefusal);
      assert.equal(trace.at(-1).commandId, original);
    }
    assert.deepEqual(observations, expectedRefusal ? [] : [[1, false], [0, true]]);
    assert.deepEqual(effects, expectedRefusal ? []
      : ["--local-window-retire", "install", "--local-window-launch", "--local-window-parent"]);
    assert.equal(installerCutoverOperation(store, launchDataDir), null);
    const receipt = store.getReadonly(original);
    if (scenario === "foreign") {
      assert.equal(receipt, null);
    } else {
      assert.equal(receipt.phase, expectedRefusal ? "installer-wait-refused" : "local-window-retired");
      assert.equal(receipt.metadata.autonomousInstaller.runtimeRoot, scenario === "legacy-junction" ? runtimeRoot : launchRoot);
      assert.deepEqual(receipt.metadata.autonomousWaitError, expectedRefusal);
      assert.deepEqual(receipt.metadata.autonomousWait?.process, expectedRefusal ? undefined : originalProcess);
    }
  });
}

test("branch selection is grounded in a connected Git checkout and shows exact local and remote OIDs", async (t) => {
  const runtimeRoot = await root();
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const repo = path.join(runtimeRoot, "project");
  await mkdir(repo);
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "base");
  const head = git("rev-parse", "HEAD");
  git("branch", "feature");
  git("branch", "dev");
  git("branch", "HUB-12");
  git("branch", "PreRelease");
  git("branch", "hub-release/candidate");
  git("update-ref", "refs/remotes/origin/main", head);
  git("update-ref", "refs/remotes/origin/other", head);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/other");
  const upstream = path.join(runtimeRoot, "upstream");
  git("clone", "--no-local", repo, upstream);
  const gitAt = (repository, ...args) => execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" }).trim();
  gitAt(upstream, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "remote");
  const remoteHead = gitAt(upstream, "rev-parse", "HEAD");
  git("remote", "add", "origin", "../upstream");
  const key = taskRepositoryKey(repo);
  const slot = path.join(runtimeRoot, "data", "release-repositories", key);
  const releaseRoot = path.join(slot, "repository");
  await mkdir(slot, { recursive: true });
  git("clone", "--no-local", upstream, releaseRoot);
  gitAt(releaseRoot, "branch", "PreRelease");
  const releaseGitCommonDir = path.join(releaseRoot, ".git");
  await writeFile(path.join(releaseGitCommonDir, "agent-hub-release-clone.json"), JSON.stringify({
    kind: "agent-hub-owned-release-clone", schemaVersion: 1, primaryRoot: repo,
    primaryGitCommonDir: path.join(repo, ".git"), releaseRoot, releaseGitCommonDir,
  }));
  const checkpoint = path.join(slot, "checkpoint.json");
  const previous = JSON.stringify({ phase: "prepared", preReleaseHead: head });
  await writeFile(checkpoint, previous);
  await writeFile(path.join(runtimeRoot, "config.json"), JSON.stringify({ projectRoot: repo }));
  const branches = await listLocalBranches(runtimeRoot);
  assert.deepEqual(branches.map(item => [item.ref, item.commit]),
    [["refs/remotes/origin/main", remoteHead], ["refs/heads/main", head], ["refs/heads/dev", head],
      ["refs/heads/HUB-12", head], ["refs/heads/feature", head], ["refs/remotes/origin/other", head]]);
  assert.equal(branches[2].repository, await realpath(repo));
  assert.equal(await readFile(checkpoint, "utf8"), previous);
  assert.equal(gitAt(releaseRoot, "rev-parse", "PreRelease"), remoteHead);
  assert.equal(git("rev-parse", "refs/remotes/origin/main"), head);
  assert.equal(git("symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal((await readFile(path.join(repo, ".git", "HEAD"), "utf8")).trim(), "ref: refs/heads/main");
});

for (const nativeStatus of ["refused", "unknown"]) {
  test(`branch wait reconciles an interrupted retirement in the first request: ${nativeStatus}`, async t => {
    const runtimeRoot = await root();
    const dataDir = path.join(runtimeRoot, "data");
    await mkdir(dataDir);
    const store = new MaintenanceOperationStore({ dataDir });
    const runtimeStore = new RuntimeStateStore({ dataDir });
    t.after(async () => { await runtimeStore.close(); await rm(runtimeRoot, { recursive: true, force: true }); });
    await runtimeStore.load();
    const state = { state: "ready", pid: 42, instanceToken: instance, release: "old", commit: "b".repeat(40) };
    const process = { pid: state.pid, instanceId: "old-ready", releaseId: state.release };
    const operation = () => installerCutoverOperation(store, dataDir);
    const observe = () => ({ live: true, ready: true, process, installerCutover: installerCutoverSnapshot({ operation: operation(), runs: [] }) });
    const target = { provider: "codex", threadId: "thread", streamId: "stream" };
    const queued = new DeferredInputStore();
    const intake = new DeferredInputService({ store: queued, removeFiles: async () => {}, notify: async () => {},
      persist: async () => assert.fail("Queue admission must use the durable point-write owner"),
      persistIntake: (item, destination, receipt) => runtimeStore.saveDeferredIntake({ item, destination, receipt }),
    });
    const delivered = [];
    const coordinator = new RunCoordinator({
      taskRuns: { forTask: () => null }, providers: { call: async () => {} },
      externalActivity: async () => ({ state: "inactive" }), repositoryConflict: async () => null,
      isRuntimeStopping: () => installerAdmissionClosed(operation()),
      beginRun: async (_input, options) => ({ ...target, ...options, id: "run", status: "running" }),
      deferInput: (...args) => intake.defer(...args),
      rollbackAdmission: async () => {},
      launchTurn: async (run, input) => delivered.push([run.clientUserMessageId, input, state.pid]),
    });
    const command = { input: "queued input", target, clientUserMessageId: "original-message", messageFingerprint: "original-payload" };
    let dispatch;
    const branchWait = new LocalWindowBranchWait({ root: runtimeRoot, dataDir,
      control: async (action, params) => {
        if (action === "runtime-health") return observe();
        if (action === "installer-wait-cutover") {
          return claimInstallerWaitCutover({ store, dataDir, observe, isStopping: () => false }, params);
        }
        assert.equal(action, "installer-wait-wake");
        return wakeRefusedInstallerWait({ store, dataDir, wake: () => {
          assert.equal(dispatch, undefined);
          const [item] = queued.values();
          dispatch = coordinator.startDeferred(item).then(() => queued.delete(item.id));
        } }, params.operationId);
      },
    });
    const nativeCalls = [];
    const controller = new LocalWindowControl({ runtimeRoot, branchWait, observe: async () => state,
      build: async () => ({ releaseId: "exact", commit }),
      install: async () => assert.fail("Cannot install without a successful retirement"),
      runHost: async (...args) => {
        nativeCalls.push(args);
        if (args[0] === "--local-window-retire") {
          assert.equal(observe().installerCutover.admissionClosed, true);
          const receipt = await coordinator.acceptClientInput(command);
          assert.equal(receipt.reason, "runtime-restart");
          assert.equal((await runtimeStore.load()).value.queuedInputs[0].clientUserMessageId, command.clientUserMessageId);
          throw new Error("Desktop control request timed out before native intent");
        }
        assert.deepEqual(args, ["--local-window-retirement-status", original, "old"]);
        throw Object.assign(new Error("Native status"), { code: nativeStatus === "refused" ? 2 : 1 });
      },
    });
    const result = await controller.request({ action: "launch-branch-after-turns", id: original,
      branch: { repository: runtimeRoot, ref: "refs/heads/feature", commit } });
    const refused = nativeStatus === "refused";
    assert.equal(result.operation.id, original);
    assert.equal(result.operation.phase, refused ? "failed" : "unknown");
    assert.equal(result.state, "ready");
    assert.equal(result.pid, state.pid);
    assert.equal(observe().installerCutover.admissionClosed, !refused);
    assert.equal(store.getReadonly(original).phase, refused ? "installer-wait-refused" : "installer-stopping");
    assert.equal((await controller.readOriginal(original)).phase, result.operation.phase);
    assert.equal((await controller.status()).operation.phase, result.operation.phase);
    assert.equal(nativeCalls.length, 2);
    await dispatch;
    assert.deepEqual(delivered, refused ? [[command.clientUserMessageId, command.input, state.pid]] : []);
    assert.equal(queued.size, refused ? 0 : 1);
    assert.equal((await controller.request({ action: "reconcile", id: original })).operation.phase, result.operation.phase);
    assert.equal(nativeCalls.length, refused ? 2 : 3);
    assert.equal(delivered.length, refused ? 1 : 0);
  });
}

test("Stop retries the original retirement receipt without launching or installing", async (t) => {
  const runtimeRoot = await root();
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const id = "46ece8b2-0fc7-49be-95a5-21bbb781da2f";
  const commit = "b".repeat(40), token = "47656b37-d2d5-47bc-be13-d0ce308f4e3e";
  let state = { state: "running", release: "current", commit, pid: 87, instanceToken: token };
  const commands = [];
  const control = new LocalWindowControl({ runtimeRoot, observe: async () => state,
    runHost: async (...args) => {
      commands.push(args);
      if (args[0] === "--local-window-retire") {
        await writeFile(path.join(runtimeRoot, "data", "local-window", id + ".retire"), "{}");
        throw new Error("Interrupted after recording the intent");
      }
      if (args[0] === "--local-window-retirement-status") {
        if (args[3] !== "resume") throw new Error("Verified original is still live");
        state = { state: "stopped", release: "current", commit };
      }
    },
    install: () => assert.fail("Stop must not install"),
  });
  assert.equal((await control.request({ action: "stop-now", id })).operation.phase, "unknown");
  assert.equal((await control.request({ action: "reconcile", id })).operation.phase, "unknown");
  assert.equal(state.state, "running");
  assert.equal((await control.request({ action: "stop-now", id })).operation.phase, "stopped");
  assert.equal((await control.request({ action: "stop-now", id })).state, "stopped");
  assert.deepEqual(commands, [
    ["--local-window-retire", id, "current", "87", token],
    ["--local-window-retirement-status", id, "current"],
    ["--local-window-retirement-status", id, "current", "resume"],
  ]);
});

test("a fresh command can reconcile a superseded original only through native custody", async (t) => {
  const runtimeRoot = await root();
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const id = "002e9d72-50a2-425a-9723-cedb6eae2990", next = "01849c2b-8743-46f6-8c29-64cc0b5ffd11";
  const original = { id, action: "launch-branch", phase: "unknown", release: "original", commit: "a".repeat(40) };
  const directory = path.join(runtimeRoot, "data", "local-window");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "current.json"), JSON.stringify(original));
  await writeFile(path.join(directory, id + ".json"), JSON.stringify(original));
  await writeFile(path.join(directory, id + ".launched"), "73");
  const token = "47656b37-d2d5-47bc-be13-d0ce308f4e3e";
  let state = { state: "ready", release: "new", commit: "b".repeat(40), pid: 87, instanceToken: token };
  let confirmed = false;
  const commands = [];
  const control = new LocalWindowControl({ runtimeRoot, observe: async () => state,
    runHost: async (...args) => {
      commands.push(args);
      if (args[0] === "--local-window-superseded" && !confirmed) throw new Error("Old Job still live");
      if (args[0] === "--local-window-retire") state = { state: "stopped", release: "new", commit: state.commit };
    },
  });
  await assert.rejects(control.request({ action: "stop-now", id: next }), /предыдущей/u);
  assert.deepEqual(JSON.parse(await readFile(path.join(directory, id + ".json"))), original);
  confirmed = true;
  assert.equal((await control.request({ action: "stop-now", id: next })).operation.phase, "stopped");
  assert.equal(JSON.parse(await readFile(path.join(directory, id + ".json"))).phase, "superseded");
  assert.deepEqual(commands, [
    ["--local-window-superseded", id, "original", "87", token],
    ["--local-window-superseded", id, "original", "87", token],
    ["--local-window-retire", next, "new", "87", token],
  ]);
});

test("replacing a still-running original joins its native retirement before launching again", async (t) => {
  const runtimeRoot = await root();
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const id = "002e9d72-50a2-425a-9723-cedb6eae2990", next = "01849c2b-8743-46f6-8c29-64cc0b5ffd11";
  const commit = "b".repeat(40), token = "47656b37-d2d5-47bc-be13-d0ce308f4e3e";
  const original = { id, action: "launch-branch", phase: "unknown", release: "current", commit };
  const directory = path.join(runtimeRoot, "data", "local-window");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "current.json"), JSON.stringify(original));
  await writeFile(path.join(directory, id + ".json"), JSON.stringify(original));
  await writeFile(path.join(directory, id + ".launched"), "73");
  let state = { state: "running", release: "current", commit, pid: 87, instanceToken: token, launch: id };
  const commands = [];
  const control = new LocalWindowControl({ runtimeRoot, observe: async () => state,
    runHost: async (action, operation) => {
      commands.push(action);
      if (action === "--local-window-retire-launch") {
        assert.equal(operation, id);
        state = { state: "stopped", release: "current", commit };
      }
      if (action === "--local-window-launch") {
        assert.equal(operation, next);
        assert.equal(JSON.parse(await readFile(path.join(directory, id + ".json"))).phase, "interrupted");
        await writeFile(path.join(directory, next + ".launched"), "83");
        state = { state: "ready", release: "current", commit, pid: 90, instanceToken: token, launch: next };
      }
    },
  });
  assert.equal((await control.request({ action: "restart-now", id: next })).operation.phase, "ready");
  assert.deepEqual(commands, ["--local-window-retire-launch", "--local-window-launch", "--local-window-parent"]);
});
