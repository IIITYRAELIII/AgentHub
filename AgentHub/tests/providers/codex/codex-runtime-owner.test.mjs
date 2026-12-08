import assert from "node:assert/strict";
import test from "node:test";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";

import {
  classifyCodexHookProcess,
  classifyCodexRolloutProcesses,
  codexObservedRuntimeActive,
  codexRolloutRuntimeState,
  detectCodexHookExecutionOwner,
  resolveCodexTaskActivity,
  resolveCodexObservedExecutionOwner,
  readWindowsProcessAncestry,
  readWindowsRolloutProcesses,
} from "../../../src/providers/codex/codex-runtime-owner.mjs";
import { TASK_EXECUTION_OWNERS } from "../../../src/domain/task-execution-owner.mjs";

function snapshot(rootProcessIds, processes) {
  return { rootProcessIds, processes };
}

test("Windows Codex ancestry returns Unicode arguments from the real PowerShell pipe",
  { skip: process.platform !== "win32" }, async t => {
    const marker = "Катя ☃ путь с пробелами";
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)", "--", marker], {
      windowsHide: true, stdio: "ignore",
    });
    const closed = once(child, "close");
    t.after(async () => { child.kill(); await closed; });
    await once(child, "spawn");
    const result = await readWindowsProcessAncestry(child.pid, { timeoutMs: 15_000 });
    assert.ok(result.processes.find(process => process.processId === child.pid)?.commandLine.includes(marker));
  });

test("Restart Manager negotiates a growing native process buffer", { skip: process.platform !== "win32" }, async () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const { stdout, stderr } = await promisify(execFile)(path.join(process.env.SystemRoot,
    "System32/WindowsPowerShell/v1.0/powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive",
    "-ExecutionPolicy", "Bypass", "-File", path.join(root, "tests/fixtures/restart-manager-enumeration.ps1"),
    "-SourcePath", path.join(root, "codex-rollout-processes.ps1"), "-Case", "growing"],
  { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 });
  assert.equal(stderr, "");
  const [result] = JSON.parse(stdout);
  assert.equal(result.failure, null);
  assert.deepEqual(result.pids, [101, 102]);
  assert.deepEqual(result.capacities, [0, 1, 3]);
  assert.equal(result.ends, 1);
});

test("Restart Manager preserves errors deadline and session cleanup during negotiation", { skip: process.platform !== "win32" }, async () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const { stdout, stderr } = await promisify(execFile)(path.join(process.env.SystemRoot,
    "System32/WindowsPowerShell/v1.0/powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive",
    "-ExecutionPolicy", "Bypass", "-File", path.join(root, "tests/fixtures/restart-manager-enumeration.ps1"),
    "-SourcePath", path.join(root, "codex-rollout-processes.ps1")],
  { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 });
  assert.equal(stderr, "");
  const results = JSON.parse(stdout);
  assert.equal(results.length, 14);
  for (const result of results) {
    assert.equal(result.ends, result.case === "start-error" ? 0 : 1, result.case);
    if (["growing", "shrink", "disappear", "empty"].includes(result.case)) {
      assert.equal(result.failure, null, result.case);
      assert.deepEqual(result.pids, result.case === "growing" ? [101, 102] : result.case === "shrink" ? [101] : [], result.case);
    } else {
      assert.ok(result.failure, result.case);
      if (["deadline", "late-success"].includes(result.case)) {
        assert.match(result.failure, /timed out/u);
        assert.equal(result.calls, 1);
      }
      if (result.case === "end-error") assert.match(result.failure, /RmEndSession failed: 6/u);
    }
  }
});

test("Restart Manager retains query and thrown or returned cleanup causes exactly once", { skip: process.platform !== "win32" }, async () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const { stdout, stderr } = await promisify(execFile)(path.join(process.env.SystemRoot,
    "System32/WindowsPowerShell/v1.0/powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive",
    "-ExecutionPolicy", "Bypass", "-File", path.join(root, "tests/fixtures/restart-manager-enumeration.ps1"),
    "-SourcePath", path.join(root, "codex-rollout-processes.ps1"), "-Case", "cleanup-causes"],
  { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 });
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), { reviewerOracle: "passed", cleanupEdges: 6, acquiredSessionsEndedOnce: true });
});

