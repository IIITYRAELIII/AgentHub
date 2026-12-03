import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { createTaskBoardMutationOwner, createWorkspaceCatalogMutationOwner } from "../application/sqlite-mutation-owner.mjs";
import { TaskOperationInterruption, taskOperationInterruptible } from "../application/task-operation-interruption.mjs";
import { TaskGitWorkspaceService } from "../infrastructure/filesystem/task-git-workspace.mjs";
import { TaskBoardStore } from "../infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../infrastructure/persistence/workspace-catalog-store.mjs";
import { readInstanceLockOwner } from "../infrastructure/process/instance-lock.mjs";
import { withInterprocessLocks } from "../infrastructure/process/interprocess-lock.mjs";

async function optionalInfo(file) {
  try { return await lstat(file); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function stoppedTaskOwner(dataDir) {
  if (await readInstanceLockOwner(dataDir, { timeoutMs: 750 })) return false;
  const file = path.join(dataDir, "bot.lock");
  const info = await optionalInfo(file);
  if (!info) return true;
  if (!info.isFile() || info.isSymbolicLink()) return false;
  const record = JSON.parse(await readFile(file, "utf8"));
  const pid = typeof record === "number" ? record : record?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === "ESRCH"; }
}

function exactTaskOriginal(catalog, original) {
  const row = catalog.mcpOperation(original.requestId);
  if (row?.taskExecution?.taskId !== original.taskId || row.argumentsHash !== original.argumentsHash
    || row.taskExecution.protocol !== "task-operation-interruption-v1" || !row.taskExecution.ownerId
    || !taskOperationInterruptible(row.toolName, row.taskExecution.arguments)) {
    throw new Error("An exact cancellation-aware Task original is required");
  }
  return row;
}

export async function cancelStoppedTaskOperation({ dataDir, original, requestId }) {
  const databaseFile = path.join(dataDir, "journal.sqlite");
  const file = await optionalInfo(databaseFile);
  if (!file?.isFile() || file.isSymbolicLink()) throw new Error("Task journal is unavailable");
  const readOnly = new WorkspaceCatalogStore({ databaseFile, readOnly: true });
  const cancellationRequestId = original.cancellationRequestId ?? requestId;
  try {
    await readOnly.load();
    const row = exactTaskOriginal(readOnly, original);
    const cancellation = row.taskExecution.cancellation;
    if (cancellation?.phase === "stopped" && cancellation.cancellationRequestId === cancellationRequestId) {
      return { cancellation: { phase: cancellation.phase, requestId: row.requestId, effects: cancellation.effects } };
    }
  } finally { readOnly.close(); }
  const control = path.join(dataDir, "local-window");
  const controlInfo = await optionalInfo(control);
  if (controlInfo && (!controlInfo.isDirectory() || controlInfo.isSymbolicLink()
    || path.relative(control, await realpath(control)) !== "")) throw new Error("Local Window ownership directory changed");
  const dispatch = path.join(control, "dispatch");
  return withInterprocessLocks([dispatch], async lease => {
    if (!await stoppedTaskOwner(dataDir)) {
      throw new Error("The runtime owner is still live or unknown. Use its own Stop action first.");
    }
    const rawCatalog = new WorkspaceCatalogStore({ databaseFile });
    let rawTasks;
    try {
      await rawCatalog.load();
      rawTasks = new TaskBoardStore({ databaseFile });
      const catalog = createWorkspaceCatalogMutationOwner(rawCatalog);
      const tasks = createTaskBoardMutationOwner(rawTasks);
      const row = exactTaskOriginal(catalog, original);
      const task = tasks.task(original.taskId);
      const taskGit = new TaskGitWorkspaceService({
        dataDir, readClaimCustodyNamespace: taskId => catalog.claimCustodyNamespaceForTask(taskId),
      });
      const owner = new TaskOperationInterruption({ catalog, tasks, taskGit });
      await lease.assertOwned();
      if (!await stoppedTaskOwner(dataDir)) throw new Error("The runtime owner changed during admission");
      return { cancellation: await owner.cancel({
        actor: { user: true, workspaceId: task.workspaceId }, taskId: task.id, operationRequestId: row.requestId,
        expectedArgumentsHash: row.argumentsHash, expectedTaskRevision: original.revision, cancellationRequestId,
      }) };
    } finally { rawTasks?.close(); rawCatalog.close(); }
  }, { timeoutMs: 0 });
}

export async function recoverStoppedGitGuard({ dataDir, original }) {
  const { taskId, operationId, repositoryRoot, guardId, guardOwner, guardVersion, selection } = original ?? {};
  const knownVersion = guardVersion === 2 || (guardVersion === 1 && !taskId && operationId == null);
  if (!guardId || !guardOwner || !knownVersion || typeof repositoryRoot !== "string" || !path.isAbsolute(repositoryRoot)
    || (taskId ? !operationId : !/^[a-f0-9]{64}$/u.test(selection ?? ""))) {
    throw new TypeError("An exact native Git guard and its original owner are required");
  }
  if (!await stoppedTaskOwner(dataDir)) throw new Error("The runtime owner is live or unknown; stop it first");
  if (!taskId) {
    const control = path.join(dataDir, "local-window");
    const controlInfo = await optionalInfo(control);
    if (controlInfo && (!controlInfo.isDirectory() || controlInfo.isSymbolicLink()
      || path.relative(control, await realpath(control)) !== "")) throw new Error("Local Window ownership directory changed");
    return withInterprocessLocks([path.join(control, "dispatch")], async lease => {
      await lease.assertOwned();
      if (!await stoppedTaskOwner(dataDir)) throw new Error("The runtime owner changed during admission");
      const taskGit = new TaskGitWorkspaceService({ dataDir });
      const result = await taskGit.recoverProcessTreeGuard(null, {
        repositoryRoot, guardId, guardOwner, operationId: operationId ?? null, selection,
      });
      return { state: "git-guard-released", operationId: operationId ?? null, guardId,
        retirement: result.proof.kind, reused: result.reused };
    }, { timeoutMs: 0, localWaitTimeoutMs: 0 });
  }
  const catalog = new WorkspaceCatalogStore({ databaseFile: path.join(dataDir, "journal.sqlite"), readOnly: true });
  try {
    await catalog.load();
    const row = catalog.mcpOperation(operationId);
    if (row?.taskExecution?.taskId !== taskId || !["failed", "succeeded", "unknown"].includes(row.status)) {
      throw new Error("The original Task operation is still pending or could not be verified");
    }
    const taskGit = new TaskGitWorkspaceService({
      dataDir, readClaimCustodyNamespace: id => catalog.claimCustodyNamespaceForTask(id),
    });
    const result = await taskGit.withTaskRecoveryLock(taskId, async lease => {
      if (!await stoppedTaskOwner(dataDir)) throw new Error("The runtime owner changed during admission");
      return taskGit.recoverProcessTreeGuard(taskId, { repositoryRoot, guardId, operationId, guardOwner, lease });
    }, { timeoutMs: 0 });
    return { state: "git-guard-released", operationId, guardId, retirement: result.proof.kind, reused: result.reused };
  } finally { catalog.close(); }
}
