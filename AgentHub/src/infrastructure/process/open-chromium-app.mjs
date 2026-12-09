import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { localBrowserEntryProof } from "../network/loopback-web-access.mjs";
import { callDesktopControl } from "./desktop-control.mjs";
import { brandChromiumApp } from "./embedded-chromium.mjs";

export function chromiumAppSession({ host, port, readSecret, brand = brandChromiumApp }) {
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
      if (status === 204) return;
      if (status !== 401) throw new Error("Could not check the local Agent Hub session");
      await authenticate(context);
      await load(page, new URL(page.url()).origin === hub.origin);
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const result = await callDesktopControl("open-chromium-app", {}, {
      runtimeRoot: process.argv[2], timeoutMs: 11 * 60_000,
    });
    if (result?.state !== "ready") process.exitCode = 2;
  } catch {
    process.exitCode = 2;
  }
}
