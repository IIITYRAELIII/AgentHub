import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, lstat, mkdir, mkdtemp, realpath, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import { authenticodeCommonName, compareCodexVersions, verifyWindowsAuthenticode } from "../../infrastructure/process/codex-executable.mjs";
import {
  managedOpenCodeExecutable, OPEN_CODE_EXECUTABLE_NAME, OPEN_CODE_MANAGED_RELEASE,
} from "./opencode-release.mjs";

export function supportsOpenCodeInstallation(platform = process.platform, arch = process.arch) {
  return platform === "win32" && arch === "x64";
}

async function executableDigest(file) {
  const entry = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!entry?.isFile()) return null;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function matchesExecutable(file, release) {
  return await executableDigest(file) === release.executableSha256;
}

async function downloadArchive(file, release, request, stopSignal) {
  const { version, archiveBytes, archiveSha256 } = release;
  const archiveUrl = `https://github.com/anomalyco/opencode/releases/download/v${version}/opencode-windows-x64.zip`;
  const deadline = AbortSignal.timeout(240_000);
  const signal = stopSignal ? AbortSignal.any([deadline, stopSignal]) : deadline;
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

async function installOpenCode(configDirectory, release, verify, request, signal, verifyArchive = false) {
  const relativePath = managedOpenCodeExecutable(release);
  const target = path.resolve(configDirectory, relativePath);
  const existing = await verify(target);
  if (existing && !verifyArchive) return existing;
  const directory = path.dirname(target);
  await mkdir(directory, { recursive: true });
  const stage = await mkdtemp(path.join(directory, ".install-"));
  const archive = path.join(stage, "opencode.zip");
  const executable = path.join(stage, OPEN_CODE_EXECUTABLE_NAME);
  try {
    await downloadArchive(archive, release, request, signal);
    const zip = await yauzl.openPromise(archive, { strictFileNames: true });
    try {
      for await (const entry of zip.eachEntry()) {
        if (entry.fileName !== OPEN_CODE_EXECUTABLE_NAME) throw new Error("Unexpected OpenCode archive entry");
        if (entry.uncompressedSize > 512 * 1024 * 1024) throw new Error("OpenCode executable exceeds size limit");
        await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(executable, { flags: "wx" }), { signal });
      }
    } finally {
      zip.close();
    }
    const verified = await verify(executable);
    if (!verified) throw new Error("Unexpected OpenCode executable identity");
    signal?.throwIfAborted();
    try {
      await link(executable, target);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const concurrent = await verify(target);
      if (concurrent !== verified) throw error;
    }
    return verified;
  } finally {
    await Promise.allSettled([unlink(archive), unlink(executable)]);
    await rmdir(stage).catch(() => {});
  }
}

/** Publishes a verified executable before returning its path relative to config.json. */
export async function provisionOpenCode(configPath, { release = OPEN_CODE_MANAGED_RELEASE, request = fetch } = {}) {
  await installOpenCode(path.dirname(configPath), release,
    file => matchesExecutable(file, release), request);
  return managedOpenCodeExecutable(release);
}

const stableV2 = /^2\.\d+\.\d+$/u;
const validHash = /^[a-f0-9]{64}$/u;
const verifyPublisher = file => verifyWindowsAuthenticode(file,
  subject => authenticodeCommonName(subject) === "anomaly innovations, inc https://anoma.ly/");

export async function verifyManagedOpenCodeUpdate(configDirectory, release, verifySignature = verifyPublisher) {
  if (!stableV2.test(release?.version) || !validHash.test(release?.executableSha256)) return null;
  const directory = await realpath(configDirectory);
  const relativePath = path.normalize(managedOpenCodeExecutable(release));
  const file = path.join(directory, relativePath);
  try {
    if (path.relative(directory, await realpath(file)).toLowerCase() !== relativePath
      || !await matchesExecutable(file, release) || !(await verifySignature(file)).valid) return null;
    return file;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function readManagedOpenCodeRelease(minimumVersion, { request = fetch, signal, version: exactVersion } = {}) {
  if (exactVersion !== undefined && !/^2\.\d+\.\d+$/u.test(exactVersion)) {
    throw new Error("Invalid recommended OpenCode version");
  }
  const lookup = AbortSignal.timeout(20_000);
  const endpoint = exactVersion ? `tags/v${exactVersion}` : "latest";
  const response = await request(`https://api.github.com/repos/anomalyco/opencode/releases/${endpoint}`, {
    signal: signal ? AbortSignal.any([lookup, signal]) : lookup, redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("OpenCode release metadata unavailable");
  }
  const metadata = await response.json();
  const version = /^v(2\.\d+\.\d+)$/u.exec(metadata?.tag_name)?.[1];
  if (exactVersion && (version !== exactVersion || metadata.prerelease || metadata.draft)) {
    throw new Error("Unexpected exact OpenCode release");
  }
  if (!version || metadata.prerelease || metadata.draft
    || (!exactVersion && compareCodexVersions(version, minimumVersion) <= 0)) return null;
  const asset = metadata.assets?.find(entry => entry.name === "opencode-windows-x64.zip");
  const archiveSha256 = /^sha256:([a-f0-9]{64})$/u.exec(asset?.digest)?.[1];
  if (!archiveSha256 || !Number.isSafeInteger(asset?.size) || asset.size <= 0 || asset.size > 256 * 1024 * 1024) {
    throw new Error("Unexpected Windows OpenCode release manifest");
  }
  return { version, archiveBytes: asset.size, archiveSha256 };
}

export async function stageManagedOpenCodeUpdate(configDirectory, minimumVersion, {
  request = fetch, verifySignature = verifyPublisher, signal, release: selectedRelease,
} = {}) {
  const release = selectedRelease ?? await readManagedOpenCodeRelease(minimumVersion, { request, signal });
  if (!release) return null;
  const executableSha256 = await installOpenCode(configDirectory, release, async file => {
    const sha256 = await executableDigest(file);
    return sha256 && (await verifySignature(file)).valid ? sha256 : null;
  }, request, signal, Boolean(selectedRelease));
  return { version: release.version, executableSha256 };
}
