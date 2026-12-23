import { mcpArgumentsHash } from "../../domain/mcp-arguments-hash.mjs";
import { realpath, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { TaskBoardLaunchService } from "../../application/task-board-launch-service.mjs";
import { attachmentUploadLimits } from "../../domain/attachment-upload-policy.mjs";
import { pathInsideOrSame } from "../../infrastructure/filesystem/config.mjs";

export class DesktopTaskBoardController {
  constructor({ taskBoard, workspaceCatalog, dispatchCommand, sendMessage, taskLauncher = null, taskLifecycle = null, taskGitWorkspaces = null, voiceTranscriber = null, attachmentDirectory = null, snapshot, hubMcpService = null, logger = console } = {}) {
    this.taskBoard = taskBoard;
    this.hubMcpService = hubMcpService;
    this.workspaceCatalog = workspaceCatalog;
    this.dispatchCommand = dispatchCommand;
    this.sendMessage = sendMessage;
    this.taskLauncher = taskLauncher ?? new TaskBoardLaunchService({
      taskBoard, workspaceCatalog, dispatchCommand, sendMessage,
    });
    this.taskLifecycle = taskLifecycle;
    this.taskGitWorkspaces = taskGitWorkspaces;
    this.voiceTranscriber = voiceTranscriber;
    this.attachmentDirectory = attachmentDirectory ? path.resolve(attachmentDirectory) : null;
    this.snapshot = snapshot;
    this.logger = logger;
  }

  async #mutate(operation) {
    await operation();
    return this.snapshot({ refresh: true });
  }

  #boardMutationSnapshot(params, { compactPresentation = false } = {}) {
    // Opt-in response for the shared UI. Older clients retain the full snapshot.
    // The durable mutation has finished; unrelated conversation/server reads
    // must not delay acknowledgement of the new Dashboard state.
    if (params.responseView !== "task-board") return this.snapshot({ refresh: true });
    return {
      view: "task-board",
      boardTasks: this.taskBoard.snapshot({ compactPresentation }),
      workspaces: this.taskBoard.workspaces(),
      boardLayout: this.taskBoard.layout(),
    };
  }

  read({ id, operationRequestId, argumentsHash, archivePreviewPage } = {}, context = null) {
    if (archivePreviewPage) return { archivePreviewPage: this.hubMcpService.readDesktopArchivePreviewPage(
      { id }, operationRequestId, argumentsHash, archivePreviewPage,
    ) };
    const operation = operationRequestId
      ? this.hubMcpService.readDesktopTaskOperation({ id }, operationRequestId, argumentsHash) : null;
    return operation?.then ? operation.then(receipt => this.#readCardWithReceipt(id, receipt, context))
      : this.#readCardWithReceipt(id, operation, context);
  }

  #readCardWithReceipt(id, operation, context) {
    const timing = context?.boardTiming;
    const readCard = () => timing
      ? timing.sync("task-card-read", () => this.taskBoard.card(id)) : this.taskBoard.card(id);
    let task = null;
    try { if (id) task = readCard(); }
    catch (error) {
      const receipt = operation?.taskOperation;
      // Delete commits the card removal before settling its outer receipt.
      const deletedCard = receipt?.toolName === "hub_task_delete" && !this.taskBoard.task(id, { required: false });
      if (!receipt?.terminal && !deletedCard) throw error;
    }
    if (!operation && !task) task = readCard();
    const readOperations = () => id ? this.hubMcpService?.listTaskOperations?.(id) ?? [] : [];
    const taskOperations = timing ? timing.sync("task-card-operation-read", readOperations) : readOperations();
    return { task, taskOperations, taskRebase: task && id ? this.hubMcpService?.latestTaskRebase?.(id) ?? null : null,
      ...(operation ? { operation } : {}) };
  }

  async diff({ id } = {}) {
    const task = this.taskBoard.task(id);
    if (!this.taskGitWorkspaces) throw new Error("Просмотр Git diff недоступен");
    return { taskId: task.id, ...await this.taskGitWorkspaces.reviewDiff({
      taskId: task.id, taskNumber: task.taskNumber,
    }) };
  }

  saveRuleChanges({ workspaceId, text, ruleDelta }, operationId) {
    if (!ruleDelta && !this.taskBoard.ruleChangeCard()) throw new Error("Сохранённые правила совпадают со встроенными.");
    const save = () => this.taskBoard.create({ workspaceId, text, ruleDelta, source: "hub", bucket: "workspace" });
    if (!this.hubMcpService) return this.#mutate(save);
    return this.hubMcpService.runDesktopTaskOperation({ workspaceId }, operationId, null, save, {
      receiptOnly: true, toolName: "hub_task_create", parameters: { workspace_id: workspaceId, contextRuleChanges: true },
    });
  }

  create(params, context = {}) {
    if (context.taskOperationReceipt && this.hubMcpService) {
      if (!this.workspaceCatalog.workspace(params.workspaceId)) throw new Error("Workspace не найден");
      return this.hubMcpService.runDesktopTaskOperation({ workspaceId: params.workspaceId }, params.operationId ?? context.commandId, null,
        () => this.taskBoard.create({ text: params.text, source: "hub", bucket: "workspace", workspaceId: params.workspaceId }),
        { receiptOnly: true, toolName: "hub_task_create", parameters: { workspace_id: params.workspaceId, text: params.text } });
    }
    return this.#mutate(() => {
      if (!this.workspaceCatalog.workspace(params.workspaceId)) throw new Error("Workspace не найден");
      return this.taskBoard.create({
        text: params.text, source: "hub", bucket: "workspace", workspaceId: params.workspaceId,
      });
    });
  }

  async ingest(params, context) {
    const attachments = Array.isArray(params.attachments) ? params.attachments : [];
    const transcription = await this.#voiceTranscript(params, attachments);
    const sourceDetails = {
      ...(params.sourceDetails ?? {}),
      ...(attachments.length ? { attachments } : {}),
      ...(transcription.failures.length ? { voiceTranscriptionFailures: transcription.failures } : {}),
    };
    delete sourceDetails.dashboardCommandId;
    if (context?.source === "shared-dashboard-bot" && context.commandId) {
      sourceDetails.dashboardCommandId = context.commandId;
    }
    const mutate = () => {
      let task;
      if (Number.isSafeInteger(params.mergeMessageId)) {
        task = this.taskBoard.mergeSourceMessage({
        source: "telegram",
        chatId: params.sourceDetails?.chatId,
        userId: params.sourceDetails?.userId,
        messageId: params.mergeMessageId,
        text: transcription.text,
        sourceDetails,
      });
      } else if (Number.isSafeInteger(params.replyMessageId)) {
        const replyText = transcription.text;
        task = replyText
          ? this.taskBoard.appendSourceMessage({
          source: "telegram",
          chatId: params.sourceDetails?.chatId,
          userId: params.sourceDetails?.userId,
          messageId: params.replyMessageId,
          text: replyText,
          sourceDetails,
          attachments,
        })
          : this.taskBoard.attachToSourceMessage({
          source: "telegram",
          chatId: params.sourceDetails?.chatId,
          userId: params.sourceDetails?.userId,
          messageId: params.replyMessageId,
          attachments,
        });
      } else {
        task = this.taskBoard.create({
        text: transcription.text,
        source: "telegram",
        sourceKey: params.sourceKey,
        sourceDetails,
        });
      }
      return task;
    };
    const task = await mutate();
    await this.snapshot({ refresh: true });
    return { taskId: task.id, rawText: task.rawText };
  }

  async #voiceTranscript(params, attachments) {
    const text = String(params.text ?? "").trim();
    if (!this.voiceTranscriber?.transcribe || !attachments.length) return { text, failures: [] };
    const kinds = Array.isArray(params.sourceDetails?.attachmentKinds)
      ? params.sourceDetails.attachmentKinds
      : [];
    const blocks = [];
    const failures = [];
    for (let index = 0; index < attachments.length; index += 1) {
      if (!["voice", "audio"].includes(String(kinds[index] ?? "").toLowerCase())) continue;
      try {
        const transcript = String(await this.voiceTranscriber.transcribe(attachments[index])).trim();
        if (transcript) blocks.push(`--- Расшифровка голосового сообщения ${index + 1} ---\n${transcript}`);
      } catch (error) {
        failures.push({ index, error: String(error?.message ?? error).slice(0, 500) });
        this.logger.warn(`Cannot transcribe Dashboard Task attachment ${index + 1}: ${error.message}`);
      }
    }
    const combined = [text, ...blocks].filter(Boolean).join("\n\n");
    return { text: combined, failures };
  }

  async move(params, context = {}) {
    const timing = context?.boardTiming;
    await this.taskBoard.move(params, timing?.sqliteMutation("task-board-move-sqlite"));
    const project = () => this.#boardMutationSnapshot(params, { compactPresentation: true });
    if (!timing) return project();
    return params.responseView === "task-board" ? timing.sync("task-board-move-projection", project)
      : timing.measure("task-board-move-projection", project);
  }

  update(params, context = {}) {
    if (context.taskOperationReceipt && this.hubMcpService) return this.hubMcpService.runDesktopTaskOperation(
      this.taskBoard.task(params.id), params.operationId ?? context.commandId, null, () => this.taskBoard.update(params),
      { receiptOnly: true, toolName: "hub_task_update", parameters: { ...params } });
    return this.#mutate(() => this.taskBoard.update(params));
  }

  checklist(params) {
    const mutate = () => this.taskBoard.updateChecklist(params);
    if (!params.releaseReference?.manualDelivery) return this.#mutate(mutate);
    if (typeof this.taskLifecycle?.withManualDeliveryReleaseReference !== "function") {
      throw new Error("Manual release reference owner is unavailable");
    }
    return this.#mutate(() => this.taskLifecycle.withManualDeliveryReleaseReference({
      taskId: params.linkedTaskId, reference: params.releaseReference, operationId: params.requestId,
    }, mutate));
  }

  checklistLinkedTaskAction(params) {
    return this.#mutate(() => this.taskBoard.applyChecklistLinkedTaskAction(params));
  }

  async addAttachments(params) {
    if (!this.attachmentDirectory) throw new Error("Хранилище вложений недоступно");
    const attachments = Array.isArray(params.attachments) ? [...new Set(params.attachments)] : [];
    if (!attachments.length || attachments.length > 8) throw new Error("Некорректный список вложений");
    const root = await realpath(this.attachmentDirectory);
    const files = [];
    for (const attachment of attachments) {
      const file = await realpath(path.resolve(String(attachment ?? "")));
      const details = await stat(file);
      if (!pathInsideOrSame(file, root) || !details.isFile() || details.size < 1 || details.size > attachmentUploadLimits().maxBytes) {
        throw new Error("Вложение недоступно");
      }
      files.push(file);
    }
    return this.#mutate(async () => {
      for (const file of files) await this.taskBoard.addAttachment({ id: params.id, attachment: file });
    });
  }

  async status(params, context = {}) {
    if (!this.taskLifecycle) throw new Error("Task lifecycle service is unavailable");
    const operationId = String(params.operationId ?? context.commandId ?? "").trim();
    const taskId = params.id;
    const manual = params.statusMode === "manual";
    const parameters = manual ? { status_mode: "manual" } : {
      ...(params.expectedRevision != null ? { expected_task_revision: params.expectedRevision } : {}),
      ...(params.expectedWorkflowStatus != null ? { expected_workflow_status: params.expectedWorkflowStatus } : {}),
    };
    const run = () => manual
      ? this.taskLifecycle.updateManualWorkflowStatus({
        taskId, status: params.status, operationId,
        argumentsHash: mcpArgumentsHash({ task_id: taskId, status: params.status, request_id: operationId, ...parameters }),
      })
      : this.taskLifecycle.updateWorkflowStatus({ taskId, status: params.status, operationId,
        ...(params.expectedRevision != null ? { expectedRevision: params.expectedRevision } : {}),
        ...(params.expectedWorkflowStatus != null ? { expectedWorkflowStatus: params.expectedWorkflowStatus } : {}),
      });
    const result = this.hubMcpService
      ? await this.hubMcpService.runDesktopTaskOperation(this.taskBoard.task(params.id), operationId, params.status, run,
        { receiptOnly: context.taskOperationReceipt === true, parameters }) : await run();
    if (result?.taskOperation || result?.admission?.status === "not_admitted") return result;
    return { ...await this.#boardMutationSnapshot(params), lifecycleResult: result };
  }

  async cancelOperation(params) {
    const owner = this.hubMcpService?.taskOperationInterruption;
    if (!owner) throw new Error("Сервис прерывания операции недоступен");
    const task = this.taskBoard.task(params.id);
    const cancellation = await owner.cancel({ actor: { user: true, workspaceId: task.workspaceId },
      taskId: task.id, operationRequestId: params.operationRequestId,
      cancellationRequestId: params.requestId, expectedArgumentsHash: params.argumentsHash,
      expectedTaskRevision: params.expectedRevision });
    return { ...this.read({ id: task.id }), cancellation };
  }

  rebase(params, context) {
    if (!this.hubMcpService) throw new Error("Перебазирование задачи недоступно");
    return this.hubMcpService.rebaseDesktopTask(params, context);
  }

  moveColumn(params) {
    return this.#mutate(() => this.taskBoard.moveColumn(params));
  }

  moveWorkspace(params) {
    const workspaceId = String(params.workspaceId ?? "").trim();
    const beforeWorkspaceId = String(params.beforeWorkspaceId ?? "").trim();
    return this.moveColumn({
      columnId: `workspace:${workspaceId}`,
      beforeColumnId: beforeWorkspaceId ? `workspace:${beforeWorkspaceId}` : null,
    });
  }

  updateColumnComment(params) {
    return this.#mutate(() => {
      const columnId = String(params.columnId ?? "").trim();
      if (columnId === "notes") return this.taskBoard.setNotesComment(params);
      if (!columnId.startsWith("workspace:")) throw new Error("Колонка не найдена");
      return this.workspaceCatalog.updateWorkspaceComment(columnId.slice(10), params.comment);
    });
  }

  async complete(params, context = {}) {
    if (!this.taskLifecycle) throw new Error("Task lifecycle service is unavailable");
    const operationId = String(params.operationId ?? context.commandId ?? "").trim();
    const parameters = {
      confirm_cleanup: params.confirmCleanup ?? Boolean(params.expectedCleanupToken),
      expected_cleanup_token: params.expectedCleanupToken ?? null,
      completion_mode: params.completionMode === "archive" || params.retainArtifacts === true ? "archive" : "close",
      ...(params.retainArtifacts === true ? { retain_artifacts: true } : {}),
    };
    const run = () => this.taskLifecycle.complete({
      taskId: params.id, operationId,
      confirmCleanup: parameters.confirm_cleanup,
      expectedCleanupToken: parameters.expected_cleanup_token,
      ...(parameters.completion_mode ? {
        completionMode: parameters.completion_mode, retainArtifacts: parameters.retain_artifacts,
        originalArguments: { request_id: operationId, task_id: params.id, ...parameters },
      } : {}),
    });
    if (context.taskOperationReceipt && this.hubMcpService) return this.hubMcpService.runDesktopTaskOperation(
      this.taskBoard.task(params.id), operationId, null, run,
      { receiptOnly: true, toolName: "hub_task_complete", parameters });
    const result = await run();
    return { ...await this.snapshot({ refresh: true }), lifecycleResult: result };
  }

  async remove(params, context = {}) {
    if (!this.taskLifecycle) throw new Error("Task lifecycle service is unavailable");
    const operationId = String(params.operationId ?? context.commandId ?? "").trim();
    const run = () => this.taskLifecycle.delete({
      taskId: params.id, operationId,
      confirmCleanup: params.confirmCleanup ?? Boolean(params.expectedCleanupToken),
      expectedCleanupToken: params.expectedCleanupToken ?? null,
    });
    if (context.taskOperationReceipt && this.hubMcpService) return this.hubMcpService.runDesktopTaskOperation(
      this.taskBoard.task(params.id), operationId, null, run,
      { receiptOnly: true, toolName: "hub_task_delete", parameters: { confirm_cleanup: params.confirmCleanup ?? Boolean(params.expectedCleanupToken),
        expected_cleanup_token: params.expectedCleanupToken ?? null } });
    const result = await run();
    return { ...await this.snapshot({ refresh: true }), lifecycleResult: result };
  }

  async start(params, context = {}) {
    const result = await this.taskLauncher.start({
      ...params,
      launchRequestId: String(params.launchRequestId ?? params.clientUserMessageId ?? "").trim() || randomUUID(),
    }, context);
    return {
      ...await this.snapshot({ refresh: true }),
      startedBoardTask: result.startedBoardTask,
      ...(result.assignment ? { taskAssignment: result.assignment } : {}),
    };
  }
}
