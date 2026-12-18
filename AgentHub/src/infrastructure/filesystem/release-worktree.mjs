import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { taskRepositoryKey } from "../../domain/task-git-reference.mjs";
import { assertPlainIsolationPath } from "./preparation-git-isolation.mjs";

export const RELEASE_WORKTREE_KIND = "agent-hub-owned-release-worktree-v1";
export const RELEASE_WORKTREE_MARKER = "agent-hub-release-worktree.json";
export const PRERELEASE_REF = "refs/heads/PreRelease";

export const sameReleasePath = (a, b) => typeof a === "string" && typeof b === "string"
  && (process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b));

export async function readReleaseWorktreeRecord(file) {
  const entry = await lstat(file).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!entry) return null;
  if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("Release worktree record is not a regular file");
  return JSON.parse(await readFile(file, "utf8"));
}

export function sharedReleaseLayout(legacyRoot) {
  const root = path.join(legacyRoot, "common");
  return {
    root, legacyRoot, releaseRoot: path.join(root, "repository"),
    evidenceRoot: path.join(root, "evidence"), checkpointFile: path.join(root, "checkpoint.json"),
    migrationFile: path.join(root, "migration.json"),
  };
}

export function migrationDigest(plan) {
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}

export function releaseBuildWorktree(layout, commit) {
  if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error("An exact PreRelease build SHA is required");
  return {
    root: path.join(layout.root, "builds", commit),
    ref: `refs/agent-hub/prerelease-builds/${taskRepositoryKey(layout.receipt.plan.primaryRoot)}/${commit}`,
    reason: `Agent Hub PreRelease build ${layout.receipt.digest} ${commit}`,
  };
}

export function devReleaseWorktrees(dataDir, primaryRoot, releaseTaskId, commit = null) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(releaseTaskId ?? "")) {
    throw new Error("Dev release requires the exact release Task ID");
  }
  const directory = path.join(dataDir, "release-repositories", taskRepositoryKey(primaryRoot), "dev-releases", releaseTaskId);
  const ref = `refs/agent-hub/dev-releases/${releaseTaskId}`;
  const reason = `Agent Hub dev release ${releaseTaskId}`;
  return {
    directory, reason,
    sourceRoot: path.join(directory, "repository"),
    receiptFile: path.join(directory, "source.json"),
    releaseRef: `refs/heads/hub-release/${releaseTaskId}`,
    sourceRef: `${ref}/source`,
    ...(commit ? { build: { root: path.join(directory, "builds", commit),
      ref: `${ref}/builds/${commit}`, reason: `${reason} build ${commit}` } } : {}),
  };
}

export async function readPinnedDevBuild({ dataDir, primaryRoot, revision, gitAt }) {
  const git = (args, options) => gitAt(primaryRoot, args, options);
  const refs = await git(["for-each-ref", "--format=%(objectname) %(refname)", "refs/agent-hub/dev-releases"]);
  const matches = refs.split(/\r?\n/u).flatMap(line => {
    const [oid, ref] = line.split(" ");
    const match = /^refs\/agent-hub\/dev-releases\/([^/]+)\/builds\/([a-f0-9]{40})$/u.exec(ref ?? "");
    return oid === revision && match?.[2] === revision ? [match[1]] : [];
  });
  if (!matches.length) return null;
  if (matches.length !== 1) throw new Error("Dev build revision is bound to more than one release Task");
  const layout = devReleaseWorktrees(dataDir, primaryRoot, matches[0], revision);
  const receipt = await readReleaseWorktreeRecord(layout.receiptFile);
  const { source } = receipt ?? {};
  if (!source || migrationDigest(source) !== receipt.digest || source.releaseTaskId !== matches[0]
      || !sameReleasePath(source.projectRoot, primaryRoot)
      || await git(["rev-parse", `${layout.sourceRef}^{commit}`]) !== source.commit
      || await git(["rev-parse", `${source.commit}^{tree}`]) !== source.tree
      || await git(["merge-base", source.commit, revision]) !== source.commit) {
    throw new Error("Dev build source receipt changed");
  }
  return { ...layout, ...receipt, commonDir: await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]) };
}

