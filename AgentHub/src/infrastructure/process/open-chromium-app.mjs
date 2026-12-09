import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { localBrowserEntryProof } from "../network/loopback-web-access.mjs";
import { callDesktopControl } from "./desktop-control.mjs";
import { brandChromiumApp } from "./embedded-chromium.mjs";

export function prepareChromiumApp({ host, port, readSecret }) {
  const hub = new URL(`http://${host === "::1" ? "[::1]" : host}:${port}/`);
  return async (context, page, signal) => {
    const challenge = randomBytes(16).toString("hex");
    const secret = await readSecret();
    const expected = localBrowserEntryProof(secret, challenge);
    const health = await fetch(new URL("/health", hub), {
      headers: { "X-Agent-Hub-Entry-Challenge": challenge },
      redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(750)]),
    });
    await health.body?.cancel();
    if (!health.ok || !expected || health.headers.get("X-Agent-Hub-Entry-Proof") !== expected) {
      throw new Error("The local Agent Hub listener did not prove readiness");
    }
    // Use the existing local session endpoint and Chromium's cookie jar. The
    // bootstrap secret never appears in a browser URL, history or tool result.
    const session = await context.request.post(new URL("/api/local-session", hub).href, {
      headers: { Authorization: `local ${secret}` }, data: {}, maxRedirects: 0, timeout: 5000,
    });
    const authenticated = session.ok();
    await session.dispose();
    if (!authenticated) throw new Error("Could not establish the local Agent Hub session");
    signal.throwIfAborted();
    const response = await page.goto(hub.href, { waitUntil: "domcontentloaded" });
    if (!response?.ok() || new URL(page.url()).origin !== hub.origin) throw new Error("The Agent Hub window did not load");
    await brandChromiumApp(context);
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
