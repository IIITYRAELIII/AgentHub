import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const run = promisify(execFile);
const channels = ["chrome", "msedge"];
const tabTools = new Set([
  "browser_tabs", "browser_navigate", "browser_navigate_back", "browser_navigate_forward",
  "browser_snapshot", "browser_click", "browser_drag", "browser_hover", "browser_fill_form",
  "browser_type", "browser_press_key", "browser_select_option", "browser_handle_dialog",
  "browser_wait_for", "browser_take_screenshot",
]);

async function openChannels() {
  try {
    const windows = process.platform === "win32";
    const { stdout } = windows
      ? await run(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tasklist.exe"),
        ["/NH", "/FO", "CSV"], { timeout: 3_000, windowsHide: true })
      : await run("ps", ["-A", "-o", "comm="], { timeout: 3_000 });
    return channels.filter(channel => windows
      ? stdout.toLowerCase().includes('"' + channel + '.exe",')
      : stdout.split(/\r?\n/u).some(line => path.basename(line.trim()) === channel));
  } catch {
    return [];
  }
}

function browserEnvironment() {
  const allowed = ["LOCALAPPDATA", "APPDATA", "USERPROFILE", "ProgramFiles", "ProgramFiles(x86)",
    "ProgramW6432", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"];
  return Object.fromEntries(allowed.flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
}

export async function startOfficialPlaywrightClient(args, signal, { cwd, environment = {} }) {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
  ]);
  signal.throwIfAborted();
  const entry = path.join(path.dirname(require.resolve("@playwright/mcp/package.json")), "cli.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, ...args],
    cwd,
    env: { ...browserEnvironment(), ...environment },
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
  return hasBrowserError(result, "Playwright Extension not found in ")
    || hasBrowserError(result, `"${browser}" executable not found.`);
}

function unavailableBrowser(result, browser) {
  return hasBrowserError(result, `Chromium distribution '${browser}' is not found`);
}

function status(session) {
  if (!session) return { state: "disconnected" };
  const { state, route, browser, group, error } = session;
  return { state, route, browser, group: route === "extension" ? group : null, ...(error && { error }) };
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
  #stop = null;
  #accepting = true;

  constructor({ dataDir, startClient = startOfficialPlaywrightClient, listOpenChannels = openChannels } = {}) {
    this.directory = path.join(dataDir, "playwright-mcp");
    this.startClient = startClient;
    this.listOpenChannels = listOpenChannels;
  }

  async manage(context, { action, browser = "auto" }) {
    assertCaller(context);
    if (!["connect", "status", "tools", "disconnect"].includes(action)) throw new Error("Unknown browser session action");
    if (!["auto", "chrome", "msedge", "separate"].includes(browser)) throw new Error("Unknown browser choice");
    if (!this.#accepting) throw new Error("Browser sessions are stopping");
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
    if (session && session.state !== "failed") {
      if (browser !== "auto" && browser !== session.requestedBrowser) {
        throw new Error("Disconnect the existing Stream browser before choosing a different browser");
      }
      return status(session);
    }
    const streamKey = createHash("sha256").update(context.streamId).digest("hex");
    const label = String(context.streamName || "Stream").replace(/[\0-\x1f\x7f]/gu, " ").trim().slice(0, 45);
    session = {
      state: "connecting",
      requestedBrowser: browser,
      group: "Hub · " + label + " · " + streamKey.slice(0, 8),
      output: path.join(this.directory, streamKey),
      controller: new AbortController(),
    };
    this.#sessions.set(context.streamId, session);
    session.connecting = this.#connect(session).catch(async error => {
      try {
        await closeClient(session);
      } catch (closeError) {
        error = closeError;
      } finally {
        if (session.state !== "disconnecting") {
          session.state = "failed";
          session.error = error.message;
        }
      }
    });
    return status(session);
  }

  async call(context, { name, arguments: args = {} }) {
    assertCaller(context);
    const session = this.#sessions.get(context.streamId);
    if (!this.#accepting || session?.state !== "ready") {
      return {
        isError: true,
        content: [{ type: "text", text: session?.state === "connecting"
          ? "Browser connection is pending. In Chrome or Edge, confirm the official Playwright connection, then check browser session status."
          : "No ready browser session for this Stream. Connect or check the browser session status first." }],
      };
    }
    if (!session.tools.some(tool => tool.name === name)) throw new Error("Unsupported Playwright browser tool");
    if (session.busy) throw new Error("This Stream already has a browser action in progress");
    session.busy = true;
    try {
      return await session.client.callTool({ name, arguments: args }, undefined, {
        timeout: 45_000, signal: session.controller.signal,
      });
    } finally {
      session.busy = false;
    }
  }

  async #connect(session) {
    const signal = session.controller.signal;
    await mkdir(session.output, { recursive: true });
    const open = session.requestedBrowser === "separate" ? [] : await this.listOpenChannels();
    const requested = session.requestedBrowser;
    const preferred = requested === "auto" ? open : open.filter(browser => browser === requested);
    const routes = [
      ...preferred.map(browser => ({ browser, route: "extension" })),
      ...["msedge", "chrome"].map(browser => ({ browser, route: "separate" })),
    ];
    for (const { browser, route } of routes) {
      signal.throwIfAborted();
      Object.assign(session, { route, browser });
      const args = [
        "--browser=" + browser, "--output-dir=" + session.output,
        "--timeout-navigation=30000",
        ...(route === "extension" ? ["--extension", "--session-name=" + session.group] : ["--isolated"]),
      ];
      const client = await this.startClient(args, signal, { cwd: session.output });
      session.client = client;
      signal.throwIfAborted();
      client.onclose = () => {
        if (session.client === client && session.state === "ready") {
          session.state = "failed";
          session.error = "Playwright disconnected. Reconnect and select the existing group if available.";
        }
      };
      const options = { timeout: 8_000, signal };
      const { tools } = await client.listTools({}, options);
      const result = await client.callTool({ name: "browser_tabs", arguments: { action: "list" } }, undefined, {
        timeout: route === "extension" ? 120_000 : 40_000, signal,
      });
      signal.throwIfAborted();
      if (result.isError !== true) {
        session.tools = tools.filter(tool => tabTools.has(tool.name));
        session.state = "ready";
        return;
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
        throw error;
      }
    })();
    return session.disconnecting;
  }

  stop() {
    this.#accepting = false;
    this.#stop ??= Promise.all(
      [...this.#sessions].map(([key, session]) => this.#disconnect(key, session)),
    );
    return this.#stop;
  }

  async resume() {
    await this.#stop;
    this.#stop = null;
    this.#accepting = true;
  }
}
