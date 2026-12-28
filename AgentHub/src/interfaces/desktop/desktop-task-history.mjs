import { receiptHasAttachmentCaption, receiptUserDisplay, userDisplayText } from "../../domain/user-message-display.mjs";
import { createHash, randomUUID } from "node:crypto";
import { redactExecInput, redactSecrets } from "../../infrastructure/diagnostics/secret-redaction.mjs";
import {
  applyTerminalFailureFields, normalizeTerminalFailureDetail, retainedTerminalFailure, terminalFailureRevision,
} from "../../domain/provider-terminal-failure.mjs";
import { isDeepStrictEqual } from "node:util";
import {
  dashboardStartPrompt,
  displayUserPrompt,
  exactTurnReceiptBindings,
  isEmptyTurnCompletionPlaceholder,
  responseAnnotationDetails,
  userTaskReferencePromptDetails,
  withoutCodexInspectionAttachments,
  withoutMisclassifiedSubagentUsers,
} from "../../application/task-history.mjs";
import { MAX_HISTORY_REPLAY_PAYLOAD_BYTES } from "../../application/turn-end-delivery-service.mjs";
import { responseAnnotationFields, stripUserServiceMarkup } from "../../domain/response-annotation-prompt.mjs";
import { retainPartialAnswerGroups, turnActivityPreview, turnActivitySeries } from "../../domain/run-activity.mjs";
import { TaskHistoryResponseBudgetError, utf8ByteLength } from "../../domain/response-budget.mjs";
import {
  BODY_SOURCE_VERSION,
  normalizedResponseAnnotations,
  normalizedResponseAnnotationSource,
} from "../../domain/response-annotation-source.mjs";
import {
  codexCitationBatchMarkers, hasLegacyCodexCitationBatchCandidate,
  normalizedCodexResponseAnnotationReferences, restoreCodexCitationBatchReferences,
} from "../../domain/codex-response-annotation.mjs";
import {
  canonicalizeUserMessages,
  mergedUserMessageSnapshotAuthority,
  mergeCanonicalUserMessages,
  userMessageSnapshotAuthority,
} from "../../domain/canonical-user-messages.mjs";
import {
  isCodexAutoCompactionTurnId,
} from "../../domain/codex-internal-turn.mjs";
import {
  consistentInterstreamRecordIdentity,
  interstreamOriginAuthor,
  normalizeInterstreamClientUserMessageId,
  normalizeInterstreamOrigin,
  sameAuditedInterstreamOrigin,
  sameInterstreamOrigin,
  trustedAuditedInterstreamBodyDetails,
  trustedInterstreamMessageDetails,
} from "../../domain/interstream-message.mjs";
import { projectUserMessageAttachments } from "../../domain/task-board-task.mjs";
import { taskDisplayTitle } from "../../domain/task-display-title.mjs";
import { CHAT_HISTORY_VISIBILITY } from "../../domain/history-page-visibility.mjs";
import { historyChronologyAnchors, historyTurnTimestamp } from "../../domain/history-chronology.mjs";
import { taskRunIsActive } from "../../domain/task-runs.mjs";
import { isLegacyCodexContextProbeTurn } from "../../domain/legacy-codex-context-probe.mjs";
import { withDurableMessageMetadata } from "../../domain/stream-message-pin.mjs";
import { codexVisualizationIdentity } from "../../domain/codex-visualization-reference.mjs";

const MAX_CACHED_HISTORIES = 12;
const HISTORY_VERSION_LENGTH = 22;
const HISTORY_VERSION_BYTES = Buffer.byteLength(',"version":"","itemsVersion":""') + 2 * HISTORY_VERSION_LENGTH;
const MAX_CACHED_TURNS_PER_HISTORY = 40;
const MIN_HISTORY_BYTES = 64 * 1_024;

function historyResponseBytes(value) {
  return Math.min(Math.max(Number(value) || 3_500_000, MIN_HISTORY_BYTES), 3_500_000);
}

function resultTextIdentity(text) {
  return { length: text.length, sha256: createHash("sha256").update(text, "utf16le").digest("hex") };
}

function fitResultTextChunk(text, offset, result, budget) {
  let end = Math.min(text.length, offset + budget);
  while (end > offset) {
    const chunk = { ...result, text: text.slice(offset, end), nextOffset: end < text.length ? end : null };
    if (Buffer.byteLength(JSON.stringify(chunk)) <= budget) return chunk;
    end = offset + Math.floor((end - offset) / 2);
  }
  throw new TaskHistoryResponseBudgetError(budget);
}

const toolActivityActions = new Map(Object.entries({
  exec_command: "command", shell_command: "command", bash: "command", shell: "command",
  read: "readFile", read_file: "readFile", apply_patch: "changeFiles",
  hub_task_get: "readTask", hub_task_operation_get: "readTaskOperation",
  hub_task_status_update: "updateTaskStatus", hub_messages_search: "searchMessages", exec: "code",
}));

function isToolActivity(activity) {
  return ["command", "file", "tool"].includes(activity.type);
}

function activityListEntry(activity) {
  if (!isToolActivity(activity)) return activity;
  const value = String(activity.toolName || (activity.type === "tool" ? activity.detail || activity.label : "") || "")
    .split(/\r?\n/u, 1)[0].trim();
  const toolName = /^[\w./:-]{1,200}$/u.test(value) ? value : "";
  const name = toolName.split("/").at(-1).toLowerCase().replace(/^mcp_+agent_hub_+/u, "");
  const action = activity.type === "command" ? "command" : activity.type === "file" ? "changeFiles"
    : toolActivityActions.get(name) ?? "tool";
  return { id: activity.id, type: activity.type, status: activity.status, time: activity.time, toolName, action };
}

function activityDetailEntry(activity, nativeDetail) {
  const summary = activityListEntry(activity);
  const execInput = typeof nativeDetail?.execInput === "string" ? redactExecInput(nativeDetail.execInput) : "";
  const legacyCommand = activity.type === "command" ? String(activity.detail ?? "").split(/\r?\n/u, 1)[0] : "";
  const legacyDetail = legacyCommand || (activity.type === "file" ? activity.detail : "");
  const value = nativeDetail?.toolCommand ?? nativeDetail?.toolParameters
    ?? (execInput ? "" : legacyDetail);
  const failure = normalizeTerminalFailureDetail(nativeDetail?.failure, activity.status);
  return { ...summary, parameters: redactSecrets(String(value ?? "")).slice(0, 4_000),
    ...(execInput ? { execInput } : {}),
    ...(failure ? { failure: redactSecrets(failure) } : {}) };
}

async function fitActivityPage(identity, request, activities, maxBytes, readNativeDetail) {
  const { offset = 0 } = request;
  const generation = createHash("sha256").update(JSON.stringify(activities.map(activity => activity.id))).digest("base64url");
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > activities.length
    || (offset > 0 && request.generation !== generation)) {
    throw new Error("Список действий изменился. Открой его заново.");
  }
  const page = { turnId: request.turnId, scope: request.scope, groupId: request.groupId ?? "",
    offset, generation, nextOffset: null, entries: [] };
  const result = { ...identity, activityPage: page };
  if (request.activityId !== undefined) {
    const entries = activities.filter(activity => activity.id === request.activityId);
    if (offset !== 0 || entries.length !== 1 || !isToolActivity(entries[0])) throw new Error("Вызов инструмента недоступен");
    page.activityId = request.activityId;
    page.entries.push(activityDetailEntry(entries[0], await readNativeDetail?.(entries[0])));
    if (utf8ByteLength(JSON.stringify(result)) > maxBytes) throw new TaskHistoryResponseBudgetError(maxBytes);
    return result;
  }
  let entriesBytes = 0;
  for (let index = offset; index < activities.length; index += 1) {
    const { toolName, ...legacy } = activities[index];
    const entry = request.summaryOnly === true ? activityListEntry(activities[index]) : legacy;
    const bytes = utf8ByteLength(JSON.stringify(entry)) + (index > offset ? 1 : 0);
    const nextOffset = index + 1 < activities.length ? index + 1 : null;
    const envelope = { ...result, activityPage: { ...page, nextOffset, entries: [] } };
    if (utf8ByteLength(JSON.stringify(envelope)) + entriesBytes + bytes > maxBytes) {
      if (!page.entries.length) throw new TaskHistoryResponseBudgetError(maxBytes);
      break;
    }
    entriesBytes += bytes;
    page.entries.push(entry);
    page.nextOffset = nextOffset;
  }
  return result;
}

function coalesceInterstreamRootAlias(messages, turn) {
  const values = Array.isArray(messages) ? messages : [];
  const turnOrigin = normalizeInterstreamOrigin(turn?.promptOrigin);
  const requestId = String(turnOrigin?.requestId ?? "").trim();
  const clientUserMessageId = requestId ? `mcp:${requestId}` : "";
  const promptInterstream = trustedInterstreamMessageDetails(turn?.prompt, {
    origin: turnOrigin,
    clientUserMessageId,
  });
  if (!requestId || !promptInterstream) return values;

  const canonical = values.flatMap((message, index) => {
    const origin = normalizeInterstreamOrigin(message?.origin ?? message?.messageOrigin);
    const messageClientUserMessageId = String(message?.clientUserMessageId ?? "").trim();
    return message?.role === "user"
      && sameAuditedInterstreamOrigin(origin, turnOrigin)
      && messageClientUserMessageId === clientUserMessageId
      ? [{ index, message }]
      : [];
  });
  if (canonical.length !== 1) return values;

  const aliases = values.flatMap((message, index) => {
    if (
      message?.role !== "user"
      || index === canonical[0].index
      || String(message?.clientUserMessageId ?? "").trim()
      || normalizeInterstreamOrigin(message?.origin ?? message?.messageOrigin)
    ) return [];
    const interstream = trustedInterstreamMessageDetails(message?.text, {
      origin: turnOrigin,
      clientUserMessageId,
    });
    return interstream ? [{ index, message }] : [];
  });
  if (aliases.length !== 1) return values;

  const alias = aliases[0];
  const official = canonical[0];
  const merged = {
    ...structuredClone(alias.message),
    ...structuredClone(official.message),
    itemId: String(alias.message?.itemId ?? official.message?.itemId ?? ""),
    clientUserMessageId,
    origin: turnOrigin,
  };
  const first = Math.min(alias.index, official.index);
  const second = Math.max(alias.index, official.index);
  values[first] = merged;
  values.splice(second, 1);
  return values;
}

function sortTaskHistoryChronologically(history) {
  const anchors = historyChronologyAnchors(history.map(historyTurnTimestamp));
  return history
    .map((item, index) => ({ item, time: anchors[index] ?? 0 }))
    .sort((left, right) => left.time - right.time)
    .map(({ item }) => item);
}

export function visibleTaskHistoryMessageCount(history) {
  return (Array.isArray(history) ? history : []).reduce((total, item) => {
    const sourceMessages = Array.isArray(item?.messages) ? item.messages : [];
    const messages = sourceMessages.filter((message) => {
      const role = String(message?.role ?? "");
      if (!["user", "agent"].includes(role)) return false;
      const text = role === "user"
        ? displayUserPrompt(message?.text)
        : String(message?.text ?? "");
      const messageAttachments = Array.isArray(message?.attachments) ? message.attachments : [];
      const attachments = messageAttachments.length
        ? messageAttachments
        : (role === "user" && Array.isArray(item?.attachments) ? item.attachments : []);
      return Boolean(text || attachments.length);
    });
    const phaseGroups = Array.isArray(item?.activityGroups) ? item.activityGroups : [];
    const parentAgents = messages.filter((message) => (
      message?.role === "agent" && message?.kind !== "subagent"
      && !phaseGroups.some(group => group.phase && group.phase === message.phase && group.sourceItemId === message.itemId)
    ));
    const agentResponseVisible = item?.completed === true || item?.active !== true;
    const visibleAgent = agentResponseVisible
      ? parentAgents.findLast((message) => ["final", "final_answer", "finalAnswer"].includes(message?.phase))
        ?? parentAgents.at(-1)
      : null;
    let count = messages.filter((message) => (
      message?.role === "user"
      || message?.kind === "subagent"
      || message === visibleAgent
    )).length;
    if (!messages.some((message) => message?.role === "user") && displayUserPrompt(item?.prompt)) count += 1;
    if (!visibleAgent && agentResponseVisible && (String(item?.answer ?? "").trim()
      || phaseGroups.some(group => ["commentary", "partial_answer"].includes(group.phase) && group.reasoning))) count += 1;
    return total + count;
  }, 0);
}

function exactTerminalAgentCandidate(message, turnId, canonicalItemId) {
  if (message?.role !== "agent" || message?.kind === "subagent") return false;
  if (String(message?.agentThreadId ?? "").trim()) return false;
  const itemId = String(message?.itemId ?? "").trim();
  if (!itemId) return false;
  const exactSyntheticIds = [
    `${turnId}:agent:live`,
    `${turnId}:agent:final`,
    `${turnId}:rollout-agent:live`,
    `${turnId}:rollout-agent:final`,
  ];
  if (exactSyntheticIds.includes(itemId)) return true;
  if (canonicalItemId !== `${turnId}:agent:final`
    && canonicalItemId !== `${turnId}:rollout-agent:final`) return false;
  return ["final", "final_answer"].includes(String(message?.phase ?? ""))
    && Array.isArray(message.responseAnnotationReferences)
    && message.responseAnnotationReferences.length > 0;
}

