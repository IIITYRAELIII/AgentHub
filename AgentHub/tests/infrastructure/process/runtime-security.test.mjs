import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  buildWindowsIcon,
  buildWindowsRuntimeHost,
  runtimeHostCompilerCandidates,
  windowsIconEntries,
} from "../../helpers/external-runtime-builder.fixture.mjs";
import { verifyRuntimeManifest } from "../../../runtime-manifest-verifier.mjs";
import {
  protectRuntimeConfig,
  protectRuntimeDirectory,
  runtimeDirectoryAclArguments,
  runtimeSecretAclArguments,
} from "../../../src/infrastructure/filesystem/runtime-security.mjs";

const execFile = promisify(execFileCallback);
const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

test("runtime config ACL keeps only its owner and system administrators", async () => {
  const args = runtimeSecretAclArguments("C:\\runtime\\config.json", {
    USERDOMAIN: "DESKTOP",
    USERNAME: "owner",
  });
  assert.deepEqual(args, [
    "C:\\runtime\\config.json",
    "/inheritance:r",
    "/grant:r",
    "DESKTOP\\owner:(F)",
    "*S-1-5-18:(F)",
    "*S-1-5-32-544:(F)",
  ]);
  assert.equal(args.some((item) => item.includes("CodexSandboxUsers")), false);

  const calls = [];
  await protectRuntimeConfig("C:\\runtime\\config.json", {
    platform: "win32",
    environment: { USERDOMAIN: "DESKTOP", USERNAME: "owner" },
    runCommand: async (...call) => calls.push(call),
  });
  assert.equal(calls[0][0], "icacls.exe");
});

test("test runtime can explicitly keep its temporary ACL unchanged", async () => {
  const calls = [];
  await protectRuntimeConfig("C:\\runtime\\config.json", {
    platform: "win32",
    environment: { AGENT_HUB_DISABLE_SECRET_ACL: "1" },
    runCommand: async (...call) => calls.push(call),
  });
  await protectRuntimeDirectory("C:\\runtime\\releases", {
    platform: "win32",
    environment: { AGENT_HUB_DISABLE_SECRET_ACL: "1" },
    runCommand: async (...call) => calls.push(call),
  });
  assert.deepEqual(calls, []);
});

test("runtime control directories deny inherited sandbox modification", async () => {
  const args = runtimeDirectoryAclArguments("C:\\runtime\\releases", {
    USERDOMAIN: "DESKTOP",
    USERNAME: "owner",
  });
  assert.deepEqual(args, [
    "C:\\runtime\\releases",
    "/inheritance:r",
    "/grant:r",
    "DESKTOP\\owner:(OI)(CI)(F)",
    "*S-1-5-18:(OI)(CI)(F)",
    "*S-1-5-32-544:(OI)(CI)(F)",
  ]);
  assert.equal(args.some((item) => item.includes("CodexSandboxUsers")), false);
  const calls = [];
  await protectRuntimeDirectory("C:\\runtime\\releases", {
    platform: "win32",
    environment: { USERDOMAIN: "DESKTOP", USERNAME: "owner" },
    runCommand: async (...call) => calls.push(call),
  });
  assert.equal(calls[0][0], "icacls.exe");
});

test("runtime launchers verify the manifest on every platform", async () => {
  const launcher = await readFile(
    path.join(ROOT, "RuntimeHost", "AgentHub.RuntimeHost.cs"),
    "utf8",
  );
  const unixLauncher = await readFile(path.join(ROOT, "runtime-launch.sh"), "utf8");
  const verifier = await readFile(
    path.join(ROOT, "src", "infrastructure", "filesystem", "runtime-manifest-verifier.mjs"),
    "utf8",
  );
  assert.match(launcher, /VerifyManifest/);
  assert.match(unixLauncher, /runtime-manifest-verifier\.mjs/);
  assert.match(launcher, /agent-hub-main\.mjs/);
  assert.match(unixLauncher, /agent-hub-main\.mjs/);
  assert.match(verifier, /createHash\("sha256"\)/);
  assert.match(launcher, /SHA256\.Create/);
  assert.match(launcher, /AssemblyTitle\("Agent Hub Server"\)/u);
  assert.match(launcher, /SetCurrentProcessExplicitAppUserModelID/u);
  assert.match(launcher, /CreateJobObject/u);
  assert.match(launcher, /AssignProcessToJobObject/u);
});