test("Restart Manager corrected private script is callable through the unchanged Windows probe port", {
  skip: process.platform !== "win32",
}, async t => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const directory = await mkdtemp(path.join(tmpdir(), "hub397-rm-readonly-"));
  let file;
  t.after(async () => {
    await file?.close();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
    assert.match(path.basename(directory), /^hub397-rm-readonly-/u);
    await rm(directory, { recursive: true, force: true });
  });
  const resource = path.join(directory, "controlled-resource.txt");
  await writeFile(resource, "controlled readonly Restart Manager resource\n");
  file = await open(resource, "r");
  let starts = 0;
  const start = performance.now();
  const result = await readWindowsRolloutProcesses(resource, {
    spawnImpl: (command, args, options) => {
      starts++;
      const argv = [...args];
      const index = argv.indexOf("-File");
      assert.ok(index >= 0);
      argv[index + 1] = path.join(root, "codex-rollout-processes.ps1");
      assert.equal(options.windowsHide, true);
      return spawn(command, argv, options);
    },
  });
  assert.equal(starts, 1);
  assert.ok(result.rootProcessIds.includes(process.pid), "Real Win32 must identify this fixture's held resource");
  assert.ok(result.processes.some(item => item.processId === process.pid));
  t.diagnostic(JSON.stringify({ boundary: "real-win32-owned-readonly-resource", elapsedMs: performance.now() - start,
    foundFixtureHolder: true, providerCalls: 0, operationalMutations: 0 }));
});

test("Restart Manager probe errors and outer deadline never become native absence", async () => {
  const fake = callback => () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { queueMicrotask(() => child.emit("close", 1)); return true; };
    queueMicrotask(() => callback(child)); return child;
  };
  await assert.rejects(readWindowsRolloutProcesses("controlled", { spawnImpl: fake(child => {
    child.stderr.end("RmGetList failed: 5"); child.emit("close", 1);
  }) }), /RmGetList failed: 5/u);
  await assert.rejects(readWindowsRolloutProcesses("controlled", { timeoutMs: 10,
    spawnImpl: fake(() => {}) }), /probe timed out/u);
});

test("rollout process ancestry distinguishes VSC, Desktop and CLI", () => {
  assert.equal(classifyCodexRolloutProcesses(snapshot([20], [
    { processId: 20, parentProcessId: 10, name: "codex.exe", commandLine: "codex.exe app-server" },
    { processId: 10, parentProcessId: 1, name: "Code.exe", commandLine: "Code.exe" },
  ])), TASK_EXECUTION_OWNERS.VSCODE);
  assert.equal(classifyCodexRolloutProcesses(snapshot([30], [
    { processId: 30, parentProcessId: 11, name: "codex.exe", commandLine: "codex.exe app-server" },
    { processId: 11, parentProcessId: 1, name: "ChatGPT.exe", commandLine: "ChatGPT.exe" },
  ])), TASK_EXECUTION_OWNERS.DESKTOP);
  assert.equal(classifyCodexRolloutProcesses(snapshot([40], [
    { processId: 40, parentProcessId: 12, name: "codex.exe", commandLine: "codex.exe resume thread" },
    { processId: 12, parentProcessId: 1, name: "pwsh.exe", commandLine: "pwsh.exe" },
  ])), TASK_EXECUTION_OWNERS.CLI);
});

test("hook caller ancestry identifies the client that started this exact turn", async () => {
  const desktopSnapshot = snapshot([90], [
    { processId: 90, parentProcessId: 30, name: "node.exe", commandLine: "node codex-stop-hook-launcher.mjs" },
    { processId: 30, parentProcessId: 11, name: "codex.exe", commandLine: "codex.exe app-server" },
    { processId: 11, parentProcessId: 1, name: "ChatGPT.exe", commandLine: "ChatGPT.exe" },
  ]);
  assert.equal(classifyCodexHookProcess(desktopSnapshot), TASK_EXECUTION_OWNERS.DESKTOP);
  assert.equal(await detectCodexHookExecutionOwner({
    platform: "win32",
    processId: 90,
    probe: async (processId) => {
      assert.equal(processId, 90);
      return desktopSnapshot;
    },
  }), TASK_EXECUTION_OWNERS.DESKTOP);
});

test("captured turn owner wins over ambiguous rollout file holders", async () => {
  let probes = 0;
  const owner = await resolveCodexObservedExecutionOwner({ running: true }, {
    turnId: "turn-app",
    rolloutPath: "C:\\shared-rollout.jsonl",
    platform: "win32",
    capturedOwner: TASK_EXECUTION_OWNERS.DESKTOP,
    probe: async () => { probes += 1; return {}; },
  });
  assert.equal(owner, TASK_EXECUTION_OWNERS.DESKTOP);
  assert.equal(probes, 0);
});

