import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { runtimeHostCompilerCandidates } from "../helpers/external-runtime-builder.fixture.mjs";

const execute = promisify(execFile);
const source = path.resolve(import.meta.dirname, "../..");
const hostSource = path.join(source, "RuntimeHost/AgentHub.RuntimeHost.cs");
const nativeReferences = ["/reference:System.dll", "/reference:System.Core.dll", "/reference:System.Web.Extensions.dll"];

async function compileProbe(t) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "hub-independent-parent-"));
  t.after(() => rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const executable = path.join(temporary, "probe.exe");
  await execute(runtimeHostCompilerCandidates()[0], ["/nologo", "/target:exe", "/main:IndependentParentProbe",
    `/out:${executable}`, ...nativeReferences,
    hostSource, path.join(source, "tests/fixtures/runtime-host-independent-parent.cs")],
  { windowsHide: true, timeout: 10000 });
  return { temporary, executable };
}

async function waitForFile(file) {
  const deadline = Date.now() + 10000;
  do {
    const value = await readFile(file, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    if (value) return value;
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail(`No signal at ${file}`);
}

test("Windows shortcut and VS Code start against a desktop shell in a Job", {
  skip: process.platform !== "win32", timeout: 90000,
}, async t => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "hub-shell-job-"));
  t.after(() => rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const compiler = runtimeHostCompilerCandidates()[0];
  const shell = path.join(temporary, "shell.exe");
  await execute(compiler, ["/nologo", "/target:exe", "/main:ShellJobProbe", `/out:${shell}`, ...nativeReferences,
    hostSource, path.join(source, "tests/fixtures/runtime-host-shell-job.cs")], { timeout: 10000 });
  // Substitute desktop discovery and capture the dialog in this test build.
  // The HWND owner, logon, Job membership, creation and public entries are real.
  const isolatedSource = path.join(temporary, "IsolatedRuntimeHost.cs");
  await writeFile(isolatedSource, (await readFile(hostSource, "utf8"))
    .replace(/\[DllImport\("user32\.dll"\)\]\s*private static extern IntPtr GetShellWindow\(\);/u,
      'private static IntPtr GetShellWindow() { return new IntPtr(Int64.Parse(Environment.GetEnvironmentVariable("FIXTURE_SHELL_HWND"))); }')
    .replace('Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe")',
      'Environment.GetEnvironmentVariable("FIXTURE_SHELL_IMAGE")')
    .replace(/\[DllImport\("user32\.dll", CharSet = CharSet\.Unicode\)\]\s*private static extern int MessageBox\([^;]+;/u,
      'private static int MessageBox(IntPtr window, string text, string caption, uint type) { '
      + 'File.WriteAllText(Environment.GetEnvironmentVariable("FIXTURE_DIALOG"), text); return 1; }'));
  const binary = path.join(temporary, "runtime.exe");
  await execute(compiler, ["/nologo", "/target:winexe", `/out:${binary}`, ...nativeReferences, isolatedSource], { timeout: 10000 });
  const binaryBytes = await readFile(binary);
  const bridge = path.join(source, "VSCodeExtension/agent-hub-bridge.js");
  for (const { label, policy, succeeds, workerFailure } of [
    { label: "explicit", policy: 0x800, succeeds: true },
    { label: "silent", policy: 0x1000, succeeds: true },
    { label: "blocked", policy: 0, succeeds: false },
    { label: "worker-current", policy: 0x800, succeeds: true, workerFailure: "current" },
    { label: "worker-other", policy: 0x800, succeeds: true, workerFailure: "other" },
  ]) await t.test(label, async () => {
    const root = path.join(temporary, label), release = path.join(root, "releases", "fixture");
    const panelEntry = "src/infrastructure/process/chromium-window-owner.mjs";
    const stop = path.join(root, "runtime-stop");
    await mkdir(path.join(release, "src/infrastructure/process"), { recursive: true });
    const files = new Map([
      ["package.json", Buffer.from(JSON.stringify({ name: "agent-hub", version: "2.6.5" }))],
      ["AgentHub.RuntimeHost.exe", binaryBytes],
      ["src/infrastructure/process/open-chromium-app.mjs", Buffer.from("export {};")],
      ["src/infrastructure/process/open-chromium-panel.mjs", Buffer.from("export {};")],
    ]);
    for (const [entry, marker, notification] of [
      ["agent-hub-main.mjs", "node-ready", ""],
      [panelEntry, "panel-ready", 'console.log("chromium-panel-ready");'],
    ]) files.set(entry, Buffer.from(`
      import fs from 'node:fs';
      fs.writeFileSync(${JSON.stringify(path.join(root, marker))}, String(process.pid), {flag:'wx'});
      ${notification}
      const deadline = Date.now() + 20000;
      while (!fs.existsSync(${JSON.stringify(stop)}) && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 30));
    `));
    if (workerFailure) files.set(panelEntry, Buffer.from(`
      import fs from 'node:fs';
      import path from 'node:path';
      const diagnostics = path.join(process.argv[2], 'chromium-window');
      fs.mkdirSync(diagnostics, {recursive:true});
      const attempt = ${workerFailure === "current"} ? process.env.AGENT_HUB_CHROMIUM_OPEN_ATTEMPT : 'd'.repeat(32);
      fs.writeFileSync(path.join(diagnostics, 'last-failure.json'), JSON.stringify({attempt, stage:'launch', code:'EACCES'}));
      process.exitCode = 7;
    `));
    for (const [name, bytes] of files) await writeFile(path.join(release, name), bytes);
    await writeFile(path.join(release, "runtime-manifest.json"), JSON.stringify({
      releaseId: "fixture", version: "2.6.5", files: [...files].map(([name, bytes]) => ({
        path: name, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
      })),
    }));
    const launcher = path.join(root, "AgentHub.RuntimeHost.exe");
    await copyFile(binary, launcher);
    await writeFile(path.join(root, "current.json"), '{"current":"fixture"}');
    const environment = { ...process.env, AGENT_HUB_ISOLATED_ACCEPTANCE: "1" };
    for (const variable of ["AGENT_HUB_RESTART_OPERATION_ID", "AGENT_HUB_STARTUP_PRESENTATION_ID"])
      delete environment[variable];
    await execute(launcher, ["--install-chromium-app-shortcuts"], { env: environment, timeout: 10000 });
    const owner = execute(shell, ["owner", root, String(policy)], { timeout: 50000 });
    owner.catch(() => {});
    try {
      const hwnd = await waitForFile(path.join(root, "shell-hwnd"));
      const driver = path.join(root, "requester.cjs");
      await writeFile(driver, `
        const assert = require("node:assert/strict");
        const { execFileSync } = require("node:child_process");
        const { AgentHubBridge } = require(${JSON.stringify(bridge)});
        const bridge = new AgentHubBridge({runtimeRoot: ${JSON.stringify(root)}});
        (async () => {
          const link = ${JSON.stringify(path.join(root, "Agent Hub Window.lnk"))};
          const open = () => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
                "$p=Start-Process -FilePath $env:FIXTURE_SHORTCUT -PassThru; $p.WaitForExit(); exit $p.ExitCode"],
                {env:{...process.env,FIXTURE_SHORTCUT:link}, timeout:15000, windowsHide:true});
          if (${succeeds}) {
            const errors = [];
            try { await bridge.ensureRuntimeStarted(); } catch (error) { errors.push(["VS Code", error.message]); }
            if (${Boolean(workerFailure)}) assert.throws(open, {status:1});
            else try { open(); } catch (error) { errors.push(["shortcut", error.message]); }
            assert.deepEqual(errors, []);
          } else {
            const expected = {code:"AGENT_HUB_RUNTIME_START_REFUSED", message:/Independent RuntimeHost creation failed/u};
            await assert.rejects(bridge.ensureRuntimeStarted(), expected);
            await assert.rejects(bridge.ensureRuntimeStarted(), expected);
            assert.throws(open, {status:1});
          }
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `);
      let failure;
      try {
        await execute(shell, ["requester", process.execPath, driver], {
          env: { ...environment, FIXTURE_SHELL_HWND: hwnd, FIXTURE_SHELL_IMAGE: shell,
            FIXTURE_DIALOG: path.join(root, "shortcut-dialog") }, timeout: 35000,
        });
      } catch (error) { failure = error; }
      const logPath = path.join(root, "launcher-error.log");
      const log = await readFile(logPath, "utf8").catch(() => "");
      if (failure) assert.fail(`${failure.stderr || failure.message}\n${log}`);
      if (succeeds) {
        assert.ok(Number(await waitForFile(path.join(root, "node-ready"))) > 0);
      }
      if (workerFailure) {
        const dialog = await waitForFile(path.join(root, "shortcut-dialog"));
        assert.match(dialog, /exited before confirming an open window \(exit 7\)/u);
        assert.match(log, /\(exit 7\)/u);
        if (workerFailure === "current") assert.match(dialog, /launch \/ EACCES/u);
        else assert.doesNotMatch(dialog, /EACCES/u);
      } else if (succeeds) {
        assert.ok(Number(await waitForFile(path.join(root, "panel-ready"))) > 0);
      } else {
        assert.equal([...log.matchAll(/Independent RuntimeHost creation failed/gu)].length, 2);
        assert.match(await waitForFile(path.join(root, "shortcut-dialog")),
          /Independent RuntimeHost creation failed[\s\S]*launcher-error\.log/u);
        await assert.rejects(readFile(path.join(root, "node-ready")), { code: "ENOENT" });
        await assert.rejects(readFile(path.join(root, "panel-ready")), { code: "ENOENT" });
      }
    } finally {
      await writeFile(stop, "");
      await writeFile(path.join(root, "shell-stop"), "");
      await owner;
    }
  });
});
test("legacy pointer release resumes on both sides of close without touching a reused handle", {
  skip: process.platform !== "win32", timeout: 30_000,
}, async (t) => {
  const { temporary, executable } = await compileProbe(t);
  const result = await execute(executable, ["legacy-pointer", temporary], { windowsHide: true, timeout: 10_000 });
  assert.deepEqual(result.stdout.trim().split(/\r?\n/u), ["before-close", "after-close", "reused-slot", "reused-event-slot"]);
  assert.equal(result.stderr, "");
});

test("compiled Host child survives owned nested Job and submitting App tree retirement", {
  skip: process.platform !== "win32", timeout: 45000,
}, async (t) => {
  const { temporary, executable } = await compileProbe(t);
  for (const mode of ["job", "tree"]) {
    const root = path.join(temporary, mode); await mkdir(root);
    const result = await execute(executable, [root, mode], { windowsHide: true, timeout: 15000 });
    const proof = JSON.parse(result.stdout);
    assert.equal(proof.retired, mode);
    assert.equal(proof.survived, true);
    assert.equal(proof.childInJob, false);
    assert.notEqual(proof.actualParentPid, proof.surrogatePid);
    assert.equal(result.stderr, "");
    t.diagnostic(JSON.stringify(proof));
  }
});

test("actual native continuation waits for every old writer and refreshes original Job proof before effect", {
  skip: process.platform !== "win32", timeout: 30000,
}, async (t) => {
  const { temporary, executable } = await compileProbe(t);
  const root = path.join(temporary, "cohort"); await mkdir(root);
  await writeFile(path.join(root, "stage.mjs"), `
    import fs from 'node:fs';import path from 'node:path';import {createInterface} from 'node:readline';
    const [stage,root]=process.argv.slice(2);
    if(stage==='arm')fs.writeFileSync(path.join(root,'armed.json'),JSON.stringify({hostPid:process.ppid}));
    else {
      const lines=createInterface({input:process.stdin});
      const reply=new Promise((resolve,reject)=>{lines.once('line',resolve);lines.once('close',()=>reject(new Error('parent closed')));});
      process.stdout.write('AGENT_HUB_PACKAGE_CHECK_STOPPED\\n');
      if(await reply!=='AGENT_HUB_PACKAGE_STOPPED')throw new Error('original Job is not stopped');
      lines.close();
      fs.writeFileSync(path.join(root,'continued.json'),JSON.stringify({originalJobZero:true}));
    }
    console.log('{}');
  `);
  const result = await execute(executable, [root, "cohort"], { windowsHide: true, timeout: 15000 });
  const proof = JSON.parse(result.stdout);
  assert.deepEqual(proof, { originalHostExit: true, extraWriterDeferred: true,
    continuationAfterWholeJobZero: true, oldPidsReopened: false });
  assert.equal(result.stderr, "");
  t.diagnostic(JSON.stringify(proof));
});
