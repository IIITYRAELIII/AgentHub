import path from "node:path";

import {
  mergedUserMessageSnapshotAuthority,
  mergeCanonicalUserMessages,
  userMessageSnapshotAuthority,
} from "../domain/canonical-user-messages.mjs";
import {
  createObservedTaskRun,
  applyObservedResponseAnnotationReferences,
  shouldDeliverObservedCompletion,
  taskRunIsActive,
  updateObservedResponse,
} from "../domain/task-runs.mjs";
import {
  normalizeTaskExecutionOwner,
  TASK_EXECUTION_OWNERS,
  taskExecutionRuntimeLabel,
} from "../domain/task-execution-owner.mjs";
import {
  consistentInterstreamRecordIdentity,
  interstreamMessageDetails,
  normalizeInterstreamClientUserMessageId,
  normalizeInterstreamOrigin,
  sameAuditedInterstreamOrigin,
  sameInterstreamOrigin,
  trustedAuditedInterstreamBodyDetails,
  trustedInterstreamMessageDetails,
} from "../domain/interstream-message.mjs";
import { TaskObserverController } from "./task-observer-controller.mjs";

function observedSnapshotIdentity(snapshot, interstreamOriginForClientMessage, knownIdentity = {}) {
  const sourceMessages = Array.isArray(snapshot?.userMessages) ? snapshot.userMessages : [];
  const rootIndex = sourceMessages.findIndex((message) => message?.role === "user");
  const sourceRootMessage = sourceMessages[rootIndex >= 0 ? rootIndex : 0] ?? null;
  const incomingIdentity = consistentInterstreamRecordIdentity({
    clientUserMessageIds: [
      snapshot?.clientUserMessageId,
      sourceRootMessage?.clientUserMessageId ?? sourceRootMessage?.clientId,
    ],
    origins: [
      snapshot?.messageOrigin ?? snapshot?.origin,
      sourceRootMessage?.origin ?? sourceRootMessage?.messageOrigin,
    ],
  });
  const knownClientUserMessageId = normalizeInterstreamClientUserMessageId(
    knownIdentity?.clientUserMessageId,
  );
  const knownOrigin = normalizeInterstreamOrigin(knownIdentity?.messageOrigin);
  const clientUserMessageId = incomingIdentity.clientUserMessageId ?? knownClientUserMessageId;
  const knownConflict = Boolean(
    incomingIdentity.conflicted
    || (incomingIdentity.clientUserMessageId
      && knownClientUserMessageId
      && incomingIdentity.clientUserMessageId !== knownClientUserMessageId)
    || (incomingIdentity.messageOrigin
      && knownOrigin
      && !sameInterstreamOrigin(incomingIdentity.messageOrigin, knownOrigin)),
  );
  if (knownConflict) {
    return {
      userMessages: sourceMessages.map((message) => ({ ...message })),
      clientUserMessageId: null,
      messageOrigin: null,
      conflicted: true,
    };
  }
  const preservedOrigin = knownOrigin && (
    !knownClientUserMessageId
    || !clientUserMessageId
    || knownClientUserMessageId === clientUserMessageId
  ) ? knownOrigin : null;
  const rawPrompt = String(snapshot?.rawPrompt ?? snapshot?.prompt ?? sourceRootMessage?.text ?? "");
  const parsedOrigin = interstreamMessageDetails(rawPrompt)?.origin ?? null;
  const durableOrigin = preservedOrigin;
  if (parsedOrigin && (
    (incomingIdentity.messageOrigin && !sameInterstreamOrigin(parsedOrigin, incomingIdentity.messageOrigin))
    || (durableOrigin && !sameInterstreamOrigin(parsedOrigin, durableOrigin))
  )) {
    return {
      userMessages: sourceMessages.map((message) => ({ ...message })),
      clientUserMessageId: null,
      messageOrigin: null,
      conflicted: true,
    };
  }
  const durableDetails = durableOrigin ? trustedInterstreamMessageDetails(rawPrompt, {
    origin: durableOrigin,
    clientUserMessageId,
  }) : null;
  const auditedOrigin = !durableDetails && clientUserMessageId
    ? interstreamOriginForClientMessage(clientUserMessageId)
    : null;
  const auditedDetails = auditedOrigin ? trustedInterstreamMessageDetails(rawPrompt, {
    origin: auditedOrigin,
    clientUserMessageId,
    audited: true,
  }) ?? trustedAuditedInterstreamBodyDetails(rawPrompt, {
    origin: auditedOrigin,
    clientUserMessageId,
  }) : null;
  const rejectedEnvelopeIdentity = Boolean(parsedOrigin && !durableDetails && !auditedDetails);
  // The audit of a decoded body proves the request, but lacks the sender model
  // captured at admission. Keep the admitted origin for that same request.
  const auditedMessageOrigin = !parsedOrigin && sameAuditedInterstreamOrigin(auditedDetails?.origin, durableOrigin)
    ? durableOrigin : auditedDetails?.origin;
  const messageOrigin = durableDetails?.origin
    ?? auditedMessageOrigin
    ?? (durableOrigin && !rawPrompt.trim().startsWith("<agent-hub-stream-message>")
      ? durableOrigin
      : null);
  const rootedMessages = rejectedEnvelopeIdentity
    ? sourceMessages.map((message) => {
      const value = { ...message };
      delete value.clientUserMessageId;
      delete value.clientId;
      delete value.origin;
      delete value.messageOrigin;
      return value;
    })
    : messageOrigin ? sourceMessages.map((message, index) => {
    if (index !== (rootIndex >= 0 ? rootIndex : 0)) return message;
    const messageClientUserMessageId = normalizeInterstreamClientUserMessageId(
      message?.clientUserMessageId ?? message?.clientId,
    );
    if (messageClientUserMessageId && messageClientUserMessageId !== clientUserMessageId) {
      return message;
    }
    return {
      ...message,
      clientUserMessageId,
      origin: messageOrigin,
    };
    }) : sourceMessages.map((message) => ({ ...message }));
  return {
    userMessages: rootedMessages,
    clientUserMessageId: rejectedEnvelopeIdentity ? null : clientUserMessageId || null,
    messageOrigin,
  };
}

