import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { writeTextAtomic } from "../../../src/infrastructure/persistence/state-store.mjs";
import { createClaudeExecutableUpdates } from "../../../src/providers/claude/claude-executable-updates.mjs";

test("Claude stages through the configured channel and keeps the selected version during active runs and a failed upgrade",
  async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "hub-claude-versions-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const settingsDirectory = path.join(directory, ".claude");
    await mkdir(settingsDirectory);
    await writeFile(path.join(settingsDirectory, "settings.json"), JSON.stringify({ autoUpdatesChannel: "stable" }));
    const config = { dataDir: directory, claudeExecutable: "claude" };
    const environment = { USERPROFILE: directory, LOCALAPPDATA: directory };
    const payload = "isolated Claude executable";
    const checksum = createHash("sha256").update(payload).digest("hex");
    const seen = [];
    let version = "2.1.20";
    let probePassed = true;
    const options = { config, environment, platform: "win32", arch: "x64", verifySignature: async () => ({ valid: true }),
      async runProbe() { if (!probePassed) throw new Error("compatibility refused"); },
      async request(url) {
        seen.push(new URL(url).pathname);
        if (url.endsWith("/stable")) return new Response(version);
        if (url.endsWith("/manifest.json")) return Response.json({ version, platforms: {
          "win32-x64": { binary: "claude.exe", checksum, size: Buffer.byteLength(payload) },
        } });
        return new Response(payload);
      } };
    const signal = new AbortController().signal;
    const updater = createClaudeExecutableUpdates(options);
    const tick = isIdle => ({ installedVersion: "2.1.19", signal, isIdle: () => isIdle });
    await updater.tick(tick(false));
    assert.equal(updater.invocation(), undefined);
    assert.equal(updater.diagnostics().status, "deferred-active-runs");
    assert.ok(seen[0].endsWith("/stable"));
    await updater.tick(tick(true));
    assert.equal(updater.invocation().version, version);
    const stateFile = path.join(directory, "claude-executable-state.json");
    const previous = await readFile(stateFile, "utf8");

    const restarted = createClaudeExecutableUpdates(options);
    await restarted.restore();
    version = "2.1.21";
    probePassed = false;
    await restarted.tick(tick(true));
    assert.equal(restarted.invocation().version, "2.1.20");
    assert.equal(await readFile(stateFile, "utf8"), previous);

    probePassed = true;
    let activeRun = false;
    let enterDuringWrite = true;
    const racing = createClaudeExecutableUpdates({ ...options,
      writeState: (file, body, { renameImpl }) => writeTextAtomic(file, body, {
        renameImpl(temporary, canonical) {
          if (enterDuringWrite) activeRun = true;
          return renameImpl(temporary, canonical);
        },
      }),
    });
    await racing.restore();
    const trySwitch = () => racing.tick({ installedVersion: "2.1.20", signal, isIdle: () => !activeRun });
    await trySwitch();
    assert.equal(racing.invocation().version, "2.1.20");
    assert.equal(await readFile(stateFile, "utf8"), previous);
    assert.equal(racing.diagnostics().status, "deferred-active-runs");
    enterDuringWrite = false;
    activeRun = false;
    await trySwitch();
    assert.equal(racing.invocation().version, version);
    assert.equal(JSON.parse(await readFile(stateFile, "utf8")).version, version);
    assert.equal(createClaudeExecutableUpdates({ ...options, config: { ...config, claudeExecutable: "pinned.exe" } }), null);
  });
