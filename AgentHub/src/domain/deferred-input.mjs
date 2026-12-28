import { parseResponseAnnotationPromptEnvelope } from "./response-annotation-prompt.mjs";

export const CONTEXT_MAINTENANCE_ACTIVE_ERROR_CODE = "ERR_CONTEXT_MAINTENANCE_ACTIVE";
export const RUNTIME_RESTART_PENDING_ERROR_CODE = "ERR_RUNTIME_RESTART_PENDING";
export const PROVIDER_STEER_UNSUPPORTED_ERROR_CODE = "ERR_PROVIDER_STEER_UNSUPPORTED";
export const PROVIDER_STEER_UNSUPPORTED_MESSAGE = "Выбранный провайдер не поддерживает уточнения в текущем ходе.";

export function providerSteerUnsupported(error) {
  return error?.code === PROVIDER_STEER_UNSUPPORTED_ERROR_CODE
    && error.deliveryOutcome !== "unknown" && error.uncertain !== true;
}

export function streamMessageDelivery(item) {
  return Boolean(String(item?.streamId ?? "").trim()) && (item?.conflictKind === "message-steer"
    || (item?.conflictKind === "message-intake" && item.followUpMode === "steer"));
}

export function deferredInputCanFollowRotation(item, { streamId, provider, sourceThreadId, threadId }) {
  return Boolean(streamId && sourceThreadId && threadId && sourceThreadId !== threadId
    && item?.streamId === streamId && item.provider === provider && item.threadId === sourceThreadId
    && !item.dispatchingAt && !item.dispatchingRunId && !item.manualAction && !item.composerTransfer
    && !/unconfirmed/i.test(String(item.waitReason ?? ""))
    && !/unconfirmed/i.test(String(item.lastErrorCode ?? "")));
}

export function contextMaintenanceActiveError() {
  return Object.assign(
    new Error("context maintenance is active"),
    { code: CONTEXT_MAINTENANCE_ACTIVE_ERROR_CODE },
  );
}

export function runtimeRestartPendingError() {
  return Object.assign(
    new Error("runtime restart is pending"),
    { code: RUNTIME_RESTART_PENDING_ERROR_CODE },
  );
}

export function deferredInputText(input) {
  return typeof input === "string"
    ? input
    : (Array.isArray(input) ? input : [])
      .filter((part) => part?.type === "text")
      .map((part) => String(part.text ?? ""))
      .join("\n");
}

function deferredTaskIdentity(value) {
  const streamId = String(value?.streamId ?? "").trim().toLowerCase();
  if (streamId) return `stream:${streamId}`;
  return [value?.provider, value?.projectRoot, value?.threadId]
    .map((part) => String(part ?? "").trim().toLowerCase())
    .join("\0");
}

export function rapidDeferredInputDuplicate(left, right) {
  if (left?.conflictKind !== "message-intake" || right?.conflictKind !== "message-intake") {
    return false;
  }
  if (deferredTaskIdentity(left) !== deferredTaskIdentity(right)) return false;
  const leftId = String(left?.clientUserMessageId ?? "").trim();
  const rightId = String(right?.clientUserMessageId ?? "").trim();
  return Boolean(leftId && rightId && leftId === rightId);
}

export function deferredInputMatchesRun(item, run) {
  if (!item || !run) return false;
  const dispatchingRunId = String(item.dispatchingRunId ?? "").trim();
  if (dispatchingRunId && dispatchingRunId === String(run.id ?? "").trim()) return true;
  const clientUserMessageId = String(item.clientUserMessageId ?? "").trim();
  return Boolean(clientUserMessageId
    && clientUserMessageId === String(run.clientUserMessageId ?? "").trim());
}

function deferredAnnotationEnvelope(text) {
  const envelope = parseResponseAnnotationPromptEnvelope(text);
  if (!envelope) return null;
  const heading = /^##\s*My request(?: for Codex)?:[ \t]*$/imu.exec(envelope.tail);
  if (!heading) return null;
  const requestStart = text.length - envelope.tail.length + heading.index + heading[0].length;
  return { annotations: envelope.items, requestStart };
}

export function deferredResponseAnnotations(input) {
  const text = deferredInputText(input);
  const envelope = deferredAnnotationEnvelope(text);
  return envelope && {
    annotations: envelope.annotations,
    request: text.slice(envelope.requestStart).trim(),
  };
}

export function deferredEditableText(input) {
  return deferredResponseAnnotations(input)?.request ?? deferredInputText(input).trim();
}

