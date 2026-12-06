import process from "node:process";
import { clearChromePlaywrightProfile, writeChromePlaywrightProfile } from "../../infrastructure/filesystem/chrome-playwright-profile.mjs";

async function configure([dataDir, profile, ...extra]) {
  if (process.platform !== "win32") throw new Error("Local Chrome profile configuration requires Windows.");
  if (!dataDir || !profile || extra.length) {
    throw new Error("Usage: node configure-chrome-playwright.mjs <Hub data directory> <Chrome profile directory name | --clear>");
  }
  if (profile === "--clear") {
    await clearChromePlaywrightProfile(dataDir);
    console.log("Local Chrome Playwright profile cleared.");
    return;
  }
  if (process.stdin.isTTY) throw new Error("Pipe the value copied from Playwright Extension into stdin. Do not pass it on the command line.");
  process.stdin.setEncoding("utf8");
  let value = "";
  for await (const chunk of process.stdin) {
    value += chunk;
    if (value.length > 200) throw new Error("Expected only the Playwright Extension token");
  }
  const token = value.trim().replace(/^PLAYWRIGHT_MCP_EXTENSION_TOKEN=/u, "");
  await writeChromePlaywrightProfile(dataDir, { directory: profile, token });
  console.log("Local Chrome Playwright profile configured.");
}

await configure(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
