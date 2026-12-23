import { createHash } from "node:crypto";
import { RETAINED_ARCHIVE_TOKEN_PREFIX, TaskCleanupConfirmationRejectedError, taskCleanupIsConfirmed } from "../domain/task-cleanup-confirmation.mjs";
import { selectedCompositionFields, selectedAbsorptionHandoff, normalizedSelectedAbsorption,
  assertSelectedAbsorptionTasks, originalNativeAbsorption } from "../domain/task-selected-composition.mjs";
import { realpathSync } from "node:fs";
import path from "node:path";

import { TaskLifecycleNoEffectError, TaskLifecycleBeginContentionError, TaskLifecycleBeginRejectedError, TaskOperationReconciliationRefusedError } from "../domain/task-board-task.mjs";
import { taskProjectRoot } from "../domain/task-project-root.mjs";
import { TaskAbsorptionCompositionError } from "../domain/task-board-task.mjs";
import { normalizedTaskSquashCutover } from "../domain/task-squash-cutover.mjs";
import { TaskGitHistoryRejectedError, normalizedInitialNativeTest, normalizedTaskGitReferences } from "../domain/task-git-reference.mjs";
import { nativeTestMetadataDrift, sameTaskWorkflowState } from "../domain/native-test-terminal-recovery.mjs";
import { mcpArgumentsHash } from "../domain/mcp-arguments-hash.mjs";
import { taskGitIdentityHash } from "../domain/task-git-reference.mjs";

const needsAwaitOwnership = Symbol("needs Await ownership");
const ordinaryTestSources = new Set(["new", "in_progress", "blocked", "testing"]);

export class TaskIntegrationRejectedError extends Error {
  constructor(cause) {
    super(cause.message, { cause });
    this.code = "TASK_INTEGRATION_REJECTED";
  }
}

export class TaskWithdrawalBusyError extends Error {
  constructor(cause) {
    super(cause.message);
    this.code = "TASK_WITHDRAWAL_BUSY";
  }
}

export class TaskIntegrationConflictError extends Error {
  constructor(details) {
    super(`Task merge conflict: ${details.conflicts.join(", ")}. dev unchanged; resolve and commit in ${details.nativeConflictRoot ?? details.projectRoot}. ${JSON.stringify(details)}`);
    this.code = "TASK_INTEGRATION_CONFLICT";
    this.details = details;
  }
}

export class TaskDevResultConflictError extends Error {
  constructor(cause) {
    super(cause.message, { cause });
    this.code = "TASK_DEV_RESULT_CONFLICT";
    this.details = { conflicts: cause.conflicts, nativeConflictRoot: cause.nativeConflictRoot };
    this.nativeConflictRoot = cause.nativeConflictRoot;
  }
}

export class TaskAwaitIntegrationError extends Error {
  constructor(cause) {
    super(`Accept integration evidence failed; Task status was not changed: ${cause.message}`, { cause });
    this.code = "TASK_AWAIT_INTEGRATION_FAILED";
    if (cause.binding) this.details = { nativeResolutionBinding: cause.binding,
      diffPath: cause.diffPath, extraPaths: cause.extraPaths ?? [] };
  }
}

export class TaskLifecyclePersistenceError extends AggregateError {
  constructor(originalError, persistenceError) {
    super([originalError, persistenceError], "Task lifecycle failure persistence failed; effect outcome remains unknown",
      { cause: originalError });
    this.code = "TASK_LIFECYCLE_PERSISTENCE_FAILED";
  }
}

export class TaskWithdrawalDependencyError extends Error {
  constructor(taskId, cause) {
    super(`Task ${taskId} was not returned: ${cause.message}. Handle the dependent Task first, or consolidate the Tasks; no dependent Task was changed.`);
    this.code = "TASK_WITHDRAWAL_DEPENDENCY";
    this.details = { taskId, blockedTaskIds: cause.blockedTaskIds, integrationCommit: cause.integrationCommit };
  }
}

export class TaskSquashTransferRejectedError extends Error {
  constructor(message) {
    super(String(message ?? "Task squash transfer was rejected before effects"));
    this.code = "TASK_SQUASH_TRANSFER_REJECTED";
  }
}

function requiredMethod(value, name) {
  if (typeof value?.[name] !== "function") throw new TypeError(`${name} is required`);
}