test("Agent Hub is excluded and ambiguous external clients stay EXT", () => {
  const processes = [
    { processId: 50, parentProcessId: 5, name: "codex.exe", commandLine: "codex.exe app-server --stdio" },
    { processId: 5, parentProcessId: 1, name: "node.exe", commandLine: "node agent-hub-main.mjs" },
    { processId: 60, parentProcessId: 6, name: "codex.exe", commandLine: "codex.exe app-server" },
    { processId: 6, parentProcessId: 1, name: "Code.exe", commandLine: "Code.exe" },
  ];
  assert.equal(classifyCodexRolloutProcesses(snapshot([50, 60], processes), {
    agentHubPid: 50,
  }), TASK_EXECUTION_OWNERS.VSCODE);
  assert.equal(classifyCodexRolloutProcesses(snapshot([60, 70], [
    ...processes,
    { processId: 70, parentProcessId: 7, name: "codex.exe", commandLine: "codex.exe app-server" },
    { processId: 7, parentProcessId: 1, name: "ChatGPT.exe", commandLine: "ChatGPT.exe" },
  ])), TASK_EXECUTION_OWNERS.EXTERNAL);
});

test("hook caller ancestry recognizes current and legacy Agent Hub entrypoints", () => {
  for (const entrypoint of ["agent-hub-main.mjs", "agent-hub-server.mjs"]) {
    assert.equal(classifyCodexHookProcess(snapshot([90], [
      { processId: 90, parentProcessId: 30, name: "node.exe", commandLine: "node codex-stop-hook-launcher.mjs" },
      { processId: 30, parentProcessId: 11, name: "codex.exe", commandLine: "codex.exe app-server" },
      { processId: 11, parentProcessId: 1, name: "node.exe", commandLine: `node ${entrypoint}` },
    ])), TASK_EXECUTION_OWNERS.HUB);
  }
});

test("rollout runtime state distinguishes a dead client from a live holder", async () => {
  assert.deepEqual(codexRolloutRuntimeState(snapshot([], []), { agentHubPid: 50 }), {
    hasLiveProcess: false,
    owner: TASK_EXECUTION_OWNERS.EXTERNAL,
  });
  assert.equal(await codexObservedRuntimeActive({ running: true }, {
    turnId: "dead-turn",
    rolloutPath: "C:\\dead-rollout.jsonl",
    platform: "win32",
    capturedOwner: TASK_EXECUTION_OWNERS.VSCODE,
    nowMs: 1,
    probe: async () => snapshot([], []),
  }), false);
  assert.equal(await codexObservedRuntimeActive({ running: true }, {
    turnId: "live-turn",
    rolloutPath: "C:\\live-rollout.jsonl",
    platform: "win32",
    capturedOwner: TASK_EXECUTION_OWNERS.VSCODE,
    nowMs: 1,
    probe: async () => snapshot([60], [
      { processId: 60, parentProcessId: 6, name: "codex.exe", commandLine: "codex.exe app-server" },
      { processId: 6, parentProcessId: 1, name: "Code.exe", commandLine: "Code.exe" },
    ]),
  }), true);
});

test("task activity does not preserve a dead Hub turn as external after App Server restart", async () => {
  const result = await resolveCodexTaskActivity({
    activity: {
      running: true,
      activeTurnIds: ["interrupted-hub-turn"],
      lastActivityAtMs: 100,
    },
  }, {
    turnId: "interrupted-hub-turn",
    rolloutPath: "C:\\interrupted-hub-rollout.jsonl",
    platform: "win32",
    capturedOwner: TASK_EXECUTION_OWNERS.HUB,
    nowMs: 1_000,
    probe: async () => snapshot([], []),
  });
  assert.deepEqual(result, { state: "inactive", executionOwner: null });
});

test("task activity keeps an authoritative active App Server status", async () => {
  const result = await resolveCodexTaskActivity({
    threadStatus: { type: "active" },
    activity: { running: false },
  }, {
    platform: "win32",
  });
  assert.deepEqual(result, {
    state: "active",
    executionOwner: TASK_EXECUTION_OWNERS.EXTERNAL,
  });
});

test("an unavailable rollout process probe does not falsely stop a turn", async () => {
  assert.equal(await codexObservedRuntimeActive({ running: true }, {
    turnId: "unknown-turn",
    rolloutPath: "C:\\unknown-rollout.jsonl",
    platform: "win32",
    capturedOwner: TASK_EXECUTION_OWNERS.VSCODE,
    nowMs: 1,
    probe: async () => { throw new Error("probe unavailable"); },
  }), true);
});

