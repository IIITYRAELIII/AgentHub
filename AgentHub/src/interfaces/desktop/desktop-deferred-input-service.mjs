import { randomUUID } from "node:crypto";
import {
  displayUserPrompt,
  responseAnnotationDetails,
  userTaskReferencePromptDetails,
} from "../../application/task-history.mjs";
import { deferredInputText } from "../../domain/deferred-input.mjs";
import {
  normalizeInterstreamOrigin,
  trustedInterstreamMessageDetails,
} from "../../domain/interstream-message.mjs";

// Maps deferred-input UI actions to application commands for one exact task.
function requiredFunction(value, name) {
  if (typeof value !== "function") throw new TypeError(`${name} is required`);
  return value;
}

const TRACED_ACTIONS = new Set([
  "move", "pause", "resume", "steer", "cancel", "queue", "retry", "new", "force",
  "composer-prepare", "composer-commit", "composer-release", "edit",
]);

export class DesktopDeferredInputService {
  #d;
  #actions = new Map();
  #reorders = new Map();
  #acceptedCodexSteers = new WeakMap();

  constructor(dependencies = {}) {
    for (const name of [
      "saveState", "updateReceipt", "cleanupFiles",
      "updateMessage", "scheduleNext", "scheduleQueued", "selectTask", "clientContext",
      "startTurn", "startDeferred", "runForTask", "describeAttachments", "selectedTask", "dispatchCommand",
      "activeTitle", "snapshot",
    ]) requiredFunction(dependencies[name], name);
    if (dependencies.persistCancellation != null) requiredFunction(dependencies.persistCancellation, "persistCancellation");
    if (dependencies.findDurableInput != null) requiredFunction(dependencies.findDurableInput, "findDurableInput");
    if (!dependencies.composerTransfers?.remember || !dependencies.composerTransfers?.itemForCommit
      || !dependencies.composerTransfers?.confirm
      || !dependencies.composerTransfers?.forget || !dependencies.composerTransfers?.ready) {
      throw new TypeError("composerTransfers is required");
    }
    this.#d = dependencies;
    this.#d.createComposerTransferId ??= randomUUID;
  }