export class TaskObservationService {
  constructor({
    providers,
    taskRuns,
    runCoordinator,
    findProject,
    captureJournalProjectRoot = null,
    invalidateTaskCatalog,
    syncTaskRun,
    modelLabel,
    reasoningLabels,
    noteRunActivity,
    scheduleProgressUpdate,
    setProgressStage,
    markProgressHeartbeat,
    progressHeartbeatState,
    finishProgress,
    completeRun,
    discardContextCompactionRun,
    savedLastTaskMessageRecord,
    interstreamOriginForClientMessage = () => null,
    externalPollIntervalMs,
    managedPollIntervalMs,
    now = Date.now,
    logger = console,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
  }) {
    this.providers = providers;
    this.taskRuns = taskRuns;
    this.runCoordinator = runCoordinator;
    this.findProject = findProject;
    this.captureJournalProjectRoot = captureJournalProjectRoot;
    this.invalidateTaskCatalog = invalidateTaskCatalog;
    this.syncTaskRun = syncTaskRun;
    this.modelLabel = modelLabel;
    this.reasoningLabels = reasoningLabels;
    this.noteRunActivity = noteRunActivity;
    this.scheduleProgressUpdate = scheduleProgressUpdate;
    this.setProgressStage = setProgressStage;
    this.markProgressHeartbeat = markProgressHeartbeat;
    this.progressHeartbeatState = progressHeartbeatState;
    this.finishProgress = finishProgress;
    this.completeRun = completeRun;
    this.discardContextCompactionRun = discardContextCompactionRun;
    this.savedLastTaskMessageRecord = savedLastTaskMessageRecord;
    this.interstreamOriginForClientMessage = interstreamOriginForClientMessage;
    this.now = now;
    this.logger = logger;

    this.controller = new TaskObserverController({
      canObserve: (run) => Boolean(
        run?.provider
          && this.providers.call(run.provider, "shouldObserveRun", run)
          && this.taskRuns.forTask(run) === run,
      ),
      readSnapshot: (run) => this.providers.call(run.provider, "readRunSnapshot", run),
      pollDelay: (run) => run.observer === true
        ? externalPollIntervalMs
        : managedPollIntervalMs,
      onUnknown: (run, snapshot) => this.finishUnknown(run, snapshot),
      onMissing: async (run) => {
        this.setProgressStage(run, "Ожидаю данные текущего хода…");
        if (this.markProgressHeartbeat(run, "waiting")) this.scheduleProgressUpdate(run);
      },
      onTurnChanged: async (run, turnId) => {
        if (run.exactTurnObserver === true) {
          throw new Error(`Exact Codex turn observer cannot move from ${run.turnId} to ${turnId}`);
        }
        const previousTurnId = run.turnId;
        run.turnId = turnId;
        this.taskRuns.reindex(run, { turnId: previousTurnId });
      },
      onCompleted: async (run, snapshot) => {
        if (run.observer) await this.finish(run, snapshot);
        else await this.runCoordinator.completeManaged(run, { snapshot });
      },
      onActive: (run, snapshot) => this.applyActive(run, snapshot),
      onError: async (run, error) => {
        this.logger.error(`Cannot observe ${run.provider} task ${run.threadId}:`, error.message);
        this.setProgressStage(run, `Не удалось обновить ход: ${error.message}`);
        if (this.markProgressHeartbeat(run, "error")) this.scheduleProgressUpdate(run);
      },
      setTimeoutImpl,
      clearTimeoutImpl,
    });
  }

