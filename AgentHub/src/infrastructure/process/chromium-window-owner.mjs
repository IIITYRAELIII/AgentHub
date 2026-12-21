import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CodexEmbeddedBrowser } from "../../providers/codex/codex-embedded-browser.mjs";
import { miniAppSettings } from "../filesystem/config.mjs";
import { configuredRuntimeDataDir, runtimeLayout } from "../filesystem/runtime-layout.mjs";
import { LOCAL_WINDOW_ORIGIN } from "../network/loopback-web-access.mjs";
import { callDesktopControl, DesktopControlServer } from "./desktop-control.mjs";
import { brandChromiumApp, launchEmbeddedChromium } from "./embedded-chromium.mjs";
import { instanceLockIsHeld } from "./instance-lock.mjs";
import { chromiumAppSession } from "./open-chromium-app.mjs";

const execute = promisify(execFile);
const unavailableProbesBeforePanel = 5;
const windowRoot = root => path.join(root, "chromium-window");
const unavailable = () => ({ route: "hub", state: "idle", mode: null });

export function chromiumWindowClient(runtimeRoot) {
  async function send(action, context, args) {
    const { provider, workspaceId, streamId } = context;
    try {
      return await callDesktopControl(action, { caller: { provider, workspaceId, streamId }, args },
        { runtimeRoot: windowRoot(runtimeRoot), timeoutMs: action === "browser-call" ? 65_000 : 10_000 });
    } catch (error) {
      if (!["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE"].includes(error.code)) throw error;
      if (action === "browser-session") return unavailable();
      throw new Error("The Agent Hub window is not ready");
    }
  }

  return {
    manage: (context, args) => send("browser-session", context, args),
    call: (context, args) => send("browser-call", context, args),
    async openApp() {
      try {
        await execute(runtimeLayout(runtimeRoot).launcherFile, ["--open-owned-chromium-app"],
          { windowsHide: true, timeout: 11 * 60_000 + 5_000 });
        return { route: "hub", state: "ready", mode: "headed" };
      } catch {
        return { route: "hub", state: "failed", mode: null, error: "Could not open the Agent Hub window." };
      }
    },
  };
}

async function currentHub(layout, signal) {
  try {
    const config = JSON.parse((await readFile(layout.configFile, "utf8")).replace(/^\uFEFF/u, ""));
    const settings = miniAppSettings(config.miniApp, { configDirectory: layout.root });
    if (!settings.enabled) return { state: "disabled" };
    const target = chromiumAppSession({ ...settings,
      readSecret: async () => (await readFile(path.join(layout.root, "local-web.secret"), "utf8")).trim(),
    });
    const observed = await target.observeInstance(signal);
    return observed ? { target, dataDir: path.resolve(layout.root, config.dataDir ?? "data"), ...observed } : null;
  } catch {
    return null;
  }
}

async function openPanel(page, origin, signal) {
  const deadline = performance.now() + 15_000;
  do {
    signal.throwIfAborted();
    try {
      const probe = await fetch(new URL("/hub", origin), { method: "HEAD", redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(750)]) });
      if (probe.status === 204 && probe.headers.get("X-Agent-Hub-Panel") === "1") {
        const response = await page.goto(origin + "/", { waitUntil: "domcontentloaded", timeout: 5000 });
        if (response?.ok() && new URL(page.url()).origin === origin) return;
      }
    } catch {
      // The independent panel may still be starting.
    }
    await delay(250, undefined, { signal });
  } while (performance.now() < deadline);
  throw new Error("The independent Agent Hub panel did not respond");
}

