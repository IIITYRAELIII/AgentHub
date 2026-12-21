import {
  CONTEXT_MAINTENANCE_ACTIVE_ERROR_CODE,
  providerSteerUnsupported,
  PROVIDER_STEER_UNSUPPORTED_ERROR_CODE,
  PROVIDER_STEER_UNSUPPORTED_MESSAGE,
  RUNTIME_RESTART_PENDING_ERROR_CODE,
  streamMessageDelivery as streamMessage,
} from "../domain/deferred-input.mjs";
import { taskRunKey } from "../domain/task-runs.mjs";
import { normalizeTaskExecutionOwner, TASK_EXECUTION_OWNERS } from "../domain/task-execution-owner.mjs";
import { CODEX_WORKING_DIRECTORY_MESSAGE, CODEX_WORKING_DIRECTORY_UNAVAILABLE } from "./codex-launch-directory.mjs";

export function isRetryableDeferredLaunchError(error) {
  const code = String(error?.code ?? "").trim().toUpperCase();
  if ([
    CONTEXT_MAINTENANCE_ACTIVE_ERROR_CODE,
    RUNTIME_RESTART_PENDING_ERROR_CODE,
    "ERR_CLAUDE_EXTERNAL_OWNER_ACTIVE",
    "ERR_CLAUDE_EXTERNAL_OWNER_UNKNOWN",
    "EPIPE",
    "ECONNRESET",
    "ECONNREFUSED",
    "ERR_STREAM_DESTROYED",
    "ERR_STREAM_BINDING_CHANGED",
    "ERR_OPENCODE_DIRECTORY_MISSING",
  ].includes(code)) return true;
  const message = String(error?.message ?? error ?? "");
  return /(?:codex )?app-server (?:stopped|is not running)|write EPIPE|broken pipe|thread\s+\S+\s+already has an active writer/i.test(message);
}

export function isUnconfirmedDeferredLaunchError(error) {
  const code = String(error?.code ?? "").trim().toUpperCase();
  return code === "ERR_CODEX_TURN_START_UNCONFIRMED"
    || error?.deliveryOutcome === "unknown"
    || error?.uncertain === true;
}

export function deferredLaunchWaitReason(error) {
  if (error?.code === "ERR_STREAM_BINDING_CHANGED") return "stream-binding-changed";
  if (String(error?.code ?? "").trim().toUpperCase() === "ERR_CLAUDE_EXTERNAL_OWNER_ACTIVE") {
    return "provider-thread-active";
  }
  if (String(error?.code ?? "").trim().toUpperCase() === "ERR_CLAUDE_EXTERNAL_OWNER_UNKNOWN") {
    return "provider-temporarily-unavailable";
  }
  if (String(error?.code ?? "").trim().toUpperCase() === RUNTIME_RESTART_PENDING_ERROR_CODE) {
    return "runtime-restart";
  }
  if (String(error?.code ?? "").trim().toUpperCase() === CONTEXT_MAINTENANCE_ACTIVE_ERROR_CODE) {
    return "context-maintenance";
  }
  const message = String(error?.message ?? error ?? "");
  if (/thread\s+\S+\s+already has an active writer/i.test(message)) {
    return "provider-thread-active";
  }
  return isRetryableDeferredLaunchError(error) ? "provider-temporarily-unavailable" : null;
}

function steerTargetsOccupancy(item, occupancy) {
  if (!occupancy?.occupied || !occupancy.run) return false;
  const expectedRunId = String(item?.steerTargetRunId ?? "").trim();
  const expectedTurnId = String(item?.steerTargetTurnId ?? "").trim();
  if (!expectedRunId && !expectedTurnId) return false;
  return (!expectedRunId || expectedRunId === String(occupancy.run.id ?? "").trim())
    && (!expectedTurnId || expectedTurnId === String(occupancy.run.turnId ?? "").trim());
}

function recoverableStreamMessage(item) {
  return streamMessage(item) && item.lastErrorCode === "ERR_PROVIDER_STEER_NOT_DELIVERED"
    && !item.steerRequiresDecision && !item.dispatchingAt && !intentionallyPaused(item)
    && ["desktop", "desktop-control", "trusted-device", "telegram"].includes(item.clientSource)
    && !item.messageOrigin;
}

function intentionallyPaused(item) {
  return Boolean(item?.composerTransfer?.token) || item?.manualPaused === true || (item?.paused === true && ![
    "provider-thread-active", "provider-temporarily-unavailable",
  ].includes(String(item?.waitReason ?? "")));
}

function deferredFifoEligible(item, pending, runnableOnly) {
  if (pending && item.laneReleased === true) return false;
  return !runnableOnly || (!item.composerTransfer?.token
    && (pending || !intentionallyPaused(item) || Boolean(item.dispatchingAt)));
}

function deferredFifoOrder(item) {
  const order = Number(item.queueOrder);
  if (Number.isFinite(order)) return order;
  const createdAt = Date.parse(String(item.createdAt ?? ""));
  return Number.isFinite(createdAt) ? createdAt : Number.POSITIVE_INFINITY;
}

function restoreWaitState(item, previous) {
  const manualPaused = item.manualPaused === true;
  for (const key of Reflect.ownKeys(item)) delete item[key];
  Object.defineProperties(item, previous);
  if (manualPaused) {
    item.manualPaused = true;
    item.paused = true;
  }
}

const AUTO_RELEASABLE_PENDING_CONFLICTS = new Set([
  "task-running",
  "activity-unknown",
]);
const SUPERSEDED_ELIGIBILITY = Symbol("superseded eligibility");

function autoReleasablePendingConflict(item) {
  return AUTO_RELEASABLE_PENDING_CONFLICTS.has(String(item?.conflictKind ?? ""))
    || recoverableStreamMessage(item);
}

const ACTIVITY_WAIT_ERRORS = Object.freeze({
  "codex-rollout-missing": "ERR_CODEX_ROLLOUT_MISSING",
  "codex-rollout-corrupt": "ERR_CODEX_ROLLOUT_CORRUPT",
  "codex-rollout-mismatch": "ERR_CODEX_ROLLOUT_MISMATCH",
  "codex-rollout-decoder-unavailable": "ERR_CODEX_ROLLOUT_DECODER_UNAVAILABLE",
  "opencode-directory-missing": "ERR_OPENCODE_DIRECTORY_MISSING",
  "opencode-worktree-closed": "ERR_OPENCODE_WORKTREE_CLOSED",
});

