import { retargetDeferredInputAfterRotation } from "./deferred-input-store.mjs";

function normalized(value) {
  return String(value ?? "").trim();
}

function automaticReservationOwnsRun(reservation, run) {
  const ownerRunId = normalized(reservation?.ownerRunId);
  const ownerTurnId = normalized(reservation?.ownerTurnId);
  if (!ownerRunId && !ownerTurnId) return false;
  if (ownerRunId && ownerRunId !== normalized(run?.id ?? run?.runId)) return false;
  if (ownerTurnId && ownerTurnId !== normalized(run?.turnId)) return false;
  return true;
}

export function contextUsagePercent(context) {
  if (context?.usedTokens === null || context?.usedTokens === undefined
    || !Number.isFinite(Number(context.usedTokens)) || Number(context.usedTokens) < 0) return null;
  const used = Number(context.usedTokens);
  const window = Math.max(0, Number(context?.modelContextWindow) || 0);
  return window ? Math.round((used / window) * 100_000_000) / 1_000_000 : null;
}

export class StreamContextMaintenanceService {
  constructor({
    registry,
    provider,
    providers = null,
    latestContextUsage,
    waitForContextUpdate,
    workspaceCatalog,
    nameCreatedThread,
    selectionStore,
    deferredInputs,
    rekeyDeferredOccupancy,
    invalidateCatalog,
    retargetClientSelections = () => 0,
    saveState,
    scheduleDeferred = () => {},
    autoCompactEnabled = () => false,
    autoCompactThreshold = () => 75,
    autoRotateEnabled = () => false,
    autoRotateThreshold = () => 20,
    commandTrace = null,
    logger = console,
  }) {
    if (!registry?.begin || !registry?.end) throw new TypeError("stream maintenance registry is required");
    if (!provider?.start || !provider?.rotate || !provider?.rotateCompacted) {
      throw new TypeError("Codex context maintenance provider is required");
    }
    Object.assign(this, {
      registry,
      provider,
      // Обслуживание контекста устроено по-разному у провайдеров: Codex ходит
      // в App Server и использует оценку после свёртки, Claude
      // принимает свёртку обычным ходом CLI и сам сообщает точный контекст.
      providers: { codex: provider, ...(providers ?? {}) },
      latestContextUsage,
      waitForContextUpdate,
      workspaceCatalog,
      nameCreatedThread,
      selectionStore,
      deferredInputs,
      rekeyDeferredOccupancy,
      invalidateCatalog,
      retargetClientSelections,
      saveState,
      scheduleDeferred,
      autoCompactEnabled,
      autoCompactThreshold,
      autoRotateEnabled,
      autoRotateThreshold,
      commandTrace,
      logger,
    });
  }

  maintenanceProvider(target) {
    return this.providers[normalized(target?.provider).toLowerCase()] ?? null;
  }

  isManagedActive(target) {
    return this.registry.isActive(target);
  }

  isActive(target) {
    if (this.isManagedActive(target)) return true;
    const provider = this.maintenanceProvider(target);
    return provider?.compactions?.isRunning?.(normalized(target?.threadId)) === true;
  }

  reserveAfterTurn(run) {
    if (
      run?.provider !== "codex"
      || !["finishing", "completed"].includes(run?.status)
      || run?.completionPrepared === true
      // Launch rejection also passes through progress/admission cleanup. It
      // has no provider turn to maintain, even if the Thread's old usage is high.
      || !normalized(run?.turnId)
    ) {
      return false;
    }
    const completedTurnCompaction = this.#completedTurnCompaction(run);
    if (this.autoRotateEnabled() && completedTurnCompaction) {
      return Boolean(this.registry.begin(run, "automatic-post-turn-rotation"));
    }
    const previous = this.provider.compactions.get(run.threadId);
    if ((previous?.rotated === true || previous?.rotationStatus)
      && normalized(previous.rotationTriggerTurnId ?? previous.turnId) === normalized(run.turnId)) {
      return false;
    }
    if (!this.autoCompactEnabled()) return false;
    const beforePercent = contextUsagePercent(
      this.latestContextUsage(run.threadId, run.provider),
    );
    if (beforePercent === null || beforePercent <= Number(this.autoCompactThreshold())) {
      return false;
    }
    return Boolean(this.registry.begin(run, "automatic-post-turn"));
  }