export async function runChromiumWindow(runtimeRoot, { panelOrigin = LOCAL_WINDOW_ORIGIN,
  ready = () => {}, record = () => {},
  launch = launchEmbeddedChromium, brand = brandChromiumApp,
} = {}) {
  const layout = runtimeLayout(runtimeRoot);
  const dataDir = await configuredRuntimeDataDir(layout);
  const controller = new AbortController();
  const { signal } = controller;
  const admitted = new Set();
  let selectedHub = null;
  let unavailableProbes = 0;
  let savedRoute = null;
  let panelDisplayed = false;
  let sessionConfirmed = false;
  let context, page, phase = "launch";
  let syncing;

  function synchronize(actionSignal, reopening = false) {
    if (reopening && syncing) return syncing.catch(() => {}).then(() => synchronize(actionSignal, true));
    syncing ??= selectPage(actionSignal, reopening).finally(() => { syncing = null; });
    return syncing;
  }

  async function selectPage(actionSignal, reopening) {
    const observation = await currentHub(layout, actionSignal);
    const webDisabled = observation?.state === "disabled";
    const hub = webDisabled ? null : observation;
    actionSignal.throwIfAborted();
    if (hub) unavailableProbes = 0;
    else if (selectedHub) {
      unavailableProbes = Math.min(unavailableProbes + 1, unavailableProbesBeforePanel);
      let keepPage = unavailableProbes < unavailableProbesBeforePanel;
      if (!keepPage && !webDisabled && selectedHub.state === "starting"
        && new URL(page.url()).origin === selectedHub.target.origin) {
        // A slow or inconclusive probe keeps the last confirmed startup
        // screen while Web is configured, without granting any access.
        keepPage = await instanceLockIsHeld(selectedHub.dataDir,
          AbortSignal.any([actionSignal, AbortSignal.timeout(750)])).catch(() => true);
        actionSignal.throwIfAborted();
      }
      if (keepPage) {
        if (reopening) return { refreshError: new Error("The local Agent Hub listener did not prove readiness") };
        return;
      }
    }
    const sameListener = hub && selectedHub?.instance === hub.instance && selectedHub.target.origin === hub.target.origin;
    const sameStartup = sameListener && hub.state === "starting" && selectedHub.state === "starting"
      && new URL(page.url()).origin === hub.target.origin;
    if (sameStartup || (sameListener && hub.state === "ready" && sessionConfirmed)) {
      if (reopening && sessionConfirmed) {
        sessionConfirmed = false;
        phase = "hub-session";
        await Promise.allSettled([...admitted]);
        actionSignal.throwIfAborted();
        try {
          await hub.target.restoreSession(context, page);
        } catch (error) {
          if (!actionSignal.aborted) record(phase, error);
          return { refreshError: error };
        }
        sessionConfirmed = true;
      }
      return;
    }
    if (!hub && panelDisplayed && new URL(page.url()).origin === panelOrigin) return;
    sessionConfirmed = false;
    await Promise.allSettled([...admitted]);
    actionSignal.throwIfAborted();
    const pageOrigin = new URL(page.url()).origin;
    if (selectedHub?.state === "ready" && pageOrigin === selectedHub.target.origin) savedRoute = page.url();
    if (hub) {
      const { target, state, instance } = hub;
      phase = state === "starting" ? "hub-startup" : "hub-session";
      if (state === "ready" && sameListener && selectedHub.state === "starting" && pageOrigin === target.origin) {
        await target.finishStartup(context, page, instance, actionSignal);
        const confirmed = await target.observeInstance(actionSignal);
        if (confirmed?.state !== "ready" || confirmed.instance !== instance) return;
      } else {
        const route = savedRoute && new URL(savedRoute).origin === target.origin ? savedRoute : null;
        await target.enter(context, page, route, actionSignal,
          state === "starting" ? { startingInstance: instance } : undefined);
      }
      selectedHub = hub;
      panelDisplayed = false;
      sessionConfirmed = state === "ready";
    } else {
      phase = "panel";
      await openPanel(page, panelOrigin, actionSignal);
      selectedHub = null;
      panelDisplayed = true;
    }
  }

  const browser = new CodexEmbeddedBrowser({
    dataDir,
    launch: async (directory, launchSignal, options) => {
      try {
        return await launch(directory, launchSignal, path.join(dataDir, "embedded-browser", "browsers"), options);
      } catch (error) {
        record("launch", error);
        throw error;
      }
    },
    app: {
      async prepare(openedContext, openedPage, launchSignal) {
        context = openedContext;
        page = openedPage;
        page.once("close", () => controller.abort());
        context.once("close", () => controller.abort());
        try {
          await synchronize(launchSignal).catch(async error => {
            if (phase !== "hub-startup" || launchSignal.aborted) throw error;
            record(phase, error);
            phase = "panel";
            await openPanel(openedPage, panelOrigin, launchSignal);
            panelDisplayed = true;
          });
          phase = "brand";
          await brand(context, { panel: true });
        } catch (error) {
          record(phase, error);
          throw error;
        }
      },
    },
  });
  const control = new DesktopControlServer({ runtimeRoot: windowRoot(layout.root), handler: async ({ action, params }) => {
    if (action === "refresh-window") {
      // The poll may share the same probe. Only the shortcut receives its refresh failure.
      const outcome = await synchronize(signal, true);
      if (outcome) throw outcome.refreshError;
      return { refreshed: true };
    }
    if (action !== "browser-session" && action !== "browser-call") throw new Error("Unknown Chromium window action");
    if (!sessionConfirmed || unavailableProbes > 0) {
      if (action === "browser-session") return unavailable();
      throw new Error("The Agent Hub window does not have a confirmed Hub session");
    }
    const result = action === "browser-session" ? browser.manage(params.caller, params.args)
      : browser.call(params.caller, params.args);
    admitted.add(result);
    void result.then(() => admitted.delete(result), () => admitted.delete(result));
    return result;
  } });
  try {
    const result = await browser.openApp();
    if (result.state !== "ready") throw new Error("Could not start the owned Agent Hub window");
    await control.start();
    ready();
    while (!signal.aborted) {
      await delay(750, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
      if (signal.aborted) break;
      try { await synchronize(signal); }
      catch (error) {
        if (!signal.aborted) {
          // Keep the last confirmed presentation so probe grace still applies.
          sessionConfirmed = false;
          record(phase, error);
        }
      }
    }
  } finally {
    await control.close();
    await browser.stop();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const runtimeRoot = process.argv[2];
  if (process.argv[3] === "--refresh") {
    const started = performance.now();
    try {
      await callDesktopControl("refresh-window", {}, { runtimeRoot: windowRoot(runtimeRoot), timeoutMs: 40_000 });
    } catch (error) {
      await writeWindowFailure(windowRoot(runtimeRoot), windowFailure("refresh", error), started);
      process.exitCode = 2;
    }
  } else {
    await runWorker(runtimeRoot, process.argv[3] ?? LOCAL_WINDOW_ORIGIN);
  }
}

function windowFailure(stage, error) {
  const code = error?.code;
  return { stage, code: typeof code === "string" && /^[A-Z0-9_]{2,64}$/u.test(code) ? code : "FAILED" };
}

function writeWindowFailure(directory, event, started) {
  const attempt = process.env.AGENT_HUB_CHROMIUM_OPEN_ATTEMPT;
  return writeFile(path.join(directory, "last-failure.json"), JSON.stringify({
    ...event, elapsedMs: Math.round(performance.now() - started),
    ...(/^[0-9a-f]{32}$/u.test(attempt ?? "") ? { attempt } : {}),
  }) + "\n").catch(() => {});
}

async function runWorker(runtimeRoot, panelOrigin) {
  const started = performance.now();
  const directory = windowRoot(runtimeRoot);
  await mkdir(directory, { recursive: true });
  let previous = "";
  let diagnostics = Promise.resolve();
  function record(stage, error) {
    const event = windowFailure(stage, error);
    const identity = JSON.stringify(event);
    if (previous === identity) return;
    previous = identity;
    diagnostics = diagnostics.then(() => writeWindowFailure(directory, event, started));
  }
  try {
    await runChromiumWindow(runtimeRoot, {
      panelOrigin, record,
      ready: () => process.stdout.write("chromium-panel-ready\n"),
    });
  } catch (error) {
    if (!previous) record("worker", error);
    process.exitCode = 2;
  }
  await diagnostics;
}
