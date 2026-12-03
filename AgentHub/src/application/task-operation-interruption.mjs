import { taskOperationExecutionStorage as execution, taskOperationInterrupted } from "../ports/task-operation-execution-context.mjs";
export { taskOperationInterrupted } from "../ports/task-operation-execution-context.mjs";
import { randomUUID } from "node:crypto";
import { mcpArgumentsHash } from "../domain/mcp-arguments-hash.mjs";
import { taskProjectRoot } from "../domain/task-project-root.mjs";

const interruptibleTaskTools = new Set(["hub_task_claim", "hub_task_status_update"]);

export function taskOperationInterruptible(toolName, args) {
  if (interruptibleTaskTools.has(toolName)) return toolName !== "hub_task_status_update" || args?.status_mode !== "manual";
  return toolName === "hub_task_complete" && Boolean(args)
    && (args.completion_mode === "close" || (!args.completion_mode && !args.absorbed_into_task_id
      && !args.absorption_mode && !args.expected_cleanup_token && !Object.hasOwn(args, "confirm_cleanup")));
}
function publicCancellation(value) {
  return { phase: value.phase, requestId: value.requestId, taskId: value.taskId,
    cancellationRequestId: value.cancellationRequestId,
    effects: value.effects, requestedAtMs: value.requestedAtMs,
    ...(value.stoppedAtMs == null ? {} : { stoppedAtMs: value.stoppedAtMs }),
    ...(value.waitingFor ? { waitingFor: value.waitingFor } : {}) };
}

