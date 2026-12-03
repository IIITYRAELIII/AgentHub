import { emptyTokenUsage, formatTurnTokenUsage } from "../../domain/token-usage.mjs";
import { normalizedCompletion, turnEndKey } from "../../application/turn-end-notifications.mjs";
import { conciseTurnTitle } from "../../application/turn-title.mjs";
import { codexTerminalTraceInput, measureCodexTerminalPhase } from "./codex-terminal-trace.mjs";

function exactRunChangedFiles(run) {
  if (run?.rolloutChangeTrackingKnown !== true) return [];
  return [...new Set(Array.isArray(run.rolloutChangedFiles) ? run.rolloutChangedFiles : [])]
    .sort((left, right) => left.localeCompare(right));
}

function preferredResponseAnnotationReferences(primary, fallback) {
  if (Array.isArray(primary) && primary.length) return primary;
  return Array.isArray(fallback) ? fallback : [];
}

function exactTerminalCompletion(existing, incoming) {
  if (!existing) return incoming;
  return {
    ...existing,
    ...incoming,
    responseAnnotationReferences: preferredResponseAnnotationReferences(
      incoming.responseAnnotationReferences,
      existing.responseAnnotationReferences,
    ),
    responseAttachments: incoming.responseAttachments.length
      ? incoming.responseAttachments
      : existing.responseAttachments ?? [],
  };
}

export class CodexRunFinalizer {
  constructor({
    turnStarts,
    notifications,
    discardContextCompaction,
    finalizeRunDelivery,
    refreshTaskDiff,
    runTitle,
    currentChatId,
    defaultNotificationChatId,
    saveState,
    commandTrace = null,
    commitTerminal,
    deliverTerminal,
    markRunCompleted,
    completeRun,
    resolveTerminalAttachments = async () => [],
    readGeneratedImages = () => null,
    repairTerminalAttachments,
    formatUsage = formatTurnTokenUsage,
    titleForAnswer = conciseTurnTitle,
    logger = console,
  }) {
    this.turnStarts = turnStarts;
    this.notifications = notifications;
    this.discardContextCompaction = discardContextCompaction;
    this.finalizeRunDelivery = finalizeRunDelivery;
    this.refreshTaskDiff = refreshTaskDiff;
    this.runTitle = runTitle;
    this.currentChatId = currentChatId;
    this.defaultNotificationChatId = defaultNotificationChatId;
    this.saveState = saveState;
    this.commandTrace = commandTrace;
    this.commitTerminal = commitTerminal;
    this.deliverTerminal = deliverTerminal;
    this.markRunCompleted = markRunCompleted;
    this.completeRun = completeRun;
    this.resolveTerminalAttachments = resolveTerminalAttachments;
    this.readGeneratedImages = readGeneratedImages;
    this.repairTerminalAttachments = repairTerminalAttachments;
    this.formatUsage = formatUsage;
    this.titleForAnswer = titleForAnswer;
    this.logger = logger;
  }

