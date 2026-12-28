"use strict";

(() => {

function identityKey(message, { withoutItem = false } = {}) {
  const provider = String(message?.provider ?? "");
  const threadId = String(message?.threadId ?? "");
  const turnId = String(message?.turnId ?? "");
  const itemId = String(message?.itemId ?? "");
  const role = String(message?.role ?? "");
  if (!provider || !threadId || !turnId || !role) return "";
  if (withoutItem) return `${provider}\0${threadId}\0${turnId}\0${role}`;
  return itemId ? `${provider}\0${threadId}\0${turnId}\0${itemId}\0${role}` : "";
}

function clientIdentityKey(message) {
  const clientUserMessageId = String(message?.clientUserMessageId ?? message?.submissionId ?? "");
  const role = String(message?.role ?? "");
  if (!clientUserMessageId || role !== "user") return "";
  // clientUserMessageId is the global idempotency key of one submission.
  // Provider/thread can briefly differ while an optimistic card is rebound to
  // the canonical task, but that must not create a second visible message.
  return `${clientUserMessageId}\0${role}`;
}

function submissionIdentityKeys(message) {
  if (message?.role !== "user") return [];
  return [...new Set([
    String(message?.clientUserMessageId ?? "").trim(),
    String(message?.submissionId ?? "").trim(),
  ].filter(Boolean))].map((value) => `submission:${value}`);
}

function pagedHistoryIdentityKey(message) {
  if (!Number.isFinite(Number(message?.historyOrder))) return "";
  const provider = String(message?.provider ?? "").trim().toLowerCase();
  const threadId = String(message?.threadId ?? "").trim();
  const turnId = String(message?.turnId ?? "").trim();
  const itemId = String(message?.itemId ?? "").trim();
  const role = String(message?.role ?? "").trim();
  if (!provider || !threadId || !turnId || !role) return "";
  const turnIdentity = `${provider}\0${threadId}\0${turnId}`;
  if (itemId) return `${turnIdentity}\0${itemId}\0${role}`;
  if (role === "agent" && message?.kind !== "subagent") return `${turnIdentity}\0parent-agent`;
  const agentThreadId = String(message?.agentThreadId ?? "").trim();
  if (role === "agent" && message?.kind === "subagent" && agentThreadId) {
    return `${turnIdentity}\0subagent\0${agentThreadId}`;
  }
  if (role === "user" && String(message?.turnUserSlot ?? "").trim() === "root") {
    return `${turnIdentity}\0root-user`;
  }
  return "";
}

function chronologyTurnIdentity(message) {
  const provider = String(message?.provider ?? "").trim().toLowerCase();
  const threadId = String(message?.threadId ?? "").trim();
  const turnId = String(message?.turnId ?? "").trim();
  if (provider && threadId && turnId) return `${provider}\0${threadId}\0${turnId}`;
  return turnId ? `legacy\0${turnId}` : "";
}

function chronologyEntityIdentity(message) {
  return [
    chronologyTurnIdentity(message),
    String(message?.itemId ?? message?.id ?? "").trim(),
    String(message?.role ?? "").trim(),
  ].join("\0");
}

function compareChronologyIdentity(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function historyMatchesIdentity(history, identity) {
  if (!history || typeof history !== "object" || !identity || typeof identity !== "object") return false;
  const expectedStreamId = String(identity.streamId ?? "").trim();
  const actualStreamId = String(history.streamId ?? "").trim();
  const expectedProvider = String(identity.provider ?? "").trim();
  const actualProvider = String(history.provider ?? "").trim();
  if (expectedStreamId) {
    return actualStreamId === expectedStreamId;
  }
  return Boolean(expectedProvider && String(identity.threadId ?? "").trim())
    && actualProvider === expectedProvider
    && String(history.threadId ?? "").trim() === String(identity.threadId).trim();
}

function agentCardKey(message) {
  const provider = String(message?.provider ?? "");
  const threadId = String(message?.threadId ?? "");
  const turnId = String(message?.turnId ?? "");
  if (!provider || !threadId || !turnId || message?.role !== "agent") return "";
  if (message?.kind === "subagent") {
    const agentThreadId = String(message?.agentThreadId ?? "").trim();
    return agentThreadId
      ? `${provider}\0${threadId}\0${turnId}\0subagent\0${agentThreadId}`
      : "";
  }
  return `${provider}\0${threadId}\0${turnId}\0agent`;
}

function liveCompletionTransition(previous, selected, incomingTurnId = "") {
  const previousTurnId = String(previous?.turnId ?? "").trim();
  if (!previousTurnId || previousTurnId === String(incomingTurnId ?? "").trim()) return "none";
  const previousProvider = String(previous?.provider ?? "").trim();
  const previousThreadId = String(previous?.threadId ?? "").trim();
  const selectedProvider = String(selected?.provider ?? "").trim();
  const selectedThreadId = String(selected?.threadId ?? "").trim();
  if (
    (previousProvider && selectedProvider && previousProvider !== selectedProvider)
    || (previousThreadId && selectedThreadId && previousThreadId !== selectedThreadId)
  ) return "discard";
  return "promote";
}

function completedLiveAnswer(previous, selected) {
  const previousTurnId = String(previous?.turnId ?? "").trim();
  const answer = String(selected?.lastAnswer ?? "").trim();
  const answerTurnId = String(selected?.lastAnswerTurnId ?? "").trim();
  const currentAnswerAt = String(selected?.lastAnswerAt ?? "").trim();
  const baselineAnswerAt = String(previous?.snapshotLastAnswerAt ?? "").trim();
  if (answer && answerTurnId && answerTurnId === previousTurnId) return answer;
  // UI-001 migration guard for snapshots persisted before lastAnswerTurnId.
  // Remove after every retained terminal snapshot carries provider turn identity.
  if (answer && !answerTurnId && currentAnswerAt && currentAnswerAt !== baselineAnswerAt) return answer;
  const previousPhase = String(previous?.responsePhase ?? "").trim();
  return ["final", "final_answer", "finalAnswer"].includes(previousPhase)
    ? String(previous?.text ?? "").trim()
    : "";
}

function normalizedTerminalCitationReferences(references) {
  return globalThis.AgentHubMessageView?.normalizedResponseAnnotationReferences?.(references) ?? [];
}

function exactFailedFinal(task, turnId) {
  const final = task?.latestFinal;
  return final?.status === "failed" && final.provider === task.provider && final.threadId === task.threadId
    && final.turnId === turnId && Number.isSafeInteger(final.revision) && final.revision > 0 ? final : null;
}

function completedLiveAgentMessage(previous, selected) {
  const turnId = String(previous?.turnId ?? "").trim();
  const failure = exactFailedFinal(selected, turnId);
  const answer = failure
    ? exactFailedAnswer(selected, failure) || String(previous?.text ?? "").trim()
    : completedLiveAnswer(previous, selected);
  if (!turnId || (!answer && !failure)) return null;
  const taskAnswerTurnId = String(selected?.lastAnswerTurnId ?? "").trim();
  const completionTime = failure?.completedAt ?? (taskAnswerTurnId === turnId
    ? selected?.lastAnswerAt ?? previous?.time ?? null
    : previous?.time ?? null);
  const saved = (!failure || exactFailedAnswer(selected, failure))
    && taskAnswerTurnId === turnId && String(selected?.lastAnswer ?? "").trim() === answer
    && Array.isArray(selected.lastAnswerReferences) ? normalizedTerminalCitationReferences(selected.lastAnswerReferences) : null;
  const live = ["final", "final_answer", "finalAnswer"].includes(previous.responsePhase)
    && String(previous.text ?? "").trim() === answer
    ? normalizedTerminalCitationReferences(previous.responseAnnotationReferences) : [];
  return {
    id: `${previous.provider}:${previous.threadId}:${turnId}:completion-overlay:agent`,
    provider: previous.provider,
    threadId: previous.threadId,
    turnId,
    itemId: previous.itemId || `${turnId}:agent:final`,
    role: "agent",
    author: previous.author,
    phase: failure ? (previous.responsePhase || "commentary") : "final",
    ...(failure ? { projectionState: "failed", terminalRevision: failure.revision,
      terminalFailureCode: failure.terminalFailureCode, terminalFailureDetail: failure.terminalFailureDetail } : {}),
    text: answer,
    traceOnly: !answer,
    attachments: Array.isArray(previous.attachments)
      ? previous.attachments.map((attachment) => ({ ...attachment }))
      : [],
    responseAnnotationReferences: saved ?? live,
    ...(!failure && taskAnswerTurnId === turnId && Number(selected.lastAnswerRevision) > 0
      ? { terminalRevision: Number(selected.lastAnswerRevision) } : {}),
    time: completionTime,
    activities: Array.isArray(previous.activities) ? previous.activities : [],
    activityCount: previous.activityCount,
    activityTimeline: previous.activityTimeline,
    activityGroups: Array.isArray(previous.activityGroups) ? previous.activityGroups : [],
    turnStartedAt: previous.turnStartedAt ?? null,
    turnCompletedAt: completionTime,
  };
}

function exactFailedAnswer(task, failure) {
  return task.lastAnswerTurnId === failure.turnId && Number(task.lastAnswerRevision) === failure.revision
    ? String(task.lastAnswer ?? "").trim() : "";
}

function snapshotCompletionCandidate(selected, incomingTurnId = "") {
  const answerTurnId = String(selected?.lastAnswerTurnId ?? "").trim();
  const failure = exactFailedFinal(selected, selected?.latestFinal?.turnId);
  const turnId = failure?.turnId ?? answerTurnId;
  const answer = failure ? exactFailedAnswer(selected, failure) : String(selected?.lastAnswer ?? "").trim();
  if (!turnId || (!answer && !failure) || turnId === String(incomingTurnId ?? "").trim()) return null;
  const provider = String(selected?.provider ?? "").trim();
  const threadId = String(selected?.threadId ?? "").trim();
  if (!provider || !threadId) return null;
  const references = Array.isArray(selected.lastAnswerReferences)
    ? normalizedTerminalCitationReferences(selected.lastAnswerReferences) : null;
  return {
    provider,
    threadId,
    turnId,
    answer,
    revision: failure?.revision ?? (Number(selected.lastAnswerRevision) || 0),
    ...(failure ? { status: "failed", terminalFailureCode: failure.terminalFailureCode,
      terminalFailureDetail: failure.terminalFailureDetail } : {}),
    ...(references && !failure ? { references } : {}),
    time: failure?.completedAt ?? selected?.lastAnswerAt ?? null,
  };
}

function snapshotCompletionReplacement(existing, completion, { bindInitialRevision = false } = {}) {
  if (!completion) return null;
  const final = existing?.messages?.findLast(message => message.role === "agent" && message.kind !== "subagent"
    && message.provider === completion.provider && message.threadId === completion.threadId
    && message.turnId === completion.turnId);
  const previousRevision = Number(final?.terminalRevision) || 0;
  if (completion.revision && previousRevision > completion.revision) return null;
  if (completion.status === "failed" && final) {
    completion = {
      ...completion,
      answer: String(completion.answer ?? "").trim() || String(final.text ?? "").trim(),
      terminalFailureCode: completion.terminalFailureCode
        ?? (completion.revision > 0 && completion.revision === previousRevision ? final.terminalFailureCode : undefined),
      terminalFailureDetail: completion.terminalFailureDetail
        ?? (completion.revision > 0 && completion.revision === previousRevision ? final.terminalFailureDetail : undefined),
    };
  }
  const answer = String(completion.answer ?? "").trim();
  if (!answer && completion.status !== "failed") return null;
  if (answer === String(existing?.answer ?? "").trim() && completion.revision <= previousRevision
    && (completion.status === "failed") === (final?.projectionState === "failed")
    && completion.terminalFailureCode === final?.terminalFailureCode
    && completion.terminalFailureDetail === final?.terminalFailureDetail) {
    if (!completion.references || (previousRevision && !completion.revision)
      || JSON.stringify(completion.references) === JSON.stringify(final?.responseAnnotationReferences)) return null;
  }
  // The first canonical revision binds a final already promoted from this exact
  // live turn. A body-only confirmation carries no authority to clear its refs.
  if (bindInitialRevision && completion.revision === 1 && !previousRevision
    && !completion.references && existing?.liveFinalItemId && existing.liveFinalItemId === final?.itemId
    && final.kind !== "subagent" && final.phase === "final"
    && final.provider === completion.provider && final.threadId === completion.threadId
    && final.turnId === completion.turnId && final.text === answer
    && final.responseAnnotationReferences?.length) {
    return { ...completion, references: final.responseAnnotationReferences };
  }
  return completion;
}

function activeTaskRun(task) {
  return task?.running === true && task?.run ? task.run : null;
}

function activeRunSubmissionTiming(run) {
  const clientUserMessageId = String(run?.clientUserMessageId ?? "").trim();
  const rootMessage = (Array.isArray(run?.userMessages) ? run.userMessages : []).find((message) => (
    String(message?.clientUserMessageId ?? "").trim() === clientUserMessageId
  ));
  return {
    rootMessage,
    submittedAt: run?.submittedAt ?? rootMessage?.submittedAt ?? rootMessage?.time ?? run?.startedAt ?? null,
    startedAt: run?.providerStart
      ? runHasAuthoritativeProviderAcceptance(run) ? run.providerStart.acceptedAt ?? null : null
      : run?.startedAt ?? rootMessage?.startedAt ?? null,
  };
}

function runMessageReceipts(tasks, selectRun) {
  const receipts = [];
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const run = selectRun(task);
    const clientUserMessageId = String(run?.clientUserMessageId ?? "").trim();
    const provider = String(task?.provider ?? run?.provider ?? "").trim();
    const threadId = String(task?.threadId ?? run?.threadId ?? "").trim();
    if (!clientUserMessageId || !provider || !threadId) continue;
    const { rootMessage, submittedAt, startedAt } = activeRunSubmissionTiming(run);
    receipts.push({
      accepted: true,
      provider,
      threadId,
      streamId: String(task?.streamId ?? "").trim(),
      clientUserMessageId,
      turnId: String(run.turnId ?? rootMessage?.turnId ?? "").trim(),
      itemId: String(rootMessage?.itemId ?? clientUserMessageId).trim() || clientUserMessageId,
      submittedAt,
      startedAt,
      deliveredAt: startedAt,
      started: true,
      unknown: task.activityUnknown === true || run.activityUnknown === true,
      providerConnection: run.providerConnection ?? null,
      attachments: Array.isArray(rootMessage?.attachments) ? rootMessage.attachments : [],
    });
  }
  return receipts;
}

function activeRunMessageReceipts(tasks) {
  return runMessageReceipts(tasks, activeTaskRun);
}

function runHasAuthoritativeProviderAcceptance(run) {
  const turnId = String(run?.turnId ?? "").trim();
  const acceptedTurnId = String(run?.providerStart?.turnId ?? "").trim();
  return Boolean(
    turnId
    && acceptedTurnId === turnId
    && ["accepted-awaiting-first-event", "observed"].includes(
      String(run?.providerStart?.state ?? "").trim(),
    ),
  );
}

function authoritativeRunMessageReceipts(tasks) {
  return runMessageReceipts(tasks, (task) => {
    // Desktop can retain the accepted run while current activity is unknown.
    const run = task?.activityUnknown === true ? task.run : activeTaskRun(task);
    return runHasAuthoritativeProviderAcceptance(run) ? run : null;
  }).map((receipt) => ({
    ...receipt,
    providerAccepted: true,
  }));
}

function supersededActiveTurnId(previous, current) {
  const previousTurnId = previous?.running ? String(previous.run?.turnId ?? "").trim() : "";
  const currentTurnId = current?.running ? String(current.run?.turnId ?? "").trim() : "";
  return previousTurnId && currentTurnId && previousTurnId !== currentTurnId ? previousTurnId : "";
}

function latestAnswerTransition(previous, current) {
  if (!previous || !current) return false;
  if (String(previous.provider ?? "") !== String(current.provider ?? "")
    || String(previous.threadId ?? "") !== String(current.threadId ?? "")) return false;
  if (Number(current.lastAnswerRevision) > Number(previous.lastAnswerRevision)) return true;
  const final = current.latestFinal;
  if (final?.provider === current.provider && final?.threadId === current.threadId && final?.turnId
    && (final.turnId !== previous.latestFinal?.turnId
      || Number(final.revision) > (Number(previous.latestFinal?.revision) || 0))) return true;
  return Boolean(previous.running && !current.running)
    || Boolean(supersededActiveTurnId(previous, current))
    || String(previous.lastAnswerAt ?? "") !== String(current.lastAnswerAt ?? "")
    || String(previous.lastAnswerTurnId ?? "") !== String(current.lastAnswerTurnId ?? "")
    || String(previous.lastAnswer ?? "") !== String(current.lastAnswer ?? "");
}

// The App Server may replay a materialized user item while reconnecting. A
// client id is an idempotency key for one user submission, so two history
// items with that key must render as one message even when server item ids
// differ. This happens before optimistic reconciliation; otherwise both
// echoes remain after the local card has been confirmed and removed.
function deduplicateConversationMessages(messages) {
  const values = [];
  const seen = new Set();
  const positions = new Map();
  const agentCards = new Map();
  for (const message of Array.isArray(messages) ? messages : []) {
    const client = clientIdentityKey(message);
    const pagedHistory = pagedHistoryIdentityKey(message);
    const item = identityKey(message);
    const root = String(message?.turnUserSlot ?? "").trim() === "root"
      ? turnRootUserKey(message)
      : "";
    const agentCard = agentCardKey(message);
    const keys = [
      ...submissionIdentityKeys(message),
      ...(client ? [`client:${client}`] : []),
      ...(pagedHistory ? [`history:${pagedHistory}`] : []),
      ...(item ? [`item:${item}`] : []),
      ...(root ? [`root:${root}`] : []),
    ];
    if (agentCard && agentCards.has(agentCard)) {
      values[agentCards.get(agentCard)] = message;
      keys.forEach((key) => seen.add(key));
      continue;
    }
    const duplicateKey = keys.find((key) => seen.has(key));
    if (duplicateKey) {
      const position = positions.get(duplicateKey);
      if (Number.isInteger(position) && message?.role === "user") {
        const existing = values[position];
        const delivery = String(message?.deliveryState ?? "").trim() ? message : existing;
        values[position] = {
          ...message,
          ...existing,
          clientUserMessageId: existing.clientUserMessageId || message.clientUserMessageId,
          attachments: Array.isArray(message.attachments) && message.attachments.length
            ? message.attachments
            : existing.attachments ?? [],
          responseAnnotations: Array.isArray(message.responseAnnotations)
            && message.responseAnnotations.length
            ? message.responseAnnotations
            : existing.responseAnnotations,
          responseAnnotationRequest: String(message.responseAnnotationRequest ?? "").trim()
            ? message.responseAnnotationRequest
            : existing.responseAnnotationRequest,
          ...(delivery ? {
            deliveryState: delivery.deliveryState,
            delivery: delivery.delivery,
            failed: delivery.failed,
          } : {}),
        };
      }
      keys.forEach((key) => {
        seen.add(key);
        if (Number.isInteger(position)) positions.set(key, position);
      });
      continue;
    }
    keys.forEach((key) => {
      seen.add(key);
      positions.set(key, values.length);
    });
    if (agentCard) agentCards.set(agentCard, values.length);
    values.push(message);
  }
  return values;
}

function turnRootUserKey(message) {
  const provider = String(message?.provider ?? "");
  const threadId = String(message?.threadId ?? "");
  const turnId = String(message?.turnId ?? "");
  if (!provider || !threadId || !turnId || message?.role !== "user") return "";
  return `${provider}\0${threadId}\0${turnId}\0root-user`;
}

function liveTurnUserSlot(message, index, {
  prompt = "",
  clientUserMessageId = "",
} = {}) {
  const explicitSlot = String(message?.turnUserSlot ?? "").trim();
  if (explicitSlot) return explicitSlot;
  const messageClientId = String(message?.clientUserMessageId ?? "").trim();
  const rootClientId = String(clientUserMessageId ?? "").trim();
  if (messageClientId && rootClientId) {
    return messageClientId === rootClientId ? "root" : "steer";
  }
  const rootPrompt = String(prompt ?? "").trim();
  const messageText = String(message?.text ?? "").trim();
  // An observed Codex snapshot can temporarily expose only the latest steer
  // and omit its client_id. The run still retains the root prompt, so a
  // different live prompt is enough to keep that sole item out of root-only
  // reconciliation. This is classification only; text is never used as the
  // identity that merges two cards.
  if (rootPrompt && messageText && messageText !== rootPrompt) return "steer";
  return index === 0 ? "root" : "steer";
}

function focusedTurnTaskThreadId(focusedTurn) {
  return String(focusedTurn?.taskThreadId ?? focusedTurn?.turnThreadId ?? "");
}

function focusedTurnAlreadyVisible(_history, messages, focusedTurn) {
  const provider = String(focusedTurn?.provider ?? "");
  const taskThreadId = focusedTurnTaskThreadId(focusedTurn);
  const turnId = String(focusedTurn?.turnId ?? "");
  if (!provider || !taskThreadId || !turnId) return false;
  return (Array.isArray(messages) ? messages : []).some((message) => (
    String(message?.provider ?? "") === provider
    && String(message?.threadId ?? "") === taskThreadId
    && String(message?.turnId ?? "") === turnId
  ));
}

function historyContainsLatestAnswer(history, task, { expectedTurnId: pendingTurnId = "" } = {}) {
  const taskAnswerTurnId = String(task?.lastAnswerTurnId ?? "").trim();
  const expectedTurnId = String(pendingTurnId ?? "").trim() || taskAnswerTurnId;
  const expectedAnswer = expectedTurnId && taskAnswerTurnId !== expectedTurnId
    ? ""
    : String(task?.lastAnswer ?? "").trim();
  const hasKnownAnswer = Boolean(
    expectedTurnId
    || String(task?.lastAnswerAt ?? "").trim()
    || expectedAnswer,
  );
  if (!hasKnownAnswer) return true;
  const items = Array.isArray(history?.items) ? history.items : [];
  const expectedProvider = String(task?.provider ?? "").trim();
  const expectedThreadId = String(task?.threadId ?? "").trim();
  const scopedItems = expectedProvider && expectedThreadId
    ? items.filter((item) => (
        String(item?.provider ?? history?.provider ?? "").trim() === expectedProvider
        && String(item?.threadId ?? history?.threadId ?? "").trim() === expectedThreadId
      ))
    : items;
  const candidates = expectedTurnId
    ? scopedItems.filter((item) => String(item?.id ?? "") === expectedTurnId)
    : scopedItems;
  return candidates.some((item) => {
    if (item?.completed !== true) return false;
    const hasUserMessage = Boolean(String(item?.prompt ?? "").trim())
      || (Array.isArray(item?.messages) ? item.messages : []).some(userMessageHasVisibleContent);
    // A temporary completion overlay can expose the final answer before the
    // durable history contains its user item. With an exact latest turn id,
    // keep refreshing until the whole exchange is present.
    if (expectedTurnId && !hasUserMessage) return false;
    const agentMessages = (Array.isArray(item?.messages) ? item.messages : [])
      .filter((message) => message?.role === "agent" && String(message?.text ?? "").trim());
    const phasedAgentMessages = agentMessages.filter((message) => String(message?.phase ?? "").trim());
    const finalAgentMessages = phasedAgentMessages.filter((message) => (
      ["final", "final_answer", "finalAnswer"].includes(String(message?.phase ?? ""))
    ));
    const texts = [
      ...(expectedAnswer || !phasedAgentMessages.length
        ? [String(item?.answer ?? "").trim()]
        : []),
      ...finalAgentMessages.map((message) => String(message.text).trim()),
      ...(!phasedAgentMessages.length
        ? agentMessages.map((message) => String(message.text).trim())
        : []),
    ].filter(Boolean);
    if (!expectedAnswer) return texts.length > 0;
    if (expectedTurnId) return texts.some((text) => text === expectedAnswer);
    // UI-001 migration guard for legacy history without provider turn identity.
    // Remove after all retained history items carry provider + threadId + turnId.
    return texts.some((text) => (
      text === expectedAnswer
      || text.startsWith(expectedAnswer)
      || expectedAnswer.startsWith(text)
    ));
  });
}

function displayedFinalAcknowledgement({
  messages = [],
  final = null,
  focusedTurn = null,
  selectTask = false,
  selectedTaskId = "",
  taskId = "",
} = {}) {
  if (focusedTurn) return false;
  const openedTaskId = String(taskId ?? "").trim();
  const selected = selectTask === true || (
    openedTaskId && openedTaskId === String(selectedTaskId ?? "").trim()
  );
  if (!selected) return false;
  const provider = String(final?.provider ?? "").trim().toLowerCase();
  const threadId = String(final?.threadId ?? "").trim();
  const turnId = String(final?.turnId ?? "").trim();
  const revision = Number(final?.revision);
  if (!provider || !threadId || !turnId || !Number.isSafeInteger(revision) || revision < 1) return false;
  return (Array.isArray(messages) ? messages : []).some((message) => (
    ["agent", "assistant"].includes(String(message?.role ?? "").trim())
    && String(message?.provider ?? "").trim().toLowerCase() === provider
    && String(message?.threadId ?? "").trim() === threadId
    && String(message?.turnId ?? "").trim() === turnId
    && Number(message?.terminalRevision) === revision
    && (
      ["completed", "failed", "cancelled"].includes(String(message?.projectionState ?? "").trim().toLowerCase())
      || ["final", "final_answer", "finalanswer"].includes(String(message?.phase ?? "").trim().toLowerCase())
    )
  ));
}

function completionCatchUpTurnId(previous, current) {
  if (!previous || !current) return "";
  if (String(previous.provider ?? "") !== String(current.provider ?? "")
    || String(previous.threadId ?? "") !== String(current.threadId ?? "")) return "";
  if (previous.running && !current.running) {
    return String(previous.run?.turnId ?? previous.turnId ?? "").trim();
  }
  const latestTurn = String(current.lastAnswerTurnId ?? "").trim();
  if (latestTurn && latestTurn !== String(previous.lastAnswerTurnId ?? "").trim()) return latestTurn;
  return supersededActiveTurnId(previous, current) || latestTurn;
}

function nextHistoryCatchUpDeadline({
  sourceFresh,
  containsLatestAnswer,
  currentDeadline = 0,
  now = Date.now(),
  timeoutMs,
} = {}) {
  const deadline = Math.max(0, Number(currentDeadline) || 0);
  const next = Math.max(0, Number(now) || 0) + Math.max(0, Number(timeoutMs) || 0);
  if (sourceFresh === false) return next;
  if (containsLatestAnswer) return null;
  return deadline || next;
}

function historyRefreshSourceRequired({ answerTransition = false, catchUpPending = false } = {}) {
  return Boolean(catchUpPending && !answerTransition);
}

function userMessageHasVisibleContent(message) {
  return message?.role === "user" && Boolean(
    String(message?.text ?? "").trim()
    || String(message?.responseAnnotationRequest ?? "").trim()
    || normalizedResponseAnnotations(message?.responseAnnotations).length
    || (Array.isArray(message?.attachments) && message.attachments.length)
  );
}

function normalizedResponseAnnotations(values) {
  return (Array.isArray(values) ? values : []).flatMap((item) => {
    if (Number(item?.source?.version) === 3) {
      const source = globalThis.AgentHubMessageDisclosure?.normalizedResponseAnnotationSource(item.source);
      const { bodyPrefix, bodyLength, isTruncated } = item;
      if (!source || typeof bodyPrefix !== "string" || !Number.isSafeInteger(bodyLength)
        || bodyLength < bodyPrefix.length || bodyPrefix.length > 4000 || typeof isTruncated !== "boolean"
        || isTruncated !== (bodyPrefix.length < bodyLength) || (bodyPrefix && /[\uD800-\uDBFF]/u.test(bodyPrefix.at(-1)))) {
        throw new Error("Invalid whole-message reply context");
      }
      return [{ bodyPrefix, bodyLength, isTruncated, source }];
    }
    const text = String(item?.text ?? item?.quote ?? "").trim();
    const annotation = String(item?.annotation ?? item?.comment ?? "").trim();
    const source = globalThis.AgentHubMessageDisclosure?.normalizedResponseAnnotationSource?.(item?.source);
    return text || annotation ? [{ text, annotation, ...(source ? { source } : {}) }] : [];
  });
}

function visibleUserText(value) {
  return String(value ?? "")
    .replace(/<image\b[^>]*>\s*(?:<\/image>)?/giu, "")
    .replace(/<ide_[^>]+>[\s\S]*?<\/ide_[^>]+>/gi, "")
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, "")
    .trim();
}

function responseAnnotationSubmission(request, values, clientUserMessageId = "") {
  let payload = normalizedResponseAnnotations(values);
  if (!payload.length) return { text: String(request ?? ""), annotations: payload };
  const batch = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u.test(clientUserMessageId)
    ? `To refer to an item from this message, use :agent-annotation{index="N" batch="${clientUserMessageId}"} with the item's 1-based position in this list. Keep the batch ID, even when other messages also have an item at that position.\n`
    : "";
  const reply = payload.some(item => item.source?.version === 3);
  const introduction = reply
    ? "Version-3 reply context has an exact source locator/hash plus bodyPrefix, bodyLength (UTF-16 code units) and isTruncated. A truncated prefix is not the original message. Use the exact locator to open the full source when needed; do not infer omitted text. "
    : "Each item contains text selected from an earlier assistant response and may include a user comment. ";
  const serialize = items => "# Response annotations:\n" + introduction
    + "Use every selection as context and address every comment in your response.\n"
    + batch + `<response-annotations>\n${JSON.stringify(items).replaceAll("<", "\\u003c")}\n</response-annotations>\n\n`
    + `## My request:\n${String(request ?? "")}`;
  let text = serialize(payload);
  if (reply && text.length > 100000) {
    // Only the captured reply prefix can shrink. Locators, selected fragments,
    // user text and the existing UTF-16 command limit retain their owners.
    const original = payload;
    const fit = length => original.map(item => {
      if (item.source?.version !== 3) return item;
      let end = Math.min(length, item.bodyPrefix.length);
      if (end && /[\uD800-\uDBFF]/u.test(item.bodyPrefix[end - 1])) end--;
      const bodyPrefix = item.bodyPrefix.slice(0, end);
      return { ...item, bodyPrefix, isTruncated: bodyPrefix.length < item.bodyLength };
    });
    let low = 0, high = Math.max(...original.filter(item => item.source?.version === 3).map(item => item.bodyPrefix.length));
    let best = fit(0);
    if (serialize(best).length > 100000) throw new Error("Сообщение слишком длинное: источник ответа не помещается в общий лимит");
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = fit(middle);
      if (serialize(candidate).length <= 100000) { best = candidate; low = middle + 1; }
      else high = middle - 1;
    }
    payload = best; text = serialize(payload);
  }
  return { text, annotations: payload };
}
function responseAnnotationPrompt(request, values, clientUserMessageId = "") {
  return responseAnnotationSubmission(request, values, clientUserMessageId).text;
}