  cancelAfterTurn(run) {
    const reservation = this.registry.entry(run);
    if (
      !["automatic-post-turn", "automatic-post-turn-rotation"].includes(reservation?.reason)
      || !automaticReservationOwnsRun(reservation, run)
    ) {
      return false;
    }
    const released = this.registry.end(reservation);
    if (released) this.#wakeQueue(run);
    return released;
  }

  async completeUnregisteredTurn({ threadId, turnId }) {
    const binding = this.workspaceCatalog.thread({ provider: "codex", threadId });
    if (!binding?.streamId || binding.threadId !== threadId || !turnId) return null;
    const run = { id: `external:${turnId}`, provider: "codex", status: "completed",
      threadId, turnId, streamId: binding.streamId, projectRoot: binding.projectRoot };
    const compaction = this.#completedTurnCompaction(run);
    if (!this.autoRotateEnabled() || !compaction || compaction.dedicatedProviderTurn) return null;
    if (!this.reserveAfterTurn(run)) return null;
    return this.maintainAfterTurn(run);
  }

  cancelPreparing(target, { reservationId = null, wakeQueue = true } = {}) {
    const reservation = this.registry.entry(target);
    if (!reservation) return null;
    if (reservationId && reservation.reservationId !== reservationId) {
      return { accepted: false, state: "selection-changed" };
    }
    if (!["automatic-post-turn", "automatic-post-turn-rotation"].includes(reservation.reason)
      || !(reservation.phase === "preparing"
        || (reservation.reason === "automatic-post-turn-rotation" && reservation.phase === "measuring"))
      || this.maintenanceProvider(target)?.compactions?.isRunning?.(normalized(target.threadId))) {
      return { accepted: false, message: "Обслуживание контекста уже запущено; его остановка не подтверждена" };
    }
    const released = this.registry.end(reservation);
    if (released && wakeQueue) this.#wakeQueue(target);
    if (!released) return { accepted: false, message: "Подготовка обслуживания контекста уже завершилась" };
    return { accepted: true, message: wakeQueue
      ? "Подготовка обслуживания контекста отменена. Очередь продолжит работу."
      : "Подготовка обслуживания контекста отменена." };
  }