  async finalize(run, {
    answer,
    turnId: completedTurnId = run?.turnId,
    status = "completed",
    tracker = { usage: emptyTokenUsage(), reported: false },
    forceSpeechButton = false,
    deliver,
    silent = false,
    description = "финальный ответ Codex",
    emptyFinal = null,
  } = {}) {
    if (await measureCodexTerminalPhase(
      this.commandTrace, run, completedTurnId, "codex-terminal-finalizer-check-internal",
      () => this.discardContextCompaction(run, completedTurnId),
    )) return null;
    if (!run || !completedTurnId) {
      return this.finalizeRunDelivery(run, {
        answer,
        forceSpeechButton,
        deliver,
        silent,
        description,
      });
    }
    const startKey = turnEndKey({
      provider: "codex",
      threadId: run.threadId,
      turnId: completedTurnId,
    });
    const turnStart = this.turnStarts.get(startKey);
    if (turnStart) {
      run.gitBaseline = turnStart.gitBaseline ?? run.gitBaseline;
      run.startedAt = turnStart.startedAt || run.startedAt;
      run.promptPreview = turnStart.prompt || run.promptPreview;
    }
    if (run.rolloutChangeTrackingKnown !== true) {
      await measureCodexTerminalPhase(
        this.commandTrace, run, completedTurnId, "codex-terminal-git-diff",
        () => this.refreshTaskDiff(run),
      ).catch((error) => {
        this.logger.error(`Cannot capture changed files for turn ${completedTurnId}:`, error.message);
      });
    }
    const identity = {
      provider: "codex",
      threadId: run.threadId,
      turnId: completedTurnId,
    };
    const existingCompletion = this.notifications.get(identity);
    const workerTrace = this.commandTrace
      && codexTerminalTraceInput(run, completedTurnId, "codex-terminal-attachment-rollout");
    const onRolloutTiming = workerTrace ? ({ queueDepth, queueWaitMs, readMs, returnMs, elapsedMs }, outcome) => {
      this.commandTrace.recordBestEffort({
        ...workerTrace, outcome, queueDepth,
        monotonicDurationMs: elapsedMs ?? ((queueWaitMs ?? 0) + (readMs ?? 0) + (returnMs ?? 0)),
        metadata: { ...workerTrace.metadata, queueWaitMs, readMs, returnMs },
      });
    } : undefined;
    const lookupTrace = workerTrace && { ...workerTrace, stage: "codex-terminal-attachment-lookup" };
    const onRolloutLookup = lookupTrace ? async (lookup) => {
      const start = performance.now();
      let outcome = "failed";
      try {
        const rolloutPath = await lookup();
        outcome = rolloutPath ? "succeeded" : "unknown";
        return rolloutPath;
      } finally {
        const elapsed = performance.now() - start;
        if (outcome !== "succeeded" || elapsed >= 50) this.commandTrace.recordBestEffort({
          ...lookupTrace, outcome, monotonicDurationMs: elapsed,
        });
      }
    } : undefined;
    const verifyAttachments = emptyFinal?.mayHaveAttachments === true;
    const skipAttachmentProbe = emptyFinal?.mayHaveAttachments === false && !tracker.imageGenerationCount
      && !run.generatedImageSources?.length;
    const resolveAttachments = (foreground = true) => measureCodexTerminalPhase(
      this.commandTrace, run, completedTurnId, "codex-terminal-attachments",
      () => this.resolveTerminalAttachments(run, completedTurnId, {
        foreground, onRolloutTiming, onRolloutLookup, imageGenerationCount: tracker.imageGenerationCount,
        verifySnapshotCompleteness: !foreground && verifyAttachments,
      }),
    );
    const captured = status === "completed" ? this.readGeneratedImages(run, completedTurnId) : null;
    const responseAttachments = captured?.attachments ?? (skipAttachmentProbe ? [] : await resolveAttachments());
    let generated = captured;
    if (verifyAttachments) {
      if (captured) generated = { ...captured, complete: false };
      else if (run.generatedImageSources?.some((source) => source.type === "generated-path")) {
        generated = { complete: false, expectedCount: responseAttachments.length };
      }
    }
    run.responseAttachments = responseAttachments;
    const responseAnnotationReferences = preferredResponseAnnotationReferences(
      tracker.responseAnnotationReferences,
      run.responseAnnotationReferences,
    );
    const completionInput = {
      ...identity,
      streamId: run.streamId ?? null,
      projectRoot: run.projectRoot,
      taskTitle: this.runTitle(run),
      chatId: run.chatId ?? this.currentChatId() ?? this.defaultNotificationChatId(),
      status,
      usage: tracker.usage,
      usageReported: tracker.reported === true,
      imageGenerationCount: tracker.imageGenerationCount ?? 0,
      estimatedCredits: tracker.estimatedCredits ?? 0,
      estimateKind: tracker.estimateKind ?? "",
      limitSamples: tracker.limitSamples,
      model: tracker.model ?? run.modelId ?? "",
      serviceTier: tracker.serviceTier ?? run.serviceTier ?? "default",
      startedAt: run.startedAt,
      operationKind: "user-turn",
      prompt: run.promptPreview,
      rawPrompt: run.rawPrompt ?? run.promptPreview,
      clientUserMessageId: run.clientUserMessageId ?? null,
      messageOrigin: run.messageOrigin ?? null,
      userMessages: run.userMessages,
      finalAnswer: String(answer ?? "").trim(),
      responseAnnotationReferences,
      responseAttachments,
      changedFiles: exactRunChangedFiles(run),
      diff: run.latestDiff ?? "",
      gitBaseline: run.gitBaseline ?? null,
      skillsUsed: tracker.toolMetricsKnown === true ? tracker.skillsUsed ?? [] : run.skillsUsed ?? [],
      mcpCalls: tracker.toolMetricsKnown === true ? tracker.mcpCalls ?? [] : run.mcpCalls ?? [],
      toolMetricsKnown: tracker.toolMetricsKnown === true || run.toolMetricsKnown === true,
    };
    const completion = this.notifications.recordCompletion(completionInput)
      ?? normalizedCompletion({
        ...exactTerminalCompletion(existingCompletion, completionInput),
        completedAt: existingCompletion?.completedAt ?? "",
      });
    const visibleAnswer = String(completion.finalAnswer ?? answer ?? "").trim();
    const resolvedTracker = {
      usage: completion.usage,
      reported: completion.usageReported,
      estimatedCredits: completion.estimatedCredits,
      model: completion.model,
      serviceTier: completion.serviceTier,
      completedAt: completion.completedAt,
    };
    const shouldDeliver = deliver ?? (run.telegramDeliveryRequested !== false);
    const message = [visibleAnswer, this.formatUsage(resolvedTracker)].filter(Boolean).join("\n\n");
    const telegramRequested = shouldDeliver && Number.isSafeInteger(completion.chatId) && completion.chatId !== 0;
    let committed;
    try {
      committed = await this.commitTerminal(completion, {
        run,
        channelIntents: {
          telegram: {
            requested: telegramRequested,
            run: {
              id: run.id ?? null,
              streamId: run.streamId ?? null,
              provider: "codex",
              projectRoot: run.projectRoot,
              threadId: run.threadId,
              turnId: completedTurnId,
              taskTitle: completion.taskTitle,
              chatId: completion.chatId,
              modelId: run.modelId ?? null,
              serviceTier: run.serviceTier ?? null,
              finishedProgressMessageIds: [...(run.finishedProgressMessageIds ?? [])],
            },
            answer: visibleAnswer,
            message,
            speechText: visibleAnswer,
            forceSpeechButton,
            silent,
            description,
          },
        },
      });
    } catch (error) {
      // The exact provider terminal is replayable by the existing observation
      // and audit owners. Keep the run eligible for that replay if durability
      // is temporarily unavailable; a one-shot event must not strand the lane
      // forever in the intermediate `finishing` state.
      if (run.status === "finishing") {
        run.status = "running";
        await this.saveState().catch((saveError) => {
          this.logger.error(
            `Cannot persist replayable terminal state for ${completedTurnId}:`,
            saveError.message,
          );
        });
      }
      throw error;
    }
    run.responseText = String(
      committed.terminal?.finalAnswer ?? completion.finalAnswer ?? answer ?? "",
    ).trim();
    run.responseAnnotationReferences = structuredClone(
      preferredResponseAnnotationReferences(
        completion.responseAnnotationReferences,
        run.responseAnnotationReferences,
      ),
    );
    run.terminalRevision = Number(committed.terminal?.terminalRevision) || null;
    const releaseTrace = codexTerminalTraceInput(run, completedTurnId, "terminal-prepare-admission-release")
      ?? { commandId: completion.clientUserMessageId, transport: "server-runtime", metadata: identity };
    const measureRelease = (stage, operation) => this.commandTrace?.measureBestEffort?.({
      ...releaseTrace,
      stage,
      metadata: { ...releaseTrace.metadata, terminalRevision: run.terminalRevision },
    }, operation) ?? operation();
    await measureRelease("terminal-prepare-admission-release", () => this.markRunCompleted(run));
    this.turnStarts.delete(startKey);
    // The durable terminal owns delivery retries. Release admission and start
    // reserved post-turn maintenance before optional outbox materialization.
    await measureRelease("terminal-admission-release", () => this.completeRun(run));
    const expectedImages = generated && Math.max(generated.expectedCount, tracker.imageGenerationCount || 0,
      run.generatedImageSources?.length || 0);
    const needsRollout = generated && (!generated.complete || generated.expectedCount < expectedImages);
    if (generated && (needsRollout || responseAttachments.length < expectedImages) && this.repairTerminalAttachments) {
      // The exact native item owns the early import. An unfinished copy can
      // enrich the same durable final without delaying text or admission.
      void measureCodexTerminalPhase(this.commandTrace, run, completedTurnId, "codex-image-terminal-enrichment",
        async () => {
          const available = generated.finish ? await generated.finish() : responseAttachments;
          const fallback = needsRollout || available.length < expectedImages ? await resolveAttachments(false) : [];
          const attachments = [...new Map([...fallback, ...available]
            .filter((attachment) => !attachment.missing).map((attachment) => [attachment.id, attachment])).values()];
          if (attachments.length) await this.repairTerminalAttachments(identity, {
            expectedCount: Math.max(expectedImages, attachments.length),
            resolveAttachments: () => attachments,
          });
        }).catch(() => this.logger.warn?.("Cannot enrich Codex ImageGen attachments for the exact terminal"));
    }
    let deliveryResult = null;
    try {
      deliveryResult = await this.deliverTerminal(committed.outbox);
    } catch (error) {
      this.logger.error(
        `Terminal revision ${committed.terminal.terminalRevision} remains pending for ${completedTurnId}:`,
        error.message,
      );
    }
    return deliveryResult?.telegram ?? deliveryResult;
  }
}