function responseAnnotationOpening(text) {
  const opening = /<response-annotations>/iu.exec(text);
  if (!opening) return null;
  const prefix = text.slice(0, opening.index);
  // Only a leading legacy container or the generated service heading frames
  // the protocol. A marker in ordinary prose/fenced examples is literal data.
  return !prefix.trim() || (/^\s*#\s*Response annotations:\s*\r?\n[\s\S]*$/iu.test(prefix)
    && !/^\s*(?:```|~~~)/mu.test(prefix)) ? opening : null;
}

function parseResponseAnnotationEnvelope(value) {
  const text = String(value ?? "");
  const opening = responseAnnotationOpening(text);
  if (!opening) return null;
  let start = opening.index + opening[0].length;
  while (/\s/u.test(text[start] ?? "") && start < text.length) start++;
  if (text[start] !== "[") return null;
  let depth = 0, quoted = false, escaped = false, end = -1;
  for (let at = start; at < text.length; at++) {
    const char = text[at];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "[") depth++;
    else if (char === "]" && --depth === 0) { end = at + 1; break; }
  }
  if (end < 0 || quoted) return null;
  const closing = /^\s*<\/response-annotations>/iu.exec(text.slice(end));
  if (!closing) return null;
  const tail = text.slice(end + closing[0].length);
  if (/^\s*<\/?response-annotations>/iu.test(tail)) return null;
  let items;
  try { items = JSON.parse(text.slice(start, end)); } catch { return null; }
  return Array.isArray(items) ? { items, tail } : null;
}

function embeddedResponseAnnotations(value) {
  const envelope = parseResponseAnnotationEnvelope(value);
  if (!envelope) {
    // Display-only legacy fallback; it grants no parsed context/source.
    const text = String(value ?? "");
    const opening = responseAnnotationOpening(text);
    const fallback = opening && /<\/response-annotations>\s*##\s*My request(?: for Codex)?:\s*([\s\S]*)$/iu.exec(text.slice(opening.index + opening[0].length));
    return fallback ? { annotations: [], request: visibleUserText(fallback[1]) } : null;
  }
  if (!/^\s*##\s*My request(?: for Codex)?:/iu.test(envelope.tail)) return null;
  const request = visibleUserText(envelope.tail.replace(/^\s*##\s*My request(?: for Codex)?:\s*/iu, ""));
  let annotations;
  try { annotations = normalizedResponseAnnotations(envelope.items); } catch { annotations = []; }
  return { annotations, request };
}

function normalizedUserMessage(message) {
  if (message?.role !== "user") return message;
  const visibleText = visibleUserText(message.text);
  const embedded = embeddedResponseAnnotations(visibleText);
  const structured = normalizedResponseAnnotations(message.responseAnnotations);
  const annotations = structured.length ? structured : embedded?.annotations ?? [];
  const explicitRequest = visibleUserText(message.responseAnnotationRequest);
  const request = explicitRequest || embedded?.request || "";
  return {
    ...message,
    text: embedded || annotations.length ? request : visibleText,
    ...(annotations.length ? { responseAnnotations: annotations } : {}),
    ...(request ? { responseAnnotationRequest: request } : {}),
  };
}

function mergeReconciledUserMessage(message, local) {
  if (!local || message?.role !== "user") return message;
  const server = normalizedUserMessage(message);
  const optimistic = normalizedUserMessage(local);
  const serverAnnotations = normalizedResponseAnnotations(server.responseAnnotations);
  const localAnnotations = normalizedResponseAnnotations(optimistic.responseAnnotations);
  if (serverAnnotations.length || !localAnnotations.length) return message;
  return {
    ...message,
    responseAnnotations: localAnnotations,
    responseAnnotationRequest: String(
      optimistic.responseAnnotationRequest ?? optimistic.text ?? "",
    ).trim(),
  };
}

function reconciledUserMetadataConfirmed(message, local) {
  if (!local || message?.role !== "user") return true;
  const server = normalizedUserMessage(message);
  const optimistic = normalizedUserMessage(local);
  const localAnnotations = normalizedResponseAnnotations(optimistic.responseAnnotations);
  const serverAnnotations = normalizedResponseAnnotations(server.responseAnnotations);
  const annotationsConfirmed = !localAnnotations.length
    || JSON.stringify(serverAnnotations) === JSON.stringify(localAnnotations);
  const localAttachments = Array.isArray(local?.attachments) ? local.attachments : [];
  const serverAttachments = Array.isArray(message?.attachments) ? message.attachments : [];
  const attachmentsConfirmed = !localAttachments.length
    || serverAttachments.length >= localAttachments.length;
  return annotationsConfirmed && attachmentsConfirmed;
}

function completedMaintenanceActivity(message) {
  if (
    message?.kind !== "maintenance"
    || message?.maintenanceType !== "compaction"
    || message?.maintenanceStatus !== "completed"
  ) return null;
  return {
    id: String(message.id ?? message.itemId ?? "maintenance:compaction"),
    type: "compaction",
    status: "completed",
    label: String(message.maintenanceLabel ?? "Свёртка завершена успешно"),
    detail: String(message.maintenanceDetail ?? ""),
    time: message.time ?? null,
  };
}

function sameMaintenanceActivity(left, right) {
  return String(left?.id ?? "") === String(right?.id ?? "")
    || (left?.type === "compaction" && right?.type === "compaction");
}

function messageWithMaintenanceActivity(message, activity) {
  if (!activity) return message;
  const groups = Array.isArray(message?.activityGroups)
    ? message.activityGroups.map((group) => ({
      ...group,
      activities: Array.isArray(group?.activities)
        ? group.activities.map((entry) => ({ ...entry }))
        : [],
    }))
    : [];
  if (groups.length) {
    let replaced = false;
    for (const group of groups) {
      group.activities = group.activities.map((entry) => {
        if (replaced || !sameMaintenanceActivity(entry, activity)) return entry;
        replaced = true;
        return { ...entry, ...activity, id: entry.id || activity.id };
      });
    }
    if (!replaced) groups.at(-1).activities.push(activity);
    return { ...message, activityGroups: groups };
  }
  const activities = Array.isArray(message?.activities)
    ? message.activities.map((entry) => ({ ...entry }))
    : [];
  const existing = activities.findIndex((entry) => sameMaintenanceActivity(entry, activity));
  if (existing >= 0) {
    activities[existing] = { ...activities[existing], ...activity, id: activities[existing].id || activity.id };
  } else {
    activities.push(activity);
  }
  return { ...message, activities };
}

function mergeTurnMaintenanceMessages(messages) {
  const values = (Array.isArray(messages) ? messages : []).slice();
  const embedded = new Set();
  for (const [eventIndex, event] of values.entries()) {
    const activity = completedMaintenanceActivity(event);
    const turnId = String(event?.turnId ?? "").trim();
    if (!activity || !turnId) continue;
    const answerIndex = values.findIndex((message) => (
      message?.role === "agent"
      && String(message?.provider ?? "") === String(event?.provider ?? "")
      && String(message?.threadId ?? "") === String(event?.threadId ?? "")
      && String(message?.turnId ?? "") === turnId
    ));
    if (answerIndex < 0) continue;
    values[answerIndex] = messageWithMaintenanceActivity(values[answerIndex], activity);
    embedded.add(eventIndex);
  }
  return values.filter((_, index) => !embedded.has(index));
}

function mergeLiveMaintenance(live, messages) {
  if (!live) return live;
  return (Array.isArray(messages) ? messages : []).reduce((value, event) => {
    const activity = completedMaintenanceActivity(event);
    if (
      !activity
      || String(event?.provider ?? "") !== String(value?.provider ?? "")
      || String(event?.threadId ?? "") !== String(value?.threadId ?? "")
      || String(event?.turnId ?? "") !== String(value?.turnId ?? "")
    ) return value;
    return messageWithMaintenanceActivity(value, activity);
  }, live);
}

function confirmedOutgoingMessageIds(durableMessages, outgoingMessages) {
  const { matches } = reconcile(durableMessages, outgoingMessages);
  return new Set(matches.flatMap(({ message, local }) => (
    local && reconciledUserMetadataConfirmed(message, local)
      ? [local.clientUserMessageId]
      : []
  )));
}

function completedConversationTurnVisible(messages, {
  provider = "",
  threadId = "",
  turnId,
  answer = "",
  requireAgent = false,
  requireTerminalAgent = false,
  failedTerminal = null,
} = {}) {
  const exactProvider = String(provider ?? "").trim().toLowerCase();
  const exactThreadId = String(threadId ?? "").trim();
  const exactTurnId = String(turnId ?? "").trim();
  if (!exactTurnId) return false;
  const turnMessages = (Array.isArray(messages) ? messages : []).filter((message) => (
    String(message?.turnId ?? "").trim() === exactTurnId
    && (!exactProvider || String(message?.provider ?? "").trim().toLowerCase() === exactProvider)
    && (!exactThreadId || String(message?.threadId ?? "").trim() === exactThreadId)
  ));
  if (failedTerminal) return turnMessages.some(message => message.role === "agent"
    && message.kind !== "subagent" && Number(message.terminalRevision) >= failedTerminal.terminalRevision
    && (Number(message.terminalRevision) > failedTerminal.terminalRevision
      || (message.projectionState === "failed"
        && (!failedTerminal.terminalFailureCode || message.terminalFailureCode === failedTerminal.terminalFailureCode)
        && (!failedTerminal.terminalFailureDetail || message.terminalFailureDetail === failedTerminal.terminalFailureDetail)
        && (!answer || String(message.text ?? "").trim()))));
  const hasUser = turnMessages.some(userMessageHasVisibleContent);
  if (!hasUser) return false;
  const agentTexts = turnMessages
    .filter((message) => {
      if (message?.role !== "agent") return false;
      if (!requireTerminalAgent) return true;
      const state = String(message?.projectionState ?? message?.status ?? "").trim().toLowerCase();
      const phase = String(message?.phase ?? "").trim().toLowerCase();
      return ["completed", "failed", "cancelled"].includes(state)
        || Number(message?.terminalRevision) > 0
        || ["final", "final_answer", "finalanswer"].includes(phase);
    })
    .map((message) => String(message?.text ?? "").trim())
    .filter(Boolean);
  const expectedAnswer = String(answer ?? "").trim();
  if (expectedAnswer) {
    return agentTexts.some((text) => text === expectedAnswer);
  }
  return requireAgent ? agentTexts.length > 0 : true;
}

function completedLiveTurnIdentity(messages, {
  provider,
  threadId,
  turnId = "",
  clientUserMessageIds = [],
} = {}) {
  const exactProvider = String(provider ?? "").trim().toLowerCase();
  const exactThreadId = String(threadId ?? "").trim();
  const exactTurnId = String(turnId ?? "").trim();
  if (!exactProvider || !exactThreadId) return null;
  const values = Array.isArray(messages) ? messages : [];
  const candidates = [];
  if (exactTurnId) candidates.push(exactTurnId);
  else {
    const clientIds = new Set((Array.isArray(clientUserMessageIds) ? clientUserMessageIds : [])
      .map((value) => String(value ?? "").trim())
      .filter(Boolean));
    if (!clientIds.size) return null;
    for (const message of values) {
      if (String(message?.role ?? "") !== "user"
        || String(message?.provider ?? "").trim().toLowerCase() !== exactProvider
        || String(message?.threadId ?? "").trim() !== exactThreadId
        || !clientIds.has(String(message?.clientUserMessageId ?? "").trim())) continue;
      const candidate = String(message?.turnId ?? "").trim();
      if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
    }
  }
  for (const candidate of candidates) {
    if (completedConversationTurnVisible(values, {
      provider: exactProvider,
      threadId: exactThreadId,
      turnId: candidate,
      requireAgent: true,
      requireTerminalAgent: true,
    })) return { provider: exactProvider, threadId: exactThreadId, turnId: candidate };
  }
  return null;
}

function reconcile(serverMessages, outgoingMessages) {
  const outgoing = Array.isArray(outgoingMessages) ? outgoingMessages : [];
  const clientOutgoing = new Map();
  const exactOutgoing = new Map();
  const rootOutgoing = new Map();
  for (const message of outgoing) {
    const client = clientIdentityKey(message);
    if (client) clientOutgoing.set(client, message);
    const exact = identityKey(message);
    if (exact) exactOutgoing.set(exact, message);
    // UI-001 migration guard for Codex history written without client_id.
    // Remove after every retained root item carries clientUserMessageId/submissionId.
    // Steer messages never take this exact provider-turn-root fallback.
    if (message?.turnUserSlot === "root") {
      const root = turnRootUserKey(message);
      if (root) rootOutgoing.set(root, message);
    }
  }
  const matchedIds = new Set();
  const server = Array.isArray(serverMessages) ? serverMessages : [];
  const seenTurnUsers = new Set();
  const matches = server.map((message) => {
    const serverClientIdentity = clientIdentityKey(message);
    const serverItemIdentity = identityKey(message);
    const client = clientOutgoing.get(serverClientIdentity);
    const exact = exactOutgoing.get(serverItemIdentity);
    const rootKey = turnRootUserKey(message);
    const rootMessage = rootKey && !seenTurnUsers.has(rootKey)
      && String(message?.turnUserSlot ?? "").trim() !== "steer";
    // Every earlier user, including a steer, excludes another root fallback.
    if (rootKey) seenTurnUsers.add(rootKey);
    // UI-001 migration guard for root items whose legacy App Server revision
    // omitted/replaced client_id. Remove with the rootOutgoing guard above.
    const root = rootMessage
      ? rootOutgoing.get(rootKey)
      : null;
    // Reconciliation confirms only authoritative identities. Display content,
    // timestamps and turn-role proximity can coincide across real submissions.
    const local = client
      ?? exact
      ?? root;
    if (!local) return { message, local: null };
    matchedIds.add(local.clientUserMessageId);
    return { message, local };
  });
  return { matches, matchedIds };
}

function rememberBounded(messages, message, limit = 100) {
  messages.set(message.clientUserMessageId, message);
  const boundedLimit = Math.max(1, Number(limit) || 100);
  while (messages.size > boundedLimit) messages.delete(messages.keys().next().value);
  return messages;
}

function outgoingTaskId(outgoingByTask, clientUserMessageId, preferredTaskId = "") {
  const clientId = String(clientUserMessageId ?? "").trim();
  const preferred = String(preferredTaskId ?? "").trim();
  if (!clientId) return "";
  if (preferred && outgoingByTask.get(preferred)?.has(clientId)) return preferred;
  for (const [taskIdValue, messages] of outgoingByTask) {
    if (messages?.has(clientId)) return taskIdValue;
  }
  return "";
}

function liveMessageMatch(messages, probe) {
  const values = Array.isArray(messages) ? messages : [];
  const exact = identityKey(probe);
  if (exact) {
    const exactMatches = values.filter((message) => identityKey(message) === exact);
    if (exactMatches.length === 1) return exactMatches[0];
    if (exactMatches.length > 1) return null;
  }
  const turnRole = identityKey(probe, { withoutItem: true });
  if (!turnRole) return null;
  const turnMatches = values.filter(
    (message) => identityKey(message, { withoutItem: true }) === turnRole,
  );
  return turnMatches.length === 1 ? turnMatches[0] : null;
}

function visibleConversationMessages(messages, {
  deferredClientUserMessageIds = [],
  liveProbe = null,
} = {}) {
  const deferredIds = new Set([...deferredClientUserMessageIds]
    .map((value) => String(value ?? "").trim())
    .filter(Boolean));
  const visible = (Array.isArray(messages) ? messages : []).filter((message) => {
    if (messageAwaitsProviderAcceptance(message)) return false;
    const clientUserMessageId = String(
      message?.clientUserMessageId ?? message?.clientId ?? "",
    ).trim();
    const deliveryState = String(message?.deliveryState ?? "").trim();
    if (
      message?.role === "user"
      && !clientUserMessageId
      && (deliveryState === "queued" || deliveryState === "deferred")
    ) return false;
    if (message?.role === "user" && clientUserMessageId && deferredIds.has(clientUserMessageId)) {
      return false;
    }
    return Boolean(
      String(message?.text ?? "").trim()
      || (message?.role === "agent" && message.kind !== "subagent"
        && message.projectionState === "failed" && Number(message.terminalRevision) > 0)
      || normalizedResponseAnnotations(message?.responseAnnotations).some((item) => (
        String(item?.text ?? "").trim() || String(item?.annotation ?? "").trim()
      ))
      || String(message?.responseAnnotationRequest ?? "").trim()
      || (Array.isArray(message?.attachments) && message.attachments.length)
      || (Array.isArray(message?.activities) && message.activities.length)
      || (Array.isArray(message?.activityGroups) && message.activityGroups.length)
    );
  });
  if (!liveProbe) return visible;
  const liveTurnRole = identityKey(liveProbe, { withoutItem: true });
  if (!liveTurnRole) return visible;
  // A VSC turn can emit several commentary items before the accumulated live
  // response gets its stable item id. While that turn is active, the live card
  // is the single renderer for every agent fragment from the exact same turn.
  return visible.filter(
    (message) => message?.kind === "subagent"
      || identityKey(message, { withoutItem: true }) !== liveTurnRole,
  );
}

function withoutSupersededCompactionFailures(messages) {
  // UI-001 migration guard. Remove the text/time branches after persisted
  // maintenance messages all carry operationKind, operationId and revision.
  const values = Array.isArray(messages) ? messages : [];
  const latestCompletedAtByThread = new Map();
  const threadKey = (message) => (
    `${String(message?.provider ?? "").trim()}\u0000${String(message?.threadId ?? "").trim()}`
  );
  for (const message of values) {
    const id = String(message?.id ?? message?.itemId ?? "").trim();
    const completed = id.startsWith("maintenance:compaction:") && (
      message?.maintenanceStatus === "completed"
      || String(message?.text ?? "").startsWith("Свёртка завершена успешно")
    );
    const time = Date.parse(message?.time ?? "");
    if (!completed || !Number.isFinite(time)) continue;
    latestCompletedAtByThread.set(
      threadKey(message),
      Math.max(latestCompletedAtByThread.get(threadKey(message)) ?? 0, time),
    );
  }
  return values.filter((message) => {
    const id = String(message?.id ?? message?.itemId ?? "").trim();
    const failed = id.startsWith("maintenance:compaction:") && (
      ["failed", "timeout"].includes(String(message?.maintenanceStatus ?? ""))
      || /свёртка контекста не завершилась/iu.test(String(message?.text ?? ""))
    );
    if (!failed) return true;
    const completedAt = latestCompletedAtByThread.get(threadKey(message));
    const failedAt = Date.parse(message?.time ?? "");
    return !completedAt || !Number.isFinite(failedAt) || failedAt >= completedAt;
  });
}

function conversationMessageAuthor(message, provider = "") {
  const author = String(message?.author ?? "").trim();
  if (author) return author;
  if (message?.role === "user") return "Вы";
  if (message?.kind === "subagent") return "Субагент (модель неизвестна)";
  const identity = String(message?.provider || provider || "").trim();
  return identity === "opencode" ? "OpenCode" : identity === "claude" ? "Claude" : "Codex";
}

function exactLiveUserOccurrenceAlias(candidate, sameTurnUsers) {
  const occurrence = candidate.sourceOccurrenceId;
  if (candidate.provider !== "codex" || candidate.role !== "user"
    || !/^codex-(?:rollout|app-server):[a-f0-9]{64}$/u.test(occurrence ?? "")) return null;
  const clientKeys = submissionIdentityKeys(candidate);
  const matches = sameTurnUsers.filter(message => message.sourceOccurrenceId === occurrence);
  if (clientKeys.length && matches.some(message =>
    submissionIdentityKeys(message).some(key => !clientKeys.includes(key)))) return null;
  const aliases = matches.filter(message => Boolean(submissionIdentityKeys(message).length) !== Boolean(clientKeys.length));
  return aliases.length === 1 ? aliases[0] : null;
}

function mergeLiveUserMessages(messages, {
  provider,
  threadId,
  turnId,
  userMessages = [],
  prompt = "",
  promptAttachmentCaption = false,
  promptAuthor = "",
  promptOrigin = null,
  clientUserMessageId = "",
  submittedAt = null,
  startedAt = null,
  time = null,
  attachments = [],
} = {}, { inboxSteers = [] } = {}) {
  const values = Array.isArray(messages) ? messages.slice() : [];
  const hasLiveItems = Array.isArray(userMessages) && userMessages.length > 0;
  const live = hasLiveItems
    ? userMessages
    : String(prompt ?? "").trim() || (clientUserMessageId && attachments.length)
      ? [{
          itemId: `${String(turnId ?? "active-turn")}:live:user`,
          clientUserMessageId,
          text: prompt,
          attachmentCaption: promptAttachmentCaption,
          ...(promptOrigin ? { kind: "interstream", origin: promptOrigin } : {}),
        }]
      : [];
  for (const [index, message] of [...live, ...inboxSteers].entries()) {
    const awaitingApplication = index >= live.length;
    const text = String(message?.text ?? "").trim();
    if (!provider || !threadId || !turnId) continue;
    const role = message?.role === "agent" && message?.kind === "subagent" ? "agent" : "user";
    const originRequestId = String(message?.origin?.requestId ?? "").trim();
    const directClientUserMessageId = String(message?.clientUserMessageId ?? "").trim();
    const resolvedClientUserMessageId = directClientUserMessageId
      || (originRequestId ? `mcp:${originRequestId}` : "");
    const turnUserSlot = role === "user"
      ? liveTurnUserSlot({ ...message, clientUserMessageId: resolvedClientUserMessageId }, index, {
          prompt,
          clientUserMessageId,
        })
      : "";
    const visibleAttachments = Array.isArray(message.attachments) && message.attachments.length
      ? message.attachments
      : turnUserSlot === "root" ? attachments : [];
    if (!text && (role !== "user" || !visibleAttachments.length)) continue;
    const author = String(message?.author ?? "").trim()
      || (role === "agent" ? "Субагент (модель неизвестна)" : turnUserSlot === "root" ? String(promptAuthor ?? "").trim() : "")
      || "Вы";
    const candidate = {
      id: `${provider}:${threadId}:${turnId}:${message.itemId || `live-${role}-${index}`}:${role}`,
      provider,
      threadId,
      turnId,
      itemId: String(message.itemId ?? `live-${role}-${index}`),
      clientUserMessageId: resolvedClientUserMessageId,
      ...(message?.sourceOccurrenceId ? { sourceOccurrenceId: String(message.sourceOccurrenceId) } : {}),
      turnUserSlot,
      role,
      author,
      text,
      ...(message.attachmentCaption === true ? { attachmentCaption: true } : {}),
      ...(message?.kind ? { kind: String(message.kind) } : {}),
      ...(message?.agentThreadId ? { agentThreadId: String(message.agentThreadId) } : {}),
      ...(message?.model ? { model: String(message.model) } : {}),
      ...(message?.origin ? { origin: { ...message.origin } } : {}),
      ...(Array.isArray(message.responseAnnotations) ? {
        responseAnnotations: message.responseAnnotations.map((item) => ({ ...item })),
        responseAnnotationRequest: String(message.responseAnnotationRequest ?? ""),
      } : {}),
      ...(role === "user" ? {
        submittedAt: message.submittedAt
          ?? (turnUserSlot === "root" ? submittedAt ?? message.time ?? time : message.time) ?? null,
        ...(turnUserSlot === "root" ? { startedAt: message.startedAt ?? startedAt ?? null } : {}),
      } : {}),
      time: role === "user" && turnUserSlot === "root"
        ? message.submittedAt ?? submittedAt ?? message.time ?? time ?? null
        : role === "user" ? message.submittedAt ?? message.time ?? null : message.time ?? time ?? null,
      attachments: visibleAttachments.map((attachment) => ({ ...attachment })),
      ...(awaitingApplication ? {
        deliveryState: "awaiting-application",
        delivery: "Ждёт применения",
      } : {}),
    };
    const clientKey = clientIdentityKey(candidate);
    const itemKey = identityKey(candidate);
    const sameTurnUsers = values.filter((existing) => (
      existing?.role === role
      && String(existing?.provider ?? "") === provider
      && String(existing?.threadId ?? "") === threadId
      && String(existing?.turnId ?? "") === turnId
    ));
    const duplicateIndex = values.findIndex((existing) => (
      (clientKey && clientIdentityKey(existing) === clientKey)
      || (itemKey && identityKey(existing) === itemKey)
    ));
    if (awaitingApplication && duplicateIndex >= 0) continue;
    const sourceAlias = exactLiveUserOccurrenceAlias(candidate, sameTurnUsers);
    if (sourceAlias && !clientKey) {
      // The provider item ID can also belong to a different occurrence.
      const staleRow = sameTurnUsers.find(message => message.sourceOccurrenceId === candidate.sourceOccurrenceId
        && !submissionIdentityKeys(message).length);
      if (staleRow) values.splice(values.indexOf(staleRow), 1);
      continue;
    }
    const resolvingSourceAlias = sourceAlias && duplicateIndex < 0;
    let fallbackDuplicateIndex = resolvingSourceAlias ? values.indexOf(sourceAlias) : duplicateIndex;
    if (fallbackDuplicateIndex < 0 && role === "user" && turnUserSlot === "root") {
      if (text && !candidate.origin && sameTurnUsers.length > 0) {
        fallbackDuplicateIndex = values.indexOf(sameTurnUsers[0]);
      } else if (!hasLiveItems && originRequestId && resolvedClientUserMessageId === "mcp:" + originRequestId) {
        // Only a canonical root with an explicit slot can identify an unaliased provider item.
        const roots = sameTurnUsers.filter((existing) => existing.projectionAuthority === "canonical"
          && existing.turnUserSlot === "root" && !existing.turnUserSlotInferred);
        const root = roots[0];
        if (roots.length === 1 && String(root.itemId ?? "").trim()
          && submissionIdentityKeys(root).every((key) => key === "submission:" + resolvedClientUserMessageId)
          && (!root.origin || String(root.origin.requestId ?? "").trim() === originRequestId)) {
          fallbackDuplicateIndex = values.indexOf(root);
        }
      }
    }
    if (fallbackDuplicateIndex < 0) {
      values.push(candidate);
      continue;
    }
    const existing = values[fallbackDuplicateIndex];
    values[fallbackDuplicateIndex] = {
      ...existing,
      ...candidate,
      id: resolvingSourceAlias ? candidate.id : existing.id ?? candidate.id,
      itemId: resolvingSourceAlias ? candidate.itemId : existing.itemId || candidate.itemId,
      ...(duplicateIndex >= 0 && existing.turnUserSlot === "root" ? { turnUserSlot: "root" } : {}),
      clientUserMessageId: existing.clientUserMessageId || candidate.clientUserMessageId,
      author: candidate.author === "Вы" && String(existing.author ?? "").trim()
        ? existing.author
        : candidate.author,
      time: candidate.time ?? existing.time ?? null,
      ...(role === "user" && turnUserSlot === "steer" && existing.submittedAt ? {
        submittedAt: existing.submittedAt,
        time: existing.submittedAt,
      } : {}),
      attachments: candidate.attachments.length
        ? candidate.attachments
        : existing.attachments ?? [],
    };
    if (sourceAlias && existing !== sourceAlias && sameTurnUsers.includes(existing)
      && (!existing.sourceOccurrenceId || existing.sourceOccurrenceId === candidate.sourceOccurrenceId)) {
      values.splice(values.indexOf(sourceAlias), 1);
    }
  }
  return values;
}

function deferredClientMessageId(entry) {
  return String(
    entry?.clientUserMessageId
      ?? entry?.clientMessageId
      ?? entry?.requestId
      ?? "",
  ).trim();
}

function receiptLeavesDeferredQueue(receipt) {
  return receipt?.cancelled === true
    || receipt?.accepted === true
    || receipt?.steered === true
    || receipt?.dispatching === true;
}

function latestMaintenanceMessages(messages, limit = 1) {
  const maximum = Math.max(0, Math.trunc(Number(limit) || 0));
  if (!maximum) return [];
  return withoutSupersededCompactionFailures(messages)
    .map((message, index) => ({ message, index, time: Date.parse(message?.time ?? "") }))
    .sort((left, right) => {
      const leftTime = Number.isFinite(left.time) ? left.time : Number.NEGATIVE_INFINITY;
      const rightTime = Number.isFinite(right.time) ? right.time : Number.NEGATIVE_INFINITY;
      return leftTime - rightTime || left.index - right.index;
    })
    .slice(-maximum)
    .map(({ message }) => message);
}

function receiptUsesDeferredQueue(receipt) {
  return receipt?.deferred === true
    && receipt?.accepted !== true
    && receipt?.dispatching !== true;
}

function receiptDeliveryState(receipt) {
  if (receipt?.failed === true || receipt?.rejected === true || receipt?.commandState === "failed") return "failed";
  if (receipt?.cancelled === true || receipt?.commandState === "cancelled") return "cancelled";
  if (receipt?.completed === true || receipt?.commandState === "completed") return "completed";
  if (receipt?.unknown === true || receipt?.commandState === "unknown") return "unconfirmed";
  if (["retrying", "switching-http", "authorizing"].includes(receipt?.providerConnection?.state)) return "retrying";
  if (receipt?.providerConnection?.state === "lost") return "connection-lost";
  if (receipt?.dispatching === true) return "sending";
  if (receipt?.deferred === true && receipt?.queued === true) return "queued";
  if ((receipt?.started === true && receipt?.providerAccepted !== false)
    || receiptHasAuthoritativeProviderAcceptance(receipt)) return "running";
  if (receipt?.accepted === true || receipt?.steered === true) return "accepted";
  if (receipt?.deferred === true) return "deferred";
  return null;
}

const commandCapacityCode = "MESSAGE_COMMAND_CAPACITY_EXHAUSTED";
const commandCapacityMessage = () => window.AgentHubInterfaceLanguage?.text("error.commandCapacity")
  ?? "Очередь сообщений Agent Hub заполнена. Сообщение не принято.";

function messageReceiptProjection(receipt, { deliveryState = receiptDeliveryState(receipt) } = {}) {
  const submittedAt = receipt?.submittedAt ?? receipt?.createdAt ?? null;
  const startedAt = receipt?.startedAt ?? receipt?.deliveredAt ?? null;
  const completedAt = receipt?.completedAt ?? null;
  const projectionState = ["failed", "completed", "cancelled"].includes(deliveryState)
    ? deliveryState : deliveryState === "unconfirmed" ? "unknown"
      : ["queued", "deferred"].includes(deliveryState) ? "queued"
        : ["running", "retrying", "connection-lost"].includes(deliveryState) ? "active" : "optimistic";
  const labels = {
    accepted: "Сохранено в Hub", sending: "Запускается", queued: "В очереди", deferred: "Ожидает решения",
    running: "Ход выполняется", retrying: "Связь с провайдером потеряна; провайдер повторяет запрос",
    "connection-lost": "Связь с провайдером потеряна; исход уточняется",
    failed: `Ошибка ${receipt?.provider === "codex" ? "Codex" : receipt?.provider === "claude" ? "Claude" : "провайдера"}. Проверь соединение и подробности ответа; повторная отправка — через поле ввода`,
    completed: "Ход завершён", cancelled: "Ход остановлен", unconfirmed: "Исход неизвестен",
  };
  if (deliveryState === "failed" && receipt?.providerAccepted !== true
    && (receipt?.errorCode ?? receipt?.code) === commandCapacityCode) {
    labels.failed = commandCapacityMessage();
  }
  if (["queued", "deferred"].includes(deliveryState)
    && String(receipt?.reason ?? receipt?.conflictKind ?? "").trim() === "runtime-restart") {
    labels[deliveryState] = "В очереди · Ожидает перезапуска Hub";
  }
  const phaseStart = ["retrying", "connection-lost"].includes(deliveryState)
    ? receipt?.providerConnection?.sinceAt : startedAt ?? submittedAt;
  const from = Date.parse(phaseStart ?? "");
  const to = Date.parse(completedAt ?? "") || Date.now();
  const duration = Number.isFinite(from) && to >= from ? ` · ${Math.floor((to - from) / 1000)} с` : "";
  return {
    accepted: Boolean(receipt?.accepted || receipt?.deferred),
    deliveryState,
    ownsDeferredQueue: receiptUsesDeferredQueue(receipt),
    projectionState,
    delivery: (labels[deliveryState] ?? "Исход неизвестен") + duration,
    failed: deliveryState === "failed",
    terminalRevision: receipt?.terminalRevision ?? null,
    completedAt,
    ...(submittedAt ? { submittedAt } : {}),
    ...(startedAt ? { startedAt } : {}),
  };
}

function receiptHasAuthoritativeProviderAcceptance(receipt) {
  const turnId = String(receipt?.turnId ?? "").trim();
  if (!turnId) return false;
  if (receipt?.providerAccepted === false) return false;
  if (receipt?.providerAccepted === true || receipt?.steered === true) return true;
  return Boolean(
    receipt?.accepted === true
    && receipt?.deferred !== true
    && receipt?.queued !== true
    && receipt?.dispatching !== true
    && receipt?.steerPending !== true
    && String(receipt?.runId ?? "").trim(),
  );
}

function clientProjectionIntent(value) {
  const intent = String(value ?? "").trim().toLowerCase();
  return ["conversation", "queue"].includes(intent) ? intent : "";
}

function queueHistoryReceiptProjection(receipt) {
  const base = messageReceiptProjection(receipt);
  const providerAccepted = receiptHasAuthoritativeProviderAcceptance(receipt);
  const projectionIntent = clientProjectionIntent(receipt?.clientProjectionIntent);
  const terminal = receipt?.cancelled === true
    || receipt?.rejected === true
    || receipt?.failed === true
    || receipt?.completed === true;
  const conflictKind = String(receipt?.reason ?? receipt?.conflictKind ?? "").trim();
  const waitingConflict = Boolean(conflictKind && conflictKind !== "message-intake"
    && (receipt?.queued === true || receipt?.deferred === true));
  const requiresQueue = waitingConflict || receipt?.unknown === true
    || receipt?.attentionRequired === true
    || receipt?.paused === true
    || Boolean(String(receipt?.waitReason ?? "").trim());
  const immediateIntake = !providerAccepted
    && !terminal
    && !requiresQueue
    && receipt?.accepted !== false
    && (
      projectionIntent === "conversation"
      || (
        !projectionIntent
        && receipt?.accepted === true
        && String(receipt?.reason ?? receipt?.conflictKind ?? "").trim() === "message-intake"
      )
    );
  const ownsQueue = !providerAccepted
    && !immediateIntake
    && !terminal
    && (
      requiresQueue
      || projectionIntent === "queue"
      || receipt?.pending === true
      || receipt?.deferred === true
      || receipt?.queued === true
      || receipt?.dispatching === true
      || receipt?.steerPending === true
      || receipt?.unknown === true
    );
  const deliveryState = terminal || receipt?.unknown === true || receipt?.providerConnection
    ? base.deliveryState
    : providerAccepted
    ? "running"
    : immediateIntake
      ? "accepted"
      : ownsQueue
        ? receipt?.dispatching === true ? "sending"
          : receipt?.steerPending === true ? "steering"
            : receipt?.queued === true ? "queued" : "deferred"
        : base.deliveryState;
  return {
    ...messageReceiptProjection(receipt, { deliveryState }),
    clientProjectionIntent: projectionIntent || null,
    providerAccepted,
    ownsDeferredQueue: ownsQueue,
    ownsOptimisticConversation: immediateIntake,
    deliveryState,
    projectionState: terminal || receipt?.unknown === true ? base.projectionState : ownsQueue
      ? "queued"
      : providerAccepted ? "active" : immediateIntake ? "optimistic" : "unknown",
  };
}

function deferredInputReceipt(deferredInput, messageReceipts) {
  const clientUserMessageId = deferredClientMessageId(deferredInput);
  if (!clientUserMessageId) return null;
  return (Array.isArray(messageReceipts) ? messageReceipts : []).find((receipt) => (
    deferredClientMessageId(receipt) === clientUserMessageId
    && ["provider", "threadId", "streamId"].every((key) => (
      !String(deferredInput?.[key] ?? "").trim()
      || !String(receipt?.[key] ?? "").trim()
      || String(deferredInput[key]).trim() === String(receipt[key]).trim()
    ))
  )) ?? null;
}

function deferredInputUsesQueue(deferredInput, messageReceipts = []) {
  const state = String(deferredInput?.state ?? "").trim();
  if (state === "dispatching" || state === "steering") return false;
  const receipt = deferredInputReceipt(deferredInput, messageReceipts);
  if (receipt) return receiptUsesDeferredQueue(receipt);
  return String(deferredInput?.conflictKind ?? "").trim() !== "message-intake";
}

function deferredInputDeliveryState(deferredInput, messageReceipts = []) {
  const state = String(deferredInput?.state ?? "").trim();
  if (state === "dispatching" || state === "steering") return "sending";
  const receipt = deferredInputReceipt(deferredInput, messageReceipts);
  if (receipt) return receiptDeliveryState(receipt);
  if (state === "queued") return "queued";
  if (!deferredInputUsesQueue(deferredInput, messageReceipts)) return null;
  return state === "queued" ? "queued" : "deferred";
}

function queuedCommandRequiresAttention(deferredInput) {
  const state = String(deferredInput?.state ?? "").trim();
  return state === "attention-required"
    || deferredInput?.attentionRequired === true
    || (state === "pending" && Boolean(deferredInput?.lastError));
}

function queuedCommandUsesQueue(deferredInput, messageReceipts = []) {
  const state = String(deferredInput?.state ?? "").trim();
  if (queuedCommandRequiresAttention(deferredInput) || state === "unknown"
    || (state === "paused" && deferredInput?.manualPaused !== false)) return true;
  const receipt = deferredInputReceipt(deferredInput, messageReceipts);
  const receiptProjection = receipt ? queueHistoryReceiptProjection(receipt) : null;
  if (receiptProjection?.providerAccepted
    || ["completed", "failed", "cancelled"].includes(receiptProjection?.projectionState)) return false;
  if (state === "paused") return true;
  if (String(deferredInput?.waitReason ?? "").trim()) return true;
  const conflictKind = String(deferredInput?.conflictKind ?? "").trim();
  if (conflictKind && conflictKind !== "message-intake"
    && ["pending", "queued", "dispatching", "steering"].includes(state)) return true;
  if (receiptProjection) return receiptProjection.ownsDeferredQueue;
  const projectionIntent = clientProjectionIntent(deferredInput?.clientProjectionIntent);
  if (projectionIntent === "conversation") return false;
  if (projectionIntent === "queue") return true;
  if (String(deferredInput?.conflictKind ?? "").trim() === "message-intake") return false;
  return [
    "pending",
    "queued",
    "dispatching",
    "steering",
    "paused",
    "attention-required",
    "unknown",
  ].includes(state);
}

function queuedCommandDeliveryState(deferredInput, messageReceipts = []) {
  if (!queuedCommandUsesQueue(deferredInput, messageReceipts)) return null;
  if (queuedCommandRequiresAttention(deferredInput)) return "deferred";
  const state = String(deferredInput?.state ?? "").trim();
  if (state === "dispatching") return "sending";
  if (state === "steering") return "steering";
  const receipt = deferredInputReceipt(deferredInput, messageReceipts);
  const projection = queueHistoryReceiptProjection(receipt);
  if (state === "queued" && projection.ownsOptimisticConversation) return "queued";
  return projection.deliveryState ?? (state === "queued" ? "queued" : "deferred");
}

function queuedCommandClientUserMessageIds(deferredInputs, messageReceipts = []) {
  return (Array.isArray(deferredInputs) ? deferredInputs : [])
    .filter((item) => queuedCommandUsesQueue(item, messageReceipts))
    .map(deferredClientMessageId)
    .filter(Boolean);
}

function deferredInputConversationProjection(deferredInput, messageReceipts = []) {
  const clientUserMessageId = deferredClientMessageId(deferredInput);
  if (!clientUserMessageId || queuedCommandUsesQueue(deferredInput, messageReceipts)) return null;
  const receipt = deferredInputReceipt(deferredInput, messageReceipts);
  if (receipt && !queueHistoryReceiptProjection(receipt).ownsOptimisticConversation) return null;
  const projectionIntent = clientProjectionIntent(deferredInput?.clientProjectionIntent);
  if (projectionIntent !== "conversation"
    && String(deferredInput?.conflictKind ?? "").trim() !== "message-intake") return null;
  return {
    clientUserMessageId,
    submissionId: clientUserMessageId,
    projectionState: "optimistic",
    providerAccepted: false,
    deliveryState: "accepted",
    clientProjectionIntent: projectionIntent || null,
    submittedAt: deferredInput?.createdAt ?? null,
  };
}

function optimisticSubmissionUsesQueue({ followUpMode = "", deferWhileRunning = false } = {},
  { knownIdle = false, knownBusy = false } = {}) {
  return knownBusy || deferWhileRunning === true || (!knownIdle && String(followUpMode ?? "").trim() === "steer");
}

function messageAwaitsProviderAcceptance(message) {
  if (message?.role !== "user" || message?.providerAccepted === true) return false;
  const projectionState = String(message?.projectionState ?? "").trim();
  if (["active", "completed", "failed", "cancelled"].includes(projectionState)) return false;
  if (projectionState === "optimistic") return false;
  if (["queued", "unknown"].includes(projectionState)) return true;
  return [
    "preparing",
    "sending",
    "steering",
    "queued",
    "deferred",
    "unconfirmed",
    "rejected",
  ].includes(String(message?.deliveryState ?? "").trim());
}

function providerAcceptedHistoryClientUserMessageIds(messages) {
  return (Array.isArray(messages) ? messages : []).flatMap((message) => {
    if (message?.role !== "user" || !String(message?.turnId ?? "").trim()) return [];
    const clientUserMessageId = String(
      message?.clientUserMessageId ?? message?.submissionId ?? "",
    ).trim();
    return clientUserMessageId ? [clientUserMessageId] : [];
  });
}

function deferredQueueClientUserMessageIds(deferredInputs, messageReceipts = []) {
  return (Array.isArray(deferredInputs) ? deferredInputs : [])
    .filter((item) => deferredInputUsesQueue(item, messageReceipts))
    .map(deferredClientMessageId)
    .filter(Boolean);
}

function mergeDeferredQueueEntries(serverEntries, clientEntries) {
  const values = [];
  const positions = new Map();
  const appendServer = (entry, index) => {
    const clientUserMessageId = deferredClientMessageId(entry);
    const key = clientUserMessageId
      ? `client:${clientUserMessageId}`
      : `server:${String(entry?.id ?? index)}`;
    const position = positions.get(key);
    const normalized = {
      ...entry,
      ...(clientUserMessageId ? { clientUserMessageId } : {}),
      optimistic: false,
    };
    if (!Number.isInteger(position)) {
      positions.set(key, values.length);
      values.push(normalized);
      return;
    }
    values[position] = { ...values[position], ...normalized };
  };
  (Array.isArray(serverEntries) ? serverEntries : []).forEach(appendServer);

  for (const [index, entry] of (Array.isArray(clientEntries) ? clientEntries : []).entries()) {
    const clientUserMessageId = deferredClientMessageId(entry);
    const key = clientUserMessageId
      ? `client:${clientUserMessageId}`
      : `client-local:${String(entry?.id ?? index)}`;
    const position = positions.get(key);
    if (!Number.isInteger(position)) {
      positions.set(key, values.length);
      values.push({
        ...entry,
        ...(clientUserMessageId ? { clientUserMessageId } : {}),
      });
      continue;
    }
    const server = values[position];
    const clientText = String(entry?.text ?? "").trim();
    const serverText = String(server?.text ?? "").trim();
    values[position] = {
      ...entry,
      ...server,
      clientUserMessageId,
      text: serverText ? server.text : (clientText ? entry.text : server.text),
      annotations: Array.isArray(server.annotations) && server.annotations.length
        ? server.annotations
        : entry.annotations ?? [],
      attachments: Array.isArray(server.attachments) && server.attachments.length
        ? server.attachments
        : entry.attachments ?? [],
      createdAt: server.createdAt ?? entry.createdAt ?? null,
      optimistic: false,
    };
  }
  return values;
}

function chronologicalMessages(messages, completionBoundaries = []) {
  const observedCompletions = new Map(completionBoundaries.flatMap((boundary) => (
    boundary.turnIds.map((turnId, index) => [chronologyTurnIdentity({ ...boundary, turnId }), { time: boundary.time, index }])
  )));
  const decorated = (Array.isArray(messages) ? messages : [])
    .map((message, index) => ({
      message,
      index,
      time: Date.parse(message?.time ?? ""),
      historyOrder: message?.historyOrder == null
        ? Number.NaN
        : Number(message.historyOrder),
    }));
  const turnTimes = new Map();
  const providerStarts = new Map();
  const providerCompletions = new Map();
  const historyTurnOrders = new Map();
  for (const item of decorated) {
    const turnIdentity = chronologyTurnIdentity(item.message);
    if (!turnIdentity) continue;
    const message = item.message;
    if (message?.provider && message.threadId) {
      if (message.role === "user" && message.turnUserSlot === "root" && message.providerAccepted !== false) {
        const startedAt = Date.parse(message.startedAt ?? "");
        if (Number.isFinite(startedAt)) {
          const prior = providerStarts.get(turnIdentity);
          providerStarts.set(turnIdentity, prior === undefined || prior === startedAt ? startedAt : null);
        }
      }
      if (message.role === "agent" && message.kind !== "subagent") {
        const completedAt = Date.parse(message.turnCompletedAt ?? "");
        if (Number.isFinite(completedAt)) providerCompletions.set(turnIdentity, completedAt);
      }
    }
    if (Number.isFinite(item.time)) {
      const previous = turnTimes.get(turnIdentity);
      turnTimes.set(turnIdentity, previous == null ? item.time : Math.min(previous, item.time));
    }
    if (Number.isFinite(item.historyOrder)) {
      const previous = historyTurnOrders.get(turnIdentity);
      historyTurnOrders.set(
        turnIdentity,
        previous == null ? item.historyOrder : Math.min(previous, item.historyOrder),
      );
    }
  }
  const orderedHistoryTurns = [...historyTurnOrders]
    .map(([identity, order]) => ({ identity, order, time: turnTimes.get(identity) }))
    .sort((left, right) => (
      left.order - right.order || compareChronologyIdentity(left.identity, right.identity)
    ));
  const anchors = orderedHistoryTurns.filter((turn) => Number.isFinite(turn.time));
  for (const turn of orderedHistoryTurns) {
    if (Number.isFinite(turn.time)) continue;
    const previous = anchors.findLast((anchor) => anchor.order < turn.order);
    const next = anchors.find((anchor) => anchor.order > turn.order);
    if (previous && next) {
      const span = next.order - previous.order;
      turn.time = previous.time
        + ((next.time - previous.time) * (turn.order - previous.order)) / span;
    } else if (previous) {
      turn.time = previous.time + Math.max(1, turn.order - previous.order);
    } else if (next) {
      turn.time = next.time - Math.max(1, next.order - turn.order);
    } else {
      turn.time = turn.order;
    }
    turnTimes.set(turn.identity, turn.time);
  }
  for (const item of decorated) {
    const identity = chronologyTurnIdentity(item.message);
    if (!Number.isFinite(item.time)) {
      item.time = turnTimes.get(identity) ?? Number.POSITIVE_INFINITY;
    }
    // Intake time is immutable. For ordering across turns, a queued message
    // belongs no earlier than the observed start of its exact provider turn.
    const startedAt = providerStarts.get(identity);
    const completedAt = providerCompletions.get(identity);
    const observed = observedCompletions.get(identity);
    const hasCompletionEvidence = observed && observed.time === completedAt;
    const predecessorBoundary = hasCompletionEvidence && observed.index > 0 ? observed.time : Number.NEGATIVE_INFINITY;
    item.orderTime = Math.max(item.time, startedAt ?? Number.NEGATIVE_INFINITY, predecessorBoundary);
    item.boundaryOrder = Number(startedAt === item.orderTime) - Number(completedAt === item.orderTime);
    if (hasCompletionEvidence && completedAt === item.orderTime) item.observedCompletionOrder = observed.index;
  }
  const ordered = decorated
    .sort((left, right) => {
      const leftTurnIdentity = chronologyTurnIdentity(left.message);
      const rightTurnIdentity = chronologyTurnIdentity(right.message);
      const leftTurnOrder = historyTurnOrders.get(leftTurnIdentity);
      const rightTurnOrder = historyTurnOrders.get(rightTurnIdentity);
      if (Number.isFinite(leftTurnOrder) && Number.isFinite(rightTurnOrder)
        && leftTurnOrder !== rightTurnOrder) {
        return leftTurnOrder - rightTurnOrder;
      }
      const sameTurn = leftTurnIdentity && leftTurnIdentity === rightTurnIdentity;
      if (sameTurn) {
        const leftIndex = left.message.interruptedTranscriptIndex;
        const rightIndex = right.message.interruptedTranscriptIndex;
        if (Number.isSafeInteger(leftIndex) && Number.isSafeInteger(rightIndex) && leftIndex !== rightIndex) {
          return leftIndex - rightIndex;
        }
        const placement = (message) => (
          message?.kind === "maintenance" ? 3
            : message?.role === "user" ? 0
              : message?.kind === "subagent" ? 1
                : 2
        );
        const placementDifference = placement(left.message) - placement(right.message);
        if (placementDifference) return placementDifference;
      }
      const leftTime = sameTurn ? left.time : left.orderTime;
      const rightTime = sameTurn ? right.time : right.orderTime;
      if (leftTime !== rightTime) return leftTime - rightTime;
      if (!sameTurn && left.message?.provider && left.message.threadId
        && left.message.provider === right.message?.provider
        && left.message.threadId === right.message.threadId) {
        // Keep the exact observed terminal order while either page position is missing.
        if (Number.isFinite(left.observedCompletionOrder) && Number.isFinite(right.observedCompletionOrder)) {
          return left.observedCompletionOrder - right.observedCompletionOrder;
        }
        const boundaryDifference = left.boundaryOrder - right.boundaryOrder;
        if (boundaryDifference) return boundaryDifference;
      }
      const identityOrder = compareChronologyIdentity(
        chronologyEntityIdentity(left.message),
        chronologyEntityIdentity(right.message),
      );
      if (identityOrder) return identityOrder;
      return left.index - right.index;
    })
    .map(({ message }) => message);
  for (const event of ordered.filter((message) => (
    message?.kind === "maintenance"
    && message?.placement === "after-source-turn"
    && String(message?.sourceThreadId ?? "").trim()
  ))) {
    const currentIndex = ordered.indexOf(event);
    ordered.splice(currentIndex, 1);
    const sourceThreadId = String(event.sourceThreadId).trim();
    let anchorIndex = ordered.findLastIndex((message) => (
      String(message?.threadId ?? "").trim() === sourceThreadId
    ));
    if (anchorIndex < 0) {
      ordered.splice(currentIndex, 0, event);
      continue;
    }
    while (
      ordered[anchorIndex + 1]?.kind === "maintenance"
      && ordered[anchorIndex + 1]?.placement === "after-source-turn"
      && String(ordered[anchorIndex + 1]?.sourceThreadId ?? "").trim() === sourceThreadId
    ) anchorIndex += 1;
    ordered.splice(anchorIndex + 1, 0, event);
  }
  return ordered;
}

function historicalAgentResponseVisible(turn) {
  return turn?.completed === true || turn?.active !== true;
}

function historicalMessagesForDisplay(item) {
  const messages = Array.isArray(item?.messages) ? item.messages : [];
  const phaseGroups = Array.isArray(item.activityGroups) ? item.activityGroups : [];
  const answer = String(item.answer ?? "");
  const answerBody = answer.trim();
  let answerRepeatsCommentary = false;
  const parentAgents = messages.filter((message) => {
    if (message?.role !== "agent" || message.kind === "subagent") return false;
    if (phaseGroups.some(group => group.phase && group.phase === message.phase && group.sourceItemId === message.itemId)) {
      return false;
    }
    if (item.provider !== "codex" || message.phase || !message.itemId || message.attachments?.length) return true;
    // Older managed history copied the selected commentary into a phase-less
    // answer. Only a group for the exact same item can account for that copy.
    const body = String(message.text ?? "").trim();
    const repeatsCommentary = body && phaseGroups.some(group => (
      group.phase === "commentary" && group.sourceItemId === message.itemId
      && String(group.responseAnnotationPresentation?.text ?? group.reasoning ?? "").trim() === body
    ));
    if (repeatsCommentary && body === answerBody) answerRepeatsCommentary = true;
    return !repeatsCommentary;
  });
  const visibleAgent = historicalAgentResponseVisible(item)
    ? parentAgents.findLast((message) => ["final", "final_answer", "finalAnswer"].includes(message.phase))
      ?? parentAgents.at(-1)
    : null;
  const retainedTranscript = item.localExecutionInterrupted === true || item.terminalProjectionPending === true;
  const visible = messages.filter((message) => (
    message?.role === "user"
    || message?.kind === "subagent"
    || (retainedTranscript ? ["agent", "system"].includes(message?.role) : message === visibleAgent)
  ));
  if (!visible.some((message) => message?.role === "user") && String(item?.prompt ?? "").trim()) {
    visible.unshift({
      itemId: `${item.id}:prompt`,
      role: "user",
      author: item.promptAuthor,
      ...(item.promptOrigin ? {
        kind: "interstream",
        origin: item.promptOrigin,
        ...(item.promptOrigin.requestId ? { clientUserMessageId: "mcp:" + item.promptOrigin.requestId } : {}),
      } : {}),
      text: item.prompt,
      responseAnnotations: item.promptAnnotations,
      responseAnnotationRequest: item.promptRequest,
    });
  }
  const fallbackAnswer = retainedTranscript || answerRepeatsCommentary ? "" : answer;
  const hasAgent = retainedTranscript
    ? visible.some(message => message.role === "agent" && message.kind !== "subagent")
    : Boolean(visibleAgent);
  if (!hasAgent && historicalAgentResponseVisible(item) && (fallbackAnswer.trim()
      || (item.completed === true && item.status === "failed")
    || item.activityCount > 0
    || phaseGroups.some(group => group.activityCount > 0
      || (["commentary", "partial_answer"].includes(group.phase) && group.reasoning)))) {
    visible.push({
      itemId: `${item.id}:answer`,
      role: "agent",
      text: fallbackAnswer,
      traceOnly: !fallbackAnswer.trim(),
      ...(fallbackAnswer.trim() && item.transportOriginalAnswerSha256
        ? { transportOriginalTextSha256: item.transportOriginalAnswerSha256 } : {}),
    });
  }
  let userIndex = 0;
  return visible.map((message) => {
    if (message?.role !== "user") return message;
    const explicitSlot = String(message?.turnUserSlot ?? "").trim();
    const turnUserSlot = explicitSlot || (userIndex === 0 ? "root" : "steer");
    userIndex += 1;
    return {
      ...message,
      turnUserSlot,
      ...(!explicitSlot && turnUserSlot === "root" ? { turnUserSlotInferred: true } : {}),
    };
  });
}

function activeStageLabel(stage) {
  const value = String(stage ?? "").trim();
  if (!value) return "Ход выполняется";
  if (/^ход выполняется(?:\s|[·:—-]|$)/iu.test(value)) return value;
  return `Ход выполняется · ${value}`;
}

function reusableAttachmentPaths(previousPaths, attachmentCount, { remote = false } = {}) {
  if (remote) return [];
  const paths = Array.isArray(previousPaths) ? previousPaths : [];
  return paths.length === Math.max(0, Number(attachmentCount) || 0)
    ? paths.slice()
    : [];
}

function conversationTaskId({ provider, threadId, streamId = "" } = {}, tasks = []) {
  const explicitStreamId = String(streamId ?? "").trim();
  const matches = explicitStreamId ? [] : (Array.isArray(tasks) ? tasks : []).filter((task) => (
    String(task?.provider ?? "") === String(provider ?? "")
    && String(task?.threadId ?? "") === String(threadId ?? "")
    && String(task?.streamId ?? "").trim()
  ));
  const inferredStreamId = matches.length === 1
    ? String(matches[0].streamId ?? "").trim()
    : "";
  const stableStreamId = explicitStreamId || inferredStreamId;
  return stableStreamId || `${String(provider ?? "")}:${String(threadId ?? "")}`;
}

function markConnectionFailure(error) {
  const failure = error && typeof error === "object" && typeof error.message === "string"
    ? error
    : new Error(String(error ?? "Ошибка соединения"));
  Object.defineProperty(failure, "agentHubConnectionFailure", {
    configurable: true,
    enumerable: false,
    value: true,
  });
  return failure;
}

function isConnectionFailure(error) {
  return error?.agentHubConnectionFailure === true;
}

async function retryConnectionFailure(operation, {
  delaysMs = [],
  wait = (delayMs) => new Promise((resolve) => globalThis.setTimeout(resolve, delayMs)),
  shouldRetry = isConnectionFailure,
} = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      const delayMs = delaysMs[attempt];
      if (!shouldRetry(error) || delayMs == null) throw error;
      await wait(Math.max(0, Number(delayMs) || 0));
    }
  }
}

function httpControlError(status, payload = {}) {
  const responseStatus = Number(status) || 0;
  const payloadError = String(payload?.error ?? "").trim();
  const error = new Error(payloadError || `Agent Hub: HTTP ${responseStatus}`);
  Object.defineProperty(error, "statusCode", { value: responseStatus });
  if (payload?.errorCode === commandCapacityCode) error.code = commandCapacityCode;
  if ([502, 503, 504].includes(responseStatus) && !payloadError) {
    error.code = "AGENT_HUB_HTTP_GATEWAY";
    return markConnectionFailure(error);
  }
  return markCommandRejected(error);
}

async function settleOptionalRead(operation) {
  try {
    return { status: "fulfilled", value: await operation() };
  } catch (reason) {
    return { status: "rejected", reason };
  }
}

function markCommandRejected(error) {
  const failure = error && typeof error === "object" && typeof error.message === "string"
    ? error
    : new Error(String(error ?? "Команда Agent Hub отклонена"));
  Object.defineProperty(failure, "agentHubCommandRejected", {
    configurable: true,
    enumerable: false,
    value: true,
  });
  return failure;
}

function messageSendDefinitelyRejected(error) {
  return error?.agentHubCommandRejected === true
    || /^(?:Введите сообщение|Сообщение слишком длинное|Сначала выберите|Неизвестный режим|Идентификатор сообщения)/iu
      .test(String(error?.message ?? error ?? "").trim());
}

function looksLikeConnectionFailure(error) {
  // Browser Blob/IndexedDB errors can also be named TimeoutError/AbortError.
  // They occur before network begin and must not claim the Hub is disconnected.
  if (error?.attachmentStorageCode) return false;
  const code = String(error?.code ?? "").trim().toUpperCase();
  const name = String(error?.name ?? "").trim();
  const message = String(error?.message ?? error ?? "").trim();
  return ["ECONNREFUSED", "ECONNRESET", "ENOENT", "EPIPE", "AGENT_HUB_CONTROL_TIMEOUT"].includes(code)
    || ["AbortError", "TimeoutError"].includes(name)
    || /\b(?:ECONNREFUSED|ECONNRESET|ENOENT|EPIPE)\b[\s\S]*agent-hub-desktop-/iu.test(message)
    || /Agent Hub (?:в VS Code )?не ответил вовремя/iu.test(message)
    || /Desktop control request timed out/iu.test(message)
    || /Desktop control connection closed without a response/iu.test(message);
}

function attachmentOnlyText(attachments) {
  const values = Array.isArray(attachments) ? attachments : [];
  if (!values.length) return "Вложение";
  const taskCount = values.filter((attachment) => attachment?.kind === "task").length;
  if (taskCount === values.length) return "";
  const imageCount = values.filter((attachment) => (
    String(attachment?.type ?? "").toLowerCase().startsWith("image/")
  )).length;
  if (imageCount === values.length) return values.length === 1 ? "Изображение" : "Изображения";
  return values.length === 1 ? "Вложение" : "Вложения";
}

async function stopTaskControls({ cancel, pause, queued = [] }) {
  const result = await cancel();
  const pauses = await Promise.allSettled((Array.isArray(queued) ? queued : []).map((item) => pause(item)));
  return {
    result,
    paused: pauses.filter((item) => item.status === "fulfilled").length,
    pauseFailures: pauses.filter((item) => item.status === "rejected").length,
  };
}

function hubErrorMessage(error) {
  const ui = window.AgentHubInterfaceLanguage;
  const t = (key, fallback) => ui?.text(key) ?? fallback;
  const message = String(error?.message ?? error ?? "").trim();
  if (error?.code === commandCapacityCode) return commandCapacityMessage();
  if (String(error?.code ?? "").trim().toUpperCase() === "AGENT_HUB_CONTROL_TIMEOUT") {
    return t("error.controlTimeout", "Agent Hub не подтвердил приём вовремя. Статус сообщения уточняется.");
  }
  if (looksLikeConnectionFailure(error)) return t("connection.offline", "Нет связи с Agent Hub.");
  const translations = new Map([
    ["remote attachment not found", t("error.remoteAttachmentMissing", "Вложение недоступно. Повторите отправку.")],
    ["remote attachment is incomplete", t("error.remoteAttachmentIncomplete", "Вложение загрузилось не полностью. Повторите отправку.")],
    ["remote attachment quota exceeded", t("error.remoteAttachmentQuota", "Хранилище вложений временно заполнено. Повторите позже.")],
    ["проверь выделенный текст и комментарий в диалоге", t("chat.approval.invalidComments", message)],
    ["выбранный вариант не соответствует ответу", t("chat.approval.invalidChoice", message)],
    ["ответ вместе с вопросами превышает общий лимит сообщения", t("chat.approval.answerTooLong", message)],
    ["вопрос не найден", t("chat.approval.questionMissing", message)],
    ["доставка ответа ещё не готова", t("chat.approval.deliveryNotReady", message)],
    ["не удалось определить поток для ответа", t("chat.approval.streamUnresolved", message)],
    ["приём ответа не подтверждён. повторная отправка сохранит тот же идентификатор.", t("chat.approval.answerUnconfirmed", message)],
    ["снятие сообщения из очереди не подтверждено", t("chat.queue.removeUnconfirmed", message)],
    ["сообщение очереди относится к другому композеру", t("chat.queue.wrongComposer", message)],
    ["основной композер изменился; сообщение осталось в очереди", t("chat.queue.composerChanged", message)],
    ["не удалось подтвердить отмену переноса; черновик сохранён", t("chat.queue.cancelTransferUnconfirmed", message)],
    ["сообщение уже принято провайдером; черновик сохранён", t("chat.queue.alreadyAcceptedDraft", message)],
    ["не удалось подтвердить перенос; черновик сохранён, очередь требует проверки", t("chat.queue.transferUnconfirmed", message)],
    ["не указано сообщение очереди", t("chat.queue.missingMessage", message)],
    ["файл слишком большой для предпросмотра. можно скачать оригинал.", t("files.client.downloadLargePreview", message)],
    ["не удалось прочитать документ word.", t("files.client.wordUnreadable", message)],
    ["встроенный просмотрщик pdf недоступен. можно скачать оригинал.", t("files.client.pdfViewerUnavailable", message)],
    ["файл не является pdf.", t("files.client.notPdf", message)],
  ]);
  const known = translations.get(message.toLowerCase());
  if (known) return known;
  const requiredAnswer = /^Ответьте на вопрос "([\s\S]*)"$/u.exec(message);
  if (requiredAnswer && ui) return ui.text("chat.approval.requiredAnswer", { question: requiredAnswer[1] });
  if (!message) return t("error.unknown", "Неизвестная ошибка");
  return ui && ui.language() !== "ru" ? ui.text("error.diagnostic", { detail: message }) : message;
}

// Pure history projection shared by the complete client and unit callers.
// Ownership, state and transport remain in hub-client; ports are its existing
// canonical projection/author/attachment helpers, not another history owner.
function createHistoryMessageProjection({
  historicalMessagesForDisplay, canonicalProjectionState, conversationMessageAuthor,
  attachmentViews, focusedTurnTaskThreadId, focusedTurnAlreadyVisible,
  normalizedResponseAnnotationReferences,
}) {
  return function historyMessages(history, focusedTurn = null) {
  const messages = [];
  const userSubmittedAt = (message, turn, isRoot) => message.submittedAt ?? message.time
    ?? (isRoot ? turn.submittedAt ?? turn.startedAt : null) ?? null;
  const historyStart = Number.isSafeInteger(Number(history?.start))
    ? Number(history.start)
    : 0;
  for (const [itemIndex, item] of (history?.items ?? []).entries()) {
    const itemProvider = String(item?.provider ?? history.provider ?? "");
    const itemThreadId = String(item?.threadId ?? history.threadId ?? "");
    const visible = historicalMessagesForDisplay(item);
    const rootUserIndex = visible.findIndex((message) => message.role === "user");
    const retainedTranscript = item.localExecutionInterrupted === true || item.terminalProjectionPending === true;
    const lastAgentIndex = visible.findLastIndex((message) => (
      message?.role === "agent" && message?.kind !== "subagent"
    ));
    // Retired work can have saved reasoning before its first assistant message.
    // The existing input carries that turn data without adding a reply row.
    const traceMessageIndex = retainedTranscript && lastAgentIndex < 0 && visible.length
      ? Math.max(0, rootUserIndex) : lastAgentIndex;
    const transcriptPhases = retainedTranscript ? new Map(visible.filter(message => message.role === "agent"
      && message.phase && String(message.text ?? "").trim()).map(message => [message.itemId, message.phase])) : null;
    const activityGroups = Array.isArray(item.activityGroups) ? item.activityGroups : [];
    const projectedGroups = transcriptPhases ? activityGroups.map(group => (
      group.phase && transcriptPhases.get(group.sourceItemId) === group.phase
        ? { ...group, textInTranscript: true } : group
    )) : activityGroups;
    for (const [messageIndex, message] of visible.entries()) messages.push({
      id: `${itemProvider}:${itemThreadId}:${item.id}:${message.itemId}:${message.role}`,
      provider: itemProvider,
      threadId: itemThreadId,
      turnId: item.id,
      itemId: String(message.itemId ?? ""),
      messageKey: String(message.messageKey ?? ""),
      sourceAlias: String(message.sourceAlias ?? ""),
      semanticSlot: String(message.semanticSlot ?? ""),
      pinEligible: message.pinEligible === true,
      clientUserMessageId: String(message.clientUserMessageId ?? ""),
      ...(message.submissionId ? { submissionId: String(message.submissionId) } : {}),
      sourceOccurrenceId: String(message.sourceOccurrenceId ?? ""),
      turnUserSlot: String(message.turnUserSlot ?? ""),
      ...(message.turnUserSlotInferred ? { turnUserSlotInferred: true } : {}),
      role: message.role,
      ...(message.role === "agent" && message.phase ? { phase: message.phase } : {}),
      operationKind: String(item.operationKind ?? "user-turn"),
      ...(item.operationKindMigrationGuard
        ? { operationKindMigrationGuard: String(item.operationKindMigrationGuard) }
        : {}),
      projectionAuthority: "canonical",
      ...(retainedTranscript ? {
        interruptedTranscriptIndex: messageIndex,
        ...(message.role === "user" ? { providerAccepted: true } : {}),
        ...(messageIndex === traceMessageIndex ? { localExecutionInterrupted: item.localExecutionInterrupted === true } : {}),
      } : {}),
      projectionState: canonicalProjectionState({
        status: item.status,
        terminalRevision: item.completed === true ? Number(item.terminalRevision) || 1 : 0,
        running: item.active === true,
        operationKind: "user-turn",
      }),
      terminalRevision: item.completed === true ? Number(item.terminalRevision) || 1 : 0,
      ...(item.completed === true && item.status === "failed" && messageIndex === traceMessageIndex
        ? { terminalFailureCode: item.terminalFailureCode, terminalFailureDetail: item.terminalFailureDetail } : {}),
      ...(item.completed === true && !Number(item.terminalRevision)
        ? { terminalRevisionMigrationGuard: "legacy-terminal-revision" }
        : {}),
      ...(message.kind ? { kind: message.kind } : {}),
      ...(message.traceOnly ? { traceOnly: true } : {}),
      ...(message.origin ? { origin: message.origin } : {}),
      ...(message.agentThreadId ? { agentThreadId: message.agentThreadId } : {}),
      ...(message.model ? { model: message.model } : {}),
      author: conversationMessageAuthor(message, itemProvider),
      text: message.text,
      ...(message.attachmentCaption === true ? { attachmentCaption: true } : {}),
      ...(message.transportOriginalTextSha256
        ? { transportOriginalTextSha256: message.transportOriginalTextSha256 } : {}),
      ...(message.role === "user" ? {
        responseAnnotations: message.responseAnnotations,
        responseAnnotationRequest: message.responseAnnotationRequest,
      } : message.role === "agent" ? {
        ...(Array.isArray(message.responseAnnotationReferences) ? {
          responseAnnotationReferences: normalizedResponseAnnotationReferences(message.responseAnnotationReferences),
        } : {}),
        ...(message.responseAnnotationBatches?.length ? { responseAnnotationBatches: message.responseAnnotationBatches } : {}),
      } : {}),
      activities: messageIndex === traceMessageIndex && Array.isArray(item.activities)
        ? item.activities
        : [],
      ...(messageIndex === traceMessageIndex && item.activityCount != null ? { activityCount: item.activityCount } : {}),
      ...(messageIndex === traceMessageIndex && item.activityTimeline ? { activityTimeline: item.activityTimeline } : {}),
      activityGroups: messageIndex === traceMessageIndex ? projectedGroups : [],
      ...(message.role === "user" ? {
        submittedAt: userSubmittedAt(message, item, message.turnUserSlot === "root"
          || (!message.turnUserSlot && messageIndex === rootUserIndex)),
        startedAt: message.startedAt ?? (message.turnUserSlot === "root" ? item.startedAt ?? null : null),
      } : {}),
      time: message.role === "user"
        ? userSubmittedAt(message, item, message.turnUserSlot === "root"
          || (!message.turnUserSlot && messageIndex === rootUserIndex))
        : message.time ?? item.completedAt ?? null,
      ...(messageIndex === traceMessageIndex ? {
        turnStartedAt: item.startedAt ?? null,
        turnCompletedAt: item.completedAt ?? null,
      } : {}),
      historyOrder: (historyStart + itemIndex) * 1_000 + messageIndex,
      attachments: attachmentViews(message.attachments),
    });
  }
  if (focusedTurn && Array.isArray(focusedTurn.messages)) {
    const focusedThreadId = focusedTurnTaskThreadId(focusedTurn);
    const focusedTraceItemId = String(focusedTurn.messages.findLast((message) => (
      message?.role === "agent" && message?.kind !== "subagent"
    ))?.itemId ?? "");
    const parentAgentAlreadyVisible = messages.some((message) => (
      message.provider === focusedTurn.provider
      && message.threadId === focusedThreadId
      && message.turnId === focusedTurn.turnId
      && message.role === "agent"
      && message.kind !== "subagent"
    ));
    for (const [index, message] of focusedTurn.messages.entries()) {
      const itemId = String(message?.itemId ?? "").trim();
      if (!itemId || messages.some((candidate) => (
        candidate.provider === focusedTurn.provider
        && candidate.threadId === focusedThreadId
        && candidate.turnId === focusedTurn.turnId
        && candidate.itemId === itemId
      )) || (parentAgentAlreadyVisible
        && message.role === "agent"
        && message.kind !== "subagent")) continue;
      messages.push({
        id: `${focusedTurn.provider}:${focusedThreadId}:${focusedTurn.turnId}:${itemId}:${message.role}`,
        provider: focusedTurn.provider,
        threadId: focusedThreadId,
        turnId: focusedTurn.turnId,
        itemId,
        messageKey: String(message.messageKey ?? ""),
        sourceAlias: String(message.sourceAlias ?? ""),
        semanticSlot: String(message.semanticSlot ?? ""),
        pinEligible: message.pinEligible === true,
        clientUserMessageId: String(message.clientUserMessageId ?? ""),
        role: message.role,
        ...(itemId === focusedTraceItemId && focusedTurn.status === "failed"
          ? { projectionState: "failed", terminalRevision: Number(focusedTurn.terminalRevision) || 1,
            terminalFailureCode: focusedTurn.terminalFailureCode, terminalFailureDetail: focusedTurn.terminalFailureDetail } : {}),
        ...(message.role === "agent" && message.phase ? { phase: message.phase } : {}),
        ...(message.kind ? { kind: message.kind } : {}),
        ...(message.origin ? { origin: message.origin } : {}),
        ...(message.agentThreadId ? { agentThreadId: message.agentThreadId } : {}),
        ...(message.model ? { model: message.model } : {}),
        author: conversationMessageAuthor(message, focusedTurn.provider),
        text: message.text,
        ...(message.role === "agent" ? {
          ...(Array.isArray(message.responseAnnotationReferences) ? {
            responseAnnotationReferences: normalizedResponseAnnotationReferences(message.responseAnnotationReferences),
          } : {}),
          ...(message.responseAnnotationBatches?.length ? { responseAnnotationBatches: message.responseAnnotationBatches } : {}),
        } : {}),
        activities: itemId === focusedTraceItemId && Array.isArray(focusedTurn.activities)
          ? focusedTurn.activities
          : [],
        ...(itemId === focusedTraceItemId && focusedTurn.activityCount != null ? { activityCount: focusedTurn.activityCount } : {}),
        ...(itemId === focusedTraceItemId && focusedTurn.activityTimeline ? { activityTimeline: focusedTurn.activityTimeline } : {}),
        activityGroups: itemId === focusedTraceItemId && Array.isArray(focusedTurn.activityGroups)
          ? focusedTurn.activityGroups
          : [],
        ...(message.role === "user" ? {
          submittedAt: userSubmittedAt(message, focusedTurn, message.turnUserSlot === "root"
            || (!message.turnUserSlot && index === focusedTurn.messages.findIndex((entry) => entry.role === "user"))),
          startedAt: message.startedAt ?? (message.turnUserSlot === "root" ? focusedTurn.startedAt ?? null : null),
        } : {}),
        time: message.role === "user"
          ? userSubmittedAt(message, focusedTurn, message.turnUserSlot === "root"
            || (!message.turnUserSlot && index === focusedTurn.messages.findIndex((entry) => entry.role === "user")))
          : message.time ?? focusedTurn.completedAt ?? focusedTurn.startedAt ?? null,
        ...(itemId === focusedTraceItemId ? {
          turnStartedAt: focusedTurn.startedAt ?? null,
          turnCompletedAt: focusedTurn.completedAt ?? null,
        } : {}),
        attachments: attachmentViews(message.attachments),
      });
    }
  }
  if (focusedTurn && !focusedTurnAlreadyVisible(history, messages, focusedTurn)) {
    const focusedThreadId = focusedTurnTaskThreadId(focusedTurn);
    if (focusedTurn.prompt) messages.push({
      id: `${focusedTurn.turnId}:prompt`,
      provider: focusedTurn.provider,
      threadId: focusedThreadId,
      turnId: focusedTurn.turnId,
      itemId: `${focusedTurn.turnId}:focused:user`,
      role: "user",
      turnUserSlot: "root",
      ...(focusedTurn.promptOrigin ? { kind: "interstream", origin: focusedTurn.promptOrigin } : {}),
      author: focusedTurn.promptAuthor || "Вы",
      text: focusedTurn.prompt,
      responseAnnotations: focusedTurn.promptAnnotations,
      responseAnnotationRequest: focusedTurn.promptRequest,
      submittedAt: focusedTurn.submittedAt ?? focusedTurn.startedAt,
      startedAt: focusedTurn.startedAt,
      time: focusedTurn.submittedAt ?? focusedTurn.startedAt,
    });
    messages.push({
      id: `${focusedTurn.turnId}:answer`,
      provider: focusedTurn.provider,
      threadId: focusedThreadId,
      turnId: focusedTurn.turnId,
      itemId: `${focusedTurn.turnId}:focused:agent`,
      role: "agent",
      author: focusedTurn.provider === "opencode" ? "OpenCode" : focusedTurn.provider === "claude" ? "Claude" : "Codex",
      text: focusedTurn.answer || focusedTurn.title || (focusedTurn.status === "failed" ? "" : "Ход завершён"),
      ...(focusedTurn.status === "failed" ? { projectionState: "failed",
        terminalRevision: Number(focusedTurn.terminalRevision) || 1, terminalFailureCode: focusedTurn.terminalFailureCode,
        terminalFailureDetail: focusedTurn.terminalFailureDetail } : {}),
      ...(focusedTurn.answer && focusedTurn.terminalRevision > 0 ? {
        terminalRevision: focusedTurn.terminalRevision, semanticSlot: "final", phase: "final",
        projectionState: canonicalProjectionState({ status: focusedTurn.status,
          terminalRevision: focusedTurn.terminalRevision, running: false, operationKind: "user-turn" }),
      } : {}),
      ...(Array.isArray(focusedTurn.responseAnnotationReferences) ? {
        responseAnnotationReferences: normalizedResponseAnnotationReferences(focusedTurn.responseAnnotationReferences),
      } : {}),
      activities: Array.isArray(focusedTurn.activities) ? focusedTurn.activities : [],
      activityCount: focusedTurn.activityCount,
      activityTimeline: focusedTurn.activityTimeline,
      activityGroups: Array.isArray(focusedTurn.activityGroups) ? focusedTurn.activityGroups : [],
      time: focusedTurn.completedAt,
      turnStartedAt: focusedTurn.startedAt ?? null,
      turnCompletedAt: focusedTurn.completedAt ?? null,
    });
  }
  return messages;
};
}

globalThis.AgentHubMessageLifecycle = Object.freeze({
  createHistoryMessageProjection,
  activeRunSubmissionTiming,
  authoritativeRunMessageReceipts,
  activeRunMessageReceipts,
  activeStageLabel,
  activeTaskRun,
  attachmentOnlyText,
  chronologicalMessages,
  completionCatchUpTurnId,
  completedLiveAnswer,
  completedLiveAgentMessage,
  completedLiveTurnIdentity,
  conversationTaskId,
  completedConversationTurnVisible,
  confirmedOutgoingMessageIds,
  conversationMessageAuthor,
  deduplicateConversationMessages,
  deferredInputConversationProjection,
  displayedFinalAcknowledgement,
  embeddedResponseAnnotations,
  hubErrorMessage,
  httpControlError,
  identityKey,
  isConnectionFailure,
  looksLikeConnectionFailure,
  clientIdentityKey,
  focusedTurnAlreadyVisible,
  focusedTurnTaskThreadId,
  historyContainsLatestAnswer,
  historyRefreshSourceRequired,
  historyMatchesIdentity,
  historicalAgentResponseVisible,
  historicalMessagesForDisplay,
  liveCompletionTransition,
  latestAnswerTransition,
  nextHistoryCatchUpDeadline,
  liveMessageMatch,
  markCommandRejected,
  markConnectionFailure,
  messageSendDefinitelyRejected,
  messageAwaitsProviderAcceptance,
  messageReceiptProjection,
  queueHistoryReceiptProjection,
  queuedCommandClientUserMessageIds,
  queuedCommandDeliveryState,
  queuedCommandUsesQueue,
  providerAcceptedHistoryClientUserMessageIds,
  optimisticSubmissionUsesQueue,
  receiptHasAuthoritativeProviderAcceptance,
  runHasAuthoritativeProviderAcceptance,
  mergeDeferredQueueEntries,
  deferredInputDeliveryState,
  deferredInputUsesQueue,
  deferredQueueClientUserMessageIds,
  receiptLeavesDeferredQueue,
  receiptDeliveryState,
  receiptUsesDeferredQueue,
  mergeLiveMaintenance,
  mergeLiveUserMessages,
  mergeTurnMaintenanceMessages,
  latestMaintenanceMessages,
  withoutSupersededCompactionFailures,
  normalizedResponseAnnotations,
  normalizedUserMessage,
  outgoingTaskId,
  mergeReconciledUserMessage,
  reconciledUserMetadataConfirmed,
  responseAnnotationPrompt,
  responseAnnotationSubmission,
  parseResponseAnnotationEnvelope,
  reconcile,
  rememberBounded,
  retryConnectionFailure,
  reusableAttachmentPaths,
  settleOptionalRead,
  snapshotCompletionCandidate,
  snapshotCompletionReplacement,
  stopTaskControls,
  visibleConversationMessages,
});

})();
