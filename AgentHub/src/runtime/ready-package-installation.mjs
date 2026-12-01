import { readFile, mkdir, cp, rename, rm, lstat, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { installPreparedRuntime, activateRuntime, runtimeStatus } from "./runtime-manager.mjs";
import { verifyExistingRuntimePackage, verifyRuntimeManifest } from "../infrastructure/filesystem/runtime-manifest-verifier.mjs";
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
if (runtimeRoot === path.parse(runtimeRoot).root
    || runtimeRoot === packageRoot || runtimeRoot.startsWith(packageRoot+path.sep)
    || packageRoot.startsWith(runtimeRoot+path.sep)) throw new Error("Runtime and package scratch roots must be separate");
const descriptorRaw = await readFile(path.join(packageRoot, "package-manifest.json"));
const descriptor = JSON.parse(descriptorRaw);
if (descriptor.schema !== 1 || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(descriptor.releaseId)) {
  throw new Error("Unsupported distribution descriptor");
}
if (expectedPackage && (packageDigest(descriptorRaw) !== expectedPackage.packageManifestSha256
    || ["releaseId", "sourceCommit", "version"].some(key => descriptor[key] !== expectedPackage[key]))) {
  throw new Error("Extracted descriptor differs from the admitted package");
}
async function requireStopped() {
  const status = await runtimeStatus({ runtimeRoot, requireProcessEvidence: true });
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
  let verifyCurrent = async () => {};
  let expectedManifestSha256;
  if (command === "install") {
    const source = path.join(packageRoot, "runtime");
    const candidate = await readFile(path.join(source, "runtime-manifest.json"));
    expectedManifestSha256 = packageDigest(candidate);
    if (expectedPackage && expectedManifestSha256 !== expectedPackage.runtimeManifest?.sha256) {
      throw new Error("Extracted runtime manifest differs from the admitted package");
    }
    await verifyRuntimeManifest(source, releaseId);
    manifestVersionIdentity(JSON.parse(candidate));
    verifyCurrent = async () => {
      await assertCurrent();
      const pointer = await readFile(path.join(runtimeRoot, "current.json"), "utf8")
        .then(JSON.parse, error => { if (error.code === "ENOENT") return null; throw error; });
      if (!pointer) return;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(pointer.current ?? "")) throw new Error("Unknown current runtime identity");
      const currentRoot = path.join(releases, pointer.current);
      await requireRegularAncestors(currentRoot);
      await verifyRuntimeManifest(currentRoot, pointer.current);
    };
    await verifyCurrent();
    if (await verifyExistingRuntimePackage(releaseRoot, releaseId, candidate)) {
      // An existing private prepared variant can be an exact parent of the
      // public manifest. Retain the SHA of whichever verified bytes we reuse.
      const installed = await readFile(path.join(releaseRoot, "runtime-manifest.json"));
      if (!runtimeManifestMatchesPackage(installed, candidate)) throw new Error("Runtime manifest differs from the verified package");
      expectedManifestSha256 = packageDigest(installed);
    } else {
      const staging = path.join(releases, `.distribution-${randomUUID()}`);
      try {
        await cp(source, staging, { recursive: true, errorOnExist: true, force: false });
        await verifyRuntimeManifest(staging, releaseId);
        await requireStopped();
        await assertPackageManifest(staging, expectedManifestSha256);
        await rename(staging, releaseRoot);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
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
    } else await cp(path.join(packageRoot, "config.example.json"), config, { errorOnExist: true, force: false });
    await protectRuntimeConfig(config);
  }
  const beforeCommit = async () => {
    await requireStopped();
    await verifyCurrent();
    if (expectedManifestSha256) await assertPackageManifest(releaseRoot, expectedManifestSha256);
  };
  const installed = await installPreparedRuntime({ runtimeRoot, releaseRoot, releaseId, expectedManifestSha256,
    beforeStableLauncherCommit: beforeCommit, beforePointerCommit: beforeCommit });
  if (expectedManifestSha256) await assertPackageManifest(releaseRoot, expectedManifestSha256);
  await activateRuntime({ sourceRoot: releaseRoot, runtimeRoot, retireLegacyConfig: false, retireWorkspaceRuntime: false });
  return { installed: installed.releaseId, restarted: false,
    next: "Configure your project/provider, then start the installed RuntimeHost explicitly." };
}, { lockTarget: path.join(runtimeRoot, "publication"), timeoutMs: 10_000 });

}
