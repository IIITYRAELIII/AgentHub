import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { OpenCodeServer, openCodeSettings } from "../../src/providers/opencode/opencode-server.mjs";
import { createProviderExecutableUpdateComposition } from "../../src/composition/provider-executable-update-composition.mjs";
import { applyInstalledReleaseCliRecommendations } from "../../src/runtime/recommended-provider-cli.mjs";

const previous = process.env.AGENT_HUB_TEST_OPENCODE_V2_EXECUTABLE;
const candidate = process.env.AGENT_HUB_TEST_OPENCODE_UPDATE_EXECUTABLE;
const canRun = process.platform === "win32" && Boolean(previous && candidate);
const baselinePath = "toolchains/opencode/2.4.5/opencode.exe";
const candidatePath = "toolchains/opencode/2.5.1/opencode.exe";

async function install(source, target) {
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(source, target);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(target)) hash.update(chunk);
  return hash.digest("hex");
}

async function checkMissingExecutable(t, { duringUpgrade }) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-oc-recover-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const profileDirectory = path.join(directory, "profile");
  const config = openCodeSettings({ enabled: true, executable: baselinePath }, directory);
  const version = "2.5.1";
  let stages = 0;
  let lookups = 0;
  const lookingUp = Promise.withResolvers();
  const allowRelease = Promise.withResolvers();
  const enteredRecovery = Promise.withResolvers();
  let observeRecovery = false;
  let update;
  const server = new OpenCodeServer({
    config, profileDirectory,
    recoverMissing: () => {
      const recovery = updater.updateRecommended("opencode", version, { missingOnly: true });
      if (observeRecovery) enteredRecovery.resolve();
      return recovery;
    },
    async stageUpdate(_directory, _minimumVersion, { release }) {
      assert.equal(release.version, version);
      stages++;
      return { version, executableSha256: await install(candidate, path.join(directory, candidatePath)) };
    },
  });
  server.listHubTools = () => [];
  server.callHubTool = async () => assert.fail("Compatibility check invoked a tool");
  const updater = createProviderExecutableUpdateComposition({
    isReady: () => true, isStopping: () => false, activeRuns: () => [{ provider: "opencode" }],
    owners: { opencode: {
      recommendedStatus: () => server.recommendedStatus(),
      hasSavedLogin: async () => (await server.readSavedAccounts()).size > 0,
      exactRelease: async v => {
        lookups++;
        lookingUp.resolve();
        if (duringUpgrade) await allowRelease.promise;
        return { version: v };
      },
      recoverMissing: (release, options) => server.applyMissingUpdate(release, options),
    } },
  });
  try {
    await assert.rejects(server.connect(), { code: "OPENCODE_EXECUTABLE_MISSING" });
    assert.equal(stages, 0);
    await server.vault.update("openai", "synthetic-provider-key");
    observeRecovery = true;
    if (duringUpgrade) {
      await writeFile(path.join(directory, "current.json"), JSON.stringify({ current: "new", previous: "old" }));
      update = applyInstalledReleaseCliRecommendations({
        runtimeRoot: directory, releaseId: "new", dataDir: directory, versions: { opencode: version },
        update: updater.updateRecommended,
      });
      await lookingUp.promise;
    }
    const firstUse = Promise.all([server.connect(), server.connect()]);
    if (duringUpgrade) {
      const firstResult = firstUse.then(() => true, () => true);
      await enteredRecovery.promise;
      const settled = await Promise.race([
        firstResult,
        setImmediate(false),
      ]);
      assert.equal(settled, false, "The first request must wait for the already-running repair");
    }
    allowRelease.resolve();
    const [first, second] = await firstUse;
    assert.equal(first, second);
    assert.equal((await first.request("/api/info")).version, version);
    assert.equal(stages, 1);
    assert.equal(lookups, 1);
    if (update) assert.deepEqual(await update, [["opencode", version, "installed"]]);
    const saved = JSON.parse(await readFile(path.join(profileDirectory, "managed-release.json"), "utf8"));
    assert.equal(saved.version, version);
    assert.equal(config.executable, path.join(directory, baselinePath));
  } finally {
    allowRelease.resolve();
    updater.pause();
    await update?.catch(() => {});
    await server.close();
  }
}

test("OpenCode first use restores a missing executable for a saved account only", {
  skip: !canRun, timeout: 45_000,
}, t => checkMissingExecutable(t, { duringUpgrade: false }));

test("First OpenCode connection joins a missing CLI repair already started by the Hub upgrade", {
  skip: !canRun, timeout: 45_000,
}, t => checkMissingExecutable(t, { duringUpgrade: true }));