test("RuntimeHost icon provides native layers for Windows task sizes", async (t) => {
  if (process.platform !== "win32") return t.skip("RuntimeHost icon builder runs on Windows only");
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-icon-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outputFile = path.join(directory, "AgentHub.RuntimeHost.ico");
  await buildWindowsIcon({ sourceRoot: ROOT, outputFile });
  const icon = await readFile(outputFile);
  const entries = windowsIconEntries(icon);
  assert.deepEqual(entries.map(({ width }) => width), [16, 20, 24, 32, 48, 64, 128, 256]);
  assert.deepEqual(entries.map(({ height }) => height), [16, 20, 24, 32, 48, 64, 128, 256]);
  assert.ok(entries.every(({ bitsPerPixel }) => bitsPerPixel === 32));
  for (const entry of entries) {
    const png = icon.subarray(entry.offset, entry.offset + entry.bytes);
    assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    assert.equal(png.readUInt32BE(16), entry.width);
    assert.equal(png.readUInt32BE(20), entry.height);
  }
});

test("small Windows icon layers keep the source artwork and fill the available space", async (t) => {
  if (process.platform !== "win32") return t.skip("RuntimeHost icon builder runs on Windows only");
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-icon-art-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const host = path.join(directory, "RuntimeHost");
  const media = path.join(directory, "VSCodeExtension", "media");
  await mkdir(host);
  await mkdir(media, { recursive: true });
  await copyFile(path.join(ROOT, "RuntimeHost", "AgentHub.IconBuilder.cs"), path.join(host, "AgentHub.IconBuilder.cs"));
  const source = path.join(media, "agent-hub-mark.png");
  const smallLayer = path.join(directory, "layer.png");
  const drawing = script => execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Drawing; " + script], {
    windowsHide: true, env: { ...process.env, QA_ICON: source, QA_ICON_LAYER: smallLayer },
  });
  await drawing("$b=[Drawing.Bitmap]::new(256,256); $g=[Drawing.Graphics]::FromImage($b); "
    + "$g.FillRectangle([Drawing.Brushes]::Red,64,64,128,128); "
    + "$b.Save($env:QA_ICON,[Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $b.Dispose()");
  const output = path.join(directory, "fixture.ico");
  await buildWindowsIcon({ sourceRoot: directory, outputFile: output });
  const bytes = await readFile(output);
  const layer = windowsIconEntries(bytes).find(entry => entry.width === 24);
  await writeFile(smallLayer, bytes.subarray(layer.offset, layer.offset + layer.bytes));
  const { stdout } = await drawing("$b=[Drawing.Bitmap]::new($env:QA_ICON_LAYER); "
    + "$b.GetPixel(4,4).ToArgb(); $b.GetPixel(0,0).A; $b.Dispose()");
  assert.deepEqual(stdout.trim().split(/\r?\n/u), ["-65536", "0"]);
});

test("Unix runtime launcher rejects dot releases and resolves only inside releases", async () => {
  const unixLauncher = await readFile(path.join(ROOT, "runtime-launch.sh"), "utf8");

  assert.match(unixLauncher, /current==='\.'\|\|current==='\.\.'/);
  assert.match(unixLauncher, /fs\.realpathSync\(path\.resolve\(releases,process\.argv\[2\]\)\)/);
  assert.match(unixLauncher, /release\.startsWith\(prefix\)/);
});

test("Windows RuntimeHost fails closed for current '..' and path escapes", async (t) => {
  if (process.platform !== "win32") return t.skip("RuntimeHost test runs on Windows only");
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "agent-hub-launcher-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const launcherPath = path.join(runtimeRoot, "AgentHub.RuntimeHost.exe");
  await buildWindowsRuntimeHost({ sourceRoot: ROOT, outputFile: launcherPath });

  for (const current of ["..", "../outside", "C:\\outside"]) {
    await writeFile(path.join(runtimeRoot, "current.json"), JSON.stringify({ current }), "utf8");
    await assert.rejects(execFile(launcherPath, ["--check"]));
  }
  assert.match(
    await readFile(path.join(runtimeRoot, "launcher-error.log"), "utf8"),
    /Agent Hub has no valid current runtime release/,
  );
});

