import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AGENT_HUB_VERSION } from "../../../src/infrastructure/filesystem/agent-hub-package.mjs";
import { ServerControlController } from "../../../src/interfaces/web/server-control-controller.mjs";

function createController(overrides = {}) {
  return new ServerControlController({
    config: { projectRoot: "C:/work", configPath: "C:/runtime/config.json", components: {}, miniApp: {} },
    startedAt: "2026-08-04T00:00:00.000Z",
    instanceId: "instance",
    releaseId: "release",
    shortcutPath: "C:/Startup/Agent Hub.lnk",
    installScriptPath: "C:/runtime/AgentHub.RuntimeHost.exe",
    processId: 42,
    activeCount: () => 3,
    restartState: () => ({ pending: true, waiting: true, blockingCount: 2 }),
    desktopSnapshot: async () => ({ refreshed: true }),
    spawnCapture: async () => ({ code: 0, stdout: "", stderr: "" }),
    preTurnInstructions: {
      snapshot: async () => ({ guide: { content: "Guide" }, global: { content: "" } }),
      updateGlobal: async (content) => ({ content }),
    },
    readAutostart: async () => ({ supported: true, enabled: true }),
    ...overrides,
  });
}

test("OpenCode installation joins callers and binds a verified tool before requesting restart", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-opencode-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = path.join(root, "config.json");
  const original = { openCode: { allowTools: false }, unrelated: { value: "kept" } };
  await writeFile(configPath, JSON.stringify(original));
  const provision = Promise.withResolvers();
  const restarted = Promise.withResolvers();
  const readConfig = async () => JSON.parse(await readFile(configPath, "utf8"));
  let calls = 0;
  const config = { projectRoot: root, configPath, components: {}, miniApp: {} };
  const controller = createController({ config, canInstallOpenCode: true, installOpenCode: () => {
    calls++;
    return provision.promise;
  } });
  assert.equal(controller.projectSnapshot().openCodeInstallation, "available");
  const restart = () => restarted.resolve();
  assert.deepEqual(controller.startOpenCodeInstallation(restart), { status: "installing" });
  assert.deepEqual(controller.startOpenCodeInstallation(restart), { status: "installing" });
  assert.deepEqual(await readConfig(), original);
  const executable = "toolchains/opencode/2.4.5/opencode.exe";
  provision.resolve(executable);
  await restarted.promise;
  assert.deepEqual(await readConfig(), { ...original, openCode: { allowTools: false, enabled: true, executable } });
  assert.equal(calls, 1);
  assert.equal(controller.projectSnapshot().openCodeInstallation, "restarting");
  const active = createController({ config: { ...config, openCode: { executable } }, canInstallOpenCode: true });
  assert.equal(active.projectSnapshot().openCodeInstallation, undefined);
  assert.throws(() => active.startOpenCodeInstallation(restart), /недоступна/u);
});

test("server controller composes live process, restart and autostart state", async () => {
  const snapshot = await createController().snapshot();
  assert.deepEqual(snapshot.process, {
    status: "running",
    pid: 42,
    startedAt: "2026-08-04T00:00:00.000Z",
    instanceId: "instance",
    releaseId: "release",
    activeCount: 3,
    version: AGENT_HUB_VERSION,
    versionLabel: AGENT_HUB_VERSION,
  });
  assert.deepEqual(snapshot.restart, { pending: true, waiting: true, blockingCount: 2 });
  assert.deepEqual(snapshot.autostart, { supported: true, enabled: true });
});