// Builds the bounded Desktop/Mini App history read-model for one task.
function mergeDurableMessages(hydratedMessages, durableMessages, turnId, hydratedTurn, durableTurn) {
  const durableValues = withoutMisclassifiedSubagentUsers(durableMessages, hydratedMessages);
  const hydratedValues = withoutMisclassifiedSubagentUsers(hydratedMessages, durableMessages);
  const hydratedUsers = canonicalizeUserMessages(
    hydratedValues.filter((message) => message?.role === "user"),
  );
  const durableUsers = canonicalizeUserMessages(
    durableValues.filter((message) => message?.role === "user"),
  );
  const users = durableTurn?.userMessageAuthority === "terminal-ledger"
    ? durableUsers.map((message) => structuredClone(message))
    : mergeCanonicalUserMessages(
      durableUsers,
      hydratedUsers,
      {
        currentSnapshotAuthority: userMessageSnapshotAuthority(durableTurn),
        snapshotAuthority: userMessageSnapshotAuthority(hydratedTurn),
      },
    );
  const values = structuredClone(hydratedValues.filter((message) => message?.role !== "user"));
  for (const durable of durableValues.filter((message) => message?.role !== "user")) {
    const itemId = String(durable?.itemId ?? "").trim();
    let index = values.findIndex((message) => (
      itemId && String(message?.itemId ?? "").trim() === itemId
    ));
    if (index < 0 && durable?.role === "agent") {
      const exactSyntheticFinalId = [
        `${turnId}:agent:live`,
        `${turnId}:agent:final`,
        `${turnId}:rollout-agent:live`,
        `${turnId}:rollout-agent:final`,
      ].includes(itemId);
      if (exactSyntheticFinalId) {
        const candidates = values.map((message, candidateIndex) => ({ message, candidateIndex }))
          .filter(({ message }) => exactTerminalAgentCandidate(message, turnId, itemId));
        if (candidates.length === 1) index = candidates[0].candidateIndex;
      }
    }
    if (index < 0) {
      values.push(structuredClone(durable));
      continue;
    }
    const current = values[index];
    const author = String(durable?.author ?? "").trim()
      || String(current?.author ?? "").trim();
    const responseAnnotationReferences = Array.isArray(durable?.responseAnnotationReferences)
      ? durable.responseAnnotationReferences
      : current.responseAnnotationReferences;
    values[index] = {
      ...current,
      ...structuredClone(durable),
      ...(author ? { author } : {}),
      ...(Array.isArray(responseAnnotationReferences)
        ? { responseAnnotationReferences: structuredClone(responseAnnotationReferences) }
        : {}),
      time: current.time ?? durable?.time ?? null,
      attachments: Array.isArray(durable?.attachments) && durable.attachments.length
        ? structuredClone(durable.attachments)
        : current.attachments,
      attachmentSources: Array.isArray(durable?.attachmentSources) && durable.attachmentSources.length
        ? structuredClone(durable.attachmentSources)
        : current.attachmentSources,
    };
  }
  return [...users, ...values];
}

export function mergeDurableTaskHistory(hydratedHistory, durableHistory) {
  const values = structuredClone(Array.isArray(hydratedHistory) ? hydratedHistory : [])
    .map((item) => ({
      ...item,
      messages: [
        ...canonicalizeUserMessages(
          (Array.isArray(item?.messages) ? item.messages : [])
            .filter((message) => message?.role === "user"),
          { turnId: item?.id },
        ),
        ...(Array.isArray(item?.messages) ? item.messages : [])
          .filter((message) => message?.role !== "user")
          .map((message) => structuredClone(message)),
      ],
    }));
  for (const durable of Array.isArray(durableHistory) ? durableHistory : []) {
    const id = String(durable?.id ?? "").trim();
    const index = id
      ? values.findIndex((item) => String(item?.id ?? "").trim() === id)
      : -1;
    if (index < 0) {
      const item = structuredClone(durable);
      item.messages = [
        ...canonicalizeUserMessages(
          (Array.isArray(item?.messages) ? item.messages : [])
            .filter((message) => message?.role === "user"),
          { turnId: item?.id },
        ),
        ...(Array.isArray(item?.messages) ? item.messages : [])
          .filter((message) => message?.role !== "user")
          .map((message) => structuredClone(message)),
      ];
      values.push(item);
      continue;
    }
    const current = values[index];
    const merged = {
      ...current,
      ...structuredClone(durable),
      startedAt: current.startedAt ?? durable?.startedAt ?? null,
      completedAt: current.completedAt ?? durable?.completedAt ?? null,
      activities: Array.isArray(durable?.activities) && durable.activities.length
        ? structuredClone(durable.activities)
        : current.activities,
      activityGroups: Array.isArray(durable?.activityGroups) && durable.activityGroups.length
        ? retainPartialAnswerGroups(current.activityGroups, structuredClone(durable.activityGroups))
        : current.activityGroups,
    };
    const revision = terminalFailureRevision(durable);
    applyTerminalFailureFields(merged, durable, merged.status, retainedTerminalFailure(current, revision));
    merged.messages = mergeDurableMessages(
      current.messages,
      durable?.messages,
      id,
      current,
      durable,
    );
    merged.userMessageSnapshotAuthority = mergedUserMessageSnapshotAuthority(
      (Array.isArray(durable?.messages) ? durable.messages : [])
        .filter((message) => message?.role === "user"),
      durable,
      current,
    );
    values[index] = merged;
  }
  return sortTaskHistoryChronologically(values);
}

export function mergeCachedTaskHistory(cachedHistory, durableHistory) {
  const cachedById = new Map((Array.isArray(cachedHistory) ? cachedHistory : [])
    .map((item) => [String(item?.id ?? "").trim(), item])
    .filter(([id]) => Boolean(id)));
  if (!cachedById.size) {
    return sortTaskHistoryChronologically(structuredClone(
      Array.isArray(durableHistory) ? durableHistory : [],
    ));
  }

  const values = [];
  for (const durable of Array.isArray(durableHistory) ? durableHistory : []) {
    const id = String(durable?.id ?? "").trim();
    const cached = id ? cachedById.get(id) : null;
    values.push(cached
      ? mergeDurableTaskHistory([cached], [durable])[0]
      : durable);
  }
  const valueIds = new Set(values.map((item) => String(item?.id ?? "").trim()).filter(Boolean));
  const cachedValues = Array.isArray(cachedHistory) ? cachedHistory : [];
  for (const [cachedIndex, cached] of cachedValues.entries()) {
    const id = String(cached?.id ?? "").trim();
    if (id && valueIds.has(id)) continue;
    const nextId = cachedValues.slice(cachedIndex + 1)
      .map((item) => String(item?.id ?? "").trim())
      .find((candidate) => candidate && valueIds.has(candidate));
    const previousId = cachedValues.slice(0, cachedIndex).reverse()
      .map((item) => String(item?.id ?? "").trim())
      .find((candidate) => candidate && valueIds.has(candidate));
    const nextIndex = nextId
      ? values.findIndex((item) => String(item?.id ?? "").trim() === nextId)
      : -1;
    const previousIndex = previousId
      ? values.findIndex((item) => String(item?.id ?? "").trim() === previousId)
      : -1;
    values.splice(nextIndex >= 0 ? nextIndex : previousIndex + 1, 0, structuredClone(cached));
    if (id) valueIds.add(id);
  }
  return sortTaskHistoryChronologically(values);
}

async function visibleProviderHistory(provider, history, onLegacyProbe = async () => {}) {
  const values = Array.isArray(history) ? history : [];
  if (provider !== "codex") return values;
  const visible = [];
  for (const turn of values) {
    if (isLegacyCodexContextProbeTurn(turn)) {
      await onLegacyProbe(turn);
      continue;
    }
    if (!isCodexAutoCompactionTurnId(turn?.id) && !isEmptyTurnCompletionPlaceholder(turn)) {
      visible.push(turn);
    }
  }
  return withoutCodexInspectionAttachments(visible);
}

export function createDesktopHistoryProjection({
  taskSyncStore, turnEndDelivery, readStateStore, readArchivedInputAttachments, warn = () => {},
}) {
  const recovering = new Map();
  let pageRecovery;
  const currentPageRecovery = () => {
    const signal = taskSyncStore.historyRecoverySignal;
    if (!pageRecovery || pageRecovery.signal !== signal) {
      pageRecovery = { signal, checkingPages: new Map(), recoveringPages: new Map() };
    }
    return pageRecovery;
  };
  const pageKey = references => JSON.stringify(references.map(({ provider, threadId }) => [provider, threadId]));
  const recover = (identity, { timing, signal = taskSyncStore.historyRecoverySignal, interactiveRecovery = false } = {}) => {
    const key = JSON.stringify([identity.provider, identity.threadId, identity.turnId]);
    return Promise.resolve().then(() => {
      if (signal?.aborted) return;
      // Share a replay already handed to the writer, including across reloads.
      if (recovering.has(key)) return recovering.get(key);
      const operation = (async () => turnEndDelivery.restoreMissingHistoryTurn(identity, { timing, interactiveRecovery }))()
        .catch(error => { warn("Cannot recover missing terminal history", error?.code ?? error?.name); })
        .finally(() => recovering.delete(key));
      recovering.set(key, operation);
      return operation;
    });
  };
  return {
    async readCommittedCitation(identity) {
      const presence = readStateStore.citationPresence(identity);
      if (presence === undefined) return undefined;
      if (presence === false) return null;
      if (presence === null) {
        const recovered = await turnEndDelivery.recoverLegacyCitation(identity);
        const current = readStateStore.citationPresence(identity);
        if (current === undefined) return undefined;
        if (current === false && recovered === null) return null;
        if (current === true && recovered) return recovered;
        throw new Error("Exact terminal citation projection is still unresolved");
      }
      return readStateStore.committedAnswer({ ...identity, citedOnly: true }) ?? undefined;
    },
    async readExactHistoryTurn(identity) {
      const retained = taskSyncStore.historyTurn(identity);
      if (retained) {
        const turn = await (taskSyncStore.repairRetainedHistoryTurn?.(identity, retained) ?? retained);
        if (identity.recoverInputAttachments && readArchivedInputAttachments) {
          try {
            return await (taskSyncStore.repairRetainedCodexInputAttachments?.(
              identity, turn, readArchivedInputAttachments,
            ) ?? turn);
          } catch (error) {
            warn("Cannot recover archived Codex input", error?.code ?? error?.name);
          }
        }
        return turn;
      }
      if (!identity.requireUnique) return retained;
      const recovered = await recover(identity);
      const current = taskSyncStore.historyTurn(identity);
      if (current || !recovered) return current;
      // Exact citations can address a durable turn older than the rolling page.
      // An ambiguous retained turn must still fail closed.
      return taskSyncStore.historyTurn({ ...identity, requireUnique: false }) ? null : recovered;
    },
    readIndexedResultSource(identity) {
      const message = taskSyncStore.searchMessage({ ...identity, historyOnly: true });
      return message?.role === "agent" ? message.text : null;
    },
    readChatResultPage(references, before) {
      return taskSyncStore.chatResultPage(references, before);
    },
    async waitForHistoryRecovery(references) {
      const key = pageKey(references);
      const { signal, recoveringPages } = currentPageRecovery();
      const operation = recoveringPages.get(key);
      if (!operation || signal?.aborted) return false;
      let timeout;
      try {
        await Promise.race([operation, new Promise(resolve => { timeout = setTimeout(resolve, 20_000); })]);
        return !signal?.aborted && recoveringPages.has(key);
      } finally {
        clearTimeout(timeout);
      }
    },
    async readHistoryPage(references, { exactFocus = false, recoveryReadback = false, ...options } = {}) {
      const { timing } = options;
      if (options.deferRecovery || options.before != null || exactFocus) {
        return taskSyncStore.readHistoryPage(references, options);
      }
      const key = pageKey(references);
      const { signal, checkingPages, recoveringPages } = currentPageRecovery();
      const page = await taskSyncStore.readHistoryPage(references, {
        ...options, deferRecovery: true, reportRecovery: true,
      });
      signal?.throwIfAborted();
      if (recoveringPages.has(key)) return { ...page, recoveryDeferred: true };
      if (recoveryReadback) {
        // The waiter observed completion. Do not retry failed or ineligible
        // legacy candidates during its canonical, read-only follow-up.
        const { recoveryDeferred, ...committed } = page;
        return committed;
      }
      let checking = checkingPages.get(key);
      if (!checking) {
        const findCandidates = () => taskSyncStore.missingRecentHistoryTurns(references, {
          maximumPayloadBytes: MAX_HISTORY_REPLAY_PAYLOAD_BYTES, timing,
        });
        checking = Promise.resolve(timing ? timing.measure("history-missing-turn-candidates", findCandidates) : findCandidates());
        checkingPages.set(key, checking);
      }
      let candidates;
      try {
        candidates = await checking;
      } finally {
        if (checkingPages.get(key) === checking) checkingPages.delete(key);
      }
      signal?.throwIfAborted();
      if (recoveringPages.has(key)) return { ...page, recoveryDeferred: true };
      if (!candidates.length && !page.recoveryDeferred) return page;
      const operation = Promise.resolve().then(async () => {
        for (const identity of candidates) {
          if (signal?.aborted) return;
          const replay = () => recover(identity, { timing, signal, interactiveRecovery: true });
          if (timing) await timing.measure("history-missing-turn-replay", replay);
          else await replay();
        }
        if (!signal?.aborted) {
          await taskSyncStore.readHistoryPage(references, { ...options, interactiveRecovery: true });
        }
      }).catch(error => warn("Cannot recover history page identities", error?.code ?? error?.name))
        .finally(() => recoveringPages.delete(key));
      recoveringPages.set(key, operation);
      return { ...page, recoveryDeferred: true };
    },
  };
}

function changedCitationRevision() {
  return Object.assign(new Error("Terminal citation revision changed; repeat the history read"), {
    code: "ERR_HISTORY_TERMINAL_REVISION_CHANGED",
  });
}

function completedHistoryTurn(turn) {
  return turn?.completed === true && turn.active !== true;
}