for (const rollback of [false, true]) {
  test(rollback ? "OpenCode failed readiness restores the old executable and its exact session"
    : "OpenCode manual install and restore keep the session", {
    skip: !canRun, timeout: 45_000,
  }, async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "hub-opencode-version-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const profileDirectory = path.join(directory, "profile");
    const config = openCodeSettings({ enabled: true, executable: baselinePath }, directory);
    await install(previous, path.join(directory, baselinePath));
    const executableSha256 = await install(rollback ? previous : candidate, path.join(directory, candidatePath));
    const make = () => {
      const server = new OpenCodeServer({ config, profileDirectory,
        stageUpdate: async () => ({ version: "2.5.1", executableSha256 }) });
      server.listHubTools = () => [];
      server.callHubTool = async () => assert.fail("Compatibility check invoked a tool");
      return server;
    };
    let server = make();
    try {
      const old = await server.connect();
      const { pid } = await old.request("/api/info");
      const { data: session } = await old.request("/api/session", {
        directory, method: "POST", body: { title: "Existing session", location: { directory } },
      });
      const { signal } = new AbortController();
      const staged = await server.prepareManualUpdate({ version: "2.5.1" }, { signal });
      assert.equal(await server.applyManualUpdate(staged, { canSwitch: () => false, signal }), false);
      assert.equal(await server.connect(), old);
      assert.equal(old.lifetime.aborted, false);
      if (rollback) await assert.rejects(server.applyManualUpdate(staged, { canSwitch: () => true, signal }));
      else assert.equal(await server.applyManualUpdate(staged, { canSwitch: () => true, signal }), true);
      const replacement = await server.connect();
      const info = await replacement.request("/api/info");
      const expected = rollback ? "2.4.5" : "2.5.1";
      assert.notEqual(info.pid, pid);
      assert.equal(info.version, expected);
      assert.equal((await replacement.request("/api/session/" + session.id, { directory })).data.id, session.id);
      const receipt = path.join(profileDirectory, "managed-release.json");
      if (rollback) {
        await assert.rejects(readFile(receipt), { code: "ENOENT" });
      } else {
        const saved = JSON.parse(await readFile(receipt, "utf8"));
        assert.equal(saved.version, expected);
        assert.deepEqual(saved.backups.map(backup => backup.version), ["2.4.5"]);
        await server.close();
        server = make();
        assert.equal((await server.connect()).version, expected);
        const backup = await server.prepareManualUpdate(null, { previous: true, signal });
        assert.equal(await server.applyManualUpdate(backup, { canSwitch: () => true, signal }), true);
        const restored = await server.connect();
        assert.equal(restored.version, "2.4.5");
        assert.equal((await restored.request("/api/session/" + session.id, { directory })).data.id, session.id);
      }
    } finally { await server.close(); }
  });
}

test("OpenCode shutdown closes the second bridge before a held candidate can spawn", {
  skip: !canRun, timeout: 45_000,
}, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-opencode-shutdown-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const profileDirectory = path.join(directory, "profile");
  const config = openCodeSettings({ enabled: true, executable: baselinePath }, directory);
  await install(previous, path.join(directory, baselinePath));
  const executableSha256 = await install(candidate, path.join(directory, candidatePath));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const abort = new AbortController();
  const spawned = [];
  const bridges = [];
  const listen = net.Server.prototype.listen;
  t.mock.method(net.Server.prototype, "listen", function (...args) {
    bridges.push(this);
    return listen.apply(this, args);
  });
  let checks = 0;
  const server = new OpenCodeServer({ config, profileDirectory,
    stageUpdate: async () => ({ version: "2.5.1", executableSha256 }),
    async hostIntegrations() {
      if (++checks === 2) {
        entered.resolve();
        await release.promise;
      }
      return {};
    },
    spawnServer(executable, args, options) {
      spawned.push(executable);
      return spawn(executable, args, options);
    },
  });
  server.listHubTools = () => [];
  server.callHubTool = async () => assert.fail("Compatibility check invoked a tool");
  try {
    await server.connect();
    const prepared = await server.prepareManualUpdate({ version: "2.5.1" }, { signal: abort.signal });
    const update = server.applyManualUpdate(prepared, { canSwitch: () => true, signal: abort.signal }).catch(error => error);
    await entered.promise;
    assert.equal(bridges.length, 2);
    assert.equal(bridges[1].listening, true);
    abort.abort();
    const closing = server.close();
    release.resolve();
    await Promise.all([update, closing]);
    assert.deepEqual(spawned, [config.executable]);
    assert.ok(bridges.every(bridge => !bridge.listening));
    await assert.rejects(readFile(path.join(profileDirectory, "managed-release.json")), { code: "ENOENT" });
  } finally {
    release.resolve();
    await server.close();
  }
});
