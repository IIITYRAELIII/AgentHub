import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OpenCodeServer, openCodeSettings } from "../../src/providers/opencode/opencode-server.mjs";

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

for (const rollback of [false, true]) {
  test(rollback ? "OpenCode failed readiness restores the old executable and its exact session"
    : "OpenCode stages during an active run and adopts the new version without losing the session", {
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
      await server.checkForUpdate({ canSwitch: () => false, signal });
      assert.equal(server.updateDiagnostics.status, "deferred-active-runs");
      assert.equal(await server.connect(), old);
      assert.equal(old.lifetime.aborted, false);
      await server.checkForUpdate({ canSwitch: () => true, signal });
      const replacement = await server.connect();
      const info = await replacement.request("/api/info");
      const expected = rollback ? "2.4.5" : "2.5.1";
      assert.notEqual(info.pid, pid);
      assert.equal(info.version, expected);
      assert.equal((await replacement.request("/api/session/" + session.id, { directory })).data.id, session.id);
      const receipt = path.join(profileDirectory, "managed-release.json");
      if (rollback) {
        assert.equal(server.updateDiagnostics.status, "update-failed");
        await assert.rejects(readFile(receipt), { code: "ENOENT" });
      } else {
        assert.equal(JSON.parse(await readFile(receipt, "utf8")).version, expected);
        await server.close();
        server = make();
        assert.equal((await server.connect()).version, expected);
      }
    } finally { await server.close(); }
  });
}