function samePath(left, right) {
  const canonical = (value) => {
    const resolved = path.resolve(String(value ?? ""));
    try {
      return realpathSync.native(resolved);
    } catch {
      return resolved;
    }
  };
  const a = canonical(left);
  const b = canonical(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function confirmation(task, action, preview) {
  const digest = createHash("sha256").update(JSON.stringify({
    action,
    taskId: task.id,
    revision: task.revision,
    workspaces: (preview.workspaces ?? []).map((item) => ({
      projectRoot: item.projectRoot,
      branch: item.branch,
      headCommit: item.headCommit,
      dirty: item.dirty,
      changedPaths: item.changedPaths,
      untrackedPaths: item.untrackedPaths,
      ignoredPaths: item.ignoredPaths,
    })),
    gitReferences: preview.gitReferences ?? [],
    absorbedInto: preview.absorbedInto ?? null,
    releaseService: preview.releaseService ?? null,
    ...(preview.manualDelivery ? { manualDelivery: preview.manualDelivery } : {}),
    ...(preview.manualCleanup ? { manualCleanup: preview.manualCleanup,
      publishedCleanupReferences: preview.publishedCleanupReferences ?? [] } : {}),
    ...(preview.publishedDelivery ? { publishedDelivery: preview.publishedDelivery,
      publishedCleanupReferences: preview.publishedCleanupReferences ?? [] } : {}),
    deleting: preview.deleting ?? [],
    ...(preview.deleteWorktreeContents ? { deleteWorktreeContents: true } : {}),
    ...(preview.archive ? { archive: true, retainArtifacts: preview.retainArtifacts, remainingArtifacts: preview.remainingArtifacts } : {}),
    ...(preview.retainedWithoutCleanup ? { retainedWithoutCleanup: true } : {}),
  })).digest("hex");
  return {
    confirmationRequired: true,
    action,
    cleanupToken: preview.retainedWithoutCleanup ? RETAINED_ARCHIVE_TOKEN_PREFIX + digest : digest,
    warning: preview.retainedWithoutCleanup
      ? "Archive closes the card and preserves its Task Git artifacts and workflow status."
      : action === "delete"
      ? "Delete permanently removes each listed Task worktree and all its local files, including Git-ignored files."
      : "Complete closes the Task and removes only exact results already contained in published main.",
    task,
    preview,
  };
}

export class TaskLifecycleService {

  constructor({ taskBoard, workspaceCatalog, taskGitWorkspaces = null, releasePreflight = null, integrationVariableAdvisory = null } = {}) {
    for (const name of [
      "task", "beginLifecycleTransition", "commitWorkflowTransition", "failLifecycleTransition",
      "rollbackWorkflowOutcome", "finalizeCleanupTransition",
    ]) requiredMethod(taskBoard, name);
    requiredMethod(workspaceCatalog, "workspace");
    requiredMethod(workspaceCatalog, "stream");
    if (taskGitWorkspaces) {
      for (const name of ["withTaskLock", "prepareOwned", "snapshotAndMergeOwned", "cleanupOwned", "cleanupPreview"]) {
        requiredMethod(taskGitWorkspaces, name);
      }
    }
    if (releasePreflight) {
      requiredMethod(releasePreflight, "withAwaitTransition");
    }
    this.taskBoard = taskBoard;
    this.workspaceCatalog = workspaceCatalog;
    this.taskGitWorkspaces = taskGitWorkspaces;
    this.releasePreflight = releasePreflight;
    if (integrationVariableAdvisory != null && typeof integrationVariableAdvisory !== "function") {
      throw new TypeError("integration variable advisory must be a function");
    }
    this.integrationVariableAdvisory = integrationVariableAdvisory;
  }

  async #integrationAdvisory(task, operationId, stage, compositions, lease) {
    if (!this.integrationVariableAdvisory) return {};
    const context = { version: 1, advisoryOnly: true, taskId: task.id, operationId, stage,
      advice: "Исполнитель: изучите исходную Task и согласуйте удаление/переименование с её владельцем. Это предупреждение; ACK и автоматическое восстановление не требуются." };
    try {
      const diagnostic = await this.integrationVariableAdvisory({ compositions, signal: lease?.signal });
      if (!diagnostic || !Array.isArray(diagnostic.compositions)) throw new Error("diagnostic response unavailable");
      // Preserve a bounded canonical response, not an unbounded private log.
      const serialized = JSON.stringify(diagnostic);
      if (typeof serialized !== "string" || new TextEncoder().encode(serialized).byteLength > 24000) {
        throw new Error("diagnostic result limit");
      }
      return { integrationAdvisory: { ...context, diagnostic } };
    } catch {
      return { integrationAdvisory: { ...context, status: "unavailable", code: "JS_DIAGNOSTIC_UNAVAILABLE" } };
    }
  }

  #task(taskId) {
    const task = this.taskBoard.task(taskId);
    if (!task) throw new Error("Task not found");
    return task;
  }

  #workflowTask(taskId) {
    const task = this.#task(taskId);
    return task.releaseWorkflowStatus == null ? task : { ...task, workflowStatus: task.releaseWorkflowStatus };
  }

  #projectRoot(task) {
    const workspace = task.workspaceId ? this.workspaceCatalog.workspace(task.workspaceId) : null;
    const stream = task.streamId ? this.workspaceCatalog.stream(task.streamId) : null;
    return workspace ? taskProjectRoot({ workspace, stream }) : null;
  }

  rebaseOnMain({ taskId, taskRevision, operationRequestId, action }) {
    const task = this.#task(taskId);
    const projectRoot = this.#projectRoot(task);
    if (task.completedAt || task.workflowStatus === "done" || !task.workspaceId || !projectRoot
        || !["in_progress", "blocked", "testing", "awaiting_implementation"].includes(task.workflowStatus)) {
      throw new Error("Task rebase requires an active Task with a managed repository");
    }
    const assertCurrent = () => {
      const current = this.#task(taskId);
      if (current.revision !== taskRevision || current.workspaceId !== task.workspaceId
          || current.streamId !== task.streamId || this.#projectRoot(current) !== projectRoot) {
        throw new Error("Task revision or repository changed during rebase");
      }
    };
    if (action === "start" || action === "continue") assertCurrent();
    requiredMethod(this.taskGitWorkspaces, "rebaseOnPublishedMain");
    return this.taskGitWorkspaces.rebaseOnPublishedMain({ taskId, taskRevision, operationRequestId, action,
      workspaceId: task.workspaceId, taskNumber: task.taskNumber, projectRoot, assertCurrent });
  }

  #withLock(taskId, operation, { git = true } = {}) {
    return git && this.taskGitWorkspaces?.withTaskLock
      ? this.taskGitWorkspaces.withTaskLock(taskId, operation)
      : operation({ signal: null, async assertOwned() {} });
  }

  #mutation(operation, operationId) {
    void operationId;
    return this.#measure("persistence", () => Promise.resolve().then(operation));
  }

  #measure(stage, operation) {
    return this.taskGitWorkspaces?.measureOperation
      ? this.taskGitWorkspaces.measureOperation(stage, operation) : operation();
  }

  async #assertOwned(lease) {
    requiredMethod(lease, "assertOwned");
    const ownership = lease.assertOwned();
    if (!ownership || typeof ownership.then !== "function") {
      throw new TypeError("Task lifecycle assertOwned must be asynchronous");
    }
    await ownership;
  }

  async #failWhileOwned(lease, operationId, error) {
    try {
      await this.#assertOwned(lease);
    } catch {
      // A fenced owner must not write after lease loss. Startup reconciliation
      // owns the remaining durable transition.
      return;
    }
    try {
      await this.#mutation(() => this.taskBoard.failLifecycleTransition(operationId, error), operationId);
    } catch (persistenceError) {
      throw new TaskLifecyclePersistenceError(error, persistenceError);
    }
  }

  async withManualDeliveryReleaseReference({ taskId, reference, operationId }, operation) {
    requiredMethod(this.taskBoard, "manualDeliveryReleaseReference");
    requiredMethod(this.taskGitWorkspaces, "verifyManualDeliveryReferenceSourceOwned");
    const run = () => this.#withLock(taskId, async lease => {
      const read = () => this.taskBoard.manualDeliveryReleaseReference({ taskId, reference });
      const accepted = read();
      await this.taskGitWorkspaces.verifyManualDeliveryReferenceSourceOwned({ task: this.#task(taskId), accepted, lease });
      await this.#assertOwned(lease);
      if (taskGitIdentityHash(read()) !== taskGitIdentityHash(accepted)) throw Error("Manual release reference outcome changed");
      return operation(); // Existing short checklist transaction rechecks canonical evidence and CAS.
    });
    return this.taskGitWorkspaces.withOperationTrace
      ? this.taskGitWorkspaces.withOperationTrace({ operationId, taskId }, run) : run();
  }

  async updateManualWorkflowStatus(options) {
    return this.#mutation(() => this.taskBoard.commitManualWorkflowStatus(options), options.operationId);
  }

  async updateWorkflowStatus(options = {}) {
    const operation = () => this.#updateWorkflowStatusTraced(options);
    return this.taskGitWorkspaces?.withOperationTrace
      ? this.taskGitWorkspaces.withOperationTrace({ operationId: options.operationId, taskId: options.taskId }, operation)
      : operation();
  }

  async cancelDependencyWait({ taskId, operationId, expectedRevision, blocker }) {
    if (!operationId || !blocker?.taskId || !/^[a-f0-9]{40}$/u.test(blocker.resultCommit ?? "")
      || !Number.isSafeInteger(expectedRevision)) throw new TypeError("Exact Task dependency selection is required");
    return this.#withLock(taskId, async lease => {
      const task = this.#task(taskId);
      const exact = value => value?.blocker?.taskId === blocker?.taskId
        && value?.blocker?.resultCommit === blocker.resultCommit && value.expectedRevision === expectedRevision;
      const outcome = this.taskBoard.lifecycleOutcome(operationId);
      if (outcome) {
        if (outcome.taskId !== task.id || !exact(outcome.result?.evidence?.cancelDependencyWait)) {
          throw new Error("Dependency cancellation receipt identity differs");
        }
        return { state: "dependency-wait-cancelled", taskId, operationId, revision: outcome.result.task.revision };
      }
      if (task.workflowStatus !== "blocked" || task.startRequestId || task.revision !== expectedRevision
        || !blocker?.taskId || task.blockedBy?.taskId !== blocker.taskId
        || task.blockedBy?.resultCommit !== blocker.resultCommit) {
        throw new Error("Task dependency wait changed");
      }
      const active = this.taskBoard.lifecycleTransition(operationId);
      const previous = active?.evidence?.cancelDependencyWait;
      if (active && (active.taskId !== taskId || active.phase !== "pending_git" || !exact(previous))) {
        throw new Error("Task dependency cancellation original differs");
      }
      const projectRoot = this.#projectRoot(task);
      if (!projectRoot) throw new Error("Task dependency wait repository is unavailable");
      const record = wait => ({ cancelDependencyWait: { blocker, expectedRevision, wait } });
      const wait = await this.taskGitWorkspaces.clearDependencyWaitOwned({
        taskId, blocker, projectRoot, lease, prior: previous?.wait,
        persist: intent => this.#mutation(() => this.taskBoard.beginLifecycleTransition({
          id: taskId, operationId, expectedRevision, kind: "workflow",
          targetWorkflowStatus: task.streamId ? "in_progress" : "new", evidence: record(intent),
        }), operationId),
      });
      await this.#assertOwned(lease);
      const finished = await this.#mutation(() => this.taskBoard.commitWorkflowTransition({
        operationId, replaceGitReferences: false, evidence: record(wait),
      }), operationId);
      return { state: "dependency-wait-cancelled", taskId, operationId, revision: finished.revision };
    });
  }

  async #updateWorkflowStatusTraced(options) {
    const task = this.#workflowTask(options.taskId);
    if (options.manualDelivery) {
      if (options.status !== "done") throw Error("Manual delivery proof applies only to workflow Done");
      return this.#updateWorkflowStatusLocked(options);
    }
    let workspace = task.workspaceId ? this.workspaceCatalog.workspace(task.workspaceId) : null;
    if (workspace?.settings?.releaseWorkflowEnabled !== true) {
      return this.#updateWorkflowStatusLocked(options);
    }
    if (!this.releasePreflight) {
      throw new Error("Release preflight is unavailable; workflow status was not changed");
    }
    if (String(options.status ?? "").trim() === "testing" && ordinaryTestSources.has(task.workflowStatus)
        && !options.selectedAbsorptionHandoff && !options.operationEvidence?.initialNativeTest
        && this.taskGitWorkspaces?.withOrdinaryTestRepository) {
      const result = await this.#updateWorkflowStatusLocked(options,
        { releaseWorkflow: true, ordinaryTestWorkspaceId: workspace.id });
      if (result !== needsAwaitOwnership) return result;
      // The Task may have entered Await while this invocation was queued.
      // Drop Task ownership before taking the Workspace lease in its usual order.
      const current = this.#workflowTask(options.taskId);
      workspace = current.workspaceId ? this.workspaceCatalog.workspace(current.workspaceId) : null;
      if (workspace?.settings?.releaseWorkflowEnabled !== true) {
        return this.#updateWorkflowStatusLocked(options);
      }
    }
    let entered = false, result;
    try {
      result = await this.#measure("await-transition", () => this.releasePreflight.withAwaitTransition(
        workspace.id,
        () => { entered = true; return this.#measure("await-admitted", () => this.#updateWorkflowStatusLocked(options, { releaseWorkflow: true })); },
      ));
    } catch (error) {
      const lockAdmission = !entered && options.admissionReceipt?.replayed === false
        && options.status === "awaiting_implementation"
        && this.releasePreflight.awaitTransitionAdmissionNoEffect?.(workspace.id, error);
      if (!lockAdmission) throw error;
      let outcome;
      try {
        const receipt = this.workspaceCatalog.mcpOperation(options.operationId);
        outcome = await this.#mutation(() => this.taskBoard.recordUnadmittedAwaitRefusal({ taskId: task.id, receipt,
          projectRoot: options.projectRoot || this.#projectRoot(task), lockAdmission }), options.operationId);
      } catch (persistenceError) { throw new TaskLifecyclePersistenceError(error, persistenceError); }
      throw new TaskLifecycleNoEffectError(outcome.result.noEffect, { cause: error });
    }
    return result;
  }

  async #validateInitialNativeTest(evidence, source, { record = null, lease, recovery = false } = {}) {
    const identity = normalizedInitialNativeTest(evidence.identity);
    if (!source || JSON.stringify(source.identity) !== JSON.stringify(identity)
        || JSON.stringify(source.authority) !== JSON.stringify(evidence.authority)) {
      throw new Error("Initial native Integrate source verifier differs from its original binding");
    }
    const task = this.#task(evidence.taskId);
    const workspace = this.workspaceCatalog.workspace(evidence.authority.workspaceId);
    const stream = this.workspaceCatalog.stream(evidence.authority.streamId);
    const thread = this.workspaceCatalog.activeThread(evidence.authority.streamId);
    const returned = identity.returnedResultCommit;
    const refs = task.gitReferences ?? [];
    if (returned && (refs.length !== 1 || refs[0].resultCommit !== returned
        || !samePath(refs[0].projectRoot, evidence.projectRoot)
        || JSON.stringify(await this.taskBoard.returnedNativeTestPriorResult(task.id)) !== JSON.stringify(evidence.priorResult))) {
      throw new Error("Returned native Integrate prior accepted result or outcome changed");
    }
    if (task.revision !== evidence.taskRevision || task.workflowStatus !== "in_progress"
        || task.status !== "started" || (!returned && refs.length) || task.workspaceId !== workspace?.id
        || task.streamId !== stream?.id || stream?.workspaceId !== workspace?.id
        || workspace?.settings?.releaseWorkflowEnabled !== true
        || thread?.provider !== evidence.authority.provider || thread?.threadId !== evidence.authority.threadId
        || !samePath(taskProjectRoot({ workspace, stream }), evidence.projectRoot)) {
      throw new Error("Initial native Integrate current caller, assignment, Task or repository changed");
    }
    const inspected = await source.verifySource();
    if (!samePath(inspected.sourceRoot, identity.sourceRoot) || inspected.headCommit !== identity.sourceCommit
        || inspected.headTree !== identity.sourceTree || inspected.branch !== identity.sourceBranch) {
      throw new Error("Initial native Integrate reviewed source changed");
    }
    if (!recovery) {
      const installed = await source.inspectInstalledNativeOwner();
      if (installed.available || installed.hash !== identity.runtimeHash) {
        throw new Error("Initial native Integrate bootstrap is closed or installed runtime changed");
      }
    }
    const state = await this.releasePreflight.initialNativeTestState({ workspaceId: workspace.id, projectRoot: evidence.projectRoot });
    if (["planRevision", "publicationHash", "candidateHash"].some(key => state[key] !== identity[key])) {
      throw new Error("Initial native Integrate current publication, candidate or release plan changed");
    }
    await this.taskGitWorkspaces.assertInitialNativeTestOwned(evidence, { lease, record });
  }

  async updateWorkflowStatusFromInitialSource(options, source) {
    const operation = () => this.#updateWorkflowStatusFromInitialSourceTraced(options, source);
    return this.taskGitWorkspaces?.withOperationTrace
      ? this.taskGitWorkspaces.withOperationTrace({ operationId: options.operationId, taskId: options.taskId }, operation)
      : operation();
  }

  async #updateWorkflowStatusFromInitialSourceTraced(options, source) {
    const task = this.#task(options.taskId);
    const identity = normalizedInitialNativeTest(source.identity);
    if (options.status !== "testing" || options.expectedWorkflowStatus !== "in_progress"
        || options.expectedRevision == null || !this.releasePreflight) throw new Error("Initial native Integrate admission is incomplete");
    return this.releasePreflight.withAwaitTransition(task.workspaceId, () => this.#withLock(task.id, async lease => {
      const original = this.taskBoard.lifecycleTransition(options.operationId);
      const evidence = original?.evidence?.initialNativeTest ?? { identity, authority: source.authority,
        taskId: task.id, taskNumber: task.taskNumber, taskRevision: options.expectedRevision, projectRoot: options.projectRoot,
        ...(identity.returnedResultCommit ? { priorResult: await this.taskBoard.returnedNativeTestPriorResult(task.id) } : {}) };
      const recovery = Boolean(original);
      if (original && (original.taskId !== task.id || original.kind !== "workflow"
          || original.targetWorkflowStatus !== "testing" || original.phase !== "pending_git"
          || !original.evidence?.initialNativeTest
          || JSON.stringify(evidence.identity) !== JSON.stringify(identity))) throw new Error("Initial native Integrate lifecycle original changed");
      try {
        const record = recovery ? await this.taskGitWorkspaces.pendingNativeIntegrationOwned({
          taskId: task.id, operationId: options.operationId, projectRoot: options.projectRoot, lease }) : null;
        await this.#validateInitialNativeTest(evidence, source, { record, lease, recovery });
      } catch (error) {
        if (!original) throw new TaskIntegrationRejectedError(error);
        throw error;
      }
      return this.#updateWorkflowStatusWithLease({ ...options,
        operationEvidence: { ...(options.operationEvidence ?? {}), initialNativeTest: evidence },
        initialNativeTestSource: source, initialNativeTestRecovery: recovery }, { releaseWorkflow: true, lease });
    }));
  }

  async updateWorkflowStatusFromSource(options = {}, {
    taskId: sourceTaskId,
    expectedRevision: expectedSourceRevision,
    expectedCommit: expectedSourceCommit,
    expectedProjectorSha256,
    verifySource,
  } = {}) {
    const target = this.#task(options.taskId);
    const source = this.#task(sourceTaskId);
    const workspace = target.workspaceId ? this.workspaceCatalog.workspace(target.workspaceId) : null;
    if (workspace?.settings?.releaseWorkflowEnabled !== true || !this.releasePreflight) {
      throw new Error("Cross-Task cutover requires an enabled release workflow");
    }
    if (source.id === target.id || source.workspaceId !== target.workspaceId) {
      throw new Error("Cross-Task cutover source and target identity does not match");
    }
    requiredMethod(this.taskGitWorkspaces, "withTaskLocks");
    requiredMethod({ verifySource }, "verifySource");
    const projectRoot = path.resolve(String(options.projectRoot || this.#projectRoot(target) || ""));
    if (!projectRoot || !samePath(this.#projectRoot(source), projectRoot)) {
      throw new Error("Cross-Task cutover source and target repository does not match");
    }
    return this.releasePreflight.withAwaitTransition(workspace.id, () => (
      this.taskGitWorkspaces.withTaskLocks(
        [source.id, target.id],
        async (lease) => {
          const lockedSource = this.#task(source.id);
          const lockedTarget = this.#task(target.id);
          const lockedWorkspace = lockedTarget.workspaceId
            ? this.workspaceCatalog.workspace(lockedTarget.workspaceId)
            : null;
          const lockedStream = lockedTarget.streamId
            ? this.workspaceCatalog.stream(lockedTarget.streamId)
            : null;
          const revision = Number(expectedSourceRevision);
          const commit = String(expectedSourceCommit ?? "").trim().toLowerCase();
          const projectorSha256 = String(expectedProjectorSha256 ?? "").trim().toLowerCase();
          if (!Number.isInteger(revision) || revision < 1
              || lockedSource.revision !== revision
              || lockedSource.workflowStatus !== "testing"
              || lockedSource.workspaceId !== lockedTarget.workspaceId
              || lockedTarget.workspaceId !== workspace.id
              || (lockedTarget.streamId && lockedStream?.workspaceId !== workspace.id)
              || lockedWorkspace?.settings?.releaseWorkflowEnabled !== true
              || !samePath(this.#projectRoot(lockedSource), projectRoot)
              || !samePath(taskProjectRoot({ workspace: lockedWorkspace, stream: lockedStream }), projectRoot)) {
            throw new Error("Cross-Task cutover source Task revision, status or repository changed");
          }
          const references = (lockedSource.gitReferences ?? [])
            .filter((reference) => samePath(reference?.projectRoot, projectRoot));
          if (references.length !== 1
              || String(references[0].resultCommit ?? "").trim().toLowerCase() !== commit) {
            throw new Error("Cross-Task cutover source is not the unique authoritative Task result");
          }
          const inspected = await verifySource();
          if (String(inspected?.headCommit ?? "").trim().toLowerCase() !== commit
              || String(inspected?.projectorSha256 ?? "").trim().toLowerCase() !== projectorSha256) {
            throw new Error("Cross-Task cutover source checkout changed while locked");
          }
          return this.#updateWorkflowStatusWithLease({
            ...options,
            projectRoot,
            operationEvidence: {
              cutoverSource: {
                taskId: lockedSource.id,
                revision,
                workflowStatus: lockedSource.workflowStatus,
                resultCommit: commit,
                projectorSha256,
                projectRoot,
              },
            },
          }, { releaseWorkflow: true, lease });
        },
        { guardTaskId: target.id },
      )
    ));
  }

  async squashTransfer({
    taskId, sourceTaskId, operationId, expectedTaskRevision = null,
    expectedSourceTaskRevision = null, baselineResultCommit, newResultCommit,
    devAfterTree, expectedTransferHash = null, authority = null, projectRoot = null,
  } = {}) {
    requiredMethod(this.taskBoard, "commitSquashTransferTransition");
    requiredMethod(this.taskGitWorkspaces, "withTaskLocks");
    requiredMethod(this.taskGitWorkspaces, "previewSquashTransferOwned");
    requiredMethod(this.taskGitWorkspaces, "applySquashTransferOwned");
    requiredMethod(this.taskGitWorkspaces, "readSquashTransferOwned");
    const initialSurvivor = this.#task(taskId);
    const initialSource = this.#task(sourceTaskId);
    const workspace = initialSurvivor.workspaceId
      ? this.workspaceCatalog.workspace(initialSurvivor.workspaceId)
      : null;
    if (!workspace || workspace.settings?.releaseWorkflowEnabled !== true
        || initialSource.workspaceId !== initialSurvivor.workspaceId
        || initialSource.id === initialSurvivor.id) {
      throw new TaskSquashTransferRejectedError("Task squash transfer requires two Tasks in one enabled release Workspace");
    }
    const root = path.resolve(String(projectRoot || this.#projectRoot(initialSurvivor) || ""));
    if (!root || !samePath(root, this.#projectRoot(initialSource))) {
      throw new TaskSquashTransferRejectedError("Task squash transfer source and survivor repository does not match");
    }
    const operation = String(operationId ?? "").trim();
    if (!operation) throw new TaskSquashTransferRejectedError("Task squash transfer operation id is required");
    return this.releasePreflight.withAwaitTransition(workspace.id, () => this.taskGitWorkspaces.withTaskLocks(
      [initialSource.id, initialSurvivor.id],
      async (lease) => {
        const survivor = this.#task(initialSurvivor.id);
        const source = this.#task(initialSource.id);
        if (survivor.workflowStatus !== "testing" || source.workflowStatus !== "testing"
            || (expectedTaskRevision != null && survivor.revision !== Number(expectedTaskRevision))
            || (expectedSourceTaskRevision != null && source.revision !== Number(expectedSourceTaskRevision))) {
          throw new TaskSquashTransferRejectedError("Task squash transfer revisions or Test status changed");
        }
        const preview = await this.taskGitWorkspaces.previewSquashTransferOwned({
          source,
          survivor,
          projectRoot: root,
          baselineResultCommit,
          newResultCommit,
          devAfterTree,
          authority,
          lease,
        });
        if (!expectedTransferHash) return {
          confirmationRequired: true,
          transferHash: preview.transferHash,
          squashTransfer: preview,
          task: survivor,
          sourceTask: source,
        };
        if (String(expectedTransferHash).trim().toLowerCase() !== preview.transferHash) {
          throw new TaskSquashTransferRejectedError("Task squash transfer confirmation hash changed");
        }
        await this.#assertOwned(lease);
        await this.#mutation(() => this.taskBoard.beginLifecycleTransition({
          id: survivor.id,
          operationId: operation,
          kind: "workflow",
          targetWorkflowStatus: "testing",
          expectedRevision: survivor.revision,
          evidence: { squashTransfer: preview },
          releaseContext: {
            workspaceId: survivor.workspaceId,
            streamId: survivor.streamId,
            projectRoot: root,
            source: {
              taskId: source.id,
              revision: source.revision,
              workflowStatus: source.workflowStatus,
              resultCommit: preview.source.resultCommit,
              projectRoot: root,
            },
          },
        }), operation);
        let applied;
        try {
          applied = await this.taskGitWorkspaces.applySquashTransferOwned({
            source,
            survivor,
            projectRoot: root,
            baselineResultCommit,
            newResultCommit,
            devAfterTree,
            authority,
            expectedTransferHash: preview.transferHash,
            lease,
          });
        } catch (error) {
          const readback = await this.taskGitWorkspaces.readSquashTransferOwned(preview, {
            projectRoot: root, lease,
          });
          if (readback.status === "applied") applied = readback.proof;
          else if (readback.status === "not_applied") {
            await this.#failWhileOwned(lease, operation, error);
            throw error;
          } else {
            const unknown = new Error(`Task squash transfer Git outcome is unknown: ${error.message}`);
            unknown.code = "TASK_SQUASH_TRANSFER_UNKNOWN";
            throw unknown;
          }
        }
        await this.#assertOwned(lease);
        try {
          return await this.#mutation(() => this.taskBoard.commitSquashTransferTransition({
            operationId: operation,
            squashTransfer: applied,
          }), operation);
        } catch (error) {
          const outcome = this.taskBoard.lifecycleOutcome(operation);
          if (outcome?.taskId === survivor.id
              && outcome.result?.evidence?.squashTransfer?.transferHash === preview.transferHash) {
            return {
              task: outcome.result.task,
              sourceTask: outcome.result.sourceTask,
              squashTransfer: outcome.result.evidence.squashTransfer,
            };
          }
          const unknown = new Error(`Task squash transfer durable outcome is unknown: ${error.message}`);
          unknown.code = "TASK_SQUASH_TRANSFER_UNKNOWN";
          throw unknown;
        }
      },
      { guardTaskId: initialSurvivor.id },
    ));
  }

  async squashTransferCutover({
    taskId, sourceTaskId, operationId, expectedTaskRevision, expectedSourceTaskRevision,
    baselineResultCommit, newResultCommit, devAfterTree, expectedTransferHash = null,
    expectedCutoverHash = null, authority = null, projectRoot = null,
    reviewedSourceTree, expectedMainCommit, expectedDevCommit, expectedPreservedTree,
    projectorSha256, artifacts, verifySource,
  } = {}) {
    for (const name of [
      "withTaskLocks", "previewSquashCutoverOwned", "applySquashCutoverOwned", "readSquashCutoverOwned",
    ]) requiredMethod(this.taskGitWorkspaces, name);
    requiredMethod(this.taskBoard, "commitSquashTransferTransition");
    const initialSurvivor = this.#task(taskId);
    const initialSource = this.#task(sourceTaskId);
    const workspace = initialSurvivor.workspaceId
      ? this.workspaceCatalog.workspace(initialSurvivor.workspaceId)
      : null;
    if (!workspace || workspace.settings?.releaseWorkflowEnabled !== true
        || initialSource.workspaceId !== initialSurvivor.workspaceId
        || initialSource.id === initialSurvivor.id) {
      throw new TaskSquashTransferRejectedError("Task squash cutover requires two Tasks in one enabled release Workspace");
    }
    const root = path.resolve(String(projectRoot || this.#projectRoot(initialSurvivor) || ""));
    if (!root || !samePath(root, this.#projectRoot(initialSource))) {
      throw new TaskSquashTransferRejectedError("Task squash cutover repository does not match");
    }
    const operation = String(operationId ?? "").trim();
    if (!operation) throw new TaskSquashTransferRejectedError("Task squash cutover operation id is required");
    return this.releasePreflight.withAwaitTransition(workspace.id, () => this.taskGitWorkspaces.withTaskLocks(
      [initialSource.id, initialSurvivor.id],
      async (lease) => {
        const survivor = this.#task(initialSurvivor.id);
        const source = this.#task(initialSource.id);
        if (survivor.workflowStatus !== "in_progress" || source.workflowStatus !== "testing"
            || survivor.revision !== Number(expectedTaskRevision)
            || source.revision !== Number(expectedSourceTaskRevision)) {
          throw new TaskSquashTransferRejectedError("Task squash cutover revisions or statuses changed");
        }
        const cutoverIdentity = {
          expectedMainCommit, expectedDevCommit, expectedPreservedTree,
          reviewedSourceCommit: newResultCommit, reviewedSourceTree, projectorSha256, artifacts,
        };
        requiredMethod({ verifySource }, "verifySource");
        const inspected = await verifySource();
        const inspectedArtifacts = inspected?.artifacts ?? {};
        if (String(inspected?.headCommit ?? "").trim().toLowerCase() !== String(newResultCommit ?? "").trim().toLowerCase()
            || String(inspected?.headTree ?? "").trim().toLowerCase() !== String(reviewedSourceTree ?? "").trim().toLowerCase()
            || String(inspected?.projectorSha256 ?? "").trim().toLowerCase() !== String(projectorSha256 ?? "").trim().toLowerCase()
            || JSON.stringify(inspectedArtifacts) !== JSON.stringify(artifacts)) {
          throw new TaskSquashTransferRejectedError("Task squash cutover reviewed source or artifact identity changed");
        }
        const preview = await this.taskGitWorkspaces.previewSquashCutoverOwned({
          source, survivor, projectRoot: root, baselineResultCommit, newResultCommit,
          devAfterTree, authority, reviewedSourceRoot: inspected.sourceRoot,
          cutover: cutoverIdentity, lease,
        });
        if (preview.devBeforeCommit !== String(expectedDevCommit ?? "").trim().toLowerCase()) {
          throw new TaskSquashTransferRejectedError("Task squash cutover dev identity changed");
        }
        const cutover = normalizedTaskSquashCutover({
          version: 1, kind: "task-squash-cutover-v1", ...cutoverIdentity,
          squashTransfer: preview,
        });
        if (!expectedTransferHash && !expectedCutoverHash) return {
          confirmationRequired: true,
          transferHash: preview.transferHash,
          cutoverHash: cutover.cutoverHash,
          squashTransfer: preview,
          squashCutover: cutover,
          task: survivor,
          sourceTask: source,
        };
        if (String(expectedTransferHash ?? "").trim().toLowerCase() !== preview.transferHash
            || String(expectedCutoverHash ?? "").trim().toLowerCase() !== cutover.cutoverHash) {
          throw new TaskSquashTransferRejectedError("Task squash cutover confirmation hash changed");
        }
        await this.#assertOwned(lease);
        await this.#mutation(() => this.taskBoard.beginLifecycleTransition({
          id: survivor.id,
          operationId: operation,
          kind: "workflow",
          targetWorkflowStatus: "testing",
          expectedRevision: survivor.revision,
          evidence: { squashTransfer: preview, squashCutover: cutover },
          releaseContext: {
            workspaceId: survivor.workspaceId,
            streamId: survivor.streamId,
            projectRoot: root,
            source: {
              taskId: source.id, revision: source.revision,
              workflowStatus: source.workflowStatus,
              resultCommit: preview.source.resultCommit, projectRoot: root,
            },
          },
        }), operation);
        let applied;
        try {
          applied = await this.taskGitWorkspaces.applySquashCutoverOwned({
            cutover, source, survivor, lease,
          });
        } catch (error) {
          const readback = await this.taskGitWorkspaces.readSquashCutoverOwned(cutover, {
            projectRoot: root, lease,
          });
          if (readback.status === "applied") applied = { cutover, squashTransfer: readback.proof };
          else if (readback.status === "not_staged") {
            await this.#failWhileOwned(lease, operation, error);
            throw error;
          } else {
            const unknown = new Error(`Task squash cutover Git outcome is unknown: ${error.message}`);
            unknown.code = "TASK_SQUASH_TRANSFER_UNKNOWN";
            throw unknown;
          }
        }
        await this.#assertOwned(lease);
        try {
          return await this.#mutation(() => this.taskBoard.commitSquashTransferTransition({
            operationId: operation,
            squashTransfer: applied.squashTransfer,
            squashCutover: cutover,
          }), operation);
        } catch (error) {
          const outcome = this.taskBoard.lifecycleOutcome(operation);
          if (outcome?.taskId === survivor.id
              && outcome.result?.evidence?.squashTransfer?.transferHash === preview.transferHash
              && outcome.result?.evidence?.squashCutover?.cutoverHash === cutover.cutoverHash) {
            return {
              task: outcome.result.task, sourceTask: outcome.result.sourceTask,
              squashTransfer: outcome.result.evidence.squashTransfer,
              squashCutover: outcome.result.evidence.squashCutover,
            };
          }
          const unknown = new Error(`Task squash cutover durable outcome is unknown: ${error.message}`);
          unknown.code = "TASK_SQUASH_TRANSFER_UNKNOWN";
          throw unknown;
        }
      },
      { guardTaskId: initialSurvivor.id },
    ));
  }

  #selectedAbsorptionBinding(task, input, operationId = null) {
    const handoff = selectedAbsorptionHandoff(input);
    if (!handoff) return null;
    const source = this.#task(handoff.declaration.sourceTaskId);
    const receipt = this.workspaceCatalog.mcpOperation?.(handoff.requestId);
    if (receipt?.toolName !== "hub_stream_message_send" || receipt.status !== "succeeded"
        || receipt.result?.delivery?.accepted !== true
        || receipt.result?.target?.streamId !== task.streamId
        || receipt.streamId !== source.streamId || receipt.workspaceId !== task.workspaceId
        || !samePath(this.#projectRoot(source), this.#projectRoot(task))) {
      throw new Error("Selected absorption requires its durable source-executor handoff receipt");
    }
    const binding = normalizedSelectedAbsorption({ requestId: handoff.requestId, text: handoff.text,
      origin: { workspaceId: receipt.workspaceId, streamId: receipt.streamId, provider: receipt.provider,
        sourceThreadId: receipt.threadId, requestId: receipt.requestId },
      contentHash: receipt.interstreamContentHash, createdAtMs: receipt.createdAtMs,
      sourceTaskNumber: source.taskNumber,
      sourceDescriptionSha256: createHash("sha256").update(source.description).digest("hex"),
    });
    requiredMethod(this.taskBoard, "assertSelectedAbsorptionState");
    const authenticated = this.taskBoard.assertSelectedAbsorptionState({ binding,
      survivorTaskId: task.id, operationId, bindPriorResults: true });
    if (authenticated.priorResults?.some(prior => !samePath(prior.projectRoot, this.#projectRoot(task)))) {
      throw new Error("Selected absorption prior result repository changed");
    }
    assertSelectedAbsorptionTasks(authenticated, source, task);
    return authenticated;
  }

  async selectedComposition({
    taskId, operationId, expectedTaskRevision, projectRoot, bundlePath,
    bundleSha256, proofCommit, publishedResolutionInput = null, absorptionHandoff = null,
    expectedPreviewHash = null, authority,
  } = {}) {
    for (const name of ["withTaskLock", "previewSelectedCompositionOwned",
      "applySelectedCompositionOwned", "readSelectedCompositionOwned"]) {
      requiredMethod(this.taskGitWorkspaces, name);
    }
    const initial = this.#task(taskId);
    const workspace = initial.workspaceId ? this.workspaceCatalog.workspace(initial.workspaceId) : null;
    if (workspace?.settings?.releaseWorkflowEnabled !== true || !this.releasePreflight
        || initial.workflowStatus !== "in_progress"
        || initial.revision !== Number(expectedTaskRevision)) {
      throw new Error("Selected composition requires one exact in-progress release Task revision");
    }
    const root = path.resolve(String(projectRoot || this.#projectRoot(initial) || ""));
    if (!root || !samePath(root, this.#projectRoot(initial))) {
      throw new Error("Selected composition Task project root changed");
    }
    const operation = String(operationId ?? "").trim();
    if (!operation) throw new Error("Selected composition operation id is required");
    const absorbedId = selectedAbsorptionHandoff(absorptionHandoff)?.declaration.sourceTaskId;
    if (absorbedId) requiredMethod(this.taskGitWorkspaces, "withTaskLocks");
    const lock = absorbedId
      ? (callback) => this.taskGitWorkspaces.withTaskLocks([initial.id, absorbedId], callback)
      : (callback) => this.taskGitWorkspaces.withTaskLock(initial.id, callback);
    return this.releasePreflight.withAwaitTransition(workspace.id, () => (
      lock(async (lease) => {
        const task = this.#task(initial.id);
        if (task.revision !== Number(expectedTaskRevision)
            || task.workflowStatus !== "in_progress" || task.workspaceId !== workspace.id) {
          throw new Error("Selected composition Task revision or status changed");
        }
        const absorptionInput = this.#selectedAbsorptionBinding(task, absorptionHandoff);
        const preview = await this.taskGitWorkspaces.previewSelectedCompositionOwned({
          taskId: task.id, taskNumber: task.taskNumber, projectRoot: root,
          proofCommit, bundlePath, bundleSha256, publishedResolutionInput, authority,
          expectedTaskRevision, absorptionInput, lease,
        });
        if (!expectedPreviewHash) return {
          confirmationRequired: true, previewHash: preview.previewHash,
          selectedComposition: preview, task,
        };
        if (String(expectedPreviewHash).trim().toLowerCase() !== preview.previewHash) {
          throw new Error("Selected composition confirmation hash changed");
        }
        await this.#assertOwned(lease);
        await this.#mutation(() => this.taskBoard.beginLifecycleTransition({
          id: task.id, operationId: operation, kind: "workflow",
          targetWorkflowStatus: "testing", expectedRevision: task.revision,
          evidence: { selectedCompositionRequired: true, selectedComposition: preview },
          releaseContext: {
            workspaceId: task.workspaceId, streamId: task.streamId, projectRoot: root,
          },
        }), operation);
        const validateAbsorption = absorptionInput ? () => {
          if (JSON.stringify(this.#selectedAbsorptionBinding(this.#task(task.id), absorptionHandoff, operation))
              !== JSON.stringify(absorptionInput)) throw new Error("Selected absorption original handoff changed");
        } : null;
        let applied;
        try {
          applied = await this.taskGitWorkspaces.applySelectedCompositionOwned(preview, {
            operationId: operation, lease, validateAbsorption,
          });
        } catch (error) {
          let state;
          try {
            state = await this.taskGitWorkspaces.readSelectedCompositionOwned(preview, {
              operationId: operation, lease, validateAbsorption,
            });
          } catch (readError) {
            const unknown = new Error(`Selected composition Git readback is unknown: ${readError.message}`);
            unknown.code = "TASK_SELECTED_COMPOSITION_UNKNOWN";
            throw unknown;
          }
          if (state.status === "applied") applied = state;
          else if (["not_admitted", "before_cas"].includes(state.status)
              && error?.processTreeStopped !== false) {
            await this.#failWhileOwned(lease, operation, error);
            throw error;
          } else {
            const unknown = new Error(`Selected composition Git outcome is unknown: ${error.message}`);
            unknown.code = "TASK_SELECTED_COMPOSITION_UNKNOWN";
            throw unknown;
          }
        }
        await this.#assertOwned(lease);
        try {
          const updated = await this.#mutation(async () => {
            const terminal = await this.taskGitWorkspaces.readSelectedCompositionOwned(preview, {
              operationId: operation, lease, validateAbsorption,
            });
            if (terminal.status !== "applied") throw new Error("Selected composition terminal Git readback changed");
            return this.taskBoard.commitWorkflowTransition({
                operationId: operation,
                gitReferences: [{ projectRoot: preview.repositoryRoot,
                  resultCommit: preview.taskCommit, branch: preview.branch }],
                evidence: {
                  outcome: "integrated", resultCommit: preview.taskCommit,
                  devHeadCommit: preview.proofCommit, selectedCompositionRequired: true, selectedComposition: preview,
                  response: {
                    gitWorkspace: { branch: preview.branch, projectRoot: preview.taskRoot,
                      baseCommit: preview.taskBaseCommit, headCommit: preview.taskCommit },
                    gitIntegration: { outcome: "integrated", integrated: true,
                      alreadyIntegrated: false, devBranch: "dev",
                      devHeadCommit: preview.proofCommit, conflicts: [], error: null },
                  },
                },
              });
          }, operation);
          return { task: updated, selectedComposition: preview,
            gitWorkspace: { branch: preview.branch, projectRoot: preview.taskRoot,
              baseCommit: preview.taskBaseCommit, headCommit: preview.taskCommit },
            gitIntegration: { outcome: "integrated", integrated: true,
              alreadyIntegrated: false, devBranch: "dev", devHeadCommit: preview.proofCommit,
              conflicts: [], error: null },
            gitReceipt: applied.receipt };
        } catch (error) {
          const outcome = this.taskBoard.lifecycleOutcome(operation);
          if (outcome?.taskId === task.id
              && outcome.result?.evidence?.selectedComposition?.previewHash === preview.previewHash
              && outcome.result?.task?.workflowStatus === "testing") {
            return { task: outcome.result.task, selectedComposition: preview,
              ...(outcome.result.evidence.response ?? {}), gitReceipt: applied.receipt };
          }
          const unknown = new Error(`Selected composition durable Task outcome is unknown: ${error.message}`);
          unknown.code = "TASK_SELECTED_COMPOSITION_UNKNOWN";
          throw unknown;
        }
      })
    ));
  }

  async #updateWorkflowStatusLocked({
    taskId, status, operationId, binding = {}, projectRoot = null,
    expectedRevision = null, expectedWorkflowStatus = null, operationEvidence = null,
    admissionReceipt = null, manualDelivery = null,
    selectedAbsorptionHandoff: handoffInput = null,
  } = {}, { releaseWorkflow = false, ordinaryTestWorkspaceId = null } = {}) {
    const handoff = selectedAbsorptionHandoff(handoffInput);
    if (handoff && (!releaseWorkflow || status !== "testing" || expectedRevision == null
        || expectedWorkflowStatus !== "in_progress")) throw new Error("Native absorption requires exact Integrate admission");
    const operation = (lease = {}) => {
      const task = this.#workflowTask(taskId);
      if (ordinaryTestWorkspaceId != null && (
        task.workspaceId !== ordinaryTestWorkspaceId
        || this.workspaceCatalog.workspace(task.workspaceId)?.settings?.releaseWorkflowEnabled !== true
        || !ordinaryTestSources.has(task.workflowStatus)
      )) return needsAwaitOwnership;
      const refs = (task.gitReferences ?? []).filter(ref => samePath(ref.projectRoot, projectRoot || this.#projectRoot(task)));
      const prior = handoff && refs.length === 1
        ? this.taskBoard.selectedCompositionForRelease({ taskId, projectRoot: refs[0].projectRoot,
          resultCommit: refs[0].resultCommit })?.selectedComposition : null;
      const history = prior?.kind === "native-task-integration-v1" ? originalNativeAbsorption(prior) : null;
      return this.#updateWorkflowStatusWithLease({
        taskId, status, operationId, binding, projectRoot, expectedRevision, expectedWorkflowStatus,
        admissionReceipt, manualDelivery,
        operationEvidence: handoff || history ? { ...(operationEvidence ?? {}),
          ...(handoff ? { nativeAbsorptionInput: this.#selectedAbsorptionBinding(task, handoffInput, operationId) } : {}),
          ...(history ? { nativeAbsorptionHistory: history } : {}) } : operationEvidence,
      }, { releaseWorkflow, lease, ordinaryTest: ordinaryTestWorkspaceId != null });
    };
    return handoff
      ? this.taskGitWorkspaces.withTaskLocks([taskId, handoff.declaration.sourceTaskId], operation, { guardTaskId: taskId })
      : this.#withLock(taskId, operation, { git: releaseWorkflow || !!manualDelivery });
  }

  async #refuseWorkflowAdmission({ taskId, admissionReceipt, projectRoot, status,
    expectedRevision, expectedWorkflowStatus }, lease) {
    await this.#assertOwned(lease);
    const root = projectRoot || this.#projectRoot(this.#task(taskId));
    const outcome = await this.#mutation(() => this.taskBoard.recordWorkflowAdmissionRefusal({
      taskId, receipt: admissionReceipt, projectRoot: root ? path.resolve(root) : null,
      targetWorkflowStatus: status,
      expectedRevision: expectedRevision == null ? null : Number(expectedRevision),
      expectedWorkflowStatus: expectedWorkflowStatus == null ? null : String(expectedWorkflowStatus).trim(),
    }), admissionReceipt.requestId);
    throw new TaskLifecycleNoEffectError(outcome.result.noEffect);
  }

  async #updateWorkflowStatusWithLease({
    taskId, status, operationId, binding = {}, projectRoot = null,
    expectedRevision = null, expectedWorkflowStatus = null, operationEvidence = null,
    admissionReceipt = null, manualDelivery = null,

    initialNativeTestSource = null, initialNativeTestRecovery = false, nativeAwaitRecovery = null,
    legacyAwaitRecovery = false, legacyWithdrawalRecovery = false,
  } = {}, { releaseWorkflow = false, lease = {}, ordinaryTest = false } = {}) {
      const task = this.#workflowTask(taskId);
      if (task.status === "done") throw Error("Closed Tasks are an archive");
      this.taskBoard.assertTaskWorkOpen?.(taskId);
      const workflowStatus = String(status ?? "").trim();
      const revisionChanged = expectedRevision != null && task.revision !== Number(expectedRevision);
      const statusChanged = expectedWorkflowStatus != null
        && task.workflowStatus !== String(expectedWorkflowStatus).trim();
      if (revisionChanged || statusChanged) {
        // A replay, missing receipt, lost lease or existing admission cannot
        // manufacture a new certificate for an old ambiguous operation.
        if (admissionReceipt?.replayed === false) {
          return this.#refuseWorkflowAdmission({ taskId: task.id, admissionReceipt, projectRoot,
            status: workflowStatus, expectedRevision, expectedWorkflowStatus }, lease);
        }
        throw new Error(revisionChanged ? "Task workflow cutover revision changed" : "Task workflow cutover status changed");
      }
      const snapshotsResult = releaseWorkflow && workflowStatus === "testing";
      const withdrawsResult = releaseWorkflow && ["new", "in_progress", "blocked"].includes(workflowStatus)
        && ["testing", "awaiting_implementation"].includes(task.workflowStatus);
       const defersResult = releaseWorkflow && !legacyWithdrawalRecovery && workflowStatus === "blocked"
         && ["in_progress", "testing", "awaiting_implementation"].includes(task.workflowStatus)
         && task.gitReferences?.length > 0;
      const acceptsExistingResult = releaseWorkflow
        && ["awaiting_implementation", "done"].includes(workflowStatus);
      const workspace = task.workspaceId ? this.workspaceCatalog.workspace(task.workspaceId) : null;
      const affectsAwait = workspace?.settings?.releaseWorkflowEnabled === true
        && (task.workflowStatus === "awaiting_implementation" || workflowStatus === "awaiting_implementation");
      const selectedProjectRoot = releaseWorkflow || affectsAwait ? projectRoot || this.#projectRoot(task) : null;
      if ((affectsAwait || acceptsExistingResult) && !selectedProjectRoot) {
        throw new Error("Task project root is unavailable; exact result was not accepted");
      }
      const readManual = () => this.taskGitWorkspaces.manualDeliveryPreviewOwned({
        task, input: manualDelivery, lease, confirmedRelease: true,
      });
      const manualProof = manualDelivery ? await readManual() : null;
      if (manualProof) {
        if (affectsAwait && !manualProof.manualDelivery.some(delivery => samePath(delivery.repositoryRoot, selectedProjectRoot))) {
          throw new Error("Confirmed manual delivery does not match the Await project root");
        }
        operationEvidence = { ...(operationEvidence ?? {}), manualDelivery: manualProof };
      }
      const nativeAbsorptionInput = operationEvidence?.nativeAbsorptionInput ?? null;
      const nativeAbsorptionHistory = operationEvidence?.nativeAbsorptionHistory ?? null;
      const initialNativeTest = operationEvidence?.initialNativeTest ?? null;
      const validateInitialNativeTest = initialNativeTest ? async ({ record = null } = {}) => {
        if (!record && initialNativeTestRecovery) record = await this.taskGitWorkspaces.pendingNativeIntegrationOwned({
          taskId, operationId, projectRoot: selectedProjectRoot, lease });
        return this.#validateInitialNativeTest(initialNativeTest, initialNativeTestSource,
          { record, lease, recovery: initialNativeTestRecovery });
      } : null;
      await validateInitialNativeTest?.();
      const validateAbsorption = nativeAbsorptionHistory || nativeAbsorptionInput ? () => {
        if (nativeAbsorptionHistory) {
          const original = this.taskBoard.selectedCompositionForRelease({ taskId: task.id,
            projectRoot: nativeAbsorptionHistory.repositoryRoot, resultCommit: nativeAbsorptionHistory.taskCommit });
          if (JSON.stringify(original?.selectedComposition) !== JSON.stringify(nativeAbsorptionHistory)) {
            throw new Error("Native absorption accepted history changed");
          }
        }
        if (nativeAbsorptionInput) {
          const fresh = this.#selectedAbsorptionBinding(this.#task(task.id),
            { requestId: nativeAbsorptionInput.requestId, text: nativeAbsorptionInput.text }, operationId);
          if (JSON.stringify(fresh) !== JSON.stringify(nativeAbsorptionInput)) {
            throw new Error("Native absorption original handoff changed");
          }
        }
      } : null;
      validateAbsorption?.();
      const preparesBlockedTask = releaseWorkflow && task.workflowStatus === "blocked" && workflowStatus !== "blocked";
      if (preparesBlockedTask) {
        await this.taskGitWorkspaces.prepareOwned({
          taskId: task.id, taskNumber: task.taskNumber, projectRoot: selectedProjectRoot, lease,
          ...(ordinaryTest ? { allowIntegratedDependency: true } : {}),
        });
      }
      let acceptedReference = null;
      if (acceptsExistingResult) {
        if (!["testing", "awaiting_implementation"].includes(task.workflowStatus)) {
          throw new Error("Task must enter Test before its exact result can be accepted");
        }
        const references = (task.gitReferences ?? []).filter((reference) => (
          samePath(reference.projectRoot, selectedProjectRoot)
          && /^[a-f0-9]{40}$/u.test(String(reference.resultCommit ?? ""))
        ));
        if (references.length !== 1) {
          throw new Error(
            `Task has no unique Integrate result for ${selectedProjectRoot}; `
            + `recorded roots: ${(task.gitReferences ?? []).map((reference) => reference.projectRoot).join(", ") || "none"}`,
          );
        }
        [acceptedReference] = references;
      }
       if (defersResult) operationEvidence = { ...(operationEvidence ?? {}), deferInDev: true };
       if (releaseWorkflow && workflowStatus === "awaiting_implementation" && !nativeAwaitRecovery && !legacyAwaitRecovery) {
         operationEvidence = { ...(operationEvidence ?? {}), acceptInDev: true };
       }
      await this.#assertOwned(lease);
      try {
        await this.#mutation(() => this.taskBoard.beginLifecycleTransition({
        id: task.id,
        operationId,
        kind: "workflow",
        targetWorkflowStatus: workflowStatus,
        expectedRevision: task.revision,
        evidence: operationEvidence,
        ...(affectsAwait || releaseWorkflow && initialNativeTest ? {
          releaseContext: {
            workspaceId: task.workspaceId,
            streamId: task.streamId,
            projectRoot: selectedProjectRoot,
            ...(operationEvidence?.cutoverSource ? {
              source: {
                taskId: operationEvidence.cutoverSource.taskId,
                revision: operationEvidence.cutoverSource.revision,
                workflowStatus: operationEvidence.cutoverSource.workflowStatus,
                resultCommit: operationEvidence.cutoverSource.resultCommit,
                projectRoot: operationEvidence.cutoverSource.projectRoot,
              },
            } : {}),
          },
        } : {}),
        }), operationId);
      } catch (error) {
        if (error instanceof TaskLifecycleBeginContentionError && admissionReceipt?.replayed === false
            && !preparesBlockedTask) {
          throw new TaskLifecycleBeginRejectedError("SQLite was busy before the Task workflow started", { cause: error });
        }
        if (error instanceof TaskLifecycleBeginRejectedError && admissionReceipt?.replayed === false && !preparesBlockedTask) {
          // Only a rolled-back admission can use this fresh CAS observation.
          // A failed observation cannot replace the original persistence error.
          let current;
          try { current = this.#workflowTask(task.id); } catch { throw error; }
          if ((expectedRevision != null && current.revision !== Number(expectedRevision))
              || (expectedWorkflowStatus != null && current.workflowStatus !== String(expectedWorkflowStatus).trim())) {
            return this.#refuseWorkflowAdmission({ taskId: task.id, admissionReceipt, projectRoot,
              status: workflowStatus, expectedRevision, expectedWorkflowStatus }, lease);
          }
        }
        throw error;
      }
      try {
         const readWorkflowOutcome = () => {
           const outcome = this.taskBoard.lifecycleOutcome(operationId);
           if (outcome?.taskId === task.id && outcome.result?.task?.workflowStatus === workflowStatus
               && outcome.result.task.revision === task.revision + 1) {
             return { status: "committed", result: outcome.result.task };
           }
           return { status: outcome ? "unknown" : "not_committed" };
         };
         if (defersResult) {
           const reference = task.gitReferences.find(item => samePath(item.projectRoot, selectedProjectRoot));
           if (!reference) throw new Error("Defer requires the exact Integrate result in the current repository");
           const { results } = this.taskBoard.taskDevHistory(task.id, reference.projectRoot);
           if (results.at(-1)?.resultCommit !== reference.resultCommit) throw new Error("Defer requires the current Integrate receipt");
           const { workflow, withdrawal } = await this.taskGitWorkspaces.withdrawResultOwned({
             taskId: task.id, taskNumber: task.taskNumber, projectRoot: reference.projectRoot,
             resultCommit: reference.resultCommit, operationId, lease, devResult: { results }, readWorkflowOutcome,
             commitWorkflow: proof => this.#mutation(() => this.taskBoard.commitWorkflowTransition({
               operationId, gitReferences: [], replaceGitReferences: false, ...binding,
               evidence: { ...(operationEvidence ?? {}), outcome: "deferred", resultCommit: reference.resultCommit,
                 devWithdrawal: proof, response: { gitWithdrawal: proof } },
             }), operationId),
           });
           return { task: workflow, gitWithdrawal: withdrawal };
         }
        if (withdrawsResult) {
          const references = task.gitReferences ?? [];
          const reference = references.find((item) => samePath(item.projectRoot, selectedProjectRoot))
            ?? (references.length === 1 ? references[0] : null);
          if (!reference) throw new Error("Task return requires its exact Integrate result");
          await this.#assertOwned(lease);
          const current = await this.#mutation(() => this.taskBoard.commitWorkflowTransition({
            operationId,
            gitReferences: [],
            replaceGitReferences: false,
            ...binding,
            evidence: {
              ...(operationEvidence ?? {}),
              outcome: "returned_for_correction",
              acceptedResult: {
                projectRoot: reference.projectRoot,
                resultCommit: reference.resultCommit,
                taskRevision: task.revision,
              },
              response: {
                acceptedResultPreserved: true,
                ...(affectsAwait ? {
                  releaseCandidate: {
                    status: "preserved",
                    reason: "The prior accepted result remains immutable; a corrected descendant can be accepted into a later generation",
                  },
                } : {}),
              },
            },
          }), operationId);
          return {
            task: current,
            acceptedResultPreserved: true,
            ...(affectsAwait ? {
              releaseCandidate: {
                status: "preserved",
                reason: "The prior accepted result remains immutable; a corrected descendant can be accepted into a later generation",
              },
            } : {}),
          };
        }
        if (!snapshotsResult) {
          if (manualProof && JSON.stringify(await readManual()) !== JSON.stringify(manualProof)) throw Error("Manual delivery changed before Done");
          if (releaseWorkflow && workflowStatus === "awaiting_implementation") {
             if (!nativeAwaitRecovery && !legacyAwaitRecovery) {
               const { results } = this.taskBoard.taskDevHistory(task.id, acceptedReference.projectRoot);
               return await this.taskGitWorkspaces.acceptDevResultOwned({
                 taskId: task.id, projectRoot: acceptedReference.projectRoot, reference: acceptedReference, results, lease,
               }, async (devAcceptance) => {
                 const testedAdvisory = results.at(-1)?.integrationAdvisory;
                 const response = { devAcceptance, ...(testedAdvisory
                   ? { integrationAdvisory: { ...testedAdvisory, operationId, testedOperationId: testedAdvisory.operationId } } : {}) };
                 try {
                   const current = await this.#mutation(() => this.taskBoard.commitWorkflowTransition({
                     operationId, gitReferences: [], replaceGitReferences: false, ...binding,
                     evidence: { ...(operationEvidence ?? {}), outcome: "accepted_existing_result",
                       resultCommit: acceptedReference.resultCommit, devAcceptance, response },
                   }), operationId);
                   return { task: current, ...response };
                 } catch (error) {
                   let outcome;
                   try { outcome = readWorkflowOutcome(); }
                   catch (cause) {
                     throw Object.assign(new Error("Accept requires original outcome readback", { cause }),
                       { code: "AWAIT_ACCEPTANCE_UNKNOWN" });
                   }
                   if (outcome.status === "committed") return { task: outcome.result, ...response };
                   if (outcome.status === "not_committed") throw error;
                   throw Object.assign(new Error("Accept outcome does not match the original", { cause: error }),
                     { code: "AWAIT_ACCEPTANCE_UNKNOWN" });
                 }
               });
             }
            requiredMethod(this.releasePreflight, "prepareAwaitAcceptance");
             nativeAwaitRecovery ??= await this.#failedArchivedAwaitSuccessor({ task, operationId,
               projectRoot: selectedProjectRoot, lease });
            // Guard-based recovery arrives with its repository owner already held.
            const committedDev = !nativeAwaitRecovery && !lease.repositoryLockKeys?.size;
            const prepareAcceptance = (repositoryLease) => this.releasePreflight.prepareAwaitAcceptance({
              workspaceId: task.workspaceId,
              acceptingTask: { id: task.id, revision: task.revision },
              projectRoot: selectedProjectRoot,
              lease: repositoryLease,
              operationId,
              nativeAwaitRecovery,
              committedDev,
              readAcceptedAwaitOutcome: originalId => this.taskBoard.lifecycleOutcome(originalId),
              admitAwaitPromotion: nativeAwaitRecovery?.preparedPromotion ? async () => {
                await this.#assertOwned(repositoryLease);
                const { manifestHash, head, tree } = nativeAwaitRecovery.preparedPromotion;
                return this.#mutation(() => this.taskBoard.admitInterruptedAwaitPromotion({
                  operationId, taskId: task.id, taskRevision: task.revision, workspaceId: task.workspaceId,
                  argumentsHash: nativeAwaitRecovery.argumentsHash, manifestHash, head, tree,
                }), operationId);
              } : null,
              validateAwaitOriginal: nativeAwaitRecovery?.preparedPromotion ? async () => {
                const { receipt } = this.#readPendingNativeAwait(task.id, operationId);
                if (receipt.argumentsHash !== nativeAwaitRecovery.argumentsHash
                    || receipt.taskExecution?.cancellation) throw new Error("Original Accept receipt or cancellation changed");
                await this.taskGitWorkspaces.assertNoProcessTreeGuardOwned(task.id, { lease: repositoryLease });
                await this.#assertOwned(repositoryLease);
              } : null,

              commitPrepared: async (prepared) => {
                if (prepared.task.resultCommit !== acceptedReference.resultCommit) {
                  throw new Error("Task prospective result changed before Accept");
                }
                const advisory = await this.#integrationAdvisory(task, operationId, "PreRelease/Await",
                  (prepared.releaseCandidates ?? []).map(candidate => ({
                    repositoryRoot: candidate.releaseRoot, commit: candidate.preReleaseHead,
                    expectedTree: candidate.tree, baselineCommit: candidate.advisoryBaselineCommit,
                  })), repositoryLease);
                await this.#assertOwned(repositoryLease);
                let current;
                try {
                  current = await this.#mutation(async () => {
                    if (nativeAwaitRecovery || prepared.verifyNativeAwaitAuthority) {
                      if (typeof prepared.verifyNativeAwaitAuthority !== "function") throw new Error("Native Accept terminal authority recheck is unavailable");
                      if (nativeAwaitRecovery?.predecessor) this.#assertFailedAwaitPredecessor(task, nativeAwaitRecovery.predecessor, selectedProjectRoot);
                      await this.taskGitWorkspaces.assertNoProcessTreeGuardOwned(task.id, { lease: repositoryLease });
                      await this.#assertOwned(repositoryLease);
                      await prepared.verifyNativeAwaitAuthority();
                    }
                    return this.taskBoard.commitWorkflowTransition({
                    operationId, gitReferences: [], replaceGitReferences: false, ...binding,
                    evidence: {
                      ...(operationEvidence ?? {}), outcome: "accepted_existing_result",
                      ...(nativeAwaitRecovery ? { nativeAwaitRecovery } : {}),
                      resultCommit: acceptedReference.resultCommit,
                      releaseIntegration: prepared.task,
                      ...(prepared.nativeAwaitProof ? { nativeAwaitProof: prepared.nativeAwaitProof } : {}),
                      response: { ...advisory, releaseCandidate: {
                        status: "prepared", reason: "LiveIntegration includes the accepted result",
                        planRevision: prepared.planRevision,
                      } },
                    },
                    });
                  }, operationId);
                } catch (error) {
                  try {
                    const outcome = this.taskBoard.lifecycleOutcome(operationId);
                    if (outcome?.taskId === task.id
                        && outcome.result?.task?.workflowStatus === "awaiting_implementation"
                        && outcome.result?.task?.revision === task.revision + 1
                        && outcome.result?.evidence?.resultCommit === acceptedReference.resultCommit) {
                      current = outcome.result.task;
                    } else {
                      const transition = this.taskBoard.lifecycleTransition(operationId);
                      if (!outcome && transition?.taskId === task.id && transition.phase === "pending_git") throw error;
                      throw new Error("Accept durable outcome does not match its exact result");
                    }
                  } catch (readError) {
                    if (readError === error) throw error;
                    const unknown = new Error(`Accept outcome is unknown: ${readError.message}`);
                    unknown.code = "AWAIT_ACCEPTANCE_UNKNOWN";
                    throw unknown;
                  }
                }
                try {
                } catch {}
                return {
                  task: current,
                  ...advisory,
                  releaseIntegration: prepared.task,
                  releaseCandidate: {
                    status: "prepared", reason: "LiveIntegration includes the accepted result",
                    planRevision: prepared.planRevision,
                  },
                };
              },
            });
            if (committedDev) return await prepareAcceptance(lease);
            requiredMethod(this.taskGitWorkspaces, "withTaskRepositoryRecoveryLock");
            return await this.taskGitWorkspaces.withTaskRepositoryRecoveryLock(
              task.id, selectedProjectRoot, lease, prepareAcceptance,
            );
          }
          await this.#assertOwned(lease);
          const current = await this.#mutation(() => this.taskBoard.commitWorkflowTransition({
            operationId,
            gitReferences: [],
            replaceGitReferences: false,
            ...binding,
            evidence: {
              ...(operationEvidence ?? {}),
              outcome: manualProof ? "verified_manual_delivery" : acceptsExistingResult ? "accepted_existing_result" : "not_required",
              ...(acceptedReference ? { resultCommit: acceptedReference.resultCommit } : {}),
              ...(affectsAwait ? { response: { releaseCandidate: {
                status: "pending", reason: "Await membership changed; candidate preparation requires readback or retry",
              } } } : {}),
            },
          }), operationId);
          if (!affectsAwait) return current;
          return {
            task: current,
            releaseCandidate: { status: "invalidated", reason: "Await membership changed" },
          };
        }
        if (!selectedProjectRoot || !this.taskGitWorkspaces) {
          throw new Error("Task Git workspace is unavailable; workflow status was not changed");
        }
        const validateOrdinaryTask = ordinaryTest ? () => {
          if (!sameTaskWorkflowState(this.#workflowTask(task.id), task)) throw new Error("Task changed while Integrate was prepared");
        } : null;
        const testInput = {
          operationId,
          taskId: task.id,
          taskNumber: task.taskNumber,
          projectRoot: selectedProjectRoot,
          turnId: null,
          summary: task.title,
          expectedResultReferences: task.workflowStatus === "testing" ? task.gitReferences ?? [] : null,
          checkTaskBase: ordinaryTest && ["in_progress", "blocked"].includes(task.workflowStatus),
          nativeAbsorptionInput, nativeAbsorptionHistory, expectedTaskRevision: task.revision, validateAbsorption,
          initialNativeTest, validateInitialNativeTest, validateOrdinaryTask,
        };
         const integrate = async (lease, merge = () => this.taskGitWorkspaces.snapshotAndMergeOwned({ ...testInput, lease })) => {
          validateOrdinaryTask?.();
          const { snapshot, integration, baseAdvisory } = await merge();
          if (!integration.resultProved || !integration.integrated) {
            if (integration.devRestored === true && integration.conflicts?.length) {
              const failure = new TaskIntegrationConflictError({
                taskId: task.id, operationId, projectRoot: snapshot.projectRoot,
                resultCommit: snapshot.headCommit, devCommit: integration.dev.headCommit,
                conflicts: integration.conflicts, devRestored: true,
                nativeConflictRoot: integration.nativeConflictRoot,
              });
              await this.#assertOwned(lease);
              await this.#mutation(() => this.taskBoard.failLifecycleTransition(operationId, failure), operationId);
              const terminal = this.taskBoard.lifecycleTransition(operationId);
              if (terminal?.phase !== "failed" || terminal.taskId !== task.id || terminal.error !== failure.message.slice(0, 4000)) {
                throw new Error("Task conflict outcome could not be confirmed");
              }
              throw failure;
            }
            throw new Error(integration.error || "Task result was not integrated into dev");
          }
          const advisory = {
            ...await this.#integrationAdvisory(task, operationId, "dev/Test", [{
              repositoryRoot: integration.dev?.projectRoot ?? snapshot.repositoryRoot,
              commit: integration.dev?.headCommit, baselineCommit: integration.advisoryBaselineCommit,
            }], lease),
            ...(baseAdvisory ? { taskBaseAdvisory: baseAdvisory } : {}),
          };
          await this.#assertOwned(lease);
          const gitWorkspaceResult = {
            branch: snapshot.branch,
            projectRoot: snapshot.projectRoot,
            baseCommit: snapshot.baseCommit,
            headCommit: snapshot.headCommit,
          };
          const gitIntegrationResult = {
            outcome: integration.outcome,
            integrated: true,
            alreadyIntegrated: integration.alreadyIntegrated === true,
            devBranch: integration.dev?.branch ?? "dev",
            devHeadCommit: integration.dev?.headCommit ?? null,
            conflicts: [],
            error: null,
          };
          const terminal = (nativeDescriptor = null) => this.#mutation(() => this.taskBoard.commitWorkflowTransition({
            operationId,
            gitReferences: [{
              projectRoot: snapshot.repositoryRoot,
              resultCommit: snapshot.headCommit,
              branch: snapshot.branch,
            }],
            ...binding,
            evidence: {
              ...(operationEvidence ?? {}),
              outcome: integration.outcome,
              resultCommit: snapshot.headCommit,
              devHeadCommit: integration.dev?.headCommit ?? null,
               ...(integration.devBeforeCommit ? { devBeforeCommit: integration.devBeforeCommit } : {}),
               ...(integration.devRestoration ? { devRestoration: integration.devRestoration } : {}),
              ...(nativeDescriptor ? { selectedCompositionRequired: true, selectedComposition: nativeDescriptor } : {}),
              response: {
                ...advisory,
                gitWorkspace: gitWorkspaceResult, gitIntegration: gitIntegrationResult,
                ...(affectsAwait ? { releaseCandidate: {
                  status: "pending", reason: "Accept result changed; candidate preparation requires readback or retry",
                } } : {}),
              },
            },
          }), operationId);
           const current = !integration.devRestoration && this.taskGitWorkspaces.withNativeIntegrationTerminalOwned
            ? await this.taskGitWorkspaces.withNativeIntegrationTerminalOwned(snapshot,
              { operationId, lease, nativeAbsorptionInput, nativeAbsorptionHistory, validateAbsorption,
                initialNativeTest, validateInitialNativeTest }, terminal)
            : await terminal();
          return {
            task: current,
            ...advisory,
            gitWorkspace: gitWorkspaceResult,
            gitIntegration: gitIntegrationResult,
            ...(affectsAwait ? {
              releaseCandidate: { status: "invalidated", reason: "Accept result changed" },
            } : {}),
          };
        };
        // Keep this repository's exact dev ref and checkout stable from the
        // Git effect through its terminal proof and durable Task commit.
         const deferred = (task.workflowStatus === "blocked" || task.workflowStatus === "in_progress")
           && task.gitReferences?.length
           ? this.taskBoard.taskDevHistory(task.id, selectedProjectRoot).deferred : null;
         if (deferred) {
           const { workflow } = await this.taskGitWorkspaces.restoreDeferredResultOwned({
             ...testInput, deferred, lease, readWorkflowOutcome,
             commitWorkflow: async (snapshot, proof, baseAdvisory) => (await integrate(lease, async () => ({ snapshot, baseAdvisory,
               integration: { outcome: "integrated", integrated: true, resultProved: true,
                 dev: { headCommit: proof.afterDevCommit }, devBeforeCommit: proof.beforeDevCommit,
                 advisoryBaselineCommit: proof.beforeDevCommit, devRestoration: proof },
             }))).task,
           });
           const outcome = this.taskBoard.lifecycleOutcome(operationId);
           return { task: workflow, ...outcome.result.evidence.response };
         }
        if (ordinaryTest) return await this.taskGitWorkspaces.withOrdinaryTestRepository({ ...testInput, lease }, integrate);
        if (task.workflowStatus === "awaiting_implementation") {
          // The Workspace and Task owners already admitted the Await membership change.
          return await this.taskGitWorkspaces.withTaskRepositoryRecoveryLock(task.id, selectedProjectRoot, lease, integrate);
        }
        return await integrate(lease);
      } catch (error) {
        if (["TASK_WITHDRAWAL_UNKNOWN", "AWAIT_ACCEPTANCE_UNKNOWN", "AWAIT_PREPARATION_UNKNOWN", "TASK_NATIVE_INTEGRATION_UNKNOWN"].includes(error?.code)) throw error;
         if (error?.code === "TASK_DEV_RESULT_CONFLICT" && error.nativeConflictRoot) {
           const conflict = new TaskDevResultConflictError(error);
           await this.#failWhileOwned(lease, operationId, conflict);
           const terminal = this.taskBoard.lifecycleTransition(operationId);
           if (terminal?.taskId === task.id && terminal.phase === "failed"
               && terminal.error === conflict.message.slice(0, 4000)) throw conflict;
           throw error;
         }
        if (releaseWorkflow && workflowStatus === "testing" && this.taskGitWorkspaces.pendingNativeIntegrationOwned) {
          const native = await this.taskGitWorkspaces.pendingNativeIntegrationOwned({
            taskId: task.id, projectRoot: selectedProjectRoot, operationId, lease,
          });
          if (native?.target) throw Object.assign(new Error(`Native Integrate terminal outcome requires original readback: ${error.message}`),
            { code: "TASK_NATIVE_INTEGRATION_UNKNOWN" });
        }
        if (releaseWorkflow && workflowStatus === "awaiting_implementation") {
          const failure = new TaskAwaitIntegrationError(error);
          await this.#failWhileOwned(lease, operationId, failure);
          const failed = this.taskBoard.lifecycleTransition(operationId);
          if (failed?.taskId === task.id && failed.phase === "failed"
              && failed.error === failure.message.slice(0, 4000)) throw failure;
          throw error;
        }
        if (["TASK_WITHDRAWAL_DEPENDENCY", "TASK_WITHDRAWAL_BUSY"].includes(error?.code)) {
          // The Git owner detects this before writing the withdrawal intent or
          // exchanging dev. Terminalize only our own failed transition.
          const failure = error.code === "TASK_WITHDRAWAL_BUSY"
            ? new TaskWithdrawalBusyError(error)
            : new TaskWithdrawalDependencyError(task.id, error);
          await this.#assertOwned(lease);
          await this.#mutation(() => this.taskBoard.failLifecycleTransition(operationId, failure), operationId);
          const saved = this.taskBoard.lifecycleTransition(operationId);
          if (saved?.taskId !== task.id || saved.phase !== "failed"
              || saved.error !== failure.message.slice(0, 4000)) {
            throw new Error("Task withdrawal refusal could not be confirmed");
          }
          throw failure;
        }
        await this.#failWhileOwned(lease, operationId, error);
        if (error instanceof TaskGitHistoryRejectedError) {
          await this.#assertOwned(lease);
          const failed = this.taskBoard.lifecycleTransition(operationId);
          if (failed?.taskId === task.id && failed.phase === "failed"
              && failed.error === error.message.slice(0, 4000)
              && !this.taskBoard.lifecycleOutcome(operationId)) {
            throw new TaskIntegrationRejectedError(error);
          }
        }
        throw error;
      }
  }

  async pendingNativeWorkflowOwned({ taskId, operationId, projectRoot, lease, allowMetadataRecovery = false } = {}) {
    const transition = this.taskBoard.lifecycleTransition(operationId);
    const task = this.#task(taskId);
    if (transition?.targetWorkflowStatus === "awaiting_implementation"
        && typeof this.releasePreflight?.pendingNativeAwaitRecovery === "function") {
      if (transition.evidence?.acceptInDev === true && transition.taskId === task.id
          && transition.phase === "pending_git" && transition.expectedRevision === task.revision) return true;
      return Boolean(await this.#pendingNativeAwaitRecovery({ taskId, operationId, projectRoot, lease }));
    }
    if (transition?.taskId !== task.id || transition.operationId !== operationId
        || transition.kind !== "workflow" || transition.phase !== "pending_git"
        || transition.targetWorkflowStatus !== "testing"
        || (transition.expectedRevision !== task.revision
          && !(allowMetadataRecovery && nativeTestMetadataDrift(task, transition)))
        || !this.taskGitWorkspaces?.pendingNativeIntegrationOwned) return false;
    if (["blocked", "in_progress"].includes(task.workflowStatus)) {
      const pending = await this.taskGitWorkspaces.pendingWithdrawal?.({ taskId, operationId, projectRoot, includeRecord: true });
      if (pending?.sourceSnapshot) return true;
    }
    return Boolean(await this.taskGitWorkspaces.pendingNativeIntegrationOwned({ taskId, operationId, projectRoot, lease }));
  }

  #readPendingNativeAwait(taskId, operationId) {
    const task = this.#task(taskId), transition = this.taskBoard.lifecycleTransition(operationId);
    const receipt = this.workspaceCatalog.mcpOperation(operationId);
    if (transition?.taskId !== task.id || transition.operationId !== operationId
        || transition.kind !== "workflow" || transition.phase !== "pending_git"
        || transition.targetWorkflowStatus !== "awaiting_implementation"
        || task.workflowStatus !== "testing" || task.revision !== transition.expectedRevision
        || !sameTaskWorkflowState(task, transition.priorTask)
        || receipt?.operationStatus !== "pending" || receipt.receiptState !== "unknown"
        || receipt.toolName !== "hub_task_status_update" || receipt.workspaceId !== task.workspaceId) {
      throw new Error("Original native Accept identity or Task state changed");
    }
    return { task, receipt };
  }

  async finalizeInterruptedAwait({ taskId, operationId, projectRoot, lease }) {
    await this.#assertOwned(lease);
    const task = this.#task(taskId);
    const outcome = this.taskBoard.lifecycleOutcome(operationId);
    const original = outcome?.result?.evidence?.nativeAwaitRecovery;
    const planRevision = outcome?.result?.evidence?.response?.releaseCandidate?.planRevision;
    if (!original?.preparedPromotion || original.operationId !== operationId || original.taskId !== taskId
        || original.workspaceId !== task.workspaceId || outcome.taskId !== taskId
        || task.workflowStatus !== "awaiting_implementation" || task.revision !== outcome.result.task.revision
        || !planRevision) throw new Error("Interrupted Accept committed original changed");
    await this.taskGitWorkspaces.assertNoProcessTreeGuardOwned(taskId, { lease });
    await this.#assertOwned(lease);
    return this.releasePreflight.finalizeInterruptedAwait({ projectRoot, original, planRevision });
  }

  async #pendingNativeAwaitRecovery({ taskId, operationId, projectRoot, lease }) {
    await this.#assertOwned(lease);
    const { task, receipt } = this.#readPendingNativeAwait(taskId, operationId);
    await this.taskGitWorkspaces.assertNoProcessTreeGuardOwned(task.id, { lease });
    const references = task.gitReferences.filter(reference => samePath(reference.projectRoot, projectRoot));
    if (references.length !== 1) throw new Error("Original native Accept requires its unique result");
    const original = await this.#failedArchivedAwaitSuccessor({ task, operationId, projectRoot, lease }) ?? { operationId, taskId: task.id, workspaceId: task.workspaceId,
      argumentsHash: receipt.argumentsHash, taskRevision: task.revision, resultCommit: references[0].resultCommit };
    const proof = await this.releasePreflight.pendingNativeAwaitRecovery({ workspaceId: task.workspaceId,
      acceptingTask: { id: task.id, revision: task.revision }, projectRoot, lease, original });
    return { ...original, originMainCommit: proof.original.originMainCommit,
      ...(proof.preparedPromotion ? { preparedPromotion: proof.preparedPromotion,
        interruptedError: String(receipt.error ?? "").slice(0, 4000) } : {}) };
  }

  #assertFailedAwaitPredecessor(task, original, projectRoot) {
    const receipt = this.workspaceCatalog.mcpOperation(original.operationId);
    const failed = this.taskBoard.lifecycleTransition(original.operationId);
    const references = (task.gitReferences ?? []).filter(ref => samePath(ref.projectRoot, projectRoot));
    const hash = mcpArgumentsHash({ request_id: original.operationId, task_id: task.id,
      status: "awaiting_implementation", expected_task_revision: original.taskRevision,
      expected_workflow_status: "testing" });
    if (original.taskId !== task.id || original.workspaceId !== task.workspaceId || original.taskRevision !== task.revision
        || references.length !== 1 || references[0].resultCommit !== original.resultCommit
        || receipt?.operationStatus !== "failed" || receipt.receiptState !== "failed"
        || receipt.workspaceId !== task.workspaceId || receipt.toolName !== "hub_task_status_update"
        || receipt.argumentsHash !== original.argumentsHash || hash !== original.argumentsHash
        || failed?.phase !== "failed" || failed.kind !== "workflow" || failed.taskId !== task.id
        || failed.targetWorkflowStatus !== "awaiting_implementation" || failed.expectedRevision !== task.revision
        || !sameTaskWorkflowState(this.#task(task.id), failed.priorTask)
        || this.taskBoard.lifecycleOutcome(original.operationId)) {
      throw new Error("Archived Accept predecessor is not an exact terminal failed ordinary operation");
    }
  }

  async #failedArchivedAwaitSuccessor({ task, operationId, projectRoot, lease }) {
    const original = await this.releasePreflight.archivedNativeAwaitOriginal?.({ projectRoot, operationId });
    if (!original || original.operationId === operationId) return null;
    await this.#assertOwned(lease);
    await this.taskGitWorkspaces.assertNoProcessTreeGuardOwned(task.id, { lease });
    this.#assertFailedAwaitPredecessor(task, original, projectRoot);
    const receipt = this.workspaceCatalog.mcpOperation(operationId);
    if (receipt?.operationStatus !== "pending" || receipt.workspaceId !== task.workspaceId
        || receipt.toolName !== "hub_task_status_update") throw new Error("New ordinary Accept receipt is unavailable");
    return { operationId, taskId: task.id, workspaceId: task.workspaceId, taskRevision: task.revision,
      resultCommit: original.resultCommit, argumentsHash: receipt.argumentsHash,
      originMainCommit: original.originMainCommit, predecessor: original };
  }

  withUnknownWorkflowReconciliationLock({ taskId, sourceTaskId = null, projectRoot, operationId } = {}, operation) {
    const task = this.#task(taskId);
    const evidence = this.taskBoard.lifecycleTransition?.(operationId)?.evidence;
    const absorptionInput = evidence?.nativeAbsorptionInput ?? evidence?.selectedComposition?.absorptionInput;
    if (absorptionInput) {
      sourceTaskId = selectedAbsorptionHandoff({ requestId: absorptionInput.requestId,
        text: absorptionInput.text }).declaration.sourceTaskId;
    }
    const workspace = task.workspaceId ? this.workspaceCatalog.workspace(task.workspaceId) : null;
    requiredMethod(this.taskGitWorkspaces, "withTaskRecoveryLock");
    if (sourceTaskId) requiredMethod(this.taskGitWorkspaces, "withTaskRecoveryLocks");
    requiredMethod(this.taskGitWorkspaces, "withTaskRepositoryRecoveryLock");
    const locked = () => (sourceTaskId
        ? this.taskGitWorkspaces.withTaskRecoveryLocks(
          [task.id, sourceTaskId],
          (taskLease) => this.taskGitWorkspaces.withTaskRepositoryRecoveryLock(
            task.id, projectRoot, taskLease, operation,
          ),
          { guardTaskId: task.id },
        )
        : this.taskGitWorkspaces.withTaskRecoveryLock(task.id, (taskLease) => (
        this.taskGitWorkspaces.withTaskRepositoryRecoveryLock(
          task.id, projectRoot, taskLease, operation,
        )
        )));
    if (workspace && typeof this.releasePreflight?.withAwaitTransition === "function") {
      return this.releasePreflight.withAwaitTransition(workspace.id, locked);
    }
    if (workspace?.settings?.releaseWorkflowEnabled === true) throw new Error("Release operation owner is unavailable");
    return locked();
  }

  async refuseUnadmittedAwaitOwned({ taskId, receipt, projectRoot, lease, beforeRecord = () => {} } = {}) {
    await this.#assertOwned(lease);
    requiredMethod(this.taskGitWorkspaces, "assertNoProcessTreeGuardOwned");
    await this.taskGitWorkspaces.assertNoProcessTreeGuardOwned(taskId, { lease });
    await this.#assertOwned(lease);
    beforeRecord();
    return this.#mutation(() => this.taskBoard.recordUnadmittedAwaitRefusal({ taskId, receipt, projectRoot }), receipt.requestId);
  }

  async assertMalformedWorkflowIdleOwned({ taskId, operationId, lease } = {}) {
    await this.#assertOwned(lease);
    if (this.taskBoard.lifecycleTransition(operationId) || this.taskBoard.lifecycleOutcome(operationId)) {
      throw new Error("Malformed workflow original has lifecycle evidence");
    }
    requiredMethod(this.taskGitWorkspaces, "assertNoProcessTreeGuardOwned");
    await this.taskGitWorkspaces.assertNoProcessTreeGuardOwned(taskId, { lease });
    await this.#assertOwned(lease);
  }

  async assertStoppedWorkflowIdleOwned({ taskId, operationId, lease } = {}) {
    await this.#assertOwned(lease);
    const transition = this.taskBoard.lifecycleTransition(operationId);
    if (transition?.taskId !== taskId || transition.kind !== "workflow" || transition.phase !== "failed"
        || this.taskBoard.lifecycleOutcome(operationId)) throw new Error("Stopped workflow lifecycle evidence differs");
    requiredMethod(this.taskGitWorkspaces, "assertNoProcessTreeGuardOwned");
    await this.taskGitWorkspaces.assertNoProcessTreeGuardOwned(taskId, { lease });
    await this.#assertOwned(lease);
  }

  async reconcileUnknownWorkflowStatusOwned({
    taskId, operationId, projectRoot, guardId, proof, lease, finalizeCommittedWithdrawal = false,
    verifyInitialNativeTest = null,
    allowMetadataRecovery = false,
    nativeResolutionReview = null,
  } = {}) {
    await this.#assertOwned(lease);
    const current = this.#task(taskId);
    const transition = this.taskBoard.lifecycleTransition?.(operationId);
    const isOriginalAwaitTest = (task, pending) => !guardId && pending?.operationId === operationId
      && pending.taskId === task.id && pending.kind === "workflow" && pending.phase === "pending_git"
      && pending.targetWorkflowStatus === "testing" && task.workflowStatus === "awaiting_implementation"
      && pending.expectedRevision === task.revision && sameTaskWorkflowState(task, pending.priorTask)
      && Object.keys(pending.evidence ?? {}).length === 0;
    const recoverAdvancedAwaitTest = isOriginalAwaitTest(current, transition);
    if (allowMetadataRecovery || recoverAdvancedAwaitTest) {
      const currentMatches = (task, pending) => allowMetadataRecovery
        ? !guardId && nativeTestMetadataDrift(task, pending) : isOriginalAwaitTest(task, pending);
      if (!currentMatches(current, transition)) throw new Error("Native Integrate terminal recovery state changed");
      const readCommittedSuccessor = devCommit => {
        const outcome = this.taskBoard.committedNativeTestForDev({ workspaceId: current.workspaceId, devCommit });
        const committed = outcome?.result?.task, evidence = outcome?.result?.evidence;
        const receipt = this.workspaceCatalog.mcpOperation(outcome?.operationId);
        const task = committed && this.#task(committed.id);
        const reference = normalizedTaskGitReferences(committed?.gitReferences)
          .find(ref => samePath(ref.projectRoot, projectRoot));
        if (!committed || committed.id === taskId || !task
            || committed.workspaceId !== current.workspaceId || task.workspaceId !== current.workspaceId
            || !["testing", "awaiting_implementation", "done"].includes(task.workflowStatus)
            || JSON.stringify(normalizedTaskGitReferences(task.gitReferences)) !== JSON.stringify(normalizedTaskGitReferences(committed.gitReferences))
            || !reference || reference.resultCommit !== evidence?.resultCommit
            || evidence.devHeadCommit !== devCommit || evidence.response?.gitIntegration?.integrated !== true
            || receipt?.workspaceId !== current.workspaceId || receipt.toolName !== "hub_task_status_update"
            || receipt.operationStatus !== "succeeded" || receipt.receiptState !== "succeeded") {
          throw new Error("Native dev successor canonical Integrate identity changed");
        }
        return { taskId: committed.id, operationId: outcome.operationId, resultCommit: reference.resultCommit };
      };
      const priorResults = recoverAdvancedAwaitTest ? this.taskBoard.taskDevHistory(taskId, projectRoot).results : null;
      const recovered = await this.taskGitWorkspaces.withAppliedNativeTerminalOwned({ taskId, operationId, projectRoot,
        lease, nativeResolutionReview, readCommittedSuccessor, priorResults },
        async (native, verify) => {
          const fresh = this.#task(taskId);
          if (!currentMatches(fresh, this.taskBoard.lifecycleTransition(operationId))) {
            throw new Error("Native Integrate terminal recovery state changed");
          }
          const nativeTerminalRecovery = {
            kind: allowMetadataRecovery ? "native-test-metadata-terminal-v1" : "native-test-advanced-terminal-v1",
            expectedCurrentRevision: fresh.revision, sourceCommit: native.snapshot.headCommit,
            devCommit: native.target, preservedDevCommit: native.preservedDevCommit,
            originalExpectedRevision: transition.expectedRevision };
          const result = await this.#mutation(async () => {
            await verify();
            return this.taskBoard.commitWorkflowTransition({ operationId,
              ...(allowMetadataRecovery ? { metadataRecovery: nativeTerminalRecovery } : {}),
              gitReferences: [{ projectRoot: native.snapshot.repositoryRoot, branch: native.snapshot.branch,
                resultCommit: native.snapshot.headCommit }],
              evidence: { ...(nativeResolutionReview ? { nativeResolutionReview } : {}),
                outcome: "integrated", resultCommit: native.snapshot.headCommit,
                devHeadCommit: native.target, nativeTerminalRecovery,
                ...(recoverAdvancedAwaitTest ? { devBeforeCommit: native.before } : {}),
                response: { gitWorkspace: { branch: native.snapshot.branch, projectRoot: native.snapshot.projectRoot,
                  baseCommit: native.snapshot.baseCommit, headCommit: native.snapshot.headCommit },
                gitIntegration: { outcome: "integrated", integrated: true, alreadyIntegrated: !recoverAdvancedAwaitTest,
                  devBranch: "dev", devHeadCommit: native.target, conflicts: [], error: null },
                ...(recoverAdvancedAwaitTest ? { releaseCandidate: { status: "pending",
                  reason: "Accept result changed; candidate preparation requires readback or retry" } } : {}) } },
            });
          }, operationId);
          return { result: { task: result }, recovery: null };
        });
      if (recovered) return recovered;
    }
    const selectedComposition = transition?.evidence?.selectedComposition ?? null;
    if (transition?.evidence?.selectedCompositionRequired || selectedComposition) {
      selectedCompositionFields({ taskId, resultCommit: selectedComposition?.taskCommit,
        selectedCompositionRequired: true, selectedComposition });
    }
    if (selectedComposition) {
      if (transition.operationId !== operationId || transition.taskId !== current.id
          || transition.kind !== "workflow" || transition.phase !== "pending_git"
          || transition.targetWorkflowStatus !== "testing"
          || transition.expectedRevision !== current.revision
          || current.workflowStatus !== "in_progress"
          || !samePath(projectRoot, selectedComposition.repositoryRoot)) {
        throw new Error("Selected composition original Task lifecycle identity changed");
      }
      const recovery = guardId ? await this.taskGitWorkspaces.recoverProcessTreeGuard(current.id, {
        repositoryRoot: projectRoot, guardId, proof, operationId, lease,
      }) : null;
      if (!guardId) await this.taskGitWorkspaces.assertNoProcessTreeGuardOwned(current.id, { lease });
      const validateAbsorption = selectedComposition.absorptionInput ? () => {
          const expected = selectedComposition.absorptionInput;
          const fresh = this.#selectedAbsorptionBinding(this.#task(current.id),
            { requestId: expected.requestId, text: expected.text }, operationId);
          if (JSON.stringify(fresh) !== JSON.stringify(expected)) throw new Error("Selected absorption original handoff changed");
        } : null;
      const applied = await this.taskGitWorkspaces.applySelectedCompositionOwned(selectedComposition, {
        operationId, lease, validateAbsorption,
      });
      if (applied.status !== "applied") {
        throw new Error("Selected composition original Git CAS cannot be reconciled");
      }
      const updated = await this.#mutation(async () => {
        const terminal = await this.taskGitWorkspaces.readSelectedCompositionOwned(selectedComposition, {
          operationId, lease, validateAbsorption,
        });
        if (terminal.status !== "applied") throw new Error("Selected composition terminal Git readback changed");
        return this.taskBoard.commitWorkflowTransition({
        operationId,
        gitReferences: [{ projectRoot: selectedComposition.repositoryRoot,
          resultCommit: selectedComposition.taskCommit, branch: selectedComposition.branch }],
        evidence: {
          outcome: "integrated", resultCommit: selectedComposition.taskCommit,
          devHeadCommit: selectedComposition.proofCommit,
          selectedCompositionRequired: true, selectedComposition,
          response: {
            gitWorkspace: { branch: selectedComposition.branch,
              projectRoot: selectedComposition.taskRoot,
              baseCommit: selectedComposition.taskBaseCommit,
              headCommit: selectedComposition.taskCommit },
            gitIntegration: { outcome: "integrated", integrated: true,
              alreadyIntegrated: false, devBranch: "dev",
              devHeadCommit: selectedComposition.proofCommit, conflicts: [], error: null },
          },
        },
        });
      }, operationId);
      return { result: { task: updated, selectedComposition,
        gitReceipt: applied.receipt }, recovery };
    }
    const squashTransfer = transition?.evidence?.squashTransfer ?? null;
    if (squashTransfer) {
      const squashCutover = transition?.evidence?.squashCutover ?? null;
      for (const name of squashCutover
        ? ["readSquashCutoverOwned", "applySquashCutoverOwned"]
        : ["readSquashTransferOwned", "applySquashTransferOwned", "materializeSquashTransferOwned"]) {
        requiredMethod(this.taskGitWorkspaces, name);
      }
      requiredMethod(this.taskGitWorkspaces, "assertNoProcessTreeGuardOwned");
      requiredMethod(this.taskBoard, "commitSquashTransferTransition");
      const source = this.#task(squashTransfer.source.taskId);
      if (transition.operationId !== operationId || transition.taskId !== current.id
          || transition.phase !== "pending_git" || transition.targetWorkflowStatus !== "testing"
          || current.revision !== transition.expectedRevision
          || source.revision !== transition.priorSourceTask?.revision
          || current.workflowStatus !== (squashCutover ? "in_progress" : "testing")
          || source.workflowStatus !== "testing") {
        throw new Error("Unknown squash transfer identity or two-Task CAS does not match");
      }
      const recovery = guardId ? await this.taskGitWorkspaces.recoverProcessTreeGuard(current.id, {
        repositoryRoot: projectRoot, guardId, proof, operationId, lease,
      }) : null;
      if (!guardId) {
        await this.taskGitWorkspaces.assertNoProcessTreeGuardOwned(current.id, { lease });
      }
      let readback = squashCutover
        ? await this.taskGitWorkspaces.readSquashCutoverOwned(squashCutover, { projectRoot, lease })
        : await this.taskGitWorkspaces.readSquashTransferOwned(squashTransfer, { projectRoot, lease });
      if (squashCutover && [
        "not_staged", "pending_survivor_index", "materializing_additions",
        "staged_before_ref", "not_applied", "pending_materialization",
      ].includes(readback.status)) {
        const applied = await this.taskGitWorkspaces.applySquashCutoverOwned({
          cutover: squashCutover, source, survivor: current, lease,
        });
        readback = { status: "applied", proof: applied.squashTransfer };
      } else if (!squashCutover && readback.status === "not_applied") {
        const applied = await this.taskGitWorkspaces.applySquashTransferOwned({
          source, survivor: current, projectRoot,
          baselineResultCommit: squashTransfer.baselineResultCommit,
          newResultCommit: squashTransfer.survivor.resultCommit,
          devAfterTree: squashTransfer.devAfterTree, authority: squashTransfer.authority,
          expectedTransferHash: squashTransfer.transferHash, lease,
        });
        readback = { status: "applied", proof: applied };
      } else if (!squashCutover && readback.status === "pending_materialization") {
        await this.taskGitWorkspaces.materializeSquashTransferOwned(readback.proof, { projectRoot, lease });
        readback = await this.taskGitWorkspaces.readSquashTransferOwned(readback.proof, { projectRoot, lease });
      }
      if (readback.status !== "applied") {
        throw new Error("Unknown squash transfer Git effect cannot be reconciled safely");
      }
      const result = await this.#mutation(() => this.taskBoard.commitSquashTransferTransition({
        operationId,
        squashTransfer: readback.proof,
        ...(squashCutover ? { squashCutover } : {}),
      }), operationId);
      return { result, recovery };
    }
    if (finalizeCommittedWithdrawal) {
      const outcome = this.taskBoard.lifecycleOutcome(operationId);
       const evidence = outcome?.result?.evidence;
       const withdrawal = evidence?.devWithdrawal ?? evidence?.devRestoration ?? evidence?.withdrawal;
       if (transition || outcome?.taskId !== current.id
         || (!["withdrawn_result", "deferred"].includes(evidence?.outcome) && !evidence?.devRestoration)
        || outcome.result?.task?.revision !== current.revision
        || outcome.result?.task?.workflowStatus !== current.workflowStatus
         || !["new", "in_progress", "blocked", "testing"].includes(current.workflowStatus)
        || withdrawal?.taskId !== current.id) {
        throw new Error("Committed Task withdrawal identity does not match");
      }
      const pending = await this.taskGitWorkspaces.pendingWithdrawal({ projectRoot, taskId, operationId });
      const recovery = pending && guardId ? await this.taskGitWorkspaces.recoverProcessTreeGuard(current.id, {
        repositoryRoot: projectRoot, guardId, proof, operationId, lease,
      }) : null;
      if (pending) {
        await this.taskGitWorkspaces.withdrawResultOwned({
          taskId, taskNumber: current.taskNumber, projectRoot,
          resultCommit: withdrawal.resultCommit, operationId, lease,
          readWorkflowOutcome: async () => ({ status: "committed", result: current }),
          commitWorkflow: async () => { throw new Error("Committed withdrawal must not replay status mutation"); },
        });
      }
      return { result: { task: current, ...(outcome.result.evidence.response ?? {}) }, recovery };
    }
    if (transition?.targetWorkflowStatus === "testing" && transition.phase === "pending_git"
        && this.taskGitWorkspaces.pendingNativeIntegrationOwned) {
      if (transition.operationId !== operationId || transition.taskId !== current.id
          || transition.kind !== "workflow" || transition.expectedRevision !== current.revision) {
        throw new Error("Native Integrate original lifecycle identity changed");
      }
       const restored = ["blocked", "in_progress"].includes(current.workflowStatus) && await this.taskGitWorkspaces.pendingWithdrawal({
         taskId, projectRoot, operationId, includeRecord: true,
       });
       const native = !restored && await this.taskGitWorkspaces.pendingNativeIntegrationOwned({ taskId, projectRoot, operationId, lease });
       if (!native && !restored?.sourceSnapshot) throw new Error("Integrate recovery has no original Git intent");
      if (guardId) await this.taskGitWorkspaces.recoverProcessTreeGuard(current.id, { repositoryRoot: projectRoot, guardId, proof, operationId, lease });
      else await this.taskGitWorkspaces.assertNoProcessTreeGuardOwned(current.id, { lease });
      return { result: await this.#updateWorkflowStatusWithLease({ taskId, status: "testing", operationId, projectRoot,
        operationEvidence: transition.evidence, initialNativeTestSource: verifyInitialNativeTest,
        initialNativeTestRecovery: true }, { releaseWorkflow: true, lease }), recovery: null };
    }
     const pendingWithdrawal = ["new", "in_progress", "blocked"].includes(transition?.targetWorkflowStatus)
       && ["testing", "awaiting_implementation", "in_progress"].includes(current.workflowStatus);
     const acceptInDev = transition?.targetWorkflowStatus === "awaiting_implementation"
       && transition.evidence?.acceptInDev === true;
    if (
      transition?.operationId !== operationId
      || transition.taskId !== current.id
      || transition.kind !== "workflow"
      || transition.phase !== "pending_git"
      || (!pendingWithdrawal && transition.targetWorkflowStatus !== "awaiting_implementation")
      || transition.expectedRevision !== current.revision
       || (!pendingWithdrawal && current.workflowStatus !== "testing" && !(acceptInDev && current.workflowStatus === "awaiting_implementation"))
    ) {
      throw new Error("Unknown workflow reconciliation identity or Task CAS does not match");
    }
     const nativeAwaitRecovery = !pendingWithdrawal && !acceptInDev && !guardId
      && typeof this.releasePreflight?.pendingNativeAwaitRecovery === "function"
      ? await this.#pendingNativeAwaitRecovery({ taskId, operationId, projectRoot, lease }) : null;
     if (!pendingWithdrawal && !acceptInDev && !guardId && !nativeAwaitRecovery) {
       throw new Error("Pending Accept recovery requires its process-tree guard");
     }
    const recovery = guardId ? await this.taskGitWorkspaces.recoverProcessTreeGuard(current.id, {
      repositoryRoot: projectRoot,
      guardId,
      proof,
      operationId,
      lease,
    }) : null;
    const result = await this.#updateWorkflowStatusWithLease({
      taskId: current.id,
      status: transition.targetWorkflowStatus,
      operationId,
      projectRoot,
      operationEvidence: transition.evidence,
      nativeAwaitRecovery,
       legacyAwaitRecovery: !pendingWithdrawal && !acceptInDev,
       legacyWithdrawalRecovery: pendingWithdrawal && transition.evidence?.deferInDev !== true,
    }, { releaseWorkflow: true, lease });
    return {
      result: result?.releaseCandidate?.status === "invalidated"
        ? { ...result, releaseCandidate: { status: "pending", reason: "Status recovered; candidate preparation requires readback or retry" } }
        : result,
      recovery,
    };
  }

  reconcileUnknownWorkflowStatus(options = {}) {
    return this.withUnknownWorkflowReconciliationLock(options, (lease) => (
      this.reconcileUnknownWorkflowStatusOwned({ ...options, lease })
    ));
  }

  async #cleanupPreview(task, action) {
    const preview = this.taskGitWorkspaces?.cleanupPreview
      ? await this.taskGitWorkspaces.cleanupPreview(task.id, {
        gitReferences: task.gitReferences,
        squashAbsorbedBy: task.squashAbsorbedBy,
        ...(action === "delete" ? { confirmedDelete: { taskNumber: task.taskNumber } } : {}),
      })
      : { taskId: task.id, workspaces: [], gitReferences: task.gitReferences ?? [], dirty: false, unpublished: [], deleting: [] };
    return confirmation(task, action, preview);
  }

  async #completeAbsorbed({ taskId, operationId, confirmCleanup, expectedCleanupToken, absorbedIntoTaskId,
    previewReadback = null }) {
    if (taskId === absorbedIntoTaskId) throw new Error("A Task cannot absorb itself");
    requiredMethod(this.taskGitWorkspaces, "withTaskLocks");
    requiredMethod(this.taskGitWorkspaces, "withAbsorptionEvidenceOwned");
    const initial = this.#task(taskId);
    const workspace = initial.workspaceId ? this.workspaceCatalog.workspace(initial.workspaceId) : null;
    const releaseWorkflow = workspace?.settings?.releaseWorkflowEnabled === true;
    const complete = () => this.taskGitWorkspaces.withTaskLocks([taskId, absorbedIntoTaskId], async (lease) => {
      const task = this.#task(taskId);
      const target = this.#task(absorbedIntoTaskId);
      if (task.workspaceId !== initial.workspaceId
          || (this.workspaceCatalog.workspace(task.workspaceId)?.settings?.releaseWorkflowEnabled === true) !== releaseWorkflow) {
        throw new Error("Workspace changed during combined closure");
      }
      if (!task.workspaceId || task.workspaceId !== target.workspaceId || target.status === "done"
          || !["testing", "awaiting_implementation"].includes(target.workflowStatus)) {
        throw new Error("Surviving Task must be open and tested in the same Workspace");
      }
      if (!["new", "in_progress", "blocked"].includes(task.workflowStatus)) {
        throw new Error("Return the source Task from Test/Await before combining it");
      }
      const targetRef = target.gitReferences?.find(ref => samePath(ref.projectRoot, this.#projectRoot(target)));
      const selected = releaseWorkflow && targetRef ? this.taskBoard.selectedCompositionForRelease({
        taskId: target.id, projectRoot: targetRef.projectRoot, resultCommit: targetRef.resultCommit })?.selectedComposition : null;
      const nativeAbsorption = selected?.kind === "native-task-integration-v1" ? selected : null;
      return this.taskGitWorkspaces.withAbsorptionEvidenceOwned({ source: task, target, lease, nativeAbsorption }, async (gitEvidence, ownedLease) => {
        let composition = null;
        // This gate precedes lifecycle admission. Only this bounded scope can
        // classify composition failure as proof that no source closure began.
        try {
          if (releaseWorkflow) {
            if (!targetRef) throw new Error("Surviving Task has no exact dev result");
            const { results } = this.taskBoard.taskDevHistory(target.id, targetRef.projectRoot);
            composition = await this.taskGitWorkspaces.verifyCombinedDevResultOwned({
              taskId: target.id, projectRoot: targetRef.projectRoot, reference: targetRef, results, lease: ownedLease,
            }, devAcceptance => ({ taskIds: [target.id], devAcceptance }));
          }
          // External editors and Git do not take Hub's leases. Reuse the held
          // repository leases to read both workspaces again after slow validation.
          await this.taskGitWorkspaces.withAbsorptionEvidenceOwned({ source: task, target, lease: ownedLease, nativeAbsorption }, async (fresh) => {
            if (JSON.stringify(fresh) !== JSON.stringify(gitEvidence)) {
              throw new Error("Task Git evidence changed during combined closure validation");
            }
          });
          if (this.#task(target.id).revision !== target.revision || this.#task(task.id).revision !== task.revision) {
            throw new Error("Task changed during combined closure validation");
          }
        } catch (error) {
          throw new TaskAbsorptionCompositionError(error);
        }
        const absorbedInto = { ...gitEvidence, taskRevision: target.revision,
          ...(composition ? { composition } : {}),
        };
        const exactSquash = (gitEvidence.repositories ?? []).length > 0
          && gitEvidence.repositories.every((item) => item.squashTransferHash
            && item.squashTransferHash === task.squashAbsorbedBy?.transferHash);
        const cleanup = exactSquash
          ? await this.taskGitWorkspaces.cleanupPreview(task.id, {
            gitReferences: task.gitReferences,
            squashAbsorbedBy: task.squashAbsorbedBy,
          })
          : { workspaces: [], gitReferences: [], dirty: false, unpublished: [], deleting: [] };
        const preview = confirmation(task, "complete", {
          ...cleanup,
          absorbedInto: { ...absorbedInto, taskRevision: target.revision },
        });
        preview.warning = exactSquash
          ? "Close the squash-absorbed source Task and remove only its exact clean Git artifacts after the survivor is durably published."
          : "Close the source Task as combined. Its branch, worktree and history are preserved; this does not mark it published.";
        if (confirmCleanup !== true) {
          if (!previewReadback) return preview;
          const validate = () => {
            if (this.#task(task.id).revision !== task.revision || this.#task(target.id).revision !== target.revision
                || this.taskBoard.lifecycleTransition(operationId) || this.taskBoard.lifecycleOutcome(operationId)) {
              throw new Error("Combined preview original has lifecycle admission or Task drift");
            }
          };
          await this.#assertOwned(ownedLease);
          validate();
          return previewReadback({ task, preview, validate });
        }
        if (expectedCleanupToken !== preview.cleanupToken) throw new TaskCleanupConfirmationRejectedError(task.id, "complete");
        if (exactSquash && (cleanup.dirty || cleanup.unpublished.length)) {
          throw new Error("Squash-absorbed Task cleanup requires its exact clean source result and published survivor");
        }
        await this.#assertOwned(lease);
        await this.#mutation(() => this.taskBoard.beginLifecycleTransition({
          id: task.id, operationId, kind: "complete", expectedRevision: task.revision,
          evidence: { absorbedInto },
        }), operationId);
        try {
          await this.#assertOwned(lease);
          if (exactSquash) await this.taskGitWorkspaces.cleanupOwned(task.id, {
            allowDirty: false,
            requirePublished: true,
            gitReferences: task.gitReferences,
            squashAbsorbedBy: task.squashAbsorbedBy,
            expectedPreview: cleanup,
            lease: ownedLease,
          });
          await this.#assertOwned(lease);
          return await this.#mutation(() => this.taskBoard.finalizeCleanupTransition(operationId, {
            receiptEvidence: { absorbedInto, ...(exactSquash ? { cleanup } : {}) },
          }), operationId);
        } catch (error) {
          await this.#failWhileOwned(lease, operationId, error);
          throw error;
        }
      });
    });
    return releaseWorkflow
      ? this.releasePreflight.withAwaitTransition(workspace.id, complete, { changesAwait: async () => true })
      : complete();
  }

  async #completePublishedDuplicate({ taskId, operationId, confirmCleanup, expectedCleanupToken, absorbedIntoTaskId }) {
    if (taskId === absorbedIntoTaskId) throw new Error("A Task cannot absorb itself");
    requiredMethod(this.taskGitWorkspaces, "withTaskLocks");
    requiredMethod(this.taskGitWorkspaces, "withPublishedDuplicateEvidenceOwned");
    const completed = this.taskBoard.lifecycleOutcome?.(operationId);
    if (completed?.taskId === taskId && completed.kind === "complete"
        && completed.result?.evidence?.absorbedInto?.mode === "published_duplicate"
        && completed.result.evidence.absorbedInto.taskId === absorbedIntoTaskId) {
      return completed.result.result;
    }
    const initial = this.#task(taskId);
    const workspace = initial.workspaceId ? this.workspaceCatalog.workspace(initial.workspaceId) : null;
    const releaseWorkflow = workspace?.settings?.releaseWorkflowEnabled === true;
    if (releaseWorkflow) requiredMethod(this.releasePreflight, "withAwaitTransition");
    const complete = () => this.taskGitWorkspaces.withTaskLocks([taskId, absorbedIntoTaskId], async (lease) => {
      const task = this.#task(taskId);
      if (task.workspaceId !== initial.workspaceId
          || (this.workspaceCatalog.workspace(task.workspaceId)?.settings?.releaseWorkflowEnabled === true) !== releaseWorkflow) {
        throw new Error("Workspace changed during published duplicate closure");
      }
      const resumed = this.taskBoard.lifecycleTransition?.(operationId);
      if (resumed) {
        const absorbedInto = resumed.evidence?.absorbedInto;
        const cleanup = resumed.evidence?.cleanup;
        const prior = resumed.priorTask;
        if (resumed.taskId !== task.id || resumed.kind !== "complete" || resumed.phase !== "cleanup"
            || absorbedInto?.mode !== "published_duplicate"
            || absorbedInto.taskId !== absorbedIntoTaskId
            || absorbedInto.source?.taskId !== task.id
            || absorbedInto.survivor?.taskId !== absorbedIntoTaskId
            || Number(absorbedInto.sourceTaskRevision) !== Number(task.revision)
            || Number(resumed.expectedRevision) !== Number(task.revision)
            || absorbedInto.cleanupPlan?.strategy !== "preserve_managed_source"
            || !cleanup || cleanup.taskId !== task.id || (cleanup.deleting ?? []).length
            || !prior || prior.workspaceId !== task.workspaceId || prior.status !== task.status
            || prior.workflowStatus !== task.workflowStatus || Number(prior.revision) !== Number(task.revision)) {
          throw new Error("Task lifecycle operation id does not match this published duplicate closure");
        }
        if (confirmCleanup !== true) {
          throw new Error("Published duplicate lifecycle is already admitted; retry the exact confirmed operation");
        }
        const storedPreview = confirmation(task, "complete", { ...cleanup, absorbedInto });
        if (String(expectedCleanupToken ?? "") !== storedPreview.cleanupToken) {
          throw new Error("Published duplicate retry does not match its admitted confirmation");
        }
        try {
          await this.#assertOwned(lease);
          return await this.#mutation(() => this.taskBoard.finalizeCleanupTransition(operationId, {
            receiptEvidence: { absorbedInto, cleanup },
          }), operationId);
        } catch (error) {
          const outcome = this.taskBoard.lifecycleOutcome?.(operationId);
          if (outcome?.taskId === task.id && outcome.kind === "complete"
              && JSON.stringify(outcome.result?.evidence?.absorbedInto) === JSON.stringify(absorbedInto)) {
            return outcome.result.result;
          }
          throw error;
        }
      }
      const target = this.#task(absorbedIntoTaskId);
      if (!task.workspaceId || task.workspaceId !== target.workspaceId
          || target.status !== "done" || target.workflowStatus !== "done") {
        throw new Error("Published duplicate survivor must be Done in the same Workspace");
      }
      if (task.status === "done" || !["new", "in_progress", "blocked"].includes(task.workflowStatus)) {
        throw new Error("Published duplicate source must remain open and outside Test/Await");
      }
      return this.taskGitWorkspaces.withPublishedDuplicateEvidenceOwned({ source: task, target, lease }, async (gitEvidence, ownedLease) => {
        await this.taskGitWorkspaces.withPublishedDuplicateEvidenceOwned({
          source: task, target, lease: ownedLease,
        }, async (fresh) => {
          if (JSON.stringify(fresh) !== JSON.stringify(gitEvidence)) {
            throw new Error("Published duplicate Git evidence changed during validation");
          }
        });
        if (this.#task(target.id).revision !== target.revision || this.#task(task.id).revision !== task.revision) {
          throw new Error("Task changed during published duplicate validation");
        }
        const absorbedInto = {
          ...gitEvidence,
          taskId: target.id,
          taskRevision: target.revision,
          sourceTaskRevision: task.revision,
        };
        const preservation = (gitEvidence.repositories ?? []).map((item) => ({
          kind: "managed_source",
          projectRoot: item.projectRoot,
          branch: item.sourceBranch,
          headCommit: item.sourceHead,
        }));
        const cleanup = {
          taskId: task.id,
          workspaces: [],
          gitReferences: [],
          dirty: false,
          unpublished: [],
          deleting: [],
          preserving: preservation,
        };
        const preview = confirmation(task, "complete", { ...cleanup, absorbedInto });
        preview.warning = "Close the published zero-delta duplicate and preserve its managed branch/worktree; no result commit is attributed to the duplicate.";
        if (confirmCleanup !== true) return preview;
        if (String(expectedCleanupToken ?? "") !== preview.cleanupToken) {
          throw new Error("Published duplicate closure confirmation is stale; read the preview again");
        }
        await this.#assertOwned(lease);
        const begun = await this.#mutation(() => this.taskBoard.beginLifecycleTransition({
          id: task.id,
          operationId,
          kind: "complete",
          expectedRevision: task.revision,
          evidence: { absorbedInto, cleanup },
        }), operationId);
        if (begun?.phase !== "cleanup") throw new Error("Published duplicate lifecycle is not ready for cleanup finalization");
        try {
          await this.#assertOwned(lease);
          return await this.#mutation(() => this.taskBoard.finalizeCleanupTransition(operationId, {
            receiptEvidence: { absorbedInto, cleanup },
          }), operationId);
        } catch (error) {
          const outcome = this.taskBoard.lifecycleOutcome?.(operationId);
          if (outcome?.taskId === task.id && outcome.kind === "complete"
              && JSON.stringify(outcome.result?.evidence?.absorbedInto) === JSON.stringify(absorbedInto)) {
            return outcome.result.result;
          }
          // No Git deletion occurs in this mode. Retain the exact cleanup-phase
          // transition so retry of the same operation can finalize idempotently.
          throw error;
        }
      });
    });
    return releaseWorkflow
      ? this.releasePreflight.withAwaitTransition(workspace.id, complete, { changesAwait: async () => true })
      : complete();
  }

  async #completePublishedReleaseService({ taskId, operationId, confirmCleanup, expectedCleanupToken }) {
    requiredMethod(this.taskGitWorkspaces, "publishedReleaseServiceEvidenceOwned");
    const priorOutcome = this.taskBoard.lifecycleOutcome?.(operationId);
    if (priorOutcome?.taskId === taskId && priorOutcome.kind === "complete"
        && priorOutcome.result?.evidence?.releaseService?.mode === "published_release_service") {
      return priorOutcome.result.result;
    }
    return this.#withLock(taskId, async (lease) => {
      const task = this.#task(taskId);
      if (task.status === "done" || !["new", "in_progress", "blocked"].includes(task.workflowStatus)) {
        throw new Error("Published release service Task must remain open outside Test/Await");
      }
      const checklist = task.checklist ?? [];
      const taskIds = checklist.map((item) => {
        if (!item.completed) throw new Error("Published release service checklist is incomplete");
        const links = [...String(item.text ?? "").matchAll(/agent-hub:\/\/task\/([0-9a-f-]{36})/gu)];
        const linked = String(item.linkedTaskId ?? links[0]?.[1] ?? "").trim();
        if (!linked || links.length > 1 || (links.length && links[0][1] !== linked)) {
          throw new Error("Published release service checklist has no unique Task identity");
        }
        return linked;
      });
      if (!taskIds.length || new Set(taskIds).size !== taskIds.length) {
        throw new Error("Published release service checklist must select distinct Tasks");
      }
      const selectedTasks = taskIds.map((id, index) => {
        const selected = this.#task(id);
        if (selected.workspaceId !== task.workspaceId || selected.status !== "done"
            || selected.workflowStatus !== "done") {
          throw new Error("Published release service checklist contains an unfinished Task");
        }
        const reference = checklist[index].releaseReference;
        if (reference && JSON.stringify(normalizedTaskGitReferences(selected.gitReferences))
            !== JSON.stringify(normalizedTaskGitReferences(reference.gitReferences))) {
          throw new Error("Published release service reference result changed");
        }
        return selected;
      });
      const releaseService = await this.taskGitWorkspaces.publishedReleaseServiceEvidenceOwned({
        source: task, selectedTasks, lease,
      });
      const cleanup = { taskId: task.id, workspaces: [], gitReferences: [], dirty: false,
        unpublished: [], deleting: [], preserving: releaseService.preserving, releaseService };
      const preview = confirmation(task, "complete", cleanup);
      preview.warning = "Close only the verified published release service Task; preserve all existing source and history.";
      if (confirmCleanup !== true) return preview;
      if (String(expectedCleanupToken ?? "") !== preview.cleanupToken) {
        throw new Error("Published release service confirmation is stale");
      }
      const resumed = this.taskBoard.lifecycleTransition?.(operationId);
      if (resumed) {
        if (resumed.taskId !== task.id || resumed.kind !== "complete" || resumed.phase !== "cleanup"
            || Number(resumed.expectedRevision) !== Number(task.revision)
            || JSON.stringify(resumed.evidence?.releaseService) !== JSON.stringify(releaseService)
            || JSON.stringify(resumed.evidence?.cleanup) !== JSON.stringify(cleanup)) {
          throw new Error("Task lifecycle operation id does not match this release service closure");
        }
      } else {
        await this.#assertOwned(lease);
        const begun = await this.#mutation(() => this.taskBoard.beginLifecycleTransition({
          id: task.id, operationId, kind: "complete", expectedRevision: task.revision,
          evidence: { releaseService, cleanup },
        }), operationId);
        if (begun?.phase !== "cleanup") throw new Error("Published release service lifecycle is not ready for finalization");
      }
      await this.#assertOwned(lease);
      return this.#mutation(() => this.taskBoard.finalizeCleanupTransition(operationId, {
        receiptEvidence: { releaseService, cleanup },
      }), operationId);
    });
  }

  async #completeAbandonedReleaseService({ taskId, operationId, confirmCleanup, expectedCleanupToken, abandonedRelease, originalArguments, assertReleaseInactive }) {
    requiredMethod(this.taskGitWorkspaces, "abandonedReleaseServiceEvidenceOwned");
    requiredMethod(this.releasePreflight, "withAwaitTransition");
    const outcome = this.taskBoard.lifecycleOutcome?.(operationId);
    if (outcome?.taskId === taskId && outcome.kind === "complete"
        && outcome.result?.evidence?.releaseService?.mode === "abandoned_release_service"
        && JSON.stringify(outcome.result.evidence.originalArguments) === JSON.stringify(originalArguments)) return outcome.result.result;
    const workspaceId = this.#task(taskId).workspaceId;
    // Same resource/order as release continuation and composition. This path only
    // archives the service card; it neither schedules nor mutates the release.
    return this.releasePreflight.withAwaitTransition(workspaceId, () => this.#withLock(taskId, async lease => {
      const task = this.#task(taskId), resumed = this.taskBoard.lifecycleTransition?.(operationId), prior = resumed?.evidence;
      if (task.status === "done" || !["new", "in_progress", "blocked"].includes(task.workflowStatus)) throw new Error("Abandoned release service must remain open outside Test/Await");
      if (typeof assertReleaseInactive !== "function") throw new Error("Release execution owner is required");
      const read = async () => {
        const proof = await this.taskGitWorkspaces.abandonedReleaseServiceEvidenceOwned({ source: task, input: abandonedRelease, lease });
        assertReleaseInactive(abandonedRelease.operationId);
        return proof;
      };
      const releaseService = await read();
      const cleanup = { taskId, workspaces: [], gitReferences: [], dirty: false, unpublished: [], deleting: [],
        preserving: releaseService.preserving, releaseService };
      const preview = confirmation(task, "complete", cleanup);
      preview.warning = "Archive this abandoned release service card only. FAILED and unknown effects remain unchanged; no publication or source deletion.";
      if (confirmCleanup !== true) {
        if (resumed) throw new Error("Closure already admitted; reconcile the original confirmed operation");
        return preview;
      }
      if (expectedCleanupToken !== preview.cleanupToken) throw new Error("Abandoned release confirmation is stale");
      if (resumed && (resumed.taskId !== taskId || resumed.kind !== "complete" || resumed.phase !== "cleanup"
          || resumed.expectedRevision !== task.revision || JSON.stringify(prior?.releaseService) !== JSON.stringify(releaseService)
          || JSON.stringify(prior?.originalArguments) !== JSON.stringify(originalArguments))) throw new Error("Original abandoned release closure differs");
      const evidence = prior ?? { releaseService, cleanup, originalArguments };
      await this.#assertOwned(lease);
      if (!resumed) await this.#mutation(() => this.taskBoard.beginLifecycleTransition({ id: taskId, operationId,
        kind: "complete", expectedRevision: task.revision, evidence }), operationId);
      if (JSON.stringify(await read()) !== JSON.stringify(releaseService)) throw new Error("Abandoned release changed before archive");
      await this.#assertOwned(lease);
      return this.#mutation(() => this.taskBoard.finalizeCleanupTransition(operationId, { receiptEvidence: evidence }), operationId);
    }));
  }

  async #completePublishedDelivery({ taskId, operationId, confirmCleanup, expectedCleanupToken, publishedDelivery, originalArguments, operational = false, completedOperationRequestId = null }) {
    requiredMethod(this.taskGitWorkspaces, "publishedDeliveryPreviewOwned");
    const outcome = this.taskBoard.lifecycleOutcome?.(operationId);
    if (outcome?.taskId === taskId && outcome.kind === "complete" && outcome.result?.evidence?.publishedDelivery) return outcome.result.result;
    return this.#withLock(taskId, async lease => {
      const task = this.#task(taskId), resumed = this.taskBoard.lifecycleTransition?.(operationId);
      if ((!operational && task.status === "done")
          || !["new", "in_progress", "blocked", ...(operational ? ["done"] : [])].includes(task.workflowStatus)) throw Error("Published cleanup requires a completed operational card or open source outside Test/Await");
      const prior = resumed?.evidence;
      if (resumed && (resumed.taskId !== taskId || resumed.kind !== "complete" || resumed.phase !== "cleanup"
          || resumed.expectedRevision !== task.revision || !prior?.publishedDelivery
          || JSON.stringify(prior.originalArguments) !== JSON.stringify(originalArguments))) throw Error("Original direct cleanup admission differs");
      let operationalAuthority = null;
      if (completedOperationRequestId) {
        const completed = this.taskBoard.lifecycleOutcome(completedOperationRequestId);
        const proof = completed?.result?.evidence?.releaseService;
        if (!operational || task.status !== "done" || completed?.taskId !== taskId || completed.kind !== "complete"
            || completed.result?.result?.status !== "done" || proof?.mode !== "published_release_service"
            || proof.source?.taskId !== taskId || proof.preserving?.length !== 1) throw Error("Historical service cleanup requires its canonical closed outcome");
        operationalAuthority = { completedOperation: { operationId: completedOperationRequestId,
          sha256: createHash("sha256").update(JSON.stringify(completed)).digest("hex") },
          requiredHead: proof.preserving[0].headCommit, publication: { root: proof.preserving[0].projectRoot,
            revision: proof.publishedRevision, generation: proof.publicationGeneration } };
      }
      const cleanup = await this.taskGitWorkspaces.publishedDeliveryPreviewOwned({ task, input: publishedDelivery, lease,
        admitted: prior?.publishedDelivery ?? null, operational, operationalAuthority });
      const preview = confirmation(task, "complete", cleanup);
      preview.warning = "Close this exact historically published Task and remove only the listed clean managed artifacts; publication history and workflow are preserved.";
      if (confirmCleanup !== true) {
        if (resumed) throw Error("Cleanup already admitted; reconcile the original confirmed operation");
        return preview;
      }
      const token = prior?.confirmationToken ?? preview.cleanupToken;
      if (expectedCleanupToken !== token) throw Error("Direct publication cleanup confirmation is stale");
      if (prior) {
        const before = prior.cleanup;
        const pin = r => JSON.stringify({ ...r, branchHeadCommit: null });
        if (!before || JSON.stringify(before.publishedDelivery) !== JSON.stringify(cleanup.publishedDelivery)
            || cleanup.workspaces.some(w => !before.workspaces.some(p => JSON.stringify(w) === JSON.stringify(p)))
            || cleanup.deleting.some(d => !before.deleting.some(p => JSON.stringify(d) === JSON.stringify(p)))
            || [...cleanup.gitReferences, ...(cleanup.publishedCleanupReferences ?? [])].some(r =>
              ![...before.gitReferences, ...(before.publishedCleanupReferences ?? [])].some(p => pin(r) === pin(p)))) {
          throw Error("Remaining cleanup artifacts differ from the admitted original");
        }
      }
      if (cleanup.dirty || cleanup.unpublished.length || cleanup.retainedIgnored.length) throw Error("Direct published source has unpublished or local data");
      await this.#assertOwned(lease);
      const evidence = prior ?? { publishedDelivery: cleanup.publishedDelivery, cleanup,
        confirmationToken: token, originalArguments };
      if (!resumed) await this.#mutation(() => this.taskBoard.beginLifecycleTransition({
        id: taskId, operationId, kind: "complete", expectedRevision: task.revision, evidence,
      }), operationId);
      // The original durable cleanup intent survives partial Git deletion or a
      // lost reply. No failure path manufactures a new publication or Integrate ref.
      await this.taskGitWorkspaces.cleanupOwned(taskId, { lease, allowDirty: false, requirePublished: true,
        gitReferences: task.gitReferences, expectedPreview: cleanup, publishedDelivery: cleanup.publishedDelivery });
      await this.#assertOwned(lease);
      return this.#mutation(() => this.taskBoard.finalizeCleanupTransition(operationId, {
        receiptEvidence: evidence, preserveCompletedTask: operational && task.status === "done",
      }), operationId);
    });
  }

  async recoverCleanupConfirmation({ taskId, operationId, action, preview = false, absorbedIntoTaskId = null, readback }) {
    if (absorbedIntoTaskId) {
      if (!preview || action !== "complete") throw new Error("Combined recovery supports only the exact read-only preview");
      // Acquire Workspace and both Task/repository leases once, in the normal
      // combined-closure order; never nest that owner inside a source-only lock.
      return this.#completeAbsorbed({ taskId, operationId, absorbedIntoTaskId,
        confirmCleanup: false, previewReadback: readback });
    }
    return this.#withLock(taskId, async lease => {
      const task = this.#task(taskId);
      const validate = () => {
        if (this.#task(taskId).revision !== task.revision || this.taskBoard.lifecycleTransition(operationId)
            || this.taskBoard.lifecycleOutcome(operationId)) throw new Error("Cleanup validation original has lifecycle admission or Task drift");
      };
      validate();
      const current = preview ? await this.#cleanupPreview(task, action) : null;
      await this.#assertOwned(lease);
      validate();
      return readback({ task, preview: current, validate });
    });
  }

  async #completeManualDelivery({ taskId, operationId, confirmCleanup, expectedCleanupToken, manualDelivery, originalArguments, retainedRepositories, completedOperationRequestId }) {
    requiredMethod(this.taskGitWorkspaces, "manualDeliveryCleanupPreviewOwned");
    const outcome = this.taskBoard.lifecycleOutcome?.(operationId);
    if (outcome?.taskId === taskId && outcome.kind === "complete" && outcome.result?.evidence?.manualDelivery) return outcome.result.result;
    return this.#withLock(taskId, async lease => {
      const task = this.#task(taskId);
      if (task.workflowStatus !== "done" && task.status !== "done") throw Error("Manual delivery completion requires workflow Done or an already closed archive");
      const resumed = this.taskBoard.lifecycleTransition?.(operationId), prior = resumed?.evidence;
      if (resumed && (resumed.taskId !== taskId || resumed.kind !== "complete" || resumed.phase !== "cleanup"
          || resumed.expectedRevision !== task.revision
          || JSON.stringify(prior?.originalArguments) !== JSON.stringify(originalArguments))) throw Error("Manual completion original changed");
      let acceptedSource = null;
      if (completedOperationRequestId) {
        const completed = this.taskBoard.lifecycleOutcome(completedOperationRequestId);
        acceptedSource = completed?.result?.evidence?.manualDelivery;
        if (task.status !== "done" || completed?.taskId !== taskId || completed.kind !== "complete"
            || acceptedSource?.taskId !== taskId || completed.result?.result?.status !== "done") {
          throw Error("Historical manual cleanup requires its exact canonical completed outcome");
        }
      }
      // A previously admitted preserve-only original keeps its original meaning.
      // New cleanup is never retrofitted to that old confirmation.
      const legacy = Boolean(prior && !prior.cleanup?.manualCleanup);
      const operationProofs = confirmCleanup ? new Map() : null;
      const read = () => legacy
        ? this.taskGitWorkspaces.manualDeliveryPreviewOwned({ task, input: manualDelivery, lease, retainedRepositories, operationProofs })
        : this.taskGitWorkspaces.manualDeliveryCleanupPreviewOwned({ task, input: manualDelivery, lease, retainedRepositories,
          admitted: prior?.cleanup?.manualCleanup ?? null, acceptedSource, operationProofs });
      const cleanup = await read(), retained = cleanup.manualCleanup?.source ?? cleanup;
      const preview = confirmation(task, "complete", cleanup);
      preview.warning = legacy
        ? "Finish the original preserve-only confirmation; its branches, worktrees and local data remain preserved."
        : "Remove only the listed verified published clean Task branches/worktrees, then close the card. Local data or later work blocks cleanup; history remains.";
      if (!confirmCleanup) return preview;
      if (expectedCleanupToken !== (prior?.confirmationToken ?? preview.cleanupToken)) throw new TaskCleanupConfirmationRejectedError(taskId, "complete");
      if (originalArguments?.task_id !== taskId || originalArguments.request_id !== operationId
          || originalArguments.completion_mode !== "manual_delivery" || !taskCleanupIsConfirmed(originalArguments)) {
        throw Error("Manual completion requires its exact original business arguments");
      }
      if (legacy && JSON.stringify(prior.manualDelivery) !== JSON.stringify(retained)) throw Error("Manual completion original changed");
      if (prior?.cleanup) {
        const before = prior.cleanup, pin = r => JSON.stringify({ ...r, branchHeadCommit: null });
        if (cleanup.workspaces.some(w => !before.workspaces.some(p => JSON.stringify(w) === JSON.stringify(p)))
            || cleanup.deleting.some(d => !before.deleting.some(p => JSON.stringify(d) === JSON.stringify(p)))
            || [...cleanup.gitReferences, ...(cleanup.publishedCleanupReferences ?? [])].some(r =>
              ![...before.gitReferences, ...(before.publishedCleanupReferences ?? [])].some(p => pin(r) === pin(p)))) {
          throw Error("Remaining manual cleanup artifacts differ from the admitted original");
        }
      }
      if (!legacy && (cleanup.dirty || cleanup.unpublished.length || cleanup.retainedIgnored.length)) {
        throw Error("Manual cleanup blocked: unpublished or local data requires preservation by its artifact owner");
      }
      if (JSON.stringify(await read()) !== JSON.stringify(cleanup)) throw Error("Manual delivery or retained artifacts changed before closure");
      await this.#assertOwned(lease);
      const evidence = prior ?? { manualDelivery: retained, cleanup, confirmationToken: preview.cleanupToken, originalArguments };
      if (!resumed) await this.#mutation(() => this.taskBoard.beginLifecycleTransition({
        id: taskId, operationId, kind: "complete", expectedRevision: task.revision, evidence,
      }), operationId);
      // Preserve the admitted cleanup phase on partial Git or SQL failure.
      // Existing addressed reconciliation continues only this original intent.
      if (!legacy) await this.taskGitWorkspaces.cleanupOwned(taskId, { lease, allowDirty: false, requirePublished: true,
        gitReferences: task.gitReferences, expectedPreview: cleanup, manualCleanup: cleanup.manualCleanup });
      await this.#assertOwned(lease);
      return this.#mutation(() => this.taskBoard.finalizeCleanupTransition(operationId, {
        receiptEvidence: evidence, preserveCompletedTask: task.status === "done",
      }), operationId);
    });
  }

  async #archiveTask({ taskId, operationId, confirmCleanup, expectedCleanupToken, retainArtifacts,
    inventoryRetainedArtifacts, originalArguments }) {
    const outcome = this.taskBoard.lifecycleOutcome?.(operationId);
    if (outcome?.taskId === taskId && outcome.kind === "complete" && outcome.result?.evidence?.archive
        && JSON.stringify(outcome.result.evidence.originalArguments) === JSON.stringify(originalArguments)) {
      return outcome.result.result.confirmationRequired || outcome.result.evidence.retainedWithoutCleanup ? outcome.result.result
        : { ...outcome.result.result, archive: { remainingArtifacts: outcome.result.evidence.remainingArtifacts }, cleanupToken: expectedCleanupToken };
    }
    if (retainArtifacts && !inventoryRetainedArtifacts && !this.taskBoard.lifecycleTransition?.(operationId)) {
      const task = this.#task(taskId);
      const plan = confirmation(task, "complete", {
        archive: true, retainArtifacts: true, retainedWithoutCleanup: true, remainingArtifacts: [],
      });
      if (!confirmCleanup) return plan;
      if (expectedCleanupToken === plan.cleanupToken) {
        return this.#mutation(() => this.taskBoard.commitRetainedArchive({
          id: task.id, operationId, expectedRevision: task.revision, originalArguments,
          cleanupToken: plan.cleanupToken,
        }), operationId);
      }
    }
    if (String(expectedCleanupToken ?? "").startsWith(RETAINED_ARCHIVE_TOKEN_PREFIX)) {
      throw new TaskCleanupConfirmationRejectedError(taskId, "complete");
    }
    return this.#withLock(taskId, async lease => {
      const task = this.#task(taskId);
      const transition = this.taskBoard.lifecycleTransition?.(operationId);
      const admitted = transition?.evidence;
      if (transition && (transition.taskId !== taskId || transition.kind !== "complete" || transition.phase !== "cleanup"
          || transition.expectedRevision !== task.revision || admitted?.archive !== true
          || JSON.stringify(admitted.originalArguments) !== JSON.stringify(originalArguments))) {
        throw new Error("Original Task archive authority changed");
      }
      const read = async (retain) => {
        const plan = await this.taskGitWorkspaces.archiveCleanupPreview(task, {
          retainArtifacts: retain, registeredProjectRoot: this.#projectRoot(task),
        });
        return { ...plan, confirmation: confirmation(task, "complete", {
          ...(plan.cleanup ?? {}), archive: true, retainArtifacts: retain,
          remainingArtifacts: plan.remainingArtifacts,
        }) };
      };
      // Once cleanup was admitted, an interrupted owner may only observe it.
      // A new explicit confirmation is needed before closing with leftovers.
      const plan = await read(retainArtifacts || Boolean(transition));
      if (!confirmCleanup) {
        if (Buffer.byteLength(JSON.stringify(plan.confirmation.preview)) > 48 * 1024) {
          await this.#assertOwned(lease);
          await this.#mutation(() => this.taskBoard.recordArchivePreview(task.id, operationId, plan.confirmation,
            { archive: true, originalArguments }), operationId);
        }
        return plan.confirmation;
      }
      if (!transition && expectedCleanupToken !== plan.confirmation.cleanupToken) {
        throw new TaskCleanupConfirmationRejectedError(task.id, "complete");
      }
      const evidence = admitted ?? { archive: true, originalArguments, cleanup: plan.cleanup,
        remainingArtifacts: plan.remainingArtifacts };
      if (!transition) {
        await this.#assertOwned(lease);
        await this.#mutation(() => this.taskBoard.beginLifecycleTransition({
          id: task.id, operationId, kind: "complete", expectedRevision: task.revision, evidence,
        }), operationId);
      }
      let current = plan;
      if (plan.cleanup) {
        try {
          await this.taskGitWorkspaces.cleanupOwned(task.id, { lease, allowDirty: false, requirePublished: true,
            gitReferences: task.gitReferences, squashAbsorbedBy: task.squashAbsorbedBy,
            archiveTaskNumber: task.taskNumber ?? "", expectedPreview: plan.cleanup });
        } catch {
          await this.#assertOwned(lease);
        }
        current = await read(true);
      }
      await this.#assertOwned(lease);
      const remainingArtifacts = current.remainingArtifacts;
      const approved = !remainingArtifacts.length || (!plan.cleanup && (!transition
        || JSON.stringify(remainingArtifacts) === JSON.stringify(evidence.remainingArtifacts)));
      const result = await this.#mutation(() => this.taskBoard.finalizeCleanupTransition(operationId, {
        preserveCompletedTask: task.status === "done",
        archiveConfirmation: approved ? null : current.confirmation,
        receiptEvidence: { ...evidence, remainingArtifacts },
      }), operationId);
      return approved ? { ...result, archive: { remainingArtifacts }, cleanupToken: expectedCleanupToken } : result;
    });
  }

  async #closeTask({ taskId, operationId, originalArguments }) {
    return this.#withLock(taskId, async lease => {
      const outcome = this.taskBoard.lifecycleOutcome?.(operationId);
      if (outcome?.taskId === taskId && outcome.kind === "complete" && outcome.result.evidence?.directClose) {
        return outcome.result.result;
      }
      const task = this.#task(taskId);
      const transition = this.taskBoard.lifecycleTransition?.(operationId);
      let evidence = transition?.evidence;
      if (transition) {
        if (transition.taskId !== task.id || transition.kind !== "complete" || transition.phase !== "cleanup"
            || transition.expectedRevision !== task.revision || evidence?.directClose !== true
            || !Array.isArray(evidence.targets?.repositories)
            || JSON.stringify(evidence.originalArguments) !== JSON.stringify(originalArguments)) {
          throw Error("Original Task close intent changed");
        }
      } else {
        const targets = await this.taskGitWorkspaces.planCloseArtifactsOwned(task, {
          registeredProjectRoot: this.#projectRoot(task), lease,
        });
        const releaseCopies = await this.releasePreflight?.planCloseReleaseCopies?.(task, { targets, lease });
        if (releaseCopies) targets.releaseCopies = releaseCopies;
        evidence = { directClose: true, originalArguments, targets };
        await this.#assertOwned(lease);
        await this.#mutation(() => this.taskBoard.beginLifecycleTransition({
          id: task.id, operationId, kind: "complete", expectedRevision: task.revision, evidence,
        }), operationId);
      }
      const releaseCopies = await this.releasePreflight?.removeCloseReleaseCopies?.(task, { targets: evidence.targets, lease });
      const removed = await this.taskGitWorkspaces.removeClosedTaskArtifactsOwned(task, {
        targets: evidence.targets, lease,
      });
      await this.#assertOwned(lease);
      return this.#mutation(() => this.taskBoard.finalizeCleanupTransition(operationId, {
        preserveCompletedTask: true, receiptEvidence: { ...evidence, removed,
          ...(releaseCopies?.length ? { releaseCopies } : {}) },
      }), operationId);
    });
  }

  async complete({
    taskId, operationId, confirmCleanup = false, expectedCleanupToken = null, retainArtifacts = false,
    inventoryRetainedArtifacts = false,
    absorbedIntoTaskId = null, absorptionMode = null, completionMode = null, publishedDelivery = null, manualDelivery = null, retainedRepositories = [], originalArguments = null, completedOperationRequestId = null,
    abandonedRelease = null, assertReleaseInactive = null,
  } = {}) {
    if (completionMode != null && !["close", "published_release_service", "published_delivery", "operational", "manual_delivery", "archive", "abandoned_release_service"].includes(completionMode)) {
      throw new Error("Unsupported Task completion mode");
    }
    if (completionMode && (absorptionMode || absorbedIntoTaskId)) {
      throw new Error("Release service completion cannot absorb another Task");
    }
    if (publishedDelivery && completionMode !== "published_delivery") throw Error("Direct publication evidence requires its explicit completion mode");
    if (manualDelivery && completionMode !== "manual_delivery") throw Error("Manual delivery requires its explicit completion mode");
    if (retainedRepositories.length && completionMode !== "manual_delivery") throw Error("Repository retention pins require manual delivery mode");
    if (completedOperationRequestId && !["operational", "manual_delivery"].includes(completionMode)) throw Error("Historical completion proof requires operational or manual cleanup mode");
    if (retainArtifacts && completionMode !== "archive") throw Error("Artifact retention requires archive mode");
    if (abandonedRelease && completionMode !== "abandoned_release_service") throw Error("Abandoned release proof requires its explicit completion mode");
    if (completionMode === "abandoned_release_service") return this.#completeAbandonedReleaseService({ taskId, operationId,
      confirmCleanup, expectedCleanupToken, abandonedRelease, originalArguments, assertReleaseInactive });
    if (completionMode === "close") return this.#closeTask({ taskId, operationId, originalArguments });
    if (completionMode === "archive") return this.#archiveTask({
      taskId, operationId, confirmCleanup, expectedCleanupToken, retainArtifacts, inventoryRetainedArtifacts, originalArguments,
    });
    if (completionMode === "manual_delivery") return this.#completeManualDelivery({ taskId, operationId,
      confirmCleanup, expectedCleanupToken, manualDelivery, originalArguments, retainedRepositories, completedOperationRequestId });
    if (["published_delivery", "operational"].includes(completionMode)) return this.#completePublishedDelivery({ taskId, operationId,
      confirmCleanup, expectedCleanupToken, publishedDelivery, originalArguments, operational: completionMode === "operational", completedOperationRequestId });
    if (completionMode === "published_release_service") return this.#completePublishedReleaseService({
      taskId, operationId, confirmCleanup, expectedCleanupToken,
    });
    if (absorptionMode != null && absorptionMode !== "published_duplicate") {
      throw new Error("Unsupported Task absorption mode");
    }
    if (absorptionMode && !absorbedIntoTaskId) {
      throw new Error("Task absorption mode requires absorbed_into_task_id");
    }
    if (absorptionMode === "published_duplicate") return this.#completePublishedDuplicate({
      taskId, operationId, confirmCleanup, expectedCleanupToken, absorbedIntoTaskId,
    });
    if (absorbedIntoTaskId) return this.#completeAbsorbed({
      taskId, operationId, confirmCleanup, expectedCleanupToken, absorbedIntoTaskId,
    });
    return this.#withLock(taskId, async (lease = {}) => {
      const task = this.#task(taskId);
      const resumed = this.taskBoard.lifecycleTransition?.(operationId);
      const resumingCleanup = resumed?.taskId === task.id && resumed.kind === "complete" && resumed.phase === "cleanup";
      const preview = await this.#cleanupPreview(task, "complete");
      if (confirmCleanup !== true) return preview;
      if (!resumingCleanup && String(expectedCleanupToken ?? "") !== preview.cleanupToken) {
        throw new TaskCleanupConfirmationRejectedError(task.id, "complete");
      }
      const hasGitArtifacts = preview.preview.workspaces.length > 0 || (task.gitReferences?.length ?? 0) > 0;
      if (hasGitArtifacts && task.workflowStatus !== "done") {
        throw new Error("Implementation Task can be completed only after workflow Done");
      }
      if (hasGitArtifacts && !(task.gitReferences?.length ?? 0)) {
        throw new Error("Task Complete blocked: no exact result commit is recorded; use Delete only for intentional destruction");
      }
      if (preview.preview.dirty) throw new Error("Task Complete blocked: managed worktree is dirty");
      if (hasGitArtifacts && preview.preview.unpublished.length) {
        throw new Error("Task Complete blocked: exact result commit is not contained in durable published main evidence");
      }
      await this.#assertOwned(lease);
      await this.#mutation(() => this.taskBoard.beginLifecycleTransition({
        id: task.id, operationId, kind: "complete", expectedRevision: task.revision,
      }), operationId);
      try {
        await this.#assertOwned(lease);
        if (hasGitArtifacts) await this.taskGitWorkspaces.cleanupOwned(task.id, {
          allowDirty: false, requirePublished: true, gitReferences: task.gitReferences,
          squashAbsorbedBy: task.squashAbsorbedBy,
          expectedPreview: preview.preview, lease,
        });
        await this.#assertOwned(lease);
        return await this.#mutation(() => this.taskBoard.finalizeCleanupTransition(operationId), operationId);
      } catch (error) {
        await this.#failWhileOwned(lease, operationId, error);
        throw error;
      }
    });
  }

  async resumeConfirmedDelete({ taskId, operationId, priorPreview, originalArguments, preservedFiles, previewRequestId }) {
    return this.#withLock(taskId, async lease => {
      let task, authority, cleanup, originalRevision, startedWorktrees;
      try {
        task = this.#task(taskId);
        const transition = this.taskBoard.lifecycleTransition(operationId), prior = transition?.priorTask;
        if (!transition || transition.kind !== "delete" || !["failed", "cleanup"].includes(transition.phase)
            || prior?.revision !== priorPreview.task.revision || task.revision !== prior.revision
            || ["workspaceId", "streamId", "workflowStatus", "status"].some(k => task[k] !== prior[k])
            || JSON.stringify(task.gitReferences) !== JSON.stringify(prior.gitReferences)
            || JSON.stringify(task.gitAdoptions) !== JSON.stringify(prior.gitAdoptions)) throw Error("Original Delete Task/CAS changed");
        originalRevision = prior.revision;
        authority = { previewRequestId, originalArguments, preservedFiles, preview: priorPreview.preview };
        const saved = transition.evidence?.cleanupForward?.authority;
        if (saved && JSON.stringify(saved) !== JSON.stringify(authority)) throw Error("Original Delete forward authority changed");
        startedWorktrees = transition.evidence?.deleteWorktrees ?? [];
        cleanup = await this.taskGitWorkspaces.confirmedDeleteResumePreviewOwned({
          task, prior: priorPreview.preview, preservedFiles, startedWorktrees, lease,
        });
        await this.#assertOwned(lease);
      } catch (error) {
        // This live owner has not entered continuation admission or native
        // deletion. Refuse only this reconciliation; the old UNKNOWN remains.
        throw new TaskOperationReconciliationRefusedError(error);
      }
      await this.#mutation(() => this.taskBoard.resumeConfirmedDeleteTransition(operationId, {
        taskId, expectedRevision: task.revision, originalRevision, evidence: { authority },
      }), operationId);
      await this.taskGitWorkspaces.cleanupOwned(taskId, { lease, allowDirty: true, requirePublished: false,
        gitReferences: cleanup.gitReferences, squashAbsorbedBy: task.squashAbsorbedBy, expectedPreview: cleanup,
        ...(cleanup.deleteWorktreeContents ? { confirmedDelete: {
          ...this.#deleteWorktreeOptions(task, operationId), startedWorktrees, priorWorkspaces: priorPreview.preview.workspaces,
        } } : {}),
        preservation: { workspaces: priorPreview.preview.workspaces, files: preservedFiles } });
      await this.#assertOwned(lease);
      const result = await this.#mutation(() => this.taskBoard.finalizeCleanupTransition(operationId, {
        deleteTask: true, receiptEvidence: { ...this.taskBoard.lifecycleTransition(operationId).evidence, cleanup },
      }), operationId);
      return { deleted: true, task: result.task, cleanup };
    });
  }

  #deleteWorktreeOptions(task, operationId) {
    return {
      taskNumber: task.taskNumber,
      recordWorktree: worktree => this.#mutation(() => this.taskBoard.recordDeleteWorktree(operationId, {
        taskId: task.id, expectedRevision: task.revision, worktree,
      }), operationId),
    };
  }

  async delete({ taskId, operationId, confirmCleanup = false, expectedCleanupToken = null } = {}) {
    return this.#withLock(taskId, async (lease = {}) => {
      const task = this.#task(taskId);
      const resumed = this.taskBoard.lifecycleTransition?.(operationId);
      const resumingCleanup = resumed?.taskId === task.id && resumed.kind === "delete" && resumed.phase === "cleanup";
      const preview = await this.#cleanupPreview(task, "delete");
      if (confirmCleanup !== true) return preview;
      if (!resumingCleanup && String(expectedCleanupToken ?? "") !== preview.cleanupToken) {
        throw new TaskCleanupConfirmationRejectedError(task.id, "delete");
      }
      await this.#assertOwned(lease);
      await this.#mutation(() => this.taskBoard.beginLifecycleTransition({
        id: task.id, operationId, kind: "delete", expectedRevision: task.revision,
      }), operationId);
      try {
        await this.#assertOwned(lease);
        await this.taskGitWorkspaces?.cleanupOwned(task.id, {
          allowDirty: true, requirePublished: false, gitReferences: task.gitReferences,
          squashAbsorbedBy: task.squashAbsorbedBy,
          confirmedDelete: this.#deleteWorktreeOptions(task, operationId),
          expectedPreview: preview.preview, lease,
        });
        await this.#assertOwned(lease);
        const result = await this.#mutation(
          () => this.taskBoard.finalizeCleanupTransition(operationId, {
            deleteTask: true, receiptEvidence: { ...this.taskBoard.lifecycleTransition?.(operationId)?.evidence, cleanup: preview.preview },
          }),
          operationId,
        );
        return { deleted: true, task: result.task, cleanup: preview.preview };
      } catch (error) {
        await this.#failWhileOwned(lease, operationId, error);
        throw error;
      }
    });
  }
}
