import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { configuredRuntimeDataDir, runtimeLayout } from "../filesystem/runtime-layout.mjs";
import { LOCAL_WINDOW_ORIGIN, localBrowserEntryProof } from "../network/loopback-web-access.mjs";
import { callDesktopControl } from "./desktop-control.mjs";

export const CHROMIUM_DESKTOP_SHORTCUT_PROOF = ".agent-hub-desktop-window-shortcut.sha256";
export const CHROMIUM_FIRST_OPEN_PENDING = "\nopen-on-ready\n";
const execute = promisify(execFile);

async function mightHavePendingFirstOpen(runtimeRoot) {
  const file = await lstat(path.join(runtimeRoot, CHROMIUM_DESKTOP_SHORTCUT_PROOF)).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  return file?.isFile() && file.size === 64 + CHROMIUM_FIRST_OPEN_PENDING.length;
}

export async function notifyChromiumAppFirstOpen(runtimeRoot, releaseId) {
  if (!await mightHavePendingFirstOpen(runtimeRoot)) return;
  await callDesktopControl("open-chromium-app", { firstOpen: true, expectedReleaseId: releaseId },
    { runtimeRoot, timeoutMs: 1000 });
}

export async function claimChromiumAppFirstOpen(runtimeRoot) {
  const launcher = process.env.AGENT_HUB_LAUNCHER;
  if (!launcher || !await mightHavePendingFirstOpen(runtimeRoot)) return false;
  try {
    await execute(launcher, ["--claim-chromium-app-first-open"], { windowsHide: true, timeout: 5000 });
    return true;
  } catch (error) {
    if (error.code !== 2) throw error;
    return false;
  }
}

export function chromiumAppSession({ host, port, readSecret,
  brand = async context => (await import("./embedded-chromium.mjs")).brandChromiumApp(context),
}) {
  const hub = new URL(`http://${host === "::1" ? "[::1]" : host}:${port}/`);
  const sessionUrl = new URL("/api/local-session", hub).href;
  const requestOptions = { maxRedirects: 0, timeout: 5000 };

  async function authenticate(context, signal) {
    const challenge = randomBytes(16).toString("hex");
    const secret = await readSecret();
    const expected = localBrowserEntryProof(secret, challenge);
    const health = await fetch(new URL("/health", hub), {
      headers: { "X-Agent-Hub-Entry-Challenge": challenge },
      redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(750), ...(signal ? [signal] : [])]),
    });
    await health.body?.cancel();
    if (!health.ok || !expected || health.headers.get("X-Agent-Hub-Entry-Proof") !== expected) {
      throw new Error("The local Agent Hub listener did not prove readiness");
    }
    // Use the existing local session endpoint and Chromium's cookie jar. The
    // bootstrap secret never appears in a browser URL, history or tool result.
    const session = await context.request.post(sessionUrl, {
      ...requestOptions, headers: { Authorization: `local ${secret}` }, data: {},
    });
    const authenticated = session.ok();
    await session.dispose();
    if (!authenticated) throw new Error("Could not establish the local Agent Hub session");
    signal?.throwIfAborted();
  }

  async function load(page, reload = false) {
    const options = { waitUntil: "domcontentloaded" };
    const response = reload ? await page.reload(options) : await page.goto(hub.href, options);
    if (!response?.ok() || new URL(page.url()).origin !== hub.origin) throw new Error("The Agent Hub window did not load");
  }

  return {
    async prepare(context, page, signal) {
      await authenticate(context, signal);
      await load(page);
      await brand(context);
    },
    async restoreSession(context, page) {
      const session = await context.request.head(sessionUrl, requestOptions);
      const status = session.status();
      await session.dispose();
      if (status === 204) {
        if (new URL(page.url()).origin !== hub.origin) await load(page);
        return;
      }
      if (status !== 401) throw new Error("Could not check the local Agent Hub session");
      await authenticate(context);
      await load(page, new URL(page.url()).origin === hub.origin);
    },
  };
}

export async function openChromiumPanel(runtimeRoot, { origin = LOCAL_WINDOW_ORIGIN, brand, launch } = {}) {
  const { brandChromiumApp, launchEmbeddedChromium, waitForEmbeddedChromiumExit } = await import("./embedded-chromium.mjs");
  const layout = runtimeLayout(runtimeRoot);
  const dataDir = await configuredRuntimeDataDir(layout).catch(() => layout.dataDir);
  const context = await (launch ?? launchEmbeddedChromium)(path.join(layout.dataDir, "chromium-panel"),
    new AbortController().signal, path.join(dataDir, "embedded-browser", "browsers"),
    { mode: "headed", app: true });
  try {
    const [page] = context.pages();
    if (!page || context.pages().length !== 1) throw new Error("Chromium did not start one panel window");
    const closed = Promise.race([once(context, "close"), once(page, "close")]);
    const response = await page.goto(new URL("/", origin).href, { waitUntil: "domcontentloaded", timeout: 10_000 });
    if (!response?.ok() || new URL(page.url()).origin !== origin) throw new Error("The local Agent Hub panel did not load");
    await (brand ?? brandChromiumApp)(context, { panel: true });
    await closed;
  } finally {
    await context.close();
    await waitForEmbeddedChromiumExit(context);
  }
}

async function tryOpenReadyChromiumApp(runtimeRoot) {
  try {
    const health = await callDesktopControl("runtime-health", {}, { runtimeRoot, timeoutMs: 1000 });
    if (!health?.ready) return false;
    const result = await callDesktopControl("open-chromium-app", {}, { runtimeRoot, timeoutMs: 11 * 60_000 });
    return result?.state === "ready";
  } catch {
    return false;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [runtimeRoot, mode] = process.argv.slice(2);
  try {
    // Recovery may finish while the independent panel worker is starting.
    if (!await tryOpenReadyChromiumApp(runtimeRoot)) {
      if (mode === "--panel") await openChromiumPanel(runtimeRoot);
      else process.exitCode = 2;
    }
  } catch {
    process.exitCode = 2;
  }
}
