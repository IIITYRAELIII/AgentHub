import { mutateRestartOperation, restartOperationId, retainedRestartRequest } from "./restart-operation-mutations.mjs";
import {
  MAINTENANCE_OPERATION_KINDS,
  MAINTENANCE_OPERATION_STATUSES,
  maintenanceOperationIsTerminal,
  restartRequestProjection,
  RUNTIME_RESTART_SCOPE,
} from "../domain/maintenance-operation.mjs";
import { packageRestartInput, packageResumeInput, packageHandoffBinding, packageBindingDigest } from "../domain/runtime-package-identity.mjs";

function normalizedTarget(value) {
  const streamId = String(value?.streamId ?? "").trim();
  const threadId = String(value?.threadId ?? "").trim();
  // No selection at all is a runtime restart; a half-specified target stays ambiguous.
  if (!streamId && !threadId) return { ...RUNTIME_RESTART_SCOPE };
  if (!streamId || !threadId) throw new Error("Restart requires an exact Stream and Thread");
  return { streamId, threadId };
}

export class RestartRequestService {
  #performing = new Set();
  constructor({
    operationStore,
    currentTarget,
    desktopTarget = currentTarget,
    getRequest,
    setRequest,
    blockingWorkCount,
    currentChatId,
    updateOffset,
    processingUpdateId,
    saveState,
    announceDesktop,
    sendTelegram,
    performRestart,
    controllerIsPerforming = () => false,
    isStopping = () => false,
    scheduleRestart = (callback) => setTimeout(callback, 0).unref(),
    nowIso = () => new Date().toISOString(),
    logger = console,
    preparePackage,
    assertOldPackageCurrent,
    currentReleaseId = () => process.env.AGENT_HUB_RELEASE_ID ?? "",
  }) {
    if (!operationStore) throw new TypeError("operationStore is required");
    if (typeof currentTarget !== "function") throw new TypeError("currentTarget is required");
    Object.assign(this, {
      operationStore,
      currentTarget,
      desktopTarget,
      getRequest,
      setRequest,
      blockingWorkCount,
      currentChatId,
      updateOffset,
      processingUpdateId,
      saveState,
      announceDesktop,
      sendTelegram,
      performRestart,
      controllerIsPerforming,
      isStopping,
      scheduleRestart,
      nowIso,
      logger,
      preparePackage,
      assertOldPackageCurrent,
      currentReleaseId,
    });
  }

