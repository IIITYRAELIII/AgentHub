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
