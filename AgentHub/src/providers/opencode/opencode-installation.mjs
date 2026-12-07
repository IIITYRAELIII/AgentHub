import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, lstat, mkdir, mkdtemp, readFile, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import {
  managedOpenCodeExecutable, OPEN_CODE_EXECUTABLE_NAME, OPEN_CODE_MANAGED_RELEASE, usesManagedOpenCode,
} from "./opencode-release.mjs";

export function supportsOpenCodeInstallation(platform = process.platform, arch = process.arch) {
  return platform === "win32" && arch === "x64";
}

async function matchesExecutable(file, release) {
  const entry = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!entry?.isFile()) return false;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex") === release.executableSha256;
}

async function downloadArchive(file, release, request) {
  const { version, archiveBytes, archiveSha256 } = release;
  const archiveUrl = `https://github.com/anomalyco/opencode/releases/download/v${version}/opencode-windows-x64.zip`;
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
export async function provisionOpenCode(configPath, { release = OPEN_CODE_MANAGED_RELEASE, request = fetch } = {}) {
  const executableRelativePath = managedOpenCodeExecutable(release);
  const target = path.resolve(path.dirname(configPath), executableRelativePath);
  if (await matchesExecutable(target, release)) return executableRelativePath;
  const directory = path.dirname(target);
  await mkdir(directory, { recursive: true });
  const stage = await mkdtemp(path.join(directory, ".install-"));
  const archive = path.join(stage, "opencode.zip");
  const executable = path.join(stage, OPEN_CODE_EXECUTABLE_NAME);
  try {
    await downloadArchive(archive, release, request);
    const zip = await yauzl.openPromise(archive, { strictFileNames: true });
    try {
      for await (const entry of zip.eachEntry()) {
        if (entry.fileName !== OPEN_CODE_EXECUTABLE_NAME) throw new Error("Unexpected OpenCode archive entry");
        await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(executable, { flags: "wx" }));
      }
    } finally {
      zip.close();
    }
    if (!await matchesExecutable(executable, release)) throw new Error("Unexpected OpenCode executable checksum");
    try {
      await link(executable, target);
    } catch (error) {
      if (error.code !== "EEXIST" || !await matchesExecutable(target, release)) throw error;
    }
    return executableRelativePath;
  } finally {
    await Promise.allSettled([unlink(archive), unlink(executable)]);
    await rmdir(stage).catch(() => {});
  }
}

export async function prepareManagedOpenCode(configPath, release) {
  if (!supportsOpenCodeInstallation()) return;
  const config = await readFile(configPath, "utf8").then(JSON.parse, error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (usesManagedOpenCode(config?.openCode)) await provisionOpenCode(configPath, { release });
}
