import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { access, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import {
  clearChromePlaywrightProfile, isChromeProfileDirectory, readChromePlaywrightProfile,
  writeChromePlaywrightProfile,
} from "../../infrastructure/filesystem/chrome-playwright-profile.mjs";

const require = createRequire(import.meta.url);
const run = promisify(execFile);
const channels = ["chrome", "msedge"];
const standaloneFallback = ["msedge", "chrome"];
const extensionStoreUrl = "https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm";
const extensionManageUrl = "chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/manage.html";
const profileActions = new Set(["open_token_page", "save_copied_token", "revoke_token"]);
const extensionInstallMessage = "Install the Playwright Extension in this browser, confirm the installation, and tell the agent when it's ready.";
const tabTools = new Set([
  "browser_tabs", "browser_navigate", "browser_navigate_back", "browser_navigate_forward",
  "browser_snapshot", "browser_click", "browser_drag", "browser_hover", "browser_fill_form",
  "browser_type", "browser_press_key", "browser_select_option", "browser_handle_dialog",
  "browser_wait_for", "browser_take_screenshot",
]);

async function openChannels() {
  try {
    const { stdout } = process.platform === "win32"
      ? await runWindowsPowerShell("Get-Process | Where-Object { $_.ProcessName -in 'chrome', 'msedge' -and $_.MainWindowHandle -ne 0 } | Select-Object -ExpandProperty ProcessName")
      : await run("ps", ["-A", "-o", "comm="], { timeout: 3_000 });
    const names = stdout.split(/\r?\n/u).map(line => path.basename(line.trim()).toLowerCase());
    return channels.filter(channel => names.includes(channel));
  } catch {
    return [];
  }
}

function windowsSystemFile(...segments) {
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...segments);
}

function runWindowsPowerShell(script) {
  const command = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); " + script;
  return run(windowsSystemFile("WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-STA", "-Command", command], { timeout: 3_000, windowsHide: true });
}

async function windowsProgramFiles() {
  try {
    const { stdout } = await runWindowsPowerShell(
      "[Environment]::GetFolderPath('ProgramFiles'); [Environment]::GetFolderPath('ProgramFilesX86')",
    );
    return stdout.split(/\r?\n/u);
  } catch {
    return [];
  }
}

