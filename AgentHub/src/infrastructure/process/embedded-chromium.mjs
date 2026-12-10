import { execFile } from "node:child_process";
import { access, lstat, mkdir, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const requirePlaywright = createRequire(require.resolve("@playwright/mcp/package.json"));
const executableResolver = "process.stdout.write(require(process.argv[1]).chromium.executablePath())";
const systemEnvironmentNames = new Set([
  "appdata", "home", "lang", "localappdata", "path", "programdata", "programfiles",
  "programfiles(x86)", "systemdrive", "systemroot", "temp", "tmp", "tmpdir", "userprofile", "windir",
]);

const browserProcesses = new WeakMap();

async function checkBrowserDesktop(signal) {
  const launcher = process.env.AGENT_HUB_LAUNCHER;
  try {
    if (!launcher) throw new Error("RuntimeHost is unavailable");
    await execute(launcher, ["--check-browser-desktop"], { windowsHide: true, signal, timeout: 5000 });
  } catch {
    signal.throwIfAborted();
    throw Object.assign(new Error("Start Agent Hub through RuntimeHost in an active Windows desktop session to open a visible browser."), {
      code: "BROWSER_DESKTOP_UNAVAILABLE",
    });
  }
}

export async function waitForEmbeddedChromiumExit(context) {
  const pid = browserProcesses.get(context);
  if (!pid) return;
  const deadline = performance.now() + 10_000;
  do {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
      browserProcesses.delete(context);
      return;
    }
    await delay(50);
  } while (performance.now() < deadline);
  throw new Error("Chromium is still releasing its profile");
}

export async function brandChromiumApp(context, { panel = false } = {}) {
  await execute(process.env.AGENT_HUB_LAUNCHER, [
    panel ? "--brand-chromium-panel" : "--brand-chromium-app", String(browserProcesses.get(context)),
  ],
    { windowsHide: true, timeout: 5000 });
}

export async function launchEmbeddedChromium(directory, signal, browserDirectory = path.join(directory, "browsers"),
  { mode = "headless", args = [], componentConfig, app = false } = {}) {
  if (mode === "headed" && process.platform === "win32") await checkBrowserDesktop(signal);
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
  const cached = await lstat(path.join(browserDirectory, browserBuild)).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (cached && (!cached.isDirectory() || cached.isSymbolicLink())) {
    throw new Error("The Chromium build directory is unsafe");
  }
  const [hasExecutable, hasMarker] = await Promise.all([executablePath, installedMarker].map(file =>
    access(file).then(() => true, error => {
      if (error.code !== "ENOENT") throw error;
      return false;
    })));
  if (!hasExecutable || !hasMarker) {
    // Playwright skips an already marked download even if its executable is gone.
    await execute(process.execPath, [cli, "install", "chromium", "--no-shell",
      ...(hasMarker && !hasExecutable ? ["--force"] : [])], { ...options, timeout: 10 * 60_000 });
  }
  const [installed, root] = await Promise.all([realpath(executablePath), realpath(browserDirectory)]);
  const relative = path.relative(root, installed);
  if (!relative || relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) {
    throw new Error("The Chromium executable is outside the Hub browser directory");
  }
  signal.throwIfAborted();
  const launchArgs = [...args];
  const ignoreDefaultArgs = [];
  if (componentConfig) {
    launchArgs.push(`--chrome-for-testing-config=${componentConfig}`);
    ignoreDefaultArgs.push("--disable-component-update", "--disable-background-networking", "--disable-updater-scheduler");
  }
  if (app) {
    launchArgs.push("--app=data:text/html,");
    ignoreDefaultArgs.push("about:blank");
  }
  const context = await chromium.launchPersistentContext(profileDirectory, {
    headless: mode === "headless", executablePath: installed, chromiumSandbox: true, env,
    viewport: mode === "headless" ? { width: 1280, height: 800 } : null,
    args: launchArgs,
    ...(ignoreDefaultArgs.length && { ignoreDefaultArgs }),
    timeout: componentConfig ? 110_000 : 20_000,
  });
  try {
    const session = await context.browser().newBrowserCDPSession();
    try {
      const { processInfo } = await session.send("SystemInfo.getProcessInfo");
      const pid = processInfo.find(item => item.type === "browser")?.id;
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Chromium process identity is unavailable");
      browserProcesses.set(context, pid);
    } finally { await session.detach(); }
    return context;
  } catch (error) {
    await context.close();
    await waitForEmbeddedChromiumExit(context);
    throw error;
  }
}
