import { userTaskReferencePromptDetails } from "../../application/task-history.mjs";
import { deferredInputText, PROVIDER_STEER_UNSUPPORTED_MESSAGE } from "../../domain/deferred-input.mjs";
import { providerTurnAcceptance } from "../../domain/task-runs.mjs";

export function deferredInputAttachments(item, describeAttachments) {
  const files = item.persistentFiles ? describeAttachments?.(item.temporaryFiles ?? []) ?? [] : [];
  const references = userTaskReferencePromptDetails(deferredInputText(item.input))?.references ?? [];
  return [...files, ...references];
}

export function steeredDeferredResult(item, started, describeAttachments) {
  return {
    accepted: true,
    providerAccepted: Boolean(String(started?.turnId ?? "").trim()),
    deferred: false,
    queued: false,
    reason: null,
    dispatching: false,
    steerPending: false,
    cancelled: false,
    steered: true,
    id: item.id,
    runId: started?.runId ?? null,
    threadId: started?.threadId ?? item.threadId,
    turnId: started?.turnId ?? null,
    ...(started?.nativeMessageId ? { nativeMessageId: started.nativeMessageId } : {}),
    clientUserMessageId: item.clientUserMessageId,
    attachments: deferredInputAttachments(item, describeAttachments),
  };
}

export class DeferredInputPresentationService {
  constructor({ telegram, receipts, describeAttachments }) {
    this.telegram = telegram;
    this.receipts = receipts;
    this.describeAttachments = describeAttachments;
  }

  async updateTelegramMessage(item, text, replyMarkup = { inline_keyboard: [] }) {
    if (!item?.messageId) return;
    await this.telegram("editMessageText", {
      chat_id: item.chatId,
      message_id: item.messageId,
      text,
      reply_markup: replyMarkup,
    }).catch(() => {});
  }

  updateDesktopReceipt(item, state, started = null) {
    const identity = {
      provider: item?.provider,
      threadId: item?.threadId,
      clientUserMessageId: item?.clientUserMessageId,
    };
    if (!identity.clientUserMessageId) return false;
    const base = { id: item.id, clientUserMessageId: item.clientUserMessageId };
    if (state === "expired") {
      return this.receipts.updateResult(identity, { ...base, ...started });
    }
    if (state === "started") {
      const { accepted: providerAccepted, acceptedAt } = providerTurnAcceptance(started);
      return this.receipts.updateResult(identity, {
        accepted: true,
        providerAccepted,
        deferred: false,
        queued: false,
        dispatching: false,
        reason: null,
        cancelled: false,
        steered: false,
        runId: started?.id ?? null,
        threadId: started?.threadId ?? item.threadId,
        turnId: started?.turnId ?? null,
        clientUserMessageId: item.clientUserMessageId,
        admittedAt: started?.startedAt ?? item.dispatchingAt ?? null,
        providerAcceptedAt: acceptedAt,
        startedAt: acceptedAt,
        deliveredAt: acceptedAt,
        attachments: deferredInputAttachments(item, this.describeAttachments),
      });
    }
    if (state === "steered") {
      return this.receipts.updateResult(identity, steeredDeferredResult(item, started, this.describeAttachments));
    }
    if (state === "cancelled") {
      return this.receipts.updateResult(identity, {
        ...base,
        deferred: false,
        queued: false,
        dispatching: false,
        cancelled: true,
        ...(started?.cancellationScope === "future-hub-dispatch" ? {
          cancellationScope: "future-hub-dispatch", providerEffectOutcome: "unknown",
        } : {}),
        message: "Сохранённое сообщение отменено.",
      });
    }
    const queued = ["queued", "dispatching", "retrying", "reconciling"].includes(state);
    const provider = item.deliveryTarget?.provider ?? item.provider;
    const unsupportedSteer = state === "queued" && item.steerUnsupportedProvider
      && item.steerUnsupportedProvider === provider;
    return this.receipts.updateResult(identity, {
      ...base,
      deferred: true,
      queued,
      dispatching: ["dispatching", "reconciling"].includes(state),
      ...(item.manualOpenCodeSteer ? { steerPending: true } : unsupportedSteer ? { steerPending: false } : {}),
      reason: unsupportedSteer ? "provider-steer-unsupported" : state === "pending"
        ? "launch-failed"
        : state === "reconciling"
          ? item.waitReason ?? "provider-start-unconfirmed"
          : item.conflictKind ?? "task-running",
      message: unsupportedSteer ? `${PROVIDER_STEER_UNSUPPORTED_MESSAGE} Сообщение сохранено в очереди потока.` : state === "dispatching"
        ? "Сообщение отправляется в поток."
        : state === "reconciling"
          ? `Сообщение принято Hub; уточняется запуск ${provider === "opencode" ? "OpenCode" : "Codex"} без повторной отправки.`
        : state === "retrying"
          ? "Запуск временно недоступен; сообщение остаётся первым в очереди."
          : state === "pending"
            ? "Не удалось запустить сообщение; требуется выбрать дальнейшее действие."
            : "Сообщение поставлено в очередь и будет отправлено после текущего хода.",
    });
  }
}
