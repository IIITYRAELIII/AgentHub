import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { mergeSelectedResults } from "./native-release-merge.mjs";

function unknown(message, cause) {
  return Object.assign(new Error(message, { cause }), { code: "PUBLISHED_DEV_SYNC_UNKNOWN" });
}

const commitPattern = /^[a-f0-9]{40}$/u;
const hashPattern = /^[a-f0-9]{64}$/u;
const digest = value => createHash("sha256").update(value).digest("hex");
const optional = error => {
  if (error.code === "ENOENT") return null;
  throw error;
};
const sameRoot = (left, right) => typeof left === "string" && typeof right === "string"
  && path.isAbsolute(left) && path.isAbsolute(right)
  && (process.platform === "win32" ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
    : path.resolve(left) === path.resolve(right));

function readbackMatches(delivery, branch) {
  const readback = delivery?.readback;
  return readback?.version === 1 && readback.commit === delivery.commit
    && readback.tree === delivery.tree && readback.ref === `refs/heads/${branch}`;
}

export async function readConfirmedManualDelivery({ dataDir, repositoryRoot, runtimeRoot, workspaceId, input,
  devBranch, blockFile, git }) {
  if (!workspaceId || !commitPattern.test(input?.revision ?? "")
      || !hashPattern.test(input?.manifestSha256 ?? "") || typeof input?.releaseId !== "string"
      || !input.releaseId) throw Error("Exact confirmed manual delivery identity is required");
  const root = path.join(dataDir, "task-native-merges");
  const entries = await readdir(root, { withFileTypes: true }).catch(optional);
  for (const entry of entries ?? []) {
    if (!entry.isDirectory() || !/^[a-f0-9]{24}$/u.test(entry.name)) continue;
    const file = path.join(root, entry.name, "merge.json");
    const info = await lstat(file).catch(optional);
    if (!info?.isFile() || info.isSymbolicLink()) continue;
    const bytes = await readFile(file).catch(optional);
    if (!bytes) continue;
    let record;
    try { record = JSON.parse(bytes); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      continue;
    }
    const identity = record?.identity, proof = identity?.manualDelivery;
    const target = record?.delivery, merge = record?.merges?.[0];
    if (identity?.policy !== "manual-main-dev-sync-v1"
        || identity.workspaceId !== workspaceId || !sameRoot(identity.repositoryRoot, repositoryRoot)
        || identity.publishedRevision !== input.revision || identity.devBranch !== devBranch
        || proof?.kind !== "verified-manual-task-delivery-v1" || proof.revision !== input.revision
        || proof.releaseId !== input.releaseId || proof.manifestSha256 !== input.manifestSha256
        || !sameRoot(proof.runtimeRoot, runtimeRoot)
        || !sameRoot(proof.publishedRepository?.primaryRoot ?? proof.publishedRepository?.root, repositoryRoot)
        || proof.running?.releaseId !== input.releaseId || !hashPattern.test(proof.pointerSha256 ?? "")
        || !identity.operationId || record.version !== 1 || record.next !== 1 || record.merging || record.conflict
        || !commitPattern.test(target?.commit ?? "") || !commitPattern.test(target?.tree ?? "")
        || !readbackMatches(target, devBranch)
        || record.head !== target.commit || !Array.isArray(record.merges) || record.merges.length !== 1
        || merge?.commit !== target.commit || merge?.resultCommit !== input.revision
        || merge?.taskId !== `published:${identity.operationId}`
        || identity.publicationIdentity !== JSON.stringify(proof)) continue;
    const identityHash = digest(JSON.stringify(identity));
    if (!identityHash.startsWith(entry.name)) continue;
    const blocked = async () => {
      const current = await readFile(blockFile, "utf8").catch(optional);
      return current && JSON.parse(current).publishedDevSync === identityHash;
    };
    if (await blocked()) continue;
    if (await git(["rev-parse", `${target.commit}^{tree}`]) !== target.tree
        || await git(["merge-base", "--is-ancestor", target.commit, `refs/heads/${devBranch}`]) === null
        || await git(["merge-base", "--is-ancestor", input.revision, target.commit]) === null) continue;
    if (await blocked() || !(await readFile(file).catch(optional))?.equals(bytes)) continue;
    return { ...proof, releaseSync: { operationId: identity.operationId, journalSha256: digest(bytes),
      commit: target.commit, tree: target.tree } };
  }
  throw Error("Confirmed manual delivery proof is unavailable for this release and repository");
}

