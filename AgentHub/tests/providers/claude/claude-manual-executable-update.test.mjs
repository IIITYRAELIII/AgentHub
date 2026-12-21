import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createClaudeExecutableUpdates } from "../../../src/providers/claude/claude-executable-updates.mjs";

test("Claude manual installation checks metadata, retains two verified versions and restores without a download", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-claude-manual-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const vendor = path.join(directory, "vendor");
  await mkdir(vendor);
  const command = path.join(vendor, "claude.exe");
  await writeFile(command, "Claude 2.1.1");
  const installed = { command, version: "2.1.1", prefixArgs: [] };
  const options = { installed, signal: new AbortController().signal };
  let latest = "2.1.2";
  let probeFailure = false;
  const downloads = [];
  const ports = {
    config: { dataDir: directory }, environment: { USERPROFILE: directory, LOCALAPPDATA: directory, DISABLE_AUTOUPDATER: "1" },
    platform: "win32", arch: "x64", verifySignature: async () => ({ valid: true }),
    async runProbe() { if (probeFailure) throw new Error("probe refused"); },
    async request(url) {
      if (url.endsWith("/latest")) return new Response(latest);
      const version = /\/(2\.1\.\d+)\//u.exec(url)[1];
      const bytes = Buffer.from("Claude " + version);
      if (url.endsWith("/manifest.json")) {
        return Response.json({ version, platforms: { "win32-x64": { binary: "claude.exe",
          size: bytes.length, checksum: createHash("sha256").update(bytes).digest("hex") } } });
      }
      downloads.push(version);
      return new Response(bytes);
    },
  };
  const updater = createClaudeExecutableUpdates(ports);
  await updater.restore();
  assert.deepEqual(await updater.manualStatus(installed), { activeVersion: "2.1.1" });
  const probe = path.join(vendor, "version.cjs");
  await writeFile(probe, 'console.log("2.1.1 (Claude Code)")');
  assert.deepEqual(await updater.manualStatus({ command: process.execPath, prefixArgs: [probe] }),
    { activeVersion: "2.1.1" });
  assert.deepEqual(downloads, []);
  for (const version of ["2.1.2", "2.1.3", "2.1.4"]) {
    latest = version;
    const release = await updater.checkManual(installed, options.signal);
    assert.equal(release.version, version);
    assert.equal(downloads.includes(version), false);
    const ready = await updater.prepareManual(release, options);
    assert.equal(await updater.applyManual(ready, { ...options, isIdle: () => false }), false);
    assert.notEqual(updater.invocation()?.version, version);
    assert.equal(await updater.applyManual(ready, { ...options, isIdle: () => true }), true);
    assert.equal(updater.invocation().version, version);
  }
  const file = path.join(directory, "claude-executable-state.json");
  const saved = await readFile(file, "utf8");
  assert.deepEqual(JSON.parse(saved).backups.map(entry => entry.version), ["2.1.3", "2.1.2"]);
  assert.deepEqual((await readdir(path.join(directory, "claude-executables"))).sort(), ["2.1.2", "2.1.3", "2.1.4"]);

  latest = "2.1.5";
  probeFailure = true;
  const refused = await updater.checkManual(installed, options.signal);
  await assert.rejects(updater.prepareManual(refused, options), /probe refused/u);
  assert.equal(await readFile(file, "utf8"), saved);
  const reopened = createClaudeExecutableUpdates(ports);
  await reopened.restore();
  assert.equal(reopened.invocation().version, "2.1.4");
  assert.deepEqual(await reopened.manualStatus(installed), { activeVersion: "2.1.4", previousVersion: "2.1.3" });
  const count = downloads.length;
  const backup = await reopened.prepareManual(null, { ...options, previous: true });
  assert.equal(await reopened.applyManual(backup, { ...options, isIdle: () => true }), true);
  assert.equal(reopened.invocation().version, "2.1.3");
  assert.equal(downloads.length, count);

  probeFailure = false;
  const missing = reopened.invocation();
  await unlink(missing.command);
  const exact = await reopened.exactRelease("2.1.3", { signal: options.signal });
  await reopened.recoverMissing(exact, { installed: missing, signal: options.signal });
  assert.equal(await readFile(reopened.invocation().command, "utf8"), "Claude 2.1.3");
  assert.equal(downloads.at(-1), "2.1.3");
});