const DEFERRED_ERROR_MESSAGES = Object.freeze({
  [CODEX_WORKING_DIRECTORY_UNAVAILABLE]: CODEX_WORKING_DIRECTORY_MESSAGE,
  ERR_CODEX_ROLLOUT_MISSING: 'Журнал диалога Codex отсутствует. Сообщение сохранено. После восстановления журнала нажми "Продолжить".',
  ERR_CODEX_ROLLOUT_CORRUPT: 'Журнал диалога Codex повреждён. Сообщение сохранено. После восстановления журнала нажми "Продолжить".',
  ERR_CODEX_ROLLOUT_MISMATCH: 'Сжатый журнал принадлежит другому диалогу Codex. Сообщение сохранено. После восстановления журнала нажми "Продолжить".',
  ERR_CODEX_ROLLOUT_DECODER_UNAVAILABLE: 'Эта среда Hub не может прочитать сжатый журнал Codex. Сообщение сохранено.',
  ERR_CLAUDE_EXTERNAL_OWNER_ACTIVE: "Внешний процесс Claude всё ещё выполняет этот поток.",
  ERR_CLAUDE_EXTERNAL_OWNER_UNKNOWN: "Не удалось надёжно проверить внешний процесс Claude.",
  ERR_CODEX_TURN_START_UNCONFIRMED: "Codex не подтвердил запуск; автоматический повтор не выполнялся.",
  ERR_OPENCODE_TURN_START_UNCONFIRMED: "OpenCode не подтвердил запуск; автоматический повтор не выполнялся.",
  ERR_DEFERRED_INPUT_PROCESSING: "Не удалось обработать сохранённое сообщение.",
  ERR_DEFERRED_INPUT_START: "Не удалось запустить сохранённое сообщение.",
  ERR_OPENCODE_ATTACHMENT_TYPE: "OpenCode принимает PDF, DOCX, ZIP с текстом UTF-8, PNG, JPEG, GIF, WebP и текстовые файлы UTF-8 (.txt, .md, .csv, .json, .xml). Сообщение и вложения сохранены.",
  ERR_OPENCODE_IMAGE_READ: "Не удалось прочитать изображение для OpenCode. Сообщение и вложения сохранены.",
  ERR_OPENCODE_TEXT_READ: "Не удалось прочитать файл как текст UTF-8 для OpenCode. Сообщение и вложения сохранены.",
  ERR_OPENCODE_DOCUMENT_READ: "OpenCode не удалось прочитать PDF, DOCX или ZIP. Сообщение и вложения сохранены.",
  ERR_OPENCODE_DOCUMENT_SIZE: "Текст после обработки вложения OpenCode превышает допустимый размер. Сообщение и вложения сохранены.",
  ERR_OPENCODE_DOCUMENT_NO_TEXT: "В документе или архиве OpenCode нет читаемого текста. Сообщение и вложения сохранены.",
  ERR_OPENCODE_PDF_NO_TEXT: "В PDF нет читаемого текстового слоя. Для скана выбери модель OpenCode с поддержкой PDF. Сообщение и вложения сохранены.",
  ERR_OPENCODE_MODEL_NO_IMAGE: "Выбранная модель OpenCode не принимает изображения. Сообщение и вложения сохранены.",
  ERR_OPENCODE_DIRECTORY_MISSING: 'Рабочая папка OpenCode недоступна. Сообщение сохранено. Если вернёшь исходную папку, нажми "Продолжить".',
  ERR_OPENCODE_WORKTREE_CLOSED: 'Рабочая копия OpenCode закрыта. Автоматический перенос недоступен. Чтобы вернуть сообщение в поле ввода, нажми "Изменить".',
  ERR_PROVIDER_STEER_NOT_DELIVERED: "Уточнение не доставлено в исходный ход; выберите дальнейшее действие.",
  [PROVIDER_STEER_UNSUPPORTED_ERROR_CODE]: PROVIDER_STEER_UNSUPPORTED_MESSAGE,
  ERR_PROVIDER_STEER_UNCONFIRMED: "Провайдер не подтвердил уточнение; автоматический повтор не выполнялся.",
});

function safeDeferredError(error, fallbackCode = "ERR_DEFERRED_INPUT_PROCESSING") {
  const candidate = String(error?.code ?? "").trim().toUpperCase();
  const code = Object.hasOwn(DEFERRED_ERROR_MESSAGES, candidate) ? candidate : fallbackCode;
  return { code, message: DEFERRED_ERROR_MESSAGES[code] };
}

function unconfirmedStartCode(item) {
  return (item.deliveryTarget?.provider ?? item.provider) === "opencode"
    ? "ERR_OPENCODE_TURN_START_UNCONFIRMED" : "ERR_CODEX_TURN_START_UNCONFIRMED";
}

export class DeferredInputController {
  constructor({
    pendingInputs,
    queuedInputs,
    isBlocked,
    occupancy = async () => ({ occupied: false, waitReason: null }),
    currentStreamTarget = (item) => item,
    recoverRotatedQueueTarget,
    recoverStreamMessageMode = () => null,
    laneKey = taskRunKey,
    findStarted = async () => null,
    findSteered = async () => null,
    isSteerDispatchBlocked = async () => false,
    steer = async () => null,
    start,
    persist,
    persistDispatch = persist,
    updateMessage,
    pendingKeyboard,
    notifyReturned,
    onStateChange = () => {},
    expire = async () => {},
    expireCommands = null,
    onExpiryError = (error) => console.warn("Cannot maintain message command expiry:", error.message),
    isRetryableLaunchError = isRetryableDeferredLaunchError,
    maxAgeMs = 7 * 24 * 60 * 60 * 1000,
    providerReconciliationMaxAgeMs = 5 * 60 * 1000,
    now = Date.now,
    monotonicNow = () => performance.now(),
    retryDelayMs = 2_000,
    maxRetryDelayMs = 30_000,
    retryJitterRatio = 0.2,
    random = Math.random,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
    commandTrace = null,
  }) {
    this.pendingInputs = pendingInputs;
    this.queuedInputs = queuedInputs;
    this.isBlocked = isBlocked;
    this.occupancy = occupancy;
    this.currentStreamTarget = currentStreamTarget;
    this.recoverRotatedQueueTarget = recoverRotatedQueueTarget;
    this.recoverStreamMessageMode = recoverStreamMessageMode;
    this.laneKey = laneKey;
    this.findStarted = findStarted;
    this.findSteered = findSteered;
    this.isSteerDispatchBlocked = isSteerDispatchBlocked;
    this.steer = steer;
    this.start = start;
    this.persist = persist;
    this.persistDispatch = persistDispatch;
    this.updateMessage = updateMessage;
    this.pendingKeyboard = pendingKeyboard;
    this.notifyReturned = notifyReturned;
    this.onStateChange = onStateChange;
    this.expire = expire;
    this.expireCommands = expireCommands;
    this.expiryTimer = null;
    this.onExpiryError = onExpiryError;
    this.isRetryableLaunchError = isRetryableLaunchError;
    this.maxAgeMs = maxAgeMs;
    this.providerReconciliationMaxAgeMs = Math.max(
      Number(retryDelayMs) || 2_000,
      Number(providerReconciliationMaxAgeMs) || 5 * 60 * 1000,
    );
    this.now = now;
    this.monotonicNow = monotonicNow;
    this.retryDelayMs = retryDelayMs;
    this.maxRetryDelayMs = maxRetryDelayMs;
    this.retryJitterRatio = Math.max(0, Math.min(0.5, Number(retryJitterRatio) || 0));
    this.random = random;
    this.setTimeoutImpl = setTimeoutImpl;
    this.clearTimeoutImpl = clearTimeoutImpl;
    this.commandTrace = commandTrace;
    this.timers = new Map();
    this.processing = new Map();
    this.manualActions = new Map();
    for (const item of [...this.pendingInputs.values(), ...this.queuedInputs.values()]) {
      if (item?.lastError == null && item?.lastErrorCode == null) continue;
      const detail = safeDeferredError({ code: item.lastErrorCode });
      item.lastErrorCode = detail.code;
      item.lastError = detail.message;
    }
  }

  schedule(item, delayMs = this.retryDelayMs) {
    if (!item) return;
    if (intentionallyPaused(item) && !item.dispatchingAt) return;
    const normalizedDelayMs = Math.max(0, Number(delayMs) || 0);
    if (this.timers.has(item.id)) {
      if (normalizedDelayMs > 0) return;
      this.cancelSchedule(item.id);
    }
    const scheduledAtMs = this.now();
    const scheduledAtMonotonicMs = this.monotonicNow();
    const wakeTiming = { scheduledAtMs, dueAtMs: scheduledAtMs + normalizedDelayMs, delayMs: normalizedDelayMs };
    this.traceWake(item, "queued", wakeTiming);
    const timer = this.setTimeoutImpl(() => {
      this.timers.delete(item.id);
      this.traceWake(item, "started", { ...wakeTiming,
        timerLagMs: Math.max(0, this.monotonicNow() - scheduledAtMonotonicMs - normalizedDelayMs) });
      return this.process(item.id)
        .catch((error) => this.recoverScheduledProcessFailure(item, error))
        .catch(() => {});
    }, normalizedDelayMs);
    this.timers.set(item.id, timer);
  }

