import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, lstat, mkdir, mkdtemp, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import { OPEN_CODE_V2_VERSION, WINDOWS_V2_X64_SHA256 } from "./opencode-release.mjs";

const archiveUrl = `https://github.com/anomalyco/opencode/releases/download/v${OPEN_CODE_V2_VERSION}/opencode-windows-x64.zip`;
const archiveBytes = 134846213;
const archiveSha256 = "81c16317fe4edc8cdc550219b059cf57baa585bbf63c0233700add9eefe04c20";
const executableName = "opencode.exe";
const executableRelativePath = `toolchains/opencode/${OPEN_CODE_V2_VERSION}/${executableName}`;

export function supportsOpenCodeInstallation(platform = process.platform, arch = process.arch) {
  return platform === "win32" && arch === "x64";
}

async function matchesExecutable(file) {
  const entry = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!entry?.isFile()) return false;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex") === WINDOWS_V2_X64_SHA256;
}

async function downloadArchive(file, request) {
  const signal = AbortSignal.timeout(240_000);
  const response = await request(archiveUrl, { signal });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("OpenCode download failed");
  }
  const hash = createHash("sha256");
  let bytes = 0;
  await pipeline(Readable.fromWeb(response.body), new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > archiveBytes) return done(new Error("Unexpected OpenCode archive size"));
      hash.update(chunk);
      done(null, chunk);
    },
  }), createWriteStream(file, { flags: "wx" }), { signal });
  if (bytes !== archiveBytes || hash.digest("hex") !== archiveSha256) {
    throw new Error("Unexpected OpenCode archive checksum");
  }
}

/** Publishes a verified executable before returning its path relative to config.json. */
export async function provisionOpenCode(configPath, { request = fetch } = {}) {
  const target = path.resolve(path.dirname(configPath), executableRelativePath);
  if (await matchesExecutable(target)) return executableRelativePath;
  const directory = path.dirname(target);
  await mkdir(directory, { recursive: true });
  const stage = await mkdtemp(path.join(directory, ".install-"));
  const archive = path.join(stage, "opencode.zip");
  const executable = path.join(stage, executableName);
  try {
    await downloadArchive(archive, request);
    const zip = await yauzl.openPromise(archive, { strictFileNames: true });
    try {
      for await (const entry of zip.eachEntry()) {
        if (entry.fileName !== executableName) throw new Error("Unexpected OpenCode archive entry");
        await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(executable, { flags: "wx" }));
      }
    } finally {
      zip.close();
    }
    if (!await matchesExecutable(executable)) throw new Error("Unexpected OpenCode executable checksum");
    try {
      await link(executable, target);
    } catch (error) {
      if (error.code !== "EEXIST" || !await matchesExecutable(target)) throw error;
    }
    return executableRelativePath;
  } finally {
    await Promise.allSettled([unlink(archive), unlink(executable)]);
    await rmdir(stage).catch(() => {});
  }
}
