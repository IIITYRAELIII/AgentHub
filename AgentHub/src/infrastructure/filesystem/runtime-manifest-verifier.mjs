import { createHash } from "node:crypto";
import { RUNTIME_HOST_SOURCE_INPUTS } from "../process/runtime-host-source-identity.mjs";
import { lstat, readFile, stat } from "node:fs/promises";
import path from "node:path";

import { agentHubReleaseSequence, readAgentHubVersion } from "./agent-hub-package.mjs";
import { relativeModuleSpecifiers } from "./module-import-specifiers.mjs";
import { manifestVersionIdentity } from "../../domain/agent-hub-version.mjs";
import { runtimeManifestMatchesPackage } from "../../domain/runtime-package-identity.mjs";

export const LOCK_PUBLISHER_RUNTIME_ASSET = "src/infrastructure/process/release-lock-publisher.cs";
export const NATIVE_CAPTURE_RUNTIME_ASSET = "src/infrastructure/filesystem/sealed-native-capture.cs";
const LOCAL_WINDOW_RETIREMENT_ASSET = "assets/local-window/local-window-source-retirement.cs";

const MODULE_FILE_PATTERN = /\.(?:cjs|mjs)$/iu;

export const RELEASE_PROGRESS_RUNTIME_ASSETS = Object.freeze([]);
const RELEASE_PROGRESS_RUNTIME_FILES = new Set(RELEASE_PROGRESS_RUNTIME_ASSETS);
const SOURCE_OPERATOR_FILES = new Set([
  "android-build.mjs", "extension-maintenance.mjs",
  "release-operation-publication-runner.mjs", "recipe.mjs", "release-version.mjs", "wrangler-runner.mjs", "release.mjs", "publish-all.mjs", "publish-changed.mjs", "release-api.mjs", "build-runtime.mjs",
  "src/composition/release-api-runtime.mjs", "src/interfaces/mcp/release-api-host.mjs",
]);

const RUNTIME_TOP_LEVEL_FILES = new Set([
  "AGENT_HUB_GUIDE.md",
  "package.json",
  "package-lock.json",
  "RuntimeHost.release-acceptance-v1.json",
  "ReleaseLockPublisher.exe",
  "ReleaseLockPublisher.source.sha256",
  "codex-process-ancestry.ps1",
  "codex-rollout-processes.ps1",
  "claude-session-processes.ps1",
  "requirements.txt",
  "requirements-tts.txt",
  "attachment_thumbnail.py",
  "runtime-launch.sh",
  "start.ps1",
  "transcribe.py",
  "whisper_runtime.py",
  "tts_worker.py",
  "work-log.css",
]);