  traceWake(item, outcome, metadata) {
    try {
      this.commandTrace?.recordBestEffort?.({
        commandId: String(item.clientUserMessageId ?? ""), stage: "deferred-wake", outcome,
        transport: String(item.clientSource ?? "desktop-control").trim().toLowerCase() || "desktop-control",
        metadata,
      });
    } catch { /* A diagnostic sink cannot change scheduling or message ownership. */ }
  }

  retryDelay(attempt) {
    const exponential = Math.min(
      this.maxRetryDelayMs,
      this.retryDelayMs * (2 ** Math.min(Math.max(0, Number(attempt) - 1), 8)),
    );
    const jitter = exponential * this.retryJitterRatio * ((this.random() * 2) - 1);
    return Math.max(0, Math.min(this.maxRetryDelayMs, Math.round(exponential + jitter)));
  }

  async recoverScheduledProcessFailure(expected, error) {
    const current = this.queuedInputs.get(expected?.id) ?? this.pendingInputs.get(expected?.id);
    if (!current || current !== expected) return;
    current.processRecoveryChecks = Number(current.processRecoveryChecks ?? 0) + 1;
    const detail = safeDeferredError(error);
    current.lastErrorCode = detail.code;
    current.lastError = detail.message;
    this.onStateChange(
      current,
      this.queuedInputs.has(current.id) ? "queued" : "pending",
      detail,
    );
    try {
      await this.persist();
    } catch {
      // The in-memory owner remains exact and the bounded retry below gives a
      // transient persistence failure another chance without leaking a rejected
      // timer promise into the process.
    }
    const retained = this.queuedInputs.get(current.id) ?? this.pendingInputs.get(current.id);
    if (retained !== current) return;
    if (!this.queuedInputs.has(current.id) && !autoReleasablePendingConflict(current)) return;
    this.schedule(current, this.retryDelay(current.processRecoveryChecks));
  }

  cancelSchedule(id) {
    const timer = this.timers.get(id);
    if (timer == null) return false;
    this.clearTimeoutImpl(timer);
    this.timers.delete(id);
    return true;
  }

  isProcessing(id) {
    return this.processing.has(id) || this.manualActions.has(id);
  }

  isManualActionBlocked(id) {
    return this.processing.has(id);
  }

  async withManualAction(id, action, operation) {
    const owner = this.processing.get(id);
    const superseded = owner?.editable === true;
    if (superseded) this.processing.delete(id);
    const item = this.queuedInputs.get(id) ?? this.pendingInputs.get(id);
    const manual = { wake: superseded, moving: action === "move" ? item : null };
    this.manualActions.set(id, manual);
    try {
      if (item?.clientUserMessageId && (owner || item.dispatchingAt)) this.commandTrace?.recordBestEffort?.({
        commandId: item.clientUserMessageId, stage: "deferred-manual-ownership", transport: "desktop-control",
        outcome: "started", metadata: { itemId: id, subaction: action, waitReason: item?.waitReason,
          ownership: superseded ? owner.savingWaitReason ? "wait-save-superseded" : "read-superseded"
            : item?.dispatchingAt ? "dispatch-reserved"
            : owner?.worktreeRecovery ? "worktree-recovery" : "queue-transition" },
      });
    } catch { /* Diagnostics cannot change queue ownership. */ }
    try {
      return await operation();
    } finally {
      this.manualActions.delete(id);
      if (manual.wakeLane) this.wakeLane(manual.moving);
      else if (manual.wake && !this.timers.has(id)) this.schedule(this.queuedInputs.get(id) ?? this.pendingInputs.get(id), 0);
    }
  }

  async readEligibility(item, operation) {
    const owner = this.processing.get(item.id);
    if (!owner) return operation(item);
    // Eligibility may change its proposed wait reason, but cannot mutate the
    // live entry until this processor still owns it after the read.
    const candidate = { ...item };
    owner.editable = true;
    const stillOwned = () => this.processing.get(item.id) === owner;
    const claimRecovery = () => {
      if (!stillOwned()) return false;
      // The recovery owner calls this at its checkpoint or native move.
      owner.editable = false;
      owner.worktreeRecovery = true;
      return true;
    };
    try {
      const result = await operation(candidate, claimRecovery);
      if (!stillOwned()) return SUPERSEDED_ELIGIBILITY;
      if (candidate.waitReason == null) delete item.waitReason;
      else item.waitReason = candidate.waitReason;
      return result;
    } catch (error) {
      if (!stillOwned()) return SUPERSEDED_ELIGIBILITY;
      throw error;
    } finally {
      owner.editable = false;
    }
  }

