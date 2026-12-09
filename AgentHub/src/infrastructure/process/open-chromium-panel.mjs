import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configuredRuntimeDataDir, runtimeLayout } from "../filesystem/runtime-layout.mjs";
import { LOCAL_WINDOW_ORIGIN } from "../network/loopback-web-access.mjs";
import { brandChromiumApp, launchEmbeddedChromium, waitForEmbeddedChromiumExit } from "./embedded-chromium.mjs";
import { tryOpenReadyChromiumApp } from "./open-chromium-app.mjs";

export async function openChromiumPanel(runtimeRoot, { origin = LOCAL_WINDOW_ORIGIN,
  brand = brandChromiumApp, launch = launchEmbeddedChromium, onReady = () => {},
} = {}) {
  const layout = runtimeLayout(runtimeRoot);
  const dataDir = await configuredRuntimeDataDir(layout).catch(() => layout.dataDir);
  const context = await launch(path.join(layout.dataDir, "chromium-panel"),
    new AbortController().signal, path.join(dataDir, "embedded-browser", "browsers"),
    { mode: "headed", app: true });
  try {
    const [page] = context.pages();
    if (!page || context.pages().length !== 1) throw new Error("Chromium did not start one panel window");
    const closed = Promise.race([once(context, "close"), once(page, "close")]);
    const response = await page.goto(new URL("/", origin).href, { waitUntil: "domcontentloaded", timeout: 10_000 });
    if (!response?.ok() || new URL(page.url()).origin !== origin) throw new Error("The local Agent Hub panel did not load");
    await brand(context, { panel: true });
    if (page.isClosed()) throw new Error("The local Agent Hub panel closed before it could open");
    onReady();
    await closed;
  } finally {
    await context.close();
    await waitForEmbeddedChromiumExit(context);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const runtimeRoot = process.argv[2];
  try {
    // Recovery may finish while the independent panel worker is starting.
    if (await tryOpenReadyChromiumApp(runtimeRoot)) process.stdout.write("hub-ready\n");
    else await openChromiumPanel(runtimeRoot, { onReady: () => process.stdout.write("chromium-panel-ready\n") });
  } catch {
    process.exitCode = 2;
  }
}
