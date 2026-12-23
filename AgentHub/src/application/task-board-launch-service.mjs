import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import process from "node:process";

import { assertTaskStage } from "../domain/task-agreement.mjs";
import { TaskBoardTargetChangedError, TaskLifecycleBeginRejectedError, taskDisplayText, taskDisplayTitle } from "../domain/task-board-task.mjs";
import { taskProjectRoot } from "../domain/task-project-root.mjs";

function requiredMethod(value, name) {
  if (typeof value?.[name] !== "function") throw new TypeError(`${name} is required`);
}

function plannedStreamId(taskId, requestId) {
  const fingerprint = createHash("sha256").update(`${taskId}\0${requestId}`).digest("hex").slice(0, 32);
  return `task-launch-${fingerprint}`;
}

function samePath(left, right) {
  const first = path.resolve(String(left ?? ""));
  const second = path.resolve(String(right ?? ""));
  return process.platform === "win32" ? first.toLowerCase() === second.toLowerCase() : first === second;
}

export class TaskBoardLaunchService {
  #inFlightStarts = new Set();

  constructor({
    taskBoard, workspaceCatalog, dispatchCommand, sendMessage, taskGitWorkspaces = null,
    activeRuns = () => [], deferredInputs = () => [], recordEvent = null, logger = console,
  } = {}) {
    requiredMethod(taskBoard, "task");
    requiredMethod(taskBoard, "admitPreparedStart");
    requiredMethod(taskBoard, "markStarted");
    requiredMethod(workspaceCatalog, "workspace");
    requiredMethod(workspaceCatalog, "stream");
    requiredMethod(workspaceCatalog, "activeThread");
    if (typeof dispatchCommand !== "function") throw new TypeError("dispatchCommand is required");
    if (typeof sendMessage !== "function") throw new TypeError("sendMessage is required");
    this.taskBoard = taskBoard;
    this.workspaceCatalog = workspaceCatalog;
    this.dispatchCommand = dispatchCommand;
    this.sendMessage = sendMessage;
    this.taskGitWorkspaces = taskGitWorkspaces;
    this.activeRuns = activeRuns;
    this.deferredInputs = deferredInputs;
    this.recordEvent = typeof recordEvent === "function" ? recordEvent : null;
    this.logger = logger;
  }

