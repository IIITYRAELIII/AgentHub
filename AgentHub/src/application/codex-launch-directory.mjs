import { stat } from "node:fs/promises";
import path from "node:path";
import { taskReferencePromptDetails } from "../domain/task-board-task.mjs";
import { taskProjectRoot } from "../domain/task-project-root.mjs";

export const CODEX_WORKING_DIRECTORY_UNAVAILABLE = "ERR_CODEX_WORKING_DIRECTORY_UNAVAILABLE";
export const CODEX_WORKING_DIRECTORY_MESSAGE = "Рабочая директория Codex недоступна. Укажи доступную рабочую директорию потока.";

function directoryUnavailable() {
  return Object.assign(new Error(CODEX_WORKING_DIRECTORY_MESSAGE), {
    code: CODEX_WORKING_DIRECTORY_UNAVAILABLE, deliveryOutcome: "not-sent",
  });
}

export function createCodexLaunchDirectoryResolver({
  workspaceCatalog, taskBoard, taskGitWorkspaces, resolveSelectionProjectRoot, findProject, samePath,
}) {
  return async function resolveLaunchDirectory(run) {
    const binding = workspaceCatalog.thread(run);
    if (binding && (run.streamId && binding.streamId !== run.streamId || binding.detachedAtMs != null)) {
      throw directoryUnavailable();
    }
    const stream = binding && workspaceCatalog.stream(binding.streamId);
    const workspace = stream && workspaceCatalog.workspace(stream.workspaceId);
    const configured = String(stream?.settings?.workingDirectory ?? "").trim();
    const boundRoot = binding?.projectRoot || run.projectRoot;
    const managed = taskGitWorkspaces.worktreeTaskScope(boundRoot);
    const managedThread = managed && await resolveSelectionProjectRoot.managedThread({ ...binding, ...run, projectRoot: boundRoot });
    if (managed && !managedThread) throw directoryUnavailable();

    const cwd = configured || (managedThread?.closed ? taskProjectRoot({ workspace }) : null)
      || (managedThread ? boundRoot : null);
    if (cwd) {
      const managedCwd = taskGitWorkspaces.worktreeTaskScope(cwd);
      if (!path.isAbsolute(cwd)
        || (managedCwd ? !managedThread || managedThread.closed || !samePath(cwd, boundRoot) : !findProject(cwd))
        || !await stat(cwd).then(info => info.isDirectory(), () => false)) throw directoryUnavailable();
    }

    const taskId = taskReferencePromptDetails(run.rawPrompt)?.references.find(ref => ref.intent === "start")?.taskId;
    const task = taskId && stream && taskBoard.task(taskId, { required: false });
    let taskEditDirectory = null;
    if (task && task.workspaceId === workspace?.id && (task.streamId === stream.id || task.startDestinationStreamId === stream.id)) {
      if (task.status === "done") throw directoryUnavailable();
      const source = taskProjectRoot({ workspace, stream });
      if (source && cwd && !taskGitWorkspaces.worktreeTaskScope(source)) {
        taskEditDirectory = await taskGitWorkspaces.preparedTaskEditDirectory(source, {
          taskId: task.id, taskNumber: task.taskNumber,
        });
        if (configured && task.startRequestId && !taskEditDirectory) throw directoryUnavailable();
      }
    }
    return { cwd, taskEditDirectory };
  };
}