  async create(binding, targetChatId, snapshot, turnId = null) {
    const observedIdentity = observedSnapshotIdentity(
      snapshot,
      this.interstreamOriginForClientMessage,
    );
    const executionOwner = binding.provider === "codex"
      ? snapshot.executionOwner ?? TASK_EXECUTION_OWNERS.EXTERNAL
      : TASK_EXECUTION_OWNERS.EXTERNAL;
    const project = this.findProject(binding.projectRoot);
    let journalProjectRoot = project?.path;
    if (!journalProjectRoot && this.captureJournalProjectRoot) {
      journalProjectRoot = await this.captureJournalProjectRoot(binding.projectRoot);
      const current = this.taskRuns.forTask(binding);
      if (taskRunIsActive(current) && current.provider === binding.provider
        && current.threadId === binding.threadId && (turnId == null || current.turnId === turnId)) return current;
    }
    const run = createObservedTaskRun({
      streamId: binding.streamId ?? null,
      provider: binding.provider,
      chatId: targetChatId,
      projectRoot: binding.projectRoot,
      ...(journalProjectRoot ? { journalProjectRoot } : {}),
      projectName: project?.name ?? path.basename(binding.projectRoot),
      threadId: binding.threadId,
      turnId,
      taskTitle: binding.taskTitle,
      promptPreview: snapshot.prompt ?? snapshot.userMessages?.[0]?.text ?? "",
      clientUserMessageId: observedIdentity.clientUserMessageId,
      userMessages: observedIdentity.userMessages,
      ...(observedIdentity.messageOrigin ? { messageOrigin: observedIdentity.messageOrigin } : {}),
      model: binding.provider === "codex" && snapshot.model
        ? this.modelLabel(snapshot.model)
        : null,
      modelId: null,
      reasoning: binding.provider === "codex" && snapshot.reasoningEffort
        ? this.reasoningLabels[snapshot.reasoningEffort] ?? snapshot.reasoningEffort
        : "Подключённый ход",
      reasoningId: null,
      executionOwner,
      activeTurnCount: Number(snapshot.activeTurnCount) || 1,
      appServer: binding.provider === "codex"
        ? taskExecutionRuntimeLabel(executionOwner)
        : "Внешний Claude CLI",
      collaborationMode: "default",
    }, snapshot);
    run.userMessageSnapshotAuthority = userMessageSnapshotAuthority(snapshot);
    run.gitBaseline = null;
    this.taskRuns.add(run);
    this.invalidateTaskCatalog();
    this.syncTaskRun(run, {
      active: true,
      stage: snapshot.stage,
      answer: snapshot.answer,
      activityAtMs: snapshot.activityAtMs ?? snapshot.modifiedAtMs ?? this.now(),
    });
    return run;
  }

  update(run, snapshot) {
    const observedIdentity = observedSnapshotIdentity(
      snapshot,
      this.interstreamOriginForClientMessage,
      {
        clientUserMessageId: run.clientUserMessageId,
        messageOrigin: run.messageOrigin,
      },
    );
    const previousReasoning = run.progressReasoning;
    const previousStage = run.progressStage;
    const responseChanged = updateObservedResponse(run, snapshot?.answer);
    this.providers.call(run.provider, "applyObservedSnapshot", run, snapshot);
    applyObservedResponseAnnotationReferences(run, snapshot);
    if (!run.promptPreview && snapshot?.prompt) run.promptPreview = String(snapshot.prompt);
    if (Array.isArray(snapshot?.userMessages)) {
      const currentUserMessages = run.userMessages;
      const nextAuthority = mergedUserMessageSnapshotAuthority(
        currentUserMessages,
        run,
        snapshot,
      );
      run.userMessages = mergeCanonicalUserMessages(run.userMessages, observedIdentity.userMessages, {
        currentSnapshotAuthority: userMessageSnapshotAuthority(run),
        snapshotAuthority: userMessageSnapshotAuthority(snapshot),
      });
      const first = run.userMessages[0];
      if (!run.promptPreview && first?.text) run.promptPreview = String(first.text);
      if (!observedIdentity.conflicted && !run.clientUserMessageId && first?.clientUserMessageId) {
        run.clientUserMessageId = normalizeInterstreamClientUserMessageId(first.clientUserMessageId);
      }
      run.userMessageSnapshotAuthority = nextAuthority;
    }
    if (!observedIdentity.conflicted && !run.clientUserMessageId && observedIdentity.clientUserMessageId) {
      run.clientUserMessageId = observedIdentity.clientUserMessageId;
    }
    if (!observedIdentity.conflicted && observedIdentity.messageOrigin) {
      run.messageOrigin = observedIdentity.messageOrigin;
    }
    run.progressReasoning = String(snapshot?.reasoning ?? run.progressReasoning);
    run.progressStage = String(snapshot?.stage ?? run.progressStage);
    run.activeTurnCount = Math.max(1, Number(snapshot?.activeTurnCount) || 1);
    const snapshotStartedAt = Date.parse(String(snapshot?.startedAt ?? ""));
    const runStartedAt = Date.parse(String(run.startedAt ?? ""));
    if (
      Number.isFinite(snapshotStartedAt)
      && (!Number.isFinite(runStartedAt) || snapshotStartedAt < runStartedAt)
    ) {
      run.startedAt = new Date(snapshotStartedAt).toISOString();
    }
    const activityAtMs = Number(snapshot?.activityAtMs ?? snapshot?.modifiedAtMs);
    if (Number.isFinite(activityAtMs)) this.noteRunActivity(run, activityAtMs);
    if (responseChanged || run.progressReasoning !== previousReasoning || run.progressStage !== previousStage) {
      this.noteRunActivity(run);
    }
    this.scheduleProgressUpdate(run);
    return responseChanged;
  }

