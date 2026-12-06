import { mkdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { writeTextAtomic } from "../persistence/state-store.mjs";
import { protectRuntimeDirectory, windowsCurrentUserCrypt } from "./runtime-security.mjs";

const storage = dataDir => path.resolve(dataDir, "playwright-credentials");
const credential = dataDir => path.join(storage(dataDir), "chrome.dpapi");
export const isChromeProfileDirectory = value => typeof value === "string" && value === value.trim()
  && value.length > 0 && value.length <= 255 && !/[/\\:\x00-\x1f\x7f]/u.test(value)
  && value !== "." && value !== "..";
const usableToken = value => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value);

export async function readChromePlaywrightProfile(dataDir, { crypt = windowsCurrentUserCrypt } = {}) {
  let ciphertext;
  try {
    ciphertext = await readFile(credential(dataDir), "ascii");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error("Chrome Playwright profile settings could not be read");
  }
  try {
    if (ciphertext.length > 8192) throw new Error();
    const settings = JSON.parse((await crypt(Buffer.from(ciphertext, "base64"), true)).toString("utf8"));
    if (!isChromeProfileDirectory(settings.directory) || !usableToken(settings.token)) throw new Error();
    return { directory: settings.directory, token: settings.token };
  } catch {
    throw new Error("Chrome Playwright profile settings are invalid or cannot be decrypted");
  }
}

export async function writeChromePlaywrightProfile(dataDir, { directory, token }, {
  crypt = windowsCurrentUserCrypt, protect = protectRuntimeDirectory,
} = {}) {
  if (!isChromeProfileDirectory(directory) || !usableToken(token)) {
    throw new Error("Expected the Chrome profile directory name and the official Playwright Extension token");
  }
  await mkdir(storage(dataDir), { recursive: true, mode: 0o700 });
  await protect(storage(dataDir));
  const ciphertext = await crypt(Buffer.from(JSON.stringify({ directory, token })));
  await writeTextAtomic(credential(dataDir), ciphertext.toString("base64"));
}

export async function clearChromePlaywrightProfile(dataDir) {
  await unlink(credential(dataDir)).catch(error => { if (error.code !== "ENOENT") throw error; });
}
