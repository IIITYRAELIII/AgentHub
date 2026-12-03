import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { miniAppSettings } from "../../infrastructure/filesystem/config.mjs";
import { localBrowserEntryProof, localWebAccessUrl } from "../../infrastructure/network/loopback-web-access.mjs";
import { observeLocalRuntime } from "../../runtime/local-window-control.mjs";

export async function browserEntry(layout, panelOrigin, readLocalSecret) {
  try {
    if ((await observeLocalRuntime(layout.root)).state !== "ready") return "/";
    const config = JSON.parse(await readFile(layout.configFile, "utf8"));
    const settings = miniAppSettings(config.miniApp, { configDirectory: layout.root });
    const hubHost = settings.host === "::1" ? "[::1]" : settings.host;
    const hub = new URL("http://" + hubHost + ":" + settings.port + "/");
    const challenge = randomBytes(16).toString("hex");
    const secret = await readLocalSecret();
    const expected = localBrowserEntryProof(secret, challenge);
    if (!expected || hub.origin === panelOrigin) return "/";
    const health = await fetch(new URL("/health", hub), {
      headers: { "X-Agent-Hub-Entry-Challenge": challenge },
      redirect: "error", signal: AbortSignal.timeout(750),
    });
    const confirmed = health.ok && health.headers.get("X-Agent-Hub-Entry-Proof") === expected;
    await health.body?.cancel();
    return confirmed ? localWebAccessUrl(hub, secret) : "/";
  } catch {
    return "/";
  }
}
