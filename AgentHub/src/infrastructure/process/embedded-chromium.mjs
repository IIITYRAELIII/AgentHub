import { execFile } from "node:child_process";
import { access, mkdir, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const requirePlaywright = createRequire(require.resolve("@playwright/mcp/package.json"));
const executableResolver = "process.stdout.write(require(process.argv[1]).chromium.executablePath())";
const systemEnvironmentNames = new Set([
  "appdata", "home", "lang", "localappdata", "path", "programdata", "programfiles",
  "programfiles(x86)", "systemdrive", "systemroot", "temp", "tmp", "tmpdir", "userprofile", "windir",
]);

export async function launchEmbeddedChromium(directory, signal, browserDirectory = path.join(directory, "browsers")) {
  const { chromium } = requirePlaywright("playwright");
  const playwright = requirePlaywright.resolve("playwright");
  const cli = path.join(path.dirname(requirePlaywright.resolve("playwright/package.json")), "cli.js");
  const profileDirectory = path.join(directory, "profile");
  await Promise.all([mkdir(browserDirectory, { recursive: true }), mkdir(profileDirectory, { recursive: true })]);
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => systemEnvironmentNames.has(name.toLowerCase())));
  const options = { cwd: directory, windowsHide: true, signal, maxBuffer: 1024 * 1024,
    env: { ...env, PLAYWRIGHT_BROWSERS_PATH: browserDirectory } };
  const { stdout } = await execute(process.execPath, ["-e", executableResolver, playwright], {
    ...options, timeout: 10_000,
  });
  const executablePath = stdout.trim();
  const browserBuild = path.relative(browserDirectory, executablePath).split(path.sep)[0];
  if (!browserBuild || browserBuild === ".." || path.isAbsolute(path.relative(browserDirectory, executablePath))) {
    throw new Error("The Chromium executable is outside the Hub browser directory");
  }
  const installedMarker = path.join(browserDirectory, browserBuild, "INSTALLATION_COMPLETE");
  if (!await Promise.all([access(executablePath), access(installedMarker)]).then(() => true, () => false)) {
    await execute(process.execPath, [cli, "install", "chromium", "--no-shell"], {
      ...options, timeout: 10 * 60_000,
    });
  }
  const [installed, root] = await Promise.all([realpath(executablePath), realpath(browserDirectory)]);
  const relative = path.relative(root, installed);
  if (!relative || relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) {
    throw new Error("The Chromium executable is outside the Hub browser directory");
  }
  signal.throwIfAborted();
  return chromium.launchPersistentContext(profileDirectory, {
    headless: true, executablePath: installed, chromiumSandbox: true, env,
    viewport: { width: 1280, height: 800 }, timeout: 20_000,
  });
}
