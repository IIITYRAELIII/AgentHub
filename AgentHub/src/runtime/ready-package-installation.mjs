import { readFile, mkdir, copyFile, rename, lstat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as runtimeManager from "./runtime-manager.mjs";
import { verifyRuntimeManifest } from "../infrastructure/filesystem/runtime-manifest-verifier.mjs";
import { runtimePreviousRelease } from "../infrastructure/filesystem/runtime-release-retention-policy.mjs";
import { protectRuntimeDirectory, protectRuntimeConfig } from "../infrastructure/filesystem/runtime-security.mjs";
import { withPublicationLock } from "../infrastructure/process/publication-lock.mjs";
import { manifestVersionIdentity } from "../domain/agent-hub-version.mjs";
import { packageDigest, runtimeManifestMatchesPackage } from "../domain/runtime-package-identity.mjs";
import { initialRuntimeProjectConfiguration } from "../infrastructure/filesystem/config.mjs";
import { readRuntimeManifest } from "../infrastructure/filesystem/runtime-installation-custody.mjs";

async function assertPackageManifest(directory, expectedSha256) {
  const { sha256 } = await readRuntimeManifest(directory);
  if (sha256 !== expectedSha256) throw new Error("Runtime manifest differs from the verified package");
}

// Kept callable by the recipient before it retires the running runtime.
export async function assertReadyPackageVolume({ packageRoot, runtimeRoot }) {
  const [packageDirectory, runtimeDirectory] = await Promise.all([
    lstat(packageRoot, { bigint: true }), lstat(runtimeRoot, { bigint: true }),
  ]);
  if (!packageDirectory.isDirectory() || !runtimeDirectory.isDirectory()
      || packageDirectory.isSymbolicLink() || runtimeDirectory.isSymbolicLink()
      || packageDirectory.dev !== runtimeDirectory.dev) {
    throw new Error("Verified package tree must be on the selected runtime volume");
  }
}

// Application maintenance owns stable files, stopped-writer checks and pointer
// transitions. An external recipient calls this through the public JSON CLI.
export async function installReadyPackage({ packageRoot, runtimeRoot: root, command, projectRoot } = {},
  { expectedPackage, assertCurrent = async () => {} } = {}) {
if (process.platform !== "win32" || process.arch !== "x64") throw new Error("This ready package supports Windows x64 only");
if (!["install", "rollback"].includes(command) || !path.isAbsolute(root ?? "")
    || !path.isAbsolute(packageRoot ?? "") || projectRoot != null && (command !== "install" || typeof projectRoot !== "string")) {
  throw new Error("Invalid ready-package maintenance input");
}
const runtimeRoot = path.resolve(root);
let manager = runtimeManager;
if (runtimeRoot === path.parse(runtimeRoot).root
    || runtimeRoot === packageRoot || runtimeRoot.startsWith(packageRoot+path.sep)
    || packageRoot.startsWith(runtimeRoot+path.sep)) throw new Error("Runtime and package scratch roots must be separate");
const descriptorBytes = await readFile(path.join(packageRoot, "package-manifest.json"));
const descriptor = JSON.parse(descriptorBytes);
if (descriptor.schema !== 1 || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(descriptor.releaseId)) {
  throw new Error("Unsupported distribution descriptor");
}
if (expectedPackage && (packageDigest(descriptorBytes) !== expectedPackage.packageManifestSha256
    || ["releaseId", "sourceCommit", "version"].some(key => descriptor[key] !== expectedPackage[key]))) {
  throw new Error("Extracted descriptor differs from the admitted package");
}
async function requireStopped() {
  const status = await manager.runtimeStatus({ runtimeRoot, requireProcessEvidence: true });
  if (status.running) throw new Error("Runtime is running; use the existing owner's stopped-writer window");
}
async function requireRegularAncestors(target) {
  for (let current = path.resolve(target);;) {
    const info = await lstat(current).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (info && (info.isSymbolicLink() || !info.isDirectory())) throw new Error("Unsafe runtime directory");
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
await requireRegularAncestors(runtimeRoot);
await requireRegularAncestors(packageRoot);
await requireStopped();
await mkdir(runtimeRoot, { recursive: true });
await protectRuntimeDirectory(runtimeRoot);
return withPublicationLock(async () => {
  await requireStopped();
  const releases = path.join(runtimeRoot, "releases");
  await requireRegularAncestors(releases);
  await mkdir(releases, { recursive: true });
  await protectRuntimeDirectory(releases);
  let releaseId = descriptor.releaseId;
  if (command === "rollback") {
    const pointer = JSON.parse(await readFile(path.join(runtimeRoot, "current.json"), "utf8"));
    releaseId = runtimePreviousRelease(pointer);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(releaseId ?? "")) throw new Error("No valid previous release");
  }
  const releaseRoot = path.join(releases, releaseId);
  await requireRegularAncestors(releaseRoot);
  let verifyCurrentBinding = assertCurrent;
  let publishedManifestSha256;
  const requireExactTarget = async () => {
    if (publishedManifestSha256) await assertPackageManifest(releaseRoot, publishedManifestSha256);
  };
  if (command === "install") {
    const source = path.join(packageRoot, "runtime");
    await assertReadyPackageVolume({ packageRoot, runtimeRoot: releases });
    await requireRegularAncestors(source);
    const admittedSha256 = expectedPackage?.runtimeManifest?.sha256
      ?? descriptor.files?.find(file => file.path === "runtime/runtime-manifest.json")?.sha256;
    const sourceBytes = await readFile(path.join(source, "runtime-manifest.json")).catch(error => {
      if (error.code === "ENOENT" && admittedSha256) return null;
      throw error;
    });
    const candidateBytes = sourceBytes ?? await readFile(expectedPackage?.runtimeManifest?.file
      ?? path.join(releaseRoot, "runtime-manifest.json"));
    const candidateSha256 = packageDigest(candidateBytes);
    if (admittedSha256 && candidateSha256 !== admittedSha256) {
      throw new Error("Runtime manifest differs from the verified package");
    }
    if (sourceBytes) await verifyRuntimeManifest(source, releaseId);
    const candidateManifest = JSON.parse(candidateBytes);
    manifestVersionIdentity(candidateManifest);
    if (descriptor.version != null && candidateManifest.releaseVersion !== descriptor.version
        || descriptor.sourceCommit != null && candidateManifest.publicationRevision !== descriptor.sourceCommit) {
      throw new Error("Runtime version/source differs from the verified package");
    }
    verifyCurrentBinding = async () => {
      await assertCurrent();
      const pointer = await readFile(path.join(runtimeRoot, "current.json"), "utf8")
        .then(JSON.parse, error => { if (error.code === "ENOENT") return null; throw error; });
      if (!pointer) return;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(pointer.current ?? "")) throw new Error("Unknown current runtime identity");
      const currentRoot = path.join(releases, pointer.current);
      await requireRegularAncestors(currentRoot);
      await verifyRuntimeManifest(currentRoot, pointer.current);
    };
    await verifyCurrentBinding();
    const exists = await lstat(releaseRoot).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (!exists) {
      if (!sourceBytes) throw new Error("Verified package tree is absent");
      await requireStopped();
      await assertReadyPackageVolume({ packageRoot: source, runtimeRoot: releases });
      if (packageDigest(await readFile(path.join(source, "runtime-manifest.json"))) !== candidateSha256) {
        throw new Error("Staged runtime manifest differs from the verified package");
      }
      await rename(source, releaseRoot);
      publishedManifestSha256 = candidateSha256;
    } else {
      const actual = await readFile(path.join(releaseRoot, "runtime-manifest.json"));
      if (!runtimeManifestMatchesPackage(actual, candidateBytes)) throw new Error("Release ID already exists with different bytes");
      publishedManifestSha256 = packageDigest(actual);
    }
    await verifyRuntimeManifest(releaseRoot, releaseId);
    await requireExactTarget();
    if (!exists && path.relative(path.resolve(import.meta.dirname, "../.."), source) === "") {
      // The public CLI initially executes from the verified tree. Rebind the
      // stopped owner and its manifested native helper to the same moved tree.
      manager = await import(pathToFileURL(path.join(releaseRoot, "src/runtime/runtime-manager.mjs")).href);
    }
  }
  await requireStopped();
  const config = path.join(runtimeRoot, "config.json");
  const configInfo = await lstat(config).catch(error => { if (error.code === "ENOENT") return null; throw error; });
  if (configInfo && (!configInfo.isFile() || configInfo.isSymbolicLink())) throw new Error("Unsafe private config");
  if (!configInfo) {
    if (command === "rollback") throw new Error("Rollback requires the existing private configuration");
    if (projectRoot) {
      const template = JSON.parse(await readFile(path.join(packageRoot, "config.example.json"), "utf8"));
      const selected = initialRuntimeProjectConfiguration(template, projectRoot);
      await writeFile(config, `${JSON.stringify(selected, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    } else await copyFile(path.join(packageRoot, "config.example.json"), config, constants.COPYFILE_EXCL);
    await protectRuntimeConfig(config);
  }
  const beforeCommit = async () => { await requireStopped(); await verifyCurrentBinding(); await requireExactTarget(); };
  const installed = await manager.installPreparedRuntime({ runtimeRoot, releaseRoot, releaseId,
    expectedManifestSha256: publishedManifestSha256,
    beforeStableLauncherCommit: beforeCommit, beforePointerCommit: beforeCommit });
  await requireExactTarget();
  await manager.activateRuntime({ sourceRoot: releaseRoot, runtimeRoot, retireLegacyConfig: false, retireWorkspaceRuntime: false });
  return { installed: installed.releaseId, restarted: false,
    next: "Configure your project/provider, then start the installed RuntimeHost explicitly." };
}, { lockTarget: path.join(runtimeRoot, "publication"), timeoutMs: 10_000 });

}