function historyTerminalRevision(turn) {
  // SQLite exposes the revision on the same completed turn as completedAtRevision.
  return Number(turn?.terminalRevision ?? (completedHistoryTurn(turn) ? turn.completedAtRevision : undefined));
}

// One presentation owner for both the ordinary history frame and exact source
// proof. Raw retained/provider text is transport data, never the visible body.
function historyMessagePresentation(message, identity, receipt, { auditedOrigin = null, attachments = [], assignment = null } = {}) {
  const user = message.role === "user";
  const sourceText = String(message.text ?? "");
  const displayText = user ? receiptUserDisplay(receipt, identity)?.text
    ?? userDisplayText(message.userDisplay, identity) ?? sourceText : sourceText;
  const clientUserMessageId = normalizeInterstreamClientUserMessageId(message.clientUserMessageId) ?? "";
  const durableOrigin = user ? normalizeInterstreamOrigin(message.origin ?? message.messageOrigin) : null;
  const interstream = user ? trustedInterstreamMessageDetails(displayText, {
    origin: durableOrigin ?? auditedOrigin, clientUserMessageId, audited: !durableOrigin && Boolean(auditedOrigin),
  }) ?? (!durableOrigin && auditedOrigin ? trustedAuditedInterstreamBodyDetails(displayText, {
    origin: auditedOrigin, clientUserMessageId,
  }) : null) : null;
  const origin = assignment?.origin ?? interstream?.origin ?? durableOrigin;
  const text = assignment?.text ?? (user ? displayUserPrompt(interstream?.text ?? displayText) : sourceText);
  const taskReferencesOnly = attachments.length > 0 && attachments.every(attachment => attachment?.kind === "task");
  const visibleText = text || (taskReferencesOnly ? "" : attachments.some(attachment =>
    String(attachment?.type ?? "").toLowerCase().startsWith("image/")) ? "Изображение" : "Вложение");
  const annotationFields = user && (text || attachments.length)
    ? responseAnnotationFields(message, interstream?.text ?? sourceText, receipt?.result) : {};
  // The browser's existing normalizedUserMessage separates cards from body.
  // Match that same request-only body without hashing annotation captions or
  // the generated file/service wrapper. Retain the legacy wire display text.
  const bodyText = user ? stripUserServiceMarkup(annotationFields.responseAnnotations?.length
    ? annotationFields.responseAnnotationRequest ?? "" : visibleText) : visibleText;
  const attachmentCaption = user && !origin && !assignment && attachments.length > 0 && !taskReferencesOnly
    && (!text || receiptHasAttachmentCaption(receipt, identity));
  return { sourceText, text, visibleText, bodyText, annotationFields, origin, attachmentCaption,
    author: interstreamOriginAuthor(origin) || String(message.author ?? "").trim(),
    messageKind: origin ? "interstream" : String(message.kind ?? "").trim() };
}

// Frozen forms are presentation data. Add only those fitting the spare
// envelope space, without displacing turns, changing cursors or versioning
// a second copy of the user's message.
function includeHistoryAnswers(page, maxBytes, itemsJson, read) {
  const identities = new Map();
  for (const turn of [...page.items, page.focusedItem]) {
    for (const { role, clientUserMessageId } of turn?.messages ?? []) {
      if (role !== "user" || !/^question-answer:[a-f0-9]{64}$/.test(clientUserMessageId)) continue;
      const { provider, threadId } = turn;
      const identity = { provider, threadId, ...(page.streamId ? { streamId: page.streamId } : {}), clientUserMessageId };
      identities.set(JSON.stringify(identity), identity);
    }
  }
  if (!identities.size) return;
  // Reuse the version input. Only the envelope still needs measuring.
  const envelopeBytes = Buffer.byteLength(JSON.stringify({ ...page, items: [] })) - 2;
  let remaining = maxBytes - envelopeBytes - Buffer.byteLength(itemsJson) - Buffer.byteLength(',"questionAnswers":[]');
  const pending = [...identities.values()].reverse();
  const entries = [];
  for (let i = 0; i < pending.length && remaining > 0; i += 8) {
    const messages = pending.slice(i, i + 8);
    const answers = read({ messages });
    for (const [index, identity] of messages.entries()) {
      if (!answers[index]) continue;
      const entry = { ...identity, answer: answers[index] };
      const size = Buffer.byteLength(JSON.stringify(entry)) + Number(entries.length > 0);
      if (size > remaining) continue;
      entries.push(entry);
      remaining -= size;
    }
  }
  if (entries.length) page.questionAnswers = entries;
}

