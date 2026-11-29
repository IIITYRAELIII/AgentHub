import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, opendir, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { isDeepStrictEqual } from "node:util";

import {
  DIRECTORY_INPUT, reuseTaskDependencyInputs, retainSharedTaskDependencies, snapshotInstalledDependencies,
} from "./task-dependency-inputs.mjs";

import { withInterprocessLocks } from "../process/interprocess-lock.mjs";
import { measureTaskOperation, recordTaskOperationTiming } from "../process/task-operation-timing.mjs";

const MARKER_NAME = ".agent-hub-task-dependencies.json";
const FAILURE_MARKER_NAME = ".agent-hub-task-dependencies-failure.json";
const INSTALL_POLICY = "npm-ci-with-dev-and-optional-v4";
const MAX_PACKAGE_METADATA_BYTES = 1024 * 1024;
const MAX_MARKER_BYTES = 64 * 1024;
const MAX_ATOMIC_TEMP_ATTEMPTS = 4;
const NPM_CI_ARGS = ["ci", "--include=dev", "--include=optional", "--no-audit", "--no-fund"];
const PACKAGE_IDENTITY_FIELDS = ["version", "resolved", "integrity", "link"];
const ALLOWED_SERVICE_ENTRIES = new Set([
  ".bin",
  ".cache",
  ".package-lock.json",
  MARKER_NAME,
  FAILURE_MARKER_NAME,
]);
const DEPENDENCY_TREE_LIMITS = Object.freeze({
  maxPackageLockBytes: 16 * 1024 * 1024,
  maxNodeModulesNestingDepth: 16,
  maxPackageRoots: 10_000,
  maxEntriesPerDirectory: 5_000,
  maxTotalDirectoryEntries: 50_000,
});
const DEFAULT_FILE_SYSTEM = Object.freeze({ open, rename, rm });
const STABLE_FAILURE_CODES = new Set([
  "TASK_DEPENDENCY_POST_INSTALL_INVALID",
  "TASK_DEPENDENCY_TREE_LIMIT",
]);
const INVALID_MARKER = Symbol("invalid-task-dependency-marker");

