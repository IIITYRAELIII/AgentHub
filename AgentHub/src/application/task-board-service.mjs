import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";

import { taskAttachmentDescriptors } from "../domain/attachment-files.mjs";
import { normalizedTaskBucket, normalizedTaskText, taskDisplayText } from "../domain/task-board-task.mjs";
import { EXPERIMENTS_SYSTEM_KEY } from "../domain/workspace-stream-identity.mjs";
import { workspaceTaskPrefix } from "../domain/task-number.mjs";
import { createTaskBoardMutationOwner } from "./sqlite-mutation-owner.mjs";

function requiredMethod(value, name) {
  if (typeof value?.[name] !== "function") throw new TypeError(`task board ${name} is required`);
}

function pinnedLastWorkspaceId(workspaces) {
  return workspaces.find((workspace) => workspace.systemKey === EXPERIMENTS_SYSTEM_KEY)?.id ?? null;
}

function withPinnedLast(order, workspaceId) {
  if (!workspaceId || !order.includes(workspaceId)) return order;
  return [...order.filter((id) => id !== workspaceId), workspaceId];
}

function taskBoardColumnOrder(store, workspaces) {
  return withPinnedLast(
    store.orderedColumnIds(workspaces.map((workspace) => workspace.id)),
    pinnedLastWorkspaceId(workspaces),
  );
}

function orderTaskBoardWorkspaces(workspaces, order) {
  const position = new Map(order.map((id, index) => [id, index]));
  return workspaces.slice().sort((left, right) => position.get(left.id) - position.get(right.id));
}

function projectTaskBoardLayout(store, order) {
  return {
    columnOrder: order.map((id) => id === "notes" ? "notes" : "workspace:" + id),
    notesComment: store.notesComment(),
  };
}

export function projectDesktopTaskBoard(store, readCatalog, readCards) {
  const catalog = readCatalog();
  const order = taskBoardColumnOrder(store, catalog.workspaces);
  return {
    ...catalog,
    workspaces: orderTaskBoardWorkspaces(catalog.workspaces, order),
    boardTasks: readCards(),
    boardLayout: projectTaskBoardLayout(store, order),
  };
}

function publicTaskCard(task) {
  const sourceDetails = { ...(task.sourceDetails ?? {}) };
  const attachments = taskAttachmentDescriptors(task);
  delete sourceDetails.attachments;
  delete sourceDetails.dashboardCommandId;
  return { ...task, sourceDetails, attachments, text: taskDisplayText(task) };
}

export function projectTaskBoardCards(tasks, { includeDetails = false, compactPresentation = false } = {}) {
  return tasks.map(task => {
    const card = publicTaskCard(task);
    if (!compactPresentation || includeDetails) return card;
    const { rawText, correctedText, description, ...summary } = card;
    return { ...summary, text: card.title, presentationDeferred: true,
      ...(description ? { descriptionPreview: description.slice(0, 320) } : {}) };
  });
}

// Cache misses share one reader owned by the Desktop snapshot path.
export function createTaskBoardCardReader(databaseFile) {
  let worker = null;
  let pending = null;
  let closed = false;

  function open() {
    const current = new Worker(new URL("./task-board-snapshot-worker.mjs", import.meta.url), {
      workerData: { databaseFile },
    });
    let failure;
    current.once("error", error => { failure = error; });
    current.once("exit", () => {
      if (worker !== current) return;
      worker = null;
      pending?.reject(failure ?? new Error("Task Board reader exited before replying"));
      pending = null;
    });
    current.on("message", ({ result, error }) => {
      if (worker !== current || !pending) return;
      const request = pending;
      pending = null;
      current.unref();
      if (error) request.reject(Object.assign(new Error(error.message), { code: error.code }));
      else request.resolve(result);
    });
    return current;
  }

  return {
    read() {
      if (closed) return Promise.reject(new Error("Task Board reader is closed"));
      if (pending) return pending.promise;
      worker ??= open();
      worker.ref();
      const request = {};
      request.promise = new Promise((resolve, reject) => Object.assign(request, { resolve, reject }));
      pending = request;
      try {
        worker.postMessage(null);
      } catch (error) {
        pending = null;
        worker.unref();
        request.reject(error);
      }
      return request.promise;
    },
    async close() {
      closed = true;
      await pending?.promise.catch(() => {});
      await worker?.terminate();
    },
  };
}