// This owner adds execution disposition to the EXISTING MCP receipt. Original
// history never becomes NO_EFFECT merely because execution stopped.
export class TaskOperationInterruption {
  #live = new Map();
  #instance = randomUUID();
  constructor({ catalog, tasks, taskGit, runtime = null, record = () => {} }) {
    Object.assign(this, { catalog, tasks, taskGit, runtime, record });
  }
  binding(args) {
    return { version: 1, protocol: "task-operation-interruption-v1", taskId: args.task_id ?? null,
      taskWorkspaceId: args.task_id ? this.tasks.task(args.task_id)?.workspaceId ?? null : args.workspace_id ?? null,
      ownerId: this.#instance,
      arguments: Object.fromEntries(Object.entries(args).filter(([key]) => key !== "context_token")) };
  }
  async run(receipt, args, operation, { committedClaimReadback = false } = {}) {
    this.assertTaskAvailable(args.task_id);
    const existing = this.catalog.mcpOperation(receipt.requestId)?.taskExecution;
    if (existing?.cancellation) throw taskOperationInterrupted();
    const controller = new AbortController();
    // Only the caller's positive committed claim path may read its old result.
    // This retains the original execution identity; it does not transfer it.
    if (committedClaimReadback && existing && (existing.taskId !== args.task_id
        || existing.protocol !== "task-operation-interruption-v1" || !existing.ownerId
        || mcpArgumentsHash(existing.arguments) !== receipt.argumentsHash
        || mcpArgumentsHash(Object.fromEntries(Object.entries(args).filter(([key]) => key !== "context_token"))) !== receipt.argumentsHash)) {
      throw new Error("Committed claim readback execution identity differs");
    }
    if (!committedClaimReadback) await this.catalog.bindTaskOperationExecution(receipt.requestId, this.binding(args));
    const current = { operationId: receipt.requestId, taskId: args.task_id, signal: controller.signal, assertExecuting: () => {
      if (controller.signal.aborted || this.catalog.mcpOperation(receipt.requestId)?.taskExecution?.cancellation) {
        throw taskOperationInterrupted();
      }
      this.assertTaskAvailable(args.task_id);
    } };
    let resolveStopped;
    const stopped = new Promise(resolve => { resolveStopped = resolve; });
    this.#live.set(receipt.requestId, { controller, stopped });
    try { return await execution.run(current, async () => {
      current.assertExecuting();
      const result = await operation();
      current.assertExecuting();
      return result;
    }); } finally {
      this.#live.delete(receipt.requestId);
      resolveStopped();
    }
  }
  assertTaskAvailable(taskId) {
    if (this.catalog.taskOperationExecutions(taskId).some(row => row.taskExecution.cancellation?.phase === "requested")) {
      throw Object.assign(new Error("Task operation stop is not confirmed; continue its cancellation first"), { code: "TASK_OPERATION_STOP_PENDING" });
    }
  }
  assertValidationIdle(receipt) {
    const binding = receipt?.taskExecution;
    if (binding?.protocol !== "task-operation-interruption-v1" || !binding.ownerId
        || binding.cancellation || this.#live.has(receipt.requestId)) {
      throw new Error("Original validation worker is not positively drained");
    }
  }
  async validationRetirement(receipt, { runtimeWitness = null } = {}) {
    this.assertValidationIdle(receipt);
    if (receipt.taskExecution.ownerId === this.#instance) {
      return { kind: "joined-local-validation-worker", ownerId: this.#instance };
    }
    if (!this.runtime?.capture || !this.runtime?.assertRetired
        || (this.runtime.requiresRetainedWitness && !runtimeWitness)) {
      throw new Error("Previous validation runtime requires its exact native retirement witness");
    }
    const cohort = await this.runtime.capture({ original: receipt, witness: runtimeWitness });
    const retirement = await this.runtime.assertRetired(cohort);
    if (retirement?.retired !== true) throw new Error("Previous validation runtime is not retired");
    return { ...retirement, ownerId: receipt.taskExecution.ownerId };
  }
  list(taskId) {
    return this.catalog.taskOperationExecutions(taskId).map(row => ({
      requestId: row.requestId, toolName: row.toolName, argumentsHash: row.argumentsHash,
      streamId: row.streamId, provider: row.provider, threadId: row.threadId,
      ...(row.actorKind ? { actorKind: row.actorKind } : {}),
      createdAtMs: row.createdAtMs, status: row.status, error: row.error,
      canCancel: taskOperationInterruptible(row.toolName, row.taskExecution.arguments),
      targetStatus: row.taskExecution.arguments?.status ?? null,
      cancellation: row.taskExecution.cancellation ? publicCancellation(row.taskExecution.cancellation) : null,
    }));
  }
  async reconcileRequested(options) {
    const cancellation = this.catalog.mcpOperation(options.operationRequestId)?.taskExecution?.cancellation;
    if (!cancellation || !["requested", "stopped"].includes(cancellation.phase)
        || cancellation.cancellationRequestId !== options.cancellationRequestId) {
      throw new Error("No exact requested cancellation to reconcile");
    }
    return this.cancel(options);
  }

  async cancel({ actor, taskId, operationRequestId, originalArguments = null,
    expectedArgumentsHash, expectedTaskRevision, cancellationRequestId, runtimeWitness = null, guardRecovery = null }) {
    const original = this.catalog.mcpOperation(operationRequestId);
    const task = this.tasks.task(taskId);
    if (!original || !task || !taskOperationInterruptible(original.toolName, original.taskExecution?.arguments ?? originalArguments)
      || original.argumentsHash !== expectedArgumentsHash) throw new Error("Task operation cancellation identity differs");
    const old = original.taskExecution;
    if (old && old.taskId !== taskId) throw new Error("Task operation cancellation Task identity differs");
    if (typeof cancellationRequestId !== "string" || !cancellationRequestId.trim()) throw new Error("Cancellation request id is required");
    if (typeof this.taskGit?.withTaskRecoveryLock !== "function") throw new Error("Task cancellation Git owner is unavailable");
    const args = old?.arguments ?? originalArguments;
    if (!args || args.task_id !== taskId || args.request_id !== operationRequestId
      || Object.hasOwn(args, "context_token")
      || mcpArgumentsHash(args) !== original.argumentsHash) throw new Error("Exact original Task arguments are required");
    if (old?.cancellation?.phase === "stopped") return publicCancellation(old.cancellation);
    if (task.revision !== expectedTaskRevision) throw new Error("Task revision changed before operation cancellation");
    if (["succeeded", "failed"].includes(original.status) && !old?.cancellation) {
      return { phase: "already_terminal", requestId: operationRequestId, status: original.status };
    }
    if (original.claimCustody || this.catalog.claimCustodyForOriginal?.(operationRequestId)) throw new Error("Original already has a forward custody owner");
    let cohort = old?.cancellation?.cohort ?? null;
    const live = this.#live.get(operationRequestId);
    const local = old?.ownerId === this.#instance;
    const aware = old?.protocol === "task-operation-interruption-v1" && typeof old.ownerId === "string" && old.ownerId.length > 0;
    if (!local && !aware && !cohort) {
      if (!this.runtime?.capture) throw new Error("Historical worker retirement evidence is unavailable");
      if (this.runtime.requiresRetainedWitness && !runtimeWitness) {
        throw new Error("Historical worker cancellation requires its retained native runtime witness before retirement");
      }
      cohort = await this.runtime.capture({ original, witness: runtimeWitness });
    }
    const cancellation = await this.catalog.requestTaskOperationInterruption(operationRequestId, {
      taskId, targetWorkspaceId: task.workspaceId, expectedArgumentsHash, expectedTaskRevision, actor,
      arguments: args, cohort, cancellationRequestId, requestedAtMs: Date.now(),
    });
    try { this.record({ commandId: operationRequestId, stage: "task-operation-cancel-requested", outcome: "requested" }); } catch {}
    live?.controller.abort(taskOperationInterrupted());
    if (live) await live.stopped;
    let retirement;
    if (local) retirement = { kind: "joined-local-worker", ownerId: this.#instance };
    else if (aware) retirement = { kind: "durable-execution-fence-and-owned-task-lease", ownerId: old.ownerId };
    else {
      try { retirement = await this.runtime.assertRetired(cancellation.cohort); }
      catch { return publicCancellation({ ...cancellation, waitingFor: "previous-runtime-retirement" }); }
    }
    const finalize = async lease => {
      await lease.assertOwned();
      let selectedRecovery, jobRecoveries;
      try {
        if (guardRecovery) {
          if (!old?.cancellation || old.cancellation.cancellationRequestId !== cancellationRequestId) {
            throw new Error("Guard recovery requires the exact requested cancellation");
          }
          selectedRecovery = await this.taskGit.recoverProcessTreeGuard(taskId,
            { ...guardRecovery, operationId: operationRequestId, lease });
        }
        jobRecoveries = await this.taskGit.recoverCancelledProcessTreeGuardsOwned?.(taskId, {
          operationId: operationRequestId, lease,
        }) ?? [];
        if (selectedRecovery && !jobRecoveries.some(item => item.guard.taskId === selectedRecovery.guard.taskId
          && item.guard.guardId === selectedRecovery.guard.guardId)) jobRecoveries.push(selectedRecovery);
      } catch (error) {
        if (error?.code !== "TASK_GIT_WINDOWS_JOB_RETIREMENT_PENDING") throw error;
        return publicCancellation({ ...cancellation, waitingFor: "windows-owned-job-retirement" });
      }
      await this.taskGit.assertNoProcessTreeGuardOwned(taskId, { lease });
      const retiredJobs = jobRecoveries.filter(item => item.proof.kind === "windows-owned-job-retired"
        || item.proof.kind === "windows-owned-job-retired-without-result");
      const fencedJobs = jobRecoveries.filter(item => item.proof.kind === "windows-owned-job-fenced-before-execution");
      for (const [outcome, jobs] of [["retired", retiredJobs], ["fenced-before-execution", fencedJobs]]) {
        if (jobs.length) try { this.record({ commandId: operationRequestId, stage: "task-operation-cancel-job-proof",
          outcome, count: jobs.length }); } catch {}
      }
      const root = args.status === "testing" ? guardRecovery?.repositoryRoot
        ?? jobRecoveries.find(item => item.guard.taskId === taskId)?.guard.repositoryRoot
        ?? taskProjectRoot({
          workspace: task.workspaceId ? this.catalog.workspace?.(task.workspaceId) : null,
          stream: task.streamId ? this.catalog.stream?.(task.streamId) : null,
        }) : null;
      const gitReadback = root ? await this.taskGit.readCancelledNativeTestOwned?.(taskId, {
        operationId: operationRequestId, projectRoot: root, lease,
      }) : null;
      // Failure of this existing transition does not roll back Git or replace
      // a committed lifecycle outcome. Its original evidence stays retained.
      await this.tasks.failLifecycleTransition(operationRequestId, taskOperationInterrupted());
      const result = await this.catalog.finishTaskOperationInterruption(operationRequestId, {
        ...retirement,
        ...(retiredJobs.length ? { retiredWindowsGuardIds: retiredJobs.map(item => item.guard.guardId) } : {}),
        ...(fencedJobs.length ? { fencedWindowsGuardIds: fencedJobs.map(item => item.guard.guardId) } : {}),
        ...(gitReadback ? { gitReadback } : {}),
      });
      try { this.record({ commandId: operationRequestId, stage: "task-operation-cancel-stopped", outcome: "stopped",
        durationMs: result.stoppedAtMs - result.requestedAtMs }); } catch {}
      return publicCancellation(result);
    };
    return this.taskGit.withTaskRecoveryLock(taskId, finalize);
  }
}