function pathInside(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function optionalLstat(target) {
  try {
    return await lstat(target);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function assertLeaseOwned(lease) {
  if (lease) await lease.assertOwned();
}

async function readBoundedFile(target, {
  maxBytes,
  label,
  fileSystem,
  expectedEntry = null,
} = {}) {
  const handle = await fileSystem.open(target, "r");
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error(`${label} must be a regular file`);
    if (before.size > maxBytes) throw treeLimitError(`${label} exceeds maxBytes=${maxBytes}`);
    if (expectedEntry && (before.dev !== expectedEntry.dev || before.ino !== expectedEntry.ino
      || before.size !== expectedEntry.size || before.mtimeMs !== expectedEntry.mtimeMs)) {
      throw new Error(`${label} changed before it was opened`);
    }
    const chunks = [];
    let total = 0;
    for (;;) {
      const remaining = maxBytes - total;
      if (remaining === 0) {
        const probe = Buffer.alloc(1);
        const { bytesRead } = await handle.read(probe, 0, 1, total);
        if (bytesRead > 0) throw treeLimitError(`${label} exceeds maxBytes=${maxBytes}`);
        break;
      }
      const chunk = Buffer.alloc(Math.min(64 * 1024, remaining));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    const after = await handle.stat();
    if (before.dev !== after.dev || before.ino !== after.ino
      || before.size !== after.size || before.mtimeMs !== after.mtimeMs || total !== before.size) {
      throw new Error(`${label} changed while being read`);
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

async function writeJsonAtomically(target, value, { maxBytes, fileSystem, lease = null }) {
  const content = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  if (content.byteLength > maxBytes) throw treeLimitError(`Task dependency evidence exceeds maxBytes=${maxBytes}`);
  let lastCollision;
  for (let attempt = 0; attempt < MAX_ATOMIC_TEMP_ATTEMPTS; attempt += 1) {
    const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
    let handle;
    let created = false;
    let renamed = false;
    try {
      try {
        await assertLeaseOwned(lease);
        handle = await fileSystem.open(temporary, "wx", 0o600);
        created = true;
        await assertLeaseOwned(lease);
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        lastCollision = error;
        continue;
      }
      await handle.writeFile(content);
      await assertLeaseOwned(lease);
      if (typeof handle.sync === "function") await handle.sync();
      await assertLeaseOwned(lease);
      await handle.close();
      handle = null;
      await assertLeaseOwned(lease);
      await fileSystem.rename(temporary, target);
      renamed = true;
      await assertLeaseOwned(lease);
      return;
    } finally {
      if (handle) await handle.close().catch(() => {});
      if (created && !renamed) await fileSystem.rm(temporary, { force: true }).catch(() => {});
    }
  }
  throw lastCollision;
}

async function assertLocalNodeModules(packageRoot, resolvedPackageRoot) {
  const nodeModules = path.join(packageRoot, "node_modules");
  const entry = await optionalLstat(nodeModules);
  if (!entry) return false;
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new Error(`Task dependencies must use a local directory: ${nodeModules}`);
  }
  const resolved = await realpath(nodeModules);
  if (!pathInside(resolvedPackageRoot, resolved)) {
    throw new Error(`Task dependencies escaped their package root: ${nodeModules}`);
  }
  return true;
}

function packageIdentity(entry) {
  return Object.fromEntries(PACKAGE_IDENTITY_FIELDS.flatMap((field) => (
    Object.hasOwn(entry ?? {}, field) ? [[field, entry[field]]] : []
  )));
}

function samePackageIdentity(expected, actual) {
  return PACKAGE_IDENTITY_FIELDS.every((field) => (
    !Object.hasOwn(expected ?? {}, field) || expected[field] === actual?.[field]
  ));
}

function treeLimitError(message) {
  const error = new Error(message);
  error.code = "TASK_DEPENDENCY_TREE_LIMIT";
  return error;
}

function packageMayBeOmitted(rootOptionalPackages, packagePath, entry) {
  if (entry.optional === true) return true;
  return rootOptionalPackages.has(canonicalPackageName(packagePath))
    && !packagePath.slice(0, packagePath.lastIndexOf("node_modules/")).includes("node_modules/");
}

function boundedRootOptionalPackages(lock, limits) {
  const result = new Set();
  const optional = lock?.packages?.[""]?.optionalDependencies ?? {};
  for (const packageName in optional) {
    if (!Object.hasOwn(optional, packageName)) continue;
    if (result.size >= limits.maxPackageRoots) {
      throw treeLimitError(`Task dependency source exceeds maxPackageRoots=${limits.maxPackageRoots}`);
    }
    result.add(packageName);
  }
  return result;
}

function lockPackageKey(packageRoot, target) {
  const relative = path.relative(packageRoot, target).split(path.sep).join("/");
  return relative === "." ? "" : relative;
}

async function linkedPackageExpectation({
  projectRoot,
  packageRoot,
  packagePath,
  entry,
  lock,
  fileSystem,
}) {
  if (typeof entry.resolved !== "string" || entry.resolved.trim() === "") {
    throw new Error(`Task dependency link has no local resolved target: ${packagePath}`);
  }
  const resolvedValue = entry.resolved.startsWith("file:") ? entry.resolved.slice(5) : entry.resolved;
  if (path.isAbsolute(resolvedValue) || /^[a-z][a-z0-9+.-]*:/iu.test(resolvedValue)) {
    throw new Error(`Task dependency link must use a local relative target: ${packagePath}`);
  }
  const declaredTarget = path.resolve(packageRoot, resolvedValue);
  const targetEntry = await optionalLstat(declaredTarget);
  if (!targetEntry || (!targetEntry.isDirectory() && !targetEntry.isSymbolicLink())) {
    throw new Error(`Task dependency link target is not a directory: ${packagePath}`);
  }
  const resolvedTarget = await realpath(declaredTarget);
  if (!pathInside(projectRoot, resolvedTarget)) {
    throw new Error(`Task dependency link target escaped its managed project: ${packagePath}`);
  }
  if (!(await lstat(resolvedTarget)).isDirectory()) {
    throw new Error(`Task dependency link target is not a directory: ${packagePath}`);
  }
  const targetPackageJsonPath = path.join(resolvedTarget, "package.json");
  const packageJsonEntry = await lstat(targetPackageJsonPath);
  if (!packageJsonEntry.isFile() || packageJsonEntry.isSymbolicLink()) {
    throw new Error(`Task dependency link target has no local package.json: ${packagePath}`);
  }
  const packageJsonContent = await readBoundedFile(targetPackageJsonPath, {
    maxBytes: MAX_PACKAGE_METADATA_BYTES,
    label: `Task dependency link target metadata ${packagePath}`,
    fileSystem,
    expectedEntry: packageJsonEntry,
  });
  const packageJson = JSON.parse(packageJsonContent.toString("utf8"));
  const targetLockEntry = lock?.packages?.[lockPackageKey(packageRoot, declaredTarget)]
    ?? lock?.packages?.[lockPackageKey(packageRoot, resolvedTarget)]
    ?? null;
  if (typeof packageJson.name !== "string" || packageJson.name.trim() === "") {
    throw new Error(`Task dependency link target has no package name: ${packagePath}`);
  }
  if (targetLockEntry?.name && targetLockEntry.name !== packageJson.name) {
    throw new Error(`Task dependency link target name disagrees with its lock entry: ${packagePath}`);
  }
  if (targetLockEntry?.version && packageJson.version && targetLockEntry.version !== packageJson.version) {
    throw new Error(`Task dependency link target version disagrees with its lock entry: ${packagePath}`);
  }
  return {
    ...entry,
    expectedPackageName: targetLockEntry?.name ?? packageJson.name,
    expectedPackageVersion: targetLockEntry?.version ?? packageJson.version ?? null,
  };
}

async function linkedPackageExpectations(options) {
  const result = new Map();
  for (const [packagePath, entry] of options.expectedPackages) {
    result.set(packagePath, entry.link === true
      ? await linkedPackageExpectation({ ...options, packagePath, entry })
      : entry);
  }
  return result;
}

function resolvedTreeLimits(overrides = {}) {
  const limits = { ...DEPENDENCY_TREE_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`Task dependency tree limit ${name} must be a positive integer`);
    }
  }
  return limits;
}

function boundedLockedPackages(lock, limits, { source = false } = {}) {
  const collected = [];
  const nodeModulesEntries = new Map();
  const scopeEntries = new Map();
  let structuralEntries = 0;
  const lockPackages = lock?.packages ?? {};
  for (const packagePath in lockPackages) {
    if (!Object.hasOwn(lockPackages, packagePath) || !packagePath.startsWith("node_modules/")) continue;
    const entry = lockPackages[packagePath];
    if (!entry || typeof entry !== "object") continue;
    if (collected.length >= limits.maxPackageRoots) {
      throw treeLimitError(`Task dependency source exceeds maxPackageRoots=${limits.maxPackageRoots}`);
    }
    const depth = packagePath.split("node_modules/").length - 1;
    if (depth > limits.maxNodeModulesNestingDepth) {
      throw treeLimitError(
        `Task dependency source exceeds maxNodeModulesNestingDepth=${limits.maxNodeModulesNestingDepth}`,
      );
    }
    if (source) {
      if (structuralEntries >= limits.maxTotalDirectoryEntries) {
        throw treeLimitError(
          `Task dependency source exceeds maxTotalDirectoryEntries=${limits.maxTotalDirectoryEntries}`,
        );
      }
      structuralEntries += 1;
    }
    const markerIndex = packagePath.lastIndexOf("node_modules/");
    const container = packagePath.slice(0, markerIndex + 12);
    const name = canonicalPackageName(packagePath);
    if (source && name.startsWith("@")) {
      const scope = name.split("/")[0];
      let entries = nodeModulesEntries.get(container);
      if (!entries) {
        entries = new Set();
        nodeModulesEntries.set(container, entries);
      }
      if (!entries.has(scope) && entries.size >= limits.maxEntriesPerDirectory) {
        throw treeLimitError(`Task dependency source exceeds maxEntriesPerDirectory=${limits.maxEntriesPerDirectory}`);
      }
      entries.add(scope);
      const scopeKey = `${container}/${scope}`;
      const scopedCount = scopeEntries.get(scopeKey) ?? 0;
      if (scopedCount >= limits.maxEntriesPerDirectory) {
        throw treeLimitError(`Task dependency source exceeds maxEntriesPerDirectory=${limits.maxEntriesPerDirectory}`);
      }
      scopeEntries.set(scopeKey, scopedCount + 1);
      if (scopedCount === 0) {
        if (structuralEntries >= limits.maxTotalDirectoryEntries) {
          throw treeLimitError(
            `Task dependency source exceeds maxTotalDirectoryEntries=${limits.maxTotalDirectoryEntries}`,
          );
        }
        structuralEntries += 1;
      }
    } else if (source) {
      let entries = nodeModulesEntries.get(container);
      if (!entries) {
        entries = new Set();
        nodeModulesEntries.set(container, entries);
      }
      if (!entries.has(name) && entries.size >= limits.maxEntriesPerDirectory) {
        throw treeLimitError(`Task dependency source exceeds maxEntriesPerDirectory=${limits.maxEntriesPerDirectory}`);
      }
      entries.add(name);
    }
    collected.push([packagePath, entry]);
  }
  collected.sort(([left], [right]) => left === right ? 0 : left < right ? -1 : 1);
  return new Map(collected);
}

function canonicalPackageName(packagePath) {
  const segments = packagePath.slice(packagePath.lastIndexOf("node_modules/") + 13).split("/");
  return segments[0].startsWith("@") ? `${segments[0]}/${segments[1]}` : segments[0];
}

function resolvedPackageName(packagePath, entry) {
  return entry?.expectedPackageName ?? entry?.name ?? canonicalPackageName(packagePath);
}

async function physicalPackageRoots({ projectRoot, packageRoot, expectedPackages, installedPackages, limits }) {
  const roots = new Map();
  const generatedArtifacts = [];
  const pending = [{ directory: path.join(packageRoot, "node_modules"), prefix: "node_modules", depth: 1 }];
  const visited = new Set();
  let totalDirectoryEntries = 0;
  const sortedEntries = async (directory) => {
    const entries = [];
    const handle = await opendir(directory);
    try {
      for await (const entry of handle) {
        if (entries.length >= limits.maxEntriesPerDirectory) {
          throw treeLimitError(`Task dependency tree exceeds maxEntriesPerDirectory=${limits.maxEntriesPerDirectory}`);
        }
        if (totalDirectoryEntries >= limits.maxTotalDirectoryEntries) {
          throw treeLimitError(
            `Task dependency tree exceeds maxTotalDirectoryEntries=${limits.maxTotalDirectoryEntries}`,
          );
        }
        entries.push(entry);
        totalDirectoryEntries += 1;
      }
    } finally {
      await handle.close().catch((error) => {
        if (error?.code !== "ERR_DIR_CLOSED") throw error;
      });
    }
    return entries.sort((left, right) => left.name === right.name ? 0 : left.name < right.name ? -1 : 1);
  };
  const localDirectory = async (directory, { allowLink = false } = {}) => {
    const entry = await optionalLstat(directory);
    if (!entry) return false;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) return null;
    if (entry.isSymbolicLink() && !allowLink) {
      throw new Error(`Task dependencies must use a local directory: ${directory}`);
    }
    const resolved = await realpath(directory);
    if (!pathInside(projectRoot, resolved)) {
      throw new Error(`Task dependency path escaped its managed project: ${directory}`);
    }
    return resolved;
  };
  const queueNestedNodeModules = async (packageDirectory, packagePath, depth) => {
    const nestedDirectory = path.join(packageDirectory, "node_modules");
    if (depth >= limits.maxNodeModulesNestingDepth) {
      if (await optionalLstat(nestedDirectory)) {
        throw treeLimitError(
          `Task dependency tree exceeds maxNodeModulesNestingDepth=${limits.maxNodeModulesNestingDepth}`,
        );
      }
      return;
    }
    pending.push({
      directory: nestedDirectory,
      prefix: `${packagePath}/node_modules`,
      depth: depth + 1,
    });
  };
  const scanGeneratedPrisma = async ({ directory, prefix }) => {
    const clientPackagePath = `${prefix}/@prisma/client`;
    const expectedClient = expectedPackages.get(clientPackagePath);
    const installedClient = installedPackages.get(clientPackagePath);
    if (!expectedClient || !installedClient
      || resolvedPackageName(clientPackagePath, expectedClient) !== "@prisma/client"
      || resolvedPackageName(clientPackagePath, installedClient) !== "@prisma/client") return false;
    const prismaDirectory = path.join(directory, ".prisma");
    if (!await localDirectory(prismaDirectory)) return false;
    const prismaEntries = await sortedEntries(prismaDirectory);
    if (prismaEntries.length !== 1 || prismaEntries[0].name !== "client") return false;
    const clientDirectory = path.join(prismaDirectory, "client");
    if (!await localDirectory(clientDirectory)) return false;
    const generatedPending = [{
      directory: clientDirectory,
      relative: `${prefix}/.prisma/client`,
      depth: 1,
    }];
    generatedArtifacts.push({ path: `${prefix}/.prisma/client`, type: "directory" });
    let files = 0;
    for (let index = 0; index < generatedPending.length; index += 1) {
      const current = generatedPending[index];
      if (current.depth > limits.maxNodeModulesNestingDepth) {
        throw treeLimitError(
          `Task dependency tree exceeds maxNodeModulesNestingDepth=${limits.maxNodeModulesNestingDepth}`,
        );
      }
      for (const entry of await sortedEntries(current.directory)) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") return false;
        const artifactPath = path.join(current.directory, entry.name);
        const artifactEntry = await optionalLstat(artifactPath);
        if (!artifactEntry) return false;
        if (artifactEntry.isSymbolicLink()) {
          throw new Error(`Task dependency generated artifacts must use local entries: ${artifactPath}`);
        }
        const resolvedArtifact = await realpath(artifactPath);
        if (!pathInside(projectRoot, resolvedArtifact)) {
          throw new Error(`Task dependency generated artifact escaped its managed project: ${artifactPath}`);
        }
        const relative = `${current.relative}/${entry.name}`;
        if (artifactEntry.isDirectory()) {
          generatedArtifacts.push({ path: relative, type: "directory" });
          generatedPending.push({ directory: artifactPath, relative, depth: current.depth + 1 });
          continue;
        }
        if (!artifactEntry.isFile()) return false;
        generatedArtifacts.push({ path: relative, type: "file", size: artifactEntry.size });
        files += 1;
      }
    }
    return files > 0;
  };

  for (let index = 0; index < pending.length; index += 1) {
    const current = pending[index];
    if (current.depth > limits.maxNodeModulesNestingDepth) {
      throw treeLimitError(
        `Task dependency tree exceeds maxNodeModulesNestingDepth=${limits.maxNodeModulesNestingDepth}`,
      );
    }
    const resolvedNodeModules = await localDirectory(current.directory);
    if (resolvedNodeModules === false) continue;
    if (!resolvedNodeModules) return null;
    const visitKey = process.platform === "win32" ? resolvedNodeModules.toLowerCase() : resolvedNodeModules;
    if (visited.has(visitKey)) return null;
    visited.add(visitKey);
    for (const entry of await sortedEntries(current.directory)) {
      if (entry.name === ".prisma") {
        if (!await scanGeneratedPrisma(current)) return null;
        continue;
      }
      if (entry.name.startsWith(".")) {
        if (!ALLOWED_SERVICE_ENTRIES.has(entry.name)) return null;
        continue;
      }
      if (entry.name.startsWith("@")) {
        const scopeDirectory = path.join(current.directory, entry.name);
        if (!await localDirectory(scopeDirectory)) return null;
        for (const scopedEntry of await sortedEntries(scopeDirectory)) {
          if (scopedEntry.name.startsWith(".")) return null;
          const packagePath = `${current.prefix}/${entry.name}/${scopedEntry.name}`;
          const packageDirectory = path.join(scopeDirectory, scopedEntry.name);
          if (!await localDirectory(packageDirectory, { allowLink: true })) return null;
          if (roots.size >= limits.maxPackageRoots) {
            throw treeLimitError(`Task dependency tree exceeds maxPackageRoots=${limits.maxPackageRoots}`);
          }
          roots.set(packagePath, packageDirectory);
          await queueNestedNodeModules(packageDirectory, packagePath, current.depth);
        }
        continue;
      }
      const packagePath = `${current.prefix}/${entry.name}`;
      const packageDirectory = path.join(current.directory, entry.name);
      if (!await localDirectory(packageDirectory, { allowLink: true })) return null;
      if (roots.size >= limits.maxPackageRoots) {
        throw treeLimitError(`Task dependency tree exceeds maxPackageRoots=${limits.maxPackageRoots}`);
      }
      roots.set(packagePath, packageDirectory);
      await queueNestedNodeModules(packageDirectory, packagePath, current.depth);
    }
  }
  return { roots, generatedArtifacts };
}

async function installedPackageMetadata({ projectRoot, packageDirectory, packagePath, expected, fileSystem, attestFile }) {
  try {
    const packageJsonPath = path.join(packageDirectory, "package.json");
    const resolvedPackageJson = await realpath(packageJsonPath);
    if (!pathInside(projectRoot, resolvedPackageJson)) {
      throw new Error(`Task dependency metadata escaped its managed project: ${packageJsonPath}`);
    }
    const packageJsonEntry = await lstat(resolvedPackageJson);
    if (!packageJsonEntry.isFile() || packageJsonEntry.isSymbolicLink()) return { present: true, valid: false };
    const packageJsonContent = await readBoundedFile(resolvedPackageJson, {
      maxBytes: MAX_PACKAGE_METADATA_BYTES,
      label: `Task dependency metadata ${packagePath}`,
      fileSystem,
      expectedEntry: packageJsonEntry,
    });
    attestFile?.(resolvedPackageJson, packageJsonEntry, packageJsonContent);
    const packageJson = JSON.parse(packageJsonContent.toString("utf8"));
    const expectedName = resolvedPackageName(packagePath, expected);
    const expectedVersion = expected.expectedPackageVersion ?? expected.version;
    if (packageJson.name !== expectedName
      || (expectedVersion != null && packageJson.version !== expectedVersion)) {
      return { present: true, valid: false };
    }
    return { present: true, valid: true, name: packageJson.name, version: packageJson.version ?? null };
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) return { present: true, valid: false };
    throw error;
  }
}