  #target() {
    return normalizedTarget(this.currentTarget());
  }

  #notification({ messageId, minimumUpdateOffset, notifyTelegram, blockingCount }) {
    return {
      chatId: this.currentChatId(),
      messageId,
      minimumUpdateOffset,
      notifyTelegram: notifyTelegram === true,
      blockingCount: Math.max(0, Number(blockingCount) || 0),
    };
  }

  #project(operation, notification = operation?.metadata) {
    const request = restartRequestProjection(operation, notification);
    this.setRequest(request);
    return request;
  }

  #acquire(target, notification) {
    const legacy = retainedRestartRequest(this.operationStore, this.getRequest());
    const operationId = restartOperationId(this.operationStore);
    const createdAt = this.nowIso();
    const currentReleaseId = this.currentReleaseId();
    return mutateRestartOperation(this.operationStore, () => {
      const existing = (legacy?.operationId ? this.operationStore.get(legacy.operationId) : null)
        ?? (legacy ? this.operationStore.migrateLegacyRestart(legacy, target) : null)
        ?? this.operationStore.activeFor({ kind: MAINTENANCE_OPERATION_KINDS.RESTART, ...target });
      const expectedReleaseId = existing?.metadata?.expectedReleaseId;
      const previousRelease = notification.restartSource === "desktop" && !this.getRequest()
        && existing?.status === MAINTENANCE_OPERATION_STATUSES.RECONCILING
        && currentReleaseId && expectedReleaseId && expectedReleaseId !== currentReleaseId;
      if (existing && !previousRelease) return { operation: existing, created: false };
      if (this.isStopping() && !existing) {
        const failed = this.operationStore.latestSettledRestart?.();
        if (failed?.metadata?.restartCloseFailure === true) return { operation: failed, created: false };
        throw new Error("Agent Hub уже останавливается");
      }
      const blockingCount = notification.blockingCount;
      const operation = this.operationStore.create({
        operationId,
        kind: MAINTENANCE_OPERATION_KINDS.RESTART,
        ...target,
        status: blockingCount > 0
          ? MAINTENANCE_OPERATION_STATUSES.BLOCKED : MAINTENANCE_OPERATION_STATUSES.REQUESTED,
        phase: blockingCount > 0 ? "waiting-for-work" : "requested",
        blockers: blockingCount > 0 ? ["active-work"] : [],
        metadata: notification,
        createdAt,
      });
      return { operation, created: true };
    }, operationId);
  }

  #transition(operationId, patch) {
    return mutateRestartOperation(this.operationStore, () => {
      const current = this.operationStore.get(operationId);
      if (!current || maintenanceOperationIsTerminal(current)) return null;
      const resolvedPatch = typeof patch === "function" ? patch(current) : patch;
      if (!resolvedPatch) return null;
      return this.operationStore.transition(operationId, resolvedPatch, {
        expectedRevision: current.revision,
        updatedAt: this.nowIso(),
      }).operation;
    }, operationId);
  }

  #schedule(operation) {
    this.scheduleRestart(() => void this.performScheduled(operation.operationId));
  }

  async performScheduled(operationId = this.getRequest()?.operationId) {
    try {
      if (operationId !== this.getRequest()?.operationId || !this.canPerform(operationId)) {
        return { status: "reconciling" };
      }
      return await this.#perform(operationId);
    } catch (error) {
      // The durable operation remains authoritative when settlement itself fails.
      this.logger.error("Scheduled restart remains pending after a state-store failure:", operationId, error);
      return { status: "settlement-pending", operationId, error };
    }
  }

  canPerform(operationId = this.getRequest()?.operationId) {
    const operation = this.operationStore.get(operationId);
    return Boolean(operation)
      && !maintenanceOperationIsTerminal(operation)
      && operation.status !== MAINTENANCE_OPERATION_STATUSES.RECONCILING;
  }

  async #perform(operationId) {
    if (this.#performing.has(operationId)) return { status: "performing", operationId };
    this.#performing.add(operationId);
    try { return await this.#performAttempt(operationId); }
    finally { this.#performing.delete(operationId); }
  }

  async #performAttempt(operationId) {
    let result;
    try {
      result = await this.performRestart(operationId);
    } catch (error) {
      await this.fail(operationId, error);
      return { status: "aborted", error };
    }
    if (result?.status === "failed" && result.restartStateSettled !== true) {
      const operation = await this.#transition(operationId, {
        status: MAINTENANCE_OPERATION_STATUSES.RECONCILING,
        phase: "reconciling",
        blockers: ["authoritative-state-unknown"],
        outcome: "unknown",
        metadata: { failurePhase: result.phase ?? null },
      });
      if (operation) this.#project(operation);
      // Package closure may already have finalized every runtime writer. Only
      // the short-lived maintenance-operation owner can persist reconciliation.
      if (!operation?.metadata?.packageHandoff) await this.saveState();
    } else if (["aborted", "recovered"].includes(String(result?.status ?? ""))
      && typeof result.restartStateSettled !== "boolean") {
      await this.fail(operationId, result?.error);
    }
    return result;
  }

  async setWaiting(waiting) {
    const request = this.getRequest();
    if (!request?.operationId) return false;
    const blockingCount = this.blockingWorkCount(request.metadata ?? null);
    const operation = await this.#transition(request.operationId, (current) => {
      if (current.status === MAINTENANCE_OPERATION_STATUSES.RECONCILING) return null;
      return {
        status: waiting
          ? current.status === MAINTENANCE_OPERATION_STATUSES.REQUESTED
            ? MAINTENANCE_OPERATION_STATUSES.BLOCKED
            : current.status
          : MAINTENANCE_OPERATION_STATUSES.RUNNING,
        phase: waiting ? "waiting-for-work" : "cutover",
        blockers: waiting ? ["active-work"] : [],
        metadata: { blockingCount: Math.max(0, Number(blockingCount) || 0) },
      };
    });
    if (!operation) return false;
    this.#project(operation);
    void Promise.resolve(this.saveState()).catch(() => {});
    return true;
  }

  async checkpoint(operationId, phase, metadata) {
    const operation = await this.#transition(operationId, {
      status: MAINTENANCE_OPERATION_STATUSES.RUNNING, phase, metadata, blockers: [],
    });
    if (!operation) throw new Error("Restart launch intent is no longer active");
    this.#project(operation);
    await this.saveState();
    return operation;
  }

  complete(operationId = this.getRequest()?.operationId) {
    if (!operationId) return null;
    return mutateRestartOperation(this.operationStore, () => {
      const current = this.operationStore.get(operationId);
      if (!current || maintenanceOperationIsTerminal(current)) return current;
      const expected = current?.metadata?.expectedReleaseId;
      if (expected && expected !== this.currentReleaseId()) {
        throw new Error("Replacement release does not match the persisted restart intent");
      }
      // Startup's existing recoverInterrupted legitimately replaces the active
      // phase with reconciling. The durable exact recovery intent, not that
      // transient phase, determines the update's failed result.
      const recovery = current.metadata?.packageCurrentRecovery;
      const restored = recovery !== undefined;
      if (restored && (recovery?.schema !== 1 || recovery.releaseId !== expected
        || recovery.releaseId !== current.metadata.packageHandoff?.binding?.old?.releaseId
        || recovery.bindingSha256 !== current.metadata.packageHandoff?.sha256
        || ![1, 2].includes(recovery.installerExitCode) || !current.metadata.packageLaunchAdmission)) {
        throw new Error("Previous current recovery completion has no exact launch authority");
      }
      return this.operationStore.settle(operationId, { succeeded: !restored, phase: restored ? "failed" : "completed",
        ...(restored ? { metadata: { packageCurrentRecoveryReady: true } } : {}) });
    }, operationId);
  }

  async fail(operationId = this.getRequest()?.operationId, error = null, evidence = {}) {
    if (!operationId) return null;
    const operation = await mutateRestartOperation(this.operationStore, () => {
      const current = this.operationStore.get(operationId);
      const proof = evidence?.packagePreStopFailure;
      if (proof && (proof.schema !== 1 || proof.phase !== "package-backup-preflight"
        || proof.bindingSha256 !== current?.metadata?.packageHandoff?.sha256
        || proof.attempt !== (current?.metadata?.packageAttempt ?? 1))) {
        throw new Error("Package pre-stop failure evidence changed");
      }
      return this.operationStore.settle(operationId, {
      succeeded: false,
      phase: "failed",
      metadata: { error: String(error?.message ?? error ?? "").slice(0, 1_000) || null,
        ...(evidence?.restartCloseFailure === true ? { restartCloseFailure: true } : {}),
        ...(proof ? { packagePreStopFailure: proof } : {}) },
    }); }, operationId);
    if (this.getRequest()?.operationId === operationId) this.setRequest(null);
    if (evidence?.restartCloseFailure === true) {
      // The canonical receipt is committed. The legacy projection has no
      // settlement authority and cannot hold the failure reply.
      void Promise.resolve().then(() => this.saveState()).catch(error => {
        this.logger.error("Cannot save legacy restart projection:", error);
      });
    } else {
      await this.saveState();
    }
    return operation;
  }

  async fromDesktop({ manualCutover = true } = {}) {
    const target = normalizedTarget(this.desktopTarget());
    const origin = { restartSource: "desktop", manualCutover };
    const blockingCount = this.blockingWorkCount(origin);
    const notification = { ...this.#notification({
      messageId: null,
      minimumUpdateOffset: this.updateOffset(),
      notifyTelegram: false,
      blockingCount,
    }), ...origin };
    const acquired = await this.#acquire(target, notification);
    const operation = acquired.operation;
    const existing = acquired.created ? null : operation;
    if (existing) {
      if (maintenanceOperationIsTerminal(existing)) return {
        accepted: false, waiting: false, operationId: existing.operationId,
        message: "Перезапуск остановлен. Для восстановления открой независимую панель Agent Hub.",
      };
      const blockingCount = this.blockingWorkCount(existing.metadata ?? null);
      const stopping = this.isStopping();
      this.#project(existing);
      const needsReconciliation = existing.status === MAINTENANCE_OPERATION_STATUSES.RECONCILING;
      if (!blockingCount && !stopping && !needsReconciliation) this.#schedule(existing);
      return {
        accepted: false,
        waiting: blockingCount > 0 && !stopping && !needsReconciliation,
        operationId: existing.operationId,
        message: needsReconciliation
          ? "Исход перезапуска уточняется"
          : stopping
          ? "Перезапуск уже выполняется"
          : blockingCount > 0
            ? "Перезапуск уже запрошен. Hub дождётся завершения активных ходов."
            : "Перезапуск уже запрошен и запущен повторно",
      };
    }

    const request = this.#project(operation, notification);
    await this.saveState();
    const currentBlockingCount = this.blockingWorkCount(operation.metadata);
    const waiting = currentBlockingCount > 0;
    void this.announceDesktop(request, currentBlockingCount);
    // Let the controller recheck a request initially admitted as ready.
    // A request admitted as waiting can also become ready during the save.
    if (!blockingCount || !waiting) this.#schedule(operation);
    return {
      accepted: true,
      waiting,
      operationId: operation.operationId,
      message: waiting
        ? "Перезапуск запрошен. Hub дождётся завершения активных ходов."
        : "Agent Hub Server перезапускается",
    };
  }

  async fromPackage(input) {
    input = packageRestartInput(input);
    const operationId = String(input?.operationId ?? "");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(operationId)) {
      throw new Error("Package restart requires its original operationId");
    }
    const inputSha256 = packageBindingDigest(input);
    const previous = this.operationStore.get(operationId);
    if (previous) {
      if (previous.metadata?.packageInputSha256 !== inputSha256) throw new Error("Package restart input changed");
      return { accepted: false, operationId, status: previous.status, phase: previous.phase };
    }
    if (this.isStopping()) throw new Error("Runtime is already stopping");
    if (typeof this.preparePackage !== "function") throw new TypeError("Package preparation port is required");
    const packageHandoff = await this.preparePackage(input);
    const blockingCount = this.blockingWorkCount();
    const notification = this.#notification({ messageId: null, minimumUpdateOffset: this.updateOffset(),
      notifyTelegram: false, blockingCount });
    const operation = await mutateRestartOperation(this.operationStore, () => {
      const replay = this.operationStore.get(operationId);
      if (replay) {
        if (replay.metadata?.packageInputSha256 !== inputSha256) throw new Error("Package restart input changed");
        return replay;
      }
      if (this.getRequest() || this.isStopping() || this.operationStore.activeFor({
        kind: MAINTENANCE_OPERATION_KINDS.RESTART, ...RUNTIME_RESTART_SCOPE,
      })) throw new Error("Another original restart already owns this runtime");
      return this.operationStore.create({ operationId, kind: MAINTENANCE_OPERATION_KINDS.RESTART,
        ...RUNTIME_RESTART_SCOPE, status: blockingCount ? "blocked" : "requested",
        phase: blockingCount ? "waiting-for-work" : "requested",
        blockers: blockingCount ? ["active-work"] : [],
        metadata: { ...notification, packageHandoff, packageInputSha256: inputSha256 },
      });
    }, operationId);
    this.#project(operation);
    await this.saveState();
    if (!blockingCount) this.#schedule(operation);
    return { accepted: true, waiting: blockingCount > 0, operationId };
  }

  async resumePackage(value) {
    const request = packageResumeInput(value), input = request.input;
    const operationId = input.operationId, requestSha256 = packageBindingDigest(request);
    const previous = this.operationStore.get(operationId);
    if (!previous || previous.metadata?.packageInputSha256 !== packageBindingDigest(input)) {
      throw new Error("Package restart input changed or original is missing");
    }
    if (previous.metadata?.packageRecovery?.requestSha256 === requestSha256) {
      return { accepted: false, operationId, status: previous.status, phase: previous.phase, effectsReplayed: false };
    }
    if (this.#performing.has(operationId) || this.controllerIsPerforming() || this.isStopping()) throw new Error("Original package attempt has not drained");
    this.operationStore.assertPackageContinuation(previous, request);
    if (typeof this.preparePackage !== "function" || typeof this.assertOldPackageCurrent !== "function") {
      throw new TypeError("Package preparation and current verification ports are required");
    }
    const packageHandoff = await this.preparePackage(input);
    const binding = packageHandoffBinding({ operationId, kind: "restart", metadata: { packageHandoff } });
    for (const [key, expected] of Object.entries(request.expectedCurrent)) {
      if (binding.old[key] !== expected) throw new Error("Package continuation current identity changed");
    }
    await this.assertOldPackageCurrent(binding, { requireInstance: true });
    const blockingCount = this.blockingWorkCount();
    const notification = this.#notification({ messageId: null, minimumUpdateOffset: this.updateOffset(),
      notifyTelegram: false, blockingCount });
    const resumed = await mutateRestartOperation(this.operationStore, () => {
      if (this.#performing.has(operationId) || this.controllerIsPerforming() || this.isStopping()) throw new Error("Original package attempt has not drained");
      return this.operationStore.continuePackage(operationId, { ...request, requestSha256,
        packageHandoff, notification });
    }, operationId);
    if (!resumed.applied) return { accepted: false, operationId,
      status: resumed.operation.status, phase: resumed.operation.phase, effectsReplayed: false };
    this.#project(resumed.operation);
    await this.saveState();
    if (!blockingCount) this.#schedule(resumed.operation);
    return { accepted: true, operationId, attempt: resumed.operation.metadata.packageAttempt, waiting: blockingCount > 0 };
  }

  async fromTelegram() {
    const target = this.#target();
    const blockingCount = this.blockingWorkCount();
    const processingUpdateId = this.processingUpdateId();
    const notification = this.#notification({
      messageId: null,
      minimumUpdateOffset: Number.isSafeInteger(processingUpdateId)
        ? processingUpdateId + 1
        : this.updateOffset(),
      notifyTelegram: true,
      blockingCount,
    });
    const acquired = await this.#acquire(target, notification);
    let operation = acquired.operation;
    const existing = acquired.created ? null : operation;
    if (existing) {
      if (maintenanceOperationIsTerminal(existing)) return { accepted: false, operationId: existing.operationId };
      this.#project(existing);
      await this.sendTelegram(existing.blockers.includes("active-work")
        ? "Перезапуск уже ожидает завершения выполняющихся потоков."
        : "Бот уже перезапускается.");
      return { accepted: false, operationId: existing.operationId };
    }

    this.#project(operation, notification);
    await this.saveState();
    try {
      const message = await this.sendTelegram(blockingCount
        ? `🔄 Перезапущу бота после завершения выполняющихся потоков: ${blockingCount}.`
        : "🔄 Перезапускаю Agent Hub…");
      if (!message?.message_id) throw new Error("Telegram не вернул ID сообщения перезапуска");
      operation = await this.#transition(operation.operationId, {
        metadata: { messageId: message.message_id },
      });
      this.#project(operation);
      await this.saveState();
    } catch (error) {
      await this.fail(operation.operationId, error);
      throw error;
    }
    if (!blockingCount && processingUpdateId == null) await this.#perform(operation.operationId);
    return {
      accepted: true,
      waiting: blockingCount > 0,
      operationId: operation.operationId,
    };
  }
}