// The existing native merge journal is also the delivery intent. No Task result,
// publication receipt or second approval ledger is created by this owner.
export async function synchronizePublishedDev({ root, sourceRoot, devRoot, devBranch, identity,
  gitAt, readJson, writeJson, fence, beforeDelivery, afterDelivery,
  beforeCheckout = null, beforeRefUpdate = null, beforeReadback = null,
  nativeResolutionReview = null, verifyManualReview = null, allowTerminalReadback = false }) {
  const git = (args, options) => gitAt(devRoot, args, options);
  const file = path.join(root, "merge.json");
  const previous = await readJson(file);
  const delivery = previous?.delivery;
  const inspect = async (target = null, { completed = false } = {}) => {
    const head = await git(["rev-parse", "HEAD^{commit}"]);
    const ref = await git(["rev-parse", `refs/heads/${devBranch}^{commit}`]);
    const branch = await git(["symbolic-ref", "-q", "HEAD"], { acceptableExitCodes: [1] });
    const expected = [identity.devCommit, target].filter(Boolean);
    const bound = completed ? head === ref && branch === `refs/heads/${devBranch}`
      : expected.includes(head) && expected.includes(ref)
        && (branch === `refs/heads/${devBranch}` || branch === "" && target && head === target)
        && (ref !== target || head === target);
    if (!bound
        || await git(["write-tree"]) !== await git(["rev-parse", `${head}^{tree}`])
        || await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"])) {
      throw unknown("Published dev synchronization has changed head, branch, index or worktree; foreign state retained");
    }
    for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
      const found = await git(["rev-parse", "-q", "--verify", name], { acceptableExitCodes: [1] });
      if (found) throw unknown("Published dev synchronization preserves an unfinished Git operation");
    }
    return { head, ref, branch };
  };
  await fence();
  if (allowTerminalReadback && previous) {
    if (JSON.stringify(previous.identity) !== JSON.stringify(identity)) {
      throw unknown("Agreed main synchronization original identity changed");
    }
    if (readbackMatches(delivery, devBranch)) {
      const state = await inspect(delivery.commit, { completed: true });
      if (previous.head !== delivery.commit || previous.next !== 1 || previous.merging || previous.conflict
          || await git(["rev-parse", `${delivery.commit}^{tree}`]) !== delivery.tree
          || await git(["merge-base", delivery.commit, state.ref]) !== delivery.commit) {
        throw unknown("Agreed main synchronization completed dev identity changed");
      }
      await fence();
      return { status: "already_synchronized", integrated: true, repositoryRoot: identity.repositoryRoot,
        projectRoot: devRoot, branch: devBranch, devHeadBefore: identity.devCommit,
        mainCommit: identity.publishedRevision, headCommit: delivery.commit, tree: delivery.tree,
        nativeRoot: path.join(root, "repository") };
    }
  }
  await inspect(delivery?.commit);
  const composition = await mergeSelectedResults({ root, sourceRoot, baseCommit: identity.devCommit,
    tasks: [{ taskId: `published:${identity.operationId}`,
      ...(Object.hasOwn(identity, "mergeBases") ? { mergeBases: identity.mergeBases } : { baseCommit: identity.mergeBase }),
      resultCommit: identity.publishedRevision }], identity, gitAt, readJson, writeJson,
    deliveredHead: delivery?.commit ?? null, nativeResolutionReview, verifyManualReview });
  if (delivery && (delivery.commit !== composition.head || delivery.tree !== composition.tree)) {
    throw unknown("Published dev synchronization delivered binding changed");
  }
  await fence();
  await inspect(delivery?.commit);
  if (!delivery) {
    const state = await readJson(file);
    state.delivery = { commit: composition.head, tree: composition.tree };
    await writeJson(file, state); // BEFORE import, checkout or ref CAS
  }
  await beforeDelivery();
  await git(["fetch", "--no-tags", "--no-write-fetch-head", composition.root, composition.head]);
  await fence();
  let state = await inspect(composition.head);
  if (state.head !== composition.head && beforeCheckout) {
    await beforeCheckout();
    await fence();
    state = await inspect(composition.head);
  }
  try {
    if (state.head !== composition.head) {
      await git(["checkout", "--detach", "--no-overwrite-ignore", composition.head]);
    }
    await fence();
    state = await inspect(composition.head);
    if (state.ref !== composition.head && beforeRefUpdate) {
      await beforeRefUpdate();
      await fence();
      state = await inspect(composition.head);
    }
    if (state.ref !== composition.head) {
      await git(["update-ref", `refs/heads/${devBranch}`, composition.head, identity.devCommit]);
    }
    await fence();
    await git(["symbolic-ref", "HEAD", `refs/heads/${devBranch}`]);
    await beforeReadback?.();
    await fence();
    state = await inspect(composition.head);
    if (state.head !== composition.head || state.ref !== composition.head
        || state.branch !== `refs/heads/${devBranch}`) throw new Error("Published dev synchronization readback differs");
    if ((identity.manualDelivery || identity.previousMainCommit) && !readbackMatches(delivery, devBranch)) {
      const journal = await readJson(file);
      if (journal?.delivery?.commit !== state.ref || journal.delivery.tree !== composition.tree) {
        throw new Error("Published dev synchronization readback journal changed");
      }
      journal.delivery.readback = { version: 1, commit: state.ref, tree: composition.tree, ref: state.branch };
      await writeJson(file, journal);
    }
  } catch (cause) {
    // No abort/reset after a possibly applied effect. Same original journal
    // reads back either complete owned checkpoint; partial/foreign stays UNKNOWN.
    throw unknown("Published dev synchronization requires original effect readback", cause);
  }
  await afterDelivery();
  return { status: delivery ? "already_synchronized" : "synchronized", integrated: true,
    repositoryRoot: identity.repositoryRoot ?? sourceRoot, projectRoot: devRoot, branch: devBranch,
    devHeadBefore: identity.devCommit, mainCommit: identity.publishedRevision,
    headCommit: composition.head, tree: composition.tree, nativeRoot: composition.root };
}