async function installedStateFingerprint({
  projectRoot,
  packageRoot,
  resolvedPackageRoot,
  expectedPackages,
  rootOptionalPackages,
  limits,
  fileSystem,
  attestFile,
}) {
  let installedLock;
  try {
    const installedLockPath = path.join(packageRoot, "node_modules", ".package-lock.json");
    const installedLockEntry = await optionalLstat(installedLockPath);
    if (!installedLockEntry?.isFile() || installedLockEntry.isSymbolicLink()) return null;
    if (!pathInside(path.join(resolvedPackageRoot, "node_modules"), await realpath(installedLockPath))) return null;
    const installedLockContent = await readBoundedFile(installedLockPath, {
      maxBytes: limits.maxPackageLockBytes,
      label: "Task installed lock",
      fileSystem,
      expectedEntry: installedLockEntry,
    });
    attestFile?.(installedLockPath, installedLockEntry, installedLockContent);
    installedLock = JSON.parse(installedLockContent.toString("utf8"));
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
  const installedPackages = boundedLockedPackages(installedLock, limits);
  const physicalState = await physicalPackageRoots({
    projectRoot,
    packageRoot,
    expectedPackages,
    installedPackages,
    limits,
  });
  if (!physicalState || physicalState.roots.size !== installedPackages.size) return null;
  const physicalPackages = physicalState.roots;
  for (const packagePath of physicalPackages.keys()) if (!installedPackages.has(packagePath)) return null;
  for (const packagePath of installedPackages.keys()) if (!expectedPackages.has(packagePath)) return null;

  const evidence = [];
  for (const [packagePath, expected] of expectedPackages) {
    const installed = installedPackages.get(packagePath);
    const packageDirectory = physicalPackages.get(packagePath);
    const optional = packageMayBeOmitted(rootOptionalPackages, packagePath, expected);
    if (!installed) {
      if (packageDirectory || !optional) return null;
      evidence.push({ packagePath, optional: true, present: false });
      continue;
    }
    const physical = await installedPackageMetadata({
      projectRoot,
      packageDirectory,
      packagePath,
      expected,
      fileSystem,
      attestFile,
    });
    if (!physical.valid || !samePackageIdentity(expected, installed)) return null;
    evidence.push({
      packagePath,
      optional,
      present: true,
      identity: packageIdentity(installed),
      packageName: physical.name,
      packageVersion: physical.version,
    });
  }
  if (physicalState.generatedArtifacts.length > 0) {
    evidence.push({ service: ".prisma", entries: physicalState.generatedArtifacts });
  }
  return createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
}

async function readMarker(packageRoot, markerName, { fileSystem }) {
  const markerPath = path.join(packageRoot, "node_modules", markerName);
  const markerEntry = await optionalLstat(markerPath);
  if (!markerEntry) return null;
  if (!markerEntry.isFile() || markerEntry.isSymbolicLink()) {
    throw new Error(`Task dependency evidence requires explicit cleanup: node_modules/${markerName}`);
  }
  try {
    const content = await readBoundedFile(markerPath, {
      maxBytes: MAX_MARKER_BYTES,
      label: `Task dependency evidence node_modules/${markerName}`,
      fileSystem,
      expectedEntry: markerEntry,
    });
    return JSON.parse(content.toString("utf8"));
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "TASK_DEPENDENCY_TREE_LIMIT"
      || error instanceof SyntaxError) return INVALID_MARKER;
    throw error;
  }
}

