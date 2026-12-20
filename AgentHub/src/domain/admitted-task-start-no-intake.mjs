import { boundedMcpText, mcpArgumentsHash } from "./mcp-arguments-hash.mjs";

const SHA256 = /^[a-f0-9]{64}$/u;

export function admittedTaskStartNoIntakeIdentity(original, task) {
  const execution = original?.taskExecution;
  const args = execution?.arguments;
  const requestId = boundedMcpText(original?.requestId, 200);
  const taskId = boundedMcpText(task?.id, 300);
  const destinationStreamId = boundedMcpText(task?.startDestinationStreamId, 300);
  const attemptId = boundedMcpText(task?.startEffectOwnerId, 300);
  if (!requestId || !taskId || !destinationStreamId || !attemptId
      || original.toolName !== "hub_task_start" || !["pending", "unknown"].includes(original.status)
      || original.result != null || !SHA256.test(original.argumentsHash ?? "")
      || original.interstreamContentHash !== "" || !Number.isSafeInteger(original.createdAtMs)
      || (original.status === "pending" ? original.completedAtMs != null : !Number.isSafeInteger(original.completedAtMs))
      || execution?.version !== 1 || execution.protocol !== "task-operation-interruption-v1"
      || !boundedMcpText(execution.ownerId, 300) || execution.cancellation
      || boundedMcpText(execution.taskId, 300) !== taskId
      || execution.taskWorkspaceId !== task.workspaceId
      || boundedMcpText(args?.task_id, 300) !== taskId
      || boundedMcpText(args?.request_id, 200) !== requestId
      || String(args?.new_stream_name ?? "").trim()
      || boundedMcpText(args?.stream_id, 300) !== destinationStreamId
      || mcpArgumentsHash(args) !== original.argumentsHash
      || task.status !== "starting" || task.startRequestId !== requestId
      || task.startEffectState !== "admitted" || task.streamId !== destinationStreamId
      || !Number.isSafeInteger(Number(task.revision)) || Number(task.revision) < 1) return null;
  return {
    version: 1,
    kind: "admitted-task-start-no-intake-v1",
    commandId: `mcp:${requestId}`,
    requestId,
    taskId,
    workspaceId: task.workspaceId,
    destinationStreamId,
    attemptId,
    taskRevision: Number(task.revision),
    argumentsHash: original.argumentsHash,
    originalStatus: original.status,
    originalOperationStatus: original.operationStatus,
    originalReceiptState: original.receiptState,
    originalCreatedAtMs: original.createdAtMs,
    originalCompletedAtMs: original.completedAtMs,
    sourceStreamId: original.streamId,
    sourceProvider: original.provider,
    sourceThreadId: original.threadId,
    executionOwnerId: execution.ownerId,
  };
}

export function admittedTaskStartNoIntakeReplay(original, args) {
  const result = original?.result;
  const recovery = result?.recovery;
  return original?.toolName === "hub_task_start" && original.status === "failed"
    && result?.cancelled === true && result.noEffect === true
    && result.taskId === boundedMcpText(args.task_id, 300)
    && result.cancellationRequestId === boundedMcpText(args.request_id, 200)
    && recovery?.kind === "admitted-task-start-no-intake-v1"
    && recovery.requestId === original.requestId && recovery.argumentsHash === original.argumentsHash
    && recovery.intakeAbsent === true && recovery.providerEffect === "not-dispatched"
    && recovery.taskRevision === Number(args.expected_task_revision) + 1 ? recovery : null;
}
