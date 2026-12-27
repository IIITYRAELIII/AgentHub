import { bindResponseAnnotationTarget, codexAssistantResponseProjection, codexCitationBatchMarkers, normalizedResponseAnnotationTarget, preferredResponseAnnotationTarget, responseAnnotationTargetForMessages } from "../../domain/codex-response-annotation.mjs";
import { codexAgentMessagePhase } from "../../domain/codex-agent-message-phase.mjs";

const MAX_AGENT_MESSAGES = 64;
const PROVIDER_TEXT = Symbol("codex-provider-text");
const MESSAGE_REVISION = Symbol("codex-agent-message-revision");
const NATIVE_MESSAGE = Symbol("codex-native-agent-message");

function markNativeMessage(message) {
  Object.defineProperty(message, NATIVE_MESSAGE, {
    configurable: true, value: true,
  });
}

function laterRolloutRecord(incoming, current) {
  return Boolean(incoming?.generation && incoming.generation === current?.generation
    && incoming.unit === current.unit
    && Number.isSafeInteger(incoming.position) && Number.isSafeInteger(current.position)
    && incoming.position > current.position);
}

export function codexAgentMessageRevision(run) {
  return run?.[MESSAGE_REVISION] ?? 0;
}

function advanceMessageRevision(run) {
  Object.defineProperty(run, MESSAGE_REVISION, {
    configurable: true,
    enumerable: false,
    writable: true,
    value: codexAgentMessageRevision(run) + 1,
  });
}

function normalizedId(value) {
  return String(value ?? "").trim();
}

function isResponseItem(item) {
  return item?.type === "agentMessage" || item?.type === "plan";
}

function agentMessageText(item) {
  return typeof item?.text === "string" ? item.text : "";
}

function providerText(item) {
  if (typeof item?.[PROVIDER_TEXT] === "string") return item[PROVIDER_TEXT];
  if (typeof item?.rawProviderText === "string") return item.rawProviderText;
  return agentMessageText(item);
}

export function codexAgentMessageSourceText(item) {
  return providerText(item);
}

// This evidence belongs to the native item that saw those user packets.
// Later steers must not change the inputs used to recover its citations.
const citationBatchMarkers = new WeakMap();

export function codexAgentMessageCitationBatchMarkers(item) {
  return citationBatchMarkers.get(item) ?? [];
}

function setProviderText(item, value, knownProjection = null) {
  const text = String(value ?? "");
  Object.defineProperty(item, PROVIDER_TEXT, {
    configurable: true,
    enumerable: false,
    writable: true,
    value: text,
  });
  delete item.rawProviderText;
  const projection = knownProjection ?? codexAssistantResponseProjection(text);
  item.text = projection.text;
  if (projection.responseAnnotationReferences?.length) {
    item.responseAnnotationReferences = structuredClone(
      bindResponseAnnotationTarget(projection, item.responseAnnotationTarget).responseAnnotationReferences);
  } else delete item.responseAnnotationReferences;
}

function agentMessagePhase(item) {
  return codexAgentMessagePhase(item) || null;
}

export function retainCodexTerminalItemPhases(run, turn) {
  if (!turn?.id || turn.id !== run?.turnId || !Array.isArray(turn.items) || !run.responseItems?.length) return turn;
  const phases = new Map(run.responseItems.filter((item) => item.turnId === turn.id && item.phase)
    .map((item) => [item.id, item.phase]));
  if (!phases.size) return turn;
  let items;
  for (const [index, item] of turn.items.entries()) {
    if (item?.type !== "agentMessage" || agentMessagePhase(item)) continue;
    const phase = phases.get(normalizedId(item.id));
    if (!phase) continue;
    items ??= turn.items.slice();
    items[index] = { ...item, phase };
  }
  return items ? { ...turn, items } : turn;
}

function agentMessages(run) {
  if (!Array.isArray(run.responseItems)) run.responseItems = [];
  run.responseItems = run.responseItems
    .filter((item) => isResponseItem(item) && normalizedId(item.id))
    .slice(-MAX_AGENT_MESSAGES);
  return run.responseItems;
}

function messageId({ itemId, turnId }) {
  return normalizedId(itemId) || `legacy:${normalizedId(turnId) || "unknown"}`;
}