  async process(id) {
    const manual = this.manualActions.get(id);
    if (manual) {
      manual.wake = true;
      return;
    }
    this.expireCommands?.();
    let queuedItem = this.queuedInputs.get(id);
    const pendingItem = this.pendingInputs.get(id);
    const item = queuedItem ?? (autoReleasablePendingConflict(pendingItem) || streamMessage(pendingItem)
      || pendingItem?.manualOpenCodeSteer ? pendingItem : null);
    if (!item || item.manualAction || item.composerTransfer?.token || this.processing.has(id)) return;
    const owner = { editable: false };
    this.processing.set(id, owner);
    try {
      if (item.manualOpenCodeSteer) {
        if (item.steerTargetTurnId) await this.processSteer(item, {
          reconcileOnly: !queuedItem || item.waitReason !== "provider-steer-scheduled",
        });
        return;
      }
      // A live rotation can commit before its queue projection is saved.
      // Reconcile before touching dispatch markers or choosing a lane.
      const recoveredTarget = queuedItem && !intentionallyPaused(item) && !item.dispatchingAt
        && this.recoverRotatedQueueTarget?.(item);
      if (recoveredTarget) {
        await recoveredTarget;
        if (this.queuedInputs.get(id) !== item || intentionallyPaused(item)) return;
      }
      if (queuedItem && item.conflictKind === "message-intake" && item.streamId
        && item.clientSource === "mcp" && !item.followUpMode && !item.dispatchingAt
        && !item.dispatchingRunId && !item.lastErrorCode && !intentionallyPaused(item)) {
        const mode = await this.recoverStreamMessageMode(item);
        if (this.queuedInputs.get(id) !== item || intentionallyPaused(item)) return;
        if (mode === "steer") {
          item.followUpMode = mode;
          try { await this.persist(); }
          catch (error) { delete item.followUpMode; throw error; }
        }
      }
      if (streamMessage(item)) {
        // The command receipt can settle after a fallback was queued. Consult
        // the same owner before choosing a different provider attempt.
        const recovered = await this.findSteered(item);
        if (recovered?.cancelled) {
          this.queuedInputs.delete(id);
          this.pendingInputs.delete(id);
          await this.persist();
          this.scheduleNextForTask(item);
          return;
        }
        if (recovered) {
          this.pendingInputs.delete(id);
          await this.finishSteer(item, recovered);
          return;
        }
        const admitted = !item.dispatchingAt ? await this.findStarted(item) : null;
        if (admitted) {
          this.queuedInputs.delete(id);
          this.pendingInputs.delete(id);
          this.onStateChange(item, "started", admitted);
          await this.persist();
          this.scheduleNextForTask(item);
          return;
        }
        if (!queuedItem && recoverableStreamMessage(item)) {
          await this.queueStreamMessage(item);
          queuedItem = item;
        }
      }
      if (!queuedItem) {
        if (streamMessage(item)) {
          if (item.lastErrorCode === "ERR_PROVIDER_STEER_UNCONFIRMED") {
            item.providerReconciliationChecks = Number(item.providerReconciliationChecks ?? 0) + 1;
            this.schedule(item, this.retryDelay(item.providerReconciliationChecks));
          }
          return;
        }
        const released = await this.releaseResolvedTaskConflict(item, owner);
        if (this.processing.get(id) !== owner) return;
        if (released) this.schedule(item, 0);
        else if (this.pendingInputs.has(id)) {
          item.blockedChecks = Number(item.blockedChecks ?? 0) + 1;
          this.schedule(item, this.retryDelay(item.blockedChecks));
        }
        return;
      }
      if (intentionallyPaused(item) && !item.dispatchingAt) return;
      if (!streamMessage(item) && !intentionallyPaused(item)
        && (item.paused === true || item.waitReason === "provider-thread-active")) {
        const occupied = await this.refreshActiveWriterWait(item);
        if (occupied) return;
      }
      let activeSteer = (item.conflictKind === "message-steer" || streamMessage(item)) && Boolean(item.dispatchingAt);
      if ((item.conflictKind === "message-steer" || streamMessage(item)) && !item.dispatchingAt) {
        if (streamMessage(item)) {
          const target = await this.currentStreamTarget(item);
          if (intentionallyPaused(item)) return;
          if (!target || target.streamId !== item.streamId) {
            this.schedule(item, this.retryDelayMs);
            return;
          }
          // This bounded target is persisted by the existing dispatch fence.
          // Intake identity, payload, order and receipt namespace stay intact.
          item.deliveryTarget = Object.fromEntries([
            "streamId", "provider", "projectRoot", "threadId", "taskTitle",
          ].flatMap((key) => target[key] == null ? [] : [[key, target[key]]]));
          delete item.paused;
          delete item.waitReason;
          const barrier = await this.readEligibility(item, candidate =>
            this.traceAdmissionStep(candidate, "deferred-steer-barrier", () => this.isSteerDispatchBlocked(candidate)));
          if (barrier === SUPERSEDED_ELIGIBILITY) return;
          if (barrier) {
            this.schedule(item, this.retryDelayMs);
            return;
          }
          if (intentionallyPaused(item)) return;
        }
        const occupancy = await this.readEligibility(item, (candidate, claimRecovery) =>
          this.occupancy(candidate, this.admissionTrace(candidate), claimRecovery));
        if (occupancy === SUPERSEDED_ELIGIBILITY) return;
        if (intentionallyPaused(item)) return;
        if (streamMessage(item)) {
          const run = occupancy?.run;
          const unsupportedSteer = item.steerUnsupportedProvider
            && item.steerUnsupportedProvider === item.deliveryTarget?.provider;
          activeSteer = Boolean(occupancy?.occupied && run?.turnId)
            && !unsupportedSteer
            && !(item.steerRejectedRunId === run.id && item.steerRejectedTurnId === run.turnId);
          if (activeSteer) {
            item.steerTargetRunId = run.id;
            item.steerTargetTurnId = run.turnId;
          }
        } else activeSteer = steerTargetsOccupancy(item, occupancy);
        if (!activeSteer && !streamMessage(item)) {
          await this.requireSteerDecision(item);
          return;
        }
      }
      if (!activeSteer || (streamMessage(item) && !item.dispatchingAt)) {
        const oldest = this.oldestForTask(item, {
          includePending: true, runnableOnly: true, streamMessagesOnly: activeSteer,
        });
        if (oldest?.id !== id) {
          if (this.pendingInputs.has(oldest?.id)) {
            const released = await this.releaseResolvedTaskConflict(oldest);
            if (released) this.schedule(oldest, 0);
            else if (autoReleasablePendingConflict(oldest)) this.schedule(item);
          } else {
            this.schedule(oldest, 0);
          }
          return;
        }
      }
      delete item.recheckRequested;
      const createdAt = Date.parse(String(item.createdAt ?? ""));
      if (!(this.expireCommands && item.clientUserMessageId)
        && Number.isFinite(createdAt) && this.now() - createdAt >= this.maxAgeMs) {
        this.queuedInputs.delete(id);
        await this.expire(item);
        await this.persist();
        this.scheduleNextForTask(item);
        return;
      }
      if (activeSteer) {
        await this.processSteer(item, { readbackChecked: streamMessage(item) });
        return;
      }
      const recoveredRun = await this.findStarted(item);
      if (recoveredRun) {
        this.queuedInputs.delete(id);
        delete item.dispatchingAt;
        delete item.lastError;
        delete item.lastErrorCode;
        delete item.lastAttemptAt;
        delete item.waitReason;
        delete item.providerReconciliationStartedAt;
        delete item.providerReconciliationChecks;
        this.onStateChange(item, "started", recoveredRun);
        await this.persist();
        await this.updateMessage(item, `▶️ Сообщение из очереди уже выполняется в потоке «${item.taskTitle}».`);
        this.scheduleNextForTask(item);
        return;
      }
      if (item.waitReason === "provider-start-unconfirmed") {
        const reconciliationStartedAt = Date.parse(String(item.providerReconciliationStartedAt ?? ""));
        const reconciliationAgeMs = Number.isFinite(reconciliationStartedAt)
          ? this.now() - reconciliationStartedAt
          : 0;
        if (reconciliationAgeMs < this.providerReconciliationMaxAgeMs) {
          item.providerReconciliationChecks = Number(item.providerReconciliationChecks ?? 0) + 1;
          this.onStateChange(item, "reconciling");
          await this.persist();
          this.schedule(item, this.retryDelay(item.providerReconciliationChecks));
          return;
        }
        delete item.dispatchingAt;
        delete item.waitReason;
        delete item.providerReconciliationStartedAt;
        delete item.providerReconciliationChecks;
        item.lastErrorCode = unconfirmedStartCode(item);
        item.lastError = DEFERRED_ERROR_MESSAGES[item.lastErrorCode];
        this.queuedInputs.delete(id);
        this.pendingInputs.set(id, item);
        this.onStateChange(item, "pending");
        await this.persist();
        await this.updateMessage(
          item,
          `⚠️ ${item.lastError}\n\nСообщение сохранено. Выберите дальнейшее действие:`,
          this.pendingKeyboard(item),
        );
        await this.notifyReturned(item);
        return;
      }
      if (item.dispatchingAt) {
        delete item.dispatchingAt;
        this.onStateChange(item, "queued");
        await this.persist();
      }
      const priorWaitReason = item.waitReason;
      const trace = this.admissionTrace(item);
      const blocked = await this.readEligibility(item, (candidate, claimRecovery) =>
        trace("deferred-eligibility", () => this.isBlocked(candidate, trace, claimRecovery)));
      if (blocked === SUPERSEDED_ELIGIBILITY) return;
      if (this.queuedInputs.get(id) !== item || intentionallyPaused(item)) return;
      if (blocked) {
        const activityError = ACTIVITY_WAIT_ERRORS[item.waitReason];
        if (activityError) {
          await this.pauseForDeferredActivity(item, { error: { code: activityError }, retry: false });
          return;
        }
        if (priorWaitReason !== item.waitReason) {
          await this.persistWaitReason(item, owner, trace);
          if (this.processing.get(id) !== owner || intentionallyPaused(item)) return;
        }
        if (item.waitReason === "provider-thread-active") {
          await this.pauseForDeferredActivity(item);
          return;
        }
        item.blockedChecks = Number(item.blockedChecks ?? 0) + 1;
        this.schedule(item, this.retryDelay(item.blockedChecks));
        return;
      }
      if (!this.canReserveFifoDispatch(item)) return;
      await this.reserveDispatch(item);
      // A manual pause may arrive while eligibility or its durable save waits.
      // No provider call has happened yet, so leave the same item cancellable.
      if (intentionallyPaused(item)) {
        delete item.dispatchingAt;
        await this.persist();
        return;
      }
      let started;
      const dispatchSpan = this.commandTrace?.startBestEffortSpan?.({
        commandId: String(item.clientUserMessageId ?? ""),
        stage: "dispatch",
        transport: String(item.clientSource ?? "desktop-control").trim().toLowerCase() || "desktop-control",
        metadata: { itemId: item.id, retryCount: Number(item.attempts ?? 0) },
      });
      try {
        started = await this.start(item);
        dispatchSpan?.finish({
          outcome: "succeeded",
          queueDepth: this.queuedInputs.size,
          metadata: { runId: started?.id ?? started?.run?.id ?? null },
        });
      } catch (error) {
        const unconfirmed = isUnconfirmedDeferredLaunchError(error);
        const retryable = !unconfirmed && this.isRetryableLaunchError(error, item);
        const waitReason = retryable
          ? deferredLaunchWaitReason(error) ?? "provider-temporarily-unavailable"
          : null;
        dispatchSpan?.finish({
          outcome: unconfirmed ? "unknown" : retryable ? "queued" : "failed",
          queueDepth: this.queuedInputs.size,
          metadata: {
            errorCode: safeDeferredError(error).code,
            ...(waitReason ? { waitReason } : {}),
          },
        });
        if (retryable) {
          if (waitReason === "provider-thread-active") {
            await this.pauseForDeferredActivity(item, { error, waitReason, attempted: true });
            return;
          }
        }
        item.lastAttemptAt = new Date(this.now()).toISOString();
        item.attempts = Number(item.attempts ?? 0) + 1;
        if (unconfirmed) {
          item.waitReason = "provider-start-unconfirmed";
          item.providerReconciliationStartedAt ||= item.lastAttemptAt;
          item.providerReconciliationChecks = 0;
          const detail = safeDeferredError(error, unconfirmedStartCode(item));
          item.lastErrorCode = detail.code;
          item.lastError = detail.message;
          this.onStateChange(item, "reconciling", detail);
          await this.persist();
          this.schedule(item, this.retryDelayMs);
          return;
        }
        delete item.dispatchingAt;
        if (retryable) {
          delete item.lastError;
          delete item.lastErrorCode;
          item.waitReason = waitReason;
          const detail = safeDeferredError(error);
          this.onStateChange(item, "retrying", detail);
          await this.persist();
          this.schedule(item, this.retryDelay(item.attempts));
          return;
        }
        delete item.waitReason;
        const detail = safeDeferredError(error, "ERR_DEFERRED_INPUT_START");
        item.lastErrorCode = detail.code;
        item.lastError = detail.message;
        item.laneReleased = true;
        this.queuedInputs.delete(id);
        this.pendingInputs.set(id, item);
        this.onStateChange(item, "pending", detail);
        await this.persist();
        await this.updateMessage(
          item,
          `⚠️ Не удалось запустить сообщение из очереди: ${item.lastError}\n\nСообщение сохранено. Выберите дальнейшее действие:`,
          this.pendingKeyboard(item),
        );
        await this.notifyReturned(item);
        this.scheduleNextForTask(item);
        return;
      }
      if (started?.deferredOutcome?.paused) {
        delete item.dispatchingAt;
        this.onStateChange(item, "queued");
        await this.persist();
        return;
      }
      this.queuedInputs.delete(id);
      if (started?.deferredOutcome) {
        if (!started.deferredOutcome.cancelled) await this.finishSteer(item, started.deferredOutcome);
        else await this.persist();
        this.scheduleNextForTask(item);
        return;
      }
      delete item.dispatchingAt;
      delete item.lastError;
      delete item.lastErrorCode;
      delete item.lastAttemptAt;
      delete item.waitReason;
      delete item.blockedChecks;
      this.onStateChange(item, "started", started);
      await this.persist();
      await this.updateMessage(item, `▶️ Сообщение из очереди отправлено в поток «${item.taskTitle}».`);
      this.scheduleNextForTask(item);
    } finally {
      if (this.processing.get(id) === owner) {
        this.processing.delete(id);
        if (item.recheckRequested === true
          && (this.queuedInputs.has(id) || this.pendingInputs.has(id))) {
          delete item.recheckRequested;
          this.cancelSchedule(id);
          this.schedule(item, 0);
        }
      }
    }
  }

