import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { artifactVersionIdentity, manifestVersionIdentity, semanticVersion } from "../../domain/agent-hub-version.mjs";

export const AGENT_HUB_PACKAGE_FILE = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "package.json",
);

const VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export function readAgentHubPackage({
  packageFile = AGENT_HUB_PACKAGE_FILE,
  readFileImpl = readFileSync,
} = {}) {
  const metadata = JSON.parse(readFileImpl(packageFile, "utf8"));
  if (metadata?.name !== "agent-hub") {
    throw new Error(`Agent Hub package metadata has an unexpected name: ${metadata?.name ?? "missing"}`);
  }
  const version = String(metadata.version ?? "").trim();
  if (!VERSION_PATTERN.test(version)) {
    throw new Error(`Agent Hub package metadata has an invalid version: ${version || "missing"}`);
  }
  semanticVersion(version);
  return { ...metadata, version };
}

export function readAgentHubVersion(options = {}) {
  return readAgentHubPackage(options).version;
}

export function agentHubReleaseSequence(packageVersion, releaseVersion) {
  if (String(releaseVersion).includes("+build.")) {
    const identity = artifactVersionIdentity(releaseVersion);
    if (identity.publicVersion !== packageVersion) throw new Error("Agent Hub runtime manifest has an invalid release version");
    return identity.buildNumber;
  }
  const prefix = `${packageVersion}.`;
  const sequenceText = String(releaseVersion ?? "").trim().slice(prefix.length);
  if (!String(releaseVersion ?? "").startsWith(prefix)
    || !/^[1-9]\d*$/u.test(sequenceText)
    || !Number.isSafeInteger(Number(sequenceText))) {
    throw new Error(`Agent Hub runtime manifest has an invalid release version: ${releaseVersion ?? "missing"}`);
  }
  return Number(sequenceText);
}

export function readAgentHubReleaseVersion({
  packageFile = AGENT_HUB_PACKAGE_FILE,
  manifestFile = path.join(path.dirname(packageFile), "runtime-manifest.json"),
  readFileImpl = readFileSync,
} = {}) {
  const packageVersion = readAgentHubVersion({ packageFile, readFileImpl });
  let manifest;
  try {
    manifest = JSON.parse(readFileImpl(manifestFile, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return packageVersion;
    throw error;
  }
  if (manifest?.releaseVersion == null) return packageVersion;
  agentHubReleaseSequence(packageVersion, manifest.releaseVersion);
  if (manifest.releaseVersion.includes("+build.")) manifestVersionIdentity(manifest);
  return manifest.releaseVersion;
}

export function readAgentHubLaunchBranch({ releaseId, packageFile = AGENT_HUB_PACKAGE_FILE, readFileImpl = readFileSync } = {}) {
  if (!releaseId) return null;
  const root = path.dirname(packageFile);
  const relative = "assets/local-window/launch-source.json";
  try {
    const manifest = JSON.parse(readFileImpl(path.join(root, "runtime-manifest.json"), "utf8"));
    if (manifest.releaseId !== releaseId) return null;
    const evidence = manifest.files.filter(entry => entry.path === relative);
    if (evidence.length !== 1 || evidence[0].bytes > 2048) return null;
    const bytes = readFileImpl(path.join(root, relative));
    if (bytes.length !== evidence[0].bytes || createHash("sha256").update(bytes).digest("hex") !== evidence[0].sha256) return null;
    const value = JSON.parse(bytes);
    if (value.schema !== 1 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value.commit ?? "")
      || value.commit !== manifest.publicationRevision || typeof value.launchBranch !== "string"
      || !value.launchBranch || value.launchBranch !== value.launchBranch.trim() || value.launchBranch.length > 200
      || /[\x00-\x1f\x7f]/u.test(value.launchBranch)) return null;
    return value.launchBranch;
  } catch { return null; }
}

// An unpackaged Task worktree has no release version. Installed runtimes
// still use the validated package and manifest identity above.
function runningAgentHubVersion() {
  const pkg = JSON.parse(readFileSync(AGENT_HUB_PACKAGE_FILE, "utf8"));
  if (pkg.name === "agent-hub" && !Object.hasOwn(pkg, "version")) {
    try {
      readFileSync(path.join(path.dirname(AGENT_HUB_PACKAGE_FILE), "runtime-manifest.json"));
    } catch (error) {
      if (error.code === "ENOENT") return "0.0.0-dev";
      throw error;
    }
  }
  return readAgentHubReleaseVersion();
}

export const AGENT_HUB_VERSION = runningAgentHubVersion();