function upsertAgentMessage(run, reference, defaults = {}, captureContext = true) {
  const items = agentMessages(run);
  const id = messageId(reference);
  let item = items.find((candidate) => candidate.id === id);
  if (!item) {
    item = { id, type: defaults.type ?? "agentMessage", text: "", phase: null, status: "inProgress" };
    const target = normalizedResponseAnnotationTarget(defaults.responseAnnotationTarget)
      ?? (captureContext ? responseAnnotationTargetForMessages(run.userMessages) : null);
    if (target) item.responseAnnotationTarget = target;
    if (captureContext) citationBatchMarkers.set(item, codexCitationBatchMarkers(run.userMessages));
    items.push(item);
    if (items.length > MAX_AGENT_MESSAGES) items.shift();
  }
  const retainedTarget = normalizedId(item.turnId) === normalizedId(reference.turnId)
    ? preferredResponseAnnotationTarget(item.responseAnnotationTarget, defaults.responseAnnotationTarget) : null;
  Object.assign(item, defaults, {
    id,
    type: defaults.type ?? item.type ?? "agentMessage",
    turnId: normalizedId(reference.turnId) || item.turnId || null,
  });
  if (retainedTarget) item.responseAnnotationTarget = retainedTarget;
  advanceMessageRevision(run);
  return item;
}

function selectedAgentMessage(items) {
  const answers = items.filter((item) => !(Array.isArray(item.questions) && item.questions.length));
  const populated = answers.filter((item) => String(item.text ?? "").length > 0);
  return populated.at(-1) ?? answers.at(-1) ?? null;
}

function synchronizeResponse(run) {
  const items = agentMessages(run);
  const latest = selectedAgentMessage(items);
  // A late partial belongs to the trace. An already received explicit final
  // from the same turn keeps its body and citation locator.
  const selected = latest?.phase === "partial_answer"
    ? items.findLast(item => item.turnId === latest.turnId && String(item.text ?? "").trim()
      && !(Array.isArray(item.questions) && item.questions.length)
      && ["final", "final_answer", "finalAnswer"].includes(item.phase)) ?? latest
    : latest;
  if (!selected) {
    run.responseItemId = null;
    run.responseText = "";
    run.responseAnnotationReferences = [];
    return null;
  }
  const answerBody = selected.phase !== "partial_answer";
  run.responseItemId = answerBody ? selected.id : null;
  run.responseText = answerBody ? String(selected.text ?? "") : "";
  run.responseAnnotationReferences = answerBody && Array.isArray(selected.responseAnnotationReferences)
    ? selected.responseAnnotationReferences.map((reference) => ({ ...reference }))
    : [];
  return selected;
}

function replaySuffix(current, delta) {
  if (!delta || current.endsWith(delta)) return "";
  const maximum = Math.min(current.length, delta.length);
  for (let length = maximum; length > 0; length -= 1) {
    if (current.endsWith(delta.slice(0, length))) return delta.slice(length);
  }
  return delta;
}

export function startCodexAgentMessage(run, { turnId = null, item = null } = {}) {
  if (!run || !isResponseItem(item)) return null;
  const phase = agentMessagePhase(item);
  const message = upsertAgentMessage(run, { turnId, itemId: item.id }, {
    type: item.type, ...(phase ? { phase } : {}), status: "inProgress",
    ...(Array.isArray(item.questions) ? { questions: structuredClone(item.questions) } : {}),
  });
  if (message.responseAnnotationTarget) message.responseAnnotationTarget = {
    ...message.responseAnnotationTarget, origin: "native-item",
  };
  const text = agentMessageText(item);
  markNativeMessage(message);
  if (text) {
    setProviderText(message, text);
    delete message.textComplete;
  }
  synchronizeResponse(run);
  return message;
}

export function appendCodexAgentMessageDelta(run, {
  turnId = null,
  itemId = null,
  delta = "",
  hydrationReplay = false,
} = {}) {
  if (!run) return null;
  const message = upsertAgentMessage(run, { turnId, itemId });
  const current = providerText(message);
  markNativeMessage(message);
  const value = String(delta ?? "");
  setProviderText(message, current + (hydrationReplay ? replaySuffix(current, value) : value));
  message.status = "inProgress";
  synchronizeResponse(run);
  return message;
}