function invalidInstalledState() {
  const error = new Error("npm ci produced dependency state that does not match its lockfile");
  error.code = "TASK_DEPENDENCY_POST_INSTALL_INVALID";
  return {
    valid: false,
    code: error.code,
    state: "lock-state-mismatch",
    error,
  };
}

async function validateInstalledState(options) {
  return measureTaskOperation("dependency-full-proof", () => validateInstalledStateTraced(options), { detail: true });
}

async function validateInstalledStateTraced(options) {
  try {
    const fingerprint = await installedStateFingerprint(options);
    return fingerprint
      ? { valid: true, fingerprint }
      : invalidInstalledState();
  } catch (error) {
    if (error?.code !== "TASK_DEPENDENCY_TREE_LIMIT") throw error;
    return {
      valid: false,
      code: error.code,
      state: String(error.message),
      error,
    };
  }
}

function recordedFailureMatches(failure, { fingerprint, validation }) {
  return failure?.policy === INSTALL_POLICY
    && failure.lockfileSha256 === fingerprint
    && STABLE_FAILURE_CODES.has(failure.code)
    && failure.code === validation.code
    && failure.state === validation.state;
}

function isStableFailureEvidence(failure) {
  return failure && failure !== INVALID_MARKER
    && typeof failure.policy === "string"
    && typeof failure.lockfileSha256 === "string"
    && STABLE_FAILURE_CODES.has(failure.code)
    && typeof failure.state === "string";
}