  admissionTrace(item) {
    return (stage, operation, metadata) => this.traceAdmissionStep(item, stage, operation, metadata);
  }

  async persistWaitReason(item, owner, trace) {
    this.onStateChange(item, "queued");
    // The runtime writer orders snapshots. A wait-only update cannot reserve
    // dispatch; the next owner may act while that snapshot is saving.
    owner.editable = !owner.worktreeRecovery && !item.dispatchingAt;
    owner.savingWaitReason = true;
    try {
      await trace("deferred-wait-reason-persist", () => this.persist());
    } catch (error) {
      if (this.processing.get(item.id) === owner) throw error;
    } finally {
      owner.editable = false;
      owner.savingWaitReason = false;
    }
  }

  canReserveFifoDispatch(item, streamMessagesOnly = false) {
    // A move updates order in memory before its save can succeed or roll back.
    for (const manual of this.manualActions.values()) {
      if (manual.moving && this.taskKey(manual.moving) === this.taskKey(item)) {
        manual.wakeLane = true;
        return false;
      }
    }
    const oldest = this.oldestForTask(item, { includePending: true, runnableOnly: true, streamMessagesOnly,
      openCodeSteerTarget: item.manualOpenCodeSteer ? item : null });
    if (oldest === item) return true;
    if (item.manualOpenCodeSteer && oldest) {
      try {
        this.commandTrace?.recordBestEffort?.({
          commandId: item.clientUserMessageId, stage: "deferred-steer-fifo-wait",
          transport: item.clientSource ?? "desktop-control", outcome: "queued",
          metadata: { itemId: item.id, precedingItemId: oldest.id, waitReason: oldest.waitReason },
        });
      } catch { /* Trace failures cannot change dispatch ordering. */ }
    }
    this.schedule(oldest, 0);
    return false;
  }

  async reserveDispatch(item) {
    const beforeDispatch = Object.getOwnPropertyDescriptors(item);
    delete item.blockedChecks;
    delete item.laneReleased;
    item.dispatchingAt = new Date(this.now()).toISOString();
    this.onStateChange(item, "dispatching");
    try {
      await this.traceAdmissionStep(item, "deferred-dispatch-persist", () => this.persistDispatch(item));
    } catch (error) {
      restoreWaitState(item, beforeDispatch);
      this.onStateChange(item, "queued");
      throw error;
    }
  }

  async traceAdmissionStep(item, stage, operation, metadata) {
    let span;
    try {
      span = this.commandTrace?.startBestEffortSpan?.({
        commandId: String(item.clientUserMessageId ?? ""),
        transport: String(item.clientSource ?? "desktop-control").trim().toLowerCase() || "desktop-control",
        stage, recordStarted: true,
      });
    } catch { /* Diagnostics cannot affect eligibility. */ }
    const finish = (outcome, error, extra = {}) => {
      try { span?.finish({ outcome, metadata: error
        ? { ...extra, errorCode: /^[A-Z][A-Z0-9_]{0,63}$/u.test(String(error.code))
          ? error.code : "ERR_DEFERRED_ADMISSION" } : extra }); }
      catch { /* Preserve the owning operation's outcome. */ }
    };
    try {
      const result = await operation();
      const createdAt = Date.parse(String(item.createdAt ?? ""));
      const waitReason = stage === "deferred-steer-barrier" ? result : item.waitReason;
      let extra = {};
      try { extra = metadata?.(result) ?? {}; } catch { /* Telemetry is best-effort. */ }
      finish("succeeded", null, ["deferred-eligibility", "deferred-steer-barrier"].includes(stage) ? {
        blocked: Boolean(result),
        waitReason: /^[a-z][a-z0-9-]{0,63}$/u.test(String(waitReason)) ? waitReason : null,
        queueAgeMs: Number.isFinite(createdAt) ? Math.max(0, this.now() - createdAt) : null,
      } : extra);
      return result;
    } catch (error) {
      const timing = {};
      for (const key of ["queueWaitMs", "readMs"]) {
        const value = error?.timing?.[key];
        if (Number.isFinite(value) && value >= 0) timing[key] = value;
      }
      finish("failed", error, timing);
      throw error;
    }
  }

