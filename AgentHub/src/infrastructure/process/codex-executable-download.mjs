import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { compareCodexVersions, verifyOpenAiAuthenticode } from "./codex-executable.mjs";
import { downloadVerifiedCliFile } from "./verified-cli-download.mjs";
import { trustedWindowsPowerShellPath } from "./system-boot-identity.mjs";

const origin = "https://releases.openai.com/codex";
const target = "x86_64-pc-windows-msvc";
const archiveName = "codex-package-" + target + ".tar.gz";
const maxArchiveBytes = 512 * 1024 * 1024;
const execute = promisify(execFile);

async function metadata(request, url, signal) {
  const response = await request(url, { signal, redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("OpenAI Codex release metadata unavailable");
  }
  return response.json();
}

function validateTarInventory(listing) {
  const found = new Set();
  for (const line of listing.trimEnd().split(/\r?\n/u)) {
    const raw = /^\s*([d-])\S+\s+.+\s+(\S+)$/u.exec(line);
    const name = raw?.[2].replace(/\/$/u, "");
    if (!name || !/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*$/iu.test(name)
      || name.split("/").some(part => part === "." || part.endsWith(".")
        || /^(?:aux|con|nul|prn|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part))
      || found.has(name.toLowerCase())) {
      throw new Error("Unexpected entry in OpenAI Codex package");
    }
    found.add(name.toLowerCase());
  }
  if (!found.has("codex-package.json") || !found.has("bin/codex.exe")) {
    throw new Error("OpenAI Codex package is incomplete");
  }
}

async function installedEntry(directory) {
  try {
    const file = path.join(directory, "bin", "codex.exe");
    return (await lstat(file)).isFile() && path.relative(directory, await realpath(file)).toLowerCase()
      === path.join("bin", "codex.exe");
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function packageDigests(directory, base = directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const digests = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) digests.push(...await packageDigests(file, base));
    else if (entry.isFile()) {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      digests.push([path.relative(base, file), hash.digest("hex")]);
    } else throw new Error("Unexpected Codex package member");
  }
  return digests;
}

export async function readDirectCodexRelease({ minimumVersion, request = fetch, signal } = {}) {
  const channel = await metadata(request, origin + "/channels/latest", signal);
  const version = /^rust-v(\d+\.\d+\.\d+)$/u.exec(channel?.tag_name)?.[1];
  if (!version) throw new Error("Unexpected OpenAI Codex release version");
  if (minimumVersion && compareCodexVersions(version, minimumVersion) <= 0) return null;
  const release = await metadata(request, origin + "/releases/" + version + "/release.json", signal);
  const asset = release?.assets?.find(entry => entry.name === archiveName);
  const digest = /^sha256:([a-f0-9]{64})$/iu.exec(asset?.digest)?.[1]?.toLowerCase();
  if (release?.tag_name !== channel.tag_name || !digest) throw new Error("OpenAI Codex package checksum unavailable");
  return { version, digest };
}

export async function provisionDirectCodexPackage({ root, minimumVersion, release, request = fetch,
  verifySignature = verifyOpenAiAuthenticode, executeTar = execute, signal: stopSignal } = {}) {
  const signal = AbortSignal.any([AbortSignal.timeout(240_000), ...(stopSignal ? [stopSignal] : [])]);
  const candidate = release ?? await readDirectCodexRelease({ minimumVersion, request, signal });
  if (!candidate) return;
  const { version, digest } = candidate;
  if (!/^\d+\.\d+\.\d+$/u.test(version) || !/^[a-f0-9]{64}$/u.test(digest)) throw new Error("Invalid Codex release");
  await mkdir(root, { recursive: true });
  const canonicalRoot = await realpath(root);
  const directory = path.join(canonicalRoot, version);
  if (!release && await installedEntry(directory)) return;
  const releaseUrl = origin + "/releases/" + version;

  const stage = await mkdtemp(path.join(canonicalRoot, ".download-"));
  const contents = path.join(stage, "package");
  const file = path.join(stage, archiveName);
  const options = { signal, windowsHide: true, maxBuffer: 128 * 1024 };
  try {
    await mkdir(contents);
    await downloadVerifiedCliFile(request, releaseUrl + "/" + archiveName, file, {
      digest, maximumBytes: maxArchiveBytes, signal,
    });
    const tar = path.resolve(path.dirname(trustedWindowsPowerShellPath()), "..", "..", "tar.exe");
    const listing = await executeTar(tar, ["-tvf", file], options);
    validateTarInventory(listing.stdout);
    await executeTar(tar, ["-xf", file, "-C", contents], options);
    const manifest = JSON.parse(await readFile(path.join(contents, "codex-package.json"), "utf8"));
    if (manifest.layoutVersion !== 1 || manifest.version !== version || manifest.target !== target
        || manifest.variant !== "codex" || manifest.entrypoint !== "bin/codex.exe") {
      throw new Error("Unexpected OpenAI Codex package manifest");
    }
    if (!await installedEntry(contents) || !(await verifySignature(path.join(contents, "bin", "codex.exe"))).valid) {
      throw new Error("OpenAI Codex package signature not trusted");
    }
    signal.throwIfAborted();
    try {
      await rename(contents, directory);
    } catch (error) {
      if (!await installedEntry(directory)) throw error;
      if (release && (await realpath(directory) !== directory
        || JSON.stringify(await packageDigests(contents)) !== JSON.stringify(await packageDigests(directory)))) {
        throw new Error("Installed Codex package does not match the confirmed release");
      }
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