  #mutation(operation, requestId) {
    void requestId;
    return Promise.resolve().then(operation);
  }

  #executorBusy(streamId) {
    if (!streamId) return false;
    const belongs = input => String(input?.streamId ?? "").trim() === streamId
      || Boolean(input?.provider && input?.threadId
        && this.workspaceCatalog.resolveThread?.({ provider: input.provider, threadId: input.threadId })?.streamId === streamId);
    return this.activeRuns().some(belongs) || this.deferredInputs().some(belongs);
  }

  #assertHandoffAvailable(task) {
    if (task.assignedStartPending
        && (this.#inFlightStarts.has(task.id) || this.#executorBusy(task.startHandoffStreamId))) {
      throw new TaskLifecycleBeginRejectedError("Прежний Stream ещё работает или имеет очередь задач");
    }
  }

  async start(params, context = {}) {
    const task = this.taskBoard.task(params.id);
    assertTaskStage(task);
    const launchRequestId = String(params.launchRequestId ?? "").trim();
    if (!launchRequestId) throw new Error("Task launch requires a durable launch request identity");
    const workspaceId = String(params.workspaceId ?? task.workspaceId ?? "").trim();
    const workspace = this.workspaceCatalog.workspace(workspaceId);
    if (!workspace || task.workspaceId !== workspace.id) {
      throw new Error("Сначала перенесите задачу в Workspace");
    }
    const requestedStreamId = String(params.streamId ?? "").trim();
    const requestedStreamName = String(params.streamName ?? "").trim();
    if (requestedStreamId && requestedStreamName) {
      throw new Error("Выберите существующий Stream или создайте новый, но не оба сразу");
    }
    const requestedStream = requestedStreamId ? this.workspaceCatalog.stream(requestedStreamId) : null;
    if (requestedStreamId && (!requestedStream || requestedStream.workspaceId !== workspace.id)) {
      throw new Error("Stream не найден в выбранном Workspace");
    }
    const reassign = params.reassign === true;
    if (reassign) return this.#reassign(task, workspace, requestedStreamId, requestedStreamName, launchRequestId, params, context);
    if (params.expectedRevision != null && task.startRequestId === launchRequestId && task.startEffectState === "completed"
        && task.status === "started" && task.streamId === requestedStreamId) {
      const target = this.workspaceCatalog.activeThread(requestedStreamId);
      return { task, target: { streamId: requestedStreamId, provider: target?.provider ?? params.provider,
        threadId: target?.threadId ?? null }, delivery: null, gitWorkspace: null,
        startedBoardTask: { id: task.id, streamId: requestedStreamId } };
    }
    if (params.expectedRevision != null && task.startRequestId !== launchRequestId
        && params.expectedRevision !== task.revision) {
      throw new TaskLifecycleBeginRejectedError("Task launch revision conflict");
    }
    if (task.assignedStartPending && (!requestedStreamId || task.streamId !== requestedStreamId
        || task.status === "done" || task.workflowStatus === "done")) {
      throw new TaskLifecycleBeginRejectedError("Start must use the current Task assignment");
    }
    this.#assertHandoffAvailable(task);
    const streamSettings = requestedStream ? requestedStream.settings : params.settings;
    const provider = params.provider || (requestedStream && this.workspaceCatalog.activeThread(requestedStreamId)?.provider)
      || streamSettings?.provider || "codex";
    const explicitCodexDirectory = provider === "codex" ? String(streamSettings?.workingDirectory ?? "").trim() : "";
    const sourceRoot = explicitCodexDirectory || taskProjectRoot({
      workspace, stream: provider === "opencode" ? { settings: streamSettings } : requestedStream,
    });
    if (provider === "opencode" && this.taskGitWorkspaces?.worktreeTaskScope?.(sourceRoot)) {
      throw new TaskLifecycleBeginRejectedError("Выбери постоянную рабочую папку OpenCode в настройках потока");
    }
    const gitWorkspace = task.agreement?.stage !== "specification" && this.taskGitWorkspaces && sourceRoot
      ? await this.taskGitWorkspaces.prepare({
          taskId: task.id, taskNumber: task.taskNumber, projectRoot: sourceRoot,
          validateOwner: () => this.taskBoard.assertTaskWorkOpen?.(task.id),
        })
      : null;
    const launchParams = {
      ...params,
      ...(explicitCodexDirectory || gitWorkspace ? {
        workingDirectory: provider === "opencode" ? sourceRoot : explicitCodexDirectory || gitWorkspace.projectRoot,
      } : {}),
    };
    if (requestedStreamId && this.#openCodeRebindBusy(requestedStreamId, launchParams.workingDirectory, gitWorkspace)) {
      throw new TaskLifecycleBeginRejectedError("Поток назначения ещё выполняет ход или имеет очередь задач");
    }
    return this.#resumeDurableLaunch({
      task, workspace, requestedStreamId, requestedStreamName, launchRequestId,
      params: launchParams, gitWorkspace, context, reassign,
    });
  }

  async #reassign(task, workspace, requestedStreamId, requestedStreamName, requestId, params, context) {
    const streamId = requestedStreamId || plannedStreamId(task.id, requestId);
    const assigned = await this.taskBoard.reassignCard({
      id: task.id, workspaceId: workspace.id, streamId, operationId: requestId,
      expectedRevision: params.expectedRevision ?? task.revision,
      argumentsHash: context.admissionReceipt?.argumentsHash ?? null,
      previousAvailable: params.allowAutomaticLaunch !== false && Boolean(task.streamId && this.workspaceCatalog.stream(task.streamId))
        && !this.#executorBusy(task.startHandoffStreamId ?? task.streamId),
      ...(!requestedStreamId ? { newStream: {
        name: (requestedStreamName || taskDisplayText(task)).slice(0, 80), settings: params.settings ?? {},
      } } : {}),
    });
    const reply = {
      task: assigned.task, previousStreamId: assigned.previousStreamId,
      assignment: { requestId, launchStatus: assigned.replayed ? "unconfirmed"
        : assigned.previousStreamId === streamId ? "unchanged" : "separate-start" },
      target: { streamId, provider: params.provider, threadId: null },
      delivery: null, gitWorkspace: null,
    };
    // The assignment is already durable. Retrying its receipt must never admit
    // a second launch, including after a later reassignment or an archive.
    if (assigned.replayed || assigned.previousStreamId === streamId) return reply;
    const stillAssigned = () => {
      const live = this.taskBoard.task(task.id);
      const destination = this.workspaceCatalog.stream(streamId);
      return live.revision === assigned.task.revision && live.streamId === streamId
        && destination?.workspaceId === workspace.id && destination.archivedAtMs == null;
    };
    const heldByStreamId = assigned.task.startHandoffStreamId ?? assigned.previousStreamId;
    const message = String(params.message ?? "");
    try {
      if (assigned.launchAllowed && stillAssigned()
          && !this.#inFlightStarts.has(task.id) && !this.#executorBusy(heldByStreamId)) {
        const launched = await this.start({
          ...params, id: task.id, workspaceId: workspace.id, streamId, streamName: null,
          reassign: false, expectedRevision: assigned.task.revision,
        }, context);
        return { ...reply, ...launched, assignment: { requestId, launchStatus: "submitted" } };
      }
      if (!stillAssigned() || !message.trim()) return reply;
      const target = this.workspaceCatalog.activeThread(streamId);
      if (!target) return { ...reply, assignment: { ...reply.assignment, messageStatus: "requires-thread" } };
      const configuredDirectory = taskProjectRoot({ workspace, stream: this.workspaceCatalog.stream(streamId) });
      const exactOpenCodeTarget = target.provider === "opencode" && Boolean(configuredDirectory);
      if (exactOpenCodeTarget && !samePath(target.projectRoot, configuredDirectory)) {
        return { ...reply, target, assignment: { ...reply.assignment, messageStatus: "requires-worktree-start" } };
      }
      if (!stillAssigned()) return reply;
      try {
        const delivery = await this.#send(assigned.task, target, params, requestId, context, "context", exactOpenCodeTarget);
        return { ...reply, target, delivery };
      } catch (error) {
        if (!(error instanceof TaskBoardTargetChangedError) || !exactOpenCodeTarget) throw error;
        return { ...reply, assignment: { ...reply.assignment, messageStatus: "target-changed" } };
      }
    } catch (error) {
      return { ...reply, assignment: { requestId, launchStatus: "unconfirmed",
        error: String(error?.message ?? error).slice(0, 500) } };
    }
  }

  async #resumeDurableLaunch({
    task, workspace, requestedStreamId, requestedStreamName, launchRequestId, params, gitWorkspace, context, reassign,
  }) {
    if (typeof this.taskBoard.prepareStart !== "function" || typeof this.taskBoard.cancelPreparedStart !== "function") {
      throw new Error("Task board does not support durable launch reconciliation");
    }
    if (requestedStreamId) {
      const requestedStream = this.workspaceCatalog.stream(requestedStreamId);
      if (!requestedStream || requestedStream.workspaceId !== workspace.id) {
        throw new Error("Stream не найден в выбранном Workspace");
      }
    }
    const streamId = requestedStreamId || plannedStreamId(task.id, launchRequestId);
    const streamName = requestedStreamId ? null : (requestedStreamName || taskDisplayText(task)).slice(0, 80);
    const attemptId = randomUUID();
    this.#assertHandoffAvailable(task);
    const prepared = await this.#mutation(() => this.taskBoard.prepareStart({
      id: task.id,
      workspaceId: workspace.id,
      streamId,
      streamName,
      requestId: launchRequestId,
      reassign,
      expectedRevision: task.revision,
    }), launchRequestId);
    const admitted = await this.#mutation(() => this.taskBoard.admitPreparedStart({
      id: prepared.id,
      requestId: launchRequestId,
      attemptId,
      expectedRevision: prepared.revision,
    }), launchRequestId);
    const assertLaunchOwner = () => {
      const live = this.taskBoard.task(task.id);
      if (live.startRequestId !== launchRequestId || live.revision !== admitted.revision) {
        throw new Error("Task launch ownership changed");
      }
    };
    assertLaunchOwner();
    let stream = this.workspaceCatalog.stream(streamId);
    if (!stream) {
      try {
        if (typeof this.workspaceCatalog.createStream !== "function") {
          throw new Error("Workspace catalog cannot create a planned Stream");
        }
        stream = await this.workspaceCatalog.createStream({
          id: streamId,
          workspaceId: workspace.id,
          name: admitted.startStreamName || streamName,
          settings: params.settings ?? {},
        });
      } catch (error) {
        if (!this.workspaceCatalog.stream(streamId)) {
          await this.#mutation(
            () => this.taskBoard.cancelPreparedStart({
              id: task.id,
              requestId: launchRequestId,
              reassign,
              attemptId,
              expectedRevision: admitted.revision,
            }),
            launchRequestId,
          );
        }
        throw error;
      }
    }
    if (stream.workspaceId !== workspace.id) throw new Error("Stream не найден в выбранном Workspace");
    assertLaunchOwner();
    const clientTraceId = String(params.clientUserMessageId ?? context.commandId ?? "").trim()
      || `board-task:${task.id}:${launchRequestId}`;
    if (this.#openCodeRebindBusy(stream.id, params.workingDirectory, gitWorkspace)) {
      await this.#mutation(() => this.taskBoard.cancelPreparedStart({
        id: admitted.id, requestId: launchRequestId, attemptId, expectedRevision: admitted.revision,
      }), launchRequestId);
      throw new TaskLifecycleBeginRejectedError("Поток назначения ещё выполняет ход или имеет очередь задач");
    }
    const target = await this.#selectTarget(admitted, workspace, stream, params, { ...context, clientTraceId }, gitWorkspace);
    assertLaunchOwner();
    if (admitted.assignedStartPending
        && (this.#inFlightStarts.has(task.id) || this.#executorBusy(admitted.startHandoffStreamId))) {
      await this.#mutation(() => this.taskBoard.cancelPreparedStart({
        id: admitted.id, requestId: launchRequestId, attemptId, expectedRevision: admitted.revision,
      }), launchRequestId);
      throw new TaskLifecycleBeginRejectedError("Прежний Stream ещё работает или имеет очередь задач");
    }
    this.#inFlightStarts.add(task.id);
    let delivery;
    try {
      const exactOpenCodeTarget = target.provider === "opencode" && Boolean(gitWorkspace?.projectRoot);
      const openCodeTaskStart = exactOpenCodeTarget
        ? { taskId: task.id, requestId: launchRequestId, threadId: target.threadId, projectRoot: gitWorkspace.projectRoot }
        : null;
      delivery = await this.#send(admitted, target, params, launchRequestId, context, "start",
        exactOpenCodeTarget, openCodeTaskStart);
    } finally {
      this.#inFlightStarts.delete(task.id);
    }
    const started = await this.#mutation(() => this.taskBoard.markStarted({
      id: admitted.id,
      workspaceId: workspace.id,
      streamId: target.streamId,
      requestId: launchRequestId,
      attemptId,
      ...(admitted.revision == null ? {} : { expectedRevision: admitted.revision }),
    }), launchRequestId);
    return {
      task: started,
      target,
      delivery,
      gitWorkspace,
      startedBoardTask: { id: started.id, streamId: target.streamId },
    };
  }

  async #selectTarget(task, workspace, stream, params, context, gitWorkspace) {
    let target = this.workspaceCatalog.activeThread(stream.id);
    const provider = params.provider || target?.provider || stream.settings?.provider;
    const taskBoardOpenCode = provider === "opencode" && Boolean(gitWorkspace?.projectRoot);
    const selectionContext = taskBoardOpenCode ? { ...context, taskBoardOpenCode } : context;
    const configuredCodex = provider === "codex" && Boolean(stream.settings?.workingDirectory?.trim());
    if (target && (!taskBoardOpenCode || target.provider === provider)
        && (configuredCodex ? target.provider === provider
          : !params.workingDirectory || samePath(target.projectRoot, params.workingDirectory))) {
      target = {
        streamId: stream.id,
        provider: target.provider,
        threadId: target.threadId,
        projectRoot: target.projectRoot,
      };
      await this.dispatchCommand("task.select", { taskTitle: workspace.name }, selectionContext, { target });
    } else {
      const created = await this.dispatchCommand("task.create", {
        provider,
        streamId: stream.id,
        taskId: task.id,
        taskNumber: task.taskNumber,
        ...(taskBoardOpenCode ? { clientTraceId: context.clientTraceId } : {}),
        ...(params.settings ? { settings: taskBoardOpenCode
          ? { ...params.settings, workingDirectory: stream.settings?.workingDirectory ?? "" }
          : params.settings } : {}),
        ...(params.workingDirectory ? {
          workingDirectory: params.workingDirectory,
          ...(configuredCodex || taskBoardOpenCode ? {} : { handoffReason: "Task Git worktree" }),
        } : {}),
      }, selectionContext);
      target = created.createdTask;
    }
    if (taskBoardOpenCode && (target?.provider !== provider
        || !target.threadId || target.streamId !== stream.id
        || !samePath(target.projectRoot, params.workingDirectory))) {
      throw new Error("OpenCode не подтвердил постоянную рабочую папку потока");
    }
    return target;
  }

  #openCodeRebindBusy(streamId, workingDirectory, gitWorkspace) {
    if (!gitWorkspace?.projectRoot) return false;
    const current = this.workspaceCatalog.activeThread(streamId);
    return current?.provider === "opencode" && !samePath(current.projectRoot, workingDirectory)
      && this.#executorBusy(streamId);
  }

  #send(task, target, params, requestId, context, intent, exactOpenCodeTarget, openCodeTaskStart = null) {
    const analysis = task.agreement?.stage === "specification";
    const instruction = analysis
      ? "Только анализ. Прочитай #/context/rule/builtin-task-specification через hub_rule_read. Подготовь постановку через hub_task_update, согласуй её с пользователем до реализации. До согласования не вызывай Claim и не меняй файлы."
      : task.agreement ? "Следуй согласованным требованиям и постановке из hub_task_get. До отступления согласуй изменение по #/context/rule/builtin-task-specification через hub_rule_read." : "";
    return this.sendMessage({
      text: [instruction, String(params.message ?? "")].filter(Boolean).join("\n\n"),
      displayText: `Task: ${taskDisplayTitle(task)}`,
      taskReferences: [{ taskId: task.id, intent: analysis ? "context" : intent }],
      streamId: target.streamId,
      provider: target.provider,
      threadId: target.threadId,
      projectRoot: target.projectRoot,
      clientUserMessageId: String(params.clientUserMessageId ?? context?.commandId ?? "").trim()
        || `board-task:${task.id}:${requestId}`,
      followUpMode: exactOpenCodeTarget ? "queue" : String(params.followUpMode ?? "").trim(),
    }, exactOpenCodeTarget ? { ...context, taskBoardLaunchTarget: target, openCodeTaskStart } : context);
  }
}