  async processSteer(item, { readbackChecked = false, reconcileOnly = false } = {}) {
    const id = item.id;
    if (item.dispatchingAt || reconcileOnly) {
      const recovered = readbackChecked ? null : await this.findSteered(item);
      if (recovered?.cancelled) {
        this.queuedInputs.delete(id);
        this.pendingInputs.delete(id);
        await this.persist();
        this.scheduleNextForTask(item);
        return;
      }
      if (item.manualOpenCodeSteer && recovered?.steerRejected) {
        await this.requireSteerDecision(item);
        return;
      }
      if (item.manualOpenCodeSteer && recovered?.steerPending) {
        await this.reconcileSteer(item, recovered);
        return;
      }
      if (recovered) {
        await this.finishSteer(item, recovered);
        return;
      }
      if (!item.dispatchingAt) return;
      const reconciliationStartedAt = Date.parse(String(
        item.providerReconciliationStartedAt ?? item.dispatchingAt ?? "",
      ));
      const reconciliationAgeMs = Number.isFinite(reconciliationStartedAt)
        ? this.now() - reconciliationStartedAt
        : 0;
      if (item.manualOpenCodeSteer || reconciliationAgeMs < this.providerReconciliationMaxAgeMs) {
        if (item.waitReason !== "provider-steer-inbox") item.waitReason = "provider-steer-unconfirmed";
        item.providerReconciliationStartedAt ||= item.dispatchingAt;
        item.providerReconciliationChecks = Number(item.providerReconciliationChecks ?? 0) + 1;
        this.onStateChange(item, "reconciling");
        await this.persist();
        this.schedule(item, this.retryDelay(item.providerReconciliationChecks));
        return;
      }
      delete item.dispatchingAt;
      delete item.waitReason;
      delete item.providerReconciliationStartedAt;
      delete item.providerReconciliationChecks;
      item.lastError = "Провайдер не подтвердил уточнение; автоматический повтор не выполнялся.";
      item.lastErrorCode = "ERR_PROVIDER_STEER_UNCONFIRMED";
      this.queuedInputs.delete(id);
      this.pendingInputs.set(id, item);
      this.onStateChange(item, "pending");
      await this.persist();
      await this.updateMessage(
        item,
        `⚠️ ${item.lastError}\n\nСообщение сохранено. Выберите дальнейшее действие:`,
        this.pendingKeyboard(item),
      );
      await this.notifyReturned(item);
      return;
    }

    const blocked = await this.traceAdmissionStep(item, "deferred-eligibility", () => this.isSteerDispatchBlocked(item));
    if (intentionallyPaused(item)) return;
    if (blocked) {
      item.blockedChecks = Number(item.blockedChecks ?? 0) + 1;
      this.schedule(item, this.retryDelay(item.blockedChecks));
      return;
    }
    if (streamMessage(item) && !this.canReserveFifoDispatch(item, true)) return;
    await this.reserveDispatch(item);
    if (intentionallyPaused(item)) {
      delete item.dispatchingAt;
      await this.persist();
      return;
    }
    const dispatchSpan = this.commandTrace?.startBestEffortSpan?.({
      commandId: String(item.clientUserMessageId ?? ""),
      stage: "dispatch",
      transport: String(item.clientSource ?? "desktop-control").trim().toLowerCase() || "desktop-control",
      metadata: { itemId: item.id, operation: "steer",
        ...(item.manualOpenCodeSteer ? { runId: item.steerTargetRunId, turnId: item.steerTargetTurnId } : {}) },
    });
    try {
      const steered = await this.steer(item);
      if (steered?.paused) {
        delete item.dispatchingAt;
        this.onStateChange(item, "queued");
        await this.persist();
        dispatchSpan?.finish({ outcome: "queued", queueDepth: this.queuedInputs.size });
        return;
      }
      if (steered?.cancelled) {
        this.queuedInputs.delete(id);
        this.pendingInputs.delete(id);
        await this.persist();
        this.scheduleNextForTask(item);
        return;
      }
      if (!steered) {
        dispatchSpan?.finish({
          outcome: "failed",
          queueDepth: this.queuedInputs.size,
          metadata: { errorCode: "ERR_PROVIDER_STEER_NOT_DELIVERED" },
        });
        if (streamMessage(item) && !item.manualOpenCodeSteer) await this.queueStreamMessage(item, { rejected: true });
        else await this.requireSteerDecision(item);
        return;
      }
      if (steered.steerPending === true) {
        dispatchSpan?.finish({
          outcome: steered.providerInboxAccepted ? "queued" : "unknown", queueDepth: this.queuedInputs.size,
          metadata: { nativeMessageId: steered.nativeMessageId },
        });
        await this.reconcileSteer(item, steered);
        return;
      }
      dispatchSpan?.finish({
        outcome: "succeeded",
        queueDepth: this.queuedInputs.size,
        metadata: { runId: steered.runId ?? null, turnId: steered.turnId ?? null },
      });
      await this.finishSteer(item, steered);
    } catch (error) {
      if (providerSteerUnsupported(error)) {
        dispatchSpan?.finish({
          outcome: "failed",
          queueDepth: this.queuedInputs.size,
          metadata: { errorCode: PROVIDER_STEER_UNSUPPORTED_ERROR_CODE },
        });
        if (streamMessage(item) && !item.manualOpenCodeSteer) {
          await this.queueStreamMessage(item, { unsupportedProvider: item.deliveryTarget?.provider ?? item.provider });
        } else {
          await this.requireSteerDecision(item, error);
        }
        return;
      }
      if (error?.deliveryOutcome === "not-sent") {
        const detail = safeDeferredError(error);
        dispatchSpan?.finish({
          outcome: "failed", queueDepth: this.queuedInputs.size,
          metadata: { errorCode: detail.code },
        });
        await this.requireSteerDecision(item, error);
        return;
      }
      dispatchSpan?.finish({
        outcome: "unknown",
        queueDepth: this.queuedInputs.size,
        metadata: { errorCode: safeDeferredError(error, "ERR_PROVIDER_STEER_UNCONFIRMED").code },
      });
      await this.reconcileSteer(item, error);
    }
  }

  async reconcileSteer(item, evidence) {
    const previous = Object.getOwnPropertyDescriptors(item);
    const newInbox = item.manualOpenCodeSteer && evidence.providerInboxAccepted === true
      && (item.waitReason !== "provider-steer-inbox"
        || (evidence.nativeMessageId && evidence.nativeMessageId !== item.nativeSteerMessageId));
    const owner = this.processing.get(item.id);
    if (newInbox && owner) owner.savingSteerInbox = true;
    const detail = safeDeferredError(evidence, "ERR_PROVIDER_STEER_UNCONFIRMED");
    item.waitReason = evidence.providerInboxAccepted || item.waitReason === "provider-steer-inbox"
      ? "provider-steer-inbox" : "provider-steer-unconfirmed";
    if (item.waitReason === "provider-steer-unconfirmed") {
      item.lastErrorCode = detail.code;
      item.lastError = detail.message;
    }
    if (evidence.nativeMessageId) item.nativeSteerMessageId = evidence.nativeMessageId;
    item.providerReconciliationStartedAt ||= item.dispatchingAt;
    item.providerReconciliationChecks ??= 0;
    try {
      if (newInbox) await this.traceAdmissionStep(item, "deferred-steer-inbox-persist", () => this.persist());
      else await this.persist();
    } catch (error) {
      // A failed projection must not become the next native cancellation's proof.
      restoreWaitState(item, previous);
      throw error;
    } finally {
      if (newInbox && owner) owner.savingSteerInbox = false;
    }
    this.onStateChange(item, "reconciling", detail);
    this.schedule(item, this.retryDelayMs);
    if (newInbox) {
      // OpenCode owns this input now. Only another steer to the same exact
      // turn may pass it; ordinary dispatch still waits for settlement.
      const next = this.oldestForTask(item, { includePending: true, runnableOnly: true, streamMessagesOnly: true,
        openCodeSteerTarget: item });
      if (next?.manualOpenCodeSteer) this.schedule(next, 0);
    }
  }

