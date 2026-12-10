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

const documentRedirectStatuses = new Set([301, 302, 303, 307, 308]);
const decodedDocumentHeaders = new Set(["content-encoding", "content-length", "transfer-encoding"]);

async function navigateWithoutReplacingOnFailure(context, page, target, requestOptions, navigate) {
  const session = await context.newCDPSession(page);
  try {
    const { frameTree } = await session.send("Page.getFrameTree");
    const documentUrl = target.href.split("#", 1)[0];
    const navigationRequests = new Set();
    let refused = false;
    async function relayDocument({ request, requestId }) {
      let response;
      try {
        const url = new URL(request.url);
        if (url.origin !== target.origin) throw new Error("The document request left the Hub origin");
        // This is the intercepted navigation's only GET. The browser receives
        // the very same response only after its network transfer completes.
        response = await context.request.get(url.href, { ...requestOptions, headers: request.headers });
        const status = response.status();
        const location = response.headers().location?.trim();
        const redirect = documentRedirectStatuses.has(status) && location
          && new URL(location, url).origin === target.origin;
        if (!response.ok() && !redirect) throw new Error("The Hub refused the document request");
        const body = await response.body();
        // APIRequestContext has already decoded and de-framed the HTTP body.
        const responseHeaders = response.headersArray()
          .filter(({ name }) => !decodedDocumentHeaders.has(name.toLowerCase()));
        await session.send("Fetch.fulfillRequest", {
          requestId, responseCode: status, responseHeaders, body: body.toString("base64"),
        });
      } catch {
        refused = true;
        // ERR_ABORTED leaves the currently displayed document in place.
        await session.send("Fetch.failRequest", { requestId, errorReason: "Aborted" }).catch(() => {});
      } finally {
        await response?.dispose().catch(() => {});
      }
    }
    session.on("Fetch.requestPaused", event => {
      const { request, requestId } = event;
      const isNavigation = event.frameId === frameTree.frame.id && request.method === "GET"
        && (navigationRequests.has(event.redirectedRequestId) || request.url.split("#", 1)[0] === documentUrl);
      if (isNavigation) {
        navigationRequests.add(requestId);
        void relayDocument(event);
      } else {
        void session.send("Fetch.continueRequest", { requestId }).catch(() => {});
      }
    });
    await session.send("Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Request" }] });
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
      ? navigateWithoutReplacingOnFailure(context, page, reload ? current : target, requestOptions, navigate)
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
