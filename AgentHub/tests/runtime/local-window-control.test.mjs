import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { listLocalBranches } from "../../src/runtime/local-window-branches.mjs";
import { LocalWindowControl, observeLocalRuntime } from "../../src/runtime/local-window-control.mjs";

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
  assert.equal((await controller.request({ action: "reconcile", id: original })).operation.phase, "ready");
  assert.equal((await controller.request(request)).operation.phase, "ready");
  assert.deepEqual(effects, ["--local-window-retire", "--local-window-launch", "--local-window-parent"]);
});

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
      return { releaseId: "exact", commit };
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
  assert.equal((await controller.request({ action: "launch-branch", id: original, branch })).operation.phase, "failed");
  assert.equal(state.release, "old");
  assert.deepEqual(effects, []);
  const result = await controller.request({ action: "launch-branch", id: next, branch });
  assert.equal(result.operation.phase, "ready");
  assert.equal(result.operation.commit, commit);
  assert.deepEqual(effects, ["--local-window-retire", "install", "--local-window-launch", "--local-window-parent"]);
});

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
  git("update-ref", "refs/remotes/origin/other", head);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/other");
  await writeFile(path.join(runtimeRoot, "config.json"), JSON.stringify({ projectRoot: repo }));
  const branches = await listLocalBranches(runtimeRoot);
  assert.deepEqual(branches.map(item => [item.ref, item.commit]),
    [["refs/heads/feature", head], ["refs/heads/main", head], ["refs/remotes/origin/other", head]]);
  assert.equal(git("symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal((await readFile(path.join(repo, ".git", "HEAD"), "utf8")).trim(), "ref: refs/heads/main");
});