test("chat projects resource state while independent settings reads are outstanding", async () => {
  const autostart = Promise.withResolvers();
  const github = Promise.withResolvers();
  const calls = [], spans = [];
  const controller = createController({
    readAutostart: () => { calls.push("autostart"); return autostart.promise; },
    githubAccount: { snapshot: () => { calls.push("github"); return github.promise; } },
    setAutostart: async enabled => ({ supported: true, enabled }),
  });
  const refresh = controller.refreshSnapshotSettings((...args) => spans.push(args));
  const anotherPoll = controller.refreshSnapshotSettings();
  await Promise.resolve();
  assert.deepEqual(calls, ["autostart", "github"]);
  assert.equal(controller.projectSnapshot().process.pid, 42);
  assert.equal(controller.projectSnapshot().githubAccount.status, "unavailable");
  await controller.setAutostart({ enabled: true });
  autostart.resolve({ supported: true, enabled: false });
  github.resolve({ status: "connected", account: { id: 7, login: "fixture" } });
  await Promise.all([refresh, anotherPoll]);
  assert.deepEqual(controller.projectSnapshot().autostart, { supported: true, enabled: true });
  assert.equal(controller.projectSnapshot().githubAccount.account.login, "fixture");
  assert.deepEqual(spans.map(([key, outcome]) => [key, outcome]).sort(),
    [["autostart", "succeeded"], ["githubAccount", "succeeded"]]);
});

test("server controller owns autostart installation and refreshed response", async () => {
  let invocation = null;
  const controller = createController({
    spawnCapture: async (...args) => {
      invocation = args;
      return { code: 0, stdout: "", stderr: "" };
    },
    setAutostart: async (enabled, options) => {
      assert.equal(enabled, true);
      await options.installAutostart();
      return { supported: true, enabled };
    },
  });
  const result = await controller.setAutostart({ enabled: true });
  assert.equal(invocation[0], "C:/runtime/AgentHub.RuntimeHost.exe");
  assert.deepEqual(invocation[1], ["--install-autostart"]);
  assert.equal(invocation[2].cwd, "C:/work");
  assert.deepEqual(result.snapshot, { refreshed: true });
  assert.match(result.message, /включён/u);
  await assert.rejects(() => controller.setAutostart({}), /состояние/u);
});

test("server controller accumulates pending safe configuration", async () => {
  const persisted = [];
  const controller = createController({
    persistConfiguration: async (request) => {
      persisted.push(request);
      return request.changes;
    },
  });
  await controller.updateConfiguration({ changes: { logMaxFiles: 7 } });
  await controller.updateConfiguration({ changes: { autoApproveOnStart: true } });
  assert.deepEqual(persisted[0], {
    configPath: "C:/runtime/config.json",
    changes: { logMaxFiles: 7 },
  });
  assert.deepEqual(controller.pendingConfiguration, {
    logMaxFiles: 7,
    autoApproveOnStart: true,
  });
});

test("server controller reads and updates only the configured root AGENTS.md", async () => {
  const calls = [];
  const controller = createController({
    config: { projectRoot: "C:/workspace", configPath: "C:/runtime/config.json", components: {}, miniApp: {} },
    readRootAgentsFile: async (options) => {
      calls.push(["read", options]);
      return { content: "# Rules\n", bytes: 8, maximumBytes: 131_072, exists: true };
    },
    updateRootAgentsFile: async (content, options) => {
      calls.push(["update", content, options]);
      return { content, bytes: 9, maximumBytes: 131_072, exists: true };
    },
  });
  assert.equal((await controller.readRootAgents({ path: "C:/escape.md" })).content, "# Rules\n");
  const result = await controller.updateRootAgents({ content: "# Updated", path: "C:/escape.md" });
  assert.equal(result.accepted, true);
  assert.equal(result.document.content, "# Updated");
  assert.match(calls[0][1].file, /workspace[\\/]AGENTS\.md$/u);
  assert.equal(calls[1][1], "# Updated");
  assert.equal(calls[1][2].file, calls[0][1].file);
});

test("server controller exposes Guide and updates only Global pre-turn instructions", async () => {
  const calls = [];
  const controller = createController({
    preTurnInstructions: {
      snapshot: async () => ({ guide: { content: "Guide" }, global: { content: "Global" } }),
      updateGlobal: async (content) => {
        calls.push(content);
        return { content, bytes: 7, maximumBytes: 32_768, exists: true };
      },
    },
  });
  assert.equal((await controller.readPreTurnInstructions()).guide.content, "Guide");
  const result = await controller.updateGlobalPreTurnInstructions({ content: "Updated" });
  assert.deepEqual(calls, ["Updated"]);
  assert.equal(result.document.content, "Updated");
});