async function recordPostInstallFailure({ packageRoot, fingerprint, validation, fileSystem, lease }) {
  if (!STABLE_FAILURE_CODES.has(validation.code)) {
    throw new Error(`Unsupported Task dependency failure code: ${validation.code}`);
  }
  const failurePath = path.join(packageRoot, "node_modules", FAILURE_MARKER_NAME);
  await writeJsonAtomically(failurePath, {
    policy: INSTALL_POLICY,
    lockfileSha256: fingerprint,
    code: validation.code,
    state: validation.state,
  }, { maxBytes: MAX_MARKER_BYTES, fileSystem, lease });
}

async function installedLockHash(packageRoot, limits, fileSystem) {
  const lockPath = path.join(packageRoot, "node_modules", ".package-lock.json");
  const entry = await optionalLstat(lockPath);
  if (!entry?.isFile() || entry.isSymbolicLink()) return null;
  const content = await readBoundedFile(lockPath, {
    maxBytes: limits.maxPackageLockBytes,
    label: "Task dependency installed lock",
    fileSystem,
    expectedEntry: entry,
  });
  return createHash("sha256").update(content).digest("hex");
}

async function verifyRetainedInstallation(root, marker, { fingerprint, expectedPackages, rootOptionalPackages, limits, fileSystem, lease, content }) {
  const modules = path.join(root, "node_modules");
  const failurePath = path.join(modules, FAILURE_MARKER_NAME);
  if (marker.sharedStorage || marker.policy !== INSTALL_POLICY || marker.lockfileSha256 !== fingerprint
      || !/^[a-f0-9]{64}$/u.test(marker.installedLockSha256 ?? "")
      || await optionalLstat(failurePath)
      || marker.installedLockSha256 !== await installedLockHash(root, limits, fileSystem)) {
    throw new Error("Retained npm installation evidence differs");
  }
  const files = content && new Map(content.files.map(file => [file.path, file]));
  const attestedFiles = [[failurePath, null]];
  const attestFile = files && ((file, entry, bytes) => {
    const relative = path.relative(modules, file).split(path.sep).join("/");
    const inventoried = files.get(relative);
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (inventoried?.sha256 !== digest || inventoried.bytes !== entry.size
        || inventoried.identity.dev !== String(entry.dev) || inventoried.identity.ino !== String(entry.ino)
        || inventoried.identity.birthtimeMs !== entry.birthtimeMs
        || (relative === ".package-lock.json" && digest !== marker.installedLockSha256)) {
      throw new Error("Retained npm graph evidence differs from the dependency inventory");
    }
    attestedFiles.push([file, entry]);
  });
  const validation = await validateInstalledState({ projectRoot: root, packageRoot: root, resolvedPackageRoot: root,
    expectedPackages, rootOptionalPackages, limits, fileSystem, attestFile });
  await assertLeaseOwned(lease);
  if (!validation.valid || marker.installedStateSha256 !== validation.fingerprint) {
    throw new Error("Retained npm package graph differs from its success marker");
  }
  return attestedFiles;
}

