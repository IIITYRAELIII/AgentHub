import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { taskRepositoryKey } from "../../domain/task-git-reference.mjs";

export const AUTOMATIC_NATIVE_DISPOSAL = "obsolete-native-capture-disposal-v1";
const absent = error => { if (error.code === "ENOENT") return null; throw error; };
const hash = value => createHash("sha256").update(value).digest("hex");
const syncPolicies = new Set(["manual-main-dev-sync-v1", "agreed-main-dev-sync-v1", "published-main-dev-sync-v1"]);

export function automaticNativeCandidate(captureId, resource) {
  const id = `${captureId}:obsolete-${resource}`;
  return { kind: AUTOMATIC_NATIVE_DISPOSAL, id, cursor: id, captureId, resource };
}

export async function readAutomaticNativeCapture(dataDir, candidate) {
  const { captureId, resource } = candidate ?? {};
  if (!/^[a-f0-9]{24}$/u.test(captureId ?? "") || !["repository", "transport"].includes(resource)
      || candidate.kind !== AUTOMATIC_NATIVE_DISPOSAL || candidate.id !== automaticNativeCandidate(captureId, resource).id) {
    throw Error("Exact automatic native resource required");
  }
  const parent = path.join(dataDir, "task-native-merges"), root = path.join(parent, captureId);
  for (const dir of [parent, root]) {
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink()
        || (await realpath(dir)).toLowerCase() !== path.resolve(dir).toLowerCase()) {
      throw Error("Automatic native capture redirected");
    }
  }
  const file = path.join(root, "merge.json"), before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 4n * 1024n ** 2n) {
    throw Error("Automatic native journal unavailable");
  }
  const raw = await readFile(file), after = await lstat(file, { bigint: true });
  if (["dev", "ino", "birthtimeNs", "ctimeNs", "size"].some(key => before[key] !== after[key])) {
    throw Error("Automatic native journal changed");
  }
  const state = JSON.parse(raw), identity = state.identity;
  const sync = syncPolicies.has(identity?.policy);
  if (state.version !== 1 || !(sync || identity?.policy === "native-dev-merge-v1" && (state.conflict || state.merging))
      || state.provisioningObjects) throw Error("Capture does not belong to automatic disposal");
  if (sync && (!path.isAbsolute(identity.repositoryRoot ?? "") || !identity.workspaceId || !identity.operationId
      || identity.policy === "manual-main-dev-sync-v1"
        && (identity.manualDelivery?.kind !== "verified-manual-task-delivery-v1"
          || identity.manualDelivery.revision !== identity.publishedRevision || !identity.manualDelivery.releaseId
          || !/^[a-f0-9]{64}$/u.test(identity.manualDelivery.manifestSha256 ?? "")
          || identity.publicationIdentity !== JSON.stringify(identity.manualDelivery)))) {
    throw Error("Synchronization original delivery binding missing");
  }
  const key = identity.policy === "agreed-main-dev-sync-v1" && path.isAbsolute(identity.repositoryRoot ?? "")
    ? [identity.policy, taskRepositoryKey(identity.repositoryRoot), identity.operationId] : identity;
  if (hash(JSON.stringify(key)).slice(0, 24) !== captureId) throw Error("Automatic native capture identity changed");
  const target = path.join(root, resource === "repository" ? "repository" : "source.bundle");
  const info = await lstat(target).catch(absent);
  if (info && (info.isSymbolicLink() || (resource === "repository" ? !info.isDirectory() : !info.isFile()))) {
    throw Error("Automatic native disposal target redirected");
  }
  return { root, target, info, state, identity, sync, sha256: hash(raw) };
}
