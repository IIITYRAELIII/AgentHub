export function taskProjectRoot({ workspace, stream = null } = {}) {
  return String(stream?.settings?.workingDirectory ?? "").trim()
    || String(workspace?.settings?.workingDirectory ?? "").trim()
    || null;
}

export function projectRootForTaskSelection(binding, findProject) {
  // An OpenCode session keeps the directory recorded in its binding, even
  // when that directory is inside a registered project or has no Git root.
  return binding?.provider === "opencode"
    ? String(binding.projectRoot ?? "").trim()
    : findProject(binding?.projectRoot)?.path;
}

export function createTaskSelectionProjectResolver({ findProject, findThread, findTask, taskGitWorkspaces, samePath }) {
  return function resolveProjectRoot(binding) {
    const managed = binding?.provider === "codex" && taskGitWorkspaces.worktreeTaskScope(binding.projectRoot);
    if (!managed) return projectRootForTaskSelection(binding, findProject);
    return resolveManagedProjectRoot(binding, managed.taskId);
  };

  async function resolveManagedProjectRoot(binding, taskId) {
    if (!taskId || !binding.threadId) return null;
    const { provider, threadId, projectRoot, streamId } = binding;
    const identity = { provider, threadId };
    const thread = findThread(identity);
    if (!thread?.streamId || (streamId && streamId !== thread.streamId)
      || !thread.projectRoot || !samePath(projectRoot, thread.projectRoot)) return null;

    const ownedTask = () => {
      const task = findTask(taskId);
      return task && (task.streamId === thread.streamId || task.startDestinationStreamId === thread.streamId)
        ? task : null;
    };
    const task = ownedTask();
    if (!task) return null;
    const sourceDirectory = await taskGitWorkspaces.managedSourceWorkingDirectory(thread.projectRoot, {
      taskId,
      taskNumber: task.taskNumber,
    });
    const currentTask = ownedTask();
    if (!sourceDirectory || !findProject(sourceDirectory) || !currentTask || currentTask.taskNumber !== task.taskNumber) return null;
    const current = findThread(identity);
    if (current?.streamId !== thread.streamId || current.detachedAtMs !== thread.detachedAtMs
      || !current.projectRoot || !samePath(current.projectRoot, thread.projectRoot)) return null;
    return thread.projectRoot;
  }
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
