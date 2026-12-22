import { taskOperationInterruptible } from "./task-operation-interruption.mjs";

const taskOperations = [
  "hub_task_start", "hub_task_reassign", "hub_task_claim", "hub_task_status_update",
  "hub_task_complete", "hub_task_delete",
];

export function manualLockInventory({
  taskBoard, catalog, includeTaskExecutions = true, activeRuns = () => [], deferredInputs, streamMaintenance,
  onRead,
}) {
  const started = performance.now();
  const tasks = taskBoard.manualLockTasks();
  const tasksRead = performance.now();
  const operations = catalog.manualLockOperations(taskOperations);
  const operationsRead = performance.now();
  const startReceipts = catalog.manualLockStartReceipts(tasks.filter(task =>
    task.startRequestId && task.startDestinationStreamId && ["prepared", "cancelling"].includes(task.startEffectState))
    .map(task => task.startRequestId));
  onRead?.({ taskReadMs: tasksRead - started, operationReadMs: operationsRead - tasksRead,
    startReadMs: performance.now() - operationsRead, taskCount: tasks.length, operationCount: operations.length });
  const byTask = new Map();
  if (includeTaskExecutions) {
    for (const operation of operations) {
      const taskId = operation.taskExecution?.taskId;
      if (!taskId || operation.taskExecution.cancellation?.phase === "stopped") continue;
      const rows = byTask.get(taskId) ?? [];
      rows.push(operation);
      byTask.set(taskId, rows);
    }
  }
  const taskRows = [];
  const operationRows = [];
  const seen = new Set();
  for (const task of tasks) {
    if (task.blockedBy) taskRows.push({
      kind: "task-dependency", taskId: task.id, taskNumber: task.taskNumber, revision: task.revision,
      blocker: { taskId: task.blockedBy.taskId, taskNumber: task.blockedBy.taskNumber, resultCommit: task.blockedBy.resultCommit },
      state: "awaiting-dependency-publication",
      actions: task.blockedBy.resultCommit ? ["cancel-dependency-wait"] : [],
    });
    for (const operation of byTask.get(task.id) ?? []) {
      const { arguments: args, cancellation } = operation.taskExecution;
      seen.add(operation.requestId);
      operationRows.push({
        kind: "task-operation", taskId: task.id, taskNumber: task.taskNumber, revision: task.revision,
        requestId: operation.requestId, operation: operation.toolName, targetStatus: args?.status ?? null,
        argumentsHash: operation.argumentsHash, streamId: operation.streamId, provider: operation.provider,
        threadId: operation.threadId, state: cancellation?.phase ?? operation.status,
        cancellationRequestId: cancellation?.cancellationRequestId ?? null,
        canCancel: taskOperationInterruptible(operation.toolName, args),
      });
    }
    if (task.startRequestId && !seen.has(task.startRequestId)) {
      seen.add(task.startRequestId);
      const cancellable = startReceipts.has(task.startRequestId)
        && ["prepared", "cancelling"].includes(task.startEffectState)
        && task.startDestinationStreamId && !catalog.stream(task.startDestinationStreamId);
      taskRows.push({
        kind: "task-start", taskId: task.id, taskNumber: task.taskNumber, revision: task.revision,
        requestId: task.startRequestId, streamId: task.startDestinationStreamId, state: task.startEffectState ?? "starting",
        cancellationRequestId: task.startEffectState === "cancelling" ? task.startEffectOwnerId : null,
        actions: cancellable ? ["cancel-start"] : [],
      });
    }
  }
  for (const operation of operations) {
    if (seen.has(operation.requestId) || !["pending", "reconciling"].includes(operation.receiptState)) continue;
    operationRows.push({
      kind: "task-operation", requestId: operation.requestId, argumentsHash: operation.argumentsHash,
      operation: operation.toolName, state: operation.status, streamId: operation.streamId,
      provider: operation.provider, threadId: operation.threadId, canCancel: false,
    });
  }
  const runs = activeRuns().map(run => ({
    kind: "stream-run", id: run.id, streamId: run.streamId ?? null, provider: run.provider, threadId: run.threadId,
    turnId: run.turnId ?? null, projectRoot: run.projectRoot ?? null,
    state: run.observer ? "external-owner" : "active",
  }));
  const queued = (deferredInputs?.diagnostics() ?? []).map(item => ({ kind: "deferred-input", ...item }));
  const maintenance = (streamMaintenance?.activeReservations() ?? []).map(item => ({
    kind: "context-maintenance", streamId: item.streamId, threadId: item.threadId,
    provider: item.provider, projectRoot: item.projectRoot, reservationId: item.reservationId,
    operation: item.reason, state: item.phase, actions: item.phase === "preparing" ? ["cancel-context"] : [],
  }));
  return { locks: [...operationRows, ...taskRows, ...runs, ...queued, ...maintenance] };
}