async function registryString(key, ...value) {
  try {
    const { stdout } = await run(windowsSystemFile("reg.exe"), ["query", key, ...value],
      { timeout: 3_000, windowsHide: true });
    return stdout.match(/^[ \t]+[^\r\n]+?[ \t]+REG_SZ[ \t]+([^\r\n]+)$/mu)?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

export async function windowsDefaultChannel(readProgId = scheme => registryString(
  "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\" + scheme + "\\UserChoice", "/v", "ProgId",
)) {
  const progId = await readProgId("https") ?? await readProgId("http");
  switch (progId?.toLowerCase()) {
    case "chromehtml": return "chrome";
    case "msedgehtm": return "msedge";
    default: return null;
  }
}

async function defaultChannel() {
  return process.platform === "win32" ? windowsDefaultChannel() : null;
}

async function openBrowserPage(browser, url, signal, profileDirectory) {
  let command;
  let args = [url];
  if (process.platform === "win32") {
    if (profileDirectory || browser === "chrome") args.unshift("--profile-directory=" + (profileDirectory ?? "Default"));
    const executable = browser + ".exe";
    const key = "\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\" + executable;
    for (const hive of ["HKCU", "HKLM"]) {
      const candidate = await registryString(hive + key, "/ve");
      if (candidate && path.isAbsolute(candidate) && path.basename(candidate).toLowerCase() === executable) {
        command = candidate;
        break;
      }
    }
    if (!command) {
      const folders = await windowsProgramFiles();
      const installation = browser === "chrome" ? ["Google", "Chrome"] : ["Microsoft", "Edge"];
      for (const folder of folders) {
        if (!path.isAbsolute(folder)) continue;
        const candidate = path.join(folder, ...installation, "Application", executable);
        try {
          await access(candidate);
          command = candidate;
          break;
        } catch { }
      }
    }
    if (!command) return false;
  } else if (process.platform === "darwin") {
    command = "/usr/bin/open";
    args = ["-a", browser === "chrome" ? "Google Chrome" : "Microsoft Edge", url];
  } else {
    command = browser === "chrome" ? "google-chrome" : "microsoft-edge";
  }
  signal?.throwIfAborted();
  const child = spawn(command, args, { stdio: "ignore", detached: true, windowsHide: true });
  await once(child, "spawn");
  child.unref();
  return true;
}

async function readPlaywrightClipboardToken() {
  try {
    const { stdout } = await runWindowsPowerShell(
      "$value = Get-Clipboard -Raw; "
      + String.raw`if ($value -cmatch '^PLAYWRIGHT_MCP_EXTENSION_TOKEN=([A-Za-z0-9_-]{43})\r?\n?$') { [Console]::Write($Matches[1]) }`,
    );
    return /^[A-Za-z0-9_-]{43}$/u.test(stdout) ? stdout : null;
  } catch {
    throw new Error("The Windows clipboard could not be read. Copy the Playwright token and try again.");
  }
}

export async function browserEnvironment(environment = process.env, {
  platform = process.platform, readWindowsProgramFiles = windowsProgramFiles,
} = {}) {
  const allowed = ["LOCALAPPDATA", "APPDATA", "USERPROFILE", "PROGRAMFILES", "PROGRAMFILES(X86)",
    "ProgramW6432", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"];
  const result = Object.fromEntries(allowed.flatMap(key => environment[key] ? [[key, environment[key]]] : []));
  if (platform === "win32" && (!result.PROGRAMFILES || !result["PROGRAMFILES(X86)"])) {
    const [native, x86] = await readWindowsProgramFiles();
    if (!result.PROGRAMFILES && path.win32.isAbsolute(native ?? "")) result.PROGRAMFILES = native;
    if (!result["PROGRAMFILES(X86)"] && path.win32.isAbsolute(x86 ?? "")) result["PROGRAMFILES(X86)"] = x86;
  }
  return result;
}

export async function startOfficialPlaywrightClient(args, signal, { cwd, environment = {} }) {
  const [{ Client }, { StdioClientTransport }, browserEnv] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
    browserEnvironment(),
  ]);
  signal.throwIfAborted();
  const entry = path.join(path.dirname(require.resolve("@playwright/mcp/package.json")), "cli.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, ...args],
    cwd,
    env: { ...browserEnv, ...environment },
    stderr: "ignore",
  });
  const client = new Client({ name: "Agent Hub", version: "1.0.0" });
  try {
    await client.connect(transport, { timeout: 8_000, signal });
    signal.throwIfAborted();
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

function hasBrowserError(result, diagnostic) {
  return result.isError === true && result.content.some(({ type, text }) =>
    type === "text" && text.includes(diagnostic));
}

function unavailableExtension(result, browser) {
  return hasBrowserError(result, `"${browser}" executable not found.`);
}

function unavailableBrowser(result, browser) {
  return hasBrowserError(result, `Chromium distribution '${browser}' is not found`);
}

function withoutProfileToken(value, token) {
  if (!token) return value;
  if (typeof value === "string") return value.replaceAll(token, "[redacted]");
  if (Array.isArray(value)) return value.map(entry => withoutProfileToken(entry, token));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
      [withoutProfileToken(key, token), withoutProfileToken(entry, token)]));
  }
  return value;
}

function status(session) {
  if (!session) return { state: "disconnected" };
  const { state, route, browser, group, error } = session;
  return { state, route, browser, group: route === "extension" && state !== "extension_required" ? group : null,
    ...(session.profileToken && { approval: "profile-token" }),
    ...(error && { error }),
    ...(state === "extension_required" && { installation: session.installation }) };
}