  async queueStreamMessage(item, { rejected = false, unsupportedProvider = null } = {}) {
    const previous = Object.getOwnPropertyDescriptors(item);
    const wasPending = this.pendingInputs.has(item.id);
    if (rejected) {
      item.steerRejectedRunId = item.steerTargetRunId;
      item.steerRejectedTurnId = item.steerTargetTurnId;
    }
    if (unsupportedProvider) item.steerUnsupportedProvider = unsupportedProvider;
    for (const key of ["dispatchingAt", "lastError", "lastErrorCode", "laneReleased",
      "waitReason", "blockedChecks", "providerReconciliationStartedAt", "providerReconciliationChecks"]) {
      delete item[key];
    }
    this.pendingInputs.delete(item.id);
    this.queuedInputs.set(item.id, item);
    this.onStateChange(item, "queued");
    try { await this.persist(); }
    catch (error) {
      restoreWaitState(item, previous);
      if (wasPending) {
        this.queuedInputs.delete(item.id);
        this.pendingInputs.set(item.id, item);
      }
      throw error;
    }
    await this.updateMessage(item, unsupportedProvider
      ? `${PROVIDER_STEER_UNSUPPORTED_MESSAGE} Сообщение сохранено в очереди потока.`
      : "Сообщение сохранено для текущего потока; доставка продолжится в обычном режиме.");
    // Re-resolve once on the next ordinary wake. A rejected still-active turn
    // waits for its terminal/new-turn event instead of spinning on turn/steer.
    this.schedule(item, this.retryDelayMs);
  }

  async requireSteerDecision(item, error = { code: "ERR_PROVIDER_STEER_NOT_DELIVERED" }) {
    const detail = safeDeferredError(error);
    const previous = Object.getOwnPropertyDescriptors(item);
    if (item.manualOpenCodeSteer) item.steerRequiresDecision = true;
    delete item.dispatchingAt;
    delete item.manualOpenCodeSteer;
    delete item.nativeSteerMessageId;
    delete item.waitReason;
    delete item.blockedChecks;
    delete item.recheckRequested;
    delete item.providerReconciliationStartedAt;
    delete item.providerReconciliationChecks;
    item.lastErrorCode = detail.code;
    item.lastError = detail.message;
    item.laneReleased = true;
    this.queuedInputs.delete(item.id);
    this.pendingInputs.set(item.id, item);
    this.onStateChange(item, "pending", detail);
    try {
      await this.persist();
    } catch (error) {
      this.pendingInputs.delete(item.id);
      for (const key of Reflect.ownKeys(item)) delete item[key];
      Object.defineProperties(item, previous);
      this.queuedInputs.set(item.id, item);
      this.onStateChange(item, "queued", safeDeferredError(error));
      throw error;
    }
    await this.updateMessage(
      item,
      `⚠️ ${item.lastError}\n\nСообщение сохранено. Выберите дальнейшее действие:`,
      this.pendingKeyboard(item),
    );
    await this.notifyReturned(item);
    this.wakeLane(item);
  }

  async finishSteer(item, steered) {
    const reconcilingManualSteer = item.manualOpenCodeSteer;
    const previous = reconcilingManualSteer ? Object.getOwnPropertyDescriptors(item) : null;
    const wasPending = this.pendingInputs.delete(item.id);
    this.queuedInputs.delete(item.id);
    delete item.manualOpenCodeSteer;
    delete item.dispatchingAt;
    delete item.lastError;
    delete item.lastErrorCode;
    delete item.lastAttemptAt;
    delete item.waitReason;
    delete item.blockedChecks;
    delete item.providerReconciliationStartedAt;
    delete item.providerReconciliationChecks;
    this.onStateChange(item, "steered", steered);
    try { await this.persist(); }
    catch (error) {
      if (previous) {
        restoreWaitState(item, previous);
        (wasPending ? this.pendingInputs : this.queuedInputs).set(item.id, item);
        this.schedule(item, this.retryDelayMs);
      }
      throw error;
    }
    if (reconcilingManualSteer) this.commandTrace?.recordBestEffort?.({
      commandId: item.clientUserMessageId, stage: "deferred-steer-retired",
      transport: item.clientSource ?? "desktop-control", outcome: "succeeded",
      metadata: { itemId: item.id, runId: steered.runId, turnId: steered.turnId, nativeMessageId: steered.nativeMessageId },
    });
    await this.updateMessage(item, `▶️ Уточнение добавлено в текущий ход потока «${item.taskTitle}».`);
    this.scheduleNextForTask(item);
  }

  async releaseResolvedTaskConflict(item, owner = null) {
    if (!item || !autoReleasablePendingConflict(item) || !this.pendingInputs.has(item.id)) {
      return false;
    }
    const localOwner = owner ?? { editable: false };
    if (!owner) {
      if (this.isProcessing(item.id)) return false;
      this.processing.set(item.id, localOwner);
    }
    try {
      const blocked = await this.readEligibility(item, (candidate, claimRecovery) =>
        this.isBlocked(candidate, this.admissionTrace(candidate), claimRecovery));
      if (blocked || this.pendingInputs.get(item.id) !== item) return false;
      const previous = Object.getOwnPropertyDescriptors(item);
      this.pendingInputs.delete(item.id);
      item.conflictKind = null;
      item.allowForce = false;
      delete item.lastError;
      delete item.lastErrorCode;
      delete item.waitReason;
      delete item.paused;
      delete item.recheckRequested;
      delete item.laneReleased;
      delete item.processRecoveryChecks;
      this.queuedInputs.set(item.id, item);
      this.onStateChange(item, "queued");
      try {
        await this.persist();
      } catch (error) {
        this.queuedInputs.delete(item.id);
        for (const key of Reflect.ownKeys(item)) delete item[key];
        Object.defineProperties(item, previous);
        this.pendingInputs.set(item.id, item);
        this.onStateChange(item, "pending", safeDeferredError(error));
        throw error;
      }
      await this.updateMessage(
        item,
        `▶️ Предыдущий ход завершён. Сообщение поставлено в очередь потока «${item.taskTitle}».`,
      );
      return true;
    } finally {
      if (!owner && this.processing.get(item.id) === localOwner) this.processing.delete(item.id);
    }
  }

  async pauseForDeferredActivity(item, options = {}) {
    const previous = Object.getOwnPropertyDescriptors(item);
    item.paused = true;
    delete item.dispatchingAt;
    delete item.recheckRequested;
    if (options.waitReason) item.waitReason = options.waitReason;
    const detail = options.error ? safeDeferredError(options.error) : null;
    if (options.retry === false) {
      delete item.waitReason;
      item.lastErrorCode = detail.code;
      item.lastError = detail.message;
    }
    if (options.attempted) {
      item.lastAttemptAt = new Date(this.now()).toISOString();
      item.attempts = Number(item.attempts ?? 0) + 1;
      delete item.lastError;
      delete item.lastErrorCode;
    }
    try {
      await this.persist();
    } catch (error) {
      restoreWaitState(item, previous);
      this.schedule(item, this.retryDelay(Number(item.blockedChecks ?? 0) + 1));
      throw error;
    }
    this.onStateChange(item, "paused", detail);
    if (options.retry !== false) {
      item.blockedChecks = Number(item.blockedChecks ?? 0) + 1;
      this.schedule(item, this.retryDelay(item.blockedChecks));
    }
  }