export function createDesktopTaskHistoryFactory({
  readQuestionAnswers,
  selection,
  catalog,
  backgroundVisibility = () => null,
  recoverCompactionEstimate = () => {},
  historyReader,
  readLocalInterruptions = () => new Map(),
  runs,
  historyMerger,
  latestMessage = () => null,
  forgetLastMessage = async () => false,
  receipts = {},
  interstreamOriginForClientMessage = () => null,
  attachmentImporter = async () => [],
  responseBudget,
  commandTrace,
  warn = () => {},
}) {
  const refreshes = new Map();
  const providerHistories = new Map();
  const hydratedHistories = new Map();
  const verifiedLegacyProbeTurns = new Set();
  const clearedLegacyProbeTurns = new Set();
  const refreshIntervalMs = 15_000;
  let catalogRefresh = null;

  function receiptForUserMessage(provider, threadId, message) {
    const { clientUserMessageId } = message;
    return clientUserMessageId ? receipts.forMessage?.({ provider, threadId, clientUserMessageId }) : null;
  }

  function annotationRecoveryInputs(message, messages, messageIndex, { provider, threadId }) {
    const references = normalizedCodexResponseAnnotationReferences(message.responseAnnotationReferences);
    const markers = provider === "codex" && references.some(reference => reference.target?.explicitBatch)
      ? codexCitationBatchMarkers(messages.slice(0, messageIndex)) : [];
    const hasExact = clientUserMessageId =>
      messages.some(candidate => candidate.role === "user" && candidate.clientUserMessageId === clientUserMessageId)
      || historyReader.hasAnnotationCommand?.({ provider, threadId, clientUserMessageId });
    return { references, markers, hasExact };
  }

  function projectedAnnotationReferences(message, messages, messageIndex, identity, nativeReferences) {
    const { references, markers, hasExact } = annotationRecoveryInputs(message, messages, messageIndex, identity);
    return restoreCodexCitationBatchReferences(references, markers, hasExact, nativeReferences);
  }

  async function legacyCompactReferences(turn, message, messages, messageIndex, identity, measure, { recheckTurn = false } = {}) {
    const itemId = message.itemId;
    if (!historyReader.readCodexAnnotationSource || identity.provider !== "codex"
      || turn.completed !== true || turn.active || message.role !== "agent" || message.kind === "subagent"
      || !["final", "final_answer", "finalAnswer"].includes(message.phase) || !/^msg_[a-z0-9_-]+$/iu.test(itemId ?? "")) return;
    const { references, markers, hasExact } = annotationRecoveryInputs(message, messages, messageIndex, identity);
    if (!hasLegacyCodexCitationBatchCandidate(references, markers, hasExact)
      || messages.filter(candidate => candidate.role === "agent" && candidate.itemId === itemId).length !== 1) return;
    try {
      const source = await measure("history-annotation-native-final", () => historyReader.readCodexAnnotationSource({
        threadId: identity.threadId, turnId: turn.id, itemId, includeCompactReferences: true,
      }, turn.startedAt));
      if (source?.text !== String(message.text ?? "").trim()
        || !Array.isArray(source.references) || !source.references.length) return;
      if (recheckTurn) {
        const current = await measure("history-annotation-native-final-recheck", () => historyReader.readTurn?.({
          ...identity, turnId: turn.id,
        }));
        const currentMessages = current?.messages ?? [];
        const matches = currentMessages.filter(candidate => candidate.role === "agent" && candidate.itemId === itemId);
        const currentMessage = matches[0];
        if (current?.id !== turn.id || !completedHistoryTurn(current) || matches.length !== 1
          || currentMessage.text !== message.text || currentMessage.phase !== message.phase
          || !Object.is(historyTerminalRevision(current), historyTerminalRevision(turn))) return;
        const currentInputs = annotationRecoveryInputs(currentMessage, currentMessages, currentMessages.indexOf(currentMessage), identity);
        if (JSON.stringify(currentInputs.references) !== JSON.stringify(references)
          || JSON.stringify(currentInputs.markers) !== JSON.stringify(markers)) return;
      }
      return source.references;
    } catch (error) {
      warn("Cannot verify compact citation in native final", error?.code ?? error?.name);
    }
  }

  function retainedAnnotationBatches(references, { provider, threadId, turnId }, messages, cache) {
    if (!historyReader.readAnnotationBatch) return [];
    return references.flatMap(({ index, target }) => {
      const clientUserMessageId = target?.clientUserMessageId;
      if (!target?.explicitBatch || !clientUserMessageId || messages.some(message =>
        message.role === "user" && message.clientUserMessageId === clientUserMessageId)) return [];
      const key = JSON.stringify([provider, threadId, turnId, clientUserMessageId]);
      if (!cache.has(key)) cache.set(key, historyReader.readAnnotationBatch({ provider, threadId, turnId, clientUserMessageId }));
      const batch = cache.get(key);
      if (batch?.ambiguous) return [{ index, clientUserMessageId, ambiguous: true }];
      const annotation = batch?.responseAnnotations[index - 1];
      return annotation ? [{
        index, clientUserMessageId, provider, threadId, turnId: batch.turnId, itemId: batch.itemId,
        text: displayUserPrompt(batch.text), annotation,
      }] : [];
    });
  }

  async function noteLegacyProbe(binding, turn) {
    const turnId = String(turn?.id ?? "").trim();
    if (!turnId) return;
    const key = `${binding.provider}:${binding.threadId}:${turnId}`;
    verifiedLegacyProbeTurns.add(key);
    while (verifiedLegacyProbeTurns.size > 500) {
      verifiedLegacyProbeTurns.delete(verifiedLegacyProbeTurns.values().next().value);
    }
    if (clearedLegacyProbeTurns.has(key)) return;
    try {
      if (await forgetLastMessage({ provider: binding.provider, threadId: binding.threadId, turnId })) {
        clearedLegacyProbeTurns.add(key);
        while (clearedLegacyProbeTurns.size > 500) {
          clearedLegacyProbeTurns.delete(clearedLegacyProbeTurns.values().next().value);
        }
      }
    } catch (error) {
      warn(`Cannot clear verified legacy context measurement ${turnId}: ${error?.message ?? error}`);
    }
  }

  async function hydrateHistory(history, cachedAttachments) {
    const result = structuredClone(Array.isArray(history) ? history : []);
    await Promise.all(result.flatMap((item, index) => (
      (Array.isArray(item.messages) ? item.messages : [])
        .filter((message) => (
          ["user", "agent"].includes(String(message?.role ?? ""))
          && Array.isArray(message.attachmentSources)
          && message.attachmentSources.length
          && !(Array.isArray(message.attachments) && message.attachments.length)
        ))
        .map(async (message) => {
          const cached = cachedAttachments?.[index]?.messages?.find(previous =>
            previous.attachments?.length && isDeepStrictEqual(previous.attachmentSources, message.attachmentSources));
          const imported = cached ? structuredClone(cached.attachments) : await attachmentImporter(message.attachmentSources);
          if (imported.length) message.attachments = imported;
        })
    )));
    return result;
  }

  function readCachedHistory(cache, key) {
    const turns = cache.get(key);
    if (!turns) return [];
    cache.delete(key);
    cache.set(key, turns);
    return [...turns.values()].map((turn) => structuredClone(turn));
  }

  function readCachedTurn(cache, key, id) {
    const turns = cache.get(key);
    if (!turns) return null;
    cache.delete(key);
    cache.set(key, turns);
    const turn = turns.get(id);
    return turn ? structuredClone(turn) : null;
  }

  function cacheHistory(cache, key, history, { replace = false } = {}) {
    const turns = replace ? new Map() : new Map(cache.get(key) ?? []);
    for (const turn of Array.isArray(history) ? history : []) {
      const id = String(turn?.id ?? "").trim();
      if (!id) continue;
      turns.delete(id);
      turns.set(id, structuredClone(turn));
    }
    while (turns.size > MAX_CACHED_TURNS_PER_HISTORY) {
      turns.delete(turns.keys().next().value);
    }
    if (!turns.size) return;
    cache.delete(key);
    cache.set(key, turns);
    while (cache.size > MAX_CACHED_HISTORIES) {
      cache.delete(cache.keys().next().value);
    }
  }

  function settledRefreshResult(refresh, requestedId) {
    if (!refresh || typeof requestedId !== "string") return null;
    const generation = Number(requestedId.slice(refresh.epoch.length + 1));
    if (!Number.isSafeInteger(generation) || generation < 1 || generation > refresh.generation
      || requestedId !== `${refresh.epoch}:${generation}`) return null;
    // A successful later refresh also covers earlier reads of this Thread.
    if (generation <= refresh.successfulGeneration) return { sourceFresh: true };
    if (generation === refresh.generation && refresh.operation) return null;
    return { sourceFresh: refresh.operation ? false : refresh.result };
  }

  function scheduleRefresh(binding, {
    force = false, repairSubagentTurnIds = [], measureDeferredRefresh = null, fullHistory = false,
  } = {}) {
    if (typeof historyReader.refresh !== "function") return null;
    const key = `${binding.provider}:${binding.threadId}`;
    const previous = refreshes.get(key);
    if (previous?.operation) {
      const pending = previous.operation;
      return repairSubagentTurnIds.length || (fullHistory && !previous.fullHistory)
        ? pending.then(() => scheduleRefresh(binding, { force: true, repairSubagentTurnIds, fullHistory }))
        : pending;
    }
    if (!force && !(fullHistory && !previous?.fullHistory)
      && Date.now() - (previous?.startedAt ?? 0) < refreshIntervalMs) return null;
    const refresh = {
      epoch: previous?.epoch ?? randomUUID(),
      generation: (previous?.generation ?? 0) + 1,
      successfulGeneration: previous?.successfulGeneration ?? 0,
      startedAt: Date.now(),
      fullHistory,
      result: null,
      operation: null,
    };
    const read = async () => {
      const completedOnly = backgroundVisibility()?.thread(binding) === true;
      const refreshed = await historyReader.refresh(binding, {
        repairSubagentTurnIds,
        ...(completedOnly ? { completedOnly: true } : {}),
        ...(fullHistory ? { fullHistory: true } : {}),
      });
      if (Array.isArray(refreshed?.history)) {
        cacheHistory(
          providerHistories,
          key,
          (await visibleProviderHistory(binding.provider, refreshed.history,
            (turn) => noteLegacyProbe(binding, turn)))
            .filter(turn => !completedOnly || completedHistoryTurn(turn))
            .slice(-MAX_CACHED_TURNS_PER_HISTORY),
          { replace: true },
        );
      }
      return refreshed?.sourceFresh ?? null;
    };
    const operation = (measureDeferredRefresh
      ? new Promise((resolve) => setImmediate(resolve)).then(() => measureDeferredRefresh(read))
      : Promise.resolve().then(read))
      .catch((error) => {
        warn(`Cannot refresh ${binding.provider} history ${binding.threadId}: ${error?.message ?? error}`);
        return false;
      })
      .then((result) => {
        if (result) refresh.successfulGeneration = refresh.generation;
        refresh.result = result;
        return result;
      })
      .finally(() => {
        refresh.operation = null;
      });
    refresh.operation = operation;
    refreshes.set(key, refresh);
    return operation;
  }

  function scheduleCatalogRefresh() {
    if (typeof catalog.refresh !== "function" || catalogRefresh) return;
    catalogRefresh = Promise.resolve()
      .then(() => catalog.refresh())
      .catch((error) => warn(`Cannot refresh task catalog: ${error?.message ?? error}`))
      .finally(() => { catalogRefresh = null; });
  }

  return async function desktopTaskHistory(params, context, staleCitation = null) {
    const traceStarted = params.tracePage || params.visualization ? performance.now() : null;
    const visualizationTraceId = params.visualization && (/^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u.test(params.clientTraceId ?? "")
      ? params.clientTraceId : context?.commandId);
    const visualizationTiming = visualizationTraceId && commandTrace
      ? (stage, outcome, monotonicDurationMs, metadata = {}) => commandTrace.recordBestEffort({
        commandId: visualizationTraceId, transport: context?.source ?? "desktop-control",
        stage, outcome, monotonicDurationMs, metadata: { action: "task-history", ...metadata },
      })
      : undefined;
    const timing = context?.historyTiming;
    const sync = (stage, operation) => timing ? timing.sync(stage, operation) : operation();
    const measure = (stage, operation) => timing ? timing.measure(stage, operation) : operation();
    const provider = String(params.provider ?? selection.activeProvider()).trim();
    const selectedStreamId = String(params.streamId ?? "").trim();
    const selectedThreadId = String(params.threadId ?? selection.threadId() ?? "").trim();
    if (!["codex", "claude", "opencode"].includes(provider) || !selectedThreadId) {
      throw new Error("Укажите корректный поток");
    }
    const limit = Math.max(1, Math.min(Number(params.limit) || 10, 30));

    // Opening a chat must be a local operation. App Server discovery can take
    // tens of seconds when a provider is stuck, while SQLite/taskCatalog is
    // already sufficient to identify the task and render its latest page.
    const entries = typeof catalog.entries === "function"
      ? catalog.entries()
      : params.annotationSource ? [] : await catalog.refresh();
    const resultPage = params.resultSources === true;
    if (!params.visualization && !params.annotationSource && !params.activityPage && !params.resultSource && !resultPage
      && !context?.addressedFirstPaint && !params.waitForHistoryRecovery) scheduleCatalogRefresh();
    const hasStreamLineage = selectedStreamId && typeof catalog.threadsForStream === "function";
    const selectedStreamThreads = hasStreamLineage
      ? catalog.threadsForStream(selectedStreamId)
      : [];
    // The retained catalog contains several Threads per Stream. Its first row
    // is not head authority; the lineage owner returns them in position order.
    const head = selectedStreamThreads.findLast((thread) => thread.detachedAtMs == null);
    let entry = entries.find((item) => (
      (selectedStreamId && item.streamId === selectedStreamId
        && (!hasStreamLineage || (head
          && item.provider === head.provider && item.threadId === head.threadId)))
      || (!selectedStreamId && item.provider === provider && item.threadId === selectedThreadId)
    ));
    if (!entry && head && selectedStreamThreads.some((thread) => (
      thread.detachedAtMs == null && thread.provider === provider && thread.threadId === selectedThreadId
    ))) {
      // Provider discovery enriches the catalog, but the SQLite binding is
      // already enough to read the current Stream, including its active turn.
      const details = catalog.streamDetails?.(selectedStreamId);
      if (details) entry = { ...details, ...head, streamId: selectedStreamId };
    }
    if (!entry) throw new Error("Поток не найден в локальном каталоге");

    const binding = {
      ...((entry.streamId ?? selectedStreamId) ? { streamId: entry.streamId ?? selectedStreamId } : {}),
      provider: entry.provider,
      projectRoot: entry.projectRoot,
      threadId: entry.threadId,
      taskTitle: taskDisplayTitle(entry),
      chatId: selection.chatId(),
    };
    const streamThreads = selectedStreamId ? selectedStreamThreads
      : binding.streamId && typeof catalog.threadsForStream === "function"
      ? catalog.threadsForStream(binding.streamId)
      : [];
    if (resultPage) {
      const attached = streamThreads.length ? streamThreads.filter(thread => thread.detachedAtMs == null) : [binding];
      if (!attached.some(thread => thread.provider === provider && thread.threadId === selectedThreadId)) {
        throw new Error("Поток не найден в локальном каталоге");
      }
      const page = await measure("history-result-index-read", () => historyReader.readResults(attached, params.before));
      return { provider: binding.provider, threadId: binding.threadId, streamId: binding.streamId, ...page };
    }
    const completedOnly = backgroundVisibility()?.thread(binding) === true;
    const threadBindings = streamThreads.length ? streamThreads.map((thread) => ({
      streamId: binding.streamId,
      provider: thread.provider,
      projectRoot: thread.projectRoot || binding.projectRoot,
      threadId: thread.threadId,
      taskTitle: binding.taskTitle,
      chatId: binding.chatId,
    })) : [binding];
    if (params.waitForHistoryRecovery === true) {
      const current = provider === binding.provider && selectedThreadId === binding.threadId;
      const wait = () => historyReader.waitForRecovery?.(threadBindings);
      return { provider: binding.provider, threadId: binding.threadId, streamId: binding.streamId,
        recoveryPending: current && await measure("history-recovery-wait", wait) === true };
    }
    if (params.resultSource) {
      const { turnId, itemId, offset, sha256 } = params.resultSource;
      if (!threadBindings.some(thread => thread.provider === provider && thread.threadId === selectedThreadId)
        || typeof turnId !== "string" || !turnId.trim() || typeof itemId !== "string" || !itemId.trim()
        || !Number.isSafeInteger(offset) || offset < 0 || !/^[0-9a-f]{64}$/u.test(sha256 ?? "")) {
        throw new Error("Некорректный источник результата.");
      }
      const exactText = (text) => typeof text === "string" && offset < text.length && text.includes('"hub-result"')
        && resultTextIdentity(text).sha256 === sha256;
      const identity = { provider, threadId: selectedThreadId, turnId, itemId };
      let text = await measure("history-local-read", () => historyReader.indexedResultSource?.(identity));
      if (!exactText(text)) {
        const turn = await measure("history-local-read", () => historyReader.readTurn?.({ ...identity, requireUnique: true }));
        const matches = turn?.messages?.filter(message => message.role === "agent" && message.itemId === itemId) ?? [];
        text = turn?.id === turnId && (matches.length === 1 ? matches[0].text
          : matches.length === 0 && itemId === `${turnId}:answer` ? turn.answer : null);
        if (!exactText(text)) throw new Error("Исходный ответ изменился. Обнови результаты.");
      }
      return fitResultTextChunk(text, offset, {
        streamId: binding.streamId, provider, threadId: selectedThreadId, turnId, itemId, sha256, offset,
      }, historyResponseBytes(params.maxResponseBytes));
    }
    if (params.annotationSource) {
      const source = normalizedResponseAnnotationSource(params.annotationSource);
      if (!source || (source.role !== "agent" && !(source.version === 3 && source.role === "user"))
        || source.surfaceKind !== "message-body" || source.surfaceIndex !== 0
        || source.provider !== provider || source.threadId !== selectedThreadId
        || (source.version === 3 && (source.streamId !== selectedStreamId
          || source.workspaceId !== (catalog.streamDetails?.(selectedStreamId)?.workspaceId ?? entry.workspaceId)))
        || !selectedStreamId || !threadBindings.some(thread =>
          thread.provider === provider && thread.threadId === selectedThreadId)) {
        throw new Error("Invalid annotation source identity");
      }
      const result = { provider, threadId: selectedThreadId, streamId: binding.streamId,
        messageKey: source.messageKey, annotationSource: null };
      if (source.version === 3 && source.clientUserMessageId && !source.turnId) {
        const receipt = receiptForUserMessage(provider, selectedThreadId, source);
        const value = receipt?.result;
        if (value?.providerAccepted !== true || value.intakeRejected || value.deliveryState === "rejected") return result;
        const presentation = historyMessagePresentation({ ...source, text: "" }, source, receipt,
          { attachments: value.attachments ?? [] });
        return { ...result, annotationSource: { provider, threadId: selectedThreadId, turnId: "", itemId: "", role: "user",
          clientUserMessageId: source.clientUserMessageId, text: presentation.bodyText, providerAccepted: true } };
      }
      const turn = await historyReader.readTurn?.({
        provider, threadId: selectedThreadId, turnId: source.turnId, requireUnique: true,
      });
      if (turn?.id !== source.turnId || (turn.provider && turn.provider !== provider)
        || (turn.threadId && turn.threadId !== selectedThreadId)) return result;
      const messages = Array.isArray(turn.messages) ? turn.messages : [];
      const matches = messages.filter(message => message.role === source.role && message.itemId === source.itemId
        && (!source.clientUserMessageId || message.clientUserMessageId === source.clientUserMessageId));
      if (matches.length > 1) return result;
      let message = matches[0];
      // Restoring a missing turn can materialize its native final in place of
      // the rollout projection used when a quote was selected. In either
      // direction only the exact completion from this Thread proves the alias.
      if (!message && source.role === "agent" && provider === "codex" && turn.completed === true && !turn.active && turn.status === "completed") {
        const rolloutFinal = `${source.turnId}:rollout-agent:final`;
        const finals = messages.filter(candidate => candidate.role === "agent" && candidate.kind !== "subagent"
          && ["final", "final_answer", "finalAnswer"].includes(candidate.phase));
        if (finals.length !== 1) return result;
        const final = finals[0];
        const nativeId = source.itemId === rolloutFinal ? final.itemId
          : final.itemId === rolloutFinal ? source.itemId : null;
        if (!/^msg_[a-z0-9_-]+$/iu.test(nativeId ?? "")) return result;
        const nativeText = await measure("history-annotation-native-final", () =>
          historyReader.readCodexAnnotationSource?.({
            threadId: selectedThreadId, turnId: source.turnId, itemId: nativeId,
          }, turn.startedAt));
        if (!nativeText || nativeText !== final.text) return result;
        message = final;
      }
      if (!message) return result;
      if (source.version === 3 && (message.traceOnly || message.kind === "subagent")) return result;
      if (source.role === "user" && (message.intakeRejected || message.providerAccepted === false
        || message.projectionAuthority === "optimistic" || message.projectionState === "optimistic"
        || ["preparing", "sending", "relaying", "unconfirmed", "rejected"].includes(message.deliveryState))) return result;
      let presentation = null;
      if (source.role === "user") {
        const receipt = receiptForUserMessage(provider, selectedThreadId, message);
        const sourceAttachments = projectUserMessageAttachments(receipt?.result?.attachments,
          message.attachments ?? [], turn.attachments ?? [], userTaskReferencePromptDetails(message.text)?.references ?? []);
        presentation = historyMessagePresentation(message,
          { provider, threadId: selectedThreadId, clientUserMessageId: message.clientUserMessageId }, receipt, {
            attachments: sourceAttachments,
            auditedOrigin: normalizeInterstreamClientUserMessageId(message.clientUserMessageId)
              ? interstreamOriginForClientMessage(message.clientUserMessageId) : null,
          });
        if (!presentation.text && !sourceAttachments.length) return result;
      }
      const identity = { provider, threadId: selectedThreadId };
      const messageIndex = messages.indexOf(message);
      const nativeReferences = await legacyCompactReferences(turn, message, messages, messageIndex, identity, measure);
      const references = projectedAnnotationReferences(message, messages, messageIndex, identity, nativeReferences);
      const precedingAnnotations = references.length
        ? messages.slice(0, messages.indexOf(message))
          .filter(user => user.role === "user" && user.responseAnnotations?.length)
          .map(user => {
            let text = "";
            if (user.responseAnnotations.some(annotation => !String(annotation?.annotation ?? "").trim())) {
              const receipt = receiptForUserMessage(provider, selectedThreadId, user);
              const fields = responseAnnotationFields(user, user.text, receipt?.result);
              text = displayUserPrompt(fields.responseAnnotationRequest ?? responseAnnotationDetails(user.text)?.request);
            }
            return { provider, threadId: selectedThreadId, turnId: source.turnId, role: "user",
              itemId: user.itemId, clientUserMessageId: user.clientUserMessageId,
              sourceOccurrenceId: user.sourceOccurrenceId, responseAnnotations: user.responseAnnotations,
              ...(text ? { text } : {}),
            };
          })
        : [];
      const annotationSource = {
        provider, threadId: selectedThreadId, turnId: source.turnId, itemId: source.itemId, role: source.role,
        ...(message.clientUserMessageId ? { clientUserMessageId: message.clientUserMessageId } : {}),
        ...(message.itemId !== source.itemId ? { retainedItemId: message.itemId } : {}),
        text: presentation?.bodyText ?? String(message.text ?? ""),
        ...(source.version === BODY_SOURCE_VERSION ? {} : {
          reasoning: String(message.reasoning ?? ""),
          activityGroups: (turn.activityGroups ?? []).map(group => ({ id: group.id, reasoning: group.reasoning })),
        }),
        responseAnnotationReferences: references,
        precedingAnnotations,
      };
      const loaded = { ...result, annotationSource };
      const maxBytes = params.maxResponseBytes ?? 3_500_000;
      if (Buffer.byteLength(JSON.stringify(loaded)) <= maxBytes) return loaded;
      // Older source proofs never depended on the preceding user bodies.
      if (!precedingAnnotations.some(user => user.text)) return result;
      const legacy = { ...result, annotationSource: { ...annotationSource,
        precedingAnnotations: precedingAnnotations.map(({ text, ...user }) => user) } };
      return Buffer.byteLength(JSON.stringify(legacy)) <= maxBytes ? legacy : result;
    }
    if (params.activityPage) {
      const request = params.activityPage;
      const { turnId, scope, groupId } = request;
      const archive = scope === "archive" || scope === "archive-series";
      const source = threadBindings.find(thread => thread.provider === provider && thread.threadId === selectedThreadId);
      if ((!selectedStreamId && binding.streamId) || !source || typeof turnId !== "string" || !turnId || turnId.length > 200
        || (request.activityId !== undefined && (typeof request.activityId !== "string"
          || !request.activityId || request.activityId.length > 300))
        || !["turn", "grouped", "group", "series", "archive", "archive-series"].includes(scope)
        || ((scope === "group" || scope === "series" || archive)
          ? typeof groupId !== "string" || !groupId || groupId.length > 300
          : groupId != null && groupId !== "")) {
        throw new Error("Некорректный источник выполненных действий");
      }
      const readActivities = async () => {
        if (archive) {
          if (provider !== "codex") throw new Error("Архив действий недоступен");
          const { generation, sourceSize, sourceHash, offset: archiveOffset } = request.archiveSource ?? {};
          if (typeof generation !== "string" || !generation || !Number.isSafeInteger(sourceSize) || sourceSize <= 0
            || typeof sourceHash !== "string" || !sourceHash
            || (scope === "archive-series" && (!Number.isSafeInteger(archiveOffset) || archiveOffset < 0))) {
            throw new Error("Некорректный источник архива действий");
          }
          const page = await historyReader.refresh(source, {
            tracePage: { turnId, generation, sourceSize, sourceHash,
              ...(scope === "archive-series" ? { offset: archiveOffset } : { groupId }) },
          });
          if (page?.turnId !== turnId || page.generation !== generation || page.sourceSize !== sourceSize
            || page.sourceHash !== sourceHash) throw new Error("Группа действий недоступна");
          if (scope === "archive-series") {
            const actions = page.offset === archiveOffset && turnActivitySeries({ activityGroups: page.groups }).series.get(groupId);
            if (!actions) throw new Error("Группа действий недоступна");
            return actions;
          }
          const groups = page.groups?.filter(group => group.id === groupId) ?? [];
          if (groups.length !== 1) throw new Error("Группа действий недоступна");
          return groups[0].activities ?? [];
        }
        const run = runs.forTask(source);
        const isCurrentRun = run && taskRunIsActive(run) && run.provider === provider && run.threadId === selectedThreadId
          && (run.turnId ?? run.id) === turnId;
        const durable = isCurrentRun ? null : await historyReader.readTurn?.({ provider, threadId: selectedThreadId, turnId });
        const key = `${provider}:${selectedThreadId}`;
        const cached = isCurrentRun ? null : readCachedTurn(providerHistories, key, turnId);
        const turn = isCurrentRun ? run : durable
          ? mergeCachedTaskHistory(cached ? [cached] : [], [durable])[0]
          : cached ?? readCachedTurn(hydratedHistories, key, turnId);
        if (!turn) throw new Error("Действия этого хода недоступны");
        if (scope === "series") {
          const actions = turnActivitySeries(turn).series.get(groupId);
          if (!actions) throw new Error("Группа действий недоступна");
          return actions;
        }
        if (scope === "turn") return turn.activities ?? [];
        const groups = turn.activityGroups ?? [];
        if (scope === "grouped") return groups.flatMap(group => group.activities ?? []);
        const matches = groups.filter(group => group.id === groupId);
        if (matches.length !== 1) throw new Error("Группа действий недоступна");
        return matches[0].activities ?? [];
      };
      const activities = await measure("history-activity-read", readActivities);
      const identity = { provider, threadId: selectedThreadId, streamId: selectedStreamId };
      const budget = historyResponseBytes(params.maxResponseBytes);
      if (request.activityId !== undefined && provider === "codex" && historyReader.refresh) {
        const detailTraceId = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u.test(params.clientTraceId ?? "")
          ? params.clientTraceId : context?.commandId;
        const traceTiming = detailTraceId && commandTrace
          ? (stage, outcome, monotonicDurationMs, metadata = {}) => commandTrace.recordBestEffort({
            commandId: detailTraceId, transport: context?.source ?? "desktop-control",
            stage, outcome, monotonicDurationMs, metadata: { action: "task-history", ...metadata },
          })
          : undefined;
        return measure("history-activity-detail", () => fitActivityPage(identity, request, activities, budget, async activity => {
          const { generation, sourceSize, sourceHash } = request.archiveSource ?? {};
          const tracePage = { turnId, activityId: activity.id, sourceProof: "turn-range-v1",
            ...(archive ? { generation, sourceSize, sourceHash } : {}) };
          let detail;
          try { detail = await historyReader.refresh(source, { tracePage, ...(traceTiming ? { traceTiming } : {}) }); }
          catch (error) {
            if (archive || activity.type === "command" || (activity.type === "tool" && activity.toolName)) throw error;
            return null;
          }
          if (detail?.turnId !== turnId || detail.activityId !== activity.id
            || (archive && (detail.generation !== generation || detail.sourceSize !== sourceSize
              || detail.sourceHash !== sourceHash))) throw new Error("Сервер прочитал другой вызов инструмента");
          return detail.activityDetail;
        }));
      }
      return measure("history-activity-fit", () => fitActivityPage(identity, request, activities, budget));
    }
    if (params.visualization) {
      const identity = codexVisualizationIdentity({ ...params.visualization, threadId: selectedThreadId });
      const source = threadBindings.find((thread) => thread.provider === provider && thread.threadId === selectedThreadId);
      const bound = Boolean(identity && provider === "codex" && selectedStreamId && source
        && typeof historyReader.readVisualization === "function");
      visualizationTiming?.("visualization-history-binding", bound ? "succeeded" : "failed",
        performance.now() - traceStarted);
      if (!identity) return { html: null };
      const response = { ...identity, provider, streamId: binding.streamId };
      if (!bound) return { ...response, html: null };
      try {
        const turn = await historyReader.readTurn?.({ provider, threadId: selectedThreadId, turnId: identity.turnId });
        const html = await historyReader.readVisualization(identity, turn?.startedAt, visualizationTiming);
        const result = { ...response, html };
        const available = Boolean(html) && Buffer.byteLength(JSON.stringify(result)) <= (params.maxResponseBytes ?? 3_500_000);
        visualizationTiming?.("visualization-history-result", available ? "succeeded" : "failed",
          performance.now() - traceStarted, { decision: available ? "available" : "unavailable" });
        return available ? result : { ...response, html: null };
      } catch {
        visualizationTiming?.("visualization-history-result", "failed", performance.now() - traceStarted,
          { decision: "read-failed" });
        return { ...response, html: null };
      }
    }
    const historySources = new Map();
    if (params.tracePage) {
      const traceRequest = {};
      for (const key of ["turnId", "offset", "groupId", "generation", "sourceSize", "sourceHash", "sourceProof"]) {
        if (Object.hasOwn(params.tracePage, key)) traceRequest[key] = params.tracePage[key];
      }
      const source = threadBindings.find((thread) => thread.provider === provider
        && thread.threadId === selectedThreadId);
      if (!source) throw new Error("Trace Thread does not belong to the Stream");
      const commandId = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u.test(params.clientTraceId ?? "")
        ? params.clientTraceId : context?.commandId;
      const traceSource = { provider, threadId: selectedThreadId, streamId: binding.streamId };
      const traceTurnId = traceRequest.turnId;
      if (typeof traceTurnId === "string" && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,299}$/u.test(traceTurnId)) {
        traceSource.turnId = traceTurnId;
      }
      const traceTiming = traceStarted !== null && commandId && commandTrace
        ? (stage, outcome, monotonicDurationMs, metadata = {}) => commandTrace.recordBestEffort({
          commandId, transport: context?.source ?? "desktop-control",
          stage, outcome, monotonicDurationMs, metadata: { action: "task-history", ...traceSource, ...metadata },
        })
        : undefined;
      traceTiming?.("trace-history-binding", "succeeded", performance.now() - traceStarted);
      let tracePage;
      try {
        tracePage = await historyReader.refresh(source, {
          tracePage: traceRequest, ...(traceTiming ? { traceTiming } : {}),
        });
      } catch (error) {
        if (traceTiming) {
          const decisions = {
            "Trace source unavailable": "source-unavailable",
            "Trace source identity unavailable": "session-identity-unavailable",
            "Invalid trace page identity": "invalid-page-identity",
            "Trace block is missing or ambiguous": "group-missing-or-ambiguous",
            "Trace source changed during read": "source-changed-during-read",
            "Trace source changed": "source-changed",
            "Trace source prefix changed": "prefix-changed",
            "Trace source range changed": "range-changed",
            "Trace source contains an invalid record": "invalid-record",
            "Trace source contains an incomplete record": "incomplete-record",
          };
          const decision = Object.hasOwn(decisions, error?.message) ? decisions[error.message] : "read-failed";
          traceTiming("trace-source-refusal", "failed", 0, { decision });
        }
        throw error;
      }
      const presentationStarted = performance.now();
      const { activityGroups: groups = [], activityTimeline } = turnActivityPreview({ activityGroups: tracePage.groups });
      traceTiming?.("trace-history-presentation", "succeeded", performance.now() - presentationStarted);
      const page = { groups, ...(activityTimeline ? { activityTimeline } : {}) };
      for (const key of ["turnId", "generation", "sourceSize", "sourceHash", "offset", "nextOffset"]) {
        if (Object.hasOwn(tracePage, key)) page[key] = tracePage[key];
      }
      return { provider, threadId: selectedThreadId, tracePage: page };
    }
    if (provider === "codex" && params.before == null
      && (!params.knownVersion || params.coldHistory === true || params.focusTurnId)
      && threadBindings.some((thread) => thread.provider === provider && thread.threadId === selectedThreadId)) {
      recoverCompactionEstimate(selectedThreadId, params.focusTurnId);
    }
    const history = [];
    let citationSourceReceipts;
    const deferProviderRefresh = params.coldHistory === true && params.before == null;
    let sourceFresh = null;
    let sourceRefreshId = "";
    const currentThreadBinding = threadBindings.find((threadBinding) => (
      threadBinding.provider === binding.provider && threadBinding.threadId === binding.threadId
    )) ?? binding;
    const repairSubagentTurnIds = params.repairSubagentTurnIds ?? [];
    if (!Array.isArray(repairSubagentTurnIds) || repairSubagentTurnIds.length > 20
      || repairSubagentTurnIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 200)) {
      throw new Error("Invalid subagent recovery turn IDs");
    }
    const refreshRequested = params.refreshSource === true || repairSubagentTurnIds.length > 0;
    // The client settles the source after the initial page paints. A retained
    // page also sends its known version. Only those reads need the older rollout.
    const fullHistory = completedOnly && params.before == null && !deferProviderRefresh
      && !params.focusTurnId && !repairSubagentTurnIds.length
      && (params.refreshSource === true || Boolean(params.knownVersion));
    const preferLocal = (fullHistory || (params.refreshSource === true && params.preferLocalHistory === true))
      && params.before == null && !params.focusTurnId && !repairSubagentTurnIds.length
      && typeof historyReader.refresh === "function";
    const refreshKey = `${currentThreadBinding.provider}:${currentThreadBinding.threadId}`;
    const refreshBeforePage = preferLocal ? refreshes.get(refreshKey) : null;
    const refreshWasSettled = refreshBeforePage && !refreshBeforePage.operation;
    const requestedRefreshResult = fullHistory && !refreshBeforePage?.fullHistory
      ? null : settledRefreshResult(refreshBeforePage, params.sourceRefreshId);
    const readLocalPage = () => typeof historyReader.readPage === "function"
      ? measure("history-local-read", () => historyReader.readPage(threadBindings, {
        timing,
        before: params.before,
        limit,
        ...(params.recoveryReadback === true ? { recoveryReadback: true } : {}),
        ...(params.focusTurnId ? { exactFocus: true, recoveryFocus: context?.addressedRecoveryFocus }
          : deferProviderRefresh ? { deferRecovery: true } : {}),
        ...CHAT_HISTORY_VISIBILITY,
        ...(completedOnly ? { completedOnly: true } : {}),
      }))
      : null;
    let pagedHistory = preferLocal || completedOnly ? await readLocalPage() : null;
    // Import the bounded tail before deferring the older prefix. The local
    // index can be empty or contain only previously visited turns.
    if (preferLocal && fullHistory && !refreshBeforePage?.fullHistory) {
      await measure("history-provider-refresh", () => scheduleRefresh(currentThreadBinding));
      pagedHistory = await readLocalPage();
    }
    const replyFromLocalPage = preferLocal
      && Boolean(fullHistory || pagedHistory?.items.length || pagedHistory?.recoveryDeferred);
    if (!replyFromLocalPage) {
      const loadCompletedHistory = completedOnly && !pagedHistory?.items.length
        && !deferProviderRefresh && params.before == null;
      if (refreshRequested || loadCompletedHistory || fullHistory) {
        sourceFresh = await measure("history-provider-refresh",
          () => scheduleRefresh(currentThreadBinding, { force: refreshRequested, repairSubagentTurnIds, fullHistory }));
        pagedHistory = await readLocalPage();
      } else if (!completedOnly) {
        pagedHistory = await readLocalPage();
      }
    }
    if (pagedHistory) {
      await measure("history-merge-visible-turns", async () => {
        for (const source of pagedHistory.items) {
          const key = `${source.provider}:${source.threadId}`;
          const id = String(source.turn?.id ?? "").trim();
          const providerTurn = readCachedTurn(providerHistories, key, id);
          const item = mergeCachedTaskHistory(
            providerTurn ? [providerTurn] : [],
            [source.turn],
          )[0];
          if (!(await visibleProviderHistory(source.provider, [item],
            (turn) => noteLegacyProbe(source, turn))).length) continue;
          history.push(item);
          historySources.set(item, { key, provider: source.provider, threadId: source.threadId });
        }
      });
      if (!deferProviderRefresh && !replyFromLocalPage) scheduleRefresh(currentThreadBinding);
    } else for (const threadBinding of threadBindings) {
      const key = `${threadBinding.provider}:${threadBinding.threadId}`;
      const currentThread = threadBinding.provider === binding.provider
        && threadBinding.threadId === binding.threadId;
      // Pagination is calculated after durable/provider/active histories are
      // merged. Limiting the durable source here makes its page look like the
      // complete history and loses the cursor for older turns.
      const cached = await historyReader.read(threadBinding, completedOnly ? { completedOnly: true } : undefined);
      let threadHistory = mergeCachedTaskHistory(
        readCachedHistory(providerHistories, key),
        cached.history,
      );
      threadHistory = mergeCachedTaskHistory(
        readCachedHistory(hydratedHistories, key),
        threadHistory,
      );
      threadHistory = await visibleProviderHistory(threadBinding.provider, threadHistory,
        (turn) => noteLegacyProbe(threadBinding, turn));
      if (currentThread && !deferProviderRefresh && !replyFromLocalPage) scheduleRefresh(threadBinding);
      for (const item of threadHistory) {
        if (completedOnly && !completedHistoryTurn(item)) continue;
        history.push(item);
        historySources.set(item, {
          key,
          provider: threadBinding.provider,
          threadId: threadBinding.threadId,
        });
      }
    }
    const pagedBaseLength = history.length;
    const pagedBaseMessageCount = visibleTaskHistoryMessageCount(history);
    const pagedBaseIds = new Set(history.map((item) => String(item?.id ?? "").trim()));
    const indexedRun = completedOnly ? null : runs.forTask(binding);
    const candidateRun = indexedRun
      && taskRunIsActive(indexedRun)
      && String(indexedRun.provider ?? "") === String(binding.provider ?? "")
      && String(indexedRun.threadId ?? "") === String(binding.threadId ?? "")
      ? indexedRun
      : null;
    const running = params.includeActive === false ? null : candidateRun;
    if (running) {
      historyMerger.mergeActive(history, {
        active: true,
        provider: running.provider ?? binding.provider,
        turnId: running.turnId ?? running.id,
        prompt: running.promptPreview,
        answer: running.responseText,
        clientUserMessageId: running.clientUserMessageId,
        userMessages: running.userMessages,
        ...(running.userMessageSnapshotAuthority
          ? { userMessageSnapshotAuthority: running.userMessageSnapshotAuthority }
          : {}),
        responseItemId: running.responseItemId,
        ...(Array.isArray(running.responseAnnotationReferences)
          && running.responseAnnotationReferences.length
          ? { responseAnnotationReferences: running.responseAnnotationReferences }
          : {}),
        activities: running.activities,
        ...(Array.isArray(running.activityGroups) && running.activityGroups.length
          ? { activityGroups: running.activityGroups }
          : {}),
        startedAt: running.startedAt,
        attachments: running.messageAttachments ?? [],
      });
    }
    let savedCompletion = completedOnly ? null : latestMessage(binding);
    if (savedCompletion?.turnId && historyReader.supersededAnswer?.({
      provider: binding.provider, threadId: binding.threadId, turnId: savedCompletion.turnId,
      revision: savedCompletion.terminalRevision || 1,
    })) savedCompletion = null;
    let committedOpening = false;
    const expected = params.knownFinal;
    const readCommitted = (identity) => sync("history-committed-answer", () => historyReader.committedAnswer?.(identity));
    if (!completedOnly && params.before == null && expected?.provider === binding.provider
      && expected.threadId === binding.threadId && expected.turnId
      && Number.isSafeInteger(expected.revision) && expected.revision > 0) {
      let needsCommitted = savedCompletion?.turnId !== expected.turnId
        || savedCompletion?.terminalRevision !== expected.revision;
      if (binding.provider === "opencode") {
        const matches = history.filter(item => item.id === expected.turnId);
        const [indexed] = matches;
        const source = historySources.get(indexed);
        const indexedRevision = historyTerminalRevision(indexed);
        const exactSource = !source || (source.provider === binding.provider && source.threadId === binding.threadId);
        const indexedFinal = matches.length === 1 && exactSource && completedHistoryTurn(indexed)
          && indexedRevision >= expected.revision && String(indexed.answer ?? "").trim();
        needsCommitted = matches.length <= 1 && exactSource && !indexedFinal;
        if (indexedFinal && savedCompletion?.turnId === expected.turnId
          && indexedRevision >= (savedCompletion.terminalRevision || 1)) savedCompletion = null;
      }
      const terminal = needsCommitted ? readCommitted(expected) : null;
      if (terminal?.provider === binding.provider && terminal.threadId === binding.threadId
        && terminal.turnId === expected.turnId && terminal.terminalRevision >= expected.revision
        && (!savedCompletion || terminal.turnId === savedCompletion.turnId
          || Date.parse(terminal.updatedAt) >= Date.parse(savedCompletion.updatedAt))) {
        savedCompletion = terminal;
        committedOpening = true;
      }
    }
    const completed = savedCompletion?.threadId
      && String(savedCompletion.threadId) !== String(binding.threadId)
      ? null
      : savedCompletion;
    const completedTurnId = String(completed?.turnId ?? "").trim();
    const committedOpenCodeTurn = committedOpening && binding.provider === "opencode";
    if (binding.provider === "codex" && completedTurnId
      && !verifiedLegacyProbeTurns.has(`${binding.provider}:${binding.threadId}:${completedTurnId}`)
      && !history.some((item) => String(item?.id ?? "").trim() === completedTurnId)
      && typeof historyReader.readTurn === "function") {
      const exactTurn = await historyReader.readTurn({
        provider: binding.provider,
        threadId: binding.threadId,
        turnId: completedTurnId,
      });
      if (isLegacyCodexContextProbeTurn(exactTurn)) {
        await noteLegacyProbe(binding, exactTurn);
      }
    }
    const matchingTurnVisible = completedTurnId && history.some((item) => (
      String(item?.id ?? "").trim() === completedTurnId
    ));
    if (staleCitation) {
      // An outbox can still be publishing the replacement; never return
      // its superseded body-only row from the one fresh history read.
      for (const item of history) {
        const source = historySources.get(item) ?? binding;
        if (item.id !== staleCitation.turnId || source.provider !== staleCitation.provider
          || source.threadId !== staleCitation.threadId) continue;
        const revision = Number(item.terminalRevision ?? item.completedAtRevision);
        const newer = revision > staleCitation.revision;
        const synthetic = item.messages?.find(message => message.role === "agent" && message.itemId === `${item.id}:agent:final`);
        const currentSummary = completedTurnId === item.id && completed.terminalRevision === revision;
        if (!newer || (synthetic && !Array.isArray(synthetic.responseAnnotationReferences) && !currentSummary)) {
          throw changedCitationRevision();
        }
      }
    }
    const unrelatedActiveTurnVisible = history.some((item) => (
      item?.active === true && String(item?.id ?? "").trim() !== completedTurnId
    ));
    const unrelatedUserTurnVisible = history.some((item) => (
      item?.active === true
      && String(item?.id ?? "").trim() !== completedTurnId
      && (
        String(item?.prompt ?? "").trim()
        || (Array.isArray(item?.messages) && item.messages.some((message) => (
          message?.role === "user" && String(message?.text ?? "").trim()
        )))
      )
    ));
    if (completed?.turnId && completed?.text
      && !verifiedLegacyProbeTurns.has(`${binding.provider}:${completed.threadId ?? binding.threadId}:${completed.turnId}`) && !(
      binding.provider === "codex" && isEmptyTurnCompletionPlaceholder({
        answer: completed.text,
      })
    ) && (committedOpening || matchingTurnVisible || !unrelatedActiveTurnVisible || unrelatedUserTurnVisible)) {
      const matchingTurns = history.filter(item => String(item.id ?? "").trim() === completedTurnId);
      const priorTurn = matchingTurns[0];
      const priorRevision = Number(priorTurn?.terminalRevision ?? priorTurn?.completedAtRevision);
      const syntheticItemId = `${completedTurnId}:agent:final`;
      const mayNeedTerminalProjection = binding.provider === "codex" && params.before == null
        && Number.isSafeInteger(completed.terminalRevision) && completed.terminalRevision > 0
        && (!priorRevision || priorRevision === completed.terminalRevision)
        && matchingTurns.length <= 1 && matchingTurns.every(item => {
          const source = historySources.get(item);
          // A completed turn can still contain the provisional last-answer row.
          // Its exact committed revision owns omitted citation fields.
          return (!source || (source.provider === binding.provider && source.threadId === binding.threadId))
            && (!completedHistoryTurn(item) || item.messages?.some(message => message.role === "agent"
              && message.itemId === syntheticItemId));
        });
      const priorAgents = mayNeedTerminalProjection && Array.isArray(priorTurn?.messages)
        ? priorTurn.messages.filter(message => message?.role === "agent"
          && message.kind !== "subagent" && !String(message.itemId ?? "").includes(":subagent:")) : [];
      const priorFinal = priorAgents.find(message => message.itemId === syntheticItemId)
        ?? priorAgents.findLast(message => ["final", "final_answer", "finalAnswer"].includes(message.phase));
      const projectedReferences = Array.isArray(priorFinal?.responseAnnotationReferences)
        ? priorFinal.responseAnnotationReferences : null;
      const missingCitationPackets = projectedReferences?.some(reference => {
        const target = reference?.target;
        const id = target?.clientUserMessageId;
        if (!target?.explicitBatch || target.unresolved || !id) return false;
        const matches = priorTurn.messages.filter(message => message?.role === "user" && message.clientUserMessageId === id);
        if (!matches.length) return true;
        const [source] = matches;
        if (matches.length !== 1 || Array.isArray(source.responseAnnotations)) return false;
        citationSourceReceipts ??= new Map();
        if (!citationSourceReceipts.has(id)) {
          citationSourceReceipts.set(id, receiptForUserMessage(binding.provider, binding.threadId, source));
        }
        const receipt = citationSourceReceipts.get(id);
        return !Array.isArray(responseAnnotationFields(source, source.text, receipt?.result).responseAnnotations);
      });
      const needsTerminalProjection = mayNeedTerminalProjection && (!priorFinal
        || (String(priorFinal.text ?? "").trim() === String(completed.text).trim()
          && (projectedReferences === null || missingCitationPackets)));
      const citedOnly = priorFinal?.itemId === syntheticItemId && completedHistoryTurn(priorTurn)
        && projectedReferences === null && !completed.responseAnnotationReferences?.length;
      let terminal = null;
      if (needsTerminalProjection) {
        const identity = { provider: binding.provider, threadId: binding.threadId, turnId: completedTurnId };
        if (committedOpening) terminal = completed;
        else if (citedOnly && historyReader.readCommittedCitation) {
          const exact = { ...identity, revision: completed.terminalRevision };
          terminal = await measure("history-committed-answer", () => historyReader.readCommittedCitation(exact));
          const superseded = historyReader.supersededAnswer?.(exact);
          if (terminal === undefined || superseded) {
            if (staleCitation || !superseded) throw changedCitationRevision();
            return desktopTaskHistory(params, context, exact);
          }
        } else {
          terminal = readCommitted({ ...identity, ...(citedOnly ? { citedOnly: true, revision: completed.terminalRevision } : {}) });
        }
      }
      const exactTerminal = terminal?.provider === binding.provider && terminal.threadId === binding.threadId
        && terminal.turnId === completedTurnId && terminal.terminalRevision === completed.terminalRevision
        && terminal.text === completed.text;
      const citationReferences = projectedReferences ?? terminal?.responseAnnotationReferences;
      const hasCitationProjection = exactTerminal && Array.isArray(citationReferences)
        && (!priorFinal || priorFinal.itemId === syntheticItemId
          || (terminal.responseItemId && priorFinal.itemId === terminal.responseItemId));
      if (committedOpenCodeTurn) {
        // Use the same user and activity projection as the history writer.
        // The indexed row can still be absent or contain only live progress.
        historyMerger.mergeActive(history, {
          ...completed.openCodeHistory,
          active: true,
          provider: binding.provider,
          turnId: completed.turnId,
          prompt: completed.prompt,
          answer: completed.text,
          clientUserMessageId: completed.clientUserMessageId,
          userMessages: completed.userMessages,
          messageOrigin: completed.messageOrigin,
          responseItemId: completed.responseItemId || syntheticItemId,
          responseAnnotationReferences: completed.responseAnnotationReferences,
          startedAt: completed.startedAt,
        });
      }
      historyMerger.mergeCompleted(history, {
        turnId: completed.turnId,
        answer: completed.text,
        completedAt: completed.updatedAt,
        status: completed.status,
        terminalFailureCode: completed.terminalFailureCode,
        terminalFailureDetail: completed.terminalFailureDetail,
        terminalRevision: completed.terminalRevision,
        ...(committedOpenCodeTurn ? { responseItemId: completed.responseItemId || syntheticItemId,
          responseAnnotationReferences: completed.responseAnnotationReferences } : {}),
        ...(hasCitationProjection ? {
          responseAnnotationReferences: citationReferences,
          clientUserMessageId: terminal.clientUserMessageId,
          userMessages: terminal.userMessages,
        } : {}),
      }, {
        matchSingleActive: !committedOpening && !hasCitationProjection && !unrelatedActiveTurnVisible,
        ...(hasCitationProjection || committedOpenCodeTurn || completed.status === "failed" ? { preserveCommentary: true } : {}),
      });
    }

    for (const item of history) {
      if (!historySources.has(item)) {
        historySources.set(item, {
          key: `${binding.provider}:${binding.threadId}`,
          provider: binding.provider,
          threadId: binding.threadId,
        });
      }
    }

    let orderedHistory = sortTaskHistoryChronologically(history);
    const pagedLengthDelta = pagedHistory ? orderedHistory.length - pagedBaseLength : 0;
    const total = pagedHistory
      ? pagedHistory.total + pagedLengthDelta
      : orderedHistory.length;
    const messageTotal = pagedHistory
      ? pagedHistory.messageTotal
        + visibleTaskHistoryMessageCount(orderedHistory) - pagedBaseMessageCount
      : visibleTaskHistoryMessageCount(orderedHistory);
    const requestedEnd = Number(params.before);
    const end = Number.isSafeInteger(requestedEnd)
      ? Math.max(0, Math.min(requestedEnd, total))
      : total;
    const maxAnswerChars = Math.max(
      1_000,
      Math.min(Number(params.maxAnswerChars) || 200_000, 200_000),
    );
    let start = Math.max(0, end - limit);
    let rawPage;
    if (pagedHistory && Number.isSafeInteger(requestedEnd)) {
      orderedHistory = orderedHistory.filter((item) => pagedBaseIds.has(String(item?.id ?? "").trim()));
      start = pagedHistory.start;
      rawPage = orderedHistory;
    } else if (pagedHistory) {
      rawPage = orderedHistory.slice(-limit);
      start = Math.max(0, total - rawPage.length);
    } else {
      rawPage = orderedHistory.slice(start, end);
    }
    const pageSources = rawPage.map((item) => historySources.get(item));
    const focusTurnId = String(params.focusTurnId ?? "").trim();
    const focusSource = focusTurnId && threadBindings.find((thread) => (
      thread.provider === provider && thread.threadId === selectedThreadId
    ));
    let focusIndex = focusSource ? rawPage.findIndex((turn, index) => (
      turn.id === focusTurnId && pageSources[index]?.provider === provider
      && pageSources[index]?.threadId === selectedThreadId
    )) : -1;
    let focusOutsidePage = false;
    const recoverInputAttachments = provider === "codex";
    if (focusSource && typeof historyReader.readTurn === "function"
      && (focusIndex < 0 || (recoverInputAttachments && rawPage[focusIndex]?.userMessageAuthority === "terminal-ledger"))) {
      const turn = await measure("history-local-read", () => historyReader.readTurn({
        provider, threadId: selectedThreadId, turnId: focusTurnId, requireUnique: true, timing,
        ...(focusIndex < 0 && context?.addressedRecoveryFocus?.threadId === selectedThreadId
          ? { recoverTerminalIdentity: true } : {}),
        ...(recoverInputAttachments ? { recoverInputAttachments: true } : {}),
      }));
      if (turn?.id === focusTurnId && (!completedOnly || completedHistoryTurn(turn))) {
        if (focusIndex < 0) {
          focusIndex = rawPage.length;
          focusOutsidePage = true;
          rawPage = [...rawPage, turn];
          pageSources.push(focusSource);
        } else {
          rawPage = rawPage.with(focusIndex, turn);
        }
      }
    }
    // SQL already supplies these turns. The previous hydration can supply
    // imported attachments, but replaying its messages would duplicate legacy requests.
    const cachedAttachments = pagedHistory ? rawPage.map((item, index) =>
      item.messages?.some(message => message.attachmentSources?.length && !message.attachments?.length)
        ? readCachedTurn(hydratedHistories, pageSources[index]?.key, item.id) : null) : null;
    const page = await measure("history-attachment-hydration", () => hydrateHistory(rawPage, cachedAttachments));
    for (let index = 0; index < page.length; index += 1) {
      const source = pageSources[index];
      // Keep the committed overlay tied to its revision on a later read;
      // attachment hydration is not a new owner of the terminal.
      if (committedOpenCodeTurn && page[index].id === completedTurnId
        && source?.provider === binding.provider && source.threadId === binding.threadId) continue;
      if (source?.key) cacheHistory(hydratedHistories, source.key, [page[index]]);
    }
    if (replyFromLocalPage) {
      // Only acknowledge a result that finished before the local SQLite read.
      // If it finished during the read, the next request will see its result.
      if (requestedRefreshResult != null) {
        sourceFresh = requestedRefreshResult.sourceFresh;
      } else {
        let refresh = refreshes.get(refreshKey);
        if (!refresh || (fullHistory && !refresh.fullHistory) || (refresh === refreshBeforePage && refreshWasSettled)) {
          scheduleRefresh(currentThreadBinding, {
            force: true,
            fullHistory,
            measureDeferredRefresh: (read) => measure("history-provider-refresh", read),
          });
          refresh = refreshes.get(refreshKey);
        }
        sourceFresh = false;
        sourceRefreshId = `${refresh.epoch}:${refresh.generation}`;
      }
    }

    const interruptionCandidates = page.map((item, index) => {
      const source = pageSources[index];
      const itemProvider = source?.provider ?? provider;
      const itemThreadId = source?.threadId ?? selectedThreadId;
      if (itemProvider !== "codex" || item.active !== true || item.completed === true
        || historyTerminalRevision(item) > 0 || !binding.streamId
        || (candidateRun?.provider === itemProvider && candidateRun.threadId === itemThreadId
          && candidateRun.turnId === item.id)) return null;
      const root = (item.messages ?? []).find(message => message.role === "user" && message.turnUserSlot !== "steer");
      const commandId = root?.clientUserMessageId;
      if (!commandId) return null;
      return { provider: itemProvider, threadId: itemThreadId, turnId: item.id, streamId: binding.streamId, commandId };
    });
    let localInterruptions = new Map();
    if (interruptionCandidates.some(Boolean)) {
      try {
        localInterruptions = sync("history-local-interruptions", () => readLocalInterruptions(interruptionCandidates.filter(Boolean)));
      } catch (error) {
        warn("Cannot verify history local execution", error?.code ?? error?.name);
      }
    }
    const annotationBatches = new Map();
    const nativeReferences = new Map();
    // The browser settles the selected history again after painting its cold
    // local page. Keep exact, full and paginated reads on the synchronous path.
    const coldLatestPage = deferProviderRefresh && !params.focusTurnId && !refreshRequested;
    const recheckTurn = params.preferLocalHistory === true && params.before == null && !params.focusTurnId && !fullHistory;
    if (!coldLatestPage && historyReader.readCodexAnnotationSource) {
      await Promise.all(page.flatMap((item, index) => {
        const source = pageSources[index];
        const identity = { provider: source?.provider ?? provider, threadId: source?.threadId ?? selectedThreadId };
        if (identity.provider !== "codex" || item.completed !== true || !Array.isArray(item.messages)) return [];
        return item.messages.map(async (message, messageIndex) => {
          const references = await legacyCompactReferences(item, message, item.messages, messageIndex, identity, measure, { recheckTurn });
          if (!references?.length) return;
          if (!nativeReferences.has(item)) nativeReferences.set(item, new Map());
          nativeReferences.get(item).set(message.itemId, references);
        });
      }));
    }
    const payload = sync("history-project-page", () => ({
      ...(binding.streamId ? { streamId: binding.streamId } : {}),
      // A Stream reference is authoritative.  The caller may still carry the
      // provider/thread pair that was current before a rebirth, so expose the
      // catalog's resolved current binding at the response envelope.
      provider: binding.provider,
      threadId: binding.threadId,
      title: taskDisplayTitle(entry),
      total,
      messageTotal,
      ...(sourceFresh === false ? { sourceFresh: false } : {}),
      ...(fullHistory && sourceFresh === false && sourceRefreshId ? { recoveryDeferred: true } : {}),
      ...(sourceRefreshId ? { sourceRefreshId } : {}),
      ...(pagedHistory?.recoveryDeferred ? { recoveryDeferred: true } : {}),
      start,
      end,
      nextBefore: start > 0 ? start : null,
      items: page.map((item, index) => {
        const source = pageSources[index];
        const itemProvider = source?.provider ?? provider;
        const itemThreadId = source?.threadId ?? selectedThreadId;
        const nativeProofs = nativeReferences.get(item);
        // The terminal can supersede an answer before the history index sees it.
        // Check at projection time, after all asynchronous reads have settled.
        const proofsSuperseded = nativeProofs && recheckTurn && sync("history-annotation-terminal-revision", () =>
          historyReader.supersededAnswer?.({
            provider: itemProvider, threadId: itemThreadId, turnId: item.id,
            revision: historyTerminalRevision(item) || 1,
          }));
        const auditedOrigins = new Map();
        const auditedOriginForClientMessage = (clientUserMessageId) => {
          const clientId = String(clientUserMessageId ?? "").trim();
          if (!clientId) return null;
          if (!auditedOrigins.has(clientId)) {
            auditedOrigins.set(clientId, interstreamOriginForClientMessage(clientId));
          }
          return auditedOrigins.get(clientId);
        };
        const promptClientIds = [...new Set((Array.isArray(item.messages) ? item.messages : [])
          .flatMap((message) => {
            const clientUserMessageId = String(message?.clientUserMessageId ?? "").trim();
            return String(message?.role ?? "") === "user" && clientUserMessageId
              ? [clientUserMessageId]
              : [];
          }))];
        const durablePromptOrigin = normalizeInterstreamOrigin(item.promptOrigin);
        const durablePromptClientUserMessageId = durablePromptOrigin?.requestId
          && promptClientIds.includes(`mcp:${durablePromptOrigin.requestId}`)
          ? `mcp:${durablePromptOrigin.requestId}`
          : "";
        const auditedPromptIdentities = durablePromptOrigin ? [] : promptClientIds.flatMap(
          (clientUserMessageId) => {
            const origin = auditedOriginForClientMessage(clientUserMessageId);
            const details = origin && (trustedInterstreamMessageDetails(item.prompt, {
              origin,
              clientUserMessageId,
              audited: true,
            }) ?? trustedAuditedInterstreamBodyDetails(item.prompt, {
              origin,
              clientUserMessageId,
            }));
            return details ? [{ clientUserMessageId, origin: details.origin, details }] : [];
          },
        );
        const auditedPromptIdentity = auditedPromptIdentities.length === 1
          ? auditedPromptIdentities[0]
          : null;
        const promptClientUserMessageId = durablePromptClientUserMessageId
          || auditedPromptIdentity?.clientUserMessageId
          || "";
        const activeRootClientUserMessageId = item.active === true && running
          && itemProvider === binding.provider && itemThreadId === binding.threadId
          && String(item.id ?? "") === String(running.turnId ?? running.id ?? "")
          ? String(running.clientUserMessageId ?? "").trim() : "";
        const explicitRootId = String(item.clientUserMessageId ?? "").trim()
          || activeRootClientUserMessageId || promptClientUserMessageId;
        const promptAssignment = dashboardStartPrompt(item.prompt, {
          provider: itemProvider, threadId: itemThreadId, turnId: item.id,
          clientUserMessageId: explicitRootId,
          messageOrigin: durablePromptOrigin ?? auditedPromptIdentity?.origin,
        }, identity => receipts.forMessage?.(identity) ?? receipts.forCommand?.(identity.clientUserMessageId));
        const rootClientUserMessageId = explicitRootId || promptAssignment?.clientUserMessageId || "";
        const promptOrigin = promptAssignment?.origin ?? durablePromptOrigin ?? auditedPromptIdentity?.origin ?? null;
        const promptInterstream = auditedPromptIdentity?.details ?? trustedInterstreamMessageDetails(item.prompt, {
          origin: promptOrigin,
          clientUserMessageId: promptClientUserMessageId,
        });
        const promptAuthor = interstreamOriginAuthor(promptOrigin)
          || String(item.promptAuthor ?? "").trim();
        const terminalRevision = historyTerminalRevision(item);
        const answer = String(item.answer ?? "");
        const retiredExecution = localInterruptions.get(interruptionCandidates[index]);
        const projectedTurn = {
          id: String(item.id ?? ""),
          // Stream history is an aggregate of sequential provider Threads.
          // Preserve each turn's source identity instead of making consumers
          // infer it from the current response envelope.
          provider: itemProvider,
          threadId: itemThreadId,
          prompt: promptAssignment?.text ?? displayUserPrompt(promptInterstream?.text ?? item.prompt),
          ...(promptAuthor ? { promptAuthor } : {}),
          ...(promptOrigin ? { promptOrigin } : {}),
          promptAnnotations: normalizedResponseAnnotations(item.promptAnnotations),
          promptRequest: String(item.promptRequest ?? ""),
          answer: answer.slice(0, maxAnswerChars),
          status: retiredExecution ? "unknown" : String(item.status ?? ""),
          ...(item.status === "failed" && item.terminalFailureCode ? { terminalFailureCode: item.terminalFailureCode } : {}),
          active: item.active === true && !retiredExecution,
          completed: item.completed === true,
          ...(retiredExecution === "interrupted" ? { localExecutionInterrupted: true } : {}),
          ...(retiredExecution === "terminal-pending" ? { terminalProjectionPending: true } : {}),
          terminalRevision: Number.isSafeInteger(terminalRevision) && terminalRevision > 0 ? terminalRevision : null,
          ...(item.status === "failed" && item.terminalFailureDetail ? { terminalFailureDetail: item.terminalFailureDetail } : {}),
          operationKind: String(item.operationKind ?? "user-turn"),
          ...(!item.operationKind ? { operationKindMigrationGuard: "legacy-history-user-turn" } : {}),
          startedAt: item.startedAt ?? null,
          completedAt: item.completedAt ?? null,
          ...turnActivityPreview(item),
          messages: (() => {
            const sourceMessages = coalesceInterstreamRootAlias(
              (Array.isArray(item.messages) ? item.messages : []).map((message) => {
                const identity = consistentInterstreamRecordIdentity({
                  clientUserMessageIds: [message?.clientUserMessageId],
                  origins: [message?.origin ?? message?.messageOrigin],
                });
                if (identity.conflicted) {
                  const value = { ...message };
                  delete value.clientUserMessageId;
                  delete value.origin;
                  delete value.messageOrigin;
                  return value;
                }
                const clientUserMessageId = identity.clientUserMessageId ?? "";
                if (identity.messageOrigin) {
                  return {
                    ...message,
                    ...(clientUserMessageId ? { clientUserMessageId } : {}),
                    origin: identity.messageOrigin,
                  };
                }
                const auditedOrigin = auditedOriginForClientMessage(clientUserMessageId);
                const details = auditedOrigin && (trustedInterstreamMessageDetails(message?.text, {
                  origin: auditedOrigin,
                  clientUserMessageId,
                  audited: true,
                }) ?? trustedAuditedInterstreamBodyDetails(message?.text, {
                  origin: auditedOrigin,
                  clientUserMessageId,
                }));
                if (details) return { ...message, origin: details.origin };
                return message;
              }),
              { prompt: item.prompt, promptOrigin },
            );
            const rootUserIndex = sourceMessages.findIndex((message) => (
              String(message?.role ?? "") === "user"
            ));
            const turnReceiptsValue = receipts.forTurn?.({
              provider: itemProvider,
              threadId: itemThreadId,
              turnId: item.id,
            });
            const turnReceipts = Array.isArray(turnReceiptsValue)
              ? turnReceiptsValue
              : turnReceiptsValue ? [turnReceiptsValue] : [];
            const turnReceiptBindings = exactTurnReceiptBindings(sourceMessages, turnReceipts);
            const messages = sourceMessages.flatMap((message, messageIndex) => {
              const role = String(message?.role ?? "");
              const turnReceipt = turnReceiptBindings.get(messageIndex) ?? null;
              const cachedCitationReceipt = itemProvider === binding.provider && itemThreadId === binding.threadId
                && citationSourceReceipts?.has(message.clientUserMessageId);
              const receipt = role === "user" ? (cachedCitationReceipt
                ? citationSourceReceipts.get(message.clientUserMessageId)
                : receiptForUserMessage(itemProvider, itemThreadId, message)) ?? turnReceipt : null;
              const clientUserMessageId = String(
                message.clientUserMessageId
                  ?? receipt?.clientUserMessageId
                  ?? "",
              ).trim();
              const identityClientUserMessageId = normalizeInterstreamClientUserMessageId(
                message.clientUserMessageId,
              ) ?? "";
              const messageAttachments = Array.isArray(message.attachments)
                ? message.attachments
                : [];
              const ownsRootAttachments = role === "user" && clientUserMessageId
                && clientUserMessageId === rootClientUserMessageId && message.turnUserSlot !== "steer";
              let itemAttachments = [];
              if (role === "user" && Array.isArray(item.attachments)) {
                if (ownsRootAttachments) itemAttachments = item.attachments;
                else if (!rootClientUserMessageId && messageIndex === rootUserIndex && message.turnUserSlot !== "steer") {
                  // Older history stores ordinary root files on the turn.
                  // This positional compatibility path cannot restore a Task card.
                  itemAttachments = item.attachments.filter((attachment) => attachment?.kind !== "task");
                }
              }
              // Keep recovered lists intact if the durable sources for a repair are unavailable.
              const recoveredAttachments = role === "user" && clientUserMessageId
                && item.userMessageAuthority === "terminal-ledger" && item.userMessageRecoveryVersion >= 2
                ? message.attachments : undefined;
              const receiptAttachments = receipt?.result?.attachments;
              const acceptedAttachments = Array.isArray(receiptAttachments) ? receiptAttachments : recoveredAttachments;
              const primaryAttachments = Array.isArray(recoveredAttachments) ? recoveredAttachments
                : [messageAttachments, receiptAttachments, itemAttachments]
                  .find((source) => Array.isArray(source) && source.length) ?? [];
              const sourceText = String(message?.text ?? "");
              const displayIdentity = { provider: itemProvider, threadId: itemThreadId, clientUserMessageId };
              const messageOrigin = message.origin ?? message.messageOrigin;
              // The stored root may already be stripped of the Start wrapper.
              // Its exact command can retain the verified presentation from the turn.
              const retainedAssignment = ownsRootAttachments && promptAssignment
                && (!messageOrigin || sameInterstreamOrigin(messageOrigin, promptAssignment.origin))
                && (!sourceText || sourceText === promptAssignment.text) ? promptAssignment : null;
              const assignment = retainedAssignment ?? (role === "user" && clientUserMessageId && message.turnUserSlot !== "steer"
                ? dashboardStartPrompt(sourceText, {
                  ...displayIdentity, turnId: item.id,
                  messageOrigin: messageOrigin ?? (ownsRootAttachments ? promptAssignment?.origin : null),
                }, () => receipt ?? receipts.forCommand?.(clientUserMessageId))
                : null);
              const promptTaskReferences = role === "user" && !Array.isArray(acceptedAttachments)
                ? userTaskReferencePromptDetails(sourceText)?.references ?? []
                : [];
              const projectedAttachments = projectUserMessageAttachments(
                acceptedAttachments,
                primaryAttachments,
                itemAttachments, promptTaskReferences,
              );
              const attachments = assignment
                ? projectUserMessageAttachments(undefined, projectedAttachments, assignment.references)
                : projectedAttachments;
              const auditedOrigin = role === "user" && identityClientUserMessageId
                ? auditedOriginForClientMessage(identityClientUserMessageId)
                : null;
              const { text, visibleText, annotationFields, origin, author, messageKind, attachmentCaption } = historyMessagePresentation(
                message, displayIdentity, receipt, { attachments, auditedOrigin, assignment });
              if (!["user", "agent"].includes(role) || (!text && !attachments.length)) return [];
              const userSubmittedAt = role === "user"
                ? message.submittedAt ?? receipt?.createdAt ?? message.time
                  ?? (messageIndex === rootUserIndex ? item.submittedAt ?? item.startedAt : null) ?? null
                : null;
              const rootStartedAt = role === "user" && messageIndex === rootUserIndex
                ? message.startedAt ?? item.startedAt ?? null
                : null;
              const references = role === "agent"
                ? projectedAnnotationReferences(message, sourceMessages, messageIndex,
                  { provider: itemProvider, threadId: itemThreadId }, proofsSuperseded ? undefined : nativeProofs?.get(message.itemId)) : [];
              const retainedBatches = references.length
                ? retainedAnnotationBatches(references, { provider: itemProvider, threadId: itemThreadId, turnId: item.id },
                  sourceMessages.slice(0, messageIndex), annotationBatches)
                : [];
              return [{
                itemId: String(message.itemId ?? ""),
                ...(clientUserMessageId ? { clientUserMessageId } : {}),
                ...(role === "user" && message.submissionId ? { submissionId: String(message.submissionId) } : {}),
                ...(role === "user" && message.turnUserSlot ? { turnUserSlot: String(message.turnUserSlot) } : {}),
                ...(String(message.sourceOccurrenceId ?? "").trim()
                  ? { sourceOccurrenceId: String(message.sourceOccurrenceId).trim() }
                  : {}),
                role,
                text: role === "agent" ? visibleText.slice(0, maxAnswerChars) : visibleText,
                ...(attachmentCaption ? { attachmentCaption: true } : {}),
                ...(author ? { author } : {}),
                ...(messageKind ? { kind: messageKind } : {}),
                ...(origin ? { origin } : {}),
                ...(String(message?.agentThreadId ?? "").trim()
                  ? { agentThreadId: String(message.agentThreadId).trim() }
                  : {}),
                ...(String(message?.model ?? "").trim()
                  ? { model: String(message.model).trim() }
                  : {}),
                ...annotationFields,
                ...(role === "agent" && Array.isArray(message.responseAnnotationReferences)
                  ? { responseAnnotationReferences: references } : {}),
                ...(retainedBatches.length ? { responseAnnotationBatches: retainedBatches } : {}),
                ...(message.phase ? { phase: String(message.phase) } : {}),
                ...(userSubmittedAt
                  ? { submittedAt: userSubmittedAt }
                  : {}),
                ...(rootStartedAt
                  ? { startedAt: rootStartedAt }
                  : {}),
                time: role === "user"
                  ? userSubmittedAt
                  : message.time
                    ?? (role === "user" ? item.startedAt : item.completedAt)
                    ?? receipt?.createdAt
                    ?? null,
                attachments,
              }];
            });
            if (promptAssignment && rootUserIndex < 0) {
              messages.unshift({
                itemId: `${item.id}:prompt`,
                clientUserMessageId: promptAssignment.clientUserMessageId,
                role: "user",
                turnUserSlot: "root",
                kind: "interstream",
                origin: promptAssignment.origin,
                author: promptAuthor,
                text: promptAssignment.text,
                time: item.startedAt ?? null,
                attachments: projectUserMessageAttachments(undefined, item.attachments ?? [], promptAssignment.references),
              });
            }
            return messages;
          })(),
        };
        return withDurableMessageMetadata(projectedTurn, {
          provider: itemProvider,
          threadId: itemThreadId,
        });
      }),
    }));
    const focused = focusIndex >= 0 ? payload.items[focusIndex] : null;
    if (focusOutsidePage) payload.items.pop();
    const fitted = sync("history-fit-page", () => {
      const fitOptions = {
        ownedProjection: true,
        includeTruncationProof: true,
        reservedBytes: HISTORY_VERSION_BYTES,
        ...(deferProviderRefresh || committedOpenCodeTurn ? {
          preferCompleteTail: true,
          knownFinal: params.knownFinal ?? entry.latestFinal,
        } : {}),
      };
      const maxBytes = historyResponseBytes(params.maxResponseBytes);
      if (!focused) return responseBudget.fit(payload, { ...fitOptions, maxBytes });
      // The selected turn has a bounded share of the same transport budget.
      const focusBytes = Math.min(256 * 1_024, Math.floor(maxBytes / 2));
      const focus = responseBudget.fit({ items: [focused] }, {
        maxBytes: Math.max(focusBytes, MIN_HISTORY_BYTES),
        reservedBytes: Math.max(0, MIN_HISTORY_BYTES - focusBytes),
      });
      const focusPayload = { focusedItem: focus.items[0] };
      const history = responseBudget.fit(payload, {
        ...fitOptions,
        maxBytes,
        reservedBytes: HISTORY_VERSION_BYTES + Buffer.byteLength(JSON.stringify(focusPayload), "utf8") - 1,
      });
      return { ...history, ...focusPayload };
    });
    const { itemsVersion, version, itemsJson } = sync("history-version", () => {
      const { items, ...metadata } = fitted;
      const itemsJson = JSON.stringify(items);
      const itemsVersion = createHash("sha256").update(itemsJson)
        .digest("base64url").slice(0, HISTORY_VERSION_LENGTH);
      const version = createHash("sha256").update(JSON.stringify({ itemsVersion, ...metadata }))
        .digest("base64url").slice(0, HISTORY_VERSION_LENGTH);
      return { itemsVersion, version, itemsJson };
    });
    // This request's refresh outcome also matters when its page bytes match.
    const refreshOutcome = {
      ...(typeof sourceFresh === "boolean" ? { sourceFresh } : {}),
      ...(sourceRefreshId ? { sourceRefreshId } : {}),
    };
    if (params.knownVersion && String(params.knownVersion) === version) {
      return {
        ...(binding.streamId ? { streamId: binding.streamId } : {}),
        provider: binding.provider,
        threadId: binding.threadId,
        notModified: true,
        version,
        ...(pagedHistory?.recoveryDeferred ? { recoveryDeferred: true } : {}),
        ...refreshOutcome,
      };
    }
    const response = { ...fitted, version, itemsVersion, ...refreshOutcome };
    if (params.includeQuestionAnswers === true && readQuestionAnswers) {
      try {
        sync("history-question-answers", () =>
          includeHistoryAnswers(response, historyResponseBytes(params.maxResponseBytes), itemsJson, readQuestionAnswers));
      } catch {
        // Leave the readable message and the ordinary addressed lookup available.
        warn("History answer projection unavailable");
      }
    }
    return response;
  };
}
