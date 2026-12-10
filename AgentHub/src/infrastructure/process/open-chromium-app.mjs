import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { localBrowserEntryProof } from "../network/loopback-web-access.mjs";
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

function entryFailure(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

async function entryOperation(code, run) {
  try {
    return await run();
  } catch (error) {
    const failureCode = error?.name === "TimeoutError" ? code + "_TIMEOUT" : code + "_FAILED";
    throw entryFailure(failureCode, error instanceof Error ? error.message : "The local Agent Hub request failed", error);
  }
}

async function navigateWithoutReplacingOnFailure(context, page, target, navigate) {
  const session = await context.newCDPSession(page);
  try {
    const { frameTree } = await session.send("Page.getFrameTree");
    const documentUrl = target.href.split("#", 1)[0];
    const navigationRequests = new Set();
    let refused = false;
    session.on("Fetch.requestPaused", event => {
      const { request, requestId, responseStatusCode, responseErrorReason } = event;
      const isNavigation = event.frameId === frameTree.frame.id
        && (navigationRequests.has(event.redirectedRequestId)
          || (request.method === "GET" && request.url.split("#", 1)[0] === documentUrl));
      if (isNavigation) navigationRequests.add(requestId);
      const foreignDocument = responseStatusCode >= 200 && responseStatusCode < 300
        && new URL(request.url).origin !== target.origin;
      if (isNavigation && (responseErrorReason || responseStatusCode >= 400 || foreignDocument)) {
        refused = true;
        // ERR_ABORTED leaves the currently displayed document in place.
        void session.send("Fetch.failRequest", { requestId, errorReason: "Aborted" }).catch(() => {});
        return;
      }
      void session.send("Fetch.continueRequest", { requestId }).catch(() => {});
    });
    await session.send("Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Response" }] });
    try {
      return await navigate();
    } catch (error) {
      if (refused) return null;
      throw error;
    }
  } finally {
    await session.detach().catch(() => {});
  }
}

export function chromiumAppSession({ host, port, readSecret,
  brand = async context => (await import("./embedded-chromium.mjs")).brandChromiumApp(context),
}) {
  const hub = new URL(`http://${host === "::1" ? "[::1]" : host}:${port}/`);
  const sessionUrl = new URL("/api/local-session", hub).href;
  const requestOptions = { maxRedirects: 0, timeout: 5000 };

  async function proveReady(secret, signal, method = "HEAD") {
    const challenge = randomBytes(16).toString("hex");
    const expected = localBrowserEntryProof(secret, challenge);
    const health = await fetch(new URL("/health", hub), {
      method, headers: { "X-Agent-Hub-Entry-Challenge": challenge },
      redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(750), ...(signal ? [signal] : [])]),
    });
    if (!health.ok || !expected || health.headers.get("X-Agent-Hub-Entry-Proof") !== expected) {
      await health.body?.cancel();
      return null;
    }
    const instance = health.headers.get("X-Agent-Hub-Entry-Instance");
    if (instance) {
      await health.body?.cancel();
      return instance;
    }
    if (method === "HEAD") return proveReady(secret, signal, "GET");
    // Older installed releases support the proof without the instance header.
    const body = await health.json().catch(() => null);
    return body?.startup?.startedAtMs ? String(body.startup.startedAtMs) : "legacy";
  }

  async function authenticate(context, signal) {
    const secret = await entryOperation("HUB_ENTRY_SECRET_READ", readSecret);
    if (!await entryOperation("HUB_ENTRY_READY_REQUEST", () => proveReady(secret, signal))) {
      throw entryFailure("HUB_ENTRY_READY_UNPROVEN", "The local Agent Hub listener did not prove readiness");
    }
    // Use the existing local session endpoint and Chromium's cookie jar. The
    // bootstrap secret never appears in a browser URL, history or tool result.
    const session = await entryOperation("HUB_SESSION_OPEN", () => context.request.post(sessionUrl, {
      ...requestOptions, headers: { Authorization: `local ${secret}` }, data: {},
    }));
    const authenticated = session.ok();
    await session.dispose();
    if (!authenticated) throw entryFailure("HUB_SESSION_OPEN_REJECTED", "Could not establish the local Agent Hub session");
    signal?.throwIfAborted();
  }

  async function load(context, page, reload = false, target = hub) {
    const options = { waitUntil: "domcontentloaded" };
    const current = new URL(page.url());
    const navigate = async () => {
      if (reload || current.href === target.href) return page.reload(options);
      const navigation = await page.goto(target.href, options);
      // A fragment-only navigation has no response from the current Hub listener.
      if (navigation === null && page.url() === target.href) return page.reload(options);
      return navigation;
    };
    const response = await entryOperation("HUB_PAGE_NAVIGATION", () => current.origin === hub.origin
      ? navigateWithoutReplacingOnFailure(context, page, reload ? current : target, navigate)
      : navigate());
    if (!response?.ok() || new URL(page.url()).origin !== hub.origin) {
      throw entryFailure("HUB_PAGE_NOT_LOADED", "The Agent Hub window did not load");
    }
  }

  return {
    origin: hub.origin,
    async readyInstance(signal) {
      return proveReady(await readSecret(), signal);
    },
    async enter(context, page, target, signal) {
      const url = target ? new URL(target) : hub;
      if (url.origin !== hub.origin) throw new Error("The saved Hub route belongs to a different listener");
      await authenticate(context, signal);
      await load(context, page, false, url);
    },
    async prepare(context, page, signal) {
      await authenticate(context, signal);
      await load(context, page);
      await brand(context);
    },
    async restoreSession(context, page) {
      const session = await entryOperation("HUB_SESSION_CHECK", () => context.request.head(sessionUrl, requestOptions));
      const status = session.status();
      await session.dispose();
      if (status === 204) {
        if (new URL(page.url()).origin !== hub.origin) await load(context, page);
        return;
      }
      if (status !== 401) throw entryFailure("HUB_SESSION_CHECK_REJECTED", "Could not check the local Agent Hub session");
      await authenticate(context);
      await load(context, page, new URL(page.url()).origin === hub.origin);
    },
  };
}

export async function tryOpenReadyChromiumApp(runtimeRoot) {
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
  if (!await tryOpenReadyChromiumApp(process.argv[2])) process.exitCode = 2;
}
