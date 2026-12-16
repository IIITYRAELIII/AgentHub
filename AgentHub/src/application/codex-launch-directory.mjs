import { stat } from "node:fs/promises";
import path from "node:path";
import { taskReferencePromptDetails } from "../domain/task-board-task.mjs";
import { taskProjectRoot } from "../domain/task-project-root.mjs";
import { trustedInterstreamMessageDetails } from "../domain/interstream-message.mjs";
import { releaseWorkflowEnabled } from "../domain/workspace-task-workflow.mjs";

export const CODEX_WORKING_DIRECTORY_UNAVAILABLE = "ERR_CODEX_WORKING_DIRECTORY_UNAVAILABLE";
export const CODEX_WORKING_DIRECTORY_MESSAGE = "Рабочая директория Codex недоступна. Укажи доступную рабочую директорию потока.";

function directoryUnavailable() {
  return Object.assign(new Error(CODEX_WORKING_DIRECTORY_MESSAGE), {
    code: CODEX_WORKING_DIRECTORY_UNAVAILABLE, deliveryOutcome: "not-sent",
  });
}

export function createCodexLaunchDirectoryResolver({
  workspaceCatalog, taskBoard, taskGitWorkspaces, resolveSelectionProjectRoot, samePath,
}) {
  return async function resolveLaunchDirectory(run) {
    const binding = workspaceCatalog.thread(run);
    if (binding && (run.streamId && binding.streamId !== run.streamId || binding.detachedAtMs != null)) {
      throw directoryUnavailable();
    }
    const boundRoot = binding?.projectRoot || run.projectRoot;
    const managed = taskGitWorkspaces.worktreeTaskScope(boundRoot);
    const managedThread = managed && await resolveSelectionProjectRoot.managedThread({ ...binding, ...run, projectRoot: boundRoot });
    const stream = binding && workspaceCatalog.stream(binding.streamId);
    const workspace = stream && workspaceCatalog.workspace(stream.workspaceId);
    const configured = taskProjectRoot({ workspace, stream });
    if (managed && !managedThread) {
      // An assigned Task's checkout can be temporarily unavailable. Its configured
      // cwd still permits independent work while Task edits remain unavailable.
      const task = configured && binding?.projectRoot && managed.taskId
        && taskBoard.task(managed.taskId, { required: false });
      if (!task || task.status === "done" || task.workspaceId !== workspace?.id
        || (task.streamId !== stream?.id && task.startDestinationStreamId !== stream?.id)) throw directoryUnavailable();
    }
    const managedDirectoryUnavailable = managed && (!managedThread || managedThread.closed);

    const cwd = configured || (managedThread && !managedThread.closed ? boundRoot : null);
    if (managedThread?.closed && !cwd) throw directoryUnavailable();
    if (cwd) {
      const managedCwd = taskGitWorkspaces.worktreeTaskScope(cwd);
      if (!path.isAbsolute(cwd)
        || (managedCwd && (!managedThread || managedThread.closed || !samePath(cwd, boundRoot)))
        || !await stat(cwd).then(info => info.isDirectory(), () => false)) throw directoryUnavailable();
    }

    const request = trustedInterstreamMessageDetails(run.rawPrompt, {
      origin: run.messageOrigin, clientUserMessageId: run.clientUserMessageId,
    })?.text ?? run.rawPrompt;
    const taskId = taskReferencePromptDetails(request)?.references.find(ref => ref.intent === "start")?.taskId;
    const requestedTask = taskId && stream && taskBoard.task(taskId, { required: false });
    const assignedStart = requestedTask && requestedTask.workspaceId === workspace?.id
      && (requestedTask.streamId === stream.id || requestedTask.startDestinationStreamId === stream.id);
    const claim = stream && !assignedStart && taskBoard.latestTaskClaimForThread(binding);
    const assignedClaim = claim?.status === "started" && claim.workspaceId === workspace?.id && claim.streamId === stream.id;
    const task = assignedStart ? requestedTask : assignedClaim ? claim : null;
    let taskEditDirectory = null;
    if (task) {
      if (task.status === "done") throw directoryUnavailable();
      const source = taskProjectRoot({ workspace, stream });
      if (managedThread && !managedThread.closed && managed.taskId === task.id) {
        taskEditDirectory = boundRoot;
      } else if (source && !taskGitWorkspaces.worktreeTaskScope(source)) {
        taskEditDirectory = await taskGitWorkspaces.preparedTaskEditDirectory(source, {
          taskId: task.id, taskNumber: task.taskNumber,
        });
      }
    }
    return {
      cwd, taskEditDirectory,
      ...(managedDirectoryUnavailable ? { workspaceWriteRoot: cwd } : {}),
      ...(task && !taskEditDirectory && releaseWorkflowEnabled(workspace?.settings)
        ? { taskEditDirectoryUnavailable: true } : {}),
    };
  };
}