async function closeClient(session) {
  const { client } = session;
  if (!client) return;
  await client.close();
  if (session.client === client) session.client = null;
}

function assertCaller(context) {
  if (context?.provider !== "codex" || !context.streamId) throw new Error("Browser tools require a Codex Stream");
}

export class CodexPlaywrightSessions {
  #sessions = new Map();
  #pendingStoreLaunches = new Map();
  #profileSetups = new Map();
  #profileOperations = Promise.resolve();
  #stop = null;
  #accepting = true;

  constructor({ dataDir, startClient = startOfficialPlaywrightClient, listOpenChannels = openChannels,
    readDefaultChannel = defaultChannel, openStore = openBrowserPage,
    openTokenPage = openBrowserPage, readClipboardToken = readPlaywrightClipboardToken,
    platform = process.platform, readChromeProfile = () => readChromePlaywrightProfile(dataDir),
    writeChromeProfile = settings => writeChromePlaywrightProfile(dataDir, settings),
    clearChromeProfile = () => clearChromePlaywrightProfile(dataDir) } = {}) {
    this.directory = path.join(dataDir, "playwright-mcp");
    this.startClient = startClient;
    this.listOpenChannels = listOpenChannels;
    this.readDefaultChannel = readDefaultChannel;
    this.openStore = openStore;
    this.platform = platform;
    this.openTokenPage = openTokenPage;
    this.readClipboardToken = readClipboardToken;
    this.readChromeProfile = readChromeProfile;
    this.writeChromeProfile = writeChromeProfile;
    this.clearChromeProfile = clearChromeProfile;
  }