test("a recently active unowned rollout is not stopped before the grace period", async () => {
  let probes = 0;
  assert.equal(await codexObservedRuntimeActive({ running: true, lastActivityAtMs: 100 }, {
    turnId: "unowned-turn",
    rolloutPath: "C:\\unowned-rollout.jsonl",
    platform: "win32",
    nowMs: 1_000,
    probe: async () => { probes += 1; return snapshot([], []); },
  }), true);
  assert.equal(probes, 0);
});

test("a stale unowned rollout stops when no client process holds it", async () => {
  assert.equal(await codexObservedRuntimeActive({ running: true, lastActivityAtMs: 100 }, {
    turnId: "stale-unowned-turn",
    rolloutPath: "C:\\stale-unowned-rollout.jsonl",
    platform: "win32",
    nowMs: 100_000,
    probe: async () => snapshot([], []),
  }), false);
});

test("a stale session-wide VSC marker is not presented as current client evidence", async () => {
  const owner = await resolveCodexObservedExecutionOwner({
    running: true,
    activeVscodeTurnIds: ["resumed-turn"],
  }, {
    turnId: "resumed-turn",
    rolloutPath: "C:\\resumed-rollout.jsonl",
    platform: "win32",
    nowMs: 100_000,
    probe: async () => snapshot([], []),
  });
  assert.equal(owner, TASK_EXECUTION_OWNERS.EXTERNAL);
});

test("a generic client id does not impersonate VSC when the process snapshot is empty", async () => {
  const owner = await resolveCodexObservedExecutionOwner({
    running: true,
    activeVscodeTurnIds: ["fresh-vsc-turn"],
    lastActivityAtMs: 99_500,
  }, {
    turnId: "fresh-vsc-turn",
    rolloutPath: "C:\\fresh-vsc-rollout.jsonl",
    platform: "win32",
    nowMs: 100_000,
    probe: async () => snapshot([], []),
  });
  assert.equal(owner, TASK_EXECUTION_OWNERS.EXTERNAL);
});

test("a generic client id remains external when a process probe is unavailable", async () => {
  let calls = 0;
  const owner = await resolveCodexObservedExecutionOwner({
    running: true,
    activeVscodeTurnIds: ["turn-vsc"],
  }, {
    turnId: "turn-vsc",
    rolloutPath: "C:\\rollout.jsonl",
    platform: "linux",
    probe: async () => { calls += 1; return {}; },
  });
  assert.equal(owner, TASK_EXECUTION_OWNERS.EXTERNAL);
  assert.equal(calls, 0);
});

test("Desktop process evidence overrides a generic VSC client marker", async () => {
  const owner = await resolveCodexObservedExecutionOwner({
    running: true,
    activeVscodeTurnIds: ["turn-from-desktop"],
  }, {
    turnId: "turn-from-desktop",
    rolloutPath: "C:\\desktop-with-client-id.jsonl",
    platform: "win32",
    nowMs: 1,
    probe: async () => snapshot([30], [
      { processId: 30, parentProcessId: 11, name: "codex.exe", commandLine: "codex.exe app-server" },
      { processId: 11, parentProcessId: 1, name: "ChatGPT.exe", commandLine: "ChatGPT.exe" },
    ]),
  });
  assert.equal(owner, TASK_EXECUTION_OWNERS.DESKTOP);
});

test("a current process signal can identify Desktop or CLI without originator", async () => {
  const activity = { running: true, activeVscodeTurnIds: [], lastActivityAtMs: 123 };
  const desktop = await resolveCodexObservedExecutionOwner(activity, {
    rolloutPath: "C:\\desktop-rollout.jsonl",
    platform: "win32",
    nowMs: 1,
    probe: async () => snapshot([30], [
      { processId: 30, parentProcessId: 11, name: "codex.exe", commandLine: "codex.exe app-server" },
      { processId: 11, parentProcessId: 1, name: "ChatGPT.exe", commandLine: "ChatGPT.exe" },
    ]),
  });
  const cli = await resolveCodexObservedExecutionOwner(activity, {
    rolloutPath: "C:\\cli-rollout.jsonl",
    platform: "win32",
    nowMs: 1,
    probe: async () => snapshot([40], [
      { processId: 40, parentProcessId: 12, name: "codex.exe", commandLine: "codex.exe resume thread" },
      { processId: 12, parentProcessId: 1, name: "pwsh.exe", commandLine: "pwsh.exe" },
    ]),
  });
  assert.equal(desktop, TASK_EXECUTION_OWNERS.DESKTOP);
  assert.equal(cli, TASK_EXECUTION_OWNERS.CLI);
});

