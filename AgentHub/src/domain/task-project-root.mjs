import path from "node:path";
import { taskRepositoryKey } from "./task-git-reference.mjs";

export function taskProjectRoot({ workspace, stream = null } = {}) {
  return String(stream?.settings?.workingDirectory ?? "").trim()
    || String(workspace?.settings?.workingDirectory ?? "").trim()
    || null;
}

export function openCodeRecoveryDirectory(workspace, stream, previous) {
  const configured = stream?.settings?.workingDirectory?.trim();
  return configured && path.relative(configured, previous) === ""
    ? taskProjectRoot({ workspace })
    : taskProjectRoot({ workspace, stream });
}

export function projectRootForTaskSelection(binding, findProject) {
  // An OpenCode session keeps the directory recorded in its binding, even
  // when that directory is inside a registered project or has no Git root.
  return binding?.provider === "opencode"
    ? String(binding.projectRoot ?? "").trim()
    : findProject(binding?.projectRoot)?.path;
}

export function createTaskSelectionProjectResolver({
  findProject, findThread, findStream, findTask, closedWorktreeEvidence, hasDeletedWorktreeEvidence,
  taskGitWorkspaces, samePath,
}) {
  async function resolveManagedThread(binding) {
    const managed = binding?.provider === "codex" && taskGitWorkspaces.worktreeTaskScope(binding.projectRoot);
    if (!managed) return null;
    const { taskId, repositoryKey, checkout } = managed;
    if (!taskId || !binding.threadId) return null;
    const { provider, threadId, projectRoot, streamId } = binding;
    const identity = { provider, threadId };
    const thread = findThread(identity);
    if (!thread?.streamId || (streamId && streamId !== thread.streamId)
      || !thread.projectRoot || !samePath(projectRoot, thread.projectRoot)) return null;

    const task = findTask(taskId);
    const ownsTask = task => task.streamId === thread.streamId || task.startDestinationStreamId === thread.streamId;
    if (task && !ownsTask(task)) return null;
    let closed = false;
    if (!task) {
      if (!await taskGitWorkspaces.taskWorktreeIsAbsent(checkout)) return null;
      const workspaceId = findStream?.(thread.streamId)?.workspaceId;
      if (!hasDeletedWorktreeEvidence?.({ ...managed, workspaceId, streamId: thread.streamId,
        linkedAtMs: thread.linkedAtMs })) return null;
      closed = true;
    } else if (task.status === "done" && await taskGitWorkspaces.taskWorktreeIsAbsent(checkout)) {
      const evidence = closedWorktreeEvidence?.({ taskId, streamId: thread.streamId, workspaceId: task.workspaceId });
      const removed = evidence?.completedAtMs >= thread.linkedAtMs
        && evidence.removedWorktrees?.some(directory => samePath(directory, checkout));
      // Some published copies were retired before Close. Their retained Git reference
      // still identifies the repository encoded in the original managed path.
      const retired = task.completedAt && Date.parse(task.completedAt) >= thread.linkedAtMs
        && task.gitReferences?.some(ref => ref.projectRoot && taskRepositoryKey(ref.projectRoot) === repositoryKey);
      if (!removed && !retired) return null;
      closed = true;
    } else {
      const sourceDirectory = await taskGitWorkspaces.managedSourceWorkingDirectory(thread.projectRoot, {
        taskId,
        taskNumber: task.taskNumber,
      });
      if (!sourceDirectory || !findProject(sourceDirectory)) return null;
    }

    if (task) {
      const currentTask = findTask(taskId);
      if (!currentTask || !ownsTask(currentTask) || currentTask.taskNumber !== task.taskNumber
        || currentTask.status !== task.status || currentTask.completedAt !== task.completedAt) return null;
    }
    const current = findThread(identity);
    if (current?.streamId !== thread.streamId || current.detachedAtMs !== thread.detachedAtMs
      || current.linkedAtMs !== thread.linkedAtMs
      || !current.projectRoot || !samePath(current.projectRoot, thread.projectRoot)) return null;
    return { projectRoot: thread.projectRoot, closed };
  }

  function resolveProjectRoot(binding) {
    if (binding?.provider !== "codex" || !taskGitWorkspaces.worktreeTaskScope(binding.projectRoot)) {
      return projectRootForTaskSelection(binding, findProject);
    }
    return resolveManagedThread(binding).then(thread => thread?.projectRoot ?? null);
  }

  resolveProjectRoot.managedThread = resolveManagedThread;
  return resolveProjectRoot;
}

export async function configuredProjectForTaskWorkingDirectory({
  workingDirectory,
  findProject,
  taskGitWorkspaces = null,
  taskId = null,
  taskNumber = null,
} = {}) {
  const directory = String(workingDirectory ?? "").trim();
  if (!directory || typeof findProject !== "function") return null;
  const direct = findProject(directory);
  if (direct) return direct;
  const repositoryRoot = await taskGitWorkspaces?.managedRepositoryRoot?.(directory, { taskId, taskNumber });
  return repositoryRoot ? findProject(repositoryRoot) : null;
}