  async finish(run, snapshot) {
    if (this.taskRuns.forTask(run) !== run) return;
    const completedTurnId = snapshot?.turnId ?? run.turnId;
    if (await this.discardContextCompactionRun(run, completedTurnId)) return;
    const tracker = snapshot?.tokenTracker ?? null;
    this.update(run, snapshot);
    const savedRecord = this.savedLastTaskMessageRecord(run);
    const exactCompletedTurnId = String(completedTurnId ?? "").trim();
    const savedAnswer = exactCompletedTurnId
      && String(savedRecord?.turnId ?? "").trim() === exactCompletedTurnId
      ? String(savedRecord?.text ?? "").trim()
      : "";
    const answer = String(snapshot?.answer ?? "").trim()
      || savedAnswer
      || "Ход завершён без текстового ответа.";
    const deliver = shouldDeliverObservedCompletion(
      run,
      answer,
      savedRecord,
    );
    await this.finishProgress(run, snapshot?.stage ?? "Поток завершён.");
    await this.runCoordinator.completeObserved(run, {
      snapshot,
      answer,
      deliver,
      completedTurnId,
      tracker,
    });
  }

  async finishUnknown(run, snapshot) {
    if (this.taskRuns.forTask(run) !== run) return;
    const providerName = this.providers.get(run.provider).name;
    const activityAtMs = Number(snapshot?.activityAtMs);
    const idleMinutes = Number.isFinite(activityAtMs)
      ? Math.max(1, Math.round((this.now() - activityAtMs) / 60_000))
      : null;
    const stage = idleMinutes
      ? `Активность ${providerName} неизвестна: нет новых событий ${idleMinutes} мин.`
      : `Активность ${providerName} неизвестна: новых событий нет.`;
    this.update(run, { ...snapshot, stage });
    if (run.provider === "codex") {
      return { retained: true };
    }
    await this.finishProgress(run, stage);
    await this.completeRun(run);
    this.logger.log(`${providerName} activity became unknown for ${run.threadId}`);
    return { retained: false };
  }

  async applyActive(run, snapshot) {
    run.executionOwner = run.observer === true
      ? snapshot.executionOwner ?? TASK_EXECUTION_OWNERS.EXTERNAL
      : TASK_EXECUTION_OWNERS.HUB;
    this.providers.call(run.provider, "applyActiveSnapshot", run, snapshot);
    if (Number.isFinite(Number(snapshot.activityAtMs ?? snapshot.modifiedAtMs))) {
      this.noteRunActivity(run, Number(snapshot.activityAtMs ?? snapshot.modifiedAtMs));
    }
    if (this.markProgressHeartbeat(run, this.progressHeartbeatState(run))) {
      this.scheduleProgressUpdate(run);
    }
    if (run.observer || snapshot.responseItem?.id) {
      this.update(run, snapshot);
    } else {
      const answer = String(snapshot.answer ?? "").trim();
      if (answer && answer !== run.responseText) {
        run.responseText = answer;
        this.noteRunActivity(run);
      }
      run.progressReasoning = String(snapshot.reasoning ?? run.progressReasoning);
      run.progressStage = String(snapshot.stage ?? run.progressStage);
      this.scheduleProgressUpdate(run);
    }
    applyObservedResponseAnnotationReferences(run, snapshot);
    this.syncTaskRun(run, {
      active: true,
      stage: snapshot.stage,
      answer: snapshot.responseItem?.id ? run.responseText : snapshot.answer,
      activityAtMs: snapshot.activityAtMs ?? snapshot.modifiedAtMs ?? this.now(),
    });
  }

  schedule(run) {
    this.controller.schedule(run);
  }

  poll(run) {
    return this.controller.poll(run);
  }

  pause(run) {
    this.controller.pause(run);
  }
}
