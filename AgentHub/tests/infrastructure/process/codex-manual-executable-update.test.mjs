import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { codexBundleDigest } from "../../../src/infrastructure/process/codex-executable-bundle.mjs";
import { CodexExecutableUpdateService } from "../../../src/infrastructure/process/codex-executable-update-service.mjs";
import { CodexAppServerLifecycle } from "../../../src/providers/codex/codex-app-server-lifecycle.mjs";

async function fixture(t) {
  const data = await mkdtemp(path.join(os.tmpdir(), "hub-codex-manual-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const root = path.join(data, "fake-official");
  const publisher = "CN=OpenAI, O=OpenAI";
  const hash = bytes => createHash("sha256").update(bytes).digest("hex").toUpperCase();
  async function vendor(version) {
    const directory = path.join(root, version);
    await mkdir(path.join(directory, "bin"), { recursive: true });
    const file = path.join(directory, "bin", "codex.exe");
    const bytes = `Codex ${version}`;
    await writeFile(file, bytes);
    const files = [{ name: "bin/codex.exe", sha256: hash(bytes) }];
    return { source: "standalone", version, path: file, sha256: hash(bytes), publisher, bundle: {
      schemaVersion: 1, root: directory, installRoot: root, codeModeHost: false, files, digest: codexBundleDigest(files, false),
    } };
  }
  let found = [await vendor("0.170.1")];
  let probes = 0;
  let refuse = false;
  const stateFile = path.join(data, "state.json");
  const options = {
    stateFile, platform: "win32", manualUpdates: true,
    discover: async () => ({ candidates: found }),
    acquireCustody: async () => ({ assertAlive() {}, async release() {} }),
    verifyRecorded: async (candidate, { backupDirectory, retainCustody }) => {
      assert.equal(hash(await readFile(candidate.path)), candidate.sha256);
      if (retainCustody) retainCustody({ assertAlive() {}, async release() {} });
      const full = path.dirname(path.dirname(candidate.path));
      const installRoot = candidate.path.startsWith(backupDirectory) ? path.dirname(full) : root;
      return { ...candidate, bundle: { ...candidate.bundle, root: full, installRoot } };
    },
    runCanary: async () => { probes += 1; return { ok: !refuse, evidence: { safeToolCount: 1 } }; },
  };
  return { data, stateFile, options, current: found[0], find: async version => { found = [await vendor(version)]; },
    canaryCount: () => probes, refuseCanary: value => { refuse = value; } };
}

test("manual Codex keeps two exact bundles, reads old state and selects a backup only on explicit activation", async t => {
  const { data, stateFile, options, current, find, canaryCount, refuseCanary } = await fixture(t);
  const updater = new CodexExecutableUpdateService(options);
  assert.equal(await updater.selectForStart(), current.path);
  await updater.markStartupSuccess();
  for (const version of ["0.170.2", "0.170.3", "0.170.4"]) {
    const selection = await updater.prepareManualCandidate({
      release: { version }, signal: new AbortController().signal, provision: () => find(version),
    });
    // Staging alone does not change the recorded startup selection.
    const reopen = new CodexExecutableUpdateService(options);
    assert.notEqual(await reopen.selectForStart(), selection.candidate.path);
    await reopen.releaseUnboundSelection();
    assert.equal(await updater.selectForStart(selection.candidate), selection.candidate.path);
    await updater.markStartupSuccess(selection.current);
  }
  const durable = await readFile(stateFile, "utf8");
  assert.deepEqual(JSON.parse(durable).backups.map(entry => entry.version), ["0.170.3", "0.170.2"]);
  assert.equal((await readdir(path.join(data, "codex-executable-backups"))).length, 2);
  assert.equal(canaryCount(), 4);
  refuseCanary(true);
  await assert.rejects(updater.prepareManualCandidate({
    release: { version: "0.170.5" }, signal: new AbortController().signal, provision: () => find("0.170.5"),
  }), /canary/u);
  assert.equal(await readFile(stateFile, "utf8"), durable);
  refuseCanary(false);

  const restarted = new CodexExecutableUpdateService(options);
  assert.equal((await restarted.manualStatus()).previousVersion, "0.170.3");
  const restore = await restarted.prepareManualCandidate({
    previous: true, signal: new AbortController().signal, provision: () => assert.fail("Restore used network"),
  });
  assert.equal(restore.candidate.version, "0.170.3");
  await restarted.selectForStart(restore.candidate);
  await restarted.markStartupSuccess(restore.current);
  assert.equal((await restarted.manualStatus()).activeVersion, "0.170.3");
});

for (const phase of ["preflight", "initialize", "receipt flush", "receipt rename",
  "rollback selection rename", "rollback completion rename", "candidate receipt only"]) {
  test(`manual Codex preserves last-known-good when activation fails at ${phase}`, async t => {
    const { data, stateFile, options, current, find } = await fixture(t);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const controller = new AbortController();
    let stopping = false;
    let denyRename = false;
    const failsAtRename = phase.includes("rename") || phase === "candidate receipt only";
    const attemptedWrites = [];
    const version = "0.170.2";
    let next;
    const updater = new CodexExecutableUpdateService({
      ...options, logger: { warn() {} },
      ...(failsAtRename && {
        renameImpl: async (temporary, canonical) => {
          if (denyRename) {
            const receipt = JSON.parse(await readFile(temporary, "utf8"));
            const candidatePublication = receipt.status === "ready" && receipt.active.version === version;
            const allowed = phase === "rollback selection rename" && receipt.status === "startup-failed-rollback-pending"
              || phase === "rollback completion rename" && !candidatePublication && receipt.status !== "rolled-back"
              || phase === "candidate receipt only" && !candidatePublication;
            attemptedWrites.push([receipt.status, receipt.selected.path, allowed]);
            if (!allowed) throw Object.assign(new Error("fixture denied the receipt rename"), { code: "EPERM" });
          }
          return rename(temporary, canonical);
        },
      }),
      async writeFileImpl(file, contents, settings) {
        await writeFile(file, contents, settings);
        if (phase === "receipt flush" && JSON.parse(contents).lastKnownGood?.version === version) {
          entered.resolve();
          await release.promise;
        }
      },
    });
    const spawned = [], stopped = [];
    const runtime = new CodexAppServerLifecycle({
      resolveExecutable: candidate => updater.selectForStart(candidate),
      verifyExecutableForLaunch: command => updater.verifySelectedForLaunch(command),
      executableArgs: [], projectRoot: () => data, attachSelectedThread: async () => {},
      async unavailableMcpOverrides() {
        if (phase === "preflight" && onCandidate()) {
          entered.resolve();
          await release.promise;
        }
        return { args: [], disabled: [] };
      },
      spawnProcess(command) {
        const child = new EventEmitter();
        child.pid = 100 + spawned.length;
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => stopped.push(child.pid);
        spawned.push(command);
        queueMicrotask(() => child.emit("spawn"));
        return child;
      },
      stopProcessTree: async pid => { stopped.push(pid); await updater.releaseUnboundSelection(); },
      activeRuns: () => [], isStopping: () => stopping, providerSelected: () => false,
      onStartupSuccess: ({ checkCommit } = {}) => updater.markStartupSuccess(onCandidate() ? next.current : null, { checkCommit }),
      onStartupFailure: error => updater.markStartupFailure(error, onCandidate() ? next.current : null),
      logger: { error() {} }, rpcTimeoutMs: 1_000,
    });
    const onCandidate = () => next && updater.diagnostics().selected?.path === next.candidate.path;
    runtime.transport.initialize = async () => {
      if (onCandidate() && (phase === "initialize" || failsAtRename)) {
        entered.resolve();
        await release.promise;
      }
      return { newlyInitialized: false };
    };
    t.after(async () => { stopping = true; await runtime.stop(); await updater.releaseUnboundSelection(); });
    await runtime.start();
    await runtime.initialize();
    next = await updater.prepareManualCandidate({ release: { version }, signal: controller.signal, provision: () => find(version) });
    const apply = runtime.applyPreparedUpdate({ candidate: next.candidate, signal: controller.signal });
    await entered.promise;
    if (failsAtRename) denyRename = true;
    else { stopping = true; controller.abort(); }
    release.resolve();
    const outcome = await apply.then(value => ({ value }), error => ({ error }));
    const durable = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(durable.active.version, current.version);
    assert.equal(durable.lastKnownGood.version, current.version);
    assert.equal(updater.diagnostics().active.version, current.version);
    if (failsAtRename) {
      assert.deepEqual(outcome, { value: false });
      const launchBackup = ["rollback completion rename", "candidate receipt only"].includes(phase);
      assert.deepEqual(spawned, [current.path, next.candidate.path, launchBackup ? next.current.path : current.path]);
      if (phase === "rollback selection rename") {
        assert.deepEqual(attemptedWrites, [
          ["ready", next.candidate.path, false], ["startup-failed-rollback-pending", next.candidate.path, true],
          ["rollback-starting", next.current.path, false], ["rollback-starting", current.path, false],
          ["rolled-back", current.path, false],
        ]);
      }
      assert.equal(runtime.running, true);
      assert.equal(updater.diagnostics().status, "rolled-back");
    } else {
      assert.ok(outcome.error);
      assert.deepEqual(spawned, phase === "preflight" ? [current.path] : [current.path, next.candidate.path]);
      assert.equal(runtime.running, false);
    }
    assert.deepEqual(stopped, phase === "preflight" ? [100] : [100, 101]);
    const reopened = new CodexExecutableUpdateService(options);
    assert.equal(await reopened.selectForStart(), phase === "candidate receipt only" ? next.current.path : current.path);
    await reopened.releaseUnboundSelection();
  });
}
