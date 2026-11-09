import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const samePath = (left, right) => process.platform === "win32"
  ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase() : path.resolve(left) === path.resolve(right);

// Shared with refresh/manual sessions; never a second contour admission lane.
export const contourOperationLockTarget = root => `${path.resolve(root)}-operation`;

export async function runtimeRootIdentity(root) {
  const info = await lstat(root, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(root), root)) throw new Error("contour-root-refused");
  return { dev: String(info.dev), ino: String(info.ino), birthFileTime: String(info.birthtimeNs / 100n + 116444736000000000n) };
}

// Only fixed owner metadata, never a package/data/attachment sweep. Retain raw
// hashes instead of copying control documents (which can contain owner tokens).
async function metadata(root, name, optional = false) {
  const target = path.join(root, name);
  let file;
  try {
    if (path.dirname(target) !== root) {
      const parent = await lstat(path.dirname(target));
      if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error("contour-control-parent-refused");
    }
    const named = await lstat(target);
    if (!named.isFile() || named.isSymbolicLink()) throw new Error("contour-control-refused");
    file = await open(target, "r");
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > 256n * 1024n) throw new Error("contour-control-budget-or-links");
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const read = await file.read(bytes, used, bytes.length - used, null);
      if (!read.bytesRead) break;
      used += read.bytesRead;
    }
    const after = await file.stat({ bigint: true }), end = await lstat(target, { bigint: true });
    if (BigInt(used) !== before.size || [after, end].some(info => info.isSymbolicLink()
        || ["dev", "ino", "size", "mtimeNs", "ctimeNs"].some(key => info[key] !== before[key]))) throw new Error("contour-control-changed");
    return { value: JSON.parse(bytes.subarray(0, used).toString("utf8")), sha256: hash(bytes.subarray(0, used)) };
  } catch (error) {
    if (optional && error.code === "ENOENT") return { value: null, sha256: null };
    throw error;
  } finally { await file?.close(); }
}

export async function readContourRetirementCustody(root) {
  const identity = await runtimeRootIdentity(root);
  const names = ["current.json", ".agent-hub-test-contour.json", "test-contour-source.json", "test-contour-operation.json",
    "test-contour-state.json", "data/bot.lock"];
  const reads = [];
  for (const [index, name] of names.entries()) reads.push(await metadata(root, name, index >= 4));
  const [pointer, marker, source, document, state, lock] = reads.map(item => item.value);
  const current = document?.current;
  if (marker?.kind !== "agent-hub-test-contour" || !marker.id || !/^[A-Za-z0-9._-]{1,160}$/u.test(pointer?.current ?? "")
      || [".", ".."].includes(pointer.current) || document?.version !== 1
      || !Array.isArray(document.history) || current?.status !== "ready" || current.phase !== "ready"
      || !current.operationId || current.releaseId !== pointer.current || current.target?.contourId !== marker.id
      || !current.target?.root || !samePath(current.target.root, root)
      || !Number.isInteger(current.target.port) || current.target.port < 1 || current.target.port > 65535
      || !current.target.model || source?.port !== current.target.port || source?.model !== current.target.model
      || source?.operationId !== current.operationId || source.contourId !== marker.id || source.releaseId !== pointer.current
      || !source.headCommit || source.headCommit !== current.source?.headCommit
      || source.kind !== current.source?.kind || source.branch !== current.source?.branch
      || !source.sourceRoot || !current.source?.sourceRoot || !samePath(source.sourceRoot, current.source.sourceRoot)
      || document.history.some(item => !item.operationId || !["ready", "superseded", "failed"].includes(item.status))) {
    throw new Error("contour-canonical-custody-unproven");
  }
  const pinned = new Set([pointer.current, pointer.previous, current.releaseId, current.previousReleaseId,
    source.releaseId, state?.releaseId, lock?.releaseId].filter(Boolean));
  for (const item of document.history) {
    // Interrupted/failed preparations are not redundant completed packages.
    if (item.status !== "superseded") for (const id of [item.releaseId, item.previousReleaseId]) if (id) pinned.add(id);
  }
  if ((state && !state.releaseId) || (lock && !lock.releaseId)) throw new Error("contour-runtime-custody-unproven");
  if (state && (state.contourId !== marker.id || (state.releaseId === pointer.current
      && (state.operationId !== current.operationId || state.port !== current.target.port || state.model !== current.target.model)))) {
    throw new Error("contour-runtime-custody-unproven");
  }
  return { pointer, identity, metadataPins: Object.fromEntries(names.map((name, index) => [name, reads[index].sha256])),
    pinned: [...pinned].sort(), original: { operationId: current.operationId, revision: current.revision,
      status: current.status, releaseId: current.releaseId, contourId: marker.id, port: current.target.port,
      model: current.target.model, sourceKind: source.kind, sourceBranch: source.branch,
      sourceCommit: source.headCommit, sourceRoot: source.sourceRoot } };
}