  handle(params, context = null, trace = null) {
    const id = String(params.id ?? "");
    const action = String(params.action ?? "");
    if (!id) throw new Error("Не указан идентификатор сообщения");
    const actionKey = action.startsWith("composer-")
      ? `${action}\0${String(params.token ?? "").trim()}\0${String(params.clientUserMessageId ?? "")}`
      : action === "edit"
      ? `${action}\0${String(params.text ?? "").trim()}`
      : action === "move" ? `${action}\0${String(params.direction ?? "")}`
      : action === "cancel" ? `${action}\0${String(params.clientUserMessageId ?? "")}` : action;
    const commandTrace = this.#d.commandTrace;
    const targetClientUserMessageId = String(params.clientUserMessageId ?? "");
    const measure = trace?.commandId && commandTrace?.measureBestEffort
      ? (phase, operation) => commandTrace.measureBestEffort({
        commandId: trace.commandId, transport: trace.transport, stage: `deferred-${phase}`,
        metadata: { action: "deferred-input", subaction: TRACED_ACTIONS.has(action) ? action : "unknown",
          ...(trace.wireRequestId ? { wireRequestId: trace.wireRequestId } : {}),
          ...((action === "steer" || action === "move" || action.startsWith("composer-"))
            && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u.test(targetClientUserMessageId)
            ? { targetClientUserMessageId } : {}) },
      }, operation)
      : (_phase, operation) => operation();
    return measure("action", () => this.#withAction(id, actionKey, () => measure("execute", async () => {
      await measure("composer-ready", () => this.#d.composerTransfers.ready());
      const execute = () => this.#execute(id, action, params, context, measure, trace?.commandId);
      return this.#d.withManualAction
        ? this.#d.withManualAction(id, TRACED_ACTIONS.has(action) ? action : "unknown", execute)
        : execute();
    })));
  }

  #withAction(id, action, operation, actions = this.#actions) {
    const existing = actions.get(id);
    if (existing) {
      if (existing.action === action) return existing.promise;
      return existing.promise.catch(() => {}).then(() => this.#withAction(id, action, operation, actions));
    }
    const promise = Promise.resolve().then(operation);
    const entry = { action, promise };
    actions.set(id, entry);
    return promise.finally(() => {
      if (actions.get(id) === entry) actions.delete(id);
    });
  }

  async #execute(id, action, params, context, measure, commandId) {
    const d = this.#d;
    const save = () => measure("state-save", () => d.saveState(commandId ? { commandId } : undefined));
    const projectedItem = d.pendingInputs.get(id) ?? d.queuedInputs.get(id);
    const item = projectedItem ?? (action === "cancel"
      ? await measure("durable-lookup", () => d.findDurableInput?.({
        id, clientUserMessageId: params.clientUserMessageId,
      })) : null);
    if (item && params.clientUserMessageId && item.clientUserMessageId !== params.clientUserMessageId) {
      throw new Error("Идентификатор исходного сообщения не совпадает");
    }
    if (!item) {
      if (action === "composer-commit") {
        const transferred = d.composerTransfers.itemForCommit(params);
        if (transferred) return this.#finishComposerTransfer(transferred, measure, { retry: true });
      }
      const completed = action === "steer"
        ? d.findCompletedCodexSteer?.(params.clientUserMessageId, id) ?? d.findReceiptByResultId(id)?.result
        : null;
      if (completed?.steered === true && (!params.clientUserMessageId
        || completed.clientUserMessageId === params.clientUserMessageId)) return completed;
      throw new Error("Сохранённое сообщение уже обработано");
    }
    if (item.codexSteerReadback) {
      if (action !== "steer") throw this.#unconfirmedCodexSteer();
      let accepted = this.#acceptedCodexSteers.get(item);
      if (!accepted) {
        try {
          accepted = await measure("steer-readback", () => d.readCodexSteer?.(this.#binding(item), item.clientUserMessageId));
        } catch (error) {
          throw this.#unconfirmedCodexSteer(error);
        }
      }
      if (!accepted) throw this.#unconfirmedCodexSteer();
      return this.#finishCodexSteer(item, accepted, measure, commandId);
    }
    if (item.manualOpenCodeSteer) {
      if (action === "steer") {
        if (d.pendingInputs.has(id) && item.steerTargetTurnId) d.scheduleQueued(item, 0);
        return this.#unconfirmedSteer(item);
      }
      throw new Error("OpenCode ещё не подтвердил доставку уточнения.");
    }
    if (action.startsWith("composer-") && TRACED_ACTIONS.has(action)) {
      await measure("composer-ownership", () => d.persistCancellation?.(item, {
        checkComposer: true,
        composerToken: item.composerTransfer?.token,
      }));
      if (action === "composer-prepare") return this.#prepareComposerTransfer(item, save, measure);
      if (action === "composer-commit") return this.#commitComposerTransfer(item, params.token, save, measure);
      return this.#releaseComposerTransfer(item, params.token, save, measure);
    }
    if (item.composerTransfer) {
      throw new Error("Сообщение уже возвращается в композер");
    }
    if (action === "edit") {
      throw new Error("Изменение сообщения выполняется только через возврат в основной композер");
    }
    if (action === "move") {
      const direction = String(params.direction ?? "");
      if (!["up", "down"].includes(direction)) throw new Error("Неизвестное направление перемещения");
      const queue = this.#bindingKey(item);
      // The per-item owner protects the requested row. Same-queue moves also
      // serialize the shared order read, change and save (including rollback).
      return measure("move-order", () => this.#withAction(queue, id,
        () => this.#moveQueued(item, queue, direction, save), this.#reorders));
    }
    if (action === "pause") {
      if (!d.queuedInputs.has(id)) throw new Error("Сообщение не находится в очереди");
      const previous = this.#itemState(item);
      const wasScheduled = d.cancelSchedule(id);
      item.paused = true;
      item.manualPaused = true;
      delete item.lastError;
      delete item.lastErrorCode;
      delete item.recheckRequested;
      try {
        await save();
      } catch (error) {
        this.#restoreItemState(item, previous);
        if (wasScheduled) d.scheduleQueued(item, 0);
        throw error;
      }
      return { accepted: true, id, message: "Сообщение в очереди приостановлено" };
    }
    if (action === "resume") {
      if (!d.queuedInputs.has(id)) throw new Error("Сообщение не находится в очереди");
      delete item.paused;
      delete item.manualPaused;
      delete item.lastError;
      delete item.lastErrorCode;
      if (item.waitReason === "provider-thread-active") item.recheckRequested = true;
      await save();
      d.scheduleQueued(item, 0);
      return {
        accepted: true,
        id,
        message: item.waitReason === "provider-thread-active"
          ? "Повторная проверка занятости запущена"
          : "Очередь возобновлена",
      };
    }
    if (action === "steer") {
      if (item.conflictKind === "message-steer") {
        throw new Error("Точное уточнение нельзя переназначить в другой ход; используйте явный повтор или очередь");
      }
      if (item.dispatchingAt || d.isProcessing(id)) {
        throw new Error("Сообщение уже отправляется; изменить текущий ход нельзя");
      }
      const destination = d.queuedInputs.has(id) ? "queued" : "pending";
      const previous = this.#itemState(item);
      const target = this.#binding(item);
      if (item.provider === "opencode") {
        const run = d.runForTask(target);
        if (run?.threadId !== item.threadId || run?.provider !== item.provider || !run?.id || !run?.turnId
          || !item.clientUserMessageId) {
          throw new Error("Исходный ход OpenCode больше недоступен для уточнения.");
        }
        item.manualOpenCodeSteer = true;
        item.steerTargetRunId = run.id;
        item.steerTargetTurnId = run.turnId;
        item.conflictKind = "message-steer";
        item.waitReason = "provider-steer-scheduled";
        delete item.paused;
        delete item.manualPaused;
        delete item.lastError;
        delete item.lastErrorCode;
      }
      const wasScheduled = d.cancelSchedule(id);
      d.pendingInputs.delete(id);
      d.queuedInputs.delete(id);
      item.manualAction = "steer";
      if (item.provider === "codex" && d.completeCodexSteer && item.clientUserMessageId) {
        item.codexSteerReadback = true;
      }
      (item.manualOpenCodeSteer ? d.queuedInputs : d.pendingInputs).set(id, item);
      try {
        const owned = await measure("steer-reservation", () => d.reserveSteer?.(item));
        if (owned !== true) {
          delete item.codexSteerReadback;
          await save();
        }
      } catch (error) {
        d.pendingInputs.delete(id);
        d.queuedInputs.delete(id);
        this.#restoreItemState(item, previous);
        (destination === "queued" ? d.queuedInputs : d.pendingInputs).set(id, item);
        if (wasScheduled) d.scheduleQueued(item, 0);
        throw error;
      }
      if (item.manualOpenCodeSteer) {
        delete item.manualAction;
        d.updateReceipt(item, "queued");
        d.scheduleQueued(item, 0);
        return this.#unconfirmedSteer(item);
      }
      let result;
      try {
        result = await measure("provider-steer", () => d.steerActiveInput({
          input: item.input,
          target,
          clientUserMessageId: item.clientUserMessageId,
        }));
      } catch (error) {
        if (item.codexSteerReadback && (error?.deliveryOutcome === "unknown" || error?.uncertain)) {
          throw this.#unconfirmedCodexSteer(error);
        }
        d.pendingInputs.delete(id);
        this.#restoreItemState(item, previous);
        (destination === "queued" ? d.queuedInputs : d.pendingInputs).set(id, item);
        await save();
        if (destination === "queued") d.scheduleQueued(item, 500);
        throw error;
      }
      if (item.codexSteerReadback) return this.#finishCodexSteer(item, result, measure, commandId);
      d.pendingInputs.delete(id);
      delete item.manualAction;
      d.updateReceipt(item, "steered", result);
      await save();
      await measure("presentation", () => d.updateMessage(item, "⚠️ Сообщение добавлено в текущий ход."));
      d.scheduleNext(item);
      return { accepted: true, ...result };
    }
    if (action === "cancel") {
      if (item.dispatchingAt || d.isProcessing(id)) {
        throw new Error("Сообщение уже отправляется; отмена не подтверждена");
      }
      const destination = d.pendingInputs.has(id) ? "pending" : "queued";
      // The canonical transition owns cancellation. A missing RAM projection is
      // never recreated when the durable owner refuses or cannot confirm it.
      const cancelled = await measure("durable-cancel", () => d.persistCancellation?.(item));
      if (!projectedItem && cancelled?.owned !== true) {
        throw new Error("Отмена исходного сообщения не подтверждена");
      }
      const wasScheduled = destination === "queued" ? d.cancelSchedule(id) : false;
      d.pendingInputs.delete(id);
      d.queuedInputs.delete(id);
      try {
        if (cancelled?.owned !== true) await save();
      } catch (error) {
        (destination === "queued" ? d.queuedInputs : d.pendingInputs).set(id, item);
        if (wasScheduled) d.scheduleQueued(item, 0);
        throw error;
      }
      d.updateReceipt(item, "cancelled", {
        cancellationScope: "future-hub-dispatch", providerEffectOutcome: "unknown",
      });
      if (!cancelled?.duplicate) {
        await measure("attachment-cleanup", () => d.cleanupFiles(item));
        await measure("presentation", () => d.updateMessage(item, "❌ Сохранённое сообщение отменено."));
        if (!(context?.source === "desktop-control" && params.manualLockRelease === true)) d.scheduleNext(item);
      }
      return { accepted: true, id, clientUserMessageId: item.clientUserMessageId,
        cancelled: true, cancellationScope: "future-hub-dispatch",
        providerEffectOutcome: "unknown", message: "Сохранённое сообщение отменено" };
    }
    if (action === "queue" || action === "retry") {
      if (d.queuedInputs.has(id)) return { accepted: true, id, queued: true, message: "Сообщение уже находится в очереди" };
      if (!d.pendingInputs.has(id)) throw new Error("Сохранённое сообщение уже обработано");
      const previous = this.#itemState(item);
      d.pendingInputs.delete(id);
      if (action === "queue" && item.conflictKind === "message-steer") {
        item.conflictKind = "message-intake";
        delete item.steerRequiresDecision;
      }
      delete item.paused;
      delete item.manualPaused;
      delete item.lastError;
      delete item.lastErrorCode;
      delete item.waitReason;
      delete item.laneReleased;
      d.queuedInputs.set(id, item);
      try {
        await save();
      } catch (error) {
        d.queuedInputs.delete(id);
        this.#restoreItemState(item, previous);
        d.pendingInputs.set(id, item);
        throw error;
      }
      d.updateReceipt(item, "queued");
      await measure("presentation", () => d.updateMessage(item, `⏳ Сообщение поставлено в очередь потока «${item.taskTitle}».`));
      d.scheduleQueued(item, 500);
      return { accepted: true, message: "Сообщение поставлено в очередь" };
    }
    const binding = this.#binding(item);
    if (action === "new") {
      if (!binding.streamId) {
        throw new Error("Нельзя безопасно создать новый поток для сообщения без Stream-привязки");
      }
      if (item.dispatchingAt || d.isProcessing(id)) {
        throw new Error("Сообщение уже отправляется и не может быть перенесено");
      }
      const destination = d.queuedInputs.has(id) ? "queued" : "pending";
      d.cancelSchedule(id);
      d.pendingInputs.delete(id);
      d.queuedInputs.delete(id);
      item.manualAction = "new";
      delete item.paused;
      delete item.manualPaused;
      delete item.recheckRequested;
      d.pendingInputs.set(id, item);
      await save();
      try {
        await measure("select", () => d.selectTask(binding, d.clientContext(context, "desktop")));
        const createResult = await measure("create", () => d.dispatchCommand("task.create", {
          provider: binding.provider,
          streamId: binding.streamId,
        }, d.clientContext(context, "desktop")));
        const selectedTask = d.selectedTask();
        const createdTask = createResult?.createdTask ?? {};
        const newTarget = {
          ...selectedTask,
          ...createdTask,
          provider: createdTask.provider ?? selectedTask.provider ?? binding.provider,
          streamId: createdTask.streamId ?? selectedTask.streamId ?? binding.streamId,
          projectRoot: createdTask.projectRoot ?? selectedTask.projectRoot ?? item.projectRoot,
          threadId: createdTask.threadId ?? selectedTask.threadId,
          taskTitle: createdTask.taskTitle ?? createdTask.title ?? d.activeTitle(),
        };
        const startedRun = await measure("provider-start", () => d.startDeferred({
          ...item,
          ...newTarget,
          input: item.input,
          temporaryFiles: item.temporaryFiles ?? [],
          forceSpeechButton: item.forceSpeechButton === true,
          persistentFiles: item.persistentFiles === true,
          telegramDeliveryRequested: false,
        }));
        if (startedRun && item.persistentFiles) {
          startedRun.messageAttachments = d.describeAttachments(item.temporaryFiles);
        }
        d.pendingInputs.delete(id);
        delete item.manualAction;
        delete item.waitReason;
        d.updateReceipt(item, "started", startedRun);
        await save();
        await measure("presentation", () => d.updateMessage(item, `🆕 Сообщение отправлено в новый поток «${d.activeTitle()}».`));
        d.scheduleNext(item);
        return { accepted: true, message: "Сообщение отправлено в новый поток",
          snapshot: await measure("snapshot", () => d.snapshot()) };
      } catch (error) {
        d.pendingInputs.delete(id);
        delete item.manualAction;
        (destination === "queued" ? d.queuedInputs : d.pendingInputs).set(id, item);
        await save();
        if (destination === "queued") d.scheduleQueued(item, 500);
        throw error;
      }
    }
    if (!d.pendingInputs.has(id)) throw new Error("Сообщение уже находится в очереди");
    if (action === "force") {
      if (item.allowForce !== true) throw new Error("Принудительный запуск для этого сообщения не разрешён");
      await measure("select", () => d.selectTask(binding, d.clientContext(context, "desktop")));
      const outcome = await measure("provider-start", () => d.startTurn(item.input, item.temporaryFiles ?? [], {
        forceSpeechButton: item.forceSpeechButton === true,
        target: {
          ...binding, chatId: item.chatId, modelId: item.modelId, reasoningId: item.reasoningId,
          collaborationMode: item.collaborationMode, clientUserMessageId: item.clientUserMessageId,
        },
        allowRepositoryConflict: item.conflictKind === "repository",
        allowUnknownExternalActivity: item.conflictKind === "activity-unknown",
        persistentFiles: item.persistentFiles === true,
        telegramDeliveryRequested: false,
      }));
      if (outcome?.deferred) throw new Error("Условие безопасного запуска всё ещё не выполнено");
      const startedRun = d.runForTask(binding);
      if (startedRun && item.persistentFiles) startedRun.messageAttachments = d.describeAttachments(item.temporaryFiles);
      d.pendingInputs.delete(id);
      d.updateReceipt(item, "started", startedRun);
      await save();
      await measure("presentation", () => d.updateMessage(item, `⚠️ Сообщение отправлено в поток «${item.taskTitle}».`));
      d.scheduleNext(item);
      return { accepted: true, message: "Сообщение принудительно запущено" };
    }
    throw new Error("Неизвестное действие с сохранённым сообщением");
  }

  #unconfirmedCodexSteer(cause) {
    return Object.assign(new Error("Codex пока не подтвердил результат уточнения.", { cause }), {
      code: "ERR_PROVIDER_STEER_UNCONFIRMED", deliveryOutcome: "unknown",
    });
  }

  async #finishCodexSteer(item, result, measure, commandId) {
    const d = this.#d;
    if (result?.steered !== true || result.clientUserMessageId !== item.clientUserMessageId
      || result.threadId !== item.threadId || !result.turnId) throw this.#unconfirmedCodexSteer();
    this.#acceptedCodexSteers.set(item, result);
    try {
      await measure("steer-result", () => d.completeCodexSteer(item, result, commandId));
    } catch (error) {
      throw this.#unconfirmedCodexSteer(error);
    }
    this.#acceptedCodexSteers.delete(item);
    d.pendingInputs.delete(item.id);
    delete item.codexSteerReadback;
    delete item.manualAction;
    d.updateReceipt(item, "steered", result);
    await measure("presentation", () => d.updateMessage(item, "⚠️ Сообщение добавлено в текущий ход."));
    d.scheduleNext(item);
    return { accepted: true, ...result, clientUserMessageId: item.clientUserMessageId };
  }

  #composerDraft(item) {
    const rawText = deferredInputText(item.input);
    const durableOrigin = normalizeInterstreamOrigin(item.messageOrigin);
    const interstreamAt = rawText.indexOf("<agent-hub-stream-message>");
    const interstream = durableOrigin && interstreamAt >= 0
      ? trustedInterstreamMessageDetails(rawText.slice(interstreamAt), { origin: durableOrigin })
      : null;
    const prompt = interstream?.text ?? rawText;
    const annotated = responseAnnotationDetails(prompt);
    const referenced = userTaskReferencePromptDetails(prompt);
    const text = annotated?.request
      ?? referenced?.displayText
      ?? displayUserPrompt(prompt);
    return {
      text: String(text ?? ""),
      attachments: item.persistentFiles
        ? this.#d.describeAttachments(item.temporaryFiles ?? [])
        : [],
      taskReferences: (referenced?.references ?? []).map((reference) => ({ ...reference })),
      annotations: (annotated?.items ?? []).map((annotation) => annotation.source?.version === 3 ? { ...annotation } : ({
        quote: annotation.text,
        annotation: annotation.annotation,
        ...(annotation.source ? { source: annotation.source } : {}),
      })),
      messageOrigin: durableOrigin,
    };
  }

  async #prepareComposerTransfer(item, save, measure) {
    const d = this.#d;
    if (item.dispatchingAt || d.isProcessing(item.id)) {
      throw new Error("Сообщение уже отправляется и не может быть возвращено в композер");
    }
    if (item.persistentFiles !== true && (item.temporaryFiles ?? []).length) {
      throw new Error("Вложения этого сообщения нельзя безопасно вернуть в композер");
    }
    if (item.composerTransfer?.token) {
      return {
        accepted: true,
        id: item.id,
        token: item.composerTransfer.token,
        binding: this.#binding(item),
        draft: this.#composerDraft(item),
      };
    }
    const previous = this.#itemState(item);
    const wasScheduled = d.cancelSchedule(item.id);
    const reservation = {
      token: String(d.createComposerTransferId()).trim(),
      paused: item.paused === true,
      ...(d.writeComposerReservation ? { ledgerOwned: true } : {}),
    };
    item.composerTransfer = reservation;
    item.paused = true;
    delete item.dispatchingAt;
    try {
      if (d.writeComposerReservation) {
        const owned = await measure("composer-reserve", () => d.writeComposerReservation(item, null, reservation));
        if (!owned) {
          delete reservation.ledgerOwned;
          await save();
        }
      } else {
        await save();
      }
    } catch (error) {
      this.#restoreItemState(item, previous);
      if (wasScheduled) d.scheduleQueued(item, 0);
      throw error;
    }
    return {
      accepted: true,
      id: item.id,
      token: item.composerTransfer.token,
      binding: this.#binding(item),
      draft: this.#composerDraft(item),
    };
  }

  async #commitComposerTransfer(item, token, save, measure) {
    const d = this.#d;
    const normalizedToken = String(token ?? "").trim();
    if (!normalizedToken || item.composerTransfer?.token !== normalizedToken) {
      throw new Error("Перенос черновика устарел; очередь не изменена");
    }
    const destination = d.pendingInputs.has(item.id) ? "pending" : "queued";
    d.cancelSchedule(item.id);
    const removeFromQueue = () => {
      d.pendingInputs.delete(item.id);
      d.queuedInputs.delete(item.id);
    };
    if (item.composerTransfer.ledgerOwned === true) {
      const grant = { id: item.id, token: normalizedToken };
      await measure("composer-transfer", () => d.composerTransfers.remember(item, normalizedToken, null, { ledgerOwned: true }));
      const composerGrant = d.composerTransfers.pendingLedgerGrant(grant);
      if (!composerGrant) throw new Error("Сохранённый перенос черновика не найден");
      return this.#finishComposerTransfer(item, measure, { composerGrant, removeFromQueue });
    }
    await measure("composer-transfer", () => d.composerTransfers.remember(item, normalizedToken, removeFromQueue));
    try {
      await save();
    } catch (error) {
      d.composerTransfers.forget({ id: item.id, token: normalizedToken });
      (destination === "queued" ? d.queuedInputs : d.pendingInputs).set(item.id, item);
      throw error;
    }
    return this.#finishComposerTransfer(item, measure);
  }

  async #finishComposerTransfer(item, measure, { retry = false, composerGrant, removeFromQueue } = {}) {
    const d = this.#d;
    const grant = { id: item.id, token: item.composerTransfer?.token };
    let outcome;
    try {
      outcome = await measure("composer-ledger", () => d.persistCancellation?.(item, {
        composerToken: grant.token, ...(composerGrant ? { composerGrant } : {}),
      }));
      if (composerGrant && outcome?.owned !== true) throw new Error("Перенос черновика не подтверждён");
    } catch (error) {
      // Canonical provider acceptance leaves the files with the original. Other
      // failures retain the pending grant for retry or recovery.
      if (composerGrant || (error?.code === "ERR_DEFERRED_CANCEL_UNCONFIRMED" && error.composerOwnershipLost === true)) {
        d.composerTransfers.forget(grant, { onlyPending: true });
      }
      throw error;
    }
    removeFromQueue?.();
    d.composerTransfers.confirm(grant);
    d.updateReceipt(item, "cancelled");
    if (!retry || (outcome?.owned && !outcome.duplicate)) {
      await measure("presentation", () => d.updateMessage(item, "✏️ Сообщение возвращено в основной композер."));
      d.scheduleNext(item);
    }
    return { accepted: true, id: item.id, clientUserMessageId: item.clientUserMessageId,
      committed: true, message: "Сообщение возвращено в композер" };
  }

  async #releaseComposerTransfer(item, token, save, measure) {
    const d = this.#d;
    const assertAvailable = () => {
      if ((d.pendingInputs.get(item.id) ?? d.queuedInputs.get(item.id)) !== item
        || item.dispatchingAt || d.isProcessing(item.id)) {
        throw Object.assign(new Error("Сообщение уже отправляется; отмена переноса не подтверждена"), {
          code: "ERR_DEFERRED_CANCEL_UNCONFIRMED",
        });
      }
    };
    assertAvailable();
    const normalizedToken = String(token ?? "").trim();
    if (!item.composerTransfer) {
      return { accepted: true, id: item.id, released: true };
    }
    if (!normalizedToken || item.composerTransfer.token !== normalizedToken) {
      throw new Error("Перенос черновика устарел; очередь не изменена");
    }
    const previous = this.#itemState(item);
    const { paused: wasPaused, ledgerOwned } = item.composerTransfer;
    if (ledgerOwned) {
      const released = await measure("composer-unreserve", () => d.writeComposerReservation(item, normalizedToken, null));
      if (!released) throw new Error("Снятие резерва черновика не подтверждено");
    }
    delete item.composerTransfer;
    if (wasPaused) item.paused = true;
    else delete item.paused;
    try {
      if (!ledgerOwned) await save();
    } catch (error) {
      await d.persistCancellation?.(item, { checkComposer: true });
      assertAvailable();
      this.#restoreItemState(item, previous);
      throw error;
    }
    // Saving can yield to the dispatcher. Only a still-owned queue row can
    // authorize the client to discard the restored draft.
    await measure("composer-release-readback", () => d.persistCancellation?.(item, {
      checkComposer: true, composerToken: null,
    }));
    assertAvailable();
    if (d.queuedInputs.has(item.id) && !wasPaused) d.scheduleQueued(item, 0);
    return { accepted: true, id: item.id, released: true };
  }

  #binding(item) {
    return {
      streamId: item.streamId ?? null,
      provider: item.provider, projectRoot: item.projectRoot,
      threadId: item.threadId, taskTitle: item.taskTitle,
    };
  }

  #unconfirmedSteer(item) {
    return { accepted: true, steerPending: true, id: item.id, clientUserMessageId: item.clientUserMessageId,
      threadId: item.threadId, turnId: item.steerTargetTurnId, runId: item.steerTargetRunId,
      message: item.waitReason === "provider-steer-scheduled" ? "Hub сохранил уточнение для текущего хода."
        : "OpenCode ещё не подтвердил доставку уточнения." };
  }

  async #moveQueued(item, queue, direction, save) {
    const d = this.#d;
    const { id } = item;
    if (d.queuedInputs.get(id) !== item || this.#bindingKey(item) !== queue
      || item.composerTransfer || item.manualOpenCodeSteer || item.dispatchingAt || d.isProcessing(id)) {
      throw new Error("Можно переставлять только ожидающие сообщения очереди");
    }
    const siblings = [...d.queuedInputs.values()]
      .filter(candidate => this.#bindingKey(candidate) === queue)
      .sort((left, right) => {
        const leftOrder = Number.isFinite(Number(left.queueOrder)) ? Number(left.queueOrder) : Date.parse(left.createdAt || 0);
        const rightOrder = Number.isFinite(Number(right.queueOrder)) ? Number(right.queueOrder) : Date.parse(right.createdAt || 0);
        return leftOrder - rightOrder;
      });
    const index = siblings.indexOf(item);
    const nextIndex = direction === "up" ? index - 1 : index + 1;
    if (nextIndex >= 0 && nextIndex < siblings.length) {
      const previous = siblings.map(candidate => [candidate, Object.getOwnPropertyDescriptor(candidate, "queueOrder")]);
      [siblings[index], siblings[nextIndex]] = [siblings[nextIndex], siblings[index]];
      siblings.forEach((candidate, order) => { candidate.queueOrder = order; });
      try {
        await save();
      } catch (error) {
        for (const [candidate, order] of previous) {
          if (order) Object.defineProperty(candidate, "queueOrder", order);
          else delete candidate.queueOrder;
        }
        throw error;
      }
    }
    return { accepted: true, id, message: "Порядок очереди изменён" };
  }

  #bindingKey(item) {
    const streamId = String(item.streamId ?? "").trim().toLowerCase();
    if (streamId) return `stream\0${streamId}`;
    const binding = this.#binding(item);
    return [binding.provider, binding.projectRoot, binding.threadId]
      .map((value) => String(value ?? "").trim().toLowerCase())
      .join("\0");
  }

  #itemState(item) {
    return Object.getOwnPropertyDescriptors(item);
  }

  #restoreItemState(item, descriptors) {
    for (const key of Reflect.ownKeys(item)) delete item[key];
    Object.defineProperties(item, descriptors);
  }
}