async function hasProjectNpmConfiguration(packageRoot, projectRoot) {
  // Config bytes may contain credentials. Presence alone keeps the existing
  // source-local npm cwd; never copy/read project config into shared inputs.
  for (let cursor = packageRoot; pathInside(projectRoot, cursor); cursor = path.dirname(cursor)) {
    if (await optionalLstat(path.join(cursor, ".npmrc"))) return true;
    if (cursor === projectRoot || cursor === path.dirname(cursor)) break;
  }
  return false;
}

function withoutVersion({ version, ...value }) {
  return value;
}

function dependencyLockInputs(lock) {
  const { packages, ...fields } = withoutVersion(lock);
  return { ...fields, packages: packages?.[""] ? { ...packages, "": withoutVersion(packages[""]) } : packages };
}

async function seedFromInstalledMain({ mainProjectRoot, relativeProject, manifest, lock, root, fingerprint, limits,
  fileSystem, expectedPackages, rootOptionalPackages, lease }) {
  const packageRoot = path.resolve(mainProjectRoot, relativeProject);
  const modules = path.join(packageRoot, "node_modules");
  const modulesEntry = await optionalLstat(modules);
  if (!modulesEntry?.isDirectory() || modulesEntry.isSymbolicLink()) return false;
  const resolvedProject = await realpath(mainProjectRoot);
  const resolvedPackage = await realpath(packageRoot);
  if (!pathInside(resolvedProject, resolvedPackage) || await hasProjectNpmConfiguration(packageRoot, mainProjectRoot)) return false;
  const readMetadata = async (name, maxBytes) => {
    const file = path.join(packageRoot, name);
    const expectedEntry = await optionalLstat(file);
    if (!expectedEntry?.isFile() || expectedEntry.isSymbolicLink()) return null;
    try {
      return JSON.parse((await readBoundedFile(file, {
        maxBytes, expectedEntry, label: "Main dependency source", fileSystem,
      })).toString("utf8"));
    } catch (error) {
      if (error instanceof SyntaxError || error.code === "ENOENT") return null;
      throw error;
    }
  };
  const mainManifest = await readMetadata("package.json", MAX_PACKAGE_METADATA_BYTES);
  const mainLock = await readMetadata("package-lock.json", limits.maxPackageLockBytes);
  if (!mainManifest || !mainLock || !isDeepStrictEqual(withoutVersion(manifest), withoutVersion(mainManifest))
      || !isDeepStrictEqual(dependencyLockInputs(lock), dependencyLockInputs(mainLock))) return false;
  const originalLockHash = await installedLockHash(packageRoot, limits, fileSystem);
  if (!originalLockHash || !(await validateInstalledState({
    projectRoot: resolvedProject, packageRoot, resolvedPackageRoot: resolvedPackage,
    expectedPackages, rootOptionalPackages, limits, fileSystem,
  })).valid) return false;

  await assertLeaseOwned(lease);
  const destination = path.join(root, "node_modules");
  await measureTaskOperation("dependency-reuse-installed-main", () => snapshotInstalledDependencies({
    projectRoot: resolvedProject, source: path.join(resolvedPackage, "node_modules"),
    destination, limits, signal: lease?.signal,
  }), { detail: true });
  const validation = await validateInstalledState({
    projectRoot: root, packageRoot: root, resolvedPackageRoot: await realpath(root),
    expectedPackages, rootOptionalPackages, limits, fileSystem,
  });
  const installedLockSha256 = await installedLockHash(root, limits, fileSystem);
  if (!validation.valid || originalLockHash !== installedLockSha256
      || originalLockHash !== await installedLockHash(packageRoot, limits, fileSystem)) {
    throw new Error("Installed main dependencies changed during reuse");
  }
  await writeJsonAtomically(path.join(destination, MARKER_NAME), {
    policy: INSTALL_POLICY, lockfileSha256: fingerprint, installedStateSha256: validation.fingerprint, installedLockSha256,
  }, { maxBytes: MAX_MARKER_BYTES, fileSystem, lease });
  return true;
}

async function prepareNpmProject({
  ...options
}) {
  return measureTaskOperation("dependency-project", () => prepareNpmProjectTraced(options), { detail: true });
}

