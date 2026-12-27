import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { LOCAL_SESSION_COOKIE, localBrowserEntryProof } from "../network/loopback-web-access.mjs";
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

  async function probeInstance(secret, signal, method = "HEAD") {
    const challenge = randomBytes(16).toString("hex");
    const expected = localBrowserEntryProof(secret, challenge);
    const health = await fetch(new URL("/health", hub), {
      method, headers: { "X-Agent-Hub-Entry-Challenge": challenge },
      redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(750), ...(signal ? [signal] : [])]),
    });
    const instance = health.headers.get("X-Agent-Hub-Entry-Instance");
    if (health.ok && expected && health.headers.get("X-Agent-Hub-Entry-Proof") === expected) {
      if (instance) {
        await health.body?.cancel();
        return { instance, state: "ready" };
      }
      if (method === "HEAD") return probeInstance(secret, signal, "GET");
      // Older installed releases support the proof without the instance header.
      const body = await health.json().catch(() => null);
      return { instance: body?.startup?.startedAtMs ? String(body.startup.startedAtMs) : "legacy", state: "ready" };
    }
    await health.body?.cancel();
    const startupProof = localBrowserEntryProof(secret, challenge, { startingInstance: instance });
    return health.ok && startupProof && health.headers.get("X-Agent-Hub-Starting-Proof") === startupProof
      ? { instance, state: "starting" } : null;
  }

  async function verifiedEntry(signal, { startingInstance, readyInstance } = {}) {
    const secret = await entryOperation("HUB_ENTRY_SECRET_READ", readSecret);
    const entry = await entryOperation("HUB_ENTRY_READY_REQUEST", () => probeInstance(secret, signal));
    if (startingInstance) {
      // The exact listener may finish startup before the session is established.
      if (entry?.instance !== startingInstance) {
        throw entryFailure("HUB_ENTRY_START_UNPROVEN", "The local Agent Hub listener did not confirm the same startup");
      }
    } else if (entry?.state !== "ready" || (readyInstance && entry.instance !== readyInstance)) {
      throw entryFailure("HUB_ENTRY_READY_UNPROVEN", "The local Agent Hub listener did not prove readiness");
    }
    return { secret, entry };
  }

  async function authenticate(context, signal, options = {}) {
    const { startingInstance, readyInstance } = options;
    const { secret, entry } = await verifiedEntry(signal, options);
    // Use the existing local session endpoint and Chromium's cookie jar. The
    // bootstrap secret never appears in a browser URL, history or tool result.
    const headers = { Authorization: `local ${secret}` };
    if (entry.state === "starting") headers["X-Agent-Hub-Starting-Instance"] = entry.instance;
    else if (startingInstance || readyInstance) headers["X-Agent-Hub-Ready-Instance"] = entry.instance;
    const session = await entryOperation("HUB_SESSION_OPEN", () => context.request.post(sessionUrl, {
      ...requestOptions, headers, data: {},
    }));
    const authenticated = session.ok();
    await session.dispose();
    if (!authenticated) throw entryFailure("HUB_SESSION_OPEN_REJECTED", "Could not establish the local Agent Hub session");
    signal?.throwIfAborted();
    return entry.state;
  }

  async function load(context, page, reload = false, target = hub, { startup = false, preserveDocument = false } = {}) {
    // The verified startup document can already be visible while its
    // subresources still depend on the starting listener.
    const options = { waitUntil: startup ? "commit" : "domcontentloaded" };
    const current = new URL(page.url());
    const protectDocument = current.origin === hub.origin || (preserveDocument && current.href !== "about:blank");
    const navigate = async () => {
      if (reload || current.href === target.href) return page.reload(options);
      const navigation = await page.goto(target.href, options);
      // A fragment-only navigation has no response from the current Hub listener.
      if (navigation === null && page.url() === target.href) return page.reload(options);
      return navigation;
    };
    const response = await entryOperation("HUB_PAGE_NAVIGATION", () => protectDocument
      ? navigateWithoutReplacingOnFailure(context, page, reload ? current : target, requestOptions, navigate)
      : navigate());
    if (!response?.ok() || new URL(page.url()).origin !== hub.origin) {
      throw entryFailure("HUB_PAGE_NOT_LOADED", "The Agent Hub window did not load");
    }
  }

  return {
    origin: hub.origin,
    async agentSession(cookie) {
      const { secret, entry } = await verifiedEntry();
      const request = (method, headers, body) => fetch(sessionUrl, {
        method, headers, body, redirect: "error", signal: AbortSignal.timeout(requestOptions.timeout),
      });
      if (cookie) {
        const check = await request("HEAD", { Cookie: cookie });
        await check.body?.cancel();
        if (check.status === 204) return cookie;
      }
      const response = await request("POST", {
        Authorization: `local ${secret}`,
        "Content-Type": "application/json",
        ...(entry.instance !== "legacy" && { "X-Agent-Hub-Ready-Instance": entry.instance }),
      }, "{}");
      const sessionCookie = response.headers.getSetCookie().find(value =>
        value.startsWith(`${LOCAL_SESSION_COOKIE}=`))?.split(";", 1)[0];
      await response.body?.cancel();
      if (!response.ok || !sessionCookie) {
        throw entryFailure("HUB_SESSION_OPEN_REJECTED", "Could not establish the local Agent Hub session");
      }
      return sessionCookie;
    },
    async observeInstance(signal) {
      return probeInstance(await readSecret(), signal);
    },
    async readyInstance(signal) {
      const entry = await probeInstance(await readSecret(), signal);
      return entry?.state === "ready" ? entry.instance : null;
    },
    async enter(context, page, target, signal, { startingInstance } = {}) {
      const url = target ? new URL(target) : hub;
      if (url.origin !== hub.origin) throw new Error("The saved Hub route belongs to a different listener");
      const sessionState = await authenticate(context, signal, { startingInstance });
      await load(context, page, false, url, {
        startup: sessionState === "starting", preserveDocument: Boolean(startingInstance),
      });
    },
    async prepare(context, page, signal) {
      await authenticate(context, signal);
      await load(context, page);
      await brand(context);
    },
    async finishStartup(context, page, instance, signal) {
      await entryOperation("HUB_PAGE_DOM_READY", () => page.waitForLoadState("domcontentloaded"));
      signal?.throwIfAborted();
      await authenticate(context, signal, { readyInstance: instance });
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