export async function activeReleaseWorktree(dataDir, primaryRoot) {
  const managedRoot = path.join(dataDir, "release-repositories");
  const layout = sharedReleaseLayout(path.join(managedRoot, taskRepositoryKey(primaryRoot)));
  const receipt = await readReleaseWorktreeRecord(layout.migrationFile);
  if (!receipt) return null;
  if (!["requested", "succeeded"].includes(receipt.phase) || !receipt.plan
      || migrationDigest(receipt.plan) !== receipt.digest
      || receipt.plan.kind !== RELEASE_WORKTREE_KIND
      || !sameReleasePath(receipt.plan.primaryRoot, primaryRoot)
      || !sameReleasePath(receipt.plan.releaseRoot, layout.releaseRoot)) {
    throw new Error("Release worktree migration receipt changed");
  }
  return { ...layout, managedRoot, receipt };
}

export async function assertOwnedLinkedCheckout({ root, primaryRoot, commonDir, reason, gitAt, allowUnlocked = false }) {
  await assertPlainIsolationPath(root);
  const pointer = await lstat(path.join(root, ".git"));
  if (!pointer.isFile() || pointer.isSymbolicLink()) throw new Error("Expected an owned linked release worktree");
  const [top, common, gitDir, primaryCommon] = await Promise.all([
    gitAt(root, ["rev-parse", "--show-toplevel"]),
    gitAt(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    gitAt(root, ["rev-parse", "--absolute-git-dir"]),
    gitAt(primaryRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  ]);
  if (!sameReleasePath(root, top) || sameReleasePath(root, primaryRoot)
      || !sameReleasePath(common, commonDir) || !sameReleasePath(primaryCommon, common)
      || !sameReleasePath(path.dirname(gitDir), path.join(common, "worktrees"))
      || !sameReleasePath((await readFile(path.join(gitDir, "gitdir"), "utf8")).trim(), path.join(root, ".git"))) {
    throw new Error("Release worktree custody does not match the registered Git repository");
  }
  await assertPlainIsolationPath(gitDir);
  const lockFile = path.join(gitDir, "locked");
  const lock = await lstat(lockFile).catch(error => {
    if (error.code === "ENOENT" && allowUnlocked) return null;
    throw error;
  });
  if (lock && (!lock.isFile() || lock.isSymbolicLink() || (await readFile(lockFile, "utf8")).trim() !== reason)) {
    throw new Error("Release worktree lock does not match its owner");
  }
  return gitDir;
}

export async function assertSharedReleaseWorktree(active, gitAt) {
  if (active.receipt.phase !== "succeeded") throw new Error("Release worktree migration requires its original continuation");
  const { plan, digest } = active.receipt;
  const root = active.releaseRoot;
  const gitDir = await assertOwnedLinkedCheckout({ root, primaryRoot: plan.primaryRoot,
    commonDir: plan.primaryGitCommonDir, reason: `Agent Hub PreRelease ${digest}`, gitAt });
  const markerFile = path.join(gitDir, RELEASE_WORKTREE_MARKER);
  const marker = await readReleaseWorktreeRecord(markerFile);
  if (marker?.kind !== RELEASE_WORKTREE_KIND || marker.schemaVersion !== 1 || marker.migrationDigest !== digest
      || !sameReleasePath(marker.primaryRoot, plan.primaryRoot)
      || !sameReleasePath(marker.releaseRoot, root) || !sameReleasePath(marker.releaseGitDir, gitDir)
      || !sameReleasePath(marker.primaryGitCommonDir, plan.primaryGitCommonDir)
      || !sameReleasePath(marker.releaseGitCommonDir, plan.primaryGitCommonDir)) {
    throw new Error("Release worktree marker does not match the confirmed migration");
  }
  return { ...marker, markerFile };
}