async function prepareNpmProjectTraced({
  projectRoot,
  resolvedProjectRoot,
  lockfile,
  runNpm,
  limits,
  fileSystem,
  lease,
  verify,
  sharedDependencies = null,
  directoryReuse = false,
  resolveMainProjectRoot = null,
  recovery = null,
}) {
  await assertLeaseOwned(lease);
  const packageRoot = path.dirname(lockfile);
  if (!pathInside(projectRoot, packageRoot)) {
    throw new Error(`Task dependency lockfile is outside its project root: ${lockfile}`);
  }
  const [lockfileEntry, packageEntry] = await Promise.all([
    optionalLstat(lockfile),
    optionalLstat(path.join(packageRoot, "package.json")),
  ]);
  await assertLeaseOwned(lease);
  if (!lockfileEntry?.isFile() || lockfileEntry.isSymbolicLink()) {
    throw new Error(`Tracked npm lockfile must be a local file: ${lockfile}`);
  }
  if (!packageEntry?.isFile()) {
    throw new Error(`Tracked npm lockfile has no adjacent package.json: ${lockfile}`);
  }
  const resolvedLockfile = await realpath(lockfile);
  if (!pathInside(resolvedProjectRoot, resolvedLockfile)) {
    throw new Error(`Task dependency lockfile escaped its project root: ${lockfile}`);
  }
  const resolvedPackageRoot = path.dirname(resolvedLockfile);
  const lockfileContent = await readBoundedFile(resolvedLockfile, {
    maxBytes: limits.maxPackageLockBytes,
    label: "Task dependency source",
    fileSystem,
    expectedEntry: lockfileEntry,
  });
  await assertLeaseOwned(lease);
  const lock = JSON.parse(lockfileContent.toString("utf8"));
  const expectedPackages = await linkedPackageExpectations({
    projectRoot: resolvedProjectRoot,
    packageRoot,
    lock,
    expectedPackages: boundedLockedPackages(lock, limits, { source: true }),
    fileSystem,
  });
  await assertLeaseOwned(lease);
  const rootOptionalPackages = boundedRootOptionalPackages(lock, limits);
  const fingerprint = createHash("sha256")
    .update(INSTALL_POLICY)
    .update("\0")
    .update(JSON.stringify([process.version, process.platform, process.arch, process.versions.modules]))
    .update("\0")
    .update(await readBoundedFile(path.join(packageRoot, "package.json"), {
      maxBytes: MAX_PACKAGE_METADATA_BYTES, label: "Task package manifest", fileSystem, expectedEntry: packageEntry,
    }))
    .update("\0")
    .update(lockfileContent)
    .update("\0")
    .update(JSON.stringify([...expectedPackages]))
    .digest("hex");
  const relativeProject = path.relative(projectRoot, packageRoot).split(path.sep).join("/") || ".";
  const manifestContent = await readBoundedFile(path.join(packageRoot, "package.json"), {
    maxBytes: MAX_PACKAGE_METADATA_BYTES, label: "Task package manifest", fileSystem, expectedEntry: packageEntry,
  });
  const manifest = JSON.parse(manifestContent.toString("utf8"));
  const reusable = !["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"]
    .some(key => manifest.scripts?.[key])
    && !await hasProjectNpmConfiguration(packageRoot, projectRoot)
    && !manifest.workspaces && [...expectedPackages.values()].every(value => !value.link
      && !/^(?:file:|link:|workspace:)/u.test(String(value.resolved ?? "")));
  const assertSourceContext = async () => {
    if (await hasProjectNpmConfiguration(packageRoot, projectRoot)) throw new Error("Task npm configuration changed during shared input preparation");
  };
  if (recovery) {
    if (!sharedDependencies || !reusable || fingerprint !== recovery.fingerprint) {
      throw new Error("Exact recovery compatibility does not match the managed package");
    }
    return reuseTaskDependencyInputs({ packageRoot, fingerprint, manifestContent, lockfileContent,
      withOwner: sharedDependencies, lease, limits, assertSourceContext, recovery: {
        ...recovery, verifyInstallation: (root, marker, sharedLease, content) => verifyRetainedInstallation(root, marker,
          { fingerprint, expectedPackages, rootOptionalPackages, limits, fileSystem, lease: sharedLease, content }),
      } });
  }
  let nodeModulesExists = await assertLocalNodeModules(packageRoot, resolvedPackageRoot);
  let existingShared = await readMarker(packageRoot, MARKER_NAME, { fileSystem });
  if (existingShared?.sharedStorage && !reusable) {
    await assertLeaseOwned(lease);
    await retainSharedTaskDependencies(packageRoot, existingShared, () => assertLeaseOwned(lease));
    nodeModulesExists = false;
    existingShared = null;
    await assertLeaseOwned(lease);
  }
  if (sharedDependencies && reusable && (!nodeModulesExists
      || existingShared?.sharedStorage)) {
    const result = await reuseTaskDependencyInputs({ packageRoot, fingerprint, manifestContent, lockfileContent,
      withOwner: sharedDependencies, lease, limits, verify,
      directoryReuse: directoryReuse || existingShared?.sharedStorage?.kind === DIRECTORY_INPUT,
      previousDependencyMarker: existingShared,
      assertSourceContext,
      prepareFromMain: resolveMainProjectRoot ? async (root, sharedLease) => {
        const mainProjectRoot = await resolveMainProjectRoot();
        return !!mainProjectRoot && seedFromInstalledMain({
          mainProjectRoot, relativeProject, manifest, lock, root, fingerprint, limits, fileSystem,
          expectedPackages, rootOptionalPackages, lease: sharedLease,
        });
      } : null,
      prepare: (root, sharedLease) => prepareNpmProject({ projectRoot: root, resolvedProjectRoot: root,
        lockfile: path.join(root, "package-lock.json"), runNpm, limits, fileSystem, lease: sharedLease, verify: true }),
    });
    if (result.sharedStorage.kind === DIRECTORY_INPUT) {
      return { manager: "npm", project: relativeProject, lockfile: "package-lock.json", fingerprint, ...result };
    }
    const validated = await prepareNpmProject({ projectRoot, resolvedProjectRoot, lockfile,
      runNpm: null, limits, fileSystem, lease, verify: true });
    return { ...validated, ...result };
  }
  let successMarker = null;
  let failureMarker = null;
  let validation = invalidInstalledState();
  if (nodeModulesExists) {
    [successMarker, failureMarker] = await Promise.all([
      readMarker(packageRoot, MARKER_NAME, { fileSystem }),
      readMarker(packageRoot, FAILURE_MARKER_NAME, { fileSystem }),
    ]);
    const installedLockSha256 = await measureTaskOperation("dependency-installed-lock-proof",
      () => installedLockHash(packageRoot, limits, fileSystem), { detail: true });
    if (!verify && !failureMarker && installedLockSha256
      && successMarker?.installedLockSha256 === installedLockSha256
      && successMarker?.policy === INSTALL_POLICY
      && successMarker.lockfileSha256 === fingerprint && /^[a-f0-9]{64}$/u.test(successMarker.installedStateSha256 ?? "")) {
      await assertLeaseOwned(lease);
      recordTaskOperationTiming("dependency-fast-proof", { reused: true }, { detail: true });
      return { manager: "npm", project: relativeProject, lockfile: "package-lock.json", prepared: false, fingerprint };
    }
    validation = await validateInstalledState({
        projectRoot: resolvedProjectRoot,
        packageRoot,
        resolvedPackageRoot,
        expectedPackages,
        rootOptionalPackages,
        limits,
        fileSystem,
      });
    await assertLeaseOwned(lease);
    const failurePath = path.join(packageRoot, "node_modules", FAILURE_MARKER_NAME);
    if (recordedFailureMatches(failureMarker, { fingerprint, validation })) throw validation.error;
    const changedPolicyOrLock = isStableFailureEvidence(failureMarker)
      && (failureMarker.policy !== INSTALL_POLICY || failureMarker.lockfileSha256 !== fingerprint);
    if (failureMarker) {
      await assertLeaseOwned(lease);
      await fileSystem.rm(failurePath, { force: true });
      await assertLeaseOwned(lease);
    }
    if (!validation.valid && validation.code === "TASK_DEPENDENCY_TREE_LIMIT" && !changedPolicyOrLock) {
      throw validation.error;
    }
    if (validation.valid
      && successMarker?.policy === INSTALL_POLICY
      && successMarker.lockfileSha256 === fingerprint
      && successMarker.installedStateSha256 === validation.fingerprint) {
      await assertLeaseOwned(lease);
      if (successMarker.installedLockSha256 !== installedLockSha256) {
        await writeJsonAtomically(path.join(packageRoot, "node_modules", MARKER_NAME), {
          policy: INSTALL_POLICY,
          lockfileSha256: fingerprint,
          installedStateSha256: validation.fingerprint,
          installedLockSha256,
        }, { maxBytes: MAX_MARKER_BYTES, fileSystem, lease });
        await assertLeaseOwned(lease);
      }
      return { manager: "npm", project: relativeProject, lockfile: "package-lock.json", prepared: false, fingerprint };
    }
  }

  if (typeof runNpm !== "function") {
    throw new Error("Task dependency installation requires an owned external-process runner");
  }
  await assertLeaseOwned(lease);
  await measureTaskOperation("dependency-npm", () => runNpm([...NPM_CI_ARGS],
    { cwd: packageRoot, lease, signal: lease?.signal ?? null }), { detail: true });
  await assertLeaseOwned(lease);
  if (!await assertLocalNodeModules(packageRoot, resolvedPackageRoot)) {
    await assertLeaseOwned(lease);
    await mkdir(path.join(packageRoot, "node_modules"), { recursive: true });
    await assertLeaseOwned(lease);
  }
  validation = await validateInstalledState({
    projectRoot: resolvedProjectRoot,
    packageRoot,
    resolvedPackageRoot,
    expectedPackages,
    rootOptionalPackages,
    limits,
    fileSystem,
  });
  await assertLeaseOwned(lease);
  if (!validation.valid) {
    await recordPostInstallFailure({ packageRoot, fingerprint, validation, fileSystem, lease });
    await assertLeaseOwned(lease);
    await fileSystem.rm(path.join(packageRoot, "node_modules", MARKER_NAME), { force: true });
    await assertLeaseOwned(lease);
    throw validation.error;
  }
  await assertLeaseOwned(lease);
  await writeJsonAtomically(path.join(packageRoot, "node_modules", MARKER_NAME), {
    policy: INSTALL_POLICY,
    lockfileSha256: fingerprint,
    installedStateSha256: validation.fingerprint,
    installedLockSha256: await installedLockHash(packageRoot, limits, fileSystem),
  }, { maxBytes: MAX_MARKER_BYTES, fileSystem, lease });
  await assertLeaseOwned(lease);
  await fileSystem.rm(path.join(packageRoot, "node_modules", FAILURE_MARKER_NAME), { force: true });
  await assertLeaseOwned(lease);
  return { manager: "npm", project: relativeProject, lockfile: "package-lock.json", prepared: true, fingerprint };
}