  async maintainAfterTurn(run) {
    const reservation = this.registry.entry(run);
    if (
      !["automatic-post-turn", "automatic-post-turn-rotation"].includes(reservation?.reason)
      || !automaticReservationOwnsRun(reservation, run)
    ) {
      return null;
    }
    let queueTarget = run;
    let compactionId = null;
    try {
      const rotating = reservation.reason === "automatic-post-turn-rotation";
      if (!rotating) {
        const beforePercent = contextUsagePercent(this.latestContextUsage(run.threadId, run.provider));
        if (beforePercent === null || beforePercent <= Number(this.autoCompactThreshold())) {
          return { compacted: false, beforePercent };
        }
      }
      const idleOperationId = rotating ? this.#completedTurnCompaction(run)?.id : run.clientUserMessageId;
      const idleStage = rotating ? "context-rotation-idle-wait" : "context-compaction-idle-wait";
      if (await this.#traceStep(idleOperationId, idleStage, () => this.provider.waitForTurnIdle?.(run, run.turnId, {
        timeoutMs: 5_000,
      })) === false) {
        return { compacted: false, deferred: true, reason: "turn-still-active" };
      }
      // Cancellation can release preparation while the bounded idle read is
      // pending. Only the same reservation may cross the provider boundary.
      if (!this.registry.entry(reservation)) return { compacted: false, cancelled: true };
      if (reservation.reason === "automatic-post-turn-rotation") {
        compactionId = this.#completedTurnCompaction(run)?.id ?? null;
        if (!compactionId) throw new Error("Завершённая свёртка текущего хода больше недоступна");
        this.registry.update(reservation, { phase: "measuring" });
        await this.#estimatedContextAfterCompaction(run, compactionId);
        if (!this.registry.entry(reservation)) return { compacted: true, cancelled: true };
        const compaction = this.#completedTurnCompaction(run);
        if (!compaction) throw new Error("Завершённая свёртка текущего хода больше недоступна");
        compactionId = compaction.id;
        const measuredAfterPercent = Number(compaction.afterPercent);
        const afterPercent = compaction.measurementStatus === "completed"
          && compaction.measurementKind === "estimated"
          && compaction.afterPercent !== null && compaction.afterPercent !== undefined
          && Number.isFinite(measuredAfterPercent)
          ? Math.max(0, Math.min(100, measuredAfterPercent))
          : null;
        if (afterPercent === null) {
          this.provider.compactions.annotate?.(run.threadId, compaction.id, {
            measurementStatus: "failed",
          });
        }
        this.#traceDecision(compaction.id, run, afterPercent);
        if (afterPercent === null || afterPercent <= Number(this.autoRotateThreshold())) {
          this.provider.discardCompactionTransfer(run.threadId, compaction.id);
          compactionId = null;
          return {
            compacted: true,
            rotated: false,
            deferredRotation: true,
            afterPercent,
          };
        }
        if (!this.registry.update(reservation, { reason: "automatic-rotation", phase: "starting" })) {
          return { compacted: true, cancelled: true };
        }
        const { rotated, queueTarget: nextTarget } = await this.#rotateAndBind(run, this.provider, {
          compactionId: compaction.id,
          settlement: compaction,
          includeTurnId: run.turnId,
        });
        queueTarget = nextTarget;
        compactionId = null;
        return { compacted: true, rotated: true, deferredRotation: true, afterPercent, ...rotated };
      }
      const beforePercent = contextUsagePercent(this.latestContextUsage(run.threadId, run.provider));
      if (beforePercent === null || beforePercent <= Number(this.autoCompactThreshold())) {
        return { compacted: false, beforePercent };
      }
      if (!this.registry.update(reservation, { phase: "starting" })) {
        return { compacted: false, cancelled: true };
      }
      const started = await this.#traceStep(run.clientUserMessageId, "context-compaction-start-request", () => (
        this.provider.start(run, { captureRawItem: true, origin: "automatic", beforePercent })
      ));
      if (!started.accepted) return { compacted: false, reason: started.message };
      compactionId = started.compactionId;
      this.registry.update?.(reservation, { phase: "running" });
      this.provider.compactions.annotate?.(run.threadId, compactionId, { beforePercent });
      const settled = await this.#traceStep(run.clientUserMessageId, "context-compaction-settlement-wait", () => (
        this.provider.compactions.waitForSettlement(run.threadId, started.compactionId)
      ));
      if (settled?.status !== "completed") {
        throw new Error(settled?.status === "timeout"
          ? "Автосвёртка контекста не завершилась вовремя"
          : "Автосвёртка контекста не завершилась");
      }
      this.registry.update?.(reservation, { phase: "measuring" });
      const after = await this.#estimatedContextAfterCompaction(run, started.compactionId);
      const afterPercent = contextUsagePercent(after);
      this.provider.compactions.annotate?.(run.threadId, started.compactionId, {
        afterPercent,
        measurementStatus: afterPercent === null ? "failed" : "completed",
        ...(afterPercent !== null ? { measurementKind: "estimated" } : {}),
      });
      if (!this.autoRotateEnabled() || afterPercent === null
        || afterPercent <= Number(this.autoRotateThreshold())) {
        this.#traceDecision(started.compactionId, run, afterPercent);
        this.provider.discardCompactionTransfer(run.threadId, started.compactionId);
        compactionId = null;
        return { compacted: true, rotated: false, beforePercent, afterPercent };
      }
      if (!this.registry.update(reservation, { reason: "automatic-rotation", phase: "starting" })) {
        return { compacted: true, cancelled: true };
      }
      this.#traceDecision(started.compactionId, run, afterPercent);
      const { rotated, queueTarget: nextTarget } = await this.#rotateAndBind(run, this.provider, {
        compactionId: started.compactionId,
        settlement: settled,
      });
      queueTarget = nextTarget;
      compactionId = null;
      return { compacted: true, rotated: true, beforePercent, afterPercent, ...rotated };
    } catch (error) {
      this.logger.error(`Automatic context maintenance failed for ${run?.threadId ?? "unknown"}:`, error.message);
      const record = this.provider.compactions.get(run.threadId);
      const compacted = record?.status === "completed";
      const rotated = record?.id === compactionId && record?.rotated === true;
      if (compactionId && !rotated && this.registry.entry(reservation)?.reason === "automatic-rotation") {
        this.provider.compactions.annotate?.(run.threadId, compactionId, {
          rotationStatus: error.deliveryOutcome === "unknown" ? "unknown" : "failed",
          rotationTriggerTurnId: run.turnId,
          rotationMessage: error.message,
        });
        try { await this.saveState(); }
        catch (saveError) { this.logger.warn?.("Cannot persist rotation outcome:", saveError.message); }
      }
      return { compacted, rotated, error: error.message };
    } finally {
      if (compactionId && this.registry.entry(reservation)) {
        this.provider.discardCompactionTransfer(run.threadId, compactionId);
      }
      if (this.registry.end(reservation)) this.#wakeQueue(queueTarget);
    }
  }

  #reserveManual(target, reason) {
    const reservation = this.registry.begin(target, reason);
    if (reservation) return reservation;
    if (this.registry.installerAdmissionClosed?.()) {
      throw new Error("Agent Hub обновляется. Повтори после перезапуска.");
    }
    throw new Error("Для этого Stream уже выполняется обслуживание контекста");
  }

  async compact(target) {
    const provider = this.maintenanceProvider(target);
    if (!provider) throw new Error("Свёртка контекста недоступна для этого провайдера");
    const reservation = this.#reserveManual(target, "manual-compaction");
    try {
      const before = this.latestContextUsage(target.threadId, target.provider);
      const beforePercent = contextUsagePercent(before);
      const started = await provider.startManual(target, { beforePercent });
      if (!started.accepted) {
        this.registry.end(reservation);
        return started;
      }
      provider.compactions.annotate?.(target.threadId, started.compactionId, { beforePercent });
      void provider.compactions.waitForSettlement(target.threadId, started.compactionId)
        .then(async (settled) => {
          if (settled?.status !== "completed") return;
          // Провайдер, который сам сообщает контекст после свёртки, уже записал
          // результат напрямую; дополнительное ожидание не требуется.
          if (provider.measuresContextItself === true) return;
          const after = await this.#estimatedContextAfterCompaction(
            target,
            started.compactionId,
            provider,
          );
          const afterPercent = contextUsagePercent(after);
          provider.compactions.annotate?.(target.threadId, started.compactionId, {
            afterPercent,
            measurementStatus: afterPercent === null ? "failed" : "completed",
            ...(afterPercent !== null ? { measurementKind: "estimated" } : {}),
          });
        })
        .catch((error) => this.logger.warn?.(
          `Cannot record manual context compaction result for ${target.threadId}: ${error.message}`,
        ))
        .finally(() => {
          this.registry.end(reservation);
          this.#wakeQueue(target);
        });
      return started;
    } catch (error) {
      this.registry.end(reservation);
      throw error;
    }
  }

  async rotate(target) {
    const provider = this.maintenanceProvider(target);
    if (typeof provider?.rotate !== "function") {
      throw new Error("Ротация потока недоступна для этого провайдера");
    }
    const reservation = this.#reserveManual(target, "manual-rotation");
    let queueTarget = target;
    try {
      const active = this.workspaceCatalog.activeThread?.(target.streamId);
      const intent = active && this.workspaceCatalog.threadNaming?.(active);
      const recovering = intent?.status === "pending" && active.provider === target.provider
        && (active.threadId === target.threadId || intent.rotationSourceThreadId === target.threadId);
      if (recovering) {
        const rotated = { thread: { id: active.threadId }, recoveredNaming: true };
        queueTarget = await this.#bindRotation(target, rotated);
        return rotated;
      }
      const result = await this.#rotateAndBind(target, provider);
      queueTarget = result.queueTarget;
      return result.rotated;
    } finally {
      this.registry.end(reservation);
      this.#wakeQueue(queueTarget);
    }
  }

  async #rotateAndBind(source, provider, compaction = null) {
    let targetReservation;
    const reserveTarget = async () => {
      if (compaction) {
        provider.compactions.annotate?.(source.threadId, compaction.compactionId, {
          rotationStatus: "starting", rotationTriggerTurnId: source.turnId,
        });
        await this.saveState();
      }
      targetReservation = this.workspaceCatalog.reserveCodexRotationTarget?.();
      return targetReservation?.identify ?? (() => {});
    };
    try {
      const rotated = compaction
        ? await this.#traceStep(compaction.compactionId, "context-rotation-execute", () =>
          provider.rotateCompacted(source, { ...compaction, reserveTarget }))
        : await provider.rotate(source, { reserveTarget });
      const queueTarget = await this.#bindRotation(source, rotated, compaction?.compactionId);
      return { rotated, queueTarget };
    } finally {
      if (targetReservation?.release()) this.invalidateCatalog();
    }
  }

  async #bindRotation(source, rotated, compactionId = rotated?.compactionId) {
    const binding = this.workspaceCatalog.thread({
      provider: source.provider,
      threadId: source.threadId,
    });
    const streamId = normalized(source.streamId ?? binding?.streamId);
    const stream = streamId ? this.workspaceCatalog.stream(streamId) : null;
    if (!binding || !stream || binding.streamId !== stream.id) throw new Error("Stream не найден");
    const workspace = this.workspaceCatalog.workspace(stream.workspaceId);
    if (!workspace) throw new Error("Workspace не найден");
    const threadId = normalized(rotated?.thread?.id);
    if (!threadId) throw new Error("Codex App Server не создал новый Thread");
    const projectRoot = binding.projectRoot || source.projectRoot;
    const identity = { provider: "codex", threadId };
    const rotationSourceThreadId = source.threadId === threadId ? null : source.threadId;
    const rotationCompactionId = normalized(compactionId) || null;
    let recoveredBinding = false;
    try {
      await this.workspaceCatalog.bindThread({
        ...identity, streamId: stream.id, projectRoot, source: "rebirth", rotationSourceThreadId,
        ...(rotationSourceThreadId && rotationCompactionId && { rotationCompactionId }),
      });
    } catch (error) {
      // The mutation may have committed even if its caller lost the reply.
      const current = this.workspaceCatalog.confirmedCodexRotation?.(source.threadId, rotationCompactionId);
      if (current?.streamId !== stream.id || current.threadId !== threadId) throw error;
      recoveredBinding = true;
    }
    const title = this.workspaceCatalog.threadNaming(identity).title;
    let projectionError;
    try {
      if (normalized(compactionId)) {
        this.maintenanceProvider(source)?.compactions.annotate?.(source.threadId, compactionId, {
          rotated: true,
          rotationThreadId: threadId,
          rotationCompletedAt: new Date().toISOString(),
        });
      }
      if (this.selectionStore.threadId === source.threadId) {
        this.selectionStore.setThread(threadId, {
          provider: "codex",
          streamId: stream.id,
          title,
        });
      }
      for (const item of this.deferredInputs.values()) {
        await retargetDeferredInputAfterRotation(item, {
          ...identity, streamId: stream.id, sourceThreadId: source.threadId, projectRoot, taskTitle: title,
        }, this.rekeyDeferredOccupancy);
      }
      this.retargetClientSelections({
        provider: "codex",
        sourceThreadId: source.threadId,
        threadId,
        streamId: stream.id,
        projectRoot,
        taskTitle: title,
      });
      this.invalidateCatalog();
      await this.#traceStep(compactionId, "context-rotation-save", () => this.saveState());
    } catch (error) { projectionError = error; }
    try {
      await this.nameCreatedThread({ ...identity, recovering: recoveredBinding || rotated.recoveredNaming === true });
    } catch (namingError) {
      if (projectionError) throw new AggregateError([projectionError, namingError], "Rotation projection and naming both failed");
      throw namingError;
    }
    if (projectionError) throw projectionError;
    return { ...source, streamId: stream.id, threadId, taskTitle: title };
  }

  async #estimatedContextAfterCompaction(target, compactionId, provider = this.provider) {
    const current = () => provider.compactions.get(target.threadId);
    let record = current();
    if (record?.id !== compactionId || record.status !== "completed") return null;
    if (record.measurementKind !== "estimated") {
      await this.#traceStep(compactionId, "context-estimate-rollout", () => (
        provider.restoreCompactionEstimate?.(target.threadId, compactionId)
      ));
      record = current();
    }
    if (record?.id !== compactionId || record.status !== "completed") return null;
    if (record.measurementKind !== "estimated") {
      const after = record.compactedAt ?? record.completedAt;
      const boundary = Date.parse(String(after ?? ""));
      if (!Number.isFinite(boundary)) return null;
      const context = await this.#traceStep(compactionId, "context-estimate-wait", () => this.waitForContextUpdate(target.threadId, {
        after: boundary - 1,
        turnId: record.turnId,
        timeoutMs: 5_000,
      }));
      provider.compactions.observeContext?.(context);
      record = current();
    }
    if (record?.id !== compactionId || record.measurementKind !== "estimated"
      || record.measurementStatus !== "completed") return null;
    if (record.afterPercent === null || record.afterPercent === undefined
      || !Number.isFinite(Number(record.afterPercent))) return null;
    return { usedTokens: record.afterPercent, modelContextWindow: 100, provisional: true };
  }

  #completedTurnCompaction(run) {
    const compaction = this.provider.compactions?.get?.(normalized(run?.threadId));
    if (
      compaction?.origin !== "automatic"
      || compaction.status !== "completed"
      || compaction.rotated === true
      // Ротация этой свёртки уже закончилась неудачей: повтор снова создал бы
      // новый Thread на тот же перенос. Следующая свёртка — новая попытка.
      || compaction.rotationStatus
      || normalized(compaction.turnId) !== normalized(run?.turnId)
    ) return null;
    return compaction;
  }

  #traceStep(operationId, stage, operation) {
    if (!this.commandTrace?.measureBestEffort || !operationId) return operation();
    return this.commandTrace.measureBestEffort({
      commandId: operationId, stage, transport: "codex-context",
    }, operation);
  }

  #traceDecision(operationId, run, afterPercent) {
    this.commandTrace?.recordBestEffort?.({
      commandId: operationId, stage: "context-rotation-decision", transport: "codex-context",
      outcome: afterPercent === null ? "unknown" : "succeeded",
      metadata: { threadId: run.threadId, turnId: run.turnId,
        hasEstimate: afterPercent !== null, threshold: Number(this.autoRotateThreshold()),
        rotate: afterPercent !== null && afterPercent > Number(this.autoRotateThreshold()) },
    });
  }

  #wakeQueue(target) {
    const queued = this.deferredInputs.values().find((item) => (
      normalized(item.streamId) === normalized(target?.streamId)
      && this.deferredInputs.queued.has(item.id)
    ));
    if (queued) this.scheduleDeferred(queued, 0);
  }
}