export class TaskBoardService {
  #triageTail = Promise.resolve();
  #checklistEventRecovery = Promise.resolve();

  constructor({
    store,
    workspaceCatalog,
    classify = null,
    autoPlaceConfidence = 0.82,
    logger = console,
    recordEvent = null,
    desktopDatabaseFile = null,
  } = {}) {
    for (const name of [
      "create", "task", "list", "move", "markStarted", "orderedColumnIds", "moveColumn",
      "notesComment", "setNotesComment", "reassignWorkspace", "claim", "claimedTaskForTurn",
      "recordTaskTurn", "adoptLegacyGitReference", "releaseTasks",
    ]) requiredMethod(store, name);
    if (typeof workspaceCatalog?.hierarchy !== "function") throw new TypeError("workspaceCatalog is required");
    this.store = typeof store.runMutation === "function" ? createTaskBoardMutationOwner(store) : store;
    this.workspaceCatalog = workspaceCatalog;
    this.desktopCardReader = desktopDatabaseFile ? createTaskBoardCardReader(desktopDatabaseFile) : null;
    this.classify = typeof classify === "function" ? classify : null;
    const confidence = Number(autoPlaceConfidence);
    this.autoPlaceConfidence = Number.isFinite(confidence)
      ? Math.max(0, Math.min(1, confidence))
      : 0.82;
    this.logger = logger;
    this.recordEvent = typeof recordEvent === "function" ? recordEvent : null;
    this.#checklistEventRecovery = Promise.resolve()
      .then(() => this.#deliverChecklistEvents())
      .catch((error) => {
        this.logger.error(`Cannot recover Task checklist events: ${error.message}`);
      });
  }

  close() {
    return this.store.close?.();
  }

  get snapshotRevision() {
    const boardRevision = this.store.snapshotRevision ?? this.store.revision;
    const workspaceRevision = this.workspaceCatalog.snapshotRevision ?? this.workspaceCatalog.revision;
    if (boardRevision == null || workspaceRevision == null) return "";
    return `${String(boardRevision)}:${String(workspaceRevision)}`;
  }

  #event(type, task, payload = {}, options = {}) {
    if (!task?.workspaceId || !this.recordEvent) return;
    try {
      const pending = this.recordEvent({
        workspaceId: task.workspaceId,
        streamId: Object.hasOwn(options, "streamId") ? options.streamId : (task.streamId ?? null),
        type,
        subjectId: task.id,
        payload: { taskId: task.id, status: task.status, bucket: task.bucket, ...payload },
        ...(options.dedupeKey ? { dedupeKey: options.dedupeKey } : {}),
      });
      pending?.catch?.((error) => this.logger.warn(`Cannot record Task event: ${error.message}`));
      return pending;
    } catch (error) {
      this.logger.error(`Cannot record Workspace event for Task ${task.id}:`, error.message);
      return undefined;
    }
  }