  async manage(context, { action, browser = "auto", profile_directory: profileDirectory, confirmed = false }) {
    assertCaller(context);
    if (!this.#accepting) throw new Error("Browser sessions are stopping");
    if (profileActions.has(action)) {
      return this.#manageProfile(context, action, profileDirectory, confirmed);
    }
    if (!["connect", "status", "tools", "disconnect"].includes(action)) throw new Error("Unknown browser session action");
    if (!["auto", "chrome", "msedge", "separate"].includes(browser)) throw new Error("Unknown browser choice");
    let session = this.#sessions.get(context.streamId);
    if (action === "disconnect") {
      if (session) await this.#disconnect(context.streamId, session);
      return status();
    }
    if (action === "status") return status(session);
    if (action === "tools") {
      return { ...status(session), ...(session?.state === "ready" && { tools: session.tools }) };
    }
    if (session?.state === "disconnecting") return status(session);
    if (session?.state === "failed" && session.client) {
      throw new Error("Disconnect the previous Playwright client before reconnecting");
    }
    if (session && !["failed", "extension_required"].includes(session.state)) {
      if (browser !== "auto" && browser !== session.requestedBrowser) {
        throw new Error("Disconnect the existing Stream browser before choosing a different browser");
      }
      return status(session);
    }
    const retryBrowser = session?.state === "extension_required" && ["auto", "separate", session.browser].includes(browser)
      ? session.browser : null;
    session = this.#newSession(context, browser, retryBrowser);
    this.#sessions.set(context.streamId, session);
    session.connecting = this.#connect(session).catch(async error => {
      try {
        await closeClient(session);
      } catch (closeError) {
        error = closeError;
      } finally {
        if (session.state !== "disconnecting") {
          session.state = "failed";
          session.error = withoutProfileToken(error.message, session.profileToken);
        }
      }
    });
    return status(session);
  }

  #newSession(context, browser, retryBrowser = null) {
    const streamKey = createHash("sha256").update(context.streamId).digest("hex");
    const label = String(context.streamName || "Stream").replace(/[\0-\x1f\x7f]/gu, " ").trim().slice(0, 45);
    return {
      state: "connecting",
      requestedBrowser: browser,
      retryBrowser,
      group: "Hub · " + label + " · " + streamKey.slice(0, 8),
      output: path.join(this.directory, streamKey),
      controller: new AbortController(),
    };
  }

  #withProfile(operation) {
    const next = this.#profileOperations.then(operation);
    this.#profileOperations = next.then(() => {}, () => {});
    return next;
  }

  async #manageProfile(context, action, requestedDirectory, confirmed) {
    const { streamId } = context;
    if (this.platform !== "win32") throw new Error("Persistent Chrome approval requires Windows.");
    if (action !== "open_token_page" && confirmed !== true) {
      throw new Error("Ask the user to confirm this Chrome profile action first.");
    }
    if (requestedDirectory !== undefined && (action !== "open_token_page" || !isChromeProfileDirectory(requestedDirectory))) {
      throw new Error("The Chrome profile directory must be a directory name, such as Default or Profile 1.");
    }
    const result = await this.#withProfile(async () => {
      if (!this.#accepting) throw new Error("Browser sessions are stopping");
      if (action === "open_token_page") {
        const directory = requestedDirectory ?? (await this.readChromeProfile())?.directory ?? "Default";
        const launchRequested = await this.openTokenPage("chrome", extensionManageUrl, undefined, directory).catch(() => false);
        if (!this.#accepting) throw new Error("Browser sessions are stopping");
        this.#profileSetups.set(streamId, directory);
        return {
          state: "awaiting_token_copy", browser: "chrome", profileDirectory: directory,
          url: extensionManageUrl, launchRequested,
          message: "Use Copy to clipboard in the Token section, then tell the agent you've copied it. Keep the token out of chat.",
        };
      }
      if (action === "save_copied_token") {
        const directory = this.#profileSetups.get(streamId);
        if (!directory) throw new Error("Open the Playwright token page for this Stream first.");
        await this.#verifyAndSaveProfile(context, directory);
        this.#profileSetups.delete(streamId);
        return { state: "token_saved", browser: "chrome", profileDirectory: directory };
      }
      try {
        await this.clearChromeProfile();
      } catch {
        throw new Error("The saved Playwright token could not be removed from the local Windows vault.");
      }
      this.#profileSetups.clear();
      return { connections: [...this.#sessions].filter(([, session]) => session.profileToken) };
    });
    if (action !== "revoke_token") return result;
    await Promise.all(result.connections.map(([key, session]) => this.#disconnect(key, session)));
    return { state: "token_revoked", browser: "chrome" };
  }

  async #verifyAndSaveProfile(context, directory) {
    const { streamId } = context;
    const previous = this.#sessions.get(streamId);
    if (previous && (previous.client || !["failed", "extension_required"].includes(previous.state))) {
      throw new Error("Disconnect the existing Stream browser before setting up Chrome profile approval.");
    }

    const session = this.#newSession(context, "chrome");
    Object.assign(session, { route: "extension", browser: "chrome" });
    this.#sessions.set(streamId, session);
    const signal = session.controller.signal;
    const attempt = (async () => {
      try {
        const token = await this.readClipboardToken();
        signal.throwIfAborted();
        if (!token) throw new Error("Use the Copy to clipboard button in the Playwright Extension Token section and try again.");
        const profile = { directory, token };
        session.profileToken = token;
        try {
          await mkdir(session.output, { recursive: true });
          const { tools, result } = await this.#probePlaywright(session, profile, 20_000);
          if (result.isError === true || session.clientClosed) throw new Error();
          session.tools = tools;
        } catch {
          signal.throwIfAborted();
          throw new Error("Chrome did not verify the copied token in the selected profile. Copy it from that profile and try again.");
        }
        signal.throwIfAborted();
        try {
          await this.writeChromeProfile(profile);
        } catch {
          throw new Error("The Playwright token could not be saved in the local Windows vault.");
        }
        if (!signal.aborted) this.#updateConnectedState(session);
      } catch (error) {
        try {
          await closeClient(session);
        } catch {
          if (!signal.aborted) {
            session.state = "failed";
            session.error = "Playwright client did not close.";
          }
          throw new Error("Playwright client did not close.");
        }
        if (!signal.aborted) {
          if (previous) this.#sessions.set(streamId, previous);
          else this.#sessions.delete(streamId);
        }
        throw error;
      }
    })();
    session.connecting = attempt.then(() => {}, () => {});
    await attempt;
  }

  async call(context, { name, arguments: args = {} }) {
    assertCaller(context);
    const session = this.#sessions.get(context.streamId);
    if (!this.#accepting || session?.state !== "ready") {
      return {
        isError: true,
        content: [{ type: "text", text: session?.state === "connecting"
          ? session.profileToken
            ? "Chrome profile connection is pending. Check browser session status."
            : "Browser connection is pending. In Chrome or Edge, confirm the official Playwright connection, then check browser session status."
          : session?.state === "extension_required" ? session.installation.message + " " + extensionStoreUrl
            : "No ready browser session for this Stream. Connect or check the browser session status first." }],
      };
    }
    if (!session.tools.some(tool => tool.name === name)) throw new Error("Unsupported Playwright browser tool");
    if (session.busy) throw new Error("This Stream already has a browser action in progress");
    session.busy = true;
    try {
      const result = await session.client.callTool({ name, arguments: args }, undefined, {
        timeout: 45_000, signal: session.controller.signal,
      });
      return withoutProfileToken(result, session.profileToken);
    } catch (error) {
      if (!session.profileToken) throw error;
      throw new Error(withoutProfileToken(error.message, session.profileToken));
    } finally {
      session.busy = false;
    }
  }

  async #routes({ requestedBrowser, retryBrowser }) {
    if (requestedBrowser === "separate") {
      const order = retryBrowser ? new Set([retryBrowser, ...standaloneFallback]) : standaloneFallback;
      return [...order].map(browser => ({ browser, route: "separate" }));
    }
    const auto = requestedBrowser === "auto";
    const [open, configured] = await Promise.all([
      this.listOpenChannels(), auto && !retryBrowser ? this.readDefaultChannel() : null,
    ]);
    const preferred = retryBrowser ?? (auto ? configured : requestedBrowser);
    const order = new Set([preferred, ...(auto ? open : []), ...(auto ? ["msedge"] : standaloneFallback)]);
    return [...order].filter(browser => channels.includes(browser)).flatMap(browser => [
      ...(browser === retryBrowser || (open.includes(browser) && (auto || browser === preferred))
        ? [{ browser, route: "extension" }] : []),
      { browser, route: "separate" },
    ]);
  }

  async #offerExtension(session, profileDirectory) {
    const { browser, controller: { signal } } = session;
    await closeClient(session);
    signal.throwIfAborted();
    const key = JSON.stringify([browser, profileDirectory ?? null]);
    let launch = this.#pendingStoreLaunches.get(key);
    if (!launch) {
      launch = Promise.resolve()
        .then(() => this.openStore(browser, extensionStoreUrl, signal, profileDirectory))
        .catch(() => false)
        .finally(() => this.#pendingStoreLaunches.delete(key));
      this.#pendingStoreLaunches.set(key, launch);
    }
    const launchRequested = await launch;
    signal.throwIfAborted();
    session.installation = {
      url: extensionStoreUrl, launchRequested,
      ...(browser === "chrome" && this.platform === "win32" && { persistentApprovalAvailable: true }),
      message: profileDirectory
        ? "Install the Playwright Extension in the configured Chrome profile, then check its local token and tell the agent when ready."
        : extensionInstallMessage,
    };
    session.state = "extension_required";
  }

  async #probePlaywright(session, profile, timeout) {
    const { browser, route, controller: { signal } } = session;
    signal.throwIfAborted();
    const args = [
      "--browser=" + browser, "--output-dir=" + session.output,
      "--timeout-navigation=30000",
      ...(route === "extension" ? ["--extension", "--session-name=" + session.group] : ["--isolated"]),
      ...(profile ? ["--profile-dir-name=" + profile.directory, "--redact-url-params=token"] : []),
    ];
    const client = await this.startClient(args, signal, {
      cwd: session.output,
      ...(profile && { environment: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: profile.token } }),
    });
    session.client = client;
    session.clientClosed = false;
    signal.throwIfAborted();
    client.onclose = () => {
      if (session.client !== client) return;
      session.clientClosed = true;
      if (session.state === "ready") this.#updateConnectedState(session);
    };
    const { tools } = withoutProfileToken(await client.listTools({}, { timeout: 8_000, signal }), session.profileToken);
    const result = await client.callTool({ name: "browser_tabs", arguments: { action: "list" } }, undefined, {
      timeout, signal,
    });
    signal.throwIfAborted();
    return { tools: tools.filter(tool => tabTools.has(tool.name)), result };
  }

  #updateConnectedState(session) {
    if (session.clientClosed) {
      session.state = "failed";
      session.error = session.profileToken ? "Playwright disconnected. Reconnect to the configured Chrome profile."
        : "Playwright disconnected. Reconnect and select the existing group if available.";
    } else {
      session.state = "ready";
    }
  }

  async #connect(session) {
    const signal = session.controller.signal;
    await mkdir(session.output, { recursive: true });
    for (const { browser, route } of await this.#routes(session)) {
      signal.throwIfAborted();
      Object.assign(session, { route, browser });
      session.profileToken = undefined;
      const profile = route === "extension" && browser === "chrome"
        ? await this.#withProfile(async () => {
          signal.throwIfAborted();
          const settings = await this.readChromeProfile();
          signal.throwIfAborted();
          session.profileToken = settings?.token;
          return settings;
        }) : null;
      const { tools, result } = await this.#probePlaywright(session, profile, route === "extension" ? 120_000 : 40_000);
      if (result.isError !== true) {
        session.tools = tools;
        this.#updateConnectedState(session);
        return;
      }
      if (route === "extension" && hasBrowserError(result, "Playwright Extension not found in ")) {
        await this.#offerExtension(session, profile?.directory);
        return;
      }
      if (profile && !unavailableExtension(result, browser)) {
        throw new Error("Playwright could not attach to the configured Chrome profile. Check the extension and update its local token.");
      }
      if (route === "extension" ? unavailableExtension(result, browser) : unavailableBrowser(result, browser)) {
        await closeClient(session);
        continue;
      }
      throw new Error(route === "extension"
        ? "Playwright could not attach. Check the connection dialog or explicitly choose a separate browser."
        : "Playwright could not open a separate browser session.");
    }
    throw new Error("No installed Edge or Chrome is available for a separate Playwright session");
  }

  #disconnect(key, session) {
    if (session.disconnecting) return session.disconnecting;
    session.state = "disconnecting";
    session.controller.abort();
    session.disconnecting = (async () => {
      try {
        await session.connecting;
        await closeClient(session);
        this.#sessions.delete(key);
      } catch (error) {
        session.state = "failed";
        session.error = "Playwright client did not close.";
        session.disconnecting = null;
        if (!session.profileToken) throw error;
        throw new Error(session.error);
      }
    })();
    return session.disconnecting;
  }

  stop() {
    this.#accepting = false;
    this.#profileSetups.clear();
    this.#stop ??= Promise.all([
      this.#profileOperations,
      ...[...this.#sessions].map(([key, session]) => this.#disconnect(key, session)),
    ]);
    return this.#stop;
  }

  async resume() {
    await this.#stop;
    this.#stop = null;
    this.#accepting = true;
  }
}