test("process probes are cached and concurrent calls are coalesced", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const probe = async () => {
    calls += 1;
    await gate;
    return snapshot([40], [
      { processId: 40, parentProcessId: 12, name: "codex.exe", commandLine: "codex.exe resume thread" },
      { processId: 12, parentProcessId: 1, name: "pwsh.exe", commandLine: "pwsh.exe" },
    ]);
  };
  const activity = { running: true, activeVscodeTurnIds: [] };
  const options = {
    rolloutPath: "C:\\coalesced-rollout.jsonl",
    platform: "win32",
    nowMs: 100,
    probe,
  };
  const first = resolveCodexObservedExecutionOwner(activity, options);
  const second = resolveCodexObservedExecutionOwner(activity, options);
  release();
  assert.deepEqual(await Promise.all([first, second]), [
    TASK_EXECUTION_OWNERS.CLI,
    TASK_EXECUTION_OWNERS.CLI,
  ]);
  assert.equal(await resolveCodexObservedExecutionOwner(activity, {
    ...options,
    nowMs: 101,
  }), TASK_EXECUTION_OWNERS.CLI);
  assert.equal(calls, 1);
});

test("recovery process absence bypasses cached and in-flight ordinary observations", async () => {
  const activity = { running: true, lastActivityAtMs: 0 };
  const options = { rolloutPath: "C:/fresh-recovery.jsonl", platform: "win32", nowMs: 100_000 };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const old = codexObservedRuntimeActive(activity, { ...options, probe: async () => {
    await gate;
    return snapshot([40], [{ processId: 40, parentProcessId: 1,
      name: "codex.exe", commandLine: "codex.exe resume thread" }]);
  } });
  let freshCalls = 0;
  const fresh = () => codexObservedRuntimeActive(activity, { ...options,
    nowMs: 100_001, forceFresh: true,
    probe: async () => { freshCalls += 1; return snapshot([], []); } });
  assert.equal(await fresh(), false);
  assert.equal(await fresh(), false);
  assert.equal(freshCalls, 2);
  release();
  assert.equal(await old, true);
  assert.equal(await codexObservedRuntimeActive(activity, { ...options, nowMs: 100_002,
    probe: async () => assert.fail("Newer cached evidence must survive older completion") }), false);
});

test("fresh recovery requires idle or notLoaded provider and successful native absence", async () => {
  let probes = 0;
  const options = { rolloutPath: "C:/strict-recovery.jsonl", platform: "win32",
    forceFresh: true, probe: async () => { probes += 1; return snapshot([], []); } };
  assert.equal((await resolveCodexTaskActivity({ threadStatus: { type: "idle" },
    activity: { running: false } }, options)).state, "inactive");
  assert.equal(probes, 1, "Even an inactive/empty rollout requires a native probe");
  assert.equal((await resolveCodexTaskActivity({ threadStatus: { type: "active" } }, options)).state, "active");
  assert.equal((await resolveCodexTaskActivity({ threadStatus: { type: "notLoaded" } }, options)).state, "inactive");
  for (const type of ["systemError", "unknown", undefined]) {
    assert.equal((await resolveCodexTaskActivity({ threadStatus: { type } }, options)).state, "unknown");
  }
  assert.equal((await resolveCodexTaskActivity({ threadStatus: { type: "idle" } }, {
    ...options, probe: async () => { throw new Error("denied"); },
  })).state, "unknown");
  assert.equal((await resolveCodexTaskActivity({ threadStatus: { type: "idle" } }, {
    ...options, rolloutPath: null,
  })).state, "unknown");
});

test("notLoaded cannot hide a live foreign holder or unavailable fresh native evidence", async () => {
  const input = { threadStatus: { type: "notLoaded" } };
  const options = { rolloutPath: "fixture-not-loaded.jsonl", platform: "win32", forceFresh: true };
  assert.equal((await resolveCodexTaskActivity(input, { ...options,
    probe: async () => snapshot([40], [{ processId: 40, parentProcessId: 1,
      name: "codex.exe", commandLine: "codex.exe resume other-turn" }]),
  })).state, "active");
  assert.equal((await resolveCodexTaskActivity(input, { ...options,
    probe: async () => { throw new Error("denied"); },
  })).state, "unknown");
  for (const missing of [{ rolloutPath: null }, { platform: "linux" }]) {
    assert.equal((await resolveCodexTaskActivity(input, { ...options, ...missing,
      probe: async () => assert.fail("No proof available"),
    })).state, "unknown");
  }
});
