import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { taskRepositoryKey } from "../../domain/task-git-reference.mjs";
import { nativePhysicalIdentity } from "./native-capture-inventory.mjs";
import { readRuntimeManifest, readRuntimePointer } from "./runtime-installation-custody.mjs";
import { runtimePreviousRelease } from "./runtime-release-retention-policy.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const missing = error => { if (error.code === "ENOENT") return null; throw error; };
export const disposalContains = (parent, child) => {
  const relative = path.relative(path.resolve(parent).toLowerCase(), path.resolve(child).toLowerCase());
  return !relative || relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
};

// An immutable, signed operational input, not a cache, filesystem discovery
// policy, or second lifecycle ledger. Canonical live roots are added below;
// explicitly supplied roots cover external OP/private readers and user data.
export async function readDisposalLiveSet(descriptor) {
  if (!path.isAbsolute(descriptor?.path ?? "") || !/^[a-f0-9]{64}$/u.test(descriptor.sha256 ?? "")
    || !Number.isSafeInteger(descriptor.bytes) || descriptor.bytes < 1 || descriptor.bytes > 1024 * 1024) {
    throw Error("Exact disposal live-set input required");
  }
  const before = await lstat(descriptor.path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size !== BigInt(descriptor.bytes)) throw Error("Disposal live-set redirected");
  const raw = await readFile(descriptor.path), after = await lstat(descriptor.path, { bigint: true });
  if (["dev", "ino", "birthtimeNs", "mtimeNs", "ctimeNs", "size", "nlink"].some(key => before[key] !== after[key])
    || raw.length !== descriptor.bytes || hash(raw) !== descriptor.sha256 || !Buffer.from(raw.toString("utf8")).equals(raw)) {
    throw Error("Disposal live-set changed");
  }
  const value = JSON.parse(raw);
  if (value.kind !== "explicit-technical-disposal-live-set-v1" || !Array.isArray(value.roots)
    || value.roots.length < 1 || value.roots.length > 1024 || value.roots.some(item => !path.isAbsolute(item.path ?? "")
      || !["directory", "git-source", "object-store", "installation", "user-data"].includes(item.kind)
      || typeof item.reason !== "string" || !item.reason)) throw Error("Disposal live-set malformed");
  if (value.preparedRuntimeSources !== undefined) {
    const sources = value.preparedRuntimeSources;
    if (!Array.isArray(sources) || sources.length > 256 || sources.some(item => {
      const binding = item?.binding;
      return !path.isAbsolute(item?.manifestFile ?? "") || !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(binding?.releaseId ?? "")
        || !/^[a-f0-9]{64}$/u.test(binding?.manifestSha256 ?? "")
        || ["dev", "ino", "birthFileTime"].some(key => !/^\d+$/u.test(binding?.root?.[key] ?? ""));
    }) || new Set(sources.map(item => item.binding.releaseId.toLowerCase())).size !== sources.length) {
      throw Error("Prepared runtime source evidence malformed");
    }
  }
  return value;
}