test("Chromium panel fallback requires a compatible release and window confirmation", async t => {
  if (process.platform !== "win32") return t.skip("RuntimeHost test runs on Windows only");
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-panel-worker-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const probe = path.join(root, "probe.cs");
  const stub = path.join(root, "worker.cs");
  const launcher = path.join(root, "AgentHub.RuntimeHost.exe");
  const compiler = runtimeHostCompilerCandidates()[0];
  const run = (file, args) => execFile(file, args, { windowsHide: true });
  await writeFile(probe, `class PanelProbe {
    static int Main(string[] args) {
      System.Console.WriteLine(AgentHub.RuntimeHost.Program.TryOpenChromiumApp(args[0]) ? "app" : "legacy");
      return 0;
    }
  }`);
  await writeFile(stub, `class RefusingPanelWorker {
    static int Main(string[] args) {
      System.IO.File.WriteAllText(System.IO.Path.Combine(args[1], "worker-called"), args[0]);
      return 2;
    }
  }`);
  await run(compiler, ["/nologo", "/target:exe", "/main:PanelProbe", `/out:${launcher}`,
    "/reference:System.Management.dll", "/reference:System.Web.Extensions.dll",
    path.join(ROOT, "RuntimeHost", "AgentHub.RuntimeHost.cs"), probe]);
  const workerCalled = path.join(root, "worker-called");
  for (const releaseId of ["legacy", "refuses"]) {
    const release = path.join(root, "releases", releaseId);
    await mkdir(release, { recursive: true });
    const worker = path.join(release, "AgentHub.RuntimeHost.exe");
    await run(compiler, ["/nologo", "/target:exe", `/out:${worker}`, stub]);
    const sources = {
      "package.json": '{"name":"agent-hub","version":"2.5.1"}',
      "src/infrastructure/process/open-chromium-app.mjs": "process.exitCode = 2;",
      ...(releaseId === "refuses" && { "src/infrastructure/process/open-chromium-panel.mjs": "process.exitCode = 2;" }),
    };
    for (const [relative, content] of Object.entries(sources)) {
      const target = path.join(release, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    const files = await Promise.all([...Object.keys(sources), "AgentHub.RuntimeHost.exe"].map(async relative => {
      const bytes = await readFile(path.join(release, relative));
      return { path: relative, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    }));
    await writeFile(path.join(release, "runtime-manifest.json"), JSON.stringify({ releaseId, version: "2.5.1", files }));
    await writeFile(path.join(root, "current.json"), JSON.stringify({ current: releaseId }));
    assert.equal((await run(launcher, [root])).stdout.trim(), "legacy");
    if (releaseId === "legacy") await assert.rejects(stat(workerCalled), { code: "ENOENT" });
    else {
      assert.equal(await readFile(workerCalled, "utf8"), "--chromium-panel-worker");
      await rm(workerCalled);
      const owner = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
      const bytes = await readFile(worker);
      await run("icacls.exe", [worker, "/deny", `${owner}:(X)`]);
      try {
        assert.deepEqual(await readFile(worker), bytes, "the worker still passes manifest verification");
        assert.equal((await run(launcher, [root])).stdout.trim(), "legacy");
        await assert.rejects(stat(workerCalled), { code: "ENOENT" });
        assert.match(await readFile(path.join(root, "launcher-error.log"), "utf8"),
          /(?:Independent RuntimeHost|Chromium panel worker) creation failed/u);
      } finally {
        await run("icacls.exe", [worker, "/remove:d", owner]);
      }
    }
  }
});

test("Windows production launch path contains no script-host or policy bypass", async () => {
  const files = ["src/runtime/runtime-restart.mjs", "install.py", "start.ps1"];
  const combined = (await Promise.all(files.map((file) => (
    readFile(path.join(ROOT, file), "utf8")
  )))).join("\n");
  assert.doesNotMatch(combined, /wscript\.exe/iu);
  assert.doesNotMatch(combined, /ExecutionPolicy\s+Bypass/iu);
  assert.doesNotMatch(combined, /WindowStyle\s+Hidden\s+-ExecutionPolicy/iu);
  const runtimeHost = await readFile(
    path.join(ROOT, "RuntimeHost", "AgentHub.RuntimeHost.cs"),
    "utf8",
  );
  assert.match(runtimeHost, /InvokeMember\("Arguments"[\s\S]+String\.Empty/u);
});

test("Windows RuntimeHost verifies, launches and retires legacy scripts", async (t) => {
  if (process.platform !== "win32") return t.skip("RuntimeHost test runs on Windows only");
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "agent-hub-runtime-host-"));
  const releaseId = "release-1";
  const releaseRoot = path.join(runtimeRoot, "releases", releaseId);
  await mkdir(releaseRoot, { recursive: true });
  const server = "process.exit(0);\n";
  const packageContents = `${JSON.stringify({ name: "agent-hub", version: "2026.8.23" })}\n`;
  await writeFile(path.join(releaseRoot, "agent-hub-main.mjs"), server, "utf8");
  await writeFile(path.join(releaseRoot, "package.json"), packageContents, "utf8");
  await writeFile(path.join(releaseRoot, "runtime-manifest.json"), JSON.stringify({
    releaseId,
    version: "2026.8.23",
    files: [
      {
        path: "agent-hub-main.mjs",
        bytes: Buffer.byteLength(server),
        sha256: createHash("sha256").update(server).digest("hex"),
      },
      {
        path: "package.json",
        bytes: Buffer.byteLength(packageContents),
        sha256: createHash("sha256").update(packageContents).digest("hex"),
      },
    ],
  }), "utf8");
  await writeFile(path.join(runtimeRoot, "current.json"), JSON.stringify({ current: releaseId }), "utf8");
  for (const legacy of ["launch.vbs", "runtime-launch.vbs", "launch.ps1"]) {
    await writeFile(path.join(runtimeRoot, legacy), "legacy\n", "utf8");
  }
  const launcher = path.join(runtimeRoot, "AgentHub.RuntimeHost.exe");
  await buildWindowsRuntimeHost({ sourceRoot: ROOT, outputFile: launcher });
  await execFile(launcher, []);
  for (const legacy of ["launch.vbs", "runtime-launch.vbs", "launch.ps1"]) {
    await assert.rejects(readFile(path.join(runtimeRoot, legacy)), /ENOENT/u);
  }

  await writeFile(path.join(releaseRoot, "agent-hub-main.mjs"), "tampered\n", "utf8");
  await assert.rejects(execFile(launcher, ["--check"]));
  assert.match(await readFile(path.join(runtimeRoot, "launcher-error.log"), "utf8"), /size mismatch|hash mismatch/u);
});

test("shared runtime manifest verifier rejects a modified release file", async () => {
  const releaseRoot = await mkdtemp(path.join(os.tmpdir(), "agent-hub-manifest-"));
  const contents = "export const verified = true;\n";
  const packageContents = `${JSON.stringify({ name: "agent-hub", version: "2026.8.23" })}\n`;
  await writeFile(path.join(releaseRoot, "agent-hub-server.mjs"), contents, "utf8");
  await writeFile(path.join(releaseRoot, "package.json"), packageContents, "utf8");
  const manifest = {
    releaseId: "release-1",
    version: "2026.8.23",
    releaseVersion: "2026.8.23.1",
    files: [
      {
        path: "agent-hub-server.mjs",
        bytes: Buffer.byteLength(contents),
        sha256: createHash("sha256").update(contents).digest("hex"),
      },
      {
        path: "package.json",
        bytes: Buffer.byteLength(packageContents),
        sha256: createHash("sha256").update(packageContents).digest("hex"),
      },
    ],
  };
  await writeFile(path.join(releaseRoot, "runtime-manifest.json"), JSON.stringify(manifest), "utf8");
  await verifyRuntimeManifest(releaseRoot, "release-1");
  await writeFile(
    path.join(releaseRoot, "runtime-manifest.json"),
    JSON.stringify({ ...manifest, version: "2026.8.24" }),
    "utf8",
  );
  await assert.rejects(verifyRuntimeManifest(releaseRoot, "release-1"), /version does not match/u);
  await writeFile(
    path.join(releaseRoot, "runtime-manifest.json"),
    JSON.stringify({ ...manifest, releaseVersion: "2026.8.24.1" }),
    "utf8",
  );
  await assert.rejects(verifyRuntimeManifest(releaseRoot, "release-1"), /invalid release version/u);
  await writeFile(path.join(releaseRoot, "runtime-manifest.json"), JSON.stringify(manifest), "utf8");
  await writeFile(path.join(releaseRoot, "agent-hub-server.mjs"), "tampered\n", "utf8");
  await assert.rejects(verifyRuntimeManifest(releaseRoot, "release-1"), /size mismatch|hash mismatch/);
});