function normalizedRelative(value) {
  return value.replaceAll("\\", "/").replace(/^\.\//u, "");
}

// Shared with the canonical source collector and native candidate validation.
// assets are copied recursively; src and top-level modules exclude test tools.
export function isRuntimeSourceModule(relative) {
  const file = normalizedRelative(relative);
  if (SOURCE_OPERATOR_FILES.has(file)) return false;
  const name = path.posix.basename(file);
  if (file.startsWith("assets/") || RELEASE_PROGRESS_RUNTIME_FILES.has(file)) return MODULE_FILE_PATTERN.test(name);
  return /\.(?:cjs|mjs)$/u.test(name) && ((!file.includes("/") || file.startsWith("src/"))
      && !/\.(?:test|e2e\.test)\.(?:cjs|mjs)$/u.test(name)
      && file !== "syntax-check.mjs");
}

export function isRuntimeSourceFile(relative) {
  const file = normalizedRelative(relative);
  return RUNTIME_TOP_LEVEL_FILES.has(file) || RUNTIME_HOST_SOURCE_INPUTS.includes(file) || file.startsWith("assets/")
    // This declared module companion is also required by native source closure.
    || file === "src/infrastructure/filesystem/git-invocation-policy.json"
    || file === LOCK_PUBLISHER_RUNTIME_ASSET
    || file === NATIVE_CAPTURE_RUNTIME_ASSET
    || RELEASE_PROGRESS_RUNTIME_FILES.has(file) || isRuntimeSourceModule(file);
}

export async function verifyRuntimeImportClosure(releaseRoot, files, {
  readModule = importer => readFile(releasePath(releaseRoot, importer), "utf8"),
} = {}) {
  const included = new Set(files.map((entry) => normalizedRelative(entry.path ?? entry)));
  const missing = [];
  const requiredPython = "src/runtime/required-python-dependencies.mjs";
  if (included.has(requiredPython) && included.has("src/infrastructure/media/attachment-thumbnail-service.mjs")) {
    for (const companion of ["requirements.txt", "attachment_thumbnail.py"]) {
      if (!included.has(companion)) missing.push({ importer: requiredPython, specifier: companion, target: companion });
    }
  }
  if (included.has("src/infrastructure/process/lock-publisher-protocol.mjs")
      && !included.has(LOCK_PUBLISHER_RUNTIME_ASSET)) {
    missing.push({ importer: "src/infrastructure/process/windows-lock-directory-publication.mjs",
      specifier: "./release-lock-publisher.cs", target: LOCK_PUBLISHER_RUNTIME_ASSET });
  }
  const captureModule = "src/infrastructure/filesystem/sealed-native-capture.mjs";
  if (included.has(captureModule) && !included.has(NATIVE_CAPTURE_RUNTIME_ASSET)) {
    missing.push({ importer: captureModule, specifier: "./sealed-native-capture.cs", target: NATIVE_CAPTURE_RUNTIME_ASSET });
  }
  const localWindowRetirement = "src/infrastructure/filesystem/local-window-source-retirement.mjs";
  if (included.has(localWindowRetirement) && !included.has(LOCAL_WINDOW_RETIREMENT_ASSET)) {
    missing.push({ importer: localWindowRetirement, specifier: LOCAL_WINDOW_RETIREMENT_ASSET, target: LOCAL_WINDOW_RETIREMENT_ASSET });
  }
  // npm's locked package tree is verified by npm ci and the runtime manifest.
  // Its modules may use package exports or extensionless internal specifiers;
  // the first-party relative-import rule does not model Node package resolution.
  for (const importer of [...included].filter((entry) =>
    MODULE_FILE_PATTERN.test(entry) && !entry.startsWith("node_modules/"))) {
    const source = await readModule(importer);
    for (const specifier of relativeModuleSpecifiers(source)) {
      const target = normalizedRelative(path.posix.normalize(path.posix.join(
        path.posix.dirname(importer),
        specifier.replaceAll("\\", "/"),
      )));
      if (!included.has(target)) missing.push({ importer, specifier, target });
    }
  }
  if (missing.length > 0) {
    const details = missing
      .map(({ importer, specifier }) => `${importer} -> ${specifier}`)
      .join(", ");
    throw new Error(`Agent Hub runtime has missing relative imports: ${details}`);
  }
}

export function releasePath(releaseRoot, relative) {
  if (path.isAbsolute(relative)) throw new Error(`Agent Hub runtime manifest contains an absolute path: ${relative}`);
  const root = path.resolve(releaseRoot);
  const target = path.resolve(root, relative);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Agent Hub runtime manifest escapes its release: ${relative}`);
  }
  return target;
}

export async function verifyRuntimeManifest(releaseRoot, releaseId) {
  const manifestPath = path.join(releaseRoot, "runtime-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (manifest.releaseId !== releaseId) {
    throw new Error("Agent Hub runtime manifest does not match current.json");
  }
  const packageVersion = readAgentHubVersion({ packageFile: path.join(releaseRoot, "package.json") });
  if (manifest.version !== packageVersion) {
    throw new Error("Agent Hub runtime manifest version does not match package.json");
  }
  if (manifest.releaseVersion != null) {
    agentHubReleaseSequence(packageVersion, manifest.releaseVersion);
    if (manifest.releaseVersion.includes("+build.")) manifestVersionIdentity(manifest);
  }
  if (!Array.isArray(manifest.files)) throw new Error("Agent Hub runtime manifest has no file list");
  await verifyRuntimeImportClosure(releaseRoot, manifest.files);
  if (manifest.files.some(entry => entry.path === "src/infrastructure/process/lock-publisher-protocol.mjs")) {
    const sourceEntry = manifest.files.find(entry => entry.path === LOCK_PUBLISHER_RUNTIME_ASSET);
    const binary = manifest.files.find(entry => entry.path === "ReleaseLockPublisher.exe");
    const sourceDigest = manifest.files.find(entry => entry.path === "ReleaseLockPublisher.source.sha256");
    if (!sourceEntry || !binary || !sourceDigest
        || (await readFile(releasePath(releaseRoot, sourceDigest.path), "utf8")).trim() !== sourceEntry.sha256) {
      throw new Error("Prepared lock publisher provenance mismatch");
    }
  }
  for (const entry of manifest.files) {
    const relative = String(entry?.path ?? "");
    const target = releasePath(releaseRoot, relative);
    const info = await stat(target).catch(() => null);
    if (!info?.isFile()) throw new Error(`Agent Hub runtime file is missing: ${relative}`);
    if (info.size !== Number(entry.bytes)) throw new Error(`Agent Hub runtime file size mismatch: ${relative}`);
    const hash = createHash("sha256").update(await readFile(target)).digest("hex");
    if (hash !== String(entry.sha256 ?? "").toLowerCase()) {
      throw new Error(`Agent Hub runtime file hash mismatch: ${relative}`);
    }
  }
}

export async function verifyExistingRuntimePackage(releaseRoot, releaseId, candidate) {
  const info = await lstat(releaseRoot).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return false;
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe runtime release directory");
  const installed = await readFile(path.join(releaseRoot, "runtime-manifest.json"));
  if (!runtimeManifestMatchesPackage(installed, candidate)) throw new Error("Release ID already exists with different bytes");
  await verifyRuntimeManifest(releaseRoot, releaseId);
  return true;
}