export function replaceDeferredInputText(input, text) {
  const replacement = String(text ?? "").trim();
  const replace = (value) => {
    const source = String(value ?? "");
    const envelope = deferredAnnotationEnvelope(source);
    if (!envelope) return replacement;
    const lineBreak = /^(?:\r\n?|\n)/u.exec(source.slice(envelope.requestStart))?.[0] ?? "\n";
    return `${source.slice(0, envelope.requestStart)}${lineBreak}${replacement}`;
  };
  if (typeof input === "string") return replace(input);
  let replaced = false;
  const parts = (Array.isArray(input) ? input : []).map((part) => {
    if (replaced || part?.type !== "text") return part;
    replaced = true;
    return { ...part, text: replace(part.text) };
  });
  return !replaced && replacement
    ? [{ type: "text", text: replacement }, ...parts]
    : parts;
}

export function pendingInputKeyboard(id, { allowForce = false } = {}) {
  const value = String(id ?? "").trim();
  if (!/^[0-9a-f-]+$/i.test(value)) throw new Error("invalid pending input id");
  const forceRows = allowForce
    ? [[{ text: "⚠️ Всё равно запустить здесь", callback_data: `pending:force:${value}` }]]
    : [];
  return {
    inline_keyboard: [
      [{ text: "🆕 Отправить в новый поток", callback_data: `pending:new:${value}` }],
      [{ text: "⏳ Поставить в очередь", callback_data: `pending:queue:${value}` }],
      ...forceRows,
      [{ text: "👀 Показать текущий ход", callback_data: `pending:show:${value}` }],
      [{ text: "❌ Отменить сообщение", callback_data: `pending:cancel:${value}` }],
    ],
  };
}

export function parsePendingInputCallback(value) {
  const match = /^pending:(new|queue|force|show|cancel):([0-9a-f-]+)$/i.exec(String(value ?? ""));
  if (!match) return null;
  return {
    action: match[1].toLowerCase(),
    id: match[2],
  };
}

export function restoreDeferredInput(item, {
  guardConcurrentRepositoryWrites = false,
  persistentFile = () => false,
} = {}) {
  if (!item?.id || !item?.provider || (!item?.threadId && !item?.streamId)) return null;
  const temporaryFiles = Array.isArray(item.temporaryFiles) ? item.temporaryFiles : [];
  const candidate = item.persistentFiles === true
    || !item.clientUserMessageId
    || temporaryFiles.length === 0
    || !temporaryFiles.every((file) => persistentFile(file))
    ? item
    : { ...item, persistentFiles: true };
  const {
    manualAction: _manualAction,
    composerTransfer: interruptedComposerTransfer,
    ...restoredItem
  } = candidate;
  if (candidate.provider === "codex" && candidate.manualAction === "steer" && candidate.codexSteerReadback) {
    restoredItem.manualAction = "steer";
    return { destination: "pending", item: restoredItem };
  }
  if (candidate.provider === "opencode" && candidate.manualAction === "steer") {
    // The reservation was saved before the POST. A crash is not a refusal.
    restoredItem.manualOpenCodeSteer = true;
    restoredItem.conflictKind = "message-steer";
    if (restoredItem.steerTargetTurnId && restoredItem.clientUserMessageId
      && (restoredItem.dispatchingAt || restoredItem.waitReason === "provider-steer-scheduled")) {
      return { destination: "queued", item: restoredItem };
    }
    // Older reservations only remembered the Stream. Do not guess a turn.
    restoredItem.waitReason = "provider-steer-unconfirmed";
    return { destination: "pending", item: restoredItem };
  }
  if (restoredItem.manualOpenCodeSteer && restoredItem.steerTargetTurnId && restoredItem.clientUserMessageId) {
    if (restoredItem.dispatchingAt && restoredItem.waitReason !== "provider-steer-inbox") {
      restoredItem.waitReason = "provider-steer-unconfirmed";
    }
    return { destination: "queued", item: restoredItem };
  }
  if (interruptedComposerTransfer && interruptedComposerTransfer.paused !== true) {
    delete restoredItem.paused;
  }
  if (
    restoredItem.waitReason === "provider-start-unconfirmed"
    && restoredItem.dispatchingAt
    && restoredItem.clientUserMessageId
  ) {
    return { destination: "queued", item: restoredItem };
  }
  if (restoredItem.conflictKind !== "repository") {
    return { destination: "pending", item: restoredItem };
  }
  if (guardConcurrentRepositoryWrites) {
    return { destination: "pending", item: restoredItem };
  }
  return {
    destination: "queued",
    item: {
      ...restoredItem,
      allowForce: false,
      conflictKind: null,
    },
  };
}
