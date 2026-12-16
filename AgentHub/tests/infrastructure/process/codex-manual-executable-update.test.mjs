import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { codexBundleDigest } from "../../../src/infrastructure/process/codex-executable-bundle.mjs";
import { CodexExecutableUpdateService } from "../../../src/infrastructure/process/codex-executable-update-service.mjs";

test("manual Codex keeps two exact bundles, reads old state and selects a backup only on explicit activation", async t => {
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
  const updater = new CodexExecutableUpdateService(options);
  assert.equal(await updater.selectForStart(), found[0].path);
  await updater.markStartupSuccess();
  for (const version of ["0.170.2", "0.170.3", "0.170.4"]) {
    const selection = await updater.prepareManualCandidate({
      release: { version }, signal: new AbortController().signal, provision: async () => { found = [await vendor(version)]; },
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
  assert.equal(probes, 4);
  refuse = true;
  await assert.rejects(updater.prepareManualCandidate({
    release: { version: "0.170.5" }, signal: new AbortController().signal, provision: async () => { found = [await vendor("0.170.5")]; },
  }), /canary/u);
  assert.equal(await readFile(stateFile, "utf8"), durable);
  refuse = false;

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