export function completeCodexAgentMessage(run, { turnId = null, item = null } = {}) {
  if (!run || !isResponseItem(item)) return null;
  const phase = agentMessagePhase(item);
  const message = upsertAgentMessage(run, { turnId, itemId: item.id }, {
    type: item.type, ...(phase ? { phase } : {}), status: "completed",
    ...(Array.isArray(item.questions) ? { questions: structuredClone(item.questions) } : {}),
  });
  if (typeof item.text === "string") {
    const replacesReferences = Array.isArray(message.responseAnnotationReferences);
    setProviderText(message, item.text);
    if (replacesReferences) message.responseAnnotationReferences ??= [];
    delete message.textComplete;
  }
  markNativeMessage(message);
  synchronizeResponse(run);
  return message;
}

export function observeCodexAgentMessage(run, { turnId = null, item = null, expectedRevision } = {}) {
  if (!run || !isResponseItem(item)) return null;
  if (expectedRevision !== codexAgentMessageRevision(run)) return synchronizeResponse(run);
  const items = agentMessages(run);
  const current = items.find((candidate) => candidate.id === normalizedId(item.id));
  const selected = selectedAgentMessage(items);
  if (selected?.[NATIVE_MESSAGE] && selected !== current
    && !laterRolloutRecord(item.rolloutRecord, selected.rolloutRecord)) {
    return synchronizeResponse(run);
  }
  if (laterRolloutRecord(selected?.rolloutRecord, item.rolloutRecord)) {
    return synchronizeResponse(run);
  }
  if (current?.[NATIVE_MESSAGE] && !laterRolloutRecord(item.rolloutRecord, current.rolloutRecord)) {
    return synchronizeResponse(run);
  }
  if (laterRolloutRecord(current?.rolloutRecord, item.rolloutRecord)) {
    return synchronizeResponse(run);
  }
  if (item.textComplete === false && current && current.textComplete !== false) {
    return synchronizeResponse(run);
  }
  if (current && selected !== current
    && laterRolloutRecord(item.rolloutRecord, selected?.rolloutRecord)) {
    items.splice(items.indexOf(current), 1);
    items.push(current);
  }
  const phase = agentMessagePhase(item);
  const message = upsertAgentMessage(run, { turnId, itemId: item.id }, {
    type: item.type, ...(phase ? { phase } : {}), status: "completed", textComplete: item.textComplete,
    ...(normalizedResponseAnnotationTarget(item.responseAnnotationTarget)
      ? { responseAnnotationTarget: normalizedResponseAnnotationTarget(item.responseAnnotationTarget) } : {}),
    ...(Array.isArray(item.questions) ? { questions: structuredClone(item.questions) } : {}),
  }, false);
  setProviderText(message, item.rawProviderText ?? agentMessageText(item), item);
  if (item.rolloutRecord) message.rolloutRecord = { ...item.rolloutRecord };
  else delete message.rolloutRecord;
  delete message[NATIVE_MESSAGE];
  synchronizeResponse(run);
  return message;
}

export function hydrateCodexAgentMessages(run, items = [], { turnId = null } = {}) {
  if (!run) return null;
  const messages = (Array.isArray(items) ? items : [])
    .filter((item) => isResponseItem(item) && normalizedId(item.id));
  if (!messages.length) return synchronizeResponse(run);
  const previous = new Map(agentMessages(run).map((item) => [item.id, item]));
  advanceMessageRevision(run);
  run.responseItems = messages.slice(-MAX_AGENT_MESSAGES).map((item) => {
    const retained = previous.get(normalizedId(item.id));
    const target = preferredResponseAnnotationTarget(
      normalizedId(retained?.turnId) === normalizedId(turnId) ? retained?.responseAnnotationTarget : null,
      item.responseAnnotationTarget,
    );
    const message = {
      id: normalizedId(item.id),
      type: item.type,
      turnId: normalizedId(turnId) || null,
      text: "",
      phase: agentMessagePhase(item),
      ...(Array.isArray(item.questions) ? { questions: structuredClone(item.questions) } : {}),
      status: String(item.status ?? "completed"),
      ...(target ? { responseAnnotationTarget: target } : {}),
      ...(previous.get(normalizedId(item.id))?.rolloutRecord
        ? { rolloutRecord: { ...previous.get(normalizedId(item.id)).rolloutRecord } } : {}),
    };
    if (retained?.turnId === message.turnId && citationBatchMarkers.has(retained)) {
      citationBatchMarkers.set(message, citationBatchMarkers.get(retained));
    }
    setProviderText(message, agentMessageText(item));
    markNativeMessage(message);
    return message;
  });
  return synchronizeResponse(run);
}