async function plainDirectory(root) {
  const info = await lstat(root, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error("Live dependency redirected");
  const resolved = await realpath(root);
  if (resolved.toLowerCase() !== path.resolve(root).toLowerCase()) throw Error("Live dependency has redirected ancestor");
  return nativePhysicalIdentity(info);
}

async function absentWorktreeRegistration(git, check) {
  const gitCommon = path.dirname(path.dirname(git));
  if (path.basename(path.dirname(git)).toLowerCase() !== "worktrees" || path.basename(gitCommon).toLowerCase() !== ".git") return null;
  const source = path.dirname(gitCommon);
  check(git);
  check(source);
  for (let cursor = source; ; cursor = path.dirname(cursor)) {
    const info = await lstat(cursor).catch(missing);
    if (info) {
      await plainDirectory(cursor);
      return cursor === source ? null : source;
    }
    if (path.dirname(cursor) === cursor) return null;
  }
}

async function preparedCheckpoint(dataDir, projectRoot) {
  const metadata = path.join(dataDir, "release-repositories", taskRepositoryKey(projectRoot));
  const file = path.join(metadata, "checkpoint.json"), before = await lstat(file, { bigint: true }).catch(missing);
  if (!before) return { file, binding: null };
  if (!before.isFile() || before.isSymbolicLink() || before.size > 1024n * 1024n
    || (await realpath(file)).toLowerCase() !== path.resolve(file).toLowerCase()) throw Error("Prepared release checkpoint redirected");
  const raw = await readFile(file), after = await lstat(file, { bigint: true });
  const keys = ["dev", "ino", "birthtimeNs", "mtimeNs", "ctimeNs", "size", "nlink"];
  if (keys.some(key => before[key] !== after[key]) || !Buffer.from(raw.toString("utf8")).equals(raw)) {
    throw Error("Prepared release checkpoint changed");
  }
  const value = JSON.parse(raw);
  if (!["prepared", "frozen"].includes(value.phase)) return { file, binding: null };
  if (value.schemaVersion !== 2 || value.compositionPolicy !== "main-selected-git-merge-v1"
    || !/^[a-f0-9]{64}$/u.test(value.manifestHash ?? "")
    || value.manifestFile != null && !path.isAbsolute(value.manifestFile)) throw Error("Prepared release checkpoint unavailable");
  return { file, metadata, binding: { checkpointSha256: hash(raw),
    checkpointIdentity: Object.fromEntries(keys.map(key => [key, String(before[key])])),
    manifestFile: value.manifestFile ?? path.join(metadata, "evidence", value.manifestHash + ".json"),
    manifestHash: value.manifestHash } };
}

async function nativeBorrowingStores(dataDir, target) {
  const children = async (directory, pattern) =>
    (await readdir(directory, { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    })).filter(entry => pattern.test(entry.name) && entry.isDirectory() && !entry.isSymbolicLink())
      .map(entry => path.join(directory, entry.name));
  const releaseOwners = await children(path.join(dataDir, "release-repositories"), /^[a-f0-9]{12}$/u);
  const parents = [path.join(dataDir, "task-native-merges"), ...releaseOwners.map(root => path.join(root, "native-merges"))];
  const roots = [];
  for (const parent of parents) {
    for (const root of await children(parent, /^[a-f0-9]{24}$/u)) {
      const store = path.join(root, "repository", ".git", "objects");
      if (!disposalContains(target, store) && await lstat(path.join(store, "info", "alternates")).catch(missing)) {
        roots.push({ path: store, kind: "object-store", reason: "native-capture-borrower" });
      }
    }
  }
  return roots;
}

// Only canonical roots and their Git metadata/alternates are read. Old audit
// contents, detached objects, ZIPs and fixture payloads are not traversed here.
export async function assertDisposalUnreachable({ target, dataDir, runtimeRoot, taskBoard, liveSet,
  readClaimCustodyNamespace, localUserRoot, includeDependencies = false, owningRepository }) {
  if (typeof taskBoard?.list !== "function" || typeof readClaimCustodyNamespace !== "function") throw Error("Canonical disposal readers required");
  const input = owningRepository
    ? { roots: [{ path: owningRepository, kind: "git-source", reason: "canonical-source" }] }
    : await readDisposalLiveSet(liveSet);
  const roots = [...input.roots];
  if (!owningRepository) roots.push({ path: liveSet.path, kind: "directory", reason: "signed-live-set-input" });
  else roots.push(...await nativeBorrowingStores(dataDir, target));
  const preparedRuntimeSources = input.preparedRuntimeSources ?? [];
  for (const { binding, manifestFile } of preparedRuntimeSources) {
    roots.push({ path: manifestFile, kind: "directory", reason: "prepared-runtime-source-evidence" },
      { path: path.join(runtimeRoot, "releases", binding.releaseId), kind: "directory", reason: "prepared-runtime-body" });
  }
  const tasks = taskBoard.list({ includeDone: true });
  if (!Array.isArray(tasks)) throw Error("Canonical live Task census unavailable");
  for (const task of tasks) {
    for (const reference of task.gitReferences ?? []) roots.push({ path: reference.projectRoot, kind: "git-source", reason: "canonical-source" });
    if (task.status !== "done" || task.workflowStatus !== "done" || !task.completedAt) {
      const parent = path.join(dataDir, "task-worktrees", task.id);
      roots.push({ path: parent, kind: "directory", reason: "open-task" });
      for (const entry of await readdir(parent, { withFileTypes: true }).catch(error => { if (error.code === "ENOENT") return []; throw error; })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) throw Error("Open Task source redirected");
        const root = path.join(parent, entry.name);
        if (await lstat(path.join(root, ".git")).catch(missing)) roots.push({ path: root, kind: "git-source", reason: "open-task-source" });
      }
      const integrate = path.join(parent, "integrate");
      for (const entry of await readdir(integrate, { withFileTypes: true }).catch(error => {
        if (error.code === "ENOENT") return [];
        throw error;
      })) {
        if (!/^[a-f0-9]{24}$/u.test(entry.name)) continue;
        if (!entry.isDirectory() || entry.isSymbolicLink()) throw Error("Open Task Integrate capture redirected");
        const root = path.join(integrate, entry.name, "repository");
        if (await lstat(path.join(root, ".git")).catch(missing)) roots.push({ path: root, kind: "git-source", reason: "open-task-integrate-source" });
      }
    }
    const namespace = await readClaimCustodyNamespace(task.id);
    if (namespace) roots.push({ path: namespace.custodyRoot ?? namespace.repositoryRoot ?? path.join(dataDir, "task-custody"), kind: "directory", reason: "canonical-claim-custody" });
  }
  // Canonical dev and independent custody are always live; task cards and the
  // journal cannot be disposal targets in the typed namespace in any case.
  roots.push({ path: path.join(dataDir, "dev-worktrees"), kind: "directory", reason: "canonical-dev" },
    { path: path.join(dataDir, "task-custody"), kind: "directory", reason: "canonical-claim-custody" },
    { path: runtimeRoot, kind: "installation", reason: "current-production" });
  for (const [namespace, child, reason] of [["dev-worktrees", "", "canonical-dev-source"], ["task-custody", "repository", "canonical-claim-source"]]) {
    const parent = path.join(dataDir, namespace);
    for (const entry of await readdir(parent, { withFileTypes: true }).catch(error => { if (error.code === "ENOENT") return []; throw error; })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw Error("Canonical live source namespace redirected");
      const root = path.join(parent, entry.name, child);
      if (await lstat(path.join(root, ".git")).catch(missing)) roots.push({ path: root, kind: "git-source", reason });
    }
  }
  if (localUserRoot && await lstat(localUserRoot).catch(missing)) {
    const resolved = await realpath(localUserRoot);
    if (resolved.toLowerCase() !== path.resolve(runtimeRoot).toLowerCase()) {
      roots.push({ path: resolved, kind: await lstat(path.join(resolved, "current.json")).catch(missing) ? "installation" : "user-data", reason: "local-user-data" });
    }
  }
  // The current prepared workspace is one live unit, including metadata
  // siblings. Discover it from already-live canonical sources, never from old
  // audit payloads or a historical copy's self-declared checkpoint.
  const prepared = new Map();
  const addPrepared = async (projectRoot, destination) => {
    const key = taskRepositoryKey(projectRoot);
    if (prepared.has(key)) return;
    const value = await preparedCheckpoint(dataDir, projectRoot); prepared.set(key, { projectRoot, ...value });
    if (!value.binding) return;
    for (const [file, kind] of [[path.join(value.metadata, "repository"), "git-source"],
      [value.file, "directory"], [path.join(value.metadata, "native-preparation.json"), "directory"],
      [path.join(value.metadata, "evidence"), "directory"], [value.binding.manifestFile, "directory"]]) {
      destination.push({ path: file, kind, reason: "active-prepared-release", preparedReference: value.binding });
    }
  };
  for (const item of [...roots]) if (item.kind === "git-source") await addPrepared(item.path, roots);
  const visited = new Set(), records = [];
  const check = root => {
    if (disposalContains(target, root) || disposalContains(root, target)) throw Error("Disposal group intersects live dependency: " + root);
  };
  const pending = [];
  const uniqueRoots = [...new Map(roots.map(item => [item.kind + ":" + path.resolve(item.path).toLowerCase(), item])).values()]
    .sort((left, right) => (left.kind + left.path).localeCompare(right.kind + right.path));
  for (const item of uniqueRoots) {
    if (!path.isAbsolute(item.path ?? "")) throw Error("Live dependency path unavailable");
    if (item.kind === "installation") {
      check(path.join(item.path, "config.json"));
      // Technical artifact namespaces also live under data; protect live user
      // state/ledgers, not their parent (which would retain every disposable).
      for (const name of await readdir(path.join(item.path, "data"))) {
        if (/\.sqlite(?:-|$)/u.test(name) || ["images", "audio", "attachments", "delivery-outbox", "claude-runs"].includes(name)) check(path.join(item.path, "data", name));
      }
      for (const relative of ["attachments", "history", "logs"]) check(path.join(item.path, relative));
      const pointer = await readRuntimePointer(item.path);
      if (!pointer?.current) throw Error("Live installation pointer unavailable");
      for (const id of [pointer.current, runtimePreviousRelease(pointer)].filter(Boolean)) {
        const root = path.join(item.path, "releases", id); check(root);
        records.push({ path: root, identity: await plainDirectory(root), reason: item.reason });
        const { manifest } = await readRuntimeManifest(root);
        if (Object.hasOwn(manifest, "sourceRoot")) {
          if (!path.isAbsolute(manifest.sourceRoot ?? "")) throw Error("Installed source pin malformed");
          check(manifest.sourceRoot);
          if (await lstat(manifest.sourceRoot).catch(missing)) {
            // Append to this bounded live-root iteration, not a payload walk.
            uniqueRoots.push({ path: manifest.sourceRoot, kind: "git-source", reason: "installed-runtime-source" });
          }
        }
      }
      records.push({ installation: item.path, pointerSha256: hash(JSON.stringify(pointer)) });
      continue;
    }
    check(item.path);
    const info = await lstat(item.path, { bigint: true }).catch(missing);
    if (!info) {
      // The live reference remains protected while its canonical owner repairs
      // a missing derivative; unrelated obsolete groups can still be checked.
      if (item.preparedReference) {
        records.push({ path: item.path, absent: true, reason: item.reason, preparedReference: item.preparedReference });
        continue;
      }
      // A known not-yet-created open Task remains protected by its path.
      if (["open-task", "canonical-claim-custody", "canonical-dev", "canonical-source", "local-user-data"].includes(item.reason)) continue;
      throw Error("Declared live dependency absent: " + item.path);
    }
    if (info.isSymbolicLink()) throw Error("Live dependency redirected");
    if (item.kind === "object-store") pending.push(item.path);
    if (item.kind === "git-source") {
      let cursor = item.path, git, linkedMarker;
      for (;;) {
        const marker = path.join(cursor, ".git"), markerInfo = await lstat(marker).catch(missing);
        if (markerInfo) {
          if (markerInfo.isSymbolicLink()) throw Error("Live Git marker redirected");
          if (markerInfo.isDirectory()) git = marker;
          else {
            if (!markerInfo.isFile() || markerInfo.size > 8192) throw Error("Live Git marker malformed");
            linkedMarker = await readFile(marker, "utf8");
            const match = /^gitdir: ([^\r\n]+)\r?\n?$/u.exec(linkedMarker);
            if (!match) throw Error("Live Git marker malformed");
            git = path.resolve(cursor, match[1]);
          }
          break;
        }
        const parent = path.dirname(cursor); if (parent === cursor) throw Error("Live Git custody unavailable"); cursor = parent;
      }
      if (["canonical-dev-source", "open-task-source"].includes(item.reason)
          && cursor === item.path && linkedMarker && !await lstat(git).catch(missing)) {
        const retiredSource = await absentWorktreeRegistration(git, check);
        if (retiredSource && !await lstat(git).catch(missing) && !await lstat(retiredSource).catch(missing)
            && await readFile(path.join(cursor, ".git"), "utf8") === linkedMarker) {
          records.push({ path: item.path, identity: nativePhysicalIdentity(info), reason: item.reason,
            missingRegistration: git, missingSource: retiredSource, linkedMarkerSha256: hash(linkedMarker) });
          continue;
        }
      }
      await plainDirectory(git); check(git);
      const common = await readFile(path.join(git, "commondir"), "utf8").catch(missing);
      if (common !== null) {
        if (!/^[^\r\n]+\r?\n?$/u.test(common)) throw Error("Live Git common marker malformed");
        git = path.resolve(git, common.trim()); await plainDirectory(git); check(git);
      }
      await addPrepared(cursor, uniqueRoots);
      pending.push(path.join(git, "objects"));
    }
    records.push({ path: item.path, identity: nativePhysicalIdentity(info), reason: item.reason,
      ...(item.preparedReference ? { preparedReference: item.preparedReference } : {}) });
  }
  while (pending.length) {
    const root = pending.shift(), resolved = await realpath(root), key = resolved.toLowerCase();
    check(root); check(resolved);
    if (visited.has(key)) continue;
    if (visited.size >= 2048) throw Error("Live object-store graph exceeds bound");
    visited.add(key);
    const identity = await plainDirectory(root);
    const alternate = path.join(root, "info", "alternates");
    const info = await lstat(alternate).catch(missing);
    if (info && (!info.isFile() || info.isSymbolicLink() || info.size > 65536)) throw Error("Live alternates unavailable");
    const raw = info ? await readFile(alternate, "utf8") : null;
    if (raw !== null) for (const line of raw.split(/\r?\n/u).filter(Boolean)) pending.push(path.resolve(root, line));
    records.push({ path: resolved, identity, alternatesSha256: raw === null ? null : hash(raw) });
  }
  for (const value of prepared.values()) {
    const current = await preparedCheckpoint(dataDir, value.projectRoot);
    if (JSON.stringify(current.binding) !== JSON.stringify(value.binding)) throw Error("Prepared release references changed during disposal proof");
  }
  return { inputSha256: owningRepository ? hash(JSON.stringify(input)) : liveSet.sha256, dependenciesSha256: hash(JSON.stringify(records)), liveRoots: records.length,
    ...(preparedRuntimeSources.length ? { preparedRuntimeSources } : {}),
    ...(includeDependencies ? { dependencies: records } : {}) };
}
