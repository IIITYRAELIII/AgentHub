import { interstreamAuditContentHash } from "./interstream-message.mjs";
import { boundedMcpText, mcpArgumentsHash } from "./mcp-arguments-hash.mjs";
import { messageWithTaskReferences } from "./task-board-task.mjs";

const SHA256 = /^[a-f0-9]{64}$/u;

export function rejectedTaskStartDestination(original, task) {
  const execution = original?.taskExecution;
  const args = execution?.arguments;
  if (original?.toolName !== "hub_task_start" || original.status !== "unknown" || original.result != null
      || !Number.isSafeInteger(original.createdAtMs) || !Number.isSafeInteger(original.completedAtMs)
      || !SHA256.test(original.interstreamContentHash ?? "") || execution?.version !== 1
      || execution.protocol !== "task-operation-interruption-v1" || !execution.ownerId || execution.cancellation
      || boundedMcpText(execution.taskId, 300) !== task.id || execution.taskWorkspaceId !== task.workspaceId
      || boundedMcpText(args?.task_id, 300) !== task.id || boundedMcpText(args?.request_id, 200) !== original.requestId
      || String(args.new_stream_name ?? "").trim() || mcpArgumentsHash(args) !== original.argumentsHash) return null;
  const streamId = String(args.stream_id ?? "").trim();
  return streamId ? boundedMcpText(streamId, 300) : original.streamId;
}

function provesPreDispatchRefusal(result, original, task, commandId, threadId) {
  if (result?.accepted !== false || result.pending !== false || result.rejected !== true
      || result.clientUserMessageId !== commandId || result.threadId !== threadId
      || result.runId || result.turnId || result.targetTurnId || result.dispatchingRunId || result.providerAcceptedAt
      || ["providerAccepted", "started", "queued", "deferred", "dispatching", "unknown", "steered",
        "completed", "cancelled", "attentionRequired", "reconciliationRequired"].some(key => result[key] === true)) return false;
  const { origin, attachments } = result;
  if (origin?.kind !== "interstream" || origin.workspaceId !== original.workspaceId
      || origin.streamId !== original.streamId || origin.provider !== original.provider
      || origin.sourceThreadId !== original.threadId || origin.requestId !== original.requestId
      || !Array.isArray(attachments) || attachments.length !== 1) return false;
  const [reference] = attachments;
  if (reference?.kind !== "task" || reference.taskId !== task.id
      || reference.workspaceId !== task.workspaceId || reference.intent !== "start") return false;
  const body = messageWithTaskReferences(original.taskExecution.arguments.message, attachments);
  return interstreamAuditContentHash(body, { origin }) === original.interstreamContentHash;
}

export function rejectedTaskStartCommand(original, task, record) {
  const destinationStreamId = rejectedTaskStartDestination(original, task);
  const clientUserMessageId = "mcp:" + original.requestId;
  const receipt = record?.receipt;
  if (!destinationStreamId || record?.state !== "failed" || record.revision !== 1
      || record.clientUserMessageId !== clientUserMessageId || record.destination != null || record.item != null
      || record.dispatchRun || record.withdrawnRunId || record.occupancyKey || record.occupancyBinding
      || record.queueOrder != null || !Number.isSafeInteger(record.acceptedAtMs)
      || record.acceptedAtMs < original.createdAtMs || record.terminalAtMs !== record.acceptedAtMs
      || receipt?.clientUserMessageId !== clientUserMessageId || !SHA256.test(record.fingerprint ?? "")
      || receipt.fingerprint !== record.fingerprint || !["codex", "claude"].includes(receipt.provider)
      || typeof receipt.threadId !== "string" || !receipt.threadId
      || record.result?.started !== false || record.result?.failed !== true
      || !provesPreDispatchRefusal(record.result, original, task, clientUserMessageId, receipt.threadId)
      || !provesPreDispatchRefusal(receipt.result, original, task, clientUserMessageId, receipt.threadId)) return null;
  return { destinationStreamId, provider: receipt.provider, threadId: receipt.threadId,
    clientUserMessageId, commandRevision: record.revision };
}

export function rejectedTaskStartResult(taskId, recovery) {
  return {
    task: { id: taskId, status: "open", streamId: null, revision: recovery.taskRevision },
    cancelledLaunch: recovery,
  };
}

export function rejectedTaskStartReplay(original, args) {
  const result = original?.result;
  const recovery = result?.recovery;
  return original?.toolName === "hub_task_start" && original.status === "failed"
    && result?.cancelled === true && result.taskId === boundedMcpText(args.task_id, 300)
    && result.cancellationRequestId === boundedMcpText(args.request_id, 200) && recovery?.requestId === original.requestId
    && recovery.deliveryRejected === true && recovery.argumentsHash === original.argumentsHash
    && recovery.taskRevision === Number(args.expected_task_revision) + 1 ? recovery : null;
}