export async function prepareTaskWorktreeDependencies({
  projectRoot,
  lockfiles = [],
  lockPath = null,
  limits: limitOverrides = {},
  runNpm = null,
  lease = null,
  fileSystem: fileSystemOverrides = {},
  verify = true,
  sharedDependencies = null,
  directoryReuse = false,
  resolveMainProjectRoot = null,
  recovery = null,
} = {}) {
  if (lockPath && lease) {
    throw new Error("Task dependency caller must combine its owner with the dependency lock lease");
  }
  const operation = async (lockLease = null) => {
    const activeLease = lease ?? lockLease;
    await assertLeaseOwned(activeLease);
    const root = path.resolve(String(projectRoot ?? ""));
    const rootEntry = await lstat(root);
    if (rootEntry.isSymbolicLink() || !rootEntry.isDirectory()) {
      throw new Error(`Task dependency project root must use a local directory: ${root}`);
    }
    const resolvedRoot = await realpath(root);
    const limits = resolvedTreeLimits(limitOverrides);
    const fileSystem = { ...DEFAULT_FILE_SYSTEM, ...fileSystemOverrides };
    const normalizedLockfiles = [...new Set(lockfiles.map((lockfile) => path.resolve(lockfile)))].sort();
    if (recovery && (!activeLease || normalizedLockfiles.length !== 1)) {
      throw new Error("Dependency input recovery requires one lockfile and its Task lease");
    }
    const results = [];
    for (const lockfile of normalizedLockfiles) {
      await assertLeaseOwned(activeLease);
      results.push(await prepareNpmProject({
        projectRoot: root,
        resolvedProjectRoot: resolvedRoot,
        lockfile,
        runNpm,
        limits,
        fileSystem,
        lease: activeLease,
        verify,
        sharedDependencies,
        directoryReuse,
        resolveMainProjectRoot,
        recovery,
      }));
      await assertLeaseOwned(activeLease);
    }
    return results;
  };
  return lockPath ? withInterprocessLocks([lockPath], operation) : operation(lease);
}
