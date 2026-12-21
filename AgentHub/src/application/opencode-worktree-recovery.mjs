import { lstat } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { openCodeRecoveryDirectory } from "../domain/task-project-root.mjs";
import { taskRepositoryKey } from "../domain/task-git-reference.mjs";

function sameDirectory(left, right) {
  return path.isAbsolute(left ?? "") && path.isAbsolute(right ?? "") && path.relative(left, right) === "";
}

function managedCheckout(root, directory) {
  if (!path.isAbsolute(directory ?? "")) return null;
  const [taskId, repositoryKey] = path.relative(root, directory).split(path.sep);
  if (!/^[a-z0-9][a-z0-9._-]{2,79}$/u.test(taskId) || !/^[a-f0-9]{12}$/u.test(repositoryKey ?? "")) return null;
  return { taskId, repositoryKey, checkout: path.join(root, taskId, repositoryKey) };
}

async function fileInfo(directory) {
  return lstat(directory).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

export function createOpenCodeWorktreeRecovery({ dataDir, workspaceCatalog, taskBoard, taskGitWorkspaces }) {
  const worktrees = path.join(dataDir, "task-worktrees");
  const inFlight = new Map();

  function resolveTarget(target) {
    if (target.provider !== "opencode" || !target.streamId || !target.threadId
        || !managedCheckout(worktrees, target.projectRoot)) return target;
    const move = workspaceCatalog.openCodeWorktreeMove(target.threadId);
    if (move?.state !== "confirmed" || move.streamId !== target.streamId
        || !sameDirectory(target.projectRoot, move.from)) return target;
    const current = workspaceCatalog.activeThread(move.streamId);
    const stream = workspaceCatalog.stream(move.streamId);
    if (current?.provider !== "opencode" || current.threadId !== move.threadId
        || stream?.workspaceId !== move.workspaceId || stream.archivedAtMs != null
        || current.linkedAtMs !== move.linkedAtMs || !sameDirectory(current.projectRoot, move.to)) return target;
    return { ...target, projectRoot: current.projectRoot, sessionCwd: null };
  }

  async function proveClose(target) {
    const ownership = managedCheckout(worktrees, target.projectRoot);
    if (!ownership || !target.streamId) return { waitReason: "opencode-directory-missing" };
    const { taskId, repositoryKey, checkout } = ownership;
    if (await fileInfo(checkout)) return { waitReason: "opencode-directory-missing" };
    const binding = workspaceCatalog.activeThread(target.streamId);
    const stream = workspaceCatalog.stream(target.streamId);
    if (!stream || stream.archivedAtMs != null || binding?.provider !== "opencode"
        || binding.threadId !== target.threadId || !sameDirectory(binding.projectRoot, target.projectRoot)) {
      return { waitReason: "opencode-directory-missing" };
    }
    const close = taskBoard.closedWorktreeEvidence({
      taskId, streamId: stream.id, workspaceId: stream.workspaceId, includeRetired: true,
    });
    if (close?.pending) return { waitReason: "opencode-worktree-closing" };
    if (!close || close.completedAtMs < binding.linkedAtMs) return { waitReason: "opencode-directory-missing" };
    const removed = close.removedWorktrees ?? [];
    const retiredBeforeClose = removed.length === 0;
    if (!retiredBeforeClose && !removed.some(directory => sameDirectory(directory, checkout))) {
      return { waitReason: "opencode-directory-missing" };
    }

    const workspace = workspaceCatalog.workspace(stream.workspaceId);
    const to = openCodeRecoveryDirectory(workspace, stream, binding.projectRoot);
    if (!workspace || workspace.archivedAtMs != null || !path.isAbsolute(to ?? "")) {
      return { waitReason: "opencode-worktree-closed" };
    }
    const matchesDestination = repository => path.isAbsolute(repository ?? "")
      && taskRepositoryKey(repository) === repositoryKey
      && sameDirectory(path.resolve(repository, path.relative(checkout, binding.projectRoot)), to);
    const references = close.gitReferences ?? [];
    // A previous delivery may already have retired the checkout. Its Close
    // still has a Git result whose ancestry can prove the destination.
    const repository = retiredBeforeClose
      ? references.find(ref => matchesDestination(ref.projectRoot))?.projectRoot
      : (close.repositories ?? []).find(matchesDestination);
    if (!repository) return { waitReason: "opencode-worktree-closed" };
    const identity = close.repositoryIdentities?.find(entry => sameDirectory(entry.repository, repository))?.identity;
    if (!retiredBeforeClose && close.repositoryIdentities != null && !identity) {
      return { waitReason: "opencode-worktree-closed" };
    }
    const legacyCommit = identity ? null : references.find(ref => sameDirectory(ref.projectRoot, repository))?.resultCommit;
    const repositoryIdentity = await taskGitWorkspaces.closedWorktreeDestination(repository, {
      identity, legacyCommit, closedAtMs: close.completedAtMs,
    });
    if (!repositoryIdentity) return { waitReason: "opencode-worktree-closed" };
    return { move: { streamId: stream.id, workspaceId: workspace.id, threadId: binding.threadId,
      linkedAtMs: binding.linkedAtMs, checkout, from: binding.projectRoot, to,
      ...(sameDirectory(repository, to) ? {} : { repository }),
      closeOperationId: close.operationId, repositoryIdentity } };
  }

  async function recover(target, relocate, trace, mayRecoverWorktree) {
    const resolved = resolveTarget(target);
    if (resolved !== target) return { directory: resolved.projectRoot };
    const proof = await trace("opencode-worktree-proof", () => proveClose(target),
      result => ({ state: result.waitReason ?? "eligible" }));
    if (!proof.move) return proof;
    const { move } = proof;
    const saved = workspaceCatalog.openCodeWorktreeMove(move.threadId);
    const admitted = isDeepStrictEqual(saved, { ...move, state: "reserved" });
    if (saved && !admitted) return { waitReason: "opencode-worktree-closed" };
    const verifyDestination = () => trace("opencode-worktree-verify-repository", async () =>
      !await fileInfo(move.checkout) && Boolean(await taskGitWorkspaces.closedWorktreeDestination(move.repository ?? move.to, {
        identity: move.repositoryIdentity,
      })));
    const authorize = async () => {
      if (!await verifyDestination()) return false;
      const reserved = await trace("opencode-worktree-reserve",
        () => mayRecoverWorktree() && workspaceCatalog.checkpointOpenCodeWorktreeMove(move, "reserved"),
        result => ({ state: result ? "reserved" : "not-reserved" }));
      return reserved && await verifyDestination();
    };
    const state = await relocate(move, {
      authorize, admitted, trace,
      ownsReservation: () => workspaceCatalog.ownsOpenCodeWorktreeMoveReservation(move),
    });
    if (state !== "confirmed") {
      return { waitReason: state === "waiting" ? "opencode-worktree-moving" : "opencode-worktree-closed" };
    }
    const committed = await verifyDestination() && await trace("opencode-worktree-commit",
      () => mayRecoverWorktree() && workspaceCatalog.checkpointOpenCodeWorktreeMove(move, "confirmed"),
      result => ({ state: result ? "confirmed" : "not-confirmed" }));
    return committed ? { directory: move.to } : { waitReason: "opencode-worktree-closed" };
  }

  function recoverMissing(target, relocate, trace, mayRecoverWorktree = () => true) {
    const key = `${target.streamId}\0${target.threadId}\0${target.projectRoot}`;
    const existing = inFlight.get(key);
    if (existing) return existing;
    const work = recover(target, relocate, trace, mayRecoverWorktree).finally(() => inFlight.delete(key));
    inFlight.set(key, work);
    return work;
  }

  return { resolveTarget, recoverMissing };
}