  #resolved(value, apply) {
    return value && typeof value.then === "function" ? Promise.resolve(value).then(apply) : apply(value);
  }

  #withEvent(value, type, payload = {}) {
    return this.#resolved(value, (task) => {
      const event = this.#event(type, task, payload);
      return event && typeof event.then === "function" ? event.then(() => task) : task;
    });
  }

  task(id, { required = true } = {}) {
    const task = this.store.task(id);
    if (!task && required) throw new Error("Задача не найдена");
    return task;
  }

  card(id) {
    return publicTaskCard(this.task(id));
  }

  retentionTasks() { return this.store.retentionTasks(); }

  snapshot({ includeDetails = false, compactPresentation = false } = {}) {
    return projectTaskBoardCards(this.store.list({ includeDetails, compactPresentation }), {
      includeDetails, compactPresentation,
    });
  }

  readDesktopBoard() {
    if (this.desktopCardReader) return this.desktopCardReader.read();
    return {
      board: projectDesktopTaskBoard(this.store, () => ({
        workspaces: this.workspaceCatalog.hierarchy(),
        workspaceFolders: this.workspaceCatalog.workspaceFolderCatalog?.() ?? null,
        archivedWorkspaces: this.workspaceCatalog.archivedWorkspaces?.() ?? [],
      }), () => this.snapshot({ compactPresentation: true })),
      workMs: 0,
    };
  }

  closeDesktopCards() {
    return this.desktopCardReader?.close();
  }

  workspaces() {
    const workspaces = this.workspaceCatalog.hierarchy();
    return orderTaskBoardWorkspaces(workspaces, taskBoardColumnOrder(this.store, workspaces));
  }

  layout() {
    const workspaces = this.workspaceCatalog.hierarchy();
    return projectTaskBoardLayout(this.store, taskBoardColumnOrder(this.store, workspaces));
  }

  create(payload = {}) {
    const normalizedBucket = normalizedTaskBucket(payload.bucket ?? (payload.workspaceId ? "workspace" : "backlog"));
    const workspace = normalizedBucket === "workspace" ? this.workspaceCatalog.workspace(payload.workspaceId) : null;
    if (normalizedBucket === "workspace" && !workspace) throw new Error("Workspace не найден");
    const created = this.store.create({
      ...payload,
      text: normalizedTaskText(payload.text),
      triageStatus: this.classify && payload.source === "telegram" ? "pending" : "disabled",
      bucket: normalizedBucket,
      workspaceId: workspace?.id ?? null,
      taskPrefix: workspaceTaskPrefix(workspace?.settings),
    });
    return this.#resolved(created, (task) => {
      if (task.triageStatus === "pending") this.scheduleTriage(task.id);
      return task;
    });
  }

  attachToSourceMessage(payload = {}) {
    return this.store.attachToSourceMessage(payload);
  }

  addAttachment({ id, attachment } = {}) {
    requiredMethod(this.store, "addAttachment");
    return this.#withEvent(this.store.addAttachment(id, attachment), "task.attachment_added");
  }

  appendSourceMessage(payload = {}) {
    const result = this.store.appendSourceMessage({
      ...payload,
      text: normalizedTaskText(payload.text),
      triageStatus: this.classify && payload.source === "telegram" ? "pending" : "disabled",
    });
    return this.#resolved(result, (task) => {
      if (task.triageStatus === "pending") this.scheduleTriage(task.id);
      return task;
    });
  }

  mergeSourceMessage(payload = {}) {
    const result = this.store.mergeSourceMessage({
      ...payload,
      text: normalizedTaskText(payload.text),
      triageStatus: this.classify && payload.source === "telegram" ? "pending" : "disabled",
    });
    return this.#resolved(result, (task) => {
      if (task.triageStatus === "pending") this.scheduleTriage(task.id);
      return task;
    });
  }

  move({ id, bucket, workspaceId = null, beforeId = null } = {}, onTiming) {
    const normalizedBucket = normalizedTaskBucket(bucket);
    if (normalizedBucket === "workspace" && !this.workspaceCatalog.workspace(workspaceId)) {
      throw new Error("Workspace не найден");
    }
    const previous = this.task(id);
    const workspace = normalizedBucket === "workspace" ? this.workspaceCatalog.workspace(workspaceId) : null;
    const placement = {
      bucket: normalizedBucket, workspaceId, beforeId, taskPrefix: workspaceTaskPrefix(workspace?.settings),
    };
    const result = onTiming ? this.store.move(id, placement, onTiming) : this.store.move(id, placement);
    return this.#resolved(result, (task) => {
      const eventTask = task.workspaceId ? task : { ...task, workspaceId: previous.workspaceId };
      const event = this.#event("task.moved", eventTask);
      return event && typeof event.then === "function" ? event.then(() => task) : task;
    });
  }

  update({ id, title, description = "", taskNumber = undefined } = {}) {
    return this.#withEvent(
      this.store.updatePresentation(id, { title, description, taskNumber }),
      "task.updated",
    );
  }

  async #deliverChecklistEvents() {
    if (!this.recordEvent || typeof this.store.deliverChecklistEvents !== "function") {
      return { delivered: 0, diagnostics: [] };
    }
    const result = await this.store.deliverChecklistEvents((event) => this.recordEvent(event));
    for (const diagnostic of result.diagnostics ?? []) {
      this.logger.error(`Quarantined Task checklist event ${diagnostic.eventId}: ${diagnostic.reason}`);
    }
    return result;
  }

  recoverChecklistEvents() {
    return this.#deliverChecklistEvents();
  }

  manualDeliveryReleaseReference(input) {
    requiredMethod(this.store, "manualDeliveryReleaseReference");
    return this.store.manualDeliveryReleaseReference(input);
  }

  async updateChecklist(payload = {}) {
    requiredMethod(this.store, "updateChecklist");
    await this.#checklistEventRecovery;
    const parent = this.task(payload.id);
    const workspace = parent.workspaceId ? this.workspaceCatalog.workspace(parent.workspaceId) : null;
    if (payload.operation === "extract" && !workspace) {
      throw new Error("Вынести пункт можно только из Task существующего Workspace");
    }
    const result = await this.store.updateChecklist({
      ...payload,
      taskPrefix: workspaceTaskPrefix(workspace?.settings),
    });
    await this.#deliverChecklistEvents();
    return result;
  }

  async applyChecklistLinkedTaskAction(payload = {}) {
    requiredMethod(this.store, "applyChecklistLinkedTaskAction");
    const parent = this.task(payload.id);
    const workspace = parent.workspaceId ? this.workspaceCatalog.workspace(parent.workspaceId) : null;
    if (!workspace || workspace.settings?.releaseWorkflowEnabled === true) {
      return { suppressed: true, reason: "release_workflow_enabled" };
    }
    return this.store.applyChecklistLinkedTaskAction(payload);
  }

  checklistRequestResult(payload = {}) {
    requiredMethod(this.store, "checklistRequestResult");
    return this.store.checklistRequestResult(payload);
  }

  reassignWorkspace(sourceWorkspaceId, targetWorkspaceId) {
    const workspace = this.workspaceCatalog.workspace(targetWorkspaceId);
    return this.store.reassignWorkspace(sourceWorkspaceId, targetWorkspaceId, {
      taskPrefix: workspaceTaskPrefix(workspace?.settings),
    });
  }

  assignWorkspaceTaskNumbers(workspaceId) {
    requiredMethod(this.store, "assignWorkspaceTaskNumbers");
    const workspace = this.workspaceCatalog.workspace(workspaceId);
    if (!workspace) throw new Error("Workspace не найден");
    return this.store.assignWorkspaceTaskNumbers(workspace.id, workspaceTaskPrefix(workspace.settings));
  }

  moveColumn({ columnId, beforeColumnId = null } = {}) {
    const workspaces = this.workspaceCatalog.hierarchy();
    const ids = workspaces.map((workspace) => workspace.id);
    const pinnedId = pinnedLastWorkspaceId(workspaces);
    const storedId = (value) => {
      const normalized = String(value ?? "").trim();
      if (normalized === "notes") return "notes";
      if (!normalized.startsWith("workspace:")) throw new Error("Колонка не найдена");
      const workspaceId = normalized.slice(10);
      if (!ids.includes(workspaceId)) throw new Error("Workspace не найден");
      return workspaceId;
    };
    const movedId = storedId(columnId);
    if (movedId === pinnedId) throw new Error("Workspace Other всегда остаётся последним");
    const targetId = beforeColumnId == null ? pinnedId : storedId(beforeColumnId);
    return this.store.moveColumn(ids, { columnId: movedId, beforeColumnId: targetId });
  }

  setNotesComment({ comment } = {}) {
    return this.store.setNotesComment(comment);
  }

  complete({ id } = {}) {
    return this.#withEvent(this.store.complete(id), "task.completed");
  }

  commitRetainedArchive({ id, ...payload } = {}) {
    return this.store.commitRetainedArchive(id, payload);
  }

  assignmentOutcome(operationId) { return this.store.assignmentOutcome(operationId); }

  reassignCard({ id, ...payload } = {}) {
    return this.store.reassignCard(id, payload);
  }

  remove({ id } = {}) {
    return this.#resolved(this.store.remove(id), (removed) => {
      if (!removed) throw new Error("Задача не найдена");
      return true;
    });
  }

  markStarted({
    id, workspaceId, streamId, requestId = null, expectedRevision = null, attemptId = null,
  } = {}) {
    const stream = this.workspaceCatalog.stream(streamId);
    if (!stream || stream.workspaceId !== workspaceId) throw new Error("Stream не найден в выбранном Workspace");
    return this.#withEvent(
      this.store.markStarted(id, {
        workspaceId, streamId, requestId, expectedRevision, attemptId,
      }),
      "task.started",
    );
  }

  setWorkflowStatus({ id, status } = {}) {
    requiredMethod(this.store, "setWorkflowStatus");
    return this.#resolved(this.store.setWorkflowStatus(id, status), (task) => {
      const event = this.#event("task.workflow-status.updated", task, { workflowStatus: task.workflowStatus });
      return event && typeof event.then === "function" ? event.then(() => task) : task;
    });
  }

  claim({
    id, workspaceId, streamId, provider, threadId, turnId, operationId,
    operationKind = "claim", gitBaseline = null, forwardCustodyRequestId = null, validateClaimAdmission = null,
    expectedRevision = null, openCodeWorktreeStart = false, openCodeProjectRoot = null,
  } = {}) {
    const result = this.store.claim(id, {
      workspaceId, streamId, provider, threadId, turnId, operationId, operationKind, gitBaseline,
      forwardCustodyRequestId, validateClaimAdmission, expectedRevision, openCodeWorktreeStart, openCodeProjectRoot,
    });
    return this.#resolved(result, (task) => {
      const event = this.#event("task.claimed", task, { provider, threadId, turnId, operationId, operationKind });
      return event && typeof event.then === "function" ? event.then(() => task) : task;
    });
  }

  claimedTaskForTurn(identity = {}) {
    return this.store.claimedTaskForTurn(identity);
  }

  latestTaskClaimForThread(identity = {}) {
    return this.store.latestTaskClaimForThread(identity);
  }

  claimBindingForOperation(operationId) {
    requiredMethod(this.store, "claimBindingForOperation");
    return this.store.claimBindingForOperation(operationId);
  }

  requestWorkflowStatus({ id, ...payload } = {}) {
    requiredMethod(this.store, "requestWorkflowStatus");
    return this.#resolved(this.store.requestWorkflowStatus(id, payload), (task) => {
      const event = this.#event("task.workflow-status.requested", task, {
        workflowStatus: payload.status,
        turnId: payload.turnId ?? null,
      });
      return event && typeof event.then === "function" ? event.then(() => task) : task;
    });
  }

  beginLifecycleTransition({ id, ...payload } = {}) {
    requiredMethod(this.store, "beginLifecycleTransition");
    return this.store.beginLifecycleTransition(id, payload);
  }

  assertTaskWorkOpen(id) {
    return this.store.assertTaskWorkOpen?.(id);
  }

  lifecycleTransition(operationId) {
    requiredMethod(this.store, "lifecycleTransition");
    return this.store.lifecycleTransition(operationId);
  }

  lifecycleOutcome(operationId) {
    requiredMethod(this.store, "lifecycleOutcome");
    return this.store.lifecycleOutcome(operationId);
  }

  committedNativeTestForDev(payload) {
    requiredMethod(this.store, "committedNativeTestForDev");
    return this.store.committedNativeTestForDev(payload);
  }

  admitInterruptedAwaitPromotion(payload) {
    requiredMethod(this.store, "admitInterruptedAwaitPromotion");
    return this.store.admitInterruptedAwaitPromotion(payload);
  }

  recordWorkflowAdmissionRefusal(payload) {
    requiredMethod(this.store, "recordWorkflowAdmissionRefusal");
    return this.store.recordWorkflowAdmissionRefusal(payload);
  }

  recordUnadmittedAwaitRefusal(payload) {
    requiredMethod(this.store, "recordUnadmittedAwaitRefusal");
    return this.store.recordUnadmittedAwaitRefusal(payload);
  }

  returnedNativeTestPriorResult(taskId) {
    requiredMethod(this.store, "returnedNativeTestPriorResult");
    return this.store.returnedNativeTestPriorResult(taskId);
  }

  failLifecycleTransition(operationId, error) {
    requiredMethod(this.store, "failLifecycleTransition");
    return this.store.failLifecycleTransition(operationId, error);
  }

  commitManualWorkflowStatus(payload) {
    return this.#resolved(this.store.commitManualWorkflowStatus(payload), ({ task, replayed }) => {
      if (replayed) return task;
      const event = this.#event("task.workflow-status.updated", task, { workflowStatus: task.workflowStatus });
      return event && typeof event.then === "function" ? event.then(() => task) : task;
    });
  }

  commitWorkflowTransition(payload = {}) {
    requiredMethod(this.store, "commitWorkflowTransition");
    return this.#resolved(this.store.commitWorkflowTransition(payload), (task) => {
      const event = this.#event("task.workflow-status.updated", task, { workflowStatus: task.workflowStatus });
      return event && typeof event.then === "function" ? event.then(() => task) : task;
    });
  }

  commitSquashTransferTransition(payload = {}) {
    requiredMethod(this.store, "commitSquashTransferTransition");
    return this.#resolved(this.store.commitSquashTransferTransition(payload), (result) => {
      const event = this.#event("task.squash-transfer.committed", result.task, {
        sourceTaskId: result.sourceTask.id,
        transferHash: result.squashTransfer.transferHash,
      });
      return event && typeof event.then === "function" ? event.then(() => result) : result;
    });
  }

  rollbackWorkflowOutcome(operationId, error) {
    requiredMethod(this.store, "rollbackWorkflowOutcome");
    return this.#resolved(this.store.rollbackWorkflowOutcome(operationId, error), (task) => {
      const event = this.#event("task.workflow-status.rolled-back", task, { workflowStatus: task.workflowStatus });
      return event && typeof event.then === "function" ? event.then(() => task) : task;
    });
  }

  recordDeleteWorktree(operationId, payload) {
    return this.store.recordDeleteWorktree(operationId, payload);
  }

  resumeConfirmedDeleteTransition(operationId, payload) {
    requiredMethod(this.store, "resumeConfirmedDeleteTransition");
    return this.store.resumeConfirmedDeleteTransition(operationId, payload);
  }

  recordArchivePreview(taskId, operationId, result, evidence) {
    return this.store.recordArchivePreview(taskId, operationId, result, evidence);
  }

  finalizeCleanupTransition(operationId, payload = {}) {
    requiredMethod(this.store, "finalizeCleanupTransition");
    return this.store.finalizeCleanupTransition(operationId, payload);
  }

  closedWorktreeEvidence(scope) {
    return this.store.closedWorktreeEvidence(scope);
  }

  hasDeletedWorktreeEvidence(scope) {
    return this.store.hasDeletedWorktreeEvidence(scope);
  }

  mutationDiagnostics() {
    return this.store.mutationDiagnostics?.() ?? {};
  }

  recordTaskTurn(payload = {}) {
    return this.#resolved(this.store.recordTaskTurn(payload), (task) => {
      if (!task) return task;
      const event = this.#event("task.turn-recorded", task, { turnId: payload.turnId });
      return event && typeof event.then === "function" ? event.then(() => task) : task;
    });
  }

  recordTaskGitReference(payload = {}) {
    requiredMethod(this.store, "recordTaskGitReference");
    return this.#withEvent(
      this.store.recordTaskGitReference(payload),
      "task.git-reference.recorded",
      { projectRoot: payload.projectRoot },
    );
  }

  adoptLegacyGitReference(payload = {}) {
    requiredMethod(this.store, "adoptLegacyGitReference");
    return this.#withEvent(
      this.store.adoptLegacyGitReference(payload),
      "task.git-reference.adopted",
      { projectRoot: payload.projectRoot, evidenceTurnId: payload.evidenceTurnId },
    );
  }

  releaseTasks(workspaceId) {
    return this.store.releaseTasks(workspaceId);
  }

  releaseTasksSnapshot(workspaceId, options) {
    return this.store.releaseTasksSnapshot(workspaceId, options);
  }

  integrateReceiptForRelease(binding) {
    return this.store.integrateReceiptForRelease(binding);
  }

  taskDevHistory(taskId, projectRoot) {
    return this.store.taskDevHistory(taskId, projectRoot);
  }

  selectedCompositionForRelease(payload) {
    requiredMethod(this.store, "selectedCompositionForRelease");
    return this.store.selectedCompositionForRelease(payload);
  }

  assertSelectedAbsorptionState(payload) {
    requiredMethod(this.store, "assertSelectedAbsorptionState");
    return this.store.assertSelectedAbsorptionState(payload);
  }

  prepareStart({ id, workspaceId, streamId, requestId, streamName = null, reassign = false, expectedRevision = null } = {}) {
    const workspace = this.workspaceCatalog.workspace(workspaceId);
    if (!workspace) throw new Error("Workspace не найден");
    const result = this.store.prepareStart(id, {
      workspaceId, streamId, requestId, streamName, reassign, expectedRevision,
    });
    return this.#resolved(result, (task) => {
      const destinationStreamId = task.startDestinationStreamId ?? streamId;
      const existingDestination = this.workspaceCatalog.stream(destinationStreamId);
      const event = this.#event("task.starting", task, {
        requestId,
        destinationStreamId,
      }, {
        // A newly planned Stream is not a catalog member until launch creates
        // it. Until then the durable prepare event belongs to the Workspace and
        // names the intended destination in its payload.
        streamId: existingDestination?.workspaceId === task.workspaceId ? destinationStreamId : null,
        dedupeKey: `task.starting:${createHash("sha256")
          .update(`${task.id}\0${requestId}`)
          .digest("hex")}`,
      });
      return event && typeof event.then === "function" ? event.then(() => task) : task;
    });
  }

  admitPreparedStart({ id, requestId, attemptId, expectedRevision } = {}) {
    requiredMethod(this.store, "admitPreparedStart");
    return this.store.admitPreparedStart(id, {
      requestId, attemptId, expectedRevision,
    });
  }

  fencePreparedStartCancellation({
    id, requestId, cancellationRequestId, expectedRevision,
  } = {}) {
    requiredMethod(this.store, "fencePreparedStartCancellation");
    return this.store.fencePreparedStartCancellation(id, {
      requestId, cancellationRequestId, expectedRevision,
    });
  }

  completePreparedStartCancellation({ id, requestId, expectedRevision } = {}) {
    requiredMethod(this.store, "completePreparedStartCancellation");
    return this.#withEvent(
      this.store.completePreparedStartCancellation(id, { requestId, expectedRevision }),
      "task.start-cancelled",
    );
  }

  async recoverRejectedStart({ id, ...options }) {
    requiredMethod(this.store, "recoverRejectedStart");
    const result = await this.store.recoverRejectedStart(id, options);
    await this.#withEvent(result.task, "task.start-cancelled");
    return result;
  }

  async recoverNoIntakeStart({ id, withFence, ...options }) {
    requiredMethod(this.store, "recoverNoIntakeStart");
    if (typeof withFence !== "function") throw new TypeError("Admitted Start no-intake fence owner is required");
    const result = await withFence(fence => this.store.recoverNoIntakeStart(id, { ...options, fence }));
    await this.#withEvent(result.task, "task.start-cancelled");
    return result;
  }

  verifyNoIntakeStart({ id, ...options }) {
    requiredMethod(this.store, "verifyNoIntakeStart");
    return this.store.verifyNoIntakeStart(id, options);
  }

  cancelPreparedStart({
    id, requestId, reassign = false, expectedRevision = null, attemptId = null,
  } = {}) {
    return this.#withEvent(
      this.store.cancelPreparedStart(id, {
        requestId, reassign, expectedRevision, attemptId,
      }),
      "task.start-cancelled",
    );
  }

  captureEnabled(chatId) {
    return this.store.captureEnabled(chatId);
  }

  setCaptureEnabled(chatId, enabled) {
    return this.store.setCaptureEnabled(chatId, enabled);
  }

  retryTriage({ id } = {}) {
    if (!this.classify) throw new Error("Авторазбор задач выключен");
    this.task(id);
    return this.#resolved(this.store.retryTriage(id), () => {
      this.scheduleTriage(id);
      return this.task(id);
    });
  }

  async recoverPendingTriage() {
    if (!this.classify) {
      requiredMethod(this.store, "disablePendingTriage");
      const disabled = await this.store.disablePendingTriage();
      return { mode: "disabled", disabled: Number(disabled) || 0, scheduled: 0 };
    }
    const pending = this.store.pendingTriage();
    for (const task of pending) this.scheduleTriage(task.id);
    return { mode: "scheduled", disabled: 0, scheduled: pending.length };
  }

  scheduleTriage(id) {
    if (!this.classify) return;
    this.#triageTail = this.#triageTail
      .catch(() => {})
      .then(() => this.#triage(id))
      .catch((error) => {
        this.logger.warn(`Cannot triage Task ${id}: ${error.message}`);
      });
  }

  waitForTriage() {
    return this.#triageTail;
  }

  async #triage(id) {
    const task = await this.store.markTriageRunning(id);
    if (!task || task.status === "done") return;
    const workspaces = this.workspaceCatalog.hierarchy().map((workspace) => ({
      id: workspace.id,
      name: workspace.name,
    }));
    try {
      const result = await this.classify({
        text: task.rawText,
        workspaces,
        inputKind: task.sourceDetails?.bundleId ? "telegram-forward-bundle" : "plain",
        ...(task.sourceDetails?.dashboardCommandId ? { commandId: task.sourceDetails.dashboardCommandId } : {}),
      });
      const confidence = Math.max(0, Math.min(1, Number(result?.confidence) || 0));
      const suggestedWorkspace = workspaces.some((workspace) => workspace.id === result?.workspaceId)
        ? this.workspaceCatalog.workspace(result.workspaceId)
        : null;
      const wantsNotes = result?.category === "note";
      const autoPlace = confidence >= this.autoPlaceConfidence && (wantsNotes || suggestedWorkspace);
      await this.store.applyTriage(id, {
        expectedRawText: task.rawText,
        title: result?.title,
        description: result?.description,
        correctedText: result?.correctedText || task.rawText,
        category: result?.category,
        confidence,
        reason: result?.reason,
        bucket: wantsNotes ? "notes" : suggestedWorkspace ? "workspace" : "backlog",
        workspaceId: suggestedWorkspace?.id ?? null,
        taskPrefix: workspaceTaskPrefix(suggestedWorkspace?.settings),
        autoPlace,
      });
    } catch (error) {
      await this.store.markTriageFailed(id, error, { expectedRawText: task.rawText });
      throw error;
    }
  }
}