  async refreshActiveWriterWait(item) {
    const current = await this.readEligibility(item, (candidate, claimRecovery) =>
      this.occupancy(candidate, this.admissionTrace(candidate), claimRecovery));
    if (current === SUPERSEDED_ELIGIBILITY || this.queuedInputs.get(item.id) !== item || intentionallyPaused(item)) return true;
    if (current?.occupied) {
      const activityError = ACTIVITY_WAIT_ERRORS[current.waitReason];
      if (activityError) {
        await this.pauseForDeferredActivity(item, { error: { code: activityError }, retry: false });
        return true;
      }
      if (normalizeTaskExecutionOwner(current.run?.executionOwner) === TASK_EXECUTION_OWNERS.HUB) {
        // Old releases also used the external-writer pause for Hub's own run.
        // Reclassify only this observed automatic pause; manual pause wins.
        const previous = Object.getOwnPropertyDescriptors(item);
        delete item.paused;
        item.waitReason = current.waitReason;
        try { await this.persist(); }
        catch (error) {
          restoreWaitState(item, previous);
          this.schedule(item, this.retryDelay(Number(item.blockedChecks ?? 0) + 1));
          throw error;
        }
        this.onStateChange(item, "queued");
        item.blockedChecks = Number(item.blockedChecks ?? 0) + 1;
        this.schedule(item, this.retryDelay(item.blockedChecks));
        return true;
      }
      await this.pauseForDeferredActivity(item, {
        waitReason: current.waitReason ?? "provider-thread-active",
      });
      return true;
    }
    const previous = Object.getOwnPropertyDescriptors(item);
    delete item.paused;
    delete item.waitReason;
    delete item.recheckRequested;
    delete item.blockedChecks;
    try {
      await this.persist();
    } catch (error) {
      restoreWaitState(item, previous);
      this.schedule(item, this.retryDelay(Number(item.blockedChecks ?? 0) + 1));
      throw error;
    }
    this.onStateChange(item, "queued");
    return false;
  }

  taskKey(item) {
    return this.laneKey(item);
  }

  queuedBehindPending(items) {
    const blocked = new Set();
    if (!items.length || !this.pendingInputs.size) return blocked;
    const oldestPendingByLane = new Map();
    for (const candidate of this.pendingInputs.values()) {
      if (!deferredFifoEligible(candidate, true, true)) continue;
      const lane = this.taskKey(candidate);
      const order = deferredFifoOrder(candidate);
      oldestPendingByLane.set(lane, Math.min(oldestPendingByLane.get(lane) ?? Infinity, order));
    }
    for (const item of items) {
      // Pending entries precede queued entries on a tied FIFO order.
      if (oldestPendingByLane.get(this.taskKey(item)) <= deferredFifoOrder(item)) blocked.add(item.id);
    }
    return blocked;
  }

  hasDurableSteerInbox(item) {
    return item.manualOpenCodeSteer === true && item.provider === "opencode"
      && Boolean(item.dispatchingAt && item.nativeSteerMessageId && item.steerTargetRunId && item.steerTargetTurnId)
      && item.waitReason === "provider-steer-inbox" && !this.processing.get(item.id)?.savingSteerInbox;
  }

  oldestForTask(item, { includePending = false, runnableOnly = false, streamMessagesOnly = false,
    openCodeSteerTarget = null } = {}) {
    const key = this.taskKey(item);
    let oldest = null;
    let oldestAt = Number.POSITIVE_INFINITY;
    const candidates = includePending
      ? [...this.pendingInputs.values(), ...this.queuedInputs.values()]
      : this.queuedInputs.values();
    for (const candidate of candidates) {
      if (streamMessagesOnly && !streamMessage(candidate)) continue;
      if (!deferredFifoEligible(candidate, this.pendingInputs.has(candidate.id), runnableOnly)) continue;
      if (this.taskKey(candidate) !== key) continue;
      if (openCodeSteerTarget && this.hasDurableSteerInbox(candidate)
        && candidate.threadId === openCodeSteerTarget.threadId
        && candidate.steerTargetRunId === openCodeSteerTarget.steerTargetRunId
        && candidate.steerTargetTurnId === openCodeSteerTarget.steerTargetTurnId) continue;
      const candidateAt = deferredFifoOrder(candidate);
      if (!oldest || candidateAt < oldestAt) {
        oldest = candidate;
        oldestAt = candidateAt;
      }
    }
    return oldest;
  }

  scheduleNextForTask(item) {
    const next = this.oldestForTask(item, { runnableOnly: true });
    if (next) this.schedule(next, 0);
  }

  wakeLane(target) {
    const key = this.taskKey(target);
    const queued = [...this.queuedInputs.values()]
      .filter((candidate) => this.taskKey(candidate) === key);
    const releasablePending = [...this.pendingInputs.values()]
      .filter((candidate) => (
        this.taskKey(candidate) === key && (autoReleasablePendingConflict(candidate) || streamMessage(candidate))
      ));
    if (!queued.length && !releasablePending.length) return false;
    for (const candidate of queued) this.cancelSchedule(candidate.id);
    for (const candidate of releasablePending) this.cancelSchedule(candidate.id);
    let scheduled = false;
    for (const candidate of releasablePending.filter(streamMessage)) {
      if (this.processing.has(candidate.id)) candidate.recheckRequested = true;
      else this.schedule(candidate, 0);
      scheduled = true;
    }
    for (const candidate of queued.filter((item) => item.conflictKind === "message-steer" || streamMessage(item))) {
      if (this.processing.has(candidate.id)) candidate.recheckRequested = true;
      else this.schedule(candidate, 0);
      scheduled = true;
    }
    const oldest = this.oldestForTask(target, { includePending: true, runnableOnly: true });
    const trigger = this.pendingInputs.has(oldest?.id)
      ? autoReleasablePendingConflict(oldest)
        ? oldest
        : this.oldestForTask(target, { runnableOnly: true })
      : oldest;
    if (!trigger) return scheduled;
    if (this.processing.has(trigger.id)) trigger.recheckRequested = true;
    else this.schedule(trigger, 0);
    return true;
  }

  wakeAll() {
    this.maintainCommandExpiry();
    const lanes = new Map();
    for (const item of [
      ...this.queuedInputs.values(),
      ...[...this.pendingInputs.values()].filter((item) => autoReleasablePendingConflict(item) || streamMessage(item)),
    ]) {
      const key = this.taskKey(item);
      if (!lanes.has(key)) lanes.set(key, item);
    }
    let woken = 0;
    for (const target of lanes.values()) {
      if (this.wakeLane(target)) woken += 1;
    }
    return woken;
  }

  stop() {
    if (this.expiryTimer != null) this.clearTimeoutImpl(this.expiryTimer);
    this.expiryTimer = null;
    for (const timer of this.timers.values()) this.clearTimeoutImpl(timer);
    this.timers.clear();
  }

  removeExpiredCommand(record) {
    for (const collection of [this.pendingInputs, this.queuedInputs]) {
      for (const item of collection.values()) {
        if (item.clientUserMessageId !== record.clientUserMessageId) continue;
        collection.delete(item.id);
        this.cancelSchedule(item.id);
      }
    }
    if (record.item) {
      try { this.onStateChange(record.item, "expired", record.result); }
      catch (error) { this.reportExpiryError(error); }
    }
  }

  reportExpiryError(error) {
    // Diagnostics cannot prevent cleanup or stop unrelated runtime services.
    try { this.onExpiryError(error); } catch { /* best-effort diagnostic */ }
  }

  maintainCommandExpiry() {
    try { this.expireCommands?.(); }
    catch (error) { this.reportExpiryError(error); }
  }

  startExpiryMaintenance() {
    if (!this.expireCommands || this.expiryTimer != null) return;
    const tick = () => {
      this.expiryTimer = null;
      try { this.maintainCommandExpiry(); }
      finally {
        this.expiryTimer = this.setTimeoutImpl(tick, 60_000);
        this.expiryTimer?.unref?.();
      }
    };
    tick();
  }
}
